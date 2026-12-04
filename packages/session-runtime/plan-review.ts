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
