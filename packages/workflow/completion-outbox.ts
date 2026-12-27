/**
 * Durable, consume-once task completion handoff.
 *
 * The outbox keeps an accepted `task_completed` tool call available until its
 * workflow checkpoint or another durable retry point is recorded.
 */

import {
    compareWorkflowAttempts,
    findAcceptedTaskCompletion,
    isAcceptedRootTaskCompletionRecord,
    legacyWorkflowAttemptKey,
    rootTaskCompletionReceipts,
    WORKFLOW_TOOL_EVENT_CUSTOM_TYPE,
    workflowEvents,
    type WorkflowEventJournalReader,
    type WorkflowEventJournalRecord,
    type WorkflowToolEvent,
    type WorkflowTaskCompletionHost,
    type TaskCompletedEventPayload,
} from "./event-queue.ts";
import { isRootOwnedSession, workflowEventSource, type OwningSession } from "./event-owner.ts";
import { isPlanExecutionWorkflow, type ActiveExecutionWorkflow } from "./state.ts";

export const TASK_COMPLETION_CUSTOM_TYPE = "runwield.task_completion";

interface TaskCompletionTranscriptEntry {
    customType?: string;
    data?: { version?: number; state?: string; owner?: string; kind?: string };
}

/** Detect an accepted root completion in either transcript format. */
export function isAcceptedRootTaskCompletionEntry(entry: TaskCompletionTranscriptEntry): boolean {
    const { customType, data } = entry;
    if (!data) return false;
    if (customType === TASK_COMPLETION_CUSTOM_TYPE)
        return data.state === "accepted" && (data.owner === undefined || data.owner === "root");
    return customType === WORKFLOW_TOOL_EVENT_CUSTOM_TYPE && isAcceptedRootTaskCompletionRecord(data);
}

type AcceptedTaskCompletionEvent = {
    version: 1;
    state: "accepted";
    completionId: string;
    agentName: string;
    report: string;
    noRepoChanges?: boolean;
    timestampMs: number;
    owner: "root";
    workflow: ActiveExecutionWorkflow;
    validationGeneration?: string;
};

type ConsumedTaskCompletionEvent = {
    version: 1;
    state: "consumed";
    completionId: string;
    timestampMs: number;
};

export type PendingTaskCompletionClaim = {
    completionId: string | null;
    agentName: string;
    report: string;
    noRepoChanges?: boolean;
    timestampMs: number;
    owningSession: OwningSession;
    workflow: ActiveExecutionWorkflow | null;
    durable: boolean;
    validationGeneration?: string;
    workflowToolEvent?: WorkflowToolEvent;
};

type RecordTaskCompletionArgs = {
    hostedSession: WorkflowTaskCompletionHost;
    toolCallId: string;
    agentName: string;
    report: string;
    noRepoChanges?: boolean;
    timestampMs: number;
};

function isAcceptedEvent(event: WorkflowEventJournalRecord): event is AcceptedTaskCompletionEvent {
    const workflow = "workflow" in event ? event.workflow : null;
    return (
        event.version === 1 &&
        event.state === "accepted" &&
        "completionId" in event &&
        typeof event.completionId === "string" &&
        (!("validationGeneration" in event) ||
            event.validationGeneration === undefined ||
            typeof event.validationGeneration === "string") &&
        "agentName" in event &&
        typeof event.agentName === "string" &&
        "report" in event &&
        typeof event.report === "string" &&
        (!("noRepoChanges" in event) ||
            event.noRepoChanges === undefined ||
            typeof event.noRepoChanges === "boolean") &&
        "timestampMs" in event &&
        typeof event.timestampMs === "number" &&
        "owner" in event &&
        event.owner === "root" &&
        workflow !== null &&
        typeof workflow === "object" &&
        "planName" in workflow &&
        typeof workflow.planName === "string" &&
        "executionAgent" in workflow &&
        (workflow.executionAgent === "engineer" || workflow.executionAgent === "frontend-engineer")
    );
}

function isConsumedEvent(event: WorkflowEventJournalRecord): event is ConsumedTaskCompletionEvent {
    return (
        event.version === 1 &&
        event.state === "consumed" &&
        "completionId" in event &&
        typeof event.completionId === "string"
    );
}

function readCompletionJournal(journal: WorkflowEventJournalReader | null) {
    const accepted: AcceptedTaskCompletionEvent[] = [];
    const consumed = new Set<string>();
    for (const record of journal?.read(TASK_COMPLETION_CUSTOM_TYPE) ?? []) {
        if (isAcceptedEvent(record)) accepted.push(record);
        if (isConsumedEvent(record)) consumed.add(record.completionId);
    }
    return { accepted, consumed };
}

function legacyToolCallId(completion: AcceptedTaskCompletionEvent): string | undefined {
    return /^(.*):[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.exec(completion.completionId)?.[1];
}

function sameCompletionWorkflow(
    recorded: ActiveExecutionWorkflow | null,
    current: ActiveExecutionWorkflow | null,
): boolean {
    if (!current) return true;
    if (!recorded) return false;
    const recordedPlan = recorded.triageMeta?.planId;
    const currentPlan = current.triageMeta?.planId;
    return (
        (recordedPlan && currentPlan ? recordedPlan === currentPlan : recorded.planName === current.planName) &&
        compareWorkflowAttempts(recorded, current) === "match" &&
        recorded.validationGeneration === current.validationGeneration &&
        Boolean(recorded.validationContinuation) === Boolean(current.validationContinuation)
    );
}

type TaskCompletionReceipt = WorkflowToolEvent<"task_completed">;

function linkedReceipt(mirror: AcceptedTaskCompletionEvent, receipts: TaskCompletionReceipt[]) {
    const linked = receipts.find((receipt) => receipt.eventId === mirror.completionId);
    if (linked) return linked;
    const toolCallId = legacyToolCallId(mirror);
    if (!toolCallId) return;
    const candidates = receipts.filter(
        (receipt) =>
            (receipt.toolCallId || "task-completed") === toolCallId &&
            receipt.payload?.agentName === mirror.agentName &&
            receipt.payload.message === mirror.report &&
            sameCompletionWorkflow(receipt.workflow, mirror.workflow),
    );
    // Old writers made another mirror when a retry hit the typed duplicate check.
    return (
        candidates.find((receipt) => receipt.acceptedAtMs === mirror.timestampMs) ??
        (candidates.length === 1 ? candidates[0] : undefined)
    );
}

function assertSameCompletion(
    args: RecordTaskCompletionArgs,
    saved: Pick<AcceptedTaskCompletionEvent, "agentName" | "report" | "noRepoChanges"> & {
        workflow: ActiveExecutionWorkflow | null;
    },
    workflow: ActiveExecutionWorkflow | null,
): void {
    if (
        saved.agentName !== args.agentName ||
        saved.report !== args.report ||
        Boolean(saved.noRepoChanges) !== Boolean(args.noRepoChanges) ||
        !sameCompletionWorkflow(saved.workflow, workflow)
    )
        throw new Error(`Task completion tool call ${args.toolCallId} was already accepted with different evidence.`);
}

function matchesActiveWorkflow(event: AcceptedTaskCompletionEvent, activeWorkflow: ActiveExecutionWorkflow): boolean {
    if (
        event.workflow.planName !== activeWorkflow.planName ||
        isPlanExecutionWorkflow(event.workflow) !== isPlanExecutionWorkflow(activeWorkflow)
    )
        return false;
    if (
        event.validationGeneration &&
        activeWorkflow.validationGeneration &&
        event.validationGeneration !== activeWorkflow.validationGeneration
    )
        return false;
    if (Boolean(event.workflow.validationContinuation) !== Boolean(activeWorkflow.validationContinuation)) return false;
    return compareWorkflowAttempts(event.workflow, activeWorkflow) !== "mismatch";
}

/**
 * Record an accepted root completion before the tool reports success. Isolated
 * Agent sessions publish owner-scoped accepted tool events and are intentionally
 * excluded from the root-session outbox.
 */
export function recordAcceptedTaskCompletion(args: RecordTaskCompletionArgs): string | null {
    const { hostedSession, agentName, report, timestampMs } = args;
    const owningSession = workflowEventSource(hostedSession);
    const rootSession = hostedSession.getRootAgentSession();
    const rootOwned = isRootOwnedSession(owningSession, rootSession);
    const workflow = hostedSession.getActiveExecutionWorkflow();
    const journal = hostedSession.getWorkflowEventJournalWriter();
    const legacy = rootOwned ? readCompletionJournal(hostedSession.getWorkflowEventJournalReader()) : undefined;
    const receipts = legacy ? rootTaskCompletionReceipts(hostedSession) : [];
    const receipt = findAcceptedTaskCompletion(hostedSession, args.toolCallId, receipts);
    const mirror = legacy?.accepted.findLast((completion) =>
        receipt
            ? linkedReceipt(completion, receipts)?.eventId === receipt.eventId
            : legacyToolCallId(completion) === (args.toolCallId || "task-completed") &&
              !linkedReceipt(completion, receipts),
    );
    if (receipt) {
        assertSameCompletion(
            args,
            {
                agentName: receipt.payload.agentName,
                report: receipt.payload.message,
                noRepoChanges: receipt.payload.noRepoChanges,
                workflow: receipt.workflow,
            },
            workflow,
        );
        if (receipt.settled || !rootOwned || !receipt.workflow || !journal) return mirror?.completionId ?? null;
    }
    if (mirror) {
        assertSameCompletion(args, mirror, workflow);
        return mirror.completionId;
    }
    const noRepoChanges = args.noRepoChanges === true ? true : undefined;
    const accepted =
        receipt ??
        workflowEvents(hostedSession).publish({
            toolCallId: args.toolCallId,
            kind: "task_completed",
            acceptedAtMs: timestampMs,
            payload: {
                outcome: "task_completed",
                agentName,
                message: report,
                ...(noRepoChanges ? { noRepoChanges: true } : {}),
            },
        });
    let completionId: string | null = null;
    if (rootOwned && accepted.workflow && journal) {
        completionId = accepted.eventId;
        journal.append(TASK_COMPLETION_CUSTOM_TYPE, {
            version: 1,
            state: "accepted",
            completionId,
            agentName,
            report,
            ...(noRepoChanges ? { noRepoChanges: true } : {}),
            timestampMs: accepted.acceptedAtMs,
            owner: "root",
            workflow: accepted.workflow,
            validationGeneration: accepted.workflow.validationGeneration || legacyWorkflowAttemptKey(accepted.workflow),
        } satisfies AcceptedTaskCompletionEvent);
    }

    // Keep the existing in-process fast path and compatibility for sessions that
    // do not have a persisted root SessionManager.
    if (!receipt && owningSession === hostedSession.getActiveSteeringTargetSession())
        hostedSession.recordPendingTaskCompletion(agentName, report, timestampMs, noRepoChanges);
    return completionId;
}

/**
 * Claim the latest matching completion without acknowledging it. The caller must
 * acknowledge only after the existing durable lifecycle checkpoint—or another
 * state from which retry is safe—has been reached.
 */
export function claimPendingTaskCompletion(
    hostedSession: WorkflowTaskCompletionHost,
    owningSession: OwningSession,
): PendingTaskCompletionClaim | null {
    return claimTaskCompletion(hostedSession, owningSession);
}

/** Claim a saved report for one repair without taking unrelated reports. */
export function claimPendingValidationRepairCompletion(
    hostedSession: WorkflowTaskCompletionHost,
    repairGeneration: string,
): PendingTaskCompletionClaim | null {
    return claimTaskCompletion(hostedSession, null, undefined, repairGeneration);
}

interface TaskCompletionTurnScope {
    turnId?: string;
    excludeEventIds: string[];
    previousLegacyIds: ReadonlySet<string>;
}

function claimTaskCompletion(
    hostedSession: WorkflowTaskCompletionHost,
    owningSession: OwningSession,
    scope?: TaskCompletionTurnScope,
    requestedRepairGeneration?: string,
): PendingTaskCompletionClaim | null {
    const activeWorkflow = hostedSession.getActiveExecutionWorkflow();
    const validationRepairGeneration = requestedRepairGeneration ?? activeWorkflow?.validationRepairGeneration;
    const workflowPlanName = hostedSession.getWorkflowContext()?.planName || "";
    const workflowEvent = workflowEvents(hostedSession).claim({
        kinds: ["task_completed"],
        owningSession,
        turnId: scope?.turnId,
        excludeEventIds: scope?.excludeEventIds,
        validationRepairGeneration,
        ...(activeWorkflow?.validationGeneration ? { validationGeneration: activeWorkflow.validationGeneration } : {}),
    });
    if (workflowEvent?.kind === "task_completed") {
        const eventWorkflow = workflowEvent.workflow;
        if (
            !activeWorkflow ||
            !eventWorkflow ||
            eventWorkflow.planName === activeWorkflow.planName ||
            !workflowPlanName ||
            eventWorkflow.planName === workflowPlanName
        ) {
            hostedSession.consumePendingTaskCompletion(owningSession);
            return completionClaim(workflowEvent, owningSession);
        }
    }
    const legacy = isRootOwnedSession(owningSession, hostedSession.getRootAgentSession())
        ? readCompletionJournal(hostedSession.getWorkflowEventJournalReader())
        : undefined;
    const receipts = legacy ? rootTaskCompletionReceipts(hostedSession) : [];
    const accepted = legacy?.accepted.findLast((event) => {
        if (scope?.previousLegacyIds.has(event.completionId)) return false;
        if (validationRepairGeneration && event.workflow.validationRepairGeneration !== validationRepairGeneration)
            return false;
        if (legacy.consumed.has(event.completionId) || linkedReceipt(event, receipts)) return false;
        if (activeWorkflow) return matchesActiveWorkflow(event, activeWorkflow);
        return !workflowPlanName || event.workflow.planName === workflowPlanName;
    });
    if (accepted) {
        // Clear only the volatile mirror owned by this consumer. The JSONL event
        // remains pending until acknowledgeTaskCompletion is called.
        hostedSession.consumePendingTaskCompletion(owningSession);
        return {
            completionId: accepted.completionId,
            agentName: accepted.agentName,
            report: accepted.report,
            ...(accepted.noRepoChanges === true ? { noRepoChanges: true } : {}),
            timestampMs: accepted.timestampMs,
            owningSession,
            workflow: { ...accepted.workflow },
            durable: true,
            validationGeneration: accepted.validationGeneration,
        };
    }

    // A volatile mirror has no call or turn identity for a fresh dispatch to verify.
    const volatile =
        scope || validationRepairGeneration || isPlanExecutionWorkflow(activeWorkflow)
            ? null
            : hostedSession.consumePendingTaskCompletion(owningSession);
    if (!volatile) return null;
    return {
        completionId: null,
        agentName: volatile.agentName,
        report: volatile.report,
        ...(volatile.noRepoChanges === true ? { noRepoChanges: true } : {}),
        timestampMs: volatile.timestampMs,
        owningSession,
        workflow: activeWorkflow ? { ...activeWorkflow } : null,
        durable: false,
        validationGeneration: activeWorkflow?.validationGeneration,
    };
}

/** Listen only for reports accepted during a fresh Agent turn. */
export function openTaskCompletionTurn(
    hostedSession: WorkflowTaskCompletionHost,
    owningSession: OwningSession,
    turnId?: string,
) {
    const events = workflowEvents(hostedSession);
    const scope: TaskCompletionTurnScope = {
        turnId,
        excludeEventIds: events.pending().map((event) => event.eventId),
        previousLegacyIds: new Set(
            readCompletionJournal(hostedSession.getWorkflowEventJournalReader()).accepted.map(
                (event) => event.completionId,
            ),
        ),
    };
    return {
        async wait(signal: AbortSignal): Promise<PendingTaskCompletionClaim> {
            const event = await events.wait({
                kinds: ["task_completed"],
                owningSession,
                turnId,
                excludeEventIds: scope.excludeEventIds,
                signal,
            });
            hostedSession.consumePendingTaskCompletion(owningSession);
            return completionClaim(event, owningSession);
        },
        claim: () => claimTaskCompletion(hostedSession, owningSession, scope),
    };
}

function completionClaim(event: WorkflowToolEvent, owningSession: OwningSession): PendingTaskCompletionClaim {
    const payload = event.payload as TaskCompletedEventPayload;
    return {
        completionId: event.eventId,
        agentName: payload.agentName,
        report: payload.message,
        ...(payload.noRepoChanges === true ? { noRepoChanges: true } : {}),
        timestampMs: event.acceptedAtMs,
        owningSession,
        workflow: event.workflow ? { ...event.workflow } : null,
        durable: event.owner === "root",
        validationGeneration: event.validationGeneration,
        workflowToolEvent: event,
    };
}

/** Leave the accepted report pending when its consumer could not checkpoint it. */
export function releaseTaskCompletion(
    hostedSession: WorkflowTaskCompletionHost,
    completion: PendingTaskCompletionClaim,
): void {
    if (completion.workflowToolEvent) workflowEvents(hostedSession).release(completion.workflowToolEvent);
}

export function acknowledgeTaskCompletion(
    hostedSession: WorkflowTaskCompletionHost,
    completion: PendingTaskCompletionClaim,
    timestampMs = Date.now(),
): void {
    try {
        const journal = hostedSession.getWorkflowEventJournalWriter();
        const legacy = readCompletionJournal(hostedSession.getWorkflowEventJournalReader());
        if (completion.workflowToolEvent) {
            const event = completion.workflowToolEvent;
            if (event.owner === "root" && journal) {
                const receipts = rootTaskCompletionReceipts(hostedSession);
                // The typed event remains pending if a compatibility write fails.
                for (const mirror of legacy.accepted) {
                    if (
                        legacy.consumed.has(mirror.completionId) ||
                        linkedReceipt(mirror, receipts)?.eventId !== event.eventId
                    )
                        continue;
                    journal.append(TASK_COMPLETION_CUSTOM_TYPE, {
                        version: 1,
                        state: "consumed",
                        completionId: mirror.completionId,
                        timestampMs,
                    } satisfies ConsumedTaskCompletionEvent);
                }
            }
            workflowEvents(hostedSession).settle(event, timestampMs);
            return;
        }
        if (!completion.completionId || legacy.consumed.has(completion.completionId)) return;
        if (!journal) throw new Error("Cannot acknowledge durable task completion without a root workflow journal.");
        journal.append(TASK_COMPLETION_CUSTOM_TYPE, {
            version: 1,
            state: "consumed",
            completionId: completion.completionId,
            timestampMs,
        } satisfies ConsumedTaskCompletionEvent);
    } catch (error) {
        releaseTaskCompletion(hostedSession, completion);
        throw error;
    }
}

export function listPendingTaskCompletions(hostedSession: WorkflowTaskCompletionHost): PendingTaskCompletionClaim[] {
    const owningSession = hostedSession.getRootAgentSession();
    const legacy = readCompletionJournal(hostedSession.getWorkflowEventJournalReader());
    const receipts = rootTaskCompletionReceipts(hostedSession);
    const durableIds = new Set(receipts.filter((receipt) => !receipt.settled).map((receipt) => receipt.eventId));
    const typed = workflowEvents(hostedSession)
        .pending()
        .filter((event) => event.kind === "task_completed" && event.owner === "root" && durableIds.has(event.eventId))
        .map((event) => completionClaim(event, owningSession));
    const pendingLegacy = legacy.accepted
        .filter((event) => !legacy.consumed.has(event.completionId) && !linkedReceipt(event, receipts))
        .map((event) => ({
            completionId: event.completionId,
            agentName: event.agentName,
            report: event.report,
            ...(event.noRepoChanges === true ? { noRepoChanges: true } : {}),
            timestampMs: event.timestampMs,
            owningSession,
            workflow: { ...event.workflow },
            durable: true,
            validationGeneration: event.validationGeneration,
        }));
    return [...pendingLegacy, ...typed].sort((left, right) => left.timestampMs - right.timestampMs);
}
