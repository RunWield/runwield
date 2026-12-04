import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { validatedRetainedCheckoutSource } from "@runwield/plans/retained-checkout";
import { plans } from "@runwield/plans";
import { projects, type ProjectId, type ProjectStoreIdentity } from "@runwield/projects";
import { bindProjectWorkflowPlans, PlanAccessMismatchError } from "@runwield/plans/project-store-binding";

/** Identify a saved Plan or a legacy name at a host checkout. */
export interface CheckoutWorkflowReference {
    cwd: string;
    planName: string;
    planId?: string;
    projectId?: ProjectId;
    admitted?: ProjectStoreIdentity;
}

/** Resolve a legacy checkout reference against its admitted Plan owner. */
export async function resolveCheckoutWorkflowReference({
    cwd,
    planName,
    planId: requestedPlanId,
    projectId,
    admitted,
}: CheckoutWorkflowReference) {
    let planId = plans.identity.parse(requestedPlanId);
    if (requestedPlanId !== undefined && planId !== requestedPlanId)
        throw new PlanAccessMismatchError("Invalid workflow Plan ID.");
    const bound =
        admitted ?? currentPackageProject() ?? projects.home.current() ?? validatedRetainedCheckoutSource(cwd);
    if (projectId && bound && projectId !== bound.projectId)
        throw new PlanAccessMismatchError("The Workflow belongs to a different Project.");
    let identity = bound;
    if (!identity) {
        const checkout = projects.checkout.inspect(cwd);
        if (checkout.kind === "invalid" && !projectId) throw checkout.cause ?? new Error(checkout.message);
        if (checkout.kind === "existing" && projectId && checkout.identity.projectId !== projectId)
            throw new PlanAccessMismatchError("The Workflow belongs to a different Project.");
        if (checkout.kind === "existing" && (!projectId || checkout.identity.projectId === projectId))
            identity = checkout.identity;
    }
    const resolvedProjectId = projectId ?? identity?.projectId;
    if (!planId && resolvedProjectId) {
        const run = bindProjectWorkflowPlans(resolvedProjectId, identity ? { admitted: identity } : {});
        planId = await run(
            async (root) => plans.identity.parse((await checkoutPlanDocuments.open(root).load(planName))?.attrs.planId),
            "retained",
        );
    }
    if ((projectId || admitted) && !planId) throw new Error(`No saved Plan identity for ${planName} in the Project.`);
    return { identity, projectId: resolvedProjectId, planId };
}
