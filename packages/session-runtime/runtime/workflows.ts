import type { EpicContinuationResolution } from "@runwield/workflow/host-contract";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { claimPendingValidationRepairCompletion } from "@runwield/workflow/completion-outbox";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordedExecutionAttemptId, updateValidationProgress } from "@runwield/workflow/state";
import { executionRoles } from "@runwield/workflow/decisions";
import { retrySessionWorkRecord } from "./work-record-retry.ts";
import { buildPlanConversationRequest } from "../plan-review.ts";
import { agentRegistry } from "@runwield/agents";
import { runActiveAgentTurn } from "../../../src/shared/session/agent-switching.ts";
import { emitSystemStatus } from "../event-publication.ts";
import { createReviewDiffTool } from "../review-diff-tool.ts";
import { emitRunWieldSystemStatus, getCurrentValidationProgress } from "../validation-progress.ts";
import { RuntimeEventTypes } from "../events.ts";
import { readPersistedPendingSegmentContinuationEntry } from "../workflow-context-session.ts";
import { hasRecordedRequestDispatch } from "../request-attempts.ts";
import { readPlanAssociations } from "../plan-association.ts";
import { prepareSessionPlanningWorktree } from "../../../src/shared/workflow/session-planning-worktree.ts";
import { executePlanAction } from "../../../src/plan-store/index.ts";
import { loadPlanActionEvidence, type PlanActionEvidence } from "@runwield/plans/workflow-observations";
import {
    readApprovedExecutionEvidence,
    SAVED_APPROVAL_CHANGED,
    type PlanActionRequest,
    type PlanActionResult,
} from "@runwield/workflow/plan-actions";

import { buildSemanticRepairCiState, isRuntimeRootSessionManager } from "./support.ts";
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
import type { RuntimeReads } from "./reads.ts";
import type { RuntimeAgentSettings } from "./agent-settings.ts";
import type { RuntimeManagedSync } from "./managed-sync.ts";
import type { RuntimeTurns } from "./turns.ts";
import { isValidationTriageMeta } from "./workflow-options.ts";
import type {
    RuntimeValidationResult,
    SemanticRepairHandoffResult,
    SemanticRepairContinuation,
    RuntimeSemanticRepairOptions,
    RuntimeExecutePlanOptions,
    RuntimeTriageInput,
} from "./workflow-options.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

type RuntimePlanningOptions = Partial<
    Omit<
        import("../../../src/shared/workflow/planning-agent.ts").RunPlanningAgentOptions,
        "hostedSession" | "sessionManager" | "triageMeta"
    >
> & { triageMeta?: RuntimeTriageInput };
type RuntimeSlicerOptions = Partial<
    Omit<
        import("../../../src/shared/workflow/workflow-slicer.ts").RunSlicerAgentOptions,
        "hostedSession" | "sessionManager"
    >
>;
type RuntimeValidationOptions = Partial<
    Omit<
        import("../../../src/shared/workflow/validation.ts").ContinueWorkflowValidationArgs,
        | "triageMeta"
        | "hostedSession"
        | "sessionManager"
        | "git"
        | "semanticReviewPort"
        | "localCI"
        | "workRecordMnemotecaPort"
        | "supportsSemanticRepairHandoff"
    >
> & {
    triageMeta?: RuntimeTriageInput;
    expectedGeneration?: number;
    skipPendingSegmentResume?: boolean;
    /** The enclosing prompt owns Epic continuation after validation settles. */
    suppressEpicContinuation?: boolean;
};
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
type RuntimeReadsDependency = Pick<RuntimeReads, "getSessionSnapshot">;
type RuntimeAgentSettingsDependency = Pick<RuntimeAgentSettings, "activateSessionAgent" | "renameSession">;
type RuntimeManagedSyncDependency = Pick<
    RuntimeManagedSync,
    "ensureInitialSessionGeneration" | "synchronizeManagedSession"
>;
interface SettledSemanticRepair {
    nextValidation: RuntimeValidationOptions;
}

interface RolledRepairSegment {
    segmentId: string;
    repairGeneration: string;
}

type RuntimeTurnsDependency = Pick<RuntimeTurns, "rollManagedSessionSegment">;

export class RuntimeWorkflows {
    private events!: RuntimeEventsDependency;
    private lifecycle!: RuntimeLifecycleDependency;
    private managedOperations!: RuntimeManagedOperationsDependency;
    private queues!: RuntimeQueuesDependency;
    private reads!: RuntimeReadsDependency;
    private settings!: RuntimeAgentSettingsDependency;
    private sync!: RuntimeManagedSyncDependency;
    private turns!: RuntimeTurnsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        lifecycle: RuntimeLifecycleDependency,
        managedOperations: RuntimeManagedOperationsDependency,
        queues: RuntimeQueuesDependency,
        reads: RuntimeReadsDependency,
        settings: RuntimeAgentSettingsDependency,
        sync: RuntimeManagedSyncDependency,
        turns: RuntimeTurnsDependency,
    ) {
        this.events = events;
        this.lifecycle = lifecycle;
        this.managedOperations = managedOperations;
        this.queues = queues;
        this.reads = reads;
        this.settings = settings;
        this.sync = sync;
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
        if (currentCapability) {
            if (this.managedOperations.isCurrentContext(session.id, currentCapability)) {
                return await this.events.runBusyOperation(session.id, operation);
            }
            await this.managedOperations.awaitSettlement(session.id);
            return await this.runWorkflowOperation(session, _operationName, options, operation, activateAgent);
        }
        await this.restoreDormantManagedInvariant(session);
        if (session.getRootSessionManager?.()) {
            throw new Error("managed_operation_in_progress");
        }
        const result = await this.managedOperations.runManagedOperation(
            session.id,
            {
                name: "workflow_operation",
                emitPromptEvents: false,
                options: {
                    ...options,
                    expectedGeneration: managed.generation ?? undefined,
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
            : this.services.sessionStore?.getLastPlanReview(managed.runwieldSessionId, managed.projectId);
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
            // Reattachment already synchronized its records. A later explicit reopen can follow a different writer.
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
        submission: import("@runwield/plans/lifecycle").ReviewAnswerReference,
    ): Promise<"absent" | "handled"> {
        const { AcceptedPlanReviewSupersededError, finishAcceptedIndividualPlanReadiness } =
            await import("../../../src/shared/workflow/accepted-plan-review.ts");
        const {
            recoverAcceptedPlanReview,
            finishAcceptedRetainedExecutionStart,
            retainedApprovedExecutionStillCurrent,
        } = await import("../../../src/plan-store/index.ts");
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        const settled = await this.runWorkflowOperation(
            session,
            "recoverAcceptedPlanReview",
            {},
            async () => {
                const reference = this.lastPlanReview(session, true);
                const currentSubmission = reference?.submission;
                if (
                    !reference ||
                    !currentSubmission ||
                    reference.handledOperationId === submission.operationId ||
                    currentSubmission.operationId !== submission.operationId ||
                    currentSubmission.planId !== submission.planId ||
                    currentSubmission.documentRevision !== submission.documentRevision ||
                    currentSubmission.decisionDigest !== submission.decisionDigest
                )
                    return undefined;
                const result = await recoverAcceptedPlanReview(session.cwd, submission, reference.planName);
                if (!result) return undefined;
                if (!result.approved) return { result };
                const sequence = result.sequence;
                const planName = sequence?.planName || reference.planName;
                const planId = sequence?.planId || submission.planId;
                const manager = session.getRootSessionManager?.();
                if (
                    result.approvalAction === "decompose" &&
                    isRuntimeRootSessionManager(manager) &&
                    hasRecordedRequestDispatch(manager, submission.operationId)
                ) {
                    this.recordHandledPlanReview(session, reference, submission.operationId);
                    return { result, slicerDispatched: true };
                }
                const marker = isRuntimeRootSessionManager(manager)
                    ? readPersistedPendingSegmentContinuationEntry(manager)
                    : null;
                const payload = marker?.payload;
                if (
                    result.approvalAction === "run" &&
                    payload &&
                    typeof payload === "object" &&
                    "reviewOperationId" in payload &&
                    payload.reviewOperationId === submission.operationId
                )
                    return { result, planName, resumeHandoff: true };
                const managed = session.getManagedMetadata()!;
                const associations = this.services.remotePersistence
                    ? this.services.remotePersistence.records(session).planAssociations
                    : this.services.sessionStore?.listSessionPlanAssociations(
                          managed.runwieldSessionId,
                          managed.projectId,
                      );
                const currentAssociations = isRuntimeRootSessionManager(manager)
                    ? readPlanAssociations(manager.getEntries())
                    : [];
                const admission = [...(associations || []), ...currentAssociations].findLast(
                    (entry) =>
                        entry.planId === planId &&
                        entry.purpose === "execution" &&
                        entry.reviewOperationId === submission.operationId,
                );
                const reserved = admission && (await checkoutPlanAccess.readExecutionAttemptId(session.cwd, planId));
                if (admission?.reviewAttemptId && !reserved && result.approvalAction === "run") {
                    try {
                        await finishAcceptedRetainedExecutionStart({
                            cwd: session.cwd,
                            planName,
                            planId,
                            reviewOperationId: submission.operationId,
                            attemptId: admission.reviewAttemptId,
                        });
                    } catch (error) {
                        if (!(error instanceof AcceptedPlanReviewSupersededError)) throw error;
                        emitSystemStatus(session, error.message, { header: "RunWield" });
                        return { result };
                    }
                }
                let current = await loadPlanActionEvidence(session.cwd, planId);
                if (reserved && reserved === admission?.reviewAttemptId && current.kind === "recovery_required") {
                    const { reconcileExecutionPreparationLocation } =
                        await import("../../../src/shared/workflow/execution-start.ts");
                    await reconcileExecutionPreparationLocation(session.cwd, planName, { expectedPlanId: planId });
                    current = await loadPlanActionEvidence(session.cwd, planId);
                }
                const observedAttempt =
                    reserved ||
                    (current.kind === "success" && current.evidence.worktree.kind === "attempt"
                        ? current.evidence.worktree.id
                        : undefined);
                const retainedPlan =
                    admission &&
                    !observedAttempt &&
                    current.kind === "success" &&
                    current.evidence.status === "in_progress"
                        ? await checkoutPlanDocuments.open(session.cwd).load(planName)
                        : undefined;
                const admittedHere =
                    admission &&
                    (observedAttempt
                        ? admission.reviewAttemptId === observedAttempt
                        : admission.reviewAttemptId &&
                          retainedPlan?.attrs.planId === planId &&
                          retainedApprovedExecutionStillCurrent(
                              retainedPlan,
                              submission.operationId,
                              admission.reviewAttemptId,
                          ));
                let evidence: PlanActionEvidence | undefined;
                if (
                    result.approvalAction === "run" &&
                    admittedHere &&
                    current.kind === "success" &&
                    (current.evidence.status === "ready_for_work" || current.evidence.status === "in_progress")
                ) {
                    evidence = { ...current.evidence, reviewOperationId: submission.operationId };
                } else if (sequence?.approval) {
                    evidence = await readApprovedExecutionEvidence(session.cwd, planName, {
                        ...sequence.approval,
                        reviewOperationId: submission.operationId,
                    });
                } else if (!sequence) {
                    try {
                        evidence = (
                            await finishAcceptedIndividualPlanReadiness(
                                session.cwd,
                                planName,
                                result,
                                submission.operationId,
                            )
                        )?.evidence;
                    } catch (error) {
                        if (!(error instanceof AcceptedPlanReviewSupersededError)) throw error;
                        emitSystemStatus(session, error.message, { header: "RunWield" });
                        return { result };
                    }
                }
                if (!evidence || (result.approvalAction !== "run" && result.approvalAction !== "decompose"))
                    return { result };
                const plan = await checkoutPlanDocuments.open(session.cwd).evidenceById(planId);
                if (!plan || plan.revision !== evidence.revision) return { result };
                return {
                    result,
                    planName,
                    evidence,
                    attrs: plan.attrs,
                    reviewImages: result.sequence?.images,
                    planningAgentName: reference.planningAgentName,
                };
            },
            false,
        );
        if (!settled) return "absent";
        if (settled.slicerDispatched) return "handled";
        const { result, planName, evidence, attrs, reviewImages, planningAgentName } = settled;
        if (settled.resumeHandoff && planName) {
            const resumed = await this.resumePendingExecutionSegmentHandoff(
                session,
                { planName },
                submission.operationId,
            );
            if (resumed?.error) throw new Error(resumed.error);
            if (resumed?.executionComplete)
                await this.runValidation(session.id, {
                    planName,
                    executionContext: resumed.executionContext,
                    trigger: "execution_completion",
                });
        } else if (evidence && planName && attrs) {
            if (result.approvalAction === "run") {
                const execution = await this.executeApprovedPlan(session.id, {
                    planName,
                    triageMeta: attrs,
                    approvalEvidence: evidence,
                    reviewFeedback: result.feedback,
                    reviewImages,
                });
                if (execution.error) throw new Error(execution.error);
                if (this.lastPlanReview(session)?.handledOperationId !== submission.operationId) return "absent";
            } else if (result.approvalAction === "decompose" && planningAgentName) {
                const slicer = await this.runSlicerAgent(session.id, {
                    planName,
                    triageMeta: attrs,
                    reviewFeedback: result.feedback,
                    reviewImages,
                    decompositionApproval: {
                        planId: submission.planId,
                        revision: evidence.revision,
                        review: { submission, planningAgentName },
                    },
                });
                if (this.lastPlanReview(session)?.handledOperationId === submission.operationId) return "handled";
                if (!slicer.ok) throw new Error(slicer.error || "The accepted Slicer handoff is pending.");
                return "absent";
            }
        }
        if ((evidence && result.approvalAction === "run") || settled.resumeHandoff)
            return this.lastPlanReview(session)?.handledOperationId === submission.operationId ? "handled" : "absent";
        await this.runWorkflowOperation(
            session,
            "settleAcceptedPlanReview",
            {},
            () => {
                const latest = this.lastPlanReview(session, true);
                if (latest) this.recordHandledPlanReview(session, latest, submission.operationId);
                return Promise.resolve();
            },
            false,
        );
        return "handled";
    }

    async reopenPlanReview(
        sessionId: string,
        runtime: import("../session-runtime.ts").SessionRuntime,
    ): Promise<
        | import("../../../src/cmd/load-plan/reopen-plan-review.ts").ReopenPlanReviewResult
        | {
              kind: "busy" | "no_reference" | "live" | "starting";
              message: string;
              url?: string;
          }
    > {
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
            await this.restoreDormantManagedInvariant(session);
            if (session.getRootSessionManager?.()) {
                return { kind: "busy", message: "This Session is busy with other work." };
            }
            const result = await this.runWorkflowOperation(
                session,
                "reopenPlanReview",
                {},
                async () => {
                    const { reopenSavedPlanReview, resolveSavedPlanReview } =
                        await import("../../../src/cmd/load-plan/reopen-plan-review.ts");
                    const current = this.services.remotePersistence
                        ? this.services.remotePersistence.records(session).lastPlanReview
                        : managed
                          ? this.services.sessionStore?.getLastPlanReview(managed.runwieldSessionId, managed.projectId)
                          : null;
                    if (!current) {
                        return { kind: "no_reference" as const, message: "This Session has no previous Plan review." };
                    }
                    const existing = await resolveSavedPlanReview(session.cwd, current);
                    if (existing.kind !== "found") return existing;
                    const prepared = await prepareSessionPlanningWorktree(session.cwd, current.planName);
                    session.rebindProjectRoot(prepared.documentRoot);
                    return await reopenSavedPlanReview(runtime, sessionId, current, (message, isError) => {
                        emitSystemStatus(session, message, { header: "RunWield", level: isError ? "error" : "info" });
                    });
                },
                false,
            );
            if ("executionToStart" in result && result.executionToStart) {
                const { startReopenedPlanExecution } = await import("../../../src/cmd/load-plan/reopen-plan-review.ts");
                await startReopenedPlanExecution(runtime, sessionId, result.executionToStart);
            }
            return {
                kind: result.kind,
                message: result.message,
                ...("url" in result && result.url ? { url: result.url } : {}),
            };
        } catch (error) {
            if (
                error instanceof Error &&
                (error.message === "managed_operation_in_progress" || error.message === "refresh_required")
            ) {
                return { kind: "busy", message: "This Session is busy with other work. Try again when it is idle." };
            }
            session.planReviewConversations.failActive(error instanceof Error ? error.message : String(error));
            throw error;
        } finally {
            this.reopeningPlanReviews.delete(sessionId);
        }
    }

    /** Re-arm inside the current managed writer, not through the idle-only command guard. */
    async continuePlanReviewConversation(
        sessionId: string,
        runtime: import("../session-runtime.ts").SessionRuntime,
        planName: string,
        planningAgentName: string,
    ): Promise<import("@runwield/workflow/events").PlanWrittenEventPayload> {
        const session = this.services.sessionHost.requireSession(sessionId);
        const { reopenSavedPlanReview } = await import("../../../src/cmd/load-plan/reopen-plan-review.ts");
        const location = await checkoutPlanLocations.inspect(session.cwd, planName);
        if (!location.plan?.attrs.planId) throw new Error(`Plan ${planName} is unavailable for review.`);
        const result = await reopenSavedPlanReview(
            runtime,
            sessionId,
            {
                planName,
                planId: location.plan.attrs.planId,
                planningAgentName,
                requestedAt: new Date().toISOString(),
            },
            (message, isError) =>
                emitSystemStatus(session, message, { header: "RunWield", level: isError ? "error" : "info" }),
        );
        // Hand execution back to the workflow owner. Segment rollover must run
        // only after the current review writer has released its activation.
        if (result.executionToStart) {
            const options = result.executionToStart.options;
            const evidence = options.approvalEvidence;
            const { plans } = await import("@runwield/plans");
            const approvedId = plans.identity.parse(evidence?.planId);
            if (!approvedId || !evidence) throw new Error("The reopened review has no approved execution evidence.");
            return {
                outcome: "approved_execute",
                planName: options.planName,
                approval: {
                    planId: approvedId,
                    revision: evidence.revision,
                    worktree: evidence.worktree,
                    ...(evidence.controllerEvidence && { controllerEvidence: evidence.controllerEvidence }),
                    ...(evidence.reviewOperationId && { reviewOperationId: evidence.reviewOperationId }),
                },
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
        const managed = session.getManagedMetadata?.();
        if (!managed) return await executePlanAction(session.cwd, request);
        await this.restoreDormantManagedInvariant(session);
        if (session.getRootSessionManager?.()) throw new Error("managed_operation_in_progress");
        const result = await this.managedOperations.runManagedOperation(
            session.id,
            {
                name: "workflow_operation",
                options: { expectedGeneration: managed.generation ?? undefined },
                activateAgent: false,
                hydrate: false,
                emitPromptEvents: false,
            },
            async () => await executePlanAction(session.cwd, request),
        );
        if (isManagedOperationFailure(result) && result.error === "refresh_required") {
            return {
                kind: "refresh_required",
                message: "Session generation changed. Refresh and retry.",
                evidence: {
                    planId: request.planId,
                    planName: "",
                    revision: request.expectedRevision,
                    status: request.expectedStatus,
                    worktree: request.expectedWorktree,
                },
            };
        }
        if (isManagedOperationFailure(result) && result.error === "managed_operation_in_progress") {
            return {
                kind: "activation_unavailable",
                message: "Session activation is not available for this Plan action.",
            };
        }
        if (isManagedOperationFailure(result)) throw new Error(result.error);
        return result;
    }

    async restoreDormantManagedInvariant(session: import("../host.ts").HostedSession) {
        const managed = session.getManagedMetadata?.();
        if (
            !managed ||
            !session.getRootSessionManager?.() ||
            this.managedOperations.hasOperation(session.id) ||
            session.isTurnActive()
        )
            return false;
        const activation = this.services.sessionStore?.inspectSessionActivation(managed.runwieldSessionId);
        if (activation?.activation?.state === "active") return false;
        console.error("[RunWield] recovered_orphaned_managed_hydration");
        session.dehydrateManagedSession();
        this.queues.removeAllQueueSourceSubscriptions(session.id);
        await this.sync.ensureInitialSessionGeneration(managed.runwieldSessionId);
        await this.sync.synchronizeManagedSession(session.id, { emitEvents: false });
        return true;
    }

    /** Reopen saved approval through the same tool and decisions as a planning turn. */
    async reviewSavedPlan(sessionId: string, planId: string): Promise<RuntimeValidationResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("Session not found.");
        const { createPlanWrittenTool } = await import("../../../src/tools/plan-written.ts");
        const { workflowEvents } = await import("@runwield/workflow/events");
        const plan = await checkoutPlanDocuments.open(session.cwd).evidenceById(planId);
        const agentName = plan.attrs.classification === "PROJECT" ? primaryAgentIds.ARCHITECT : primaryAgentIds.PLANNER;
        const reviewed = await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "workflow_operation",
            async (activeSession) => {
                const selected = await checkoutPlanDocuments.open(activeSession.cwd).evidenceById(planId);
                const prepared = await prepareSessionPlanningWorktree(activeSession.cwd, selected.planName);
                const current = prepared.plan;
                if (!current || !["approved", "ready_for_work"].includes(current.attrs.status || "")) {
                    throw new Error("Plan changed. Refresh before opening review.");
                }
                activeSession.rebindProjectRoot(prepared.documentRoot);
                const toolCallId = crypto.randomUUID();
                const tool = createPlanWrittenTool({ hostedSession: activeSession, agentName });
                const result = await tool.execute(
                    toolCallId,
                    { planName: selected.planName },
                    undefined,
                    undefined,
                    {} as import("@earendil-works/pi-coding-agent").ExtensionToolContext,
                );
                const event = workflowEvents(activeSession).claim({ kinds: ["plan_written"], owningSession: null });
                if (event?.kind !== "plan_written") {
                    if (result.details?.reason === "approved_plan_unavailable") {
                        emitSystemStatus(activeSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                        return { outcome: "repair_required" as const };
                    }
                    throw new Error(result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n"));
                }
                workflowEvents(activeSession).settle(event);
                return event.payload as import("@runwield/workflow/events").PlanWrittenEventPayload;
            },
            { activateAgent: false },
        );
        if (isManagedOperationFailure(reviewed)) throw new Error(reviewed.error);
        let outcome = reviewed;
        const conversationTurn = outcome.outcome === "conversation";
        if (outcome.outcome === "feedback" || conversationTurn) {
            outcome = await this.runPlanningAgent(sessionId, {
                agentName,
                planName: plan.planName,
                triageMeta: outcome.triageMeta || plan.attrs,
                associationPurpose: "review",
                initialRequest: conversationTurn
                    ? buildPlanConversationRequest({ planName: plan.planName, feedback: outcome.feedback })
                    : `Revise docs/plans/${plan.planName}.md using this review feedback, then submit it with plan_written.

${outcome.feedback || ""}`,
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
                        return await rearmPlanReviewConversation(session, plan.planName, agentName);
                    },
                    false,
                );
            }
        }
        if (outcome.outcome === "approved_decompose") {
            return await this.runSlicerAgent(sessionId, {
                planName: outcome.planName || plan.planName,
                triageMeta: outcome.triageMeta,
                reviewFeedback: outcome.feedback,
                reviewImages: outcome.images,
                decompositionApproval: outcome.decompositionApproval,
            });
        }
        if (outcome.outcome !== "approved_execute") return { kind: outcome.outcome };
        const approval = outcome.approval;
        const submitted = this.lastPlanReview(session)?.submission;
        if (submitted && (!approval || approval.reviewOperationId !== submitted.operationId)) {
            emitSystemStatus(session, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
            return { kind: "repair_required" as const };
        }
        const approvedPlanId = approval?.planId || outcome.triageMeta?.planId || planId;
        const approved = await checkoutPlanDocuments
            .open(session.cwd)
            .evidenceById(approvedPlanId)
            .catch((error) => {
                if (approval) return null;
                throw error;
            });
        const evidence = approval
            ? await readApprovedExecutionEvidence(session.cwd, outcome.planName || plan.planName, approval)
            : await loadPlanActionEvidence(session.cwd, approvedPlanId).then((result) => {
                  if (result.kind !== "success") throw new Error(result.message);
                  return result.evidence;
              });
        if (!approved || !evidence || (approval && approved.revision !== approval.revision)) {
            emitSystemStatus(session, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
            return { kind: "repair_required" as const };
        }
        const result = await this.executeApprovedPlan(sessionId, {
            planName: approved.planName,
            triageMeta: approved.attrs,
            approvalEvidence: evidence,
            reviewFeedback: outcome.feedback,
            reviewImages: outcome.images,
        });
        if (result.error) throw new Error(result.error);
        return result;
    }

    async executeApprovedPlan(sessionId: string, options: RuntimeExecutePlanOptions): Promise<RuntimeValidationResult> {
        const result = await this.executePlan(sessionId, options);
        if (result.error || !result.executionComplete) return result;
        return (
            (await this.runValidation(sessionId, {
                planName: options.planName,
                triageMeta: options.triageMeta,
                executionContext: result.executionContext,
                trigger: "execution_completion",
            })) || result
        );
    }

    async executePlan(sessionId: string, options: RuntimeExecutePlanOptions): Promise<RuntimeValidationResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.executePlan: session not found");
        return await this.events.runBusyOperation(sessionId, async () => {
            await this.lifecycle.materializeDeferredWorkflowSession(session);
            const managed = session.getManagedMetadata?.();
            if (!managed) {
                return await this.runWorkflowOperation(session, "executePlan", options, async () => {
                    const { executePlan } = await import("../../../src/shared/workflow/workflow.ts");
                    return await executePlan({ ...options, hostedSession: session });
                });
            }
            const reviewOperationId = options.approvalEvidence?.reviewOperationId;
            const pendingResult = await this.resumePendingExecutionSegmentHandoff(session, options, reviewOperationId);
            if (pendingResult) return pendingResult;
            if (reviewOperationId && this.lastPlanReview(session)?.handledOperationId === reviewOperationId)
                return { executionComplete: false };
            const prepared = await this.runWorkflowOperation(session, "prepareExecutePlan", options, async () => {
                session.getManagedOperationCapability?.()?.assertLive();
                const { executePlan } = await import("../../../src/shared/workflow/workflow.ts");
                const { applyWorkflowPlanEvent } = await import("../../../src/plan-store/project-lifecycle.ts");
                const location = await checkoutPlanLocations.inspect(session.cwd, options.planName || "");
                if (options.triageMeta?.planId && location.plan?.attrs.planId !== options.triageMeta.planId) {
                    throw new Error("Plan identity changed. Refresh before continuing execution.");
                }
                const interrupted = ["in_progress", "failed"].includes(location.plan?.attrs.status || "");
                const acceptedPreparation =
                    interrupted &&
                    options.approvalEvidence?.status === "in_progress" &&
                    Boolean(options.approvalEvidence.reviewOperationId);
                if (interrupted && reviewOperationId && !acceptedPreparation)
                    throw new Error("The accepted Plan changed before execution could start.");
                if (interrupted && !acceptedPreparation && location.plan) {
                    // Resume the saved attempt in this segment. The execution runner restores
                    // its worktree and tools; an ordinary user turn cannot establish that context.
                    await applyWorkflowPlanEvent({
                        cwd: location.documentRoot,
                        planName: options.planName || "",
                        event: "recovery_continue",
                        currentStatus: location.plan.attrs.status,
                        expectedRevision: location.plan.revision,
                        details: { triageMeta: location.plan.attrs },
                    });
                }
                const reference = reviewOperationId ? this.lastPlanReview(session) : null;
                const approvalImageSegmentId =
                    reference?.submission?.operationId === reviewOperationId
                        ? reference?.approvalImages?.segmentId
                        : undefined;
                return await executePlan({
                    ...options,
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
            const latestManaged = session.getManagedMetadata?.() || managed;
            await this.turns.rollManagedSessionSegment(sessionId, {
                kind: "execution",
                continuation: prepared.executionSegmentHandoff,
                expectedGeneration: latestManaged.generation,
            });
            return (await this.resumePendingExecutionSegmentHandoff(session, options, reviewOperationId)) || prepared;
        });
    }

    async resumePendingExecutionSegmentHandoff(
        session: import("../host.ts").HostedSession,
        options: RuntimeExecutePlanOptions & Pick<RuntimeSemanticRepairOptions, "suppressEpicContinuation">,
        reviewOperationId?: string,
        rolledRepair?: RolledRepairSegment,
    ): Promise<RuntimeValidationResult | null> {
        const managed = session.getManagedMetadata?.();
        if (!managed) return null;
        const result = await this.managedOperations.runManagedStandaloneMutation(
            session.id,
            "workflow_operation",
            async (activeSession) => {
                if (rolledRepair && activeSession.getManagedMetadata()?.currentSegmentId !== rolledRepair.segmentId)
                    return null;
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
                    const repair = resolved.repair;
                    const active = activeSession.getActiveExecutionWorkflow();
                    if (
                        !repair ||
                        (rolledRepair && repair.repair.repairGeneration !== rolledRepair.repairGeneration) ||
                        (options.planName && options.planName !== repair.plan.planName) ||
                        active?.planName !== repair.plan.planName ||
                        active.triageMeta.planId !== repair.plan.planId ||
                        recordedExecutionAttemptId(active) !== recordedExecutionAttemptId(repair.activeWorkflow) ||
                        active.validationRepairGeneration !== repair.repair.repairGeneration
                    )
                        return null;
                    return await this.runSemanticRepairContinuation(
                        activeSession,
                        {
                            planName: repair.plan.planName,
                            planContent: options.planContent,
                            triageMeta: active.triageMeta,
                            suppressEpicContinuation: options.suppressEpicContinuation,
                        },
                        { ...repair, activeWorkflow: active },
                        "saved_report",
                    );
                }
                if (resolved.kind === "refresh_required" || resolved.kind === "recovery_required") {
                    throw new Error(resolved.message);
                }
                if (
                    rolledRepair &&
                    (resolved.continuation.kind !== "semantic_repair" ||
                        resolved.continuation.repair.repairGeneration !== rolledRepair.repairGeneration)
                )
                    throw new Error("The rolled segment no longer contains its saved semantic repair.");
                if (resolved.continuation.kind === "semantic_repair") {
                    const activeWorkflow = resolved.continuation.activeWorkflow;
                    return await this.runSemanticRepairContinuation(
                        activeSession,
                        {
                            planName: options.planName || resolved.continuation.plan.planName,
                            planContent: options.planContent,
                            triageMeta: activeWorkflow.triageMeta,
                            suppressEpicContinuation: options.suppressEpicContinuation,
                        },
                        resolved.continuation,
                        "managed",
                    );
                }
                const { executePreparedPlanSegmentHandoff } = await import("../../../src/shared/workflow/workflow.ts");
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
                    continuation = { ...continuation, approval: { feedback: continuation.approval.feedback, images } };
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
        // A following review may roll another segment after this writer releases.
        return await this.continueAfterSemanticRepair(session.id, result);
    }

    async runPlanningAgent(sessionId: string, options: RuntimePlanningOptions) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runPlanningAgent: session not found");
        return await this.runWorkflowOperation(session, "runPlanningAgent", options, async () => {
            session.planReviewConversations.canceled = false;
            const { runPlanningAgent } = await import("../../../src/shared/workflow/workflow.ts");
            const manager = session.getRootSessionManager();
            try {
                const result = await runPlanningAgent({
                    ...options,
                    hostedSession: session,
                    sessionManager: isRuntimeRootSessionManager(manager) ? manager : undefined,
                });
                return session.planReviewConversations.canceled ? { outcome: "canceled" as const } : result;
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
                const { runSlicerAgent } = await import("../../../src/shared/workflow/workflow-slicer.ts");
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

    async runValidation(sessionId: string, options: RuntimeValidationOptions): Promise<RuntimeValidationResult | null> {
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
            const { plan } = await checkoutPlanLocations.resolve(session.cwd, planName);
            if (!plan || !isValidationTriageMeta(plan.attrs)) {
                throw new Error("The saved Plan is unavailable for validation.");
            }
            if (options.triageMeta?.planId && options.triageMeta.planId !== plan.attrs.planId) {
                throw new Error("The saved Plan identity changed. Reopen the Plan before continuing.");
            }
            planContent = plan.markdown;
            triageMeta = plan.attrs;
            const { SYSTEM_SEMANTIC_REVIEW_PORT } = await import("../../../src/shared/workflow/validation.ts");
            const { runWorkflowValidationToStableBoundary } =
                await import("../../../src/shared/workflow/validation.ts");
            const { createGitPort } = await import("@runwield/project-runtime/git-port");
            const { sessionMechanicalValidation } = await import("../mechanical-validation.ts");
            const { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } = await import("@runwield/plans/work-record-mnemoteca");
            const validationPorts = {
                git: createGitPort(),
                localCI: sessionMechanicalValidation,
                workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
            };
            const latestResult = await runWorkflowValidationToStableBoundary({
                ...options,
                planName,
                planContent,
                triageMeta,
                hostedSession: session,
                ...validationPorts,
                semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                supportsSemanticRepairHandoff: true,
            });
            return latestResult;
        });
        if (result.kind === "semantic_repair_handoff" && result.semanticRepairHandoff) {
            return await this.runSemanticRepairSegmentHandoff(
                sessionId,
                { ...options, planName, planContent, triageMeta },
                { ...result, kind: "semantic_repair_handoff", semanticRepairHandoff: result.semanticRepairHandoff },
            );
        }
        if (!options.suppressEpicContinuation) await this.continueEpicAfterValidation(session, result);
        return result;
    }

    async runSemanticRepairSegmentHandoff(
        sessionId: string,
        options: RuntimeSemanticRepairOptions,
        validationResult: SemanticRepairHandoffResult,
    ): Promise<RuntimeValidationResult | null> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runSemanticRepairSegmentHandoff: session not found");
        const managed = session.getManagedMetadata?.();
        const activeWorkflow = session.getActiveExecutionWorkflow?.() || null;
        if (!activeWorkflow) throw new Error("Semantic repair handoff requires an active execution workflow.");
        const workflow = {
            ...activeWorkflow,
            ...validationResult.semanticRepairHandoff.activeWorkflow,
        };
        const { getPlanRevisionForText } = await import("@runwield/plans/format");

        const planId = workflow.triageMeta?.planId || options.triageMeta?.planId;
        if (!planId) throw new Error("Semantic repair handoff requires Plan identity.");
        const evidence = await loadPlanActionEvidence(workflow.projectRoot || session.cwd, planId);
        if (evidence.kind !== "success") throw new Error(evidence.message);
        const handoff = validationResult.semanticRepairHandoff;
        const builtContinuation = workflowSegmentHandoffs.prepareRepair({
            runwieldSessionId: managed?.runwieldSessionId || session.id,
            planId,
            planName: options.planName,
            approvedRevision: await getPlanRevisionForText(options.planContent || ""),
            approvedStatus: workflow.triageMeta?.status || "implemented",
            approvedMarkdown: options.planContent || "",
            preparedEvidence: evidence.evidence,
            activeWorkflow: { ...workflow, ...handoff.activeWorkflow },
            // The handoff names the Agent that resumes the repair; `activeWorkflow`
            // above still carries the canonical `engineer` owner.
            executionOwner: executionRoles.planRuntimeAgent(workflow.executionAgent),
            semanticRound: handoff.semanticRound,
            repairGeneration: handoff.repairGeneration,
            reviewLedger: handoff.reviewLedger,
            repairBaselineTree: handoff.repairBaselineTree,
            lastRepairReport: handoff.lastRepairReport,
            executionState: {
                ...(workflow.executionCwd ? { executionCwd: workflow.executionCwd } : {}),
                ...(workflow.baselineTree ? { baselineTree: workflow.baselineTree } : {}),
            },
            ciState: buildSemanticRepairCiState(options, workflow, handoff),
            priorRepairClaims: workflow.lastRepairReport ? [workflow.lastRepairReport] : [],
            diffText: handoff.diffText,
            findingsSection: handoff.findingsSection,
        });
        const continuation: SemanticRepairContinuation = {
            ...builtContinuation,
            activeWorkflow: workflow,
        };
        if (managed) {
            const latestManaged = session.getManagedMetadata?.() || managed;
            const { successorSegmentId } = await this.turns.rollManagedSessionSegment(sessionId, {
                kind: "semantic_repair",
                transcriptCwd: workflow.executionCwd,
                continuation,
                expectedGeneration: latestManaged.generation,
            });
            return await this.resumePendingExecutionSegmentHandoff(session, options, undefined, {
                segmentId: successorSegmentId,
                repairGeneration: continuation.repair.repairGeneration,
            });
        }
        const result = await this.runSemanticRepairContinuation(session, options, continuation);
        return await this.continueAfterSemanticRepair(sessionId, result);
    }

    private async continueAfterSemanticRepair(
        sessionId: string,
        result: RuntimeValidationResult | SettledSemanticRepair | null,
    ): Promise<RuntimeValidationResult | null> {
        return result && "nextValidation" in result
            ? await this.runValidation(sessionId, result.nextValidation)
            : result;
    }

    private async runSemanticRepairContinuation(
        session: import("../host.ts").HostedSession,
        options: RuntimeSemanticRepairOptions,
        continuation: SemanticRepairContinuation,
        mode: "start" | "managed" | "saved_report" = "start",
    ): Promise<RuntimeValidationResult | SettledSemanticRepair | null> {
        const workflow = continuation.activeWorkflow || {};
        const projectRoot = workflow.projectRoot || session.cwd;
        const executionCwd = workflow.executionCwd || session.cwd;
        const runRepair = async () => {
            session.getManagedOperationCapability?.()?.assertLive();
            if (mode !== "saved_report") {
                const planId = continuation.plan?.planId || workflow.triageMeta?.planId || options.triageMeta?.planId;
                const planName = continuation.plan?.planName || options.planName;
                if (planId && planName && session.getManagedOperationCapability?.()) {
                    session.recordPlanAssociation({ planId, planName, purpose: "recovery" });
                }
                session.setActiveExecutionWorkflow({
                    ...continuation.activeWorkflow,
                    validationRepairGeneration: continuation.repair.repairGeneration,
                });
            }
            const claimRepairCompletion = () =>
                claimPendingValidationRepairCompletion(session, continuation.repair.repairGeneration);
            let acceptedCompletion = claimRepairCompletion();
            if (!acceptedCompletion && mode === "saved_report") return null;
            if (!acceptedCompletion) {
                const { validationHostEvidence } = await import("@runwield/workflow/validation-host-evidence");
                const { getWorktreeReviewDiff } = await import("@runwield/project-runtime/git-snapshot");
                const { buildDiffInspectionSection } = await import("@runwield/workflow/review");
                const diffText =
                    workflow.executionMode === "non_git_in_place" || workflow.nonGitInPlace
                        ? continuation.repair.diffText
                        : await getWorktreeReviewDiff(
                              executionCwd,
                              workflow.worktreeBaseBranch || "",
                              workflow.worktreeBaseRef,
                          );
                session.getManagedOperationCapability?.()?.assertLive();
                await runActiveAgentTurn({
                    hostedSession: session,
                    agentName: primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER,
                    userRequest: validationHostEvidence.repair.prompt({
                        executionCwd,
                        repairCwd: executionCwd,
                        worktreeId: workflow.worktreeId,
                        worktreeBranch: workflow.worktreeBranch,
                        worktreeBaseBranch: workflow.worktreeBaseBranch,
                        ciStateSummary: JSON.stringify(continuation.repair.ciState),
                        authorityNote: "A code reviewer found these issues. Fix every finding.",
                        repairsNeeded: [
                            " Findings",
                            "",
                            continuation.repair.findingsSection || "(no findings text supplied)",
                            "",
                            buildDiffInspectionSection(diffText),
                        ].join("\n"),
                        completionInstruction:
                            "Report a disposition for every finding, then call task_completed. If a finding is still open because something blocked you, stop in plain text instead and name it.",
                    }),
                    cwd: executionCwd,
                    dispatchKind: "validation_repair",
                    resumePreviousRequest: mode === "managed",
                    taskId: continuation.activeWorkflow.planName,
                    subAgentDefinition: { id: agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER },
                    customTools: [createReviewDiffTool({ full: diffText }, { hostedSession: session })],
                });
                acceptedCompletion = claimRepairCompletion();
            }
            if (!acceptedCompletion) {
                const progress = getCurrentValidationProgress(session);
                if (progress) {
                    emitRunWieldSystemStatus(
                        session,
                        "Semantic repair paused before completion.",
                        "warning",
                        updateValidationProgress(progress, { outcome: "paused", stage: "engineer_repair" }),
                    );
                }
                return {
                    kind: "paused",
                    planName: continuation.plan.planName || options.planName,
                    projectRoot,
                    reason: "Semantic repair segment paused before task_completed.",
                };
            }
            const { settleClaimedValidationRepair } =
                await import("../../../src/shared/workflow/validation-supervisor.ts");
            await settleClaimedValidationRepair(
                {
                    projectRoot: executionCwd,
                    planName: continuation.plan.planName,
                    repairGeneration: continuation.repair.repairGeneration,
                    session: session.getManagedMetadata(),
                },
                session,
                acceptedCompletion,
            );
            session.setActiveExecutionWorkflow({
                ...continuation.activeWorkflow,
                lastRepairReport: acceptedCompletion.report,
            });
            return {
                kind: "semantic_repair_completed",
                planName: continuation.plan.planName || options.planName,
                projectRoot,
            };
        };
        const repairResult =
            mode === "start"
                ? await this.runWorkflowOperation(session, "semanticRepairSegment", options, runRepair)
                : await runRepair();
        if (repairResult?.kind === "semantic_repair_completed") {
            const completedPlan = await checkoutPlanDocuments
                .open(executionCwd)
                .load(continuation.plan.planName || options.planName);
            if (!completedPlan) throw new Error("Completed semantic repair Plan is unavailable.");
            const refreshedWorkflow = {
                ...(session.getActiveExecutionWorkflow?.() || continuation.activeWorkflow),
                triageMeta: {
                    ...(continuation.activeWorkflow?.triageMeta || options.triageMeta),
                    ...completedPlan.attrs,
                    revision: completedPlan.revision,
                },
            };
            session.setActiveExecutionWorkflow(refreshedWorkflow);
            return {
                nextValidation: {
                    ...options,
                    planName: continuation.plan.planName || options.planName,
                    planContent: completedPlan.markdown || options.planContent,
                    triageMeta: refreshedWorkflow.triageMeta,
                    executionContext: refreshedWorkflow,
                    trigger: "repair",
                    taskCompletionId: continuation.repair.repairGeneration,
                    skipPendingSegmentResume: true,
                },
            };
        }
        return repairResult;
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
            const { resolveEpicContinuation, runEpicChildContinuation } =
                await import("../../../src/shared/workflow/epic-continuation.ts");
            let resolution: EpicContinuationResolution =
                currentContinuation.resolution ||
                (await resolveEpicContinuation({
                    cwd: currentContinuation.projectRoot,
                    completedPlanName: currentContinuation.completedPlanName,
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

            const adapter = currentOldSession.getInteractionAdapter();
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
                newSession.setInteractionAdapter(adapter);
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
                        options: { expectedGeneration: nextManaged.generation ?? undefined },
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
            const before = this.reads.getSessionSnapshot(sessionId)?.managed?.generation ?? null;
            const result = await this.managedOperations.runManagedStandaloneMutation(
                sessionId,
                "workflow_operation",
                (session, capability) => {
                    const association = session.recordPlanAssociation(entry);
                    return {
                        ok: true,
                        association,
                        committedGeneration: capability ? null : null,
                        operationId: capability?.operationId || null,
                    };
                },
                { activateAgent: false },
            );
            if (result?.ok === false) return result;
            const after = this.reads.getSessionSnapshot(sessionId)?.managed?.generation ?? null;
            return {
                ...result,
                committedGeneration: before === after ? null : after,
            };
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    }
}
