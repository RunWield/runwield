import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { currentPackageProject, currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { StalePlanWriteError } from "@runwield/plans/store";
import { renameManagedPlan } from "./managed.ts";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { packageWorkflowLocks, selectedPackage } from "@runwield/plans/lifecycle-metadata";
import { renamePlanPackage } from "@runwield/plans/package-storage";
import { assertSharedPlanWriteAllowed } from "@runwield/plans/collaboration-lock";

/** Rename a live package without changing its durable identity or choosing a physical destination in the caller. */
export async function renamePlan(
    cwd: string,
    reference: string,
    name: string,
    expectedRevision: string,
): Promise<void> {
    if (managedPlanStoreActive()) return await renameManagedPlan(cwd, reference, name, expectedRevision);
    await checkoutPlanAccess.withWorkflow(cwd, reference, async () => {
        const owner = currentPackageProject();
        if (!owner) throw new Error("Renaming requires a canonical Plan; import the retained document first.");
        const identity = { planId: currentPackageSelection()!.planId };
        await packageWorkflowLocks([identity], async () => {
            const selected = await selectedPackage(identity);
            const plan = await checkoutPlanDocuments.open(cwd).load(selected.metadata.name);
            if (!plan || plan.revision !== expectedRevision)
                throw new StalePlanWriteError(expectedRevision, plan?.revision || "missing");
            assertSharedPlanWriteAllowed(plan.attrs);
            await renamePlanPackage(owner, selected.metadata.planId, selected.metadata.revision, name);
        });
    });
}
