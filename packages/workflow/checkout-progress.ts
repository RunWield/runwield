import {
    resolveCheckoutWorkflowReference,
    type CheckoutWorkflowReference,
} from "@runwield/plans/checkout-workflow-reference";
import { readWorkflowProgress, type ReadWorkflowProgressOptions, type WorkflowProgress } from "./progress.ts";
import { WorkflowProjectBinding } from "./workflow-project.ts";

/** Read and match a recorded attempt within the checkout's current Plan authority. */
export async function readCheckoutWorkflowProgress(
    reference: CheckoutWorkflowReference,
    options?: ReadWorkflowProgressOptions,
): Promise<WorkflowProgress | undefined> {
    const { identity, projectId, planId } = await resolveCheckoutWorkflowReference(reference);
    if (projectId && planId) {
        const project = new WorkflowProjectBinding(projectId, identity ? { admitted: identity } : {});
        return await project.readProgress(planId, options);
    }
    return await readWorkflowProgress({ cwd: reference.cwd, planName: reference.planName, planId }, options);
}
