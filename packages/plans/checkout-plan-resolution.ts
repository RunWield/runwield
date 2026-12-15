import { checkoutPlanDocuments, type ResolvedCheckoutPlan } from "@runwield/plans/checkout-plan-documents";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { checkoutPlanAccess, type PlanDocumentTarget } from "@runwield/plans/checkout-access";
import { importLocalPlanReference } from "./checkout-plan-import.ts";

/** Open the saved document. An explicit source path can import a new Plan. */
export async function resolveSavedPlan(projectRoot: string, planArg: string): Promise<{ plan: ResolvedCheckoutPlan }> {
    if (!currentPackageSelection()) {
        const local = await importLocalPlanReference(projectRoot, planArg);
        if (local)
            return await checkoutPlanAccess.withAccess(
                projectRoot,
                local.access,
                () => resolveSavedPlan(projectRoot, local.name),
                local.name,
            );
    }
    const plan = await checkoutPlanDocuments.open(projectRoot).resolve(planArg);
    if (plan.attrs.archivedAt !== undefined && !plan.attrs.restoredAt)
        throw new Error(`This Plan is archived. Run wld plans archive restore ${plan.planName} before continuing it.`);
    return { plan };
}

export async function discoverPlanDocumentRoot(projectRoot: string, planArg: string): Promise<PlanDocumentTarget> {
    return (await checkoutPlanAccess.discoverDocumentRoot(projectRoot, planArg)) ?? { path: projectRoot };
}
