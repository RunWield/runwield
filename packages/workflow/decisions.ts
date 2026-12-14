/**
 * Ephemeral Workflow Decision interpreters. These normalize raw tool/session
 * outcomes into semantic caller actions without mutating Plan Status.
 */

import type { PlanFrontMatter } from "@runwield/plans";
import type { PlanWrittenEventPayload } from "./events.ts";
import type { ValidationLocalCIResult } from "./host-contract.ts";

/** Number of automated Engineer repair turns in one Quick Fix validation run. */
export const QUICK_FIX_REPAIR_ATTEMPT_LIMIT = 3;

/** The next action supported by the current verification result and repair count. */
export type QuickFixMechanicalDecision =
    | { kind: "blocked"; reason: string }
    | { kind: "canceled" }
    | { kind: "passed" }
    | { kind: "attempt_limit" }
    | { kind: "repair"; output: string };

/** Interpret Mechanical Validation before the Session presents progress or starts a repair turn. */
export function decideQuickFixMechanicalOutcome(
    result: ValidationLocalCIResult,
    repairAttempts: number,
): QuickFixMechanicalDecision {
    if (result.kind === "operational_failure") return { kind: "blocked", reason: result.failure.message };
    if (result.kind === "canceled") return { kind: "canceled" };
    if (result.exitCode === 0) return { kind: "passed" };
    if (repairAttempts >= QUICK_FIX_REPAIR_ATTEMPT_LIMIT) return { kind: "attempt_limit" };
    return { kind: "repair", output: result.output };
}

/** Describes how an execution turn ended so the caller can choose its next action. */
export interface PostExecutionReport {
    executionComplete: boolean;
    repairRequired: boolean;
    paused?: boolean;
    checkpointPending?: boolean;
    checkpointId?: string;
    canceled?: boolean;
    intentionalComplete?: boolean;
    intentionalCompleteReason?: string;
    message?: string;
    pauseReason?: "stop" | "canceled";
    error?: string;
}

export type WorkflowDecisionKind =
    "execute_plan" | "start_slicer" | "save_plan" | "run_validation" | "complete_session" | "stay_with_agent" | "halt";
export type WorkflowDecisionReason =
    | "plan_conversation"
    | "plan_feedback"
    | "plan_review_canceled"
    | "missing_plan_declaration"
    | "execution_incomplete"
    | "execution_paused"
    | "execution_canceled"
    | "missing_execution_result"
    | "unknown_plan_outcome";

/** Carries the Plan, agent, feedback, or pause details needed for the chosen action. */
export interface WorkflowDecisionPayload {
    planName?: string;
    triageMeta?: Partial<PlanFrontMatter>;
    approval?: PlanWrittenEventPayload["approval"];
    decompositionApproval?: PlanWrittenEventPayload["decompositionApproval"];
    reviewFeedback?: string;
    reviewImages?: PlanWrittenEventPayload["images"];
    agentName?: string;
    reason?: string;
    message?: string;
    error?: PostExecutionReport["error"];
    pauseReason?: PostExecutionReport["pauseReason"];
    checkpointId?: string;
}

/** Names the next action and the information the caller needs to take it. */
export interface WorkflowDecision {
    kind: WorkflowDecisionKind;
    payload: WorkflowDecisionPayload;
}

/** Identifies the planning agent and supplies triage metadata when the Plan report omits it. */
export interface PostPlanningOptions {
    planningAgentName: string;
    fallbackTriageMeta?: Partial<PlanFrontMatter>;
}

/** Identifies the Plan and agent to carry forward after an execution turn. */
export interface PostExecutionOptions {
    planName: string;
    triageMeta: Partial<PlanFrontMatter>;
    executionAgentName: string;
}

function decision(kind: WorkflowDecisionKind, payload: WorkflowDecisionPayload = {}): WorkflowDecision {
    return { kind, payload };
}

/** Build a sanitized metric payload for workflow decisions. */
export function summarizeWorkflowDecision(workflowDecision: WorkflowDecision) {
    const payload = workflowDecision.payload || {};
    return {
        kind: workflowDecision.kind,
        reason: payload.reason,
        planName: payload.planName,
        classification: (payload.triageMeta || {}).classification,
        nextAgent: payload.agentName,
    };
}

/** Normalize the planning phase outcome into a semantic decision for callers. */
export function decidePostPlanning(
    planOutcome: PlanWrittenEventPayload | null | undefined,
    { planningAgentName, fallbackTriageMeta }: PostPlanningOptions,
): WorkflowDecision {
    const outcome = planOutcome?.outcome || "no_call";

    if (outcome === "approved_execute") {
        if (!planOutcome?.planName) {
            return decision("stay_with_agent", {
                agentName: planningAgentName,
                reason: "missing_plan_declaration",
            });
        }

        const payload: WorkflowDecisionPayload = {
            planName: planOutcome.planName,
            triageMeta: planOutcome.triageMeta || fallbackTriageMeta || {},
        };
        if (planOutcome.approval) payload.approval = planOutcome.approval;
        if (planOutcome.feedback) payload.reviewFeedback = planOutcome.feedback;
        if (planOutcome.images?.length) payload.reviewImages = planOutcome.images;
        return decision("execute_plan", payload);
    }

    if (outcome === "approved_decompose") {
        if (!planOutcome?.planName) {
            return decision("stay_with_agent", {
                agentName: planningAgentName,
                reason: "missing_plan_declaration",
            });
        }

        const payload: WorkflowDecisionPayload = {
            planName: planOutcome.planName,
            triageMeta: planOutcome.triageMeta || fallbackTriageMeta || {},
        };
        if (planOutcome.feedback) payload.reviewFeedback = planOutcome.feedback;
        if (planOutcome.images?.length) payload.reviewImages = planOutcome.images;
        if (planOutcome.decompositionApproval) payload.decompositionApproval = planOutcome.decompositionApproval;
        return decision("start_slicer", payload);
    }

    if (outcome === "saved") {
        return decision("save_plan", { planName: planOutcome?.planName });
    }

    if (outcome === "conversation") {
        return decision("stay_with_agent", {
            agentName: planningAgentName,
            planName: planOutcome?.planName,
            reason: "plan_conversation",
        });
    }

    if (outcome === "feedback") {
        return decision("stay_with_agent", {
            agentName: planningAgentName,
            reason: "plan_feedback",
        });
    }

    if (outcome === "canceled") {
        return decision("stay_with_agent", {
            agentName: planningAgentName,
            reason: "plan_review_canceled",
        });
    }

    if (outcome === "repair_required") {
        return decision("stay_with_agent", {
            agentName: planningAgentName,
            reason: "plan_feedback",
        });
    }

    if (outcome === "no_call") {
        return decision("stay_with_agent", {
            agentName: planningAgentName,
            reason: "missing_plan_declaration",
        });
    }

    return decision("halt", { reason: "unknown_plan_outcome" });
}

/**
 * Normalize execution results. The caller owns validation, repair prompts,
 * active-agent changes, and Plan Events.
 */
export function decidePostExecution(
    executionResult: PostExecutionReport | null | undefined,
    { planName, triageMeta, executionAgentName }: PostExecutionOptions,
): WorkflowDecision {
    if (!executionResult) {
        return decision("halt", { reason: "missing_execution_result" });
    }

    if (executionResult.executionComplete) {
        return decision("run_validation", { planName, triageMeta });
    }

    if (executionResult.intentionalComplete) {
        return decision("complete_session", {
            planName,
            triageMeta,
            reason: executionResult.intentionalCompleteReason,
            message: executionResult.message,
        });
    }

    if (executionResult.canceled) {
        return decision("stay_with_agent", {
            agentName: executionAgentName,
            reason: "execution_canceled",
            error: executionResult.error,
        });
    }

    if (executionResult.paused) {
        return decision("stay_with_agent", {
            agentName: executionAgentName,
            reason: "execution_paused",
            pauseReason: executionResult.pauseReason,
            error: executionResult.error,
        });
    }

    if (executionResult.checkpointPending) {
        return decision("stay_with_agent", {
            agentName: executionAgentName,
            reason: "pair_checkpoint_pending",
            checkpointId: executionResult.checkpointId,
        });
    }

    return decision("stay_with_agent", {
        agentName: executionAgentName,
        reason: "execution_incomplete",
        error: executionResult.error,
    });
}

export {
    buildPlanRecoveryUserMessage,
    buildValidationRecoveryNotice,
    buildValidationUserMessage,
    planRecoveryMessage,
    validationMergeRepairMessage,
    validationPhasePauseMessage,
    validationReviewerPauseMessage,
    validationUserMessage,
    type PlanRecoveryMessageKey,
    type PlanRecoveryMessageRequest,
    type ValidationMessageRequest,
    type ValidationRecoveryNotice,
    type ValidationUserMessageKey,
} from "./validation-user-messages.ts";

export { normalizeReviewOutcome, reviewCompletionMetricDetails } from "./review-outcome.ts";
export {
    candidateIdentity,
    hasImplementationDiff,
    requiresImplementationDiff,
    shouldContinueParentEpicAfterValidation,
    shouldRunWorkflowValidation,
} from "./validation-scope.ts";

export { executionRoles, type PlanRuntimeAgent } from "./execution-roles.ts";

export {
    CI_REPAIR_CYCLES,
    MAX_AGENT_MERGE_REPAIRS,
    MAX_PHASES_PER_CALL,
    PHASE_STATUS,
    SEMANTIC_REVIEW_CYCLES,
    VALIDATION_STATUS_ORDER,
    ValidationInteractionTypes,
    readCiAttempts,
    semanticReviewMode,
    type UserActionChoice,
    type UserActionOption,
    type UserActionPause,
} from "./validation-policy.ts";
