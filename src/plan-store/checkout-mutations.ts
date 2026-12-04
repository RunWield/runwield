import { ensurePlanIdentity as ensureSavedPlanIdentity } from "@runwield/plans/checkout-plan-identity";

export async function savePlanBodyById(
    ...args: Parameters<typeof import("../plan-store.ts").savePlanBodyById>
): ReturnType<typeof import("../plan-store.ts").savePlanBodyById> {
    return await (await import("../plan-store.ts")).savePlanBodyById(...args);
}

export async function archivePlan(
    ...args: Parameters<typeof import("../plan-store.ts").archivePlan>
): ReturnType<typeof import("../plan-store.ts").archivePlan> {
    return await (await import("../plan-store.ts")).archivePlan(...args);
}
export async function restoreArchivedPlan(
    ...[cwd, reference, options]: Parameters<typeof import("../plan-store.ts").restoreArchivedPlan>
): ReturnType<typeof import("../plan-store.ts").restoreArchivedPlan> {
    return await (await import("../plan-store.ts")).restoreArchivedPlan(cwd, reference, options);
}
export async function deleteArchivedPlanUnit(
    ...args: Parameters<typeof import("../plan-store.ts").deleteArchivedPlanUnit>
): ReturnType<typeof import("../plan-store.ts").deleteArchivedPlanUnit> {
    return await (await import("../plan-store.ts")).deleteArchivedPlanUnit(...args);
}

export async function ensurePlanIdentity(
    cwd: string,
    name: string,
    options: Parameters<typeof ensureSavedPlanIdentity>[2] = {},
) {
    return await ensureSavedPlanIdentity(cwd, name, options);
}
