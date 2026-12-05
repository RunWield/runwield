import { checkoutImplementation, type CheckoutImplementationRequest } from "@runwield/plans/checkout-implementation";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { WorkflowTaskCompletionHost } from "./events.ts";

import { recordWorkflowOutcome } from "../../src/shared/workflow/outcome-observations.ts";
import type { OutcomeSession } from "./host-contract.ts";

/** Identify the managed Session that owns implementation. */
export interface ImplementationCompletionHost extends WorkflowTaskCompletionHost {
    getManagedMetadata(): OutcomeSession | null;
}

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
        async ({ transitionId, attemptId }) => {
            await recordWorkflowOutcome(options.projectRoot, {
                category: "execution",
                event: "implementation_finished",
                operationId: transitionId,
                transitionId,
                attemptId,
                planName: options.planName,
                outcome: "succeeded",
                session: options.hostedSession?.getManagedMetadata(),
            });
        },
    );
    return implementationCommit ? { implementationCommit } : {};
}
