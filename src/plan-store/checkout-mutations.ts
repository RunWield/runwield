export async function savePlanBodyById(
    ...args: Parameters<typeof import("../plan-store.ts").savePlanBodyById>
): ReturnType<typeof import("../plan-store.ts").savePlanBodyById> {
    return await (await import("../plan-store.ts")).savePlanBodyById(...args);
}
