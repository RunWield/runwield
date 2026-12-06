import { acceptAttachedCodeReview, type AttachedCodeReviewReceipt } from "@runwield/connect";
import { normalizeCodeReviewDecision } from "../../../../src/ui/review/code-review.ts";
import type { ReviewDecision } from "../../../../src/ui/workspace/routes/api/review-handlers.ts";

export async function applyAttachedCodeReviewDecision(
    projectRoot: string,
    workflowId: string,
    actionId: string,
    decision: ReviewDecision,
): Promise<void | AttachedCodeReviewReceipt> {
    const answer = normalizeCodeReviewDecision(JSON.parse(JSON.stringify(decision)));
    return await acceptAttachedCodeReview(projectRoot, workflowId, actionId, decision, answer);
}
