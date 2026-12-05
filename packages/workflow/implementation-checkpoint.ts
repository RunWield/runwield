import { checkoutImplementation, type CheckoutImplementationRequest } from "@runwield/plans/checkout-implementation";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { WorkflowTaskCompletionHost } from "./events.ts";

import { workflowMetrics } from "./metrics.ts";
import type { WorkflowOutcomeSession } from "./host-contract.ts";

/** Receive implementation completion reports and resolve their Session attribution. */
export type ImplementationCompletionHost = WorkflowTaskCompletionHost & WorkflowOutcomeSession;

/** Supplies the captured execution context and revision checks used to checkpoint a completion report. */
export interface FinalizePlanImplementationOptions extends CheckoutImplementationRequest {
    triageMeta?: ActiveExecutionWorkflow["triageMeta"];
    executionContext: ActiveExecutionWorkflow | null | undefined;
    hostedSession?: ImplementationCompletionHost;
}

/** Reports the implementation commit when the completed attempt has one on record. */
export interface PlanImplementationResult {
    implementationCommit?: string;
}

/**
 * Settle execution-worktree changes and registry state before accepting
 * implementation completion, including retry after its Plan Event. This
 * boundary must not depend on volatile Hosted Session state being retained.
 *
 * @param {FinalizePlanImplementationOptions} options
 * @returns {Promise<{ implementationCommit?: string }>}
 */
export async function finalizePlanImplementation(
    options: FinalizePlanImplementationOptions,
): Promise<PlanImplementationResult> {
    const { implementationCommit } = await checkoutImplementation.settle(
        options,
        async ({ transitionId, planId, attemptId }) => {
            await workflowMetrics.outcomes.capture(options.projectRoot, {
                category: "execution",
                event: "implementation_finished",
                operationId: transitionId,
                transitionId,
                planId,
                attemptId,
                planName: options.planName,
                outcome: "succeeded",
                session: options.hostedSession,
            });
        },
    );
    return implementationCommit ? { implementationCommit } : {};
}
