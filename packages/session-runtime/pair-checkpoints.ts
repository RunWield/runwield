import type {
    BrowserPreflightOutcome,
    PairCheckpointResolutionDecision,
    PreparedPairCheckpointReport,
} from "@runwield/tools";
import type { HostedSession } from "./hosted-session.ts";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { SessionTranscriptReader, TranscriptRecord } from "./transcript-records.ts";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { readRequestAttemptEntries, type RequestAttemptEntry } from "./request-attempts.ts";
import { executionRoles } from "@runwield/workflow/decisions";
import { workflowAttemptKey } from "@runwield/workflow/events";
import { isAcceptedRootTaskCompletionEntry } from "@runwield/workflow/completion-outbox";
import { readExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";
import { readPersistedActiveAgentName } from "./session-agent-selection.ts";

const PAIR_CHECKPOINT_CUSTOM_TYPE = "runwield.pair_checkpoint";

export interface PairCheckpointReport extends PreparedPairCheckpointReport {
    browserPreflightOutcome?: BrowserPreflightOutcome;
}

type PairRequestProvenance = {
    runtimeTurnId: string;
    requestId: string;
    attemptId: string;
    dispatchKind: RequestAttemptEntry["dispatchKind"];
    promptMode: RequestAttemptEntry["promptMode"];
};

type PairReportedEvent = {
    version: 1;
    state: "reported";
    checkpointId: string;
    checkpointNumber: number;
    timestampMs: number;
    workflowAttemptKey: string;
    workflow: ActiveExecutionWorkflow;
    report: PairCheckpointReport;
    source: PairRequestProvenance;
};

type PairResolvedEvent = {
    version: 1;
    state: "resolved";
    checkpointId: string;
    timestampMs: number;
    workflowAttemptKey: string;
    workflow: ActiveExecutionWorkflow;
    decision: PairCheckpointResolutionDecision;
    revisionDirection?: string;
    userTurn: PairRequestProvenance;
};

type PairClearedEvent = {
    version: 1;
    state: "cleared";
    checkpointId: string;
    timestampMs: number;
    reason: "superseded" | "task_completion_accepted" | "workflow_cleared";
};

type PairCheckpointJournalEvent = PairReportedEvent | PairResolvedEvent | PairClearedEvent;

interface LegacyPairRecoveryEntry {
    type?: string;
    customType?: string;
    data?: { state?: string; reason?: string; decision?: string; checkpointId?: string };
}

type PairCheckpointSessionEntry = {
    type?: string;
    customType?: string;
    data?: PairCheckpointJournalEvent | null;
};

export type CurrentPairCheckpoint = {
    report: PairReportedEvent;
    resolution: PairResolvedEvent | null;
};

type RecordPairCheckpointReportArgs = {
    hostedSession: HostedSession;
    toolCallId: string;
    report: PairCheckpointReport;
    timestampMs?: number;
};

type ResolvePairCheckpointArgs = {
    hostedSession: HostedSession;
    checkpointId: string;
    decision: PairCheckpointResolutionDecision;
    workflow: ActiveExecutionWorkflow;
    revisionDirection?: string;
    timestampMs?: number;
};

export type ResolvePairCheckpointResult =
    | { ok: true; checkpoint: CurrentPairCheckpoint }
    | {
          ok: false;
          reason:
              | "checkpoint_missing"
              | "checkpoint_stale"
              | "workflow_mismatch"
              | "user_turn_required"
              | "later_user_turn_required"
              | "checkpoint_already_resolved";
      };

function getSessionManager(hostedSession: HostedSession) {
    return hostedSession.getRootSessionManager?.() || null;
}

function getEntries(sessionManager: SessionTranscriptReader | null): PairCheckpointSessionEntry[] {
    if (!sessionManager) return [];
    const entries = sessionManager.getBranch?.() || sessionManager.getEntries?.() || [];
    return Array.isArray(entries) ? (entries as PairCheckpointSessionEntry[]) : [];
}

function isReportedEvent(event: PairCheckpointJournalEvent | null | undefined): event is PairReportedEvent {
    return (
        event?.version === 1 &&
        event.state === "reported" &&
        typeof event.checkpointId === "string" &&
        Number.isInteger(event.checkpointNumber) &&
        event.checkpointNumber > 0 &&
        typeof event.workflowAttemptKey === "string" &&
        typeof event.workflow?.planName === "string" &&
        typeof event.report?.summary === "string" &&
        typeof event.report.final === "boolean" &&
        typeof event.source?.runtimeTurnId === "string" &&
        typeof event.source.requestId === "string" &&
        typeof event.source.attemptId === "string"
    );
}

function isResolvedEvent(event: PairCheckpointJournalEvent | null | undefined): event is PairResolvedEvent {
    return (
        event?.version === 1 &&
        event.state === "resolved" &&
        typeof event.checkpointId === "string" &&
        typeof event.workflowAttemptKey === "string" &&
        typeof event.workflow?.planName === "string" &&
        ["continue", "revise", "switch_to_autonomous", "stop"].includes(event.decision) &&
        typeof event.userTurn?.runtimeTurnId === "string" &&
        typeof event.userTurn.requestId === "string" &&
        typeof event.userTurn.attemptId === "string"
    );
}

function isClearedEvent(event: PairCheckpointJournalEvent | null | undefined): event is PairClearedEvent {
    return event?.version === 1 && event.state === "cleared" && typeof event.checkpointId === "string";
}

function currentRequestProvenance(
    hostedSession: HostedSession,
    requireActiveTurn = true,
): PairRequestProvenance | null {
    const sessionManager = getSessionManager(hostedSession);
    const attempt = sessionManager ? readRequestAttemptEntries(sessionManager).at(-1) : null;
    if (!attempt || attempt.phase !== "started") return null;
    const runtimeTurnId =
        hostedSession.getActiveTurnId?.() || (requireActiveTurn ? "" : `generated:${attempt.requestId}`);
    if (!runtimeTurnId) return null;
    return {
        runtimeTurnId,
        requestId: attempt.requestId,
        attemptId: attempt.attemptId,
        dispatchKind: attempt.dispatchKind,
        promptMode: attempt.promptMode,
    };
}

/** Read the latest report and its resolution from the selected branch or legacy flat transcript. */
export function readCurrentPairCheckpoint(
    sessionManagerOrHostedSession: SessionTranscriptReader | HostedSession | null,
    afterEntryIndex = -1,
): CurrentPairCheckpoint | null {
    const sessionManager =
        sessionManagerOrHostedSession && "getRootSessionManager" in sessionManagerOrHostedSession
            ? getSessionManager(sessionManagerOrHostedSession)
            : sessionManagerOrHostedSession;
    let current: CurrentPairCheckpoint | null = null;
    for (const entry of getEntries(sessionManager).slice(afterEntryIndex + 1)) {
        if (entry.type !== "custom" || entry.customType !== PAIR_CHECKPOINT_CUSTOM_TYPE) continue;
        const event = entry.data;
        if (isReportedEvent(event)) {
            current = { report: event, resolution: null };
            continue;
        }
        if (
            isResolvedEvent(event) &&
            current?.report.checkpointId === event.checkpointId &&
            pairWorkflowsMatch(
                current.report.workflow,
                current.report.workflowAttemptKey,
                event.workflow,
                event.workflowAttemptKey,
            )
        ) {
            current = { ...current, resolution: event };
            continue;
        }
        if (isClearedEvent(event) && current?.report.checkpointId === event.checkpointId) current = null;
    }
    return current;
}

/** Record the report against the active attempt, superseding the previous checkpoint. */
export function recordPairCheckpointReport(args: RecordPairCheckpointReportArgs): CurrentPairCheckpoint {
    const { hostedSession } = args;
    const sessionManager = getSessionManager(hostedSession);
    const workflow = hostedSession.getActiveExecutionWorkflow?.();
    const source = currentRequestProvenance(hostedSession, false);
    if (!sessionManager?.appendCustomEntry || !workflow || !source) {
        throw new Error("pair_checkpoint_report_context_unavailable");
    }
    const previous = readCurrentPairCheckpoint(sessionManager);
    if (previous) {
        sessionManager.appendCustomEntry(PAIR_CHECKPOINT_CUSTOM_TYPE, {
            version: 1,
            state: "cleared",
            checkpointId: previous.report.checkpointId,
            timestampMs: args.timestampMs ?? Date.now(),
            reason: "superseded",
        } satisfies PairClearedEvent);
    }
    const checkpointNumber = (workflow.pairCheckpointCount || 0) + 1;
    const checkpointWorkflow = { ...workflow, pairCheckpointCount: checkpointNumber };
    delete checkpointWorkflow.pairPauseReason;
    delete checkpointWorkflow.pairStopRequested;
    hostedSession.setActiveExecutionWorkflow(checkpointWorkflow);
    const event: PairReportedEvent = {
        version: 1,
        state: "reported",
        checkpointId: `${args.toolCallId || "pair-checkpoint"}:${crypto.randomUUID()}`,
        checkpointNumber,
        timestampMs: args.timestampMs ?? Date.now(),
        workflowAttemptKey: workflowAttemptKey(checkpointWorkflow),
        workflow: checkpointWorkflow,
        report: { ...args.report, evidence: args.report.evidence ? [...args.report.evidence] : undefined },
        source,
    };
    sessionManager.appendCustomEntry(PAIR_CHECKPOINT_CUSTOM_TYPE, event);
    return { report: event, resolution: null };
}

/** Record a decision from a later original interactive request for the same workflow attempt. */
export function resolvePairCheckpoint(args: ResolvePairCheckpointArgs): ResolvePairCheckpointResult {
    const { hostedSession } = args;
    const sessionManager = getSessionManager(hostedSession);
    const saved = readCurrentPairCheckpoint(sessionManager);
    if (!saved) return { ok: false, reason: "checkpoint_missing" };
    if (saved.report.checkpointId !== args.checkpointId) return { ok: false, reason: "checkpoint_stale" };
    const current = pairCheckpointForWorkflow(saved, args.workflow);
    if (!current) return { ok: false, reason: "workflow_mismatch" };
    const userTurn = currentRequestProvenance(hostedSession);
    if (!userTurn || userTurn.dispatchKind !== "interactive" || userTurn.promptMode !== "original") {
        return { ok: false, reason: "user_turn_required" };
    }
    if (
        userTurn.runtimeTurnId === current.report.source.runtimeTurnId ||
        userTurn.requestId === current.report.source.requestId
    ) {
        return { ok: false, reason: "later_user_turn_required" };
    }
    if (
        current.resolution?.userTurn.requestId === userTurn.requestId ||
        (current.resolution && current.resolution.decision !== "stop" && args.decision !== "revise")
    ) {
        return { ok: false, reason: "checkpoint_already_resolved" };
    }
    const event: PairResolvedEvent = {
        version: 1,
        state: "resolved",
        checkpointId: current.report.checkpointId,
        timestampMs: args.timestampMs ?? Date.now(),
        workflowAttemptKey: workflowAttemptKey(args.workflow),
        workflow: { ...args.workflow },
        decision: args.decision,
        ...(args.revisionDirection ? { revisionDirection: args.revisionDirection } : {}),
        userTurn,
    };
    sessionManager?.appendCustomEntry!(PAIR_CHECKPOINT_CUSTOM_TYPE, event);
    return { ok: true, checkpoint: { report: current.report, resolution: event } };
}

/** Carry the report and any resolution into a replacement transcript without changing provenance. */
export function recordPairCheckpointSnapshot(hostedSession: HostedSession, checkpoint: CurrentPairCheckpoint): void {
    const sessionManager = getSessionManager(hostedSession);
    if (!sessionManager?.appendCustomEntry) return;
    sessionManager.appendCustomEntry(PAIR_CHECKPOINT_CUSTOM_TYPE, checkpoint.report);
    if (checkpoint.resolution) {
        sessionManager.appendCustomEntry(PAIR_CHECKPOINT_CUSTOM_TYPE, checkpoint.resolution);
    }
}

/** End the current checkpoint with a durable reason for recovery. */
export function clearPairCheckpoint(
    hostedSession: HostedSession,
    reason: PairClearedEvent["reason"],
    timestampMs = Date.now(),
): void {
    const sessionManager = getSessionManager(hostedSession);
    const current = readCurrentPairCheckpoint(sessionManager);
    if (!current || !sessionManager?.appendCustomEntry) return;
    sessionManager.appendCustomEntry(PAIR_CHECKPOINT_CUSTOM_TYPE, {
        version: 1,
        state: "cleared",
        checkpointId: current.report.checkpointId,
        timestampMs,
        reason,
    } satisfies PairClearedEvent);
}

/** Identify a Pair stop or terminal clear that prevents legacy workflow inference. */
export function blocksPairWorkflowRecovery(entry: TranscriptRecord, current?: CurrentPairCheckpoint | null): boolean {
    const journal = entry as LegacyPairRecoveryEntry;
    return (
        journal.type === "custom" &&
        journal.customType === PAIR_CHECKPOINT_CUSTOM_TYPE &&
        ((journal.data?.decision === "stop" &&
            (!current?.resolution || journal.data.checkpointId !== current.report.checkpointId)) ||
            (journal.data?.state === "cleared" && journal.data.reason !== "superseded"))
    );
}

/** Check that the checkpoint belongs to this Plan and workflow attempt. */
export function pairCheckpointMatchesWorkflow(
    checkpoint: CurrentPairCheckpoint,
    workflow: ActiveExecutionWorkflow,
): boolean {
    return pairWorkflowsMatch(checkpoint.report.workflow, checkpoint.report.workflowAttemptKey, workflow);
}

interface PairAttemptEvidence {
    planId?: string;
    attemptId?: string;
    executionMode?: ActiveExecutionWorkflow["executionMode"];
    startedAt?: number;
    baselineTree?: string;
}

const pairAttemptFields = ["planId", "attemptId", "executionMode", "startedAt", "baselineTree"] as const;

function mergePairAttemptEvidence(...declarations: PairAttemptEvidence[]): PairAttemptEvidence | null {
    const merged: PairAttemptEvidence = {};
    for (const declaration of declarations) {
        for (const field of pairAttemptFields) {
            const value = declaration[field];
            if (value === undefined) continue;
            if (merged[field] !== undefined && merged[field] !== value) return null;
            Object.assign(merged, { [field]: value });
        }
    }
    return merged;
}

function pairJournalEvidence(key: string): PairAttemptEvidence | null {
    const separator = key.indexOf(":");
    if (separator < 0) return {};
    const kind = key.slice(0, separator);
    const value = key.slice(separator + 1);
    switch (kind) {
        case "started": {
            const startedAt = Number(value);
            return Number.isFinite(startedAt) && startedAt >= 0 && value === String(startedAt) ? { startedAt } : null;
        }
        case "tree":
            return value ? { baselineTree: value } : null;
        case "worktree":
            return value ? { attemptId: value, executionMode: "worktree" } : null;
        case "in-place":
            return value ? { attemptId: value, executionMode: "non_git_in_place" } : null;
        case "package":
            return value ? { attemptId: value } : null;
        default:
            return {};
    }
}

function pairAttemptEvidence(workflow: ActiveExecutionWorkflow, key: string): PairAttemptEvidence | null {
    const journal = pairJournalEvidence(key);
    if (!journal) return null;
    return mergePairAttemptEvidence(
        {
            planId: workflow.triageMeta?.planId || undefined,
            attemptId: workflow.packageAttemptId || undefined,
            executionMode: workflow.executionMode,
            startedAt: workflow.executionAttemptStartedAtMs,
            baselineTree: workflow.baselineTree || undefined,
        },
        workflow.worktreeId ? { attemptId: workflow.worktreeId, executionMode: "worktree" } : {},
        workflow.inPlaceAttemptId ? { attemptId: workflow.inPlaceAttemptId, executionMode: "non_git_in_place" } : {},
        workflow.nonGitInPlace ? { executionMode: "non_git_in_place" } : {},
        journal,
    );
}

/** The saved journal can identify a durable attempt even when its older workflow payload omitted the ID. */
export function pairCheckpointAttemptId(checkpoint: CurrentPairCheckpoint): string | undefined {
    return pairAttemptEvidence(checkpoint.report.workflow, checkpoint.report.workflowAttemptKey)?.attemptId;
}

function pairWorkflowsMatch(
    recorded: ActiveExecutionWorkflow,
    recordedKey: string,
    active: ActiveExecutionWorkflow,
    activeKey = workflowAttemptKey(active),
): boolean {
    const saved = pairAttemptEvidence(recorded, recordedKey);
    const current = pairAttemptEvidence(active, activeKey);
    if (!saved || !current || !mergePairAttemptEvidence(saved, current)) return false;
    // Older records can use start or baseline evidence only when both identify the same Plan.
    const sameAttempt =
        saved.attemptId || current.attemptId
            ? Boolean(saved.attemptId && current.attemptId)
            : Boolean(saved.planId) &&
              saved.planId === current.planId &&
              ((saved.startedAt !== undefined && current.startedAt !== undefined) ||
                  (saved.baselineTree !== undefined && current.baselineTree !== undefined));
    return (
        recorded.planName === active.planName &&
        sameAttempt &&
        samePairExecutionPath(recorded.executionCwd, active.executionCwd)
    );
}

/** Apply the journal only where its report and decision agree with the active execution. */
export function pairCheckpointForWorkflow(
    current: CurrentPairCheckpoint,
    workflow: ActiveExecutionWorkflow,
): CurrentPairCheckpoint | null {
    if (!pairCheckpointMatchesWorkflow(current, workflow)) return null;
    const resolution = current.resolution;
    if (resolution && !pairWorkflowsMatch(resolution.workflow, resolution.workflowAttemptKey, workflow))
        return { ...current, resolution: null };
    return current;
}

function samePairExecutionPath(left: string | undefined, right: string | undefined): boolean {
    if (typeof left !== "string" || typeof right !== "string") return false;
    if (!isAbsolute(left) || !isAbsolute(right)) return false;
    try {
        const recordedPath = realpathSync(left);
        return left === right || recordedPath === realpathSync(right);
    } catch {
        return false;
    }
}

/** Read the Pair context for execution ownership already restored by Session Runtime. */
export function restorePairExecutionState(hostedSession: HostedSession): CurrentPairCheckpoint | null {
    const current = readCurrentPairCheckpoint(hostedSession);
    if (!current) return null;
    const snapshot = readExecutionWorkflowSnapshot(hostedSession.getRootSessionManager());
    if (snapshot && !snapshot.workflow) return null;
    if (!snapshot) {
        const owner = readPersistedActiveAgentName(hostedSession.getRootSessionManager() || undefined);
        if (owner && owner !== executionRoles.quickFixAgent && !executionRoles.isPlanRuntimeAgent(owner)) return null;
        let afterReport = false;
        for (const entry of getEntries(getSessionManager(hostedSession))) {
            if (entry.type !== "custom") continue;
            if (
                entry.customType === PAIR_CHECKPOINT_CUSTOM_TYPE &&
                entry.data?.state === "reported" &&
                entry.data.checkpointId === current.report.checkpointId
            ) {
                afterReport = true;
            }
            if (
                afterReport &&
                isAcceptedRootTaskCompletionEntry(entry as Parameters<typeof isAcceptedRootTaskCompletionEntry>[0])
            ) {
                return null;
            }
        }
    }
    const activeWorkflow = hostedSession.getActiveExecutionWorkflow?.();
    return activeWorkflow ? pairCheckpointForWorkflow(current, activeWorkflow) : null;
}

/** Check whether this attempt’s final checkpoint still has a recorded continue decision. */
export function hasFinalPairAssent(hostedSession: HostedSession, workflow: ActiveExecutionWorkflow): boolean {
    const owner = hostedSession.getActiveExecutionWorkflow();
    if (!owner || !pairWorkflowsMatch(owner, workflowAttemptKey(owner), workflow)) return false;
    const current = restorePairExecutionState(hostedSession);
    return current?.report.report.final === true && current.resolution?.decision === "continue";
}

/** Render the checkpoint and any recorded decision for the Agent prompt. */
export function formatPairCheckpointContext(current: CurrentPairCheckpoint): string {
    const report = current.report.report;
    const lines = [
        "### Active Pair checkpoint",
        "",
        `Checkpoint ID: ${current.report.checkpointId}`,
        `Checkpoint number: ${current.report.checkpointNumber}`,
        `Final checkpoint: ${report.final ? "yes" : "no"}`,
        `Report: ${report.summary}`,
    ];
    if (report.nextIncrement) lines.push(`Next increment: ${report.nextIncrement}`);
    if (!current.resolution) {
        lines.push(
            "Decision: pending",
            "",
            "Answer questions without changing files. For a clear direction, call pair_checkpoint with action resolve and this checkpoint ID. Do not infer approval from discussion.",
        );
        return lines.join("\n");
    }
    lines.push(`Recorded decision: ${current.resolution.decision}`);
    if (current.resolution.revisionDirection) {
        lines.push(`Revision direction: ${current.resolution.revisionDirection}`);
    }
    const instruction =
        current.resolution.decision === "stop"
            ? "Pair Execution is stopped. A later user request to resume can resolve this same checkpoint again."
            : current.resolution.decision === "switch_to_autonomous"
              ? "Continue autonomously. Do not report more Pair checkpoints; typed task completion is still required."
              : current.resolution.decision === "revise"
                ? "Apply the recorded revision direction, then report a fresh Pair checkpoint."
                : report.final
                  ? "The final checkpoint is accepted. Submit typed task completion."
                  : "Continue the approved work, then report a fresh Pair checkpoint.";
    lines.push("", instruction);
    return lines.join("\n");
}
