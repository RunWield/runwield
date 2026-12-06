import { plans, type PlanFrontMatter, type PlanId } from "@runwield/plans";
import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import type {
    PlanApprovalAction,
    PlanReviewVersion,
    SequenceReviewDecision,
    SequenceReviewPresentation,
} from "@runwield/plans/lifecycle";
import {
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
    type RuntimeInteractionResponseMetadata,
    type RuntimeInteractionRequest,
} from "./interactions.ts";
import type { RuntimeInteractionResult } from "./runtime/types.ts";

/**
 * @module @runwield/session-runtime/plan-review
 * Planning turn instructions and in-process surface lifetime for Session Plan reviews.
 */

export { attachPlanReviewSurface } from "./plan-review-conversation.ts";

/** Plan title and optional user feedback for a planning Agent's review turn. */
export interface PlanConversationRequest {
    planName: string;
    feedback?: string;
}

/** Instructions shared by tool reviews and direct saved-Plan reviews. */
export function buildPlanConversationRequest({ planName, feedback }: PlanConversationRequest): string {
    return [
        `## Plan review conversation: ${planName}`,
        "",
        feedback || "(no message provided)",
        "",
        "Reply in chat to explain, clarify, or ask a question. Revise the Plan and call plan_written when the answer changes scope, behavior, a decision, or verification. When in doubt, revise. RunWield keeps the review open; do not call plan_written for an unchanged Plan.",
    ].join("\n");
}

/**
 * Build the prompt that re-runs the planner after the user submits feedback on a
 * previously approved plan that was re-opened for review.
 */
export function buildReReviewRevisionRequest(planName: string, feedback: string | undefined): string {
    return [
        `## Plan Review Re-opened: ${planName}`,
        "",
        `The user provided feedback on the previously approved docs/plans/${planName}.md:`,
        "",
        feedback || "(no specific feedback provided)",
    ].join("\n");
}

/** An image attached to a review decision. */
export interface ReviewImage {
    base64: string;
    mimeType: string;
}

/** What a Plan review returns to the command. */
export interface PlanReviewOutcome {
    outcome?: import("./interactions.ts").RuntimeInteractionOutcome;
    conversationTurn?: boolean;
    canceled: boolean;
    cancellationReason?: string;
    approved: boolean;
    feedback?: string;
    approvalAction?: PlanApprovalAction;
    planId?: PlanId;
    planAttrs?: Partial<PlanFrontMatter>;
    images?: ReviewImage[];
    remoteReview?: boolean;
    revision?: string;
    documentRevision?: string;
    message?: string;
    sequenceDecision?: SequenceReviewDecision;
    committedPlanReview?: import("@runwield/plans/lifecycle").ReviewAnswerReference;
}

/** The metadata a review is opened with. */
export interface PlanReviewRequest {
    planningAgentName?: string;
    planName: string;
    planPath: string;
    triageMeta: Partial<PlanFrontMatter>;
    documentRoot?: string;
    sequenceDocuments?: SequenceReviewPresentation[];
    displayedVersion?: PlanReviewVersion;
}

interface PlanReviewInteractionResult extends RuntimeInteractionResult {
    _meta?: RuntimeInteractionResponseMetadata & { planId?: string };
}

interface PlanReviewInteractionHost {
    requestInteraction(sessionId: string, request: RuntimeInteractionRequest): Promise<PlanReviewInteractionResult>;
}

/** Open the brokered interaction and decode its review outcome for the saved-Plan workflow. */
export async function requestSessionPlanReview(
    host: PlanReviewInteractionHost,
    sessionId: string,
    cwd: string,
    request: PlanReviewRequest,
): Promise<PlanReviewOutcome> {
    const response = await host.requestInteraction(sessionId, {
        type: RuntimeInteractionTypes.PLAN_REVIEW,
        prompt: `Review plan "${request.planName}"`,
        _meta: { cwd: request.documentRoot || cwd, ...request },
    });
    const review = response._meta || {};
    const hasReviewPayload =
        response._meta && typeof response._meta === "object" && Object.keys(response._meta).length > 0;
    const runtimeCanceled = response.outcome === RuntimeInteractionOutcomes.CANCELED && !hasReviewPayload;
    return {
        outcome:
            response.outcome === RuntimeInteractionOutcomes.BLOCKED ||
            response.outcome === RuntimeInteractionOutcomes.UNSUPPORTED
                ? response.outcome
                : undefined,
        canceled: response.outcome === RuntimeInteractionOutcomes.CANCELED,
        cancellationReason:
            typeof review.cancellationReason === "string"
                ? review.cancellationReason
                : runtimeCanceled
                  ? "runtime_cancel"
                  : undefined,
        conversationTurn: review.conversationTurn === true || review.sequenceDecision?.conversationTurn === true,
        approved: review.approved === true || review.sequenceDecision?.approved === true,
        feedback:
            typeof review.feedback === "string"
                ? review.feedback
                : typeof review.sequenceDecision?.feedback === "string"
                  ? review.sequenceDecision.feedback
                  : undefined,
        approvalAction: review.approvalAction,
        planId: plans.identity.parse(review.planId) ?? undefined,
        planAttrs: review.planAttrs && typeof review.planAttrs === "object" ? review.planAttrs : undefined,
        images: Array.isArray(review.images) ? review.images : undefined,
        remoteReview: review.remoteReview === true,
        revision: typeof review.revision === "string" ? review.revision : undefined,
        documentRevision: typeof review.documentRevision === "string" ? review.documentRevision : undefined,
        sequenceDecision: review.sequenceDecision,
        committedPlanReview: checkoutPlanReview.parseAnswerReference(review.committedPlanReview),
        message: typeof response.message === "string" ? response.message : undefined,
    };
}
