import { captureForegroundProcess } from "@runwield/resources/process";
import { realpath as fsRealpath } from "node:fs/promises";
import { parseProjectId } from "@runwield/projects";
import type { HostedSession } from "@runwield/session-runtime/host";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { isAcceptedRootTaskCompletionEntry } from "@runwield/workflow/completion-outbox";
import { readExecutionWorkflowSnapshot } from "./execution-workflow-session.ts";
import { readPersistedActiveAgentName } from "./active-agent-session.ts";
import { readPersistedWorkflowContext } from "./workflow-context-session.ts";
import { readPlanAssociations } from "./plan-association.ts";
import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { openCheckoutWorkflow } from "../workflow/checkout-workflow.ts";
import { resolveActiveWorkflowRuntimeAgent, resolvePlanExecutionRuntimeAgent } from "../workflow/execution-agent.ts";
import {
    formatPairCheckpointContext,
    readCurrentPairCheckpoint,
    restorePairExecutionState,
} from "./pair-checkpoint-session.ts";
import { AGENTS } from "./agent-registry.ts";
import { createPairCheckpointTool } from "../../tools/pair-checkpoint.ts";

interface LifecycleEntry {
    type: string;
    customType?: string;
    data?: { state?: string; reason?: string; decision?: string; planId?: string; purpose?: string };
}

/** Restore only while the caller holds the managed Session writer lock. */
interface RestoreExecutionWorkflowOptions {
    persist?: boolean;
}

export async function restoreExecutionWorkflow(
    session: HostedSession,
    options: RestoreExecutionWorkflowOptions = {},
): Promise<void> {
    const manager = session.getRootSessionManager();
    const snapshot = readExecutionWorkflowSnapshot(manager);
    if (snapshot) {
        // Restore the Session's saved Agent context. Workflow operations separately reopen its bound attempt.
        const workflow = snapshot.workflow;
        if (workflow?.executionCwd) {
            try {
                const executionCwd = await fsRealpath(workflow.executionCwd);
                // Keep the current root spelling when it already names this checkout.
                if ((await fsRealpath(session.cwd)) === executionCwd) workflow.executionCwd = session.cwd;
            } catch (error) {
                // Publication cleanup may remove the checkout before the Session saves its terminal state.
                // Retain the snapshot so recovery can inspect publication evidence without replaying it.
                if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
            }
        }
        session.restoreActiveExecutionWorkflow(workflow, null);
        return;
    }
    // Missing state is not permission to retain another generation's ownership.
    session.restoreActiveExecutionWorkflow(null, null);
    if (!manager) return;
    // A legacy Pair journal owns the complete choice, counter, and pause state.
    // Root configuration restores it; do not replace it with inferred defaults.
    if (readCurrentPairCheckpoint(session)) return;
    const owner = readPersistedActiveAgentName(manager);
    if (owner !== "plan-engineer" && owner !== "frontend-engineer") return;
    const context = readPersistedWorkflowContext(manager as SessionManager);
    const entries = manager.getBranch?.() || [];
    const association = readPlanAssociations(entries).at(-1);
    if (
        !association ||
        association.purpose !== "execution" ||
        !context?.planName ||
        context.planName !== association.planName ||
        (context.planId && context.planId !== association.planId)
    )
        return;
    // A new typed execution association starts a new attempt. Older terminal
    // events do not release that attempt; later events must never be inferred away.
    const lifecycleEntries = entries as LifecycleEntry[];
    const associationIndex = lifecycleEntries.findLastIndex(
        (entry) =>
            entry.type === "custom" &&
            entry.customType === "runwield.plan_association" &&
            entry.data?.planId === association.planId &&
            entry.data.purpose === "execution",
    );
    for (const entry of lifecycleEntries.slice(associationIndex + 1)) {
        if (entry.type !== "custom") continue;
        if (isAcceptedRootTaskCompletionEntry(entry)) return;
        if (
            entry.customType === "runwield.pair_checkpoint" &&
            (entry.data?.decision === "stop" || (entry.data?.state === "cleared" && entry.data.reason !== "superseded"))
        )
            return;
    }
    let recoveredWorkflow: ActiveExecutionWorkflow | null = null;
    try {
        const candidates = (await readCheckoutWorktrees(session.cwd)).filter(
            (entry) => entry.planId === association.planId && entry.status === "active",
        );
        if (candidates.length !== 1) return;
        const entry = candidates[0];
        if (entry.status !== "active" || entry.planName !== association.planName) return;
        const output = await captureForegroundProcess("git", {
            cwd: session.cwd,
            args: ["worktree", "list", "--porcelain"],
        });
        if (output.code !== 0) return;
        const expectedPath = await fsRealpath(entry.path);
        let attachedCount = 0;
        for (const block of new TextDecoder().decode(output.stdout).trim().split(/\n\n+/)) {
            const lines = block.split("\n");
            const path = lines.find((line) => line.startsWith("worktree "))?.slice(9);
            if (
                path &&
                lines.includes(`branch refs/heads/${entry.branch}`) &&
                (await fsRealpath(path)) === expectedPath
            )
                attachedCount++;
        }
        if (attachedCount !== 1) return;
        const planWorkflow = await openCheckoutWorkflow({
            cwd: session.cwd,
            planName: association.planName,
            planId: association.planId,
            projectId: parseProjectId(session.getManagedMetadata()?.projectId),
        });
        const attempt = await planWorkflow.resumeAttempt({ attemptId: entry.id });
        const workflow = attempt.state;
        const attrs = workflow.triageMeta;
        if (
            workflow.worktreeId !== entry.id ||
            workflow.planName !== association.planName ||
            !workflow.executionCwd ||
            (await fsRealpath(workflow.executionCwd)) !== expectedPath ||
            attrs.planId !== association.planId ||
            !["in_progress", "implemented"].includes(String(attrs.status))
        )
            return;
        const executionAgent = attrs.executionAgent;
        if (executionAgent !== "engineer" && executionAgent !== "frontend-engineer") return;
        if (resolvePlanExecutionRuntimeAgent(executionAgent) !== owner) return;
        const collaboration = attrs.collaborationRecommendation === "pair" ? "pair" : "autonomous";
        recoveredWorkflow = {
            ...workflow,
            executionAgent,
            executionStarted: true,
            collaborationStyle: collaboration,
            collaborationRecommendation: collaboration,
        };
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

/** Restore durable execution ownership and optional Pair context before root activation. */
export function resolvePersistedExecutionRootConfiguration(hostedSession: HostedSession) {
    const checkpoint = restorePairExecutionState(hostedSession);
    const workflow = hostedSession.getActiveExecutionWorkflow?.() || null;
    const persistedAgent = readPersistedActiveAgentName(hostedSession.getRootSessionManager());
    // Semantic repair owns this root until its focused repair turn is complete.
    const agentName =
        persistedAgent === AGENTS.REVIEWER_FEEDBACK_ENGINEER
            ? persistedAgent
            : resolveActiveWorkflowRuntimeAgent(workflow) || "";
    if (!workflow || !agentName) return null;
    const existingProjectState = hostedSession.getProjectStateContext?.() || "";
    const checkpointContext = checkpoint ? formatPairCheckpointContext(checkpoint) : "";
    return {
        agentName,
        cwd: workflow.executionCwd || hostedSession.cwd,
        projectStateContext: existingProjectState
            ? `${existingProjectState}\n\n${checkpointContext}`
            : checkpointContext,
        ...(workflow.collaborationStyle === "pair"
            ? { customTools: [createPairCheckpointTool({ hostedSession })] }
            : {}),
    };
}
