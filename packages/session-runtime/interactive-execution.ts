import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import {
    SAVED_APPROVAL_CHANGED,
    checkoutPlanApproval,
    checkoutPlanReview,
    type ApprovedExecutionReceipt,
} from "@runwield/plans/checkout-plan-review";
import { planActionEvidenceMismatch } from "@runwield/plans/workflow-observations";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import {
    acknowledgeTaskCompletion,
    releaseTaskCompletion,
    type PendingTaskCompletionClaim,
} from "@runwield/workflow/completion-outbox";
import {
    nativePlanningTriage,
    type RuntimeExecutePlanOptions,
    type RuntimeTriageInput,
} from "./runtime/workflow-options.ts";
import { readRetainedExecutionAssociation } from "@runwield/session-runtime/transcript";
import type { PlanActionEvidence } from "@runwield/plans/workflow-observations";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { parseProjectId } from "@runwield/projects";
import { executionRoles, type PostExecutionReport } from "@runwield/workflow/decisions";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { isEpicPlan, resolvePlanExecutionPolicy, isProjectPlan } from "@runwield/plans/format";
import { agentRegistry } from "@runwield/agents";
import { CLI_BIN } from "@runwield/resources/cli-name";

import { emitSystemStatus, requestHostedSessionInteraction, type HostedSession } from "@runwield/session-runtime/host";
import {
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
    type RuntimeInteractionResponse,
    type RuntimeInteractionResponseMetadata,
} from "@runwield/session-runtime/interactions";
import { isExecutablePlanStatus } from "@runwield/plans/lifecycle";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";

import { plans } from "@runwield/plans";
import { normalizePlanApprovalAction, PLAN_APPROVAL_ACTIONS } from "@runwield/plans/plan-approval";
import {
    appendSessionCompleteGuidance,
    isPlanReviewRetryAccepted,
    requestPlanReviewRetryConfirmation,
    requestRecoverablePlanReview,
    SESSION_COMPLETE_GUIDANCE,
} from "@runwield/session-runtime/plan-review-recovery";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { runPlanningAgent } from "./interactive-planning.ts";
import { workflowSegmentHandoffs, type ExecutionSegmentContinuation } from "@runwield/workflow/segment-handoff";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";

import type { PlanStatus, PlanWorktreeExpectation } from "@runwield/plans/lifecycle";
import { runEngineerWithPlan, runEngineerWithSegmentHandoff } from "./execution-agent.ts";
import { workflowPrompts } from "@runwield/workflow/prompts";

import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { PlanFrontMatter } from "@runwield/plans";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";

const { primary: primaryAgentIds } = agentRegistry.ids;

/** Outcome of a native execution turn or a prepared handoff to its next segment. */
export interface PlanExecutionResult extends PostExecutionReport {
    paused?: boolean;
    checkpointPending?: boolean;
    checkpointId?: string;
    canceled?: boolean;
    intentionalComplete?: boolean;
    intentionalCompleteReason?: string;
    message?: string;
    feedback?: string;
    pauseReason?: "stop" | "canceled";
    completionReport?: string;
    executionContext?: ActiveExecutionWorkflow;
    executionSegmentHandoff?: import("@runwield/workflow/segment-handoff").ExecutionSegmentContinuation;
}

/** Execution request with an identified Plan and live Session. */
export interface ExecutePlanOptions extends Omit<
    RuntimeExecutePlanOptions,
    "planName" | "expectedGeneration" | "initialRequest" | "planContent"
> {
    planName: string;
    hostedSession: HostedSession;
}

interface ApprovalSnapshot {
    planId: string;
    revision: string;
    status: string;
    worktree: PlanWorktreeExpectation;
    controllerEvidence?: string;
}

interface HandoffApprovalCheck {
    projectRoot: string;
    planName: string;
    triageMeta: Partial<PlanFrontMatter>;
    approvalSnapshot: ApprovalSnapshot | null;
    currentStatus: PlanStatus;
    sequenceEvidence?: PlanActionEvidence;
}

type HandoffApprovalResult = { kind: "ok" } | { kind: "rejected"; message: string };

interface RecoveryReviewMetadata extends RuntimeInteractionResponseMetadata {
    planId?: string;
}

interface ExecuteSingleEngineerPlanOptions {
    planName: string;
    planBody: string;
    approvedMarkdown?: string;
    approvalTriageMeta?: RuntimeTriageInput;
    approvalEvidence?: PlanActionEvidence;
    triageMeta: Partial<PlanFrontMatter>;
    sessionManager?: SessionManager;
    currentStatus: PlanStatus;
    hostedSession: HostedSession;
    routerMessage?: string;
    reviewFeedback?: string;
    reviewImages?: Array<{ base64: string; mimeType: string }>;
    approvalImageSegmentId?: string;
    collaborationStyle?: "autonomous" | "pair";
    collaborationRecommendation?: "autonomous" | "pair";
    prepareSegmentHandoff?: boolean;
    resumePreviousRequest?: boolean;
}

/** Start or resume approved execution with the Plan and checkout bound to the live Session. */
export async function executePlan(options: ExecutePlanOptions): Promise<PlanExecutionResult> {
    options.hostedSession.getManagedOperationCapability?.()?.assertLive();
    const cwd = options.hostedSession.cwd;
    let selection = options.packageSelection;
    if (!selection && options.approvalEvidence && !checkoutPlanAccess.capture()) {
        selection = await checkoutPlanAccess.select(cwd, options.planName, options.approvalEvidence.planId);
    }
    if (selection)
        return await checkoutPlanAccess.withAccess(cwd, selection, () => executePlanInScope(options), options.planName);
    return await executePlanInScope(options);
}
async function executePlanInScope({
    planName,
    triageMeta: _triageMeta,
    sessionManager,
    hostedSession,
    routerMessage,
    reviewFeedback,
    reviewImages,
    approvalImageSegmentId,
    approvalEvidence,
    prepareSegmentHandoff = false,
    resumePreviousRequest,
}: ExecutePlanOptions): Promise<PlanExecutionResult> {
    if (!hostedSession) throw new Error("executePlan: hostedSession is required");
    const projectRoot = hostedSession.cwd;
    let effectiveReviewFeedback = reviewFeedback;
    let effectiveReviewImages = reviewImages;
    let effectiveApprovalEvidence = approvalEvidence;

    async function tryLoadPlanForExecution() {
        try {
            const location = await checkoutPlanLocations.inspect(projectRoot, planName);
            return { plan: location.plan, error: null };
        } catch (error) {
            return { plan: null, error };
        }
    }

    const initialLoad = await tryLoadPlanForExecution();
    let plan = initialLoad.plan;
    resumePreviousRequest ??= Boolean(plan && ["in_progress", "failed"].includes(plan.attrs.status || ""));
    if (!plan) {
        emitSystemStatus(hostedSession, `ERROR: Could not load plan ${planName}`, {
            level: "error",
            header: "RunWield",
        });
        await workflowMetrics.recording.record(
            {
                category: "execution",
                event: "plan_execution_rejected",
                planName,
                details: { reason: initialLoad.error ? "plan_load_failed" : "plan_not_found" },
            },
            projectRoot,
        );

        let recoveryAttempt = 0;
        let recoveryReason = initialLoad.error ? "plan_load_failed" : "plan_not_found";
        let recoveryResponse: RuntimeInteractionResponse = {
            outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
            message: recoveryReason,
        };
        const planningAgentName = isEpicPlan(
            _triageMeta && {
                classification: _triageMeta.classification ?? undefined,
                type: "type" in _triageMeta ? _triageMeta.type : undefined,
            },
        )
            ? primaryAgentIds.ARCHITECT
            : primaryAgentIds.PLANNER;
        const planningTriage = nativePlanningTriage(_triageMeta);
        while (!plan) {
            recoveryAttempt += 1;
            const retryResponse = await requestPlanReviewRetryConfirmation(
                hostedSession,
                requestHostedSessionInteraction,
                {
                    attempt: recoveryAttempt,
                    reason: recoveryReason,
                    response: recoveryResponse,
                },
            ).catch(() => ({ outcome: RuntimeInteractionOutcomes.CANCELED, value: false }));
            if (!isPlanReviewRetryAccepted(retryResponse)) {
                emitSystemStatus(hostedSession, SESSION_COMPLETE_GUIDANCE, { header: "RunWield" });
                return {
                    repairRequired: false,
                    executionComplete: false,
                    intentionalComplete: true,
                    intentionalCompleteReason: recoveryReason,
                    message: SESSION_COMPLETE_GUIDANCE,
                };
            }

            let reviewedPlanId: string | undefined;
            const recoverableReview = await requestRecoverablePlanReview({
                requestReview: async () => {
                    const { plan: reviewPlan } = await tryLoadPlanForExecution();
                    reviewedPlanId = _triageMeta?.planId ?? reviewPlan?.attrs.planId;
                    if (!reviewPlan || !reviewedPlanId || reviewPlan.attrs.planId !== reviewedPlanId) {
                        throw new Error("The Plan could not be reopened for review.");
                    }
                    return await requestHostedSessionInteraction(
                        hostedSession,
                        {
                            type: RuntimeInteractionTypes.PLAN_REVIEW,
                            prompt: `Review plan "${planName}"`,
                            _meta: {
                                cwd: projectRoot,
                                planName,
                                planId: reviewedPlanId,
                                planPath: reviewPlan.path,
                                triageMeta: planningTriage || {},
                                planningAgentName,
                            },
                        },
                        undefined,
                        hostedSession.getManagedOperationCapability?.() || null,
                    );
                },
                requestRetry: (details) =>
                    requestPlanReviewRetryConfirmation(hostedSession, requestHostedSessionInteraction, details),
                onUnanswered: ({ reason }) => {
                    emitSystemStatus(hostedSession, `Plan review ended without an answer (${reason}).`, {
                        header: "RunWield",
                    });
                },
            });
            if (recoverableReview.kind === "complete") {
                emitSystemStatus(hostedSession, SESSION_COMPLETE_GUIDANCE, { header: "RunWield" });
                return {
                    repairRequired: false,
                    executionComplete: false,
                    intentionalComplete: true,
                    intentionalCompleteReason: recoverableReview.reason,
                    message: SESSION_COMPLETE_GUIDANCE,
                };
            }

            const reviewResponse = recoverableReview.response;
            const submission = checkoutPlanReview.parseAnswerReference(reviewResponse._meta?.committedPlanReview);
            const committed =
                submission && (await checkoutPlanReview.recoverAccepted(projectRoot, submission, planName));
            if (submission && !committed) throw new Error("The accepted Plan review is unavailable.");
            const recoveryMetadata: RecoveryReviewMetadata = reviewResponse._meta || reviewResponse;
            const reviewMeta = { ...recoveryMetadata, ...committed };
            const reviewImages = reviewMeta.images?.filter((image) => "base64" in image);
            if (reviewMeta.remoteReview === true) {
                const message = reviewResponse.message || `Plan "${planName}" saved for remote review.`;
                emitSystemStatus(hostedSession, message, { header: "RunWield" });
                return {
                    repairRequired: false,
                    executionComplete: false,
                    intentionalComplete: true,
                    intentionalCompleteReason: "remote_review",
                    message,
                };
            }
            if (!reviewMeta.approved) {
                const revisionOutcome = await runPlanningAgent({
                    agentName: planningAgentName,
                    intent: "review",
                    initialRequest: [
                        `## Plan Review Re-opened: ${planName}`,
                        "",
                        `docs/plans/${planName}.md could not be loaded for execution. The user provided this feedback while`,
                        "recovering it:",
                        "",
                        reviewMeta.feedback || "(no specific feedback provided)",
                    ].join("\n"),
                    triageMeta: planningTriage,
                    images: reviewImages,
                    sessionManager,
                    hostedSession,
                });
                if (revisionOutcome.outcome === "approved_execute") {
                    const approvedPlanName = revisionOutcome.planName || planName;
                    const approval = revisionOutcome.approval;
                    const approvalEvidence =
                        approval &&
                        (await checkoutPlanApproval.readExecutionEvidence(projectRoot, approvedPlanName, approval));
                    if (approval && !approvalEvidence) {
                        emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                        return { repairRequired: false, executionComplete: false, message: SAVED_APPROVAL_CHANGED };
                    }
                    return await executePlan({
                        planName: approvedPlanName,
                        triageMeta: revisionOutcome.triageMeta || _triageMeta,
                        approvalEvidence,
                        sessionManager,
                        hostedSession,
                        routerMessage,
                        reviewFeedback: revisionOutcome.feedback,
                        reviewImages: revisionOutcome.images,
                    });
                }
                return {
                    repairRequired: false,
                    executionComplete: false,
                    intentionalComplete: revisionOutcome.outcome === "saved" || revisionOutcome.outcome === "canceled",
                    intentionalCompleteReason: `review_${revisionOutcome.outcome}`,
                    message:
                        revisionOutcome.outcome === "saved" || revisionOutcome.outcome === "canceled"
                            ? SESSION_COMPLETE_GUIDANCE
                            : undefined,
                };
            }

            const recoveredLoad = await tryLoadPlanForExecution();
            const recoveredPlan = recoveredLoad.plan;
            if (!recoveredPlan) {
                emitSystemStatus(
                    hostedSession,
                    `Plan could not be loaded after recovered review (${
                        recoveredLoad.error ? "load_failed" : "not_found"
                    }).`,
                    { header: "RunWield" },
                );
                recoveryReason = recoveredLoad.error ? "plan_load_failed" : "plan_not_found";
                recoveryResponse = reviewResponse;
                continue;
            }

            const approvalAttrs = reviewMeta.planAttrs;
            const attrsPlanId =
                approvalAttrs && "planId" in approvalAttrs && typeof approvalAttrs.planId === "string"
                    ? approvalAttrs.planId
                    : undefined;
            const approvedPlanId = plans.identity.parse(reviewMeta.planId ?? attrsPlanId ?? reviewedPlanId);
            const approvedRevision = reviewMeta.revision;
            const currentStatus = recoveredPlan.attrs.status;
            const epic = isProjectPlan(recoveredPlan.attrs);
            const readyStatus = epic ? "ready_for_decomposition" : "ready_for_work";
            if (
                !approvedPlanId ||
                approvedPlanId !== reviewedPlanId ||
                approvedPlanId !== recoveredPlan.attrs.planId ||
                !approvedRevision ||
                approvedRevision !== recoveredPlan.revision ||
                (currentStatus !== "approved" && currentStatus !== readyStatus)
            ) {
                emitSystemStatus(hostedSession, "Plan changed after review. Review the current Plan again.", {
                    header: "RunWield",
                });
                recoveryReason = "stale_plan_review";
                recoveryResponse = reviewResponse;
                continue;
            }

            let ready: ApprovedExecutionReceipt = { planId: approvedPlanId, revision: approvedRevision };
            if (currentStatus === "approved") {
                try {
                    const prepared =
                        submission &&
                        committed &&
                        (await checkoutPlanApproval.finishReadiness(
                            projectRoot,
                            planName,
                            committed,
                            submission.operationId,
                        ));
                    ready = prepared
                        ? {
                              planId: approvedPlanId,
                              revision: prepared.evidence.revision,
                              reviewOperationId: submission.operationId,
                              controllerEvidence: prepared.controllerEvidence,
                          }
                        : await checkoutPlanLifecycle.commitObservedEvent(
                              projectRoot,
                              { planName, planId: approvedPlanId, revision: approvedRevision, status: currentStatus },
                              epic ? "epic_readiness_passed" : "readiness_passed",
                          );
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    emitSystemStatus(hostedSession, `Plan readiness could not be recorded: ${message}`, {
                        header: "RunWield",
                    });
                    recoveryReason = "plan_readiness_failed";
                    recoveryResponse = reviewResponse;
                    continue;
                }
            }

            const approvalAction = normalizePlanApprovalAction({
                classification: recoveredPlan.attrs.classification,
                action: reviewMeta.approvalAction,
            });
            if (approvalAction !== PLAN_APPROVAL_ACTIONS.RUN) {
                emitSystemStatus(
                    hostedSession,
                    appendSessionCompleteGuidance(`Plan saved. Resume later with: ${CLI_BIN} load-plan ${planName}`),
                    { header: "RunWield" },
                );
                return {
                    repairRequired: false,
                    executionComplete: false,
                    intentionalComplete: true,
                    intentionalCompleteReason: "saved_for_later",
                    message: SESSION_COMPLETE_GUIDANCE,
                };
            }
            effectiveApprovalEvidence = await checkoutPlanApproval.readExecutionEvidence(projectRoot, planName, ready);
            if (!effectiveApprovalEvidence) {
                emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                recoveryReason = "stale_plan_review";
                recoveryResponse = reviewResponse;
                continue;
            }

            plan = {
                ...recoveredPlan,
                attrs: { ...recoveredPlan.attrs, status: readyStatus },
                revision: ready.revision,
            };
            if (typeof reviewMeta.feedback === "string" && reviewMeta.feedback.trim()) {
                effectiveReviewFeedback = reviewMeta.feedback;
            }
            if (reviewImages?.length) effectiveReviewImages = reviewImages;
        }
    }

    const effectiveMeta = { ...plan.attrs };
    const policy = resolvePlanExecutionPolicy(effectiveMeta);
    if (!policy.ok && policy.reason !== "project_epic") {
        emitSystemStatus(hostedSession, `ERROR: ${policy.error}`, { level: "error", header: "RunWield" });
        await workflowMetrics.recording.record(
            {
                category: "execution",
                event: "plan_execution_rejected",
                planName,
                details: { reason: policy.reason },
            },
            projectRoot,
        );
        return { repairRequired: false, executionComplete: false, error: policy.error };
    }
    if (!policy.ok) {
        const error = `Plan ${planName} is a PROJECT Epic container and cannot be executed directly.`;
        emitSystemStatus(hostedSession, `ERROR: ${error}`, { level: "error", header: "RunWield" });
        await workflowMetrics.recording.record(
            {
                category: "execution",
                event: "plan_execution_rejected",
                planName,
                details: { reason: "epic_container", classification: effectiveMeta.classification },
            },
            projectRoot,
        );
        return { repairRequired: false, executionComplete: false, error };
    }

    effectiveMeta.executionAgent = policy.policy.executionAgent;
    effectiveMeta.collaborationRecommendation = policy.policy.collaborationRecommendation;

    const continuingAcceptedPreparation =
        prepareSegmentHandoff &&
        effectiveApprovalEvidence?.reviewOperationId &&
        effectiveApprovalEvidence.status === "in_progress" &&
        plan.attrs.status === "in_progress" &&
        effectiveApprovalEvidence.revision === plan.revision;
    if (!isExecutablePlanStatus(plan.attrs.status) && !continuingAcceptedPreparation) {
        const error = `Plan ${planName} is not ready for work (status: ${plan.attrs.status}).`;
        emitSystemStatus(hostedSession, `ERROR: ${error}`, { level: "error", header: "RunWield" });
        await workflowMetrics.recording.record(
            {
                category: "execution",
                event: "plan_execution_rejected",
                planName,
                details: { reason: "not_ready_for_work", status: plan.attrs.status },
            },
            projectRoot,
        );
        return { repairRequired: false, executionComplete: false, error };
    }

    const collaboration = executionRoles.collaboration(policy.policy, Boolean(hostedSession.getInteractionAdapter?.()));
    if (collaboration.resolutionReason === "canonical_pair_unavailable") {
        emitSystemStatus(
            hostedSession,
            "Pair Execution is recommended by the Plan but unavailable in this host; continuing with autonomous Plan execution.",
            { header: "RunWield" },
        );
    }
    if (policy.policy.executionAgent === primaryAgentIds.FRONTEND_ENGINEER) {
        await workflowMetrics.recording.record(
            {
                category: "execution",
                event: "frontend_runtime_style_resolved",
                details: {
                    policySource: policy.policy.source,
                    recommendation: collaboration.recommendation,
                    runtimeStyle: collaboration.style,
                    pairCapable: collaboration.pairCapable,
                    resolutionReason: collaboration.resolutionReason,
                },
            },
            projectRoot,
        );
    }

    await workflowMetrics.recording.record(
        {
            category: "execution",
            event: "plan_execution_started",
            planName,
            details: { classification: effectiveMeta.classification, status: effectiveMeta.status },
        },
        projectRoot,
    );

    emitSystemStatus(hostedSession, `=== Executing Plan: ${planName} ===`, { header: "RunWield" });

    // PROJECT Epics are containers handled above; executable child planned-change plans use the normal single-plan execution path.
    const result = await executeSingleEngineerPlan({
        planName,
        planBody: workflowPrompts.engineerPlanBody(plan.markdown),
        approvedMarkdown: plan.markdown,
        approvalTriageMeta: _triageMeta,
        approvalEvidence: effectiveApprovalEvidence,
        triageMeta: effectiveMeta,
        sessionManager,
        currentStatus: plan.attrs.status,
        hostedSession,
        routerMessage,
        reviewFeedback: effectiveReviewFeedback,
        reviewImages: effectiveReviewImages,
        approvalImageSegmentId,
        collaborationStyle: collaboration.style,
        collaborationRecommendation: collaboration.recommendation,
        prepareSegmentHandoff,
        resumePreviousRequest,
    });
    if (!result.executionComplete) {
        await workflowMetrics.outcomes.capture(projectRoot, {
            category: "execution",
            event: "plan_execution_result",
            operationId: crypto.randomUUID(),
            planName,
            outcome: "ongoing",
            attemptId: result.executionContext?.worktreeId,
            session: hostedSession,
        });
        return result;
    }

    const executionContext = result.executionContext || hostedSession?.getActiveExecutionWorkflow?.();
    try {
        const workflow = await openCheckoutWorkflow({
            cwd: projectRoot,
            planName,
            planId: executionContext?.triageMeta.planId ?? effectiveMeta.planId,
            projectId: parseProjectId(hostedSession.getManagedMetadata?.()?.projectId),
        });
        const reported = result.completionClaim?.workflow;
        const approval =
            reported &&
            readRetainedExecutionAssociation(
                hostedSession.getRootSessionManager(),
                reported,
                hostedSession.getManagedMetadata()?.runwieldSessionId,
            );
        const attempt = await workflow.resumeSavedAttempt({
            workflow: reported,
            reviewOperationId: approval?.reviewOperationId,
            reviewAttemptId: approval?.reviewAttemptId,
            hostedSession,
        });
        await attempt.acceptCompletion({ executionReport: result.completionReport });
        if (result.completionClaim) acknowledgeTaskCompletion(hostedSession, result.completionClaim);
    } catch (error) {
        if (result.completionClaim) releaseTaskCompletion(hostedSession, result.completionClaim);
        const reason = error instanceof Error ? error.message : String(error);
        try {
            await workflowMetrics.outcomes.capture(projectRoot, {
                category: "execution",
                event: "implementation_checkpoint_failed",
                operationId: crypto.randomUUID(),
                planName,
                outcome: "ongoing",
                attemptId: result.executionContext?.worktreeId,
                session: hostedSession,
            });
        } catch {
            // The checkpoint failure remains the authoritative error.
        }
        emitSystemStatus(
            hostedSession,
            `Implementation remains recoverable but was not marked complete because its worktree checkpoint failed: ${reason}`,
            { level: "error", header: "RunWield" },
        );
        return {
            repairRequired: true,
            executionComplete: false,
            error: reason,
            ...(executionContext ? { executionContext } : {}),
            ...(result.completionReport ? { completionReport: result.completionReport } : {}),
        };
    }
    await workflowMetrics.outcomes.capture(projectRoot, {
        category: "execution",
        event: "plan_execution_result",
        operationId: crypto.randomUUID(),
        planName,
        outcome: "succeeded",
        attemptId: result.executionContext?.worktreeId,
        session: hostedSession,
    });

    emitSystemStatus(hostedSession, `✅ Plan implementation complete and checkpointed: ${planName}`, {
        header: "RunWield",
    });
    return {
        repairRequired: false,
        executionComplete: true,
        ...(executionContext ? { executionContext } : {}),
        ...(result.completionReport ? { completionReport: result.completionReport } : {}),
    };
}

function emitLaunchingExecutionAgent(hostedSession: HostedSession | undefined, agentDisplayName: string): boolean {
    return emitSystemStatus(hostedSession, `Starting ${agentDisplayName}...`, { header: "RunWield" });
}

async function executeSingleEngineerPlan({
    planName,
    planBody,
    approvedMarkdown,
    approvalTriageMeta,
    approvalEvidence,
    triageMeta,
    sessionManager,
    currentStatus,
    hostedSession,
    routerMessage,
    reviewFeedback,
    reviewImages,
    approvalImageSegmentId,
    collaborationStyle = "autonomous",
    collaborationRecommendation = "autonomous",
    prepareSegmentHandoff = false,
    resumePreviousRequest = false,
}: ExecuteSingleEngineerPlanOptions): Promise<PlanExecutionResult & { completionClaim?: PendingTaskCompletionClaim }> {
    hostedSession.getManagedOperationCapability?.()?.assertLive();
    if (approvalEvidence?.sequenceReview && approvalEvidence.status === "ready_for_work") {
        const approvedPlanId = plans.identity.parse(approvalEvidence.planId);
        const verified =
            approvedPlanId &&
            (await checkoutPlanApproval.readExecutionEvidence(hostedSession.cwd, planName, {
                ...approvalEvidence,
                planId: approvedPlanId,
            }));
        if (!verified) return { repairRequired: false, executionComplete: false, error: SAVED_APPROVAL_CHANGED };
        approvalEvidence = verified;
    }
    const approvalSnapshot = approvalEvidence
        ? {
              planId: approvalEvidence.planId,
              revision: approvalEvidence.revision,
              status: approvalEvidence.status,
              worktree: approvalEvidence.worktree,
              controllerEvidence: approvalEvidence.controllerEvidence,
          }
        : normalizeApprovalSnapshotForHandoff(approvalTriageMeta);
    if (prepareSegmentHandoff) {
        const approvalValidation = await validateApprovedPlanSnapshotForHandoff({
            projectRoot: hostedSession.cwd,
            planName,
            triageMeta,
            approvalSnapshot,
            currentStatus,
            sequenceEvidence: approvalEvidence?.sequenceReview ? approvalEvidence : undefined,
        });
        if (approvalValidation.kind !== "ok") {
            return { repairRequired: false, executionComplete: false, error: approvalValidation.message };
        }
    }
    let executionContext;
    try {
        const workflow = await openCheckoutWorkflow({
            cwd: hostedSession.cwd,
            planName,
            planId: approvalSnapshot?.planId || triageMeta?.planId,
            projectId: parseProjectId(hostedSession.getManagedMetadata?.()?.projectId),
        });
        executionContext = (
            await workflow.startOrResume({
                executionCheckout: hostedSession.cwd,
                hostedSession,
                executionHost: sessionExecutionPreparationHost(hostedSession),
                expectedRevision:
                    approvalEvidence?.status === "ready_for_work" || approvalEvidence?.reviewOperationId
                        ? approvalEvidence.revision
                        : undefined,
                reviewOperationId: approvalEvidence?.reviewOperationId,
                sequenceReview:
                    approvalEvidence?.status === "ready_for_work" ? approvalEvidence.sequenceReview : undefined,
                expectedControllerEvidence: approvalEvidence?.controllerEvidence,
                collaborationStyle,
                collaborationRecommendation,
            })
        ).state;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failedWorkflow = hostedSession?.getActiveExecutionWorkflow?.();
        if (failedWorkflow?.planName === planName && failedWorkflow.collaborationStyle === "pair") {
            hostedSession?.setActiveExecutionWorkflow({
                ...failedWorkflow,
                collaborationStyle: "autonomous",
            });
        }
        emitSystemStatus(hostedSession, `Execution did not start: ${message}`, {
            level: "error",
            header: "RunWield",
        });
        return { repairRequired: false, executionComplete: false, error: message };
    }
    const executionCwd = executionContext.executionCwd;
    if (!executionCwd) {
        return {
            repairRequired: true,
            executionComplete: false,
            error: `Prepared execution has no checkout: ${planName}`,
        };
    }
    const preparedPlan = (await checkoutPlanLocations.resolve(executionCwd, planName)).plan;
    if (!preparedPlan) {
        return {
            repairRequired: false,
            executionComplete: false,
            error: `Prepared execution Plan is missing: ${planName}`,
        };
    }
    const frozenDocuments = await checkoutWorkflowPreparation.readFrozenExecutionDocuments(
        planName,
        executionContext.packageInput,
    );
    if (approvalEvidence?.reviewOperationId && executionContext.nonGitInPlace && !frozenDocuments) {
        if (!checkoutPlanApproval.isRetainedExecutionCurrent(preparedPlan, approvalEvidence.reviewOperationId))
            return { repairRequired: false, executionComplete: false, error: SAVED_APPROVAL_CHANGED };
    }
    planBody = frozenDocuments?.planBody ?? workflowPrompts.engineerPlanBody(preparedPlan.markdown);
    approvedMarkdown = frozenDocuments?.approvedMarkdown ?? preparedPlan.markdown;
    if (prepareSegmentHandoff) {
        const managed = hostedSession.getManagedMetadata?.();
        if (!managed?.runwieldSessionId) {
            return {
                repairRequired: false,
                executionComplete: false,
                error: "Managed execution handoff requires Session metadata.",
            };
        }
        if (!approvalSnapshot) {
            return {
                repairRequired: false,
                executionComplete: false,
                error: "Managed execution handoff requires complete approval-time Plan action evidence.",
            };
        }
        const preparedEvidence = await loadPlanActionEvidence(
            executionContext.projectRoot || hostedSession.cwd,
            approvalSnapshot.planId,
        );
        if (preparedEvidence.kind !== "success") {
            return { repairRequired: false, executionComplete: false, error: preparedEvidence.message };
        }
        return {
            repairRequired: false,
            executionComplete: false,
            executionContext,
            executionSegmentHandoff: workflowSegmentHandoffs.prepareExecution({
                runwieldSessionId: managed.runwieldSessionId,
                planId: approvalSnapshot.planId,
                planName,
                approvedRevision: approvalSnapshot.revision,
                approvedStatus: approvalSnapshot.status,
                approvedMarkdown: approvedMarkdown ? workflowPrompts.engineerPlanBody(approvedMarkdown) : planBody,
                approvalFeedback: reviewFeedback,
                approvalImages: approvalImageSegmentId ? undefined : reviewImages,
                approvalImageSegmentId,
                reviewOperationId: approvalEvidence?.reviewOperationId,
                preparedEvidence: preparedEvidence.evidence,
                activeWorkflow: executionContext,
                executionOwner: executionRoles.planRuntimeAgent(executionContext.executionAgent),
                collaborationStyle,
                collaborationRecommendation,
            }),
        };
    }
    const runtimeExecutionAgent = executionRoles.planRuntimeAgent(executionContext.executionAgent);
    emitLaunchingExecutionAgent(
        hostedSession,
        agentRegistry.displayName(runtimeExecutionAgent, executionContext.projectRoot || hostedSession?.cwd),
    );
    const engineerResult = await runEngineerWithPlan(
        planName,
        planBody,
        sessionManager,
        executionCwd,
        hostedSession,
        executionContext.projectRoot,
        routerMessage,
        reviewFeedback,
        reviewImages,
        runtimeExecutionAgent,
        resumePreviousRequest,
    );
    if (!engineerResult.completed) {
        return {
            repairRequired: false,
            executionComplete: false,
            ...(executionContext ? { executionContext } : {}),
            ...(engineerResult.checkpointPending
                ? { checkpointPending: true, checkpointId: engineerResult.checkpointId }
                : {}),
            ...(engineerResult.paused ? { paused: true, pauseReason: engineerResult.pauseReason } : {}),
            ...(engineerResult.error ? { error: engineerResult.error } : {}),
        };
    }
    return {
        repairRequired: false,
        executionComplete: true,
        ...(executionContext ? { executionContext } : {}),
        ...(engineerResult.completionReport ? { completionReport: engineerResult.completionReport } : {}),
        ...(engineerResult.completionClaim ? { completionClaim: engineerResult.completionClaim } : {}),
    };
}

async function validateApprovedPlanSnapshotForHandoff({
    projectRoot,
    planName,
    triageMeta,
    approvalSnapshot,
    currentStatus,
    sequenceEvidence,
}: HandoffApprovalCheck): Promise<HandoffApprovalResult> {
    if (!approvalSnapshot) {
        return {
            kind: "rejected",
            message: "Managed execution handoff requires complete approval-time Plan action evidence.",
        };
    }
    // The Sequence owner supplies live execution guards again under its family locks at start.
    const observation = sequenceEvidence
        ? undefined
        : await loadPlanActionEvidence(projectRoot, approvalSnapshot.planId);
    const evidence = sequenceEvidence ?? (observation?.kind === "success" ? observation.evidence : undefined);
    if (!evidence)
        return {
            kind: "rejected",
            message: observation && observation.kind !== "success" ? observation.message : SAVED_APPROVAL_CHANGED,
        };
    const mismatch = planActionEvidenceMismatch(evidence, { ...approvalSnapshot, planName });
    if (mismatch === "identity" || (triageMeta?.planId && triageMeta.planId !== approvalSnapshot.planId)) {
        return { kind: "rejected", message: "Plan action evidence no longer matches the approved Plan." };
    }
    if (mismatch === "revision") {
        return {
            kind: "rejected",
            message: "Plan revision changed after approval. Refresh Plan review before execution handoff.",
        };
    }
    if (mismatch === "status" || currentStatus !== evidence.status) {
        return {
            kind: "rejected",
            message: "Plan status changed after approval. Refresh Plan review before execution handoff.",
        };
    }
    if (mismatch === "worktree") {
        return {
            kind: "rejected",
            message: "Plan worktree evidence changed after approval. Refresh Plan review before execution handoff.",
        };
    }
    if (mismatch === "controller") return { kind: "rejected", message: SAVED_APPROVAL_CHANGED };
    return { kind: "ok" };
}

function normalizeApprovalSnapshotForHandoff(snapshot?: RuntimeTriageInput): ApprovalSnapshot | null {
    if (!snapshot) return null;
    const planId = typeof snapshot.planId === "string" && snapshot.planId.trim() ? snapshot.planId.trim() : "";
    const revision = nonEmptyString("revision" in snapshot ? snapshot.revision : undefined);
    const status = typeof snapshot.status === "string" && snapshot.status.trim() ? snapshot.status.trim() : "";
    const worktree = normalizeApprovalWorktreeEvidence(
        ("worktree" in snapshot ? snapshot.worktree : undefined) ||
            ("expectedWorktree" in snapshot ? snapshot.expectedWorktree : undefined),
    );
    if (!planId || !revision || !status || !worktree) return null;
    return { planId, revision, status, worktree };
}

function normalizeApprovalWorktreeEvidence(worktree?: PlanWorktreeExpectation): PlanWorktreeExpectation | null {
    if (!worktree) return null;
    if (worktree.kind === "none") return { kind: "none" };
    if (worktree.kind !== "attempt") return null;
    const id = nonEmptyString(worktree.id);
    const planId = nonEmptyString(worktree.planId);
    const status = nonEmptyString(worktree.status);
    const branch = nonEmptyString(worktree.branch);
    const baseBranch = nonEmptyString(worktree.baseBranch);
    const baseRef = nonEmptyString(worktree.baseRef);
    const baseCommit = nonEmptyString(worktree.baseCommit);
    if (!id || !planId || !status || !branch || !baseBranch || !baseRef || !baseCommit) return null;
    return { kind: "attempt", id, planId, status, branch, baseBranch, baseRef, baseCommit };
}

function nonEmptyString(value: string | null | undefined): string {
    return typeof value === "string" && value.trim() ? value.trim() : "";
}

/** Start the native execution turn recorded in the accepted segment handoff. */
export interface PreparedPlanSegmentHandoffOptions {
    continuation: ExecutionSegmentContinuation;
    sessionManager?: SessionManager;
    hostedSession: HostedSession;
}

/** Resume the prepared checkout and settle its recorded completion. */
export async function executePreparedPlanSegmentHandoff({
    continuation,
    sessionManager,
    hostedSession,
}: PreparedPlanSegmentHandoffOptions): Promise<PlanExecutionResult> {
    const workflow = continuation.activeWorkflow;
    hostedSession.getManagedOperationCapability?.()?.assertLive();
    const planWorkflow = await openCheckoutWorkflow({
        cwd: workflow.projectRoot || hostedSession.cwd,
        planName: continuation.plan.planName,
        planId: continuation.plan.planId,
        projectId: parseProjectId(hostedSession.getManagedMetadata?.()?.projectId),
    });
    hostedSession.setActiveExecutionWorkflow(workflow);
    emitLaunchingExecutionAgent(
        hostedSession,
        agentRegistry.displayName(
            executionRoles.planRuntimeAgent(continuation.executionOwner),
            workflow.projectRoot || hostedSession.cwd,
        ),
    );
    const engineerResult = await runEngineerWithSegmentHandoff({
        continuation,
        sessionManager,
        hostedSession,
    });
    if (!engineerResult.completed) {
        return {
            repairRequired: false,
            executionComplete: false,
            executionContext: workflow,
            ...(engineerResult.checkpointPending
                ? { checkpointPending: true, checkpointId: engineerResult.checkpointId }
                : {}),
            ...(engineerResult.paused ? { paused: true, pauseReason: engineerResult.pauseReason } : {}),
            ...(engineerResult.error ? { error: engineerResult.error } : {}),
        };
    }
    try {
        const reported = engineerResult.completionClaim?.workflow;
        const approval =
            reported &&
            readRetainedExecutionAssociation(
                hostedSession.getRootSessionManager(),
                reported,
                hostedSession.getManagedMetadata()?.runwieldSessionId,
            );
        const sameHandoff =
            reported &&
            workflow.executionAttemptStartedAtMs &&
            reported.executionAttemptStartedAtMs === workflow.executionAttemptStartedAtMs &&
            reported.triageMeta.planId === workflow.triageMeta.planId;
        const attempt = await planWorkflow.resumeSavedAttempt({
            workflow: reported,
            reviewOperationId:
                approval?.reviewOperationId ?? (sameHandoff ? continuation.reviewOperationId : undefined),
            reviewAttemptId: approval?.reviewAttemptId,
            hostedSession,
        });
        await attempt.acceptCompletion({ executionReport: engineerResult.completionReport });
        if (engineerResult.completionClaim) acknowledgeTaskCompletion(hostedSession, engineerResult.completionClaim);
    } catch (error) {
        if (engineerResult.completionClaim) releaseTaskCompletion(hostedSession, engineerResult.completionClaim);
        const reason = error instanceof Error ? error.message : String(error);
        return {
            repairRequired: true,
            executionComplete: false,
            error: reason,
            executionContext: workflow,
            ...(engineerResult.completionReport ? { completionReport: engineerResult.completionReport } : {}),
        };
    }
    return {
        repairRequired: false,
        executionComplete: true,
        executionContext: workflow,
        ...(engineerResult.completionReport ? { completionReport: engineerResult.completionReport } : {}),
    };
}
