import { openHostProjectWorkflows, type HostWorkflow } from "./project-host.ts";
import { readWorkflowSource, workflowProject, type WorkflowLocation } from "./workflow-source.ts";

/** Open a saved Workflow by stable ID, or resolve an unambiguous Plan name. */
export async function openCheckoutWorkflow(reference: WorkflowLocation): Promise<HostWorkflow> {
    const project = workflowProject(reference);
    if (!project) throw new Error("The checkout has no saved Project.");
    const ref = reference.planId ?? reference.planName;
    const source = await readWorkflowSource(project, ref);
    if (!source || (reference.planId && source.plan.id !== reference.planId)) throw new Error(`Plan not found: ${ref}`);
    return openHostProjectWorkflows(project.id, project).forPlan(source.plan.id);
}
