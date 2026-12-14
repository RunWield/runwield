export { effectiveDeliveryBranch, hasApplicablePublicationReceipt } from "@runwield/workflow-publication-format";
import { hasApplicablePublicationReceipt } from "@runwield/workflow-publication-format";
import type { PlanFrontMatter } from "@runwield/plans";

/** Locate a delivered attempt only when the Plan still acknowledges that delivery. */
export function deliveredWorkflowAttemptId(attrs: PlanFrontMatter, deliveredAttemptId?: string): string | undefined {
    if (attrs.status !== "verified") return;
    if (attrs.deliveryEvidence?.mode === "non_git_in_place") return deliveredAttemptId;
    if (!hasApplicablePublicationReceipt(attrs)) return;
    return deliveredAttemptId ?? attrs.publicationObservation?.attemptId;
}
