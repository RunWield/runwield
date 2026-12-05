import { recordWorkflowOutcomeWithAttempt } from "./metrics-outcomes.ts";

/** Identifies a committed Plan transaction and the checkout attempt used for metrics attribution. */
export interface CommittedCheckoutTransition {
    transitionId: string;
    operation: string;
    planName: string;
    planId?: string;
    attemptId?: string;
}

/** Record a committed local Plan transaction using only the matching checkout attempt for attribution. */
export async function recordCommittedCheckoutTransition(
    projectRoot: string,
    { transitionId, operation, planName, planId, attemptId }: CommittedCheckoutTransition,
): Promise<void> {
    await recordWorkflowOutcomeWithAttempt(projectRoot, {
        category: "recovery",
        event: "workflow_transition_committed",
        operation,
        planId,
        operationId: transitionId,
        transitionId,
        planName,
        attemptId,
        outcome: "succeeded",
    }).catch(() => {});
}
