import { executionRoles } from "@runwield/workflow/decisions";
import { realpath as fsRealpath } from "node:fs/promises";
import { parseProjectId } from "@runwield/projects";
import type { HostedSession } from "./hosted-session.ts";
import { recordedExecutionAttemptId, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { isAcceptedRootTaskCompletionEntry } from "@runwield/workflow/completion-outbox";
import { findExecutionPlanAssociationIndex, readPlanAssociations } from "./plan-association.ts";
import { readExecutionWorkflowSnapshot, type ExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";
import { readPersistedActiveAgentName } from "./session-agent-selection.ts";
import { readPersistedWorkflowContext } from "./workflow-context-session.ts";
import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { inspectAttachedWorktreeHead } from "@runwield/project-runtime/retained-worktree-git";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import {
    blocksPairWorkflowRecovery,
    formatPairCheckpointContext,
    pairCheckpointAttemptId,
    pairCheckpointForWorkflow,
    readCurrentPairCheckpoint,
    restorePairExecutionState,
} from "./pair-checkpoints.ts";
import { agentRegistry } from "@runwield/agents";

interface RestoreExecutionWorkflowOptions {
    /** Pass false when projecting evidence without a managed Session writer. */
    persist?: boolean;
}

/** Restore saved ownership. Persist an inferred snapshot only under the Session writer lock. */
export async function restoreExecutionWorkflow(
    session: HostedSession,
    options: RestoreExecutionWorkflowOptions = {},
): Promise<void> {
    const manager = session.getRootSessionManager();
    const snapshot = readExecutionWorkflowSnapshot(manager);
    if (snapshot) {
        const previous = session.getActiveExecutionWorkflow();
        const workflow = await normalizeExecutionWorkflowSnapshot(snapshot, session.cwd);
        if (session.getActiveExecutionWorkflow() === previous) session.restoreActiveExecutionWorkflow(workflow, null);
        return;
    }
    // Clear ownership from any earlier generation before evaluating legacy evidence.
    session.restoreActiveExecutionWorkflow(null, null);
    if (!manager) return;
    const owner = readPersistedActiveAgentName(manager);
    const context = readPersistedWorkflowContext(manager);
    const entries = manager.getBranch?.() || manager.getEntries?.() || [];
    const association = readPlanAssociations(entries).at(-1);
    if (association && association.purpose !== "execution") return;
    const associationIndex = association ? findExecutionPlanAssociationIndex(entries, association.planId) : -1;
    const checkpoint = readCurrentPairCheckpoint(manager, associationIndex);
    const saved = checkpoint?.report.workflow;
    const legacyPairAgent = saved && (!owner || owner === executionRoles.quickFixAgent);
    if (!executionRoles.isPlanRuntimeAgent(owner) && !legacyPairAgent) return;
    const planId = association?.planId ?? saved?.triageMeta?.planId;
    const planName = association?.planName ?? saved?.planName;
    if (
        !planId ||
        !planName ||
        (!saved && context?.planName !== planName) ||
        (context?.planName && context.planName !== planName) ||
        (context?.planId && context.planId !== planId) ||
        (saved && (saved.planName !== planName || (saved.triageMeta?.planId && saved.triageMeta.planId !== planId)))
    )
        return;
    // A new typed execution association starts a new attempt. Older terminal
    // events do not release that attempt; later events must never be inferred away.
    const startIndex =
        associationIndex >= 0
            ? associationIndex
            : entries.findLastIndex((entry) => entry.type === "custom" && entry.data === checkpoint?.report);
    for (const entry of entries.slice(startIndex + 1)) {
        if (entry.type !== "custom") continue;
        if (
            isAcceptedRootTaskCompletionEntry(entry as Parameters<typeof isAcceptedRootTaskCompletionEntry>[0]) ||
            blocksPairWorkflowRecovery(entry, checkpoint)
        )
            return;
    }
    const savedAttemptId = checkpoint ? pairCheckpointAttemptId(checkpoint) : undefined;
    if (saved && (!savedAttemptId || saved.executionStarted === false)) return;
    let recoveredWorkflow: ActiveExecutionWorkflow | null = null;
    try {
        const inPlace = Boolean(
            saved?.inPlaceAttemptId ||
            saved?.nonGitInPlace ||
            saved?.executionMode === "non_git_in_place" ||
            checkpoint?.report.workflowAttemptKey.startsWith("in-place:"),
        );
        const gitExecution = inPlace ? null : await proveLegacyGitExecution(session.cwd, planId, planName);
        const attemptId = inPlace ? savedAttemptId : gitExecution?.attemptId;
        const expectedPath = inPlace ? await fsRealpath(session.cwd) : gitExecution?.path;
        if (!attemptId || !expectedPath || (association?.reviewAttemptId && association.reviewAttemptId !== attemptId))
            return;
        if (
            saved &&
            (savedAttemptId !== attemptId ||
                (saved.worktreeBranch && saved.worktreeBranch !== gitExecution?.branch) ||
                !saved.executionCwd ||
                (await fsRealpath(saved.executionCwd)) !== expectedPath)
        )
            return;
        const planWorkflow = await openCheckoutWorkflow({
            cwd: session.cwd,
            planName,
            planId,
            projectId: parseProjectId(session.getManagedMetadata()?.projectId),
        });
        const attempt = await planWorkflow.resumeAttempt({ attemptId });
        const workflow = attempt.state;
        const attrs = workflow.triageMeta;
        if (
            (inPlace
                ? workflow.executionMode !== "non_git_in_place" || recordedExecutionAttemptId(workflow) !== attemptId
                : workflow.worktreeId !== attemptId) ||
            workflow.planName !== planName ||
            !workflow.executionCwd ||
            (await fsRealpath(workflow.executionCwd)) !== expectedPath ||
            attrs.planId !== planId ||
            !["in_progress", "implemented"].includes(String(attrs.status))
        )
            return;
        const executionAgent = attrs.executionAgent;
        if (executionAgent !== "engineer" && executionAgent !== "frontend-engineer") return;
        if (
            executionRoles.planRuntimeAgent(executionAgent) !== owner &&
            !(legacyPairAgent && (!owner || owner === executionAgent))
        )
            return;
        const collaboration = attrs.collaborationRecommendation === "pair" ? "pair" : "autonomous";
        recoveredWorkflow = {
            ...workflow,
            executionAgent,
            executionStarted: true,
            collaborationStyle: collaboration,
            collaborationRecommendation: collaboration,
        };
        if (checkpoint && saved) {
            // A worktree's creation tree can help reconstruct a review range. Only a pinned tree declares the execution baseline.
            if (gitExecution && !gitExecution.executionBaselineTree) delete recoveredWorkflow.baselineTree;
            const authoritative = pairCheckpointForWorkflow(checkpoint, recoveredWorkflow);
            if (!authoritative || saved.executionAgent !== executionAgent) return;
            const resolution = authoritative.resolution;
            const pair = resolution?.workflow ?? saved;
            const switched = resolution?.decision === "switch_to_autonomous" || pair.pairSwitchedToAutonomous === true;
            const stopped = resolution?.decision === "stop";
            recoveredWorkflow = {
                ...recoveredWorkflow,
                ...(typeof saved.executionAttemptStartedAtMs === "number" &&
                    Number.isFinite(saved.executionAttemptStartedAtMs) &&
                    saved.executionAttemptStartedAtMs >= 0 && {
                        executionAttemptStartedAtMs: saved.executionAttemptStartedAtMs,
                    }),
                collaborationStyle: switched || pair.collaborationStyle === "autonomous" ? "autonomous" : "pair",
                collaborationRecommendation: pair.collaborationRecommendation === "autonomous" ? "autonomous" : "pair",
                pairCheckpointCount: checkpoint.report.checkpointNumber,
                pairSwitchedToAutonomous: switched,
                pairCapabilityLost: pair.pairCapabilityLost === true,
                ...(stopped || pair.pairPauseReason === "stop" || pair.pairPauseReason === "canceled"
                    ? { pairPauseReason: stopped ? "stop" : pair.pairPauseReason }
                    : {}),
                ...(stopped || pair.pairStopRequested === true ? { pairStopRequested: true } : {}),
            };
        }
    } catch {
        // Missing, conflicting, or inaccessible evidence is not writable ownership.
        return;
    }
    // Do not hide a failure to persist RunWield-owned state as missing evidence.
    if (recoveredWorkflow) {
        if (options.persist === false) session.restoreActiveExecutionWorkflow(recoveredWorkflow, null);
        else session.setActiveExecutionWorkflow(recoveredWorkflow);
    }
}

/** Normalize a saved path without changing Session ownership. */
export async function normalizeExecutionWorkflowSnapshot({ workflow }: ExecutionWorkflowSnapshot, cwd: string) {
    if (workflow?.executionCwd) {
        try {
            const executionCwd = await fsRealpath(workflow.executionCwd);
            if ((await fsRealpath(cwd)) === executionCwd) workflow = { ...workflow, executionCwd: cwd };
        } catch (error) {
            // Publication cleanup can remove the saved execution checkout.
            if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
        }
    }
    return workflow;
}

async function proveLegacyGitExecution(cwd: string, planId: string, planName: string) {
    const candidates = (await readCheckoutWorktrees(cwd)).filter(
        (entry) => entry.planId === planId && entry.status === "active",
    );
    if (candidates.length !== 1 || candidates[0].planName !== planName) return null;
    const entry = candidates[0];
    const attached = await inspectAttachedWorktreeHead(cwd, entry);
    return attached.kind === "attached"
        ? {
              attemptId: entry.id,
              branch: attached.branch,
              path: attached.path,
              executionBaselineTree: entry.executionBaselineTree,
          }
        : null;
}

/** Restore durable execution ownership and optional Pair context before root activation. */
export function resolvePersistedExecutionRootConfiguration(hostedSession: HostedSession) {
    const checkpoint = restorePairExecutionState(hostedSession);
    const workflow = hostedSession.getActiveExecutionWorkflow?.() || null;
    const persistedAgent = readPersistedActiveAgentName(hostedSession.getRootSessionManager());
    // Semantic repair owns this root until its focused repair turn is complete.
    const agentName =
        persistedAgent === agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER
            ? persistedAgent
            : executionRoles.activeRuntimeAgent(workflow) || "";
    if (!workflow || !agentName) return null;
    const existingProjectState = hostedSession.getProjectStateContext?.() || "";
    const checkpointContext = checkpoint ? formatPairCheckpointContext(checkpoint) : "";
    return {
        agentName,
        cwd: workflow.executionCwd || hostedSession.cwd,
        projectStateContext: existingProjectState
            ? `${existingProjectState}\n\n${checkpointContext}`
            : checkpointContext,
        ...(workflow.collaborationStyle === "pair" ? { usePairCheckpointTool: true as const } : {}),
    };
}
