import type { PlanSequenceDocumentDecision } from "@runwield/plans/lifecycle";
import {
    commitPackageSequenceReview,
    commitRetainedSequenceReview,
    type SequenceReviewCommit,
} from "@runwield/plans/sequence-review";
import { applyManagedSequenceForHandoff } from "@runwield/plans/managed-plan-review";
import type { SequenceReviewResult } from "@runwield/plans/operation-receipts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { managedPlanStoreActive, withManagedProjectConnection } from "@runwield/plans/managed-project-connection";
import { readApprovedExecutionEvidence, SAVED_APPROVAL_CHANGED } from "@runwield/workflow/plan-actions";
import { recordSequenceReviewTransitionOutcome } from "./transitions.ts";
import { workflowEvents } from "@runwield/workflow/events";
import { emitSystemStatus, type HostedSession } from "@runwield/session-runtime/host";

export type SequenceDocumentDecision = PlanSequenceDocumentDecision;

export interface ApplySequenceReviewOptions extends SequenceReviewCommit {
    hostedSession?: HostedSession;
    operationId?: string;
}

/** Commit the human decision before any Session handoff. */
export async function applySequenceReviewDecision(options: ApplySequenceReviewOptions): Promise<SequenceReviewResult> {
    const { cwd, documents, decision, hostedSession, toolCallId, operationId } = options;
    const request = { cwd, documents, decision, toolCallId };
    if (managedPlanStoreActive()) {
        return await withManagedProjectConnection(async () => {
            const result = await applyManagedSequenceForHandoff({ cwd, documents, decision, operationId });
            if (hostedSession && toolCallId && result.workflowOutcome?.outcome === "approved_execute") {
                const { approval, planName } = result.workflowOutcome;
                if (!approval || !planName || !(await readApprovedExecutionEvidence(cwd, planName, approval))) {
                    emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                    return result;
                }
            }
            return publishSequenceHandoff(result, hostedSession, toolCallId);
        });
    }
    if (documents[0] && checkoutPlanAccess.requiresWorkflow(cwd)) {
        return await checkoutPlanAccess.withWorkflow(cwd, documents[0].planName, () =>
            applySequenceReviewDecision(options),
        );
    }
    const { review, commit } = currentPackageSelection()
        ? await commitPackageSequenceReview(request)
        : await commitRetainedSequenceReview(request);
    if (commit) await recordSequenceReviewTransitionOutcome(cwd, documents[0].planName, commit);
    return publishSequenceHandoff(review, hostedSession, toolCallId);
}

function publishSequenceHandoff(
    result: SequenceReviewResult,
    hostedSession?: HostedSession,
    toolCallId?: string,
): SequenceReviewResult {
    const outcome = result.workflowOutcome;
    if (!hostedSession || !toolCallId || !outcome) return result;
    if (outcome.outcome === "approved_execute" && outcome.planName) {
        hostedSession.setWorkflowPlanName(outcome.planName);
    }
    try {
        workflowEvents(hostedSession).publish({ toolCallId, kind: "plan_written", payload: outcome });
    } catch (error) {
        return {
            ...result,
            cancellationReason: "sequence_handoff_failed",
            feedback: `The Sequence decision was saved, but its workflow handoff could not be published. Reopen the saved Sequence to retry. ${
                error instanceof Error ? error.message : String(error)
            }`,
        };
    }
    return result;
}
