import { openHostProjectWorkflows, type HostWorkflow } from "@runwield/workflow/project-host";
import { openWorkflow } from "@runwield/workflow/legacy-checkout";
import { resolveCheckoutWorkflowReference, type CheckoutWorkflowReference } from "../../plan-store/index.ts";

/** Resolve legacy checkout and Plan references at the application boundary. */
export async function openCheckoutWorkflow(reference: CheckoutWorkflowReference): Promise<HostWorkflow> {
    const { cwd, planName } = reference;
    const { identity, projectId, planId } = await resolveCheckoutWorkflowReference(reference);
    if (projectId && planId) {
        const workflows = openHostProjectWorkflows(projectId, identity ? { admitted: identity } : undefined);
        return workflows.forPlan(planId);
    }
    return openWorkflow({ cwd, planName, planId });
}
