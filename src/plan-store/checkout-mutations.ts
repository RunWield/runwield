import { ensurePlanIdentity as ensureSavedPlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { selectManagedPlan } from "@runwield/plans/managed-plan-review";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { saveManagedPlanBody } from "@runwield/plans/managed-plan-documents";

export async function savePlanBodyById(
    ...args: Parameters<typeof import("../plan-store.ts").savePlanBodyById>
): ReturnType<typeof import("../plan-store.ts").savePlanBodyById> {
    if (!managedPlanStoreActive()) return await (await import("../plan-store.ts")).savePlanBodyById(...args);
    const [cwd, planId, body, expectedBodyHash, options = {}] = args;
    return await saveManagedPlanBody(cwd, planId, body, expectedBodyHash, options.expectedRevision);
}

export async function archivePlan(
    ...args: Parameters<typeof import("../plan-store.ts").archivePlan>
): ReturnType<typeof import("../plan-store.ts").archivePlan> {
    return managedPlanStoreActive()
        ? await (await import("./managed.ts")).archiveManagedPlan(args[0], args[1], args[2] || {})
        : await (await import("../plan-store.ts")).archivePlan(...args);
}
export async function restoreArchivedPlan(
    ...[cwd, reference, options]: Parameters<typeof import("../plan-store.ts").restoreArchivedPlan>
): ReturnType<typeof import("../plan-store.ts").restoreArchivedPlan> {
    if (!managedPlanStoreActive())
        return await (await import("../plan-store.ts")).restoreArchivedPlan(cwd, reference, options);
    const { restoreManagedPlan } = await import("./managed.ts");
    return await restoreManagedPlan(cwd, reference, options?.expectedRevision, options?.byId);
}
export async function deleteArchivedPlanUnit(
    ...args: Parameters<typeof import("../plan-store.ts").deleteArchivedPlanUnit>
): ReturnType<typeof import("../plan-store.ts").deleteArchivedPlanUnit> {
    if (managedPlanStoreActive()) throw new Error("Pruning home Plans requires a confirmed retention preview.");
    return await (await import("../plan-store.ts")).deleteArchivedPlanUnit(...args);
}

export async function ensurePlanIdentity(
    cwd: string,
    name: string,
    options: Parameters<typeof ensureSavedPlanIdentity>[2] = {},
) {
    if (!managedPlanStoreActive()) return await ensureSavedPlanIdentity(cwd, name, options);
    const selected = await selectManagedPlan(cwd, name);
    return await checkoutPlanDocuments.open(cwd).evidenceById(selected.planId);
}
