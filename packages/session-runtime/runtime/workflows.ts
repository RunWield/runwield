import { PlanStatuses } from "@runwield/plan-lifecycle";
import {
    reopenSavedPlanReview,
    resolveSavedPlanReview,
    startReopenedPlanExecution,
    type ReopenPlanReviewResult,
    type SavedDraftAction,
} from "./saved-plan-review.ts";
import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { planTriage } from "../plan-review.ts";
import type { EpicContinuationResolution, ValidationRepairHandoff } from "@runwield/workflow/host-contract";
import { readSavedRepairSegment } from "../execution-workflow-recovery.ts";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { executionRoles } from "@runwield/workflow/decisions";
import { planningAgentForPlan } from "@runwield/workflow/routing";
import { retrySessionWorkRecord } from "./work-record-retry.ts";
import { buildPlanConversationRequest, buildReReviewRevisionRequest } from "../plan-review.ts";
import { agentRegistry } from "@runwield/agents";
import { emitSystemStatus } from "../event-publication.ts";
import { emitRunWieldSystemStatus, getCurrentValidationProgress } from "../validation-progress.ts";
import { RuntimeEventTypes } from "../events.ts";
import { readPersistedPendingSegmentContinuationEntry } from "../workflow-context-session.ts";
import { loadPlanActionEvidence, planActionEvidenceMismatch } from "@runwield/workflow/plan-actions";
import { executePlanAction, type PlanActionRequest, type PlanActionResult } from "@runwield/workflow/plan-actions";

import { isRuntimeRootSessionManager } from "./support.ts";
import {
    isEpicGateReadyAfterChildren,
    runEpicGateInSession,
    type RuntimeEpicIntegrationGateOptions,
} from "./epic-gate.ts";

import type { RuntimeServices } from "./base.ts";
import { isManagedOperationFailure } from "./types.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeLifecycle } from "./lifecycle.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";
import type { RuntimeQueues } from "./queues.ts";
import type { RuntimeAgentSettings } from "./agent-settings.ts";
import type { RuntimeTurns } from "./turns.ts";
import { nativePlanningTriage } from "./workflow-options.ts";
import type {
    RuntimeValidationResult,
    RuntimeValidationRepairOptions,
    RuntimeExecutePlanOptions,
    RuntimePlanningOptions,
    RuntimeSlicerOptions,
    RuntimeValidationOptions,
} from "./workflow-options.ts";

const SAVED_APPROVAL_CHANGED = "The saved Plan changed. Review the current Plan before starting.";
function savedPlans(root: string) {
    const project = projects.inspect(root);
    if (!project) throw new Error("This folder has no saved Project.");
    return openPlanStore(project).plans;
}

const { primary: primaryAgentIds } = agentRegistry.ids;

type RuntimeWorkflowOptions =
    | RuntimeExecutePlanOptions
    | RuntimePlanningOptions
    | RuntimeSlicerOptions
    | RuntimeValidationOptions
    | RuntimeEpicIntegrationGateOptions;

type RuntimeEventsDependency = Pick<RuntimeEvents, "emitSessionEvent" | "runBusyOperation">;
type RuntimeLifecycleDependency = Pick<
    RuntimeLifecycle,
    "closeSession" | "createSession" | "materializeDeferredWorkflowSession"
>;
type RuntimeManagedOperationsDependency = Pick<
    RuntimeManagedOperations,
    | "awaitSettlement"
    | "currentCapability"
    | "hasOperation"
    | "isCurrentContext"
    | "runManagedOperation"
    | "runManagedStandaloneMutation"
>;
type RuntimeQueuesDependency = Pick<RuntimeQueues, "removeAllQueueSourceSubscriptions">;
type RuntimeAgentSettingsDependency = Pick<RuntimeAgentSettings, "activateSessionAgent" | "renameSession">;
interface ResumedValidationRepair {
    nextValidation: RuntimeValidationOptions;
}

type RuntimeTurnsDependency = Pick<RuntimeTurns, "rollManagedSessionSegment" | "withSegmentRollover">;

export class RuntimeWorkflows {
    private events!: RuntimeEventsDependency;
    private lifecycle!: RuntimeLifecycleDependency;
    private managedOperations!: RuntimeManagedOperationsDependency;
    private queues!: RuntimeQueuesDependency;
    private settings!: RuntimeAgentSettingsDependency;
    private turns!: RuntimeTurnsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        lifecycle: RuntimeLifecycleDependency,
        managedOperations: RuntimeManagedOperationsDependency,
        queues: RuntimeQueuesDependency,
        settings: RuntimeAgentSettingsDependency,
        turns: RuntimeTurnsDependency,
    ) {
        this.events = events;
        this.lifecycle = lifecycle;
        this.managedOperations = managedOperations;
        this.queues = queues;
        this.settings = settings;
        this.turns = turns;
    }
    async retryWorkRecord(sessionId: string, planName: string) {
        const session = this.services.sessionHost.requireSession(sessionId);
        return await this.runWorkflowOperation(
            session,
            "retryWorkRecord",
            {},
            async () => {
                return await retrySessionWorkRecord(session, planName);
            },
            false,
        );
    }

    async runWorkflowOperation<T>(
        session: import("../host.ts").HostedSession,
        _operationName: string,
        options: RuntimeWorkflowOptions,
        operation: () => Promise<T>,
        activateAgent = true,
    ): Promise<T> {
        await this.lifecycle.materializeDeferredWorkflowSession(session);
        const managed = session.getManagedMetadata?.();
        if (!managed) return await this.events.runBusyOperation(session.id, operation);
        const currentCapability = this.managedOperations.currentCapability(session.id);
        if (this.managedOperations.hasOperation(session.id)) {
            if (currentCapability && this.managedOperations.isCurrentContext(session.id, currentCapability)) {
                return await this.events.runBusyOperation(session.id, operation);
            }
            await this.managedOperations.awaitSettlement(session.id);
            return await this.runWorkflowOperation(session, _operationName, options, operation, activateAgent);
        }
        const result = await this.managedOperations.runManagedOperation(
            session.id,
            {
                name: "workflow_operation",
                emitPromptEvents: false,
                options: {
                    agentName: "agentName" in options ? options.agentName : undefined,
                    initialRequest: "initialRequest" in options ? options.initialRequest : undefined,
                },
                activateAgent,
            },
            async () => await operation(),
        );
        if (isManagedOperationFailure(result)) throw new Error(result.error);
        return result;
    }

    private readonly reopeningPlanReviews = new Set<string>();
    private readonly recoveringAcceptedReviews = new Map<string, Promise<"absent" | "handled">>();

    private lastPlanReview(session: import("../host.ts").HostedSession, owned = false) {
        const managed = session.getManagedMetadata();
        if (!managed) return undefined;
        return this.services.remotePersistence
            ? (owned ? this.services.remotePersistence.records(session) : managed.remoteRecords)?.lastPlanReview
            : (session.lastSavedPlanReview ??
                  (session.getRootSessionManager()
                      ? null
                      : this.services.sessionStore?.getLastPlanReview(managed.runwieldSessionId, managed.projectId)));
    }

    private recordHandledPlanReview(
        session: import("../host.ts").HostedSession,
        reference: import("@runwield/session-runtime/persistence").LastPlanReviewReference,
        operationId: string,
    ) {
        const { planId, planName, planningAgentName, submission } = reference;
        if (submission?.operationId !== operationId) return;
        session.getManagedOperationCapability()?.recordLastPlanReview?.({
            planId,
            planName,
            planningAgentName,
            submission,
            handledOperationId: operationId,
        });
    }

    async recoverAcceptedPlanReview(sessionId: string, refreshRemote = false): Promise<"absent" | "handled"> {
        const prior = this.recoveringAcceptedReviews.get(sessionId);
        if (prior) return await prior;
        const session = this.services.sessionHost.getSession(sessionId);
        const managed = session?.getManagedMetadata();
        if (!session || !managed || this.managedOperations.hasOperation(sessionId)) return "absent";
        const recovery = async (): Promise<"absent" | "handled"> => {
            // Reattachment already loaded the saved review. An explicit reopen can follow a later review.
            const reference =
                refreshRemote && this.services.remotePersistence
                    ? (await this.services.remotePersistence.readSessionRecords(session)).lastPlanReview
                    : this.lastPlanReview(session);
            const submission = reference?.submission;
            if (!submission || reference.handledOperationId === submission.operationId) return "absent";
            return await this.continueAcceptedPlanReview(session, submission);
        };
        const pending = recovery();
        this.recoveringAcceptedReviews.set(sessionId, pending);
        try {
            return await pending;
        } finally {
            this.recoveringAcceptedReviews.delete(sessionId);
        }
    }

    private async continueAcceptedPlanReview(
        session: import("../host.ts").HostedSession,
        submission: import("@runwield/plan-lifecycle").ReviewAnswerReference,
    ): Promise<"absent" | "handled"> {
        const reference = this.lastPlanReview(session);
        if (reference?.submission?.operationId !== submission.operationId) return "absent";
        // Only a persisted handoff can authorize resuming an interrupted launch.
        const resumed = await this.resumePendingExecutionSegmentHandoff(session, {}, submission.operationId);
        if (!resumed) return "absent";
        if (resumed.error) throw new Error(resumed.error);
        if (resumed.executionComplete) {
            await this.runValidation(session.id, {
                planName: resumed.executionContext?.planName ?? reference.planName,
                executionContext: resumed.executionContext,
            });
        }
        return "handled";
    }

    async reopenPlanReview(
        sessionId: string,
        runtime: import("../session-runtime.ts").SessionRuntime,
    ): Promise<ReopenPlanReviewResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { kind: "no_reference", message: "This Session is not available." };
        const active = [...session.getActiveInteractions().values()].find(
            (entry) => entry.request?.type === "plan_review",
        );
        if (active) {
            return active.request?.reviewUrl
                ? { kind: "live", message: "The current Plan review is open.", url: active.request.reviewUrl }
                : { kind: "starting", message: "The current Plan review is starting." };
        }
        if (
            this.reopeningPlanReviews.has(sessionId) ||
            session.isTurnActive() ||
            this.managedOperations.hasOperation(sessionId) ||
            session.getActiveInteractions().size
        ) {
            return { kind: "busy", message: "This Session is busy with other work." };
        }
        const managed = session.getManagedMetadata?.();
        const reference = managed
            ? this.services.sessionStore?.getLastPlanReview(managed.runwieldSessionId, managed.projectId)
            : null;
        if (!reference && !this.services.remotePersistence)
            return { kind: "no_reference", message: "This Session has no previous Plan review." };
        this.reopeningPlanReviews.add(sessionId);
        try {
            if ((await this.recoverAcceptedPlanReview(sessionId, true)) === "handled")
                return { kind: "complete", message: "The accepted Plan review was recovered." };
            const result = await this.runWorkflowOperation(
                session,
                "reopenPlanReview",
                {},
                async () => {
                    const current = this.lastPlanReview(session, true);
                    if (!current) {
                        return { kind: "no_reference" as const, message: "This Session has no previous Plan review." };
                    }
                    const existing = await resolveSavedPlanReview(session.cwd, current);
                    if (existing.kind !== "found") return existing;
                    return await reopenSavedPlanReview(runtime, session, current);
                },
                false,
            );
            if ("executionToStart" in result && result.executionToStart) {
                await startReopenedPlanExecution(runtime, session, result.executionToStart);
            }
            return { kind: result.kind, message: result.message };
        } catch (error) {
            if (error instanceof Error && error.message === "managed_operation_in_progress") {
                return { kind: "busy", message: "This Session is busy with other work. Try again when it is idle." };
            }
            session.planReviewConversations.failActive(error instanceof Error ? error.message : String(error));
            throw error;
        } finally {
            this.reopeningPlanReviews.delete(sessionId);
        }
    }

    /** Continue a Plan review inside the current managed operation. */
    async continuePlanReviewConversation(
        sessionId: string,
        runtime: import("../session-runtime.ts").SessionRuntime,
        planName: string,
        planningAgentName: string,
    ): Promise<import("@runwield/workflow/events").PlanReviewEventPayload> {
        const session = this.services.sessionHost.requireSession(sessionId);
        const plan = await savedPlans(session.cwd).get(planName);
        if (plan.archived) throw new Error("Restore the Plan before opening review.");
        const result = await reopenSavedPlanReview(runtime, session, {
            planName,
            planId: plan.id,
            planningAgentName,
        });
        // Return approval to the workflow owner so the workflow can roll over the segment after review.
        if (result.executionToStart) {
            const options = result.executionToStart.options;
            const evidence = options.approvalEvidence;
            if (!evidence) throw new Error("The reopened review has no approved execution evidence.");
            return {
                outcome: "approved_execute",
                planName: options.planName,
                approval: evidence,
                triageMeta: options.triageMeta,
                feedback: options.reviewFeedback,
                images: options.reviewImages,
            };
        }
        if (result.kind !== "complete" && result.kind !== "unanswered") throw new Error(result.message);
        return { outcome: result.kind === "unanswered" ? "canceled" : "saved", planName };
    }

    async runPlanAction(sessionId: string, request: PlanActionRequest): Promise<PlanActionResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runPlanAction: session not found");
        return await executePlanAction(session.cwd, request);
    }

    async continueSavedDraft(
        sessionId: string,
        runtime: import("../session-runtime.ts").SessionRuntime,
        planId: string,
        action: SavedDraftAction,
    ) {
        const session = this.services.sessionHost.requireSession(sessionId);
        if (
            session.isTurnActive() ||
            this.managedOperations.hasOperation(sessionId) ||
            session.getActiveInteractions().size
        )
            throw new Error("This Session is busy. Open the Session or try again when it is idle.");
        if (this.services.ownerProcessKind === "workspace") session.localInputSurface = "workspace";
        const plan = await savedPlans(session.cwd).get(planId);
        const result = await this.runWorkflowOperation(
            session,
            "continueSavedDraft",
            {},
            () =>
                reopenSavedPlanReview(
                    runtime,
                    session,
                    {
                        planId: plan.id,
                        planName: plan.name,
                        planningAgentName: planningAgentForPlan(plan),
                    },
                    action,
                ),
            false,
        );
        if (result.executionToStart) await startReopenedPlanExecution(runtime, session, result.executionToStart);
        if (result.kind !== "complete" && result.kind !== "unanswered") throw new Error(result.message);
        return result;
    }

    /** Deliberately open a saved Plan for a new review through the usual review tool. */
    async reviewSavedPlan(sessionId: string, planId: string): Promise<RuntimeValidationResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("Session not found.");
        const { submitPlanForReview } = await import("../plan-review-submission.ts");
        const { workflowEvents } = await import("@runwield/workflow/events");
        const plan = await savedPlans(session.cwd).get(planId);
        const agentName = planningAgentForPlan(plan);
        const reviewed = await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "workflow_operation",
            async (activeSession) => {
                if (this.services.ownerProcessKind === "workspace") activeSession.localInputSurface = "workspace";
                const selected = await savedPlans(activeSession.cwd).get(planId);
                if (
                    selected.archived ||
                    planRevision(selected) !== planRevision(plan) ||
                    !new Set<string>([
                        PlanStatuses.APPROVED,
                        PlanStatuses.READY_FOR_WORK,
                        PlanStatuses.READY_FOR_DECOMPOSITION,
                    ]).has(selected.state.status)
                ) {
                    throw new Error("Plan changed. Refresh before opening review.");
                }
                const toolCallId = crypto.randomUUID();
                const reports = workflowEvents(activeSession);
                const priorEventIds = reports.pending().map((event) => event.eventId);
                const result = await submitPlanForReview({
                    toolCallId,
                    edits: { id: selected.id },
                    hostedSession: activeSession,
                    agentName,
                    intent: "review",
                });
                const event = reports.claim({
                    kinds: ["plan_review"],
                    owningSession: null,
                    excludeEventIds: priorEventIds,
                });
                if (event?.kind !== "plan_review") {
                    throw new Error(result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n"));
                }
                reports.settle(event);
                return event.payload as import("@runwield/workflow/events").PlanReviewEventPayload;
            },
            { activateAgent: false },
        );
        if (isManagedOperationFailure(reviewed)) throw new Error(reviewed.error);
        let outcome = reviewed;
        const conversationTurn = outcome.outcome === "conversation";
        if (outcome.outcome === "feedback" || conversationTurn) {
            outcome = await this.runPlanningAgent(sessionId, {
                agentName,
                planName: plan.name,
                triageMeta: outcome.triageMeta || planTriage(plan),
                intent: "review",
                initialRequest: conversationTurn
                    ? buildPlanConversationRequest({
                          planName: plan.name,
                          feedback: outcome.feedback,
                          prototypeAnnotations: outcome.prototypeAnnotations,
                      })
                    : buildReReviewRevisionRequest(plan, outcome.feedback),
                images: outcome.images,
            }).catch((error: Error) => {
                if (!conversationTurn) throw error;
                emitSystemStatus(session, error.message, { level: "error" });
                return { outcome: "no_call" as const };
            });
            if (conversationTurn && outcome.outcome === "no_call") {
                outcome = await this.runWorkflowOperation(
                    session,
                    "continuePlanReviewConversation",
                    {},
                    async () => {
                        const { rearmPlanReviewConversation } = await import("../session-runtime.ts");
                        return await rearmPlanReviewConversation(session, plan.name, agentName);
                    },
                    false,
                );
            }
        }
        if (outcome.outcome === "product_accepted_continue" && outcome.productHandoff) {
            outcome = await this.runPlanningAgent(sessionId, {
                agentName: outcome.productHandoff.destination,
                planName: outcome.productHandoff.planName,
                triageMeta: outcome.triageMeta || planTriage(plan),
                intent: "resume",
                initialRequest: outcome.productHandoff.initialRequest,
                images: outcome.images,
            });
        }
        if (outcome.outcome === "approved_decompose") {
            return await this.runSlicerAgent(sessionId, {
                planName: outcome.planName || plan.name,
                triageMeta: outcome.triageMeta,
                reviewFeedback: outcome.feedback,
                reviewImages: outcome.images,
                decompositionApproval: outcome.decompositionApproval,
            });
        }
        if (outcome.executionBlocker) emitSystemStatus(session, outcome.executionBlocker, { header: "RunWield" });
        if (outcome.outcome !== "approved_execute") return { kind: outcome.outcome };
        const approval = outcome.approval;
        const approvedPlanId = approval?.planId || outcome.triageMeta?.planId || planId;
        const approved = await savedPlans(session.cwd).get(approvedPlanId);
        const current = await loadPlanActionEvidence(session.cwd, approvedPlanId);
        if (
            !approval ||
            current.kind !== "success" ||
            planActionEvidenceMismatch(current.evidence, approval) ||
            planRevision(approved) !== current.evidence.revision ||
            approvalHash(approved.body) !== approved.state.approvedHash
        ) {
            emitSystemStatus(session, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
            return { kind: "repair_required" as const };
        }
        const evidence = approval;
        const result = await this.executeApprovedPlan(sessionId, {
            planName: approved.name,
            triageMeta: planTriage(approved),
            approvalEvidence: evidence,
            reviewFeedback: outcome.feedback,
            reviewImages: outcome.images,
            reviewPrototypeAnnotations: outcome.prototypeAnnotations,
        });
        if (result.error) throw new Error(result.error);
        return result;
    }

    async executeApprovedPlan(
        sessionId: string,
        options: RuntimeExecutePlanOptions,
        validationOptions?: Pick<RuntimeValidationOptions, "suppressEpicContinuation">,
    ): Promise<RuntimeValidationResult> {
        const result = await this.executePlan(sessionId, options);
        if (result.error || !result.executionComplete) return result;
        return (
            (await this.runValidation(sessionId, {
                planName: options.planName,
                triageMeta: options.triageMeta,
                executionContext: result.executionContext,
                ...validationOptions,
            })) || result
        );
    }

    async executePlan(sessionId: string, options: RuntimeExecutePlanOptions): Promise<RuntimeValidationResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.executePlan: session not found");
        return await this.events.runBusyOperation(sessionId, async () => {
            await this.lifecycle.materializeDeferredWorkflowSession(session);
            const managed = session.getManagedMetadata?.();
            const reviewOperationId = options.approvalEvidence?.reviewOperationId;
            if (managed) {
                const pendingResult = await this.resumePendingExecutionSegmentHandoff(
                    session,
                    options,
                    reviewOperationId,
                );
                if (pendingResult) return pendingResult;
                if (reviewOperationId && this.lastPlanReview(session)?.handledOperationId === reviewOperationId)
                    return { executionComplete: false };
            }
            const planName = options.planName;
            if (!planName) throw new Error("SessionRuntime.executePlan: Plan name is required");
            if (!managed) {
                return await this.runWorkflowOperation(session, "executePlan", options, async () => {
                    const { executePlan } = await import("../interactive-workflow.ts");
                    return await executePlan({ ...options, planName, hostedSession: session });
                });
            }
            const prepared = await this.runWorkflowOperation(session, "prepareExecutePlan", options, async () => {
                session.getManagedOperationCapability?.()?.assertLive();
                const { executePlan } = await import("../interactive-workflow.ts");
                const plan = await savedPlans(session.cwd).get(options.triageMeta?.planId ?? planName);
                if (
                    plan.archived ||
                    plan.name !== planName ||
                    (options.triageMeta?.planId && plan.id !== options.triageMeta.planId)
                ) {
                    throw new Error("Plan identity changed. Refresh before continuing execution.");
                }
                const interrupted = new Set<string>([PlanStatuses.IN_PROGRESS, PlanStatuses.FAILED]).has(
                    plan.state.status,
                );
                const acceptedPreparation =
                    interrupted &&
                    options.approvalEvidence?.status === PlanStatuses.IN_PROGRESS &&
                    Boolean(options.approvalEvidence.reviewOperationId);
                if (interrupted && reviewOperationId && !acceptedPreparation)
                    throw new Error("The accepted Plan changed before execution could start.");
                const reference = reviewOperationId ? this.lastPlanReview(session) : null;
                const approvalImageSegmentId =
                    reference?.submission?.operationId === reviewOperationId
                        ? reference?.approvalImages?.segmentId
                        : undefined;
                return await executePlan({
                    ...options,
                    planName,
                    hostedSession: session,
                    prepareSegmentHandoff: !interrupted || acceptedPreparation,
                    ...(approvalImageSegmentId && { approvalImageSegmentId }),
                    resumePreviousRequest: interrupted && !acceptedPreparation,
                });
            });
            if (!prepared?.executionSegmentHandoff) {
                if (prepared?.error) {
                    console.error("[RunWield] execution_handoff_preparation_failed", prepared.error);
                }
                return prepared;
            }
            await this.turns.rollManagedSessionSegment(sessionId, {
                kind: "execution",
                continuation: prepared.executionSegmentHandoff,
            });
            return (await this.resumePendingExecutionSegmentHandoff(session, options, reviewOperationId)) || prepared;
        });
    }

    async resumePendingExecutionSegmentHandoff(
        session: import("../host.ts").HostedSession,
        options: RuntimeExecutePlanOptions & Pick<RuntimeValidationRepairOptions, "suppressEpicContinuation">,
        reviewOperationId?: string,
    ): Promise<RuntimeValidationResult | null> {
        const managed = session.getManagedMetadata?.();
        if (!managed) return null;
        const result = await this.managedOperations.runManagedStandaloneMutation(
            session.id,
            "workflow_operation",
            async (activeSession) => {
                const manager = activeSession.getRootSessionManager?.();
                const marker = isRuntimeRootSessionManager(manager)
                    ? readPersistedPendingSegmentContinuationEntry(manager)
                    : null;
                const payload = marker?.payload;
                if (
                    reviewOperationId &&
                    marker &&
                    (!payload ||
                        typeof payload !== "object" ||
                        !("reviewOperationId" in payload) ||
                        payload.reviewOperationId !== reviewOperationId)
                ) {
                    const prior = await workflowSegmentHandoffs.resolvePending({
                        marker,
                        projectRoot: activeSession.cwd,
                        runwieldSessionId: managed.runwieldSessionId,
                    });
                    if (prior.kind !== "consumed") throw new Error("Another execution handoff is still pending.");
                    return null;
                }

                const resolved = await workflowSegmentHandoffs.resolvePending({
                    marker,
                    projectRoot: activeSession.cwd,
                    runwieldSessionId: managed.runwieldSessionId,
                    expectedPlanName: options.planName,
                });
                const recordLaunch = () => {
                    if (!reviewOperationId || !isRuntimeRootSessionManager(manager)) return;
                    const latestMarker = readPersistedPendingSegmentContinuationEntry(manager);
                    if (!latestMarker || !workflowSegmentHandoffs.wasDispatched(latestMarker)) return;
                    const reference = this.lastPlanReview(activeSession, true);
                    if (reference) this.recordHandledPlanReview(activeSession, reference, reviewOperationId);
                };
                if (resolved.kind === "absent") return null;
                if (resolved.kind === "consumed") {
                    recordLaunch();
                    if (!resolved.repair) return null;
                    return this.resumeSavedValidationRepair(activeSession.cwd, resolved.repair, options);
                }
                if (resolved.kind === "refresh_required" || resolved.kind === "recovery_required") {
                    throw new Error(resolved.message);
                }
                if (resolved.continuation.kind !== "execution") {
                    return this.resumeSavedValidationRepair(activeSession.cwd, resolved.continuation, options);
                }
                const { executePreparedPlanSegmentHandoff } = await import("../interactive-workflow.ts");
                let continuation = resolved.continuation;
                const imageSegmentId = continuation.approval?.imageSegmentId;
                if (imageSegmentId) {
                    const reference = this.lastPlanReview(activeSession);
                    if (
                        reference?.submission?.operationId !== continuation.reviewOperationId ||
                        reference?.approvalImages?.segmentId !== imageSegmentId
                    )
                        throw new Error("The saved execution handoff no longer matches its Plan review images.");
                    const { sessionImageAttachments } = await import("../image-attachments.ts");
                    const images = sessionImageAttachments.readPlanReview(reference.approvalImages, {
                        runwieldSessionId: managed.runwieldSessionId,
                        store: this.services.sessionStore,
                        manager: isRuntimeRootSessionManager(manager) ? manager : undefined,
                    });
                    continuation = {
                        ...continuation,
                        approval: {
                            feedback: continuation.approval.feedback,
                            images,
                            ...(continuation.approval.prototypeAnnotations?.length
                                ? { prototypeAnnotations: continuation.approval.prototypeAnnotations }
                                : {}),
                        },
                    };
                }
                const execution = await executePreparedPlanSegmentHandoff({
                    continuation,
                    hostedSession: activeSession,
                });
                if (!execution.error && !execution.canceled) recordLaunch();
                return execution;
            },
            { activateAgent: false },
        );
        // The next review may roll another segment once this operation settles.
        return await this.continueAfterSavedRepair(session.id, result);
    }

    async runPlanningAgent(sessionId: string, options: RuntimePlanningOptions) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runPlanningAgent: session not found");
        const { agentName, initialRequest, triageMeta } = options;
        if (!agentName) throw new Error("SessionRuntime.runPlanningAgent: Agent name is required");
        if (typeof initialRequest !== "string")
            throw new Error("SessionRuntime.runPlanningAgent: initial request is required");
        return await this.runWorkflowOperation(session, "runPlanningAgent", options, async () => {
            session.planReviewConversations.canceled = false;
            const { runPlanningAgent } = await import("../interactive-workflow.ts");
            const manager = session.getRootSessionManager();
            try {
                const runTurn = () =>
                    runPlanningAgent({
                        ...options,
                        agentName,
                        initialRequest,
                        triageMeta: nativePlanningTriage(triageMeta),
                        hostedSession: session,
                        sessionManager: isRuntimeRootSessionManager(manager) ? manager : undefined,
                    });
                const { planningWriter } = options;
                const project = planningWriter && projects.inspect(options.cwd ?? session.cwd);
                if (planningWriter) {
                    if (!project || project.id !== planningWriter.projectId)
                        throw new Error("The planning Session belongs to a different Project.");
                    await openPlanStore(project).plans.checkWriter(planningWriter.writer);
                }
                const result = planningWriter
                    ? await session.withPlanningWriter(planningWriter, runTurn)
                    : await runTurn();
                if (session.planReviewConversations.canceled) return { outcome: "canceled" as const };
                if (planningWriter && project && ["no_call", "feedback", "conversation"].includes(result.outcome))
                    await session.keepDraftOpen(project, planningWriter);
                return result;
            } catch (error) {
                if (session.planReviewConversations.canceled) return { outcome: "canceled" as const };
                throw error;
            }
        });
    }

    async runSlicerAgent(sessionId: string, options: RuntimeSlicerOptions) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runSlicerAgent: session not found");
        if (!options.planName) throw new Error("SessionRuntime.runSlicerAgent: Plan name is required");
        const planName = options.planName;
        const { result } = await this.runWorkflowOperation(
            session,
            "runSlicerAgent",
            options,
            async () => {
                const { runSlicerAgent } = await import("../slicer.ts");
                const manager = session.getRootSessionManager();
                const result = await runSlicerAgent({
                    ...options,
                    planName,
                    hostedSession: session,
                    sessionManager: isRuntimeRootSessionManager(manager) ? manager : undefined,
                });
                return { result };
            },
            false,
        );
        return result;
    }

    async runEpicIntegrationGate(
        sessionId: string,
        options: import("./epic-gate.ts").RuntimeEpicIntegrationGateOptions,
    ) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runEpicIntegrationGate: session not found");
        return await this.runWorkflowOperation(session, "runEpicIntegrationGate", options, () =>
            runEpicGateInSession(session, session.cwd, options.epicPlanName),
        );
    }

    async runValidation(
        sessionId: string,
        options: RuntimeValidationOptions,
        startingRepair?: { generation: string; onDispatch: () => void; isDispatched: () => boolean },
    ): Promise<RuntimeValidationResult | null> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runValidation: session not found");
        if (!options.planName) throw new Error("SessionRuntime.runValidation: Plan name is required");
        const planName = options.planName;
        let triageMeta: import("@runwield/workflow/state").TriageMeta | undefined;
        let planContent = options.planContent || "";
        if (options.skipPendingSegmentResume !== true) {
            const pendingResult = await this.resumePendingExecutionSegmentHandoff(session, options);
            if (pendingResult) return pendingResult;
        }
        const result = await this.runWorkflowOperation(session, "runValidation", options, async () => {
            // Resume uses the current document authority, never an old sidebar snapshot's body or status.
            const plan = await savedPlans(session.cwd).get(options.triageMeta?.planId ?? planName);
            if (
                plan.archived ||
                plan.name !== planName ||
                (options.triageMeta?.planId && options.triageMeta.planId !== plan.id)
            ) {
                throw new Error("The saved Plan identity changed. Reopen the Plan before continuing.");
            }
            if (approvalHash(plan.body) !== plan.state.approvedHash) throw new Error(SAVED_APPROVAL_CHANGED);
            planContent = plan.body;
            triageMeta = planTriage(plan);
            const { SYSTEM_SEMANTIC_REVIEW_PORT } = await import("../validation-reviewer.ts");
            const { runWorkflowValidationToStableBoundary } = await import("../interactive-validation.ts");
            const { projectGit } = await import("@runwield/projects");
            const { sessionMechanicalValidation } = await import("../mechanical-validation.ts");
            const validationPorts = {
                git: projectGit,
                localCI: sessionMechanicalValidation,
            };
            const latestResult = await runWorkflowValidationToStableBoundary({
                ...options,
                planName,
                planContent,
                triageMeta,
                hostedSession: session,
                ...validationPorts,
                semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                supportsValidationRepairHandoff: true,
                onSavedRepairDispatch: (generation) => {
                    if (generation === startingRepair?.generation) startingRepair.onDispatch();
                },
                deferStartupPause: startingRepair && (() => !startingRepair.isDispatched()),
            });
            return latestResult;
        });
        if (result.kind === "validation_repair_handoff" && result.validationRepairHandoff) {
            if (result.validationRepairHandoff.repairGeneration === startingRepair?.generation) {
                throw new Error("The selected repair segment is unavailable.");
            }
            return await this.runValidationRepairSegmentHandoff(
                sessionId,
                { ...options, planName, planContent, triageMeta },
                result.validationRepairHandoff,
            );
        }
        if (!options.suppressEpicContinuation) await this.continueEpicAfterValidation(session, result);
        return result;
    }

    private readonly repairHandoffs = new Map<string, Promise<RuntimeValidationResult | null>>();

    async runValidationRepairSegmentHandoff(
        sessionId: string,
        options: RuntimeValidationRepairOptions,
        handoff: ValidationRepairHandoff,
    ): Promise<RuntimeValidationResult | null> {
        const key = `${sessionId}:${handoff.repairGeneration}`;
        const pending = this.repairHandoffs.get(key);
        if (pending) return pending;
        const operation = this.startValidationRepair(sessionId, options, handoff);
        this.repairHandoffs.set(key, operation);
        try {
            return await operation;
        } finally {
            this.repairHandoffs.delete(key);
        }
    }

    private async startValidationRepair(
        sessionId: string,
        options: RuntimeValidationRepairOptions,
        handoff: ValidationRepairHandoff,
    ): Promise<RuntimeValidationResult | null> {
        let dispatched = false;
        for (let attempt = 0; ; attempt++) {
            try {
                const selected = await this.turns.withSegmentRollover(sessionId, (rollover) =>
                    this.openValidationRepairSegment(sessionId, options, handoff, rollover),
                );
                if (!selected) return null;
                const result = await this.runValidation(
                    sessionId,
                    { ...options, skipPendingSegmentResume: true },
                    {
                        generation: handoff.repairGeneration,
                        onDispatch: () => {
                            dispatched = true;
                        },
                        isDispatched: () => dispatched,
                    },
                );
                if (dispatched || result?.kind !== "paused") return result;
                throw new Error(result.reason || "Validation paused before the repair started.");
            } catch (error) {
                if (!dispatched && attempt === 0) continue;
                const session = this.services.sessionHost.getSession(sessionId) ?? undefined;
                const progress = getCurrentValidationProgress(session);
                const ciFailed = progress?.checks.ci === "failed";
                const repair = ciFailed ? "CI repair" : "validation repair";
                const savedResult = ciFailed ? "failed check" : "validation result";
                const reason = error instanceof Error ? error.message : String(error);
                if (progress?.outcome === "verified") {
                    const message = `Delivery is verified. Could not finish updating the Session: ${reason}`;
                    emitSystemStatus(session, message, { level: "warning", header: "RunWield" });
                    return { kind: "verified", reason: message, planName: options.planName };
                }
                const message = dispatched
                    ? `The ${repair} was interrupted. Reason: ${reason}\nContinue the repair in this Session.`
                    : `The ${repair} could not start. Reason: ${reason}\nThe ${savedResult} and your work are saved. Choose Resume repair to start the repair.`;
                emitRunWieldSystemStatus(
                    session,
                    message,
                    "warning",
                    progress && { ...progress, outcome: "paused", stage: "engineer_repair", message },
                );
                return { kind: "paused", reason: message, planName: options.planName };
            }
        }
    }

    private async openValidationRepairSegment(
        sessionId: string,
        options: RuntimeValidationRepairOptions,
        handoff: ValidationRepairHandoff,
        rollover: (
            request: Parameters<RuntimeTurns["rollManagedSessionSegment"]>[1],
        ) => ReturnType<RuntimeTurns["rollManagedSessionSegment"]>,
    ): Promise<boolean> {
        const session = this.services.sessionHost.getSession(sessionId);
        const managed = session?.getManagedMetadata();
        const workflow = session?.getActiveExecutionWorkflow();
        const planId = workflow?.triageMeta.planId;
        if (!session || !managed || !workflow || !planId)
            throw new Error("The validation repair requires its saved Session and Plan.");
        const root = workflow.projectRoot || session.cwd;
        const plans = savedPlans(root);
        if (!workflow.writer) throw new Error("The Plan writer is required to start its repair.");
        const plan = await plans.checkWriter(workflow.writer);
        const checkpoint = readValidationCheckpoint(plan);
        if (
            plan.archived ||
            plan.id !== planId ||
            plan.name !== options.planName ||
            (options.triageMeta?.planId && plan.id !== options.triageMeta.planId) ||
            !checkpoint ||
            plan.state.executionId !== workflow.executionId ||
            approvalHash(plan.body) !== plan.state.approvedHash
        )
            throw new Error("The saved Plan or repair changed. Reopen the Plan to continue.");
        const selected = readSavedRepairSegment(session)?.repair;
        if (selected?.repair.repairGeneration === handoff.repairGeneration)
            return workflowSegmentHandoffs.matchesPendingRepair(checkpoint, selected);
        const current = await loadPlanActionEvidence(root, planId);
        if (current.kind !== "success") throw new Error(current.message);
        if (current.evidence.revision !== planRevision(plan) || current.evidence.executionId !== workflow.executionId)
            throw new Error("The recorded execution changed before validation repair.");

        // The continuation records execution facts. The current operation reacquires its own Plan writer.
        const { writer: _writer, ...execution } = workflow;
        const identity = {
            runwieldSessionId: managed.runwieldSessionId,
            planId,
            planName: plan.name,
            approvedRevision: current.evidence.revision,
            approvedStatus: current.evidence.status,
            approvedMarkdown: plan.body,
            preparedEvidence: current.evidence,
            activeWorkflow: { ...execution, validationRepairGeneration: handoff.repairGeneration },
            executionOwner: executionRoles.planRuntimeAgent(workflow.executionAgent),
            repairGeneration: handoff.repairGeneration,
            cwd: handoff.cwd,
        };
        const continuation =
            handoff.kind === "semantic_repair"
                ? workflowSegmentHandoffs.prepareRepair({
                      ...identity,
                      semanticRound: checkpoint.rounds,
                      reviewLedger: checkpoint.ledger,
                      repairBaselineTree: checkpoint.repair?.baselineTree,
                      lastRepairReport: checkpoint.lastRepairReport,
                      diffText: handoff.diffText,
                      findingsSection: checkpoint.repair?.reason ?? "",
                  })
                : workflowSegmentHandoffs.prepareValidationRepair({ ...identity, step: handoff.step });
        await workflowSegmentHandoffs.repairCheckout(root, continuation, workflow.writer);
        // The transcript stays with the Plan's execution checkout. A publication repair's
        // Agent uses the separate staging checkout recorded on the repair marker.
        await rollover({
            kind: continuation.kind,
            transcriptCwd: workflow.executionCwd,
            continuation,
        });
        return true;
    }

    private async resumeSavedValidationRepair(
        root: string,
        continuation: import("@runwield/workflow/segment-handoff").RepairSegmentContinuation,
        options: RuntimeExecutePlanOptions & Pick<RuntimeValidationRepairOptions, "suppressEpicContinuation">,
    ): Promise<ResumedValidationRepair | null> {
        const plan = await savedPlans(root).get(continuation.plan.planId);
        const checkpoint = readValidationCheckpoint(plan);
        if (!workflowSegmentHandoffs.matchesPendingRepair(checkpoint, continuation)) return null;
        return {
            nextValidation: {
                ...options,
                planName: continuation.plan.planName,
                triageMeta: continuation.activeWorkflow.triageMeta,
                executionContext: continuation.activeWorkflow,
                skipPendingSegmentResume: true,
            },
        };
    }

    private async continueAfterSavedRepair(
        sessionId: string,
        result: RuntimeValidationResult | ResumedValidationRepair | null,
    ): Promise<RuntimeValidationResult | null> {
        return result && "nextValidation" in result
            ? await this.runValidation(sessionId, result.nextValidation)
            : result;
    }

    async continueEpicAfterValidation(
        oldSession: import("../host.ts").HostedSession,
        validationResult: RuntimeValidationResult | undefined | null,
    ): Promise<{ replaced: boolean; sessionId?: string }> {
        let currentContinuation = validationResult?.epicContinuation || null;
        if (!currentContinuation) return { replaced: false };
        let currentOldSession = oldSession;
        let latestSessionId;
        while (currentContinuation) {
            const { runEpicChildContinuation } = await import("../interactive-epic-continuation.ts");
            const { resolveEpicContinuation } = await import("@runwield/workflow/epic-continuation");
            let resolution: EpicContinuationResolution =
                currentContinuation.resolution ||
                (await resolveEpicContinuation({
                    cwd: currentContinuation.projectRoot,
                    completedPlanName: currentContinuation.completedPlanName,
                    completedPlanId: currentContinuation.completedPlanId,
                }));
            const epicName = resolution.reason === "no_remaining_children" ? resolution.parentPlanName : undefined;
            const root = currentContinuation.projectRoot;
            if (epicName && (await isEpicGateReadyAfterChildren(currentOldSession, root, epicName))) {
                // The last child is delivered: the Epic finishes through its integration gate.
                const gate = await this.runWorkflowOperation(
                    currentOldSession,
                    "runEpicIntegrationGate",
                    {
                        epicPlanName: epicName,
                    },
                    () => runEpicGateInSession(currentOldSession, root, epicName),
                );
                if (gate.kind === "passed") {
                    return { replaced: Boolean(latestSessionId), sessionId: latestSessionId };
                }
                if (gate.kind === "findings") resolution = gate.repairChild;
            }
            if (
                (resolution.kind !== "plan" &&
                    resolution.kind !== "readiness_execute" &&
                    resolution.kind !== "execute") ||
                !resolution.childPlanName ||
                !resolution.parentPlanName
            ) {
                const message =
                    resolution.kind === "blocked"
                        ? `Epic continuation stopped at ${resolution.childPlanName || "next child"}: ${
                              resolution.reason || "blocked"
                          }.`
                        : `Epic continuation complete: ${resolution.reason || "no remaining work"}.`;
                emitSystemStatus(currentOldSession, message, {
                    level: resolution.kind === "blocked" ? "warning" : "success",
                    header: "RunWield",
                });
                return { replaced: Boolean(latestSessionId), sessionId: latestSessionId };
            }
            const action = resolution.kind;

            const created = await this.lifecycle.createSession({
                cwd: currentContinuation.projectRoot,
                deferPersistenceUntilFirstMessage: true,
            });
            const newSessionId = created.sessionId;
            const newSession = this.services.sessionHost.getSession(newSessionId);
            if (!newSession) throw new Error("Epic continuation replacement session was not retained");
            try {
                newSession.notificationSurface = currentOldSession.notificationSurface;
                newSession.localInputSurface = currentOldSession.localInputSurface;
                newSession.inheritInteractionAdapter(currentOldSession);
                await this.settings.activateSessionAgent(newSession, {
                    agentName: action === "plan" ? primaryAgentIds.PLANNER : primaryAgentIds.ENGINEER,
                    mcpRootTools: currentOldSession.getMcpRootTools?.() || [],
                });
                await this.settings.renameSession(newSessionId, `Epic child: ${resolution.childPlanName}`);
                currentOldSession.moveMcpStateTo?.(newSession);
            } catch (error) {
                await this.lifecycle.closeSession(newSessionId);
                throw error;
            }
            this.events.emitSessionEvent(currentOldSession.id, {
                type: RuntimeEventTypes.SESSION_REPLACED,
                oldSessionId: currentOldSession.id,
                newSessionId,
                reason: "epic_continuation",
                parentPlanName: resolution.parentPlanName,
                completedPlanName: resolution.completedPlanName,
                childPlanName: resolution.childPlanName,
                action,
            });
            await this.lifecycle.closeSession(currentOldSession.id);
            latestSessionId = newSessionId;
            const nextManaged = newSession.getManagedMetadata?.();
            if (!nextManaged) throw new Error("Epic continuation destination is not managed");
            const nextManager = newSession.getRootSessionManager();
            const nextResult:
                Awaited<ReturnType<typeof runEpicChildContinuation>> | import("./types.ts").ManagedOperationRunFailure =
                await this.managedOperations.runManagedOperation(
                    newSessionId,
                    {
                        name: "workflow_operation",
                        activateAgent: true,
                    },
                    async () =>
                        await runEpicChildContinuation({
                            hostedSession: newSession,
                            resolution,
                            sessionManager: isRuntimeRootSessionManager(nextManager) ? nextManager : undefined,
                        }),
                );
            if (isManagedOperationFailure(nextResult)) throw new Error(nextResult.error);
            currentContinuation = nextResult?.epicContinuation || null;
            currentOldSession = newSession;
        }
        return { replaced: Boolean(latestSessionId), sessionId: latestSessionId };
    }

    async recordPlanAssociation(
        sessionId: string,
        entry: {
            planId: string;
            planName: string;
            purpose: import("../plan-association.ts").AssociationPurpose;
        },
    ) {
        try {
            return await this.managedOperations.runManagedStandaloneMutation(
                sessionId,
                "workflow_operation",
                (session, capability) => ({
                    ok: true as const,
                    association: session.recordPlanAssociation(entry),
                    operationId: capability?.operationId || null,
                }),
                { activateAgent: false },
            );
        } catch (error) {
            return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
        }
    }
}
