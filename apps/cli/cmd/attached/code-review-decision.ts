import { acceptAttachedCodeReview, type AttachedCodeReviewReceipt } from "@runwield/connect";
import { normalizeCodeReviewDecision } from "@runwield/browser-review/code-review";
import type { ReviewDecision } from "@runwield/browser-review/routes/api/review-handlers";

export async function applyAttachedCodeReviewDecision(
    projectRoot: string,
    workflowId: string,
    actionId: string,
    decision: ReviewDecision,
): Promise<void | AttachedCodeReviewReceipt> {
    const answer = normalizeCodeReviewDecision(
        JSON.parse(JSON.stringify({ ...decision, images: decision.images ?? decision.globalAttachments })),
    );
    return await acceptAttachedCodeReview(projectRoot, workflowId, actionId, decision, answer);
}
