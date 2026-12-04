import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";

export { AcceptedPlanReviewSupersededError, finishAcceptedIndividualPlanReadiness } from "../../plan-store/index.ts";

export function readCommittedPlanReviewReference(
    meta: import("@runwield/session-runtime/interactions").RuntimeInteractionResponse["_meta"],
): ReviewAnswerReference | undefined {
    const reference = meta?.committedPlanReview;
    if (!reference || typeof reference !== "object") return undefined;
    const { planId, operationId, documentRevision, decisionDigest } = reference as Partial<ReviewAnswerReference>;
    if (
        typeof planId === "string" &&
        planId &&
        typeof operationId === "string" &&
        /^[a-f0-9-]{36}$/.test(operationId) &&
        typeof documentRevision === "string" &&
        /^[a-f0-9]{64}$/.test(documentRevision) &&
        typeof decisionDigest === "string" &&
        /^[a-f0-9]{64}$/.test(decisionDigest)
    )
        return { planId, operationId, documentRevision, decisionDigest };
}
