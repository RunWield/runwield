import { preparePlanWorkflow } from "../../plan-store/index.ts";
import { buildPlanConversationRequest } from "../../shared/workflow/plan-review-conversation.ts";
import { isSequencePlan, resolvePlanExecutionPolicy, isProjectPlan } from "@runwield/plans/format";
import {
    applyObservedPlanEvent,
    observeCheckoutPlan,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "../../plan-store/index.ts";
import { applySequencePlanReviewForWorkflow } from "../../plan-store/project-lifecycle.ts";
/**
 * @module cmd/load-plan/plan-review-flow
 * Direct Plan Review handling for Plans loaded from disk.
 *
 * This module owns the shortcut that opens Plannotator without first running
 * Planner or Architect. The review decision still routes through the normal
 * lifecycle, planning, execution, and Slicer handoffs.
 */

import { AGENTS } from "../../shared/session/agent-registry.ts";
import { CLI_BIN } from "../../constants.ts";
import { type PlanFrontMatter } from "@runwield/plans";
import { planDocumentsForCheckout } from "../../plan-store/index.ts";
import { decidePostExecution, decidePostPlanning } from "@runwield/workflow/decisions";
import { isPlanReviewableWithoutReopen } from "@runwield/plans/lifecycle";
import { resolveWorkflowPlanLocation } from "../../plan-store/index.ts";
import { loadPlanActionEvidence } from "../../shared/workflow/plan-actions.ts";
import { normalizePlanApprovalAction, PLAN_APPROVAL_ACTIONS } from "../../shared/workflow/plan-approval.ts";
import {
    appendSessionCompleteGuidance,
    requestRecoverablePlanReview,
    SESSION_COMPLETE_GUIDANCE,
} from "../../shared/workflow/plan-review-recovery.ts";
import { RuntimeInteractionOutcomes } from "@runwield/session-runtime/interactions";
import type { UiAPI } from "../../ui/tui/api.ts";
import { buildReReviewRevisionRequest } from "./plan-presentation.ts";
import {
    confirmAffectedPathChangesBeforeExecution,
    executePostPlanningDecision,
    prepareApprovedPlanForWork,
    shouldKeepPlanningAgentActive,
    validatePlanExecutionPolicyForReadiness,
    validatePostExecutionDecision,
} from "./plan-execution.ts";
import { assertRecoveryWorktreeIsManaged, resolveRecoveryWorktree } from "./plan-recovery-worktree.ts";
import type { PlanSessionSurface } from "./plan-session-types.ts";

interface ReviewableLoadedPlan {
    planName: string;
    revision?: string;
    path: string;
    attrs: PlanFrontMatter;
    body?: string;
    markdown?: string;
}

interface DirectReviewOptions {
    projectRoot: string;
    plan: ReviewableLoadedPlan;
    agentName: string;
    activatePlanningAgent?: boolean;
    deferExecution?: boolean;
    uiAPI: UiAPI;
    executePlan: PlanSessionSurface["executePlan"];
    continueWorkflowValidation: PlanSessionSurface["runValidation"];
    runPlanningAgent: PlanSessionSurface["runPlanningAgent"];
    runSlicerAgent: PlanSessionSurface["runSlicerAgent"];
    session: PlanSessionSurface;
}

export interface DirectPlanReviewEligibility {
    eligible: boolean;
    reason?: "unsupported_status" | "invalid_execution_policy";
    message?: string;
}

export interface DirectPlanReviewResult {
    keepPlanAgentActive: boolean;
    reviewUnanswered?: boolean;
    executionToStart?: {
        options: Parameters<PlanSessionSurface["executePlan"]>[0];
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
    executePlan,
    continueWorkflowValidation,
    runPlanningAgent,
    runSlicerAgent,
    session,
}: DirectReviewOptions): Promise<DirectPlanReviewResult> {
    await preparePlanWorkflow(projectRoot, plan.planName);
    assertRecoveryWorktreeIsManaged(plan.planName, await resolveRecoveryWorktree(projectRoot, plan));

    const rearm = async (): Promise<DirectPlanReviewResult> => {
        const { plan: saved } = await resolveWorkflowPlanLocation(projectRoot, plan.planName, { readOnly: true });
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
            executePlan,
            continueWorkflowValidation,
            runPlanningAgent,
            runSlicerAgent,
            session,
        });
    };
    const deferredPlanningExecution = async (
        decision: ReturnType<typeof decidePostPlanning>,
    ): Promise<DirectPlanReviewResult | null> => {
        if (!deferExecution || decision.kind !== "execute_plan" || !decision.payload.planName) return null;
        const planName = decision.payload.planName;
        const location = await resolveWorkflowPlanLocation(projectRoot, planName, { readOnly: true });
        if (!location.plan) throw new Error(`Plan ${planName} is unavailable for execution.`);
        const confirmed = await confirmAffectedPathChangesBeforeExecution({
            projectRoot,
            planName,
            triageMeta: location.plan.attrs,
            uiAPI,
        });
        if (!confirmed) return { keepPlanAgentActive: true };
        const evidence = await loadPlanActionEvidence(projectRoot, location.plan.attrs.planId || "");
        if (evidence.kind !== "success") throw new Error(evidence.message);
        return {
            keepPlanAgentActive: false,
            executionToStart: {
                options: {
                    planName,
                    triageMeta: location.plan.attrs,
                    approvalEvidence: evidence.evidence,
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
        const { documentRoot } = await resolveWorkflowPlanLocation(projectRoot, plan.planName);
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
        if (!response.sequenceDecision) {
            uiAPI.appendSystemMessage(
                "The review response omitted the Sequence decisions. Reopen the complete review.",
                true,
                "RunWield",
            );
            return { keepPlanAgentActive: true };
        }
        const applied = await applySequencePlanReviewForWorkflow(
            documentRoot,
            displayedVersion,
            response.sequenceDecision,
            response.documentRevision,
        );
        if (applied.cancellationReason) {
            uiAPI.appendSystemMessage(applied.feedback || "Reopen the complete Sequence review.", true, "RunWield");
            return { keepPlanAgentActive: true };
        }
        const sequence = applied.sequence;
        if (!sequence?.planAttrs) throw new Error("The lifecycle did not return the reviewed Sequence.");
        if (!applied.approved) {
            const planningResult = await runPlanningAgent({
                agentName,
                initialRequest: applied.conversationTurn
                    ? buildPlanConversationRequest({ planName: plan.planName, feedback: applied.feedback })
                    : buildReReviewRevisionRequest(plan.planName, applied.feedback),
                triageMeta: applied.planAttrs || plan.attrs,
                images: sequence.images,
                planName: plan.planName,
                associationPurpose: "review",
            }).catch((error: Error) => {
                if (!applied.conversationTurn) throw error;
                conversationError(error);
                return { outcome: "no_call" };
            });
            if (applied.conversationTurn && planningResult?.outcome === "no_call") return await rearm();
            const decision = decidePostPlanning(planningResult, {
                planningAgentName: agentName,
                fallbackTriageMeta: applied.planAttrs || plan.attrs,
            });
            const deferred = await deferredPlanningExecution(decision);
            if (deferred) return deferred;
            await executePostPlanningDecision({
                decision,
                fallbackPlanContent: plan.markdown || plan.body || "",
                uiAPI,
                executePlan,
                continueWorkflowValidation,
                runSlicerAgent,
                session,
            });
            return { keepPlanAgentActive: shouldKeepPlanningAgentActive(decision) };
        }
        if (applied.approvalAction !== PLAN_APPROVAL_ACTIONS.RUN) {
            uiAPI.appendSystemMessage(
                appendSessionCompleteGuidance(`Plan saved. Resume later with: ${CLI_BIN} load-plan ${plan.planName}`),
                false,
                "RunWield",
            );
            return { keepPlanAgentActive: true };
        }
        const child = await planDocumentsForCheckout(documentRoot).load(sequence.planName);
        if (!child || child.attrs.planId !== sequence.planId) {
            uiAPI.appendSystemMessage(
                "The first Sequence child changed. Reopen its saved Plan before execution.",
                true,
                "RunWield",
            );
            return { keepPlanAgentActive: true };
        }
        const confirmed = await confirmAffectedPathChangesBeforeExecution({
            projectRoot,
            planName: sequence.planName,
            triageMeta: sequence.planAttrs,
            uiAPI,
        });
        if (!confirmed) return { keepPlanAgentActive: false };
        const approvalEvidence = await loadPlanActionEvidence(documentRoot, sequence.planId);
        if (approvalEvidence.kind !== "success") {
            uiAPI.appendSystemMessage(approvalEvidence.message, true, "RunWield");
            return { keepPlanAgentActive: true };
        }
        const executionOptions = {
            planName: sequence.planName,
            triageMeta: sequence.planAttrs,
            approvalEvidence: approvalEvidence.evidence,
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
        const execRes = await executePlan(executionOptions);
        const policy = resolvePlanExecutionPolicy(sequence.planAttrs);
        const executionDecision = decidePostExecution(execRes, {
            planName: sequence.planName,
            triageMeta: sequence.planAttrs,
            executionAgentName: policy.ok ? policy.policy.executionAgent : AGENTS.ENGINEER,
        });
        await validatePostExecutionDecision({
            executionDecision,
            executionResult: execRes,
            fallbackPlanContent: child.markdown || child.body || "",
            continueWorkflowValidation,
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

    const reviewResult = recoverableReview.response;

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
        let reloadedAfterReview = false;
        try {
            const { plan: latestPlan } = await resolveWorkflowPlanLocation(projectRoot, plan.planName, {
                readOnly: true,
            });
            if (latestPlan) {
                plan.attrs = reviewResult.planAttrs
                    ? { ...latestPlan.attrs, ...reviewResult.planAttrs }
                    : latestPlan.attrs;
                plan.body = latestPlan.body;
                plan.markdown = latestPlan.markdown || latestPlan.body || plan.markdown;
                plan.path = latestPlan.path;
                plan.revision = latestPlan.revision;
                reloadedAfterReview = true;
            }
        } catch {
            // Keep the in-memory Plan if a test fake does not support reloading after review.
        }
        if (!reloadedAfterReview && reviewResult.planAttrs) {
            plan.attrs = { ...plan.attrs, ...reviewResult.planAttrs };
        }
        const approvalAction = normalizePlanApprovalAction({
            classification: plan.attrs.classification,
            action: reviewResult.approvalAction,
        });
        if (isProjectPlan(plan.attrs)) {
            if (!validatePlanExecutionPolicyForReadiness(plan, uiAPI)) {
                return { keepPlanAgentActive: true };
            }
            const observed = await observeCheckoutPlan(projectRoot, {
                ...plan,
                revision: reviewResult.revision || plan.revision,
            });
            await applyObservedPlanEvent(projectRoot, observed, "epic_readiness_passed");
            plan.attrs.status = "ready_for_decomposition";
            uiAPI.appendSystemMessage(
                `PROJECT Epic ready for decomposition or child plan selection: ${plan.planName}`,
                false,
                "RunWield",
            );
            if (approvalAction === PLAN_APPROVAL_ACTIONS.DECOMPOSE) {
                await runSlicerAgent({
                    planName: plan.planName,
                    triageMeta: plan.attrs,
                    reviewFeedback: reviewResult.feedback,
                    reviewImages: reviewResult.images,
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
        const ready = await prepareApprovedPlanForWork(projectRoot, plan, uiAPI);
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

            const approvalEvidence = await loadPlanActionEvidence(projectRoot, plan.attrs.planId || "");
            if (approvalEvidence.kind !== "success") {
                uiAPI.appendSystemMessage(approvalEvidence.message, true, "RunWield");
                return { keepPlanAgentActive: true };
            }
            const executionOptions = {
                planName: plan.planName,
                triageMeta: plan.attrs,
                approvalEvidence: approvalEvidence.evidence,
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
            const execRes = await executePlan(executionOptions);
            const policy = resolvePlanExecutionPolicy(plan.attrs);
            const executionDecision = decidePostExecution(execRes, {
                planName: plan.planName,
                triageMeta: plan.attrs,
                executionAgentName: policy.ok ? policy.policy.executionAgent : AGENTS.ENGINEER,
            });
            await validatePostExecutionDecision({
                executionDecision,
                executionResult: execRes,
                fallbackPlanContent: plan.markdown || plan.body || "",
                continueWorkflowValidation,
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

    const outcome = await runPlanningAgent({
        agentName,
        initialRequest: reviewResult.conversationTurn
            ? buildPlanConversationRequest({ planName: plan.planName, feedback: reviewResult.feedback })
            : buildReReviewRevisionRequest(plan.planName, reviewResult.feedback),
        triageMeta: plan.attrs,
        images: reviewResult.images,
        planName: plan.planName,
        associationPurpose: "review",
    }).catch((error: Error) => {
        if (!reviewResult.conversationTurn) throw error;
        conversationError(error);
        return { outcome: "no_call" };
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
        executePlan,
        continueWorkflowValidation,
        runSlicerAgent,
        session,
    });
    return {
        keepPlanAgentActive: postPlanningResult === "verified" || shouldKeepPlanningAgentActive(planningDecision),
    };
}
