import {
    checkoutPlanReview,
    SAVED_APPROVAL_CHANGED,
    type AcceptedPlanReview,
    type SequenceApprovalHandoff,
} from "@runwield/plans/checkout-plan-review";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { PlanNotFoundError } from "@runwield/plans/store-errors";
import { isSequencePlan } from "@runwield/plans/format";
import type { NativePlanSubmissionSession } from "./session.ts";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";

/** Project the Plans-owned Run decision into the active Workflow queue. */
export function publishSequenceReviewHandoff(
    hostedSession: NativePlanSubmissionSession,
    toolCallId: string,
    outcome: PlanWrittenEventPayload,
): string | undefined {
    if (outcome.outcome === "approved_execute" && outcome.planName) hostedSession.setWorkflowPlanName(outcome.planName);
    try {
        workflowEvents(hostedSession).publish({ toolCallId, kind: "plan_written", payload: outcome });
    } catch (error) {
        return `The Sequence decision was saved, but its workflow handoff could not be published. Reopen the saved Sequence to retry. ${
            error instanceof Error ? error.message : String(error)
        }`;
    }
}

export function sequenceRunOutcome(accepted: AcceptedPlanReview): PlanWrittenEventPayload {
    const sequence = accepted.sequence;
    if (!sequence?.approval || !sequence.approvalReference || !sequence.planName)
        throw new Error("The saved Sequence has no execution handoff.");
    return {
        outcome: "approved_execute",
        planName: sequence.planName,
        approval: {
            ...sequence.approval,
            reviewOperationId: sequence.approvalReference.operationId,
            sequenceReview: sequence.approvalReference,
        },
        triageMeta: sequence.planAttrs,
        feedback: accepted.feedback,
        images: sequence.images,
    };
}

export function rememberSequenceHandoff(
    hostedSession: NativePlanSubmissionSession,
    { documents }: SequenceApprovalHandoff,
): void {
    for (const document of documents ?? []) {
        hostedSession.planReviewConversations.rememberReviewBase(document.planId, {
            attrs: document.frontmatter,
            body: document.body,
        });
    }
}

/** Bind the exact accepted answer to the Session that is about to continue it. */
export function recordSequenceApprovalForSession(
    hostedSession: NativePlanSubmissionSession,
    planName: string,
    planningAgentName: string,
    submission: ReviewAnswerReference,
): void {
    const capability = hostedSession.getManagedOperationCapability?.();
    if (!capability?.recordLastPlanReview) return;
    const prior = capability.getLastPlanReview?.();
    const review = { planId: submission.planId, planName, planningAgentName };
    const samePlan = prior?.planId === review.planId && prior.planName === review.planName;
    if (
        samePlan &&
        prior.submission?.operationId === submission.operationId &&
        prior.submission.documentRevision === submission.documentRevision &&
        prior.submission.decisionDigest === submission.decisionDigest
    )
        return;
    if (!samePlan || prior.planningAgentName !== planningAgentName) capability.recordLastPlanReview(review);
    capability.recordLastPlanReview({ ...review, submission });
}

/** Resume an unconsumed approval for the Sequence or child this planning request selected. */
export async function recoverSequencePlanningOutcome(
    hostedSession: NativePlanSubmissionSession,
    planName: string,
    cwd: string,
    agentName: string,
): Promise<PlanWrittenEventPayload | undefined> {
    const inspect = (root: string, name: string) =>
        checkoutPlanLocations.inspect(root, name).catch((error: Error) => {
            if (error instanceof PlanNotFoundError) return undefined;
            throw error;
        });
    const selected = await inspect(cwd, planName);
    if (!selected?.plan || selected.publishedSnapshot || selected.missingExecutionCheckout) return;
    const selectedParent = isSequencePlan(selected.plan.attrs);
    const parentName = selectedParent ? planName : selected.plan.attrs.parentPlan;
    if (!parentName) return;
    const parent = selectedParent ? selected : await inspect(selected.documentRoot, parentName);
    if (
        !parent?.plan?.attrs.planId ||
        parent.publishedSnapshot ||
        parent.missingExecutionCheckout ||
        !isSequencePlan(parent.plan.attrs)
    )
        return;
    const { documentRoot } = parent;
    const accepted = await checkoutPlanReview.recoverNativeSequenceHandoff(
        documentRoot,
        parent.plan.attrs.planId,
        parentName,
    );
    if (!accepted?.nativeSequenceSubmission) return;
    if (!selectedParent && accepted.sequence?.planId !== selected.plan.attrs.planId) return;
    const result = await checkoutPlanReview.prepareNativeSequenceHandoff(
        documentRoot,
        accepted.nativeSequenceSubmission,
    );
    if (result.kind === "started") return;
    if (result.kind === "superseded")
        return { outcome: "repair_required", planName: parentName, feedback: SAVED_APPROVAL_CHANGED };
    rememberSequenceHandoff(hostedSession, result.handoff);
    recordSequenceApprovalForSession(hostedSession, parentName, agentName, accepted.nativeSequenceSubmission);
    return sequenceRunOutcome(accepted);
}
