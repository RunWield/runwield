import { SAVED_APPROVAL_CHANGED, checkoutPlanApproval, checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";

import {
    buildPlanConversationRequest,
    buildReReviewRevisionRequest,
    type PlanReviewOutcome,
    type PlanReviewRequest,
} from "./plan-review.ts";
import { isSequencePlan, resolvePlanExecutionPolicy, isProjectPlan } from "@runwield/plans/format";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { prepareSequenceReviewPresentation, prepareSequenceReviewVersion } from "@runwield/plans/retained-plan-review";

/**
 * @module session-runtime/direct-plan-review
 * Direct Plan Review handling for Plans loaded from disk.
 *
 * This module owns the shortcut that opens Plannotator without first running
 * Planner or Architect. The review decision still routes through the normal
 * lifecycle, planning, execution, and Slicer handoffs.
 */

import { agentRegistry } from "@runwield/agents";
import { CLI_BIN } from "@runwield/resources/cli-name";
import { plans, type PlanFrontMatter } from "@runwield/plans";

import { decidePostExecution, decidePostPlanning } from "@runwield/workflow/decisions";
import { isPlanReviewableWithoutReopen } from "@runwield/plans/lifecycle";
import { loadPlanActionEvidence, type PlanActionEvidence } from "@runwield/plans/workflow-observations";

import { normalizePlanApprovalAction, PLAN_APPROVAL_ACTIONS } from "@runwield/plans/plan-approval";
import {
    appendSessionCompleteGuidance,
    requestRecoverablePlanReview,
    SESSION_COMPLETE_GUIDANCE,
} from "./plan-review-recovery.ts";
import { RuntimeInteractionOutcomes } from "./interactions.ts";
import {
    confirmAffectedPathChangesBeforeExecution,
    executePostPlanningDecision,
    prepareApprovedPlanForWork,
    postExecutionReport,
    type PlanExecutionSession,
    type PlanWorkflowPresentation,
    shouldKeepPlanningAgentActive,
    validatePlanExecutionPolicyForReadiness,
    validatePostExecutionDecision,
} from "./plan-execution.ts";
import { assertRecoveryWorktreeIsManaged, resolveRecoveryWorktree } from "@runwield/plans/checkout-recovery-source";
import type { SessionRuntime } from "./session-runtime.ts";
import type {
    RuntimeExecutePlanOptions,
    RuntimePlanningOptions,
    RuntimeSlicerOptions,
} from "./runtime/workflow-options.ts";

interface DirectReviewSession extends PlanExecutionSession {
    managedRunwieldSessionId?: string;
    switchAgent(agentName: string): Promise<void>;
    executePlan(options: RuntimeExecutePlanOptions): ReturnType<SessionRuntime["executePlan"]>;
    runPlanningAgent(options: RuntimePlanningOptions): ReturnType<SessionRuntime["runPlanningAgent"]>;
    runSlicerAgent(options: RuntimeSlicerOptions): ReturnType<SessionRuntime["runSlicerAgent"]>;
    clearActiveExecutionWorkflow(): Promise<void>;
    reviewPlan(request: PlanReviewRequest): Promise<PlanReviewOutcome>;
}

interface ReviewableLoadedPlan {
    planName: string;
    revision?: string;
    path: string;
    attrs: PlanFrontMatter;
    body?: string;
    markdown?: string;
}

export interface DirectReviewOptions {
    projectRoot: string;
    plan: ReviewableLoadedPlan;
    agentName: string;
    activatePlanningAgent?: boolean;
    deferExecution?: boolean;
    uiAPI: PlanWorkflowPresentation;
    session: DirectReviewSession;
}

export interface DirectPlanReviewEligibility {
    eligible: boolean;
    reason?: "unsupported_status" | "invalid_execution_policy";
    message?: string;
}

interface ReviewedExecutionOptions extends Pick<RuntimeExecutePlanOptions, "reviewFeedback" | "reviewImages"> {
    planName: string;
    triageMeta: Partial<PlanFrontMatter>;
    approvalEvidence: PlanActionEvidence;
}

export interface DirectPlanReviewResult {
    keepPlanAgentActive: boolean;
    reviewUnanswered?: boolean;
    executionToStart?: {
        options: ReviewedExecutionOptions;
        fallbackPlanContent: string;
    };
}

const DIRECT_REVIEW_STATUSES = new Set(["draft", "approved", "ready_for_work", "ready_for_decomposition"]);

export function getDirectPlanReviewEligibility(plan: { attrs: PlanFrontMatter }): DirectPlanReviewEligibility {
    if (!DIRECT_REVIEW_STATUSES.has(plan.attrs.status || "")) {
        return { eligible: false, reason: "unsupported_status" };
    }
    if (isProjectPlan(plan.attrs)) return { eligible: true };

    const policy = resolvePlanExecutionPolicy(plan.attrs);
    if (!policy.ok) {
        return { eligible: false, reason: "invalid_execution_policy", message: policy.error };
    }

    return { eligible: true };
}

export async function reviewLoadedPlanDirectly({
    projectRoot,
    plan,
    agentName,
    activatePlanningAgent = true,
    deferExecution = false,
    uiAPI,
    session,
}: DirectReviewOptions): Promise<DirectPlanReviewResult> {
    await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, plan.planName);
    assertRecoveryWorktreeIsManaged(plan.planName, await resolveRecoveryWorktree(projectRoot, plan));

    const rearm = async (): Promise<DirectPlanReviewResult> => {
        const { plan: saved } = await checkoutPlanLocations.inspect(projectRoot, plan.planName);
        if (!saved) throw new Error(`Plan ${plan.planName} is unavailable for review.`);
        const eligibility = getDirectPlanReviewEligibility(saved);
        if (!eligibility.eligible)
            throw new Error(eligibility.message || `Plan ${plan.planName} cannot be reviewed in its current status.`);
        return await reviewLoadedPlanDirectly({
            projectRoot,
            plan: { ...saved, planName: plan.planName },
            agentName,
            activatePlanningAgent: false,
            deferExecution,
            uiAPI,
            session,
        });
    };
    const deferredPlanningExecution = async (
        decision: ReturnType<typeof decidePostPlanning>,
    ): Promise<DirectPlanReviewResult | null> => {
        if (!deferExecution || decision.kind !== "execute_plan" || !decision.payload.planName) return null;
        const planName = decision.payload.planName;
        const location = await checkoutPlanLocations.inspect(projectRoot, planName);
        if (!location.plan) throw new Error(`Plan ${planName} is unavailable for execution.`);
        const confirmed = await confirmAffectedPathChangesBeforeExecution({
            projectRoot,
            planName,
            triageMeta: location.plan.attrs,
            uiAPI,
        });
        if (!confirmed) return { keepPlanAgentActive: true };
        const approval = decision.payload.approval;
        const evidence = approval
            ? await checkoutPlanApproval.readExecutionEvidence(projectRoot, planName, approval)
            : await loadPlanActionEvidence(projectRoot, location.plan.attrs.planId || "").then((result) => {
                  if (result.kind !== "success") throw new Error(result.message);
                  return result.evidence;
              });
        if (
            !evidence ||
            (approval &&
                (location.plan.attrs.planId !== approval.planId ||
                    (!approval.sequenceReview && location.plan.revision !== evidence.revision)))
        ) {
            uiAPI.appendSystemMessage(SAVED_APPROVAL_CHANGED, true, "RunWield");
            return { keepPlanAgentActive: true };
        }
        return {
            keepPlanAgentActive: false,
            executionToStart: {
                options: {
                    planName,
                    triageMeta: location.plan.attrs,
                    approvalEvidence: evidence,
                    reviewFeedback: decision.payload.reviewFeedback,
                    reviewImages: decision.payload.reviewImages,
                },
                fallbackPlanContent: location.plan.markdown || location.plan.body || "",
            },
        };
    };
    const conversationError = (error: Error) =>
        uiAPI.appendSystemMessage(error.message || "The Agent turn failed.", true, "RunWield");

    if (isSequencePlan(plan.attrs)) {
        // Freeze the complete saved set before presentation. No Planner turn is needed to open it.
        const { documentRoot } = await checkoutPlanLocations.resolve(projectRoot, plan.planName);
        const documents = await prepareSequenceReviewPresentation(documentRoot, plan.planName);
        const displayedVersion = await prepareSequenceReviewVersion(
            documentRoot,
            plan.planName,
            documents,
            session.managedRunwieldSessionId,
        );
        const recovered = await requestRecoverablePlanReview({
            requestReview: () =>
                session.reviewPlan({
                    planName: plan.planName,
                    planPath: documents[0].planPath,
                    documentRoot,
                    planningAgentName: agentName,
                    triageMeta: documents[0].frontmatter,
                    sequenceDocuments: documents,
                    displayedVersion,
                }),
            requestRetry: async ({ response }) => {
                if (response?.cancellationReason === "runtime_cancel") {
                    return { outcome: RuntimeInteractionOutcomes.CANCELED, value: false };
                }
                const answer = await uiAPI.promptSelect("Review the Sequence again?", [
                    { value: "yes", label: "Yes" },
                    { value: "no", label: "No" },
                ]);
                return answer === "yes"
                    ? { outcome: RuntimeInteractionOutcomes.ACCEPTED, value: true }
                    : { outcome: RuntimeInteractionOutcomes.CANCELED, value: false };
            },
        });
        if (recovered.kind === "complete") {
            uiAPI.appendSystemMessage(SESSION_COMPLETE_GUIDANCE, false, "RunWield");
            return { keepPlanAgentActive: true, reviewUnanswered: true };
        }
        const response = recovered.response;
        const submission = response.committedPlanReview;
        const committed =
            submission && (await checkoutPlanReview.recoverAccepted(documentRoot, submission, plan.planName));
        if (submission && !committed) throw new Error("The accepted Sequence review is unavailable.");
        if (!response.sequenceDecision && !committed) {
            uiAPI.appendSystemMessage(
                "The review response omitted the Sequence decisions. Reopen the complete review.",
                true,
                "RunWield",
            );
            return { keepPlanAgentActive: true };
        }
        const applied =
            committed ??
            (await checkoutPlanReview.applySequence(
                documentRoot,
                displayedVersion,
                response.sequenceDecision!,
                response.documentRevision,
            ));
        if (applied.cancellationReason) {
            uiAPI.appendSystemMessage(applied.feedback || "Reopen the complete Sequence review.", true, "RunWield");
            return { keepPlanAgentActive: true };
        }
        if (applied.approved && applied.approvalAction !== PLAN_APPROVAL_ACTIONS.RUN) {
            uiAPI.appendSystemMessage(
                appendSessionCompleteGuidance(`Plan saved. Resume later with: ${CLI_BIN} load-plan ${plan.planName}`),
                false,
                "RunWield",
            );
            return { keepPlanAgentActive: true };
        }
        const sequence = applied.sequence;
        if (!sequence?.planAttrs) throw new Error("The lifecycle did not return the reviewed Sequence.");
        if (!applied.approved) {
            const planningResult = await session
                .runPlanningAgent({
                    agentName,
                    initialRequest: applied.conversationTurn
                        ? buildPlanConversationRequest({ planName: plan.planName, feedback: applied.feedback })
                        : buildReReviewRevisionRequest(plan.planName, applied.feedback),
                    triageMeta: sequence.planAttrs,
                    images: sequence.images,
                    planName: plan.planName,
                    intent: "review",
                })
                .catch((error: Error) => {
                    if (!applied.conversationTurn) throw error;
                    conversationError(error);
                    return { outcome: "no_call" as const };
                });
            if (applied.conversationTurn && planningResult?.outcome === "no_call") return await rearm();
            const decision = decidePostPlanning(planningResult, {
                planningAgentName: agentName,
                fallbackTriageMeta: sequence.planAttrs,
            });
            const deferred = await deferredPlanningExecution(decision);
            if (deferred) return deferred;
            await executePostPlanningDecision({
                decision,
                fallbackPlanContent: plan.markdown || plan.body || "",
                uiAPI,

                session,
            });
            return { keepPlanAgentActive: shouldKeepPlanningAgentActive(decision) };
        }
        const approval = sequence.approval;
        const child =
            approval &&
            (await checkoutPlanDocuments
                .open(documentRoot)
                .load(sequence.planName)
                .catch(() => null));
        if (
            !approval ||
            !child ||
            sequence.planId !== approval.planId ||
            child.attrs.planId !== approval.planId ||
            (!sequence.approvalReference && child.revision !== approval.revision)
        ) {
            uiAPI.appendSystemMessage(SAVED_APPROVAL_CHANGED, true, "RunWield");
            return { keepPlanAgentActive: true };
        }
        const confirmed = await confirmAffectedPathChangesBeforeExecution({
            projectRoot,
            planName: sequence.planName,
            triageMeta: sequence.planAttrs,
            uiAPI,
        });
        if (!confirmed) return { keepPlanAgentActive: false };
        const answer = applied.nativeSequenceSubmission ?? submission;
        const prepared =
            answer && sequence.approvalReference
                ? await checkoutPlanReview.prepareNativeSequenceHandoff(documentRoot, answer)
                : undefined;
        if (prepared?.kind === "started") return { keepPlanAgentActive: false };
        const handoff = prepared
            ? prepared.kind === "ready"
                ? prepared.handoff
                : undefined
            : await checkoutPlanApproval.readSequenceHandoff(documentRoot, plan.planName, sequence);
        if (!handoff) {
            uiAPI.appendSystemMessage(SAVED_APPROVAL_CHANGED, true, "RunWield");
            return { keepPlanAgentActive: true };
        }
        const executionOptions = {
            planName: sequence.planName,
            triageMeta: sequence.planAttrs,
            approvalEvidence: handoff.evidence,
            reviewFeedback: applied.feedback,
            reviewImages: sequence.images,
        };
        if (deferExecution) {
            return {
                keepPlanAgentActive: false,
                executionToStart: {
                    options: executionOptions,
                    fallbackPlanContent: child.markdown || child.body || "",
                },
            };
        }
        const execRes = await session.executePlan(executionOptions);
        const policy = resolvePlanExecutionPolicy(sequence.planAttrs);
        const executionDecision = decidePostExecution(postExecutionReport(execRes), {
            planName: sequence.planName,
            triageMeta: sequence.planAttrs,
            executionAgentName: policy.ok ? policy.policy.executionAgent : agentRegistry.ids.primary.ENGINEER,
        });
        await validatePostExecutionDecision({
            executionDecision,
            executionResult: execRes,
            fallbackPlanContent: child.markdown || child.body || "",

            session,
            uiAPI,
        });
        return { keepPlanAgentActive: false };
    }
    // Reopening only inspects the Plan. A model is needed only if feedback starts an Agent turn.
    if (activatePlanningAgent) await session.switchAgent(agentName);

    const recoverableReview = await requestRecoverablePlanReview({
        requestReview: () =>
            session.reviewPlan({
                planName: plan.planName,
                planPath: plan.path,
                planningAgentName: agentName,
                triageMeta: plan.attrs,
            }),
        requestRetry: async ({ response }) => {
            if (response?.cancellationReason === "runtime_cancel") {
                return { outcome: RuntimeInteractionOutcomes.CANCELED, value: false };
            }
            const value = await uiAPI.promptSelect("Review the Plan again?", [
                { value: "yes", label: "Yes" },
                { value: "no", label: "No" },
            ]);
            return value === "yes"
                ? { outcome: RuntimeInteractionOutcomes.ACCEPTED, value: true }
                : { outcome: RuntimeInteractionOutcomes.CANCELED, value: false };
        },
        onUnanswered: ({ reason, response }) => {
            const detail = response?.message?.trim();
            uiAPI.appendSystemMessage(
                `Plan review ended without an answer (${reason}).${detail ? " " + detail : ""}`,
                false,
                "RunWield",
            );
        },
    });

    if (recoverableReview.kind === "complete") {
        uiAPI.appendSystemMessage(SESSION_COMPLETE_GUIDANCE, false, "RunWield");
        return { keepPlanAgentActive: true, reviewUnanswered: true };
    }

    const submission = recoverableReview.response.committedPlanReview;
    const committed = submission && (await checkoutPlanReview.recoverAccepted(projectRoot, submission, plan.planName));
    if (submission && !committed) throw new Error("The accepted Plan review is unavailable.");
    const reviewResult = { ...recoverableReview.response, ...committed };

    if (reviewResult.remoteReview) {
        uiAPI.appendSystemMessage(
            reviewResult.message || `Plan saved for remote review: ${plan.planName}`,
            false,
            "RunWield",
        );
        return { keepPlanAgentActive: true };
    }

    if (!isPlanReviewableWithoutReopen(plan.attrs.status)) {
        await session.clearActiveExecutionWorkflow();
    }

    if (reviewResult.approved) {
        const approvedPlanId = reviewResult.planId ?? plan.attrs.planId;
        const approvalAttrs = { ...reviewResult.planAttrs, ...(approvedPlanId && { planId: approvedPlanId }) };
        plan.attrs = { ...plan.attrs, ...approvalAttrs };
        const approvalAction = normalizePlanApprovalAction({
            classification: plan.attrs.classification,
            type: plan.attrs.type,
            action: reviewResult.approvalAction,
        });
        const startingWork = approvalAction !== PLAN_APPROVAL_ACTIONS.LATER;
        if (startingWork || !reviewResult.planAttrs?.status) {
            // Starting work uses the edited body and approved affected paths from this generation.
            const saved = await checkoutPlanLocations
                .inspect(projectRoot, plan.planName)
                .then(({ plan }) => plan)
                .catch(() => null);
            if (
                saved &&
                saved.attrs.planId === approvedPlanId &&
                (!reviewResult.revision || saved.revision === reviewResult.revision)
            ) {
                plan.attrs = { ...saved.attrs, ...approvalAttrs };
                plan.body = saved.body;
                plan.markdown = saved.markdown || saved.body || plan.markdown;
                plan.path = saved.path;
                plan.revision = saved.revision;
            } else if (startingWork && reviewResult.revision) {
                uiAPI.appendSystemMessage(SAVED_APPROVAL_CHANGED, true, "RunWield");
                return { keepPlanAgentActive: true };
            }
        }
        if (isProjectPlan(plan.attrs)) {
            if (!validatePlanExecutionPolicyForReadiness(plan, uiAPI)) {
                return { keepPlanAgentActive: true };
            }
            const observed = await checkoutPlanLifecycle.observe(projectRoot, {
                ...plan,
                revision: reviewResult.revision || plan.revision,
            });
            const ready =
                submission && committed
                    ? (
                          await checkoutPlanApproval.finishReadiness(
                              projectRoot,
                              plan.planName,
                              committed,
                              submission.operationId,
                          )
                      )?.evidence
                    : undefined;
            if (!ready) await checkoutPlanLifecycle.applyObservedEvent(projectRoot, observed, "epic_readiness_passed");
            plan.attrs.status = "ready_for_decomposition";
            uiAPI.appendSystemMessage(
                `PROJECT Epic ready for decomposition or child plan selection: ${plan.planName}`,
                false,
                "RunWield",
            );
            if (approvalAction === PLAN_APPROVAL_ACTIONS.DECOMPOSE) {
                await session.runSlicerAgent({
                    planName: plan.planName,
                    triageMeta: plan.attrs,
                    reviewFeedback: reviewResult.feedback,
                    reviewImages: reviewResult.images,
                    ...(ready && {
                        decompositionApproval: {
                            planId: ready.planId,
                            revision: ready.revision,
                            ...(submission && { review: { submission, planningAgentName: agentName } }),
                        },
                    }),
                });
            } else {
                uiAPI.appendSystemMessage(
                    appendSessionCompleteGuidance(
                        `Plan saved. Resume later with: ${CLI_BIN} load-plan ${plan.planName}`,
                    ),
                    false,
                    "RunWield",
                );
            }
            return { keepPlanAgentActive: true };
        }

        if (reviewResult.revision) plan.revision = reviewResult.revision;
        const prepared =
            submission && committed
                ? await checkoutPlanApproval.finishReadiness(
                      projectRoot,
                      plan.planName,
                      committed,
                      submission.operationId,
                  )
                : undefined;
        if (prepared) {
            plan.revision = prepared.evidence.revision;
            plan.attrs.status = "ready_for_work";
        }
        const ready = prepared || (await prepareApprovedPlanForWork(projectRoot, plan, uiAPI));
        if (!ready) {
            return { keepPlanAgentActive: true };
        }
        if (approvalAction === PLAN_APPROVAL_ACTIONS.RUN) {
            const confirmed = await confirmAffectedPathChangesBeforeExecution({
                projectRoot,
                planName: plan.planName,
                triageMeta: plan.attrs,
                uiAPI,
            });
            if (!confirmed) return { keepPlanAgentActive: false };

            const planId = plans.identity.parse(plan.attrs.planId);
            const approvalEvidence =
                planId &&
                plan.revision &&
                (await checkoutPlanApproval.readExecutionEvidence(projectRoot, plan.planName, {
                    planId,
                    revision: plan.revision,
                    ...(submission && { reviewOperationId: submission.operationId }),
                    controllerEvidence: prepared?.controllerEvidence,
                }));
            if (!approvalEvidence) {
                uiAPI.appendSystemMessage(SAVED_APPROVAL_CHANGED, true, "RunWield");
                return { keepPlanAgentActive: true };
            }
            const executionOptions = {
                planName: plan.planName,
                triageMeta: plan.attrs,
                approvalEvidence,
                reviewFeedback: reviewResult.feedback,
                reviewImages: reviewResult.images,
            };
            if (deferExecution) {
                return {
                    keepPlanAgentActive: false,
                    executionToStart: {
                        options: executionOptions,
                        fallbackPlanContent: plan.markdown || plan.body || "",
                    },
                };
            }
            const execRes = await session.executePlan(executionOptions);
            const policy = resolvePlanExecutionPolicy(plan.attrs);
            const executionDecision = decidePostExecution(postExecutionReport(execRes), {
                planName: plan.planName,
                triageMeta: plan.attrs,
                executionAgentName: policy.ok ? policy.policy.executionAgent : agentRegistry.ids.primary.ENGINEER,
            });
            await validatePostExecutionDecision({
                executionDecision,
                executionResult: execRes,
                fallbackPlanContent: plan.markdown || plan.body || "",

                session,
                uiAPI,
            });
        } else {
            uiAPI.appendSystemMessage(
                appendSessionCompleteGuidance(`Plan saved. Resume later with: ${CLI_BIN} load-plan ${plan.planName}`),
                false,
                "RunWield",
            );
            return { keepPlanAgentActive: true };
        }
        return { keepPlanAgentActive: false };
    }

    const outcome = await session
        .runPlanningAgent({
            agentName,
            initialRequest: reviewResult.conversationTurn
                ? buildPlanConversationRequest({ planName: plan.planName, feedback: reviewResult.feedback })
                : buildReReviewRevisionRequest(plan.planName, reviewResult.feedback),
            triageMeta: plan.attrs,
            images: reviewResult.images,
            planName: plan.planName,
            intent: "review",
        })
        .catch((error: Error) => {
            if (!reviewResult.conversationTurn) throw error;
            conversationError(error);
            return { outcome: "no_call" as const };
        });
    if (reviewResult.conversationTurn && outcome?.outcome === "no_call") return await rearm();

    const planningDecision = decidePostPlanning(outcome, {
        planningAgentName: agentName,
        fallbackTriageMeta: plan.attrs,
    });
    const deferred = await deferredPlanningExecution(planningDecision);
    if (deferred) return deferred;
    const postPlanningResult = await executePostPlanningDecision({
        decision: planningDecision,
        fallbackPlanContent: plan.markdown || plan.body || "",
        uiAPI,

        session,
    });
    return {
        keepPlanAgentActive: postPlanningResult === "verified" || shouldKeepPlanningAgentActive(planningDecision),
    };
}
