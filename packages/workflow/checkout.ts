import { openHostProjectWorkflows, type HostWorkflow } from "./project-host.ts";
import { openWorkflow } from "./legacy-checkout.ts";
import {
    resolveCheckoutWorkflowReference,
    type CheckoutWorkflowReference,
} from "@runwield/plans/checkout-workflow-reference";

/** Open a Workflow in the admitted Project or its legacy checkout. */
export async function openCheckoutWorkflow(reference: CheckoutWorkflowReference): Promise<HostWorkflow> {
    const { cwd, planName } = reference;
    const { identity, projectId, planId } = await resolveCheckoutWorkflowReference(reference);
    if (projectId && planId) {
        const workflows = openHostProjectWorkflows(projectId, identity ? { admitted: identity } : undefined);
        return workflows.forPlan(planId);
    }
    return openWorkflow({ cwd, planName, planId });
}
