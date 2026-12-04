import { managedLocator, managedPlanClient, readManagedPlanResource } from "./managed-plan-client.ts";
import type {
    ArchivedPlanDocument,
    ArchivedPlanEntry,
    PlanListEntry,
    ReadPlanResourceCatalogResult,
} from "./project-plan-catalog.ts";

export async function listManagedPlans(cwd: string, documentsOnly = false): Promise<PlanListEntry[]> {
    const owner = await managedPlanClient(cwd);
    if (!owner) return [];
    const result = (await owner.execute({ kind: documentsOnly ? "list-plan-documents" : "list-plans" })).result;
    if (!("plans" in result)) throw new Error("Managed owner returned another catalog result.");
    return result.plans.map((plan) => ({ ...plan, path: managedLocator(cwd, plan.path) }));
}

export async function readManagedResourceCatalog(cwd: string): Promise<ReadPlanResourceCatalogResult> {
    const owner = await managedPlanClient(cwd);
    if (!owner) return { resources: [], diagnostics: [] };
    const result = (await owner.execute({ kind: "plan-resource-catalog" })).result;
    if (!("resourceCatalog" in result)) throw new Error("Managed owner returned another catalog result.");
    return {
        resources: result.resourceCatalog.resources.map((resource) => ({
            ...resource,
            path: managedLocator(cwd, resource.path),
        })),
        diagnostics: result.resourceCatalog.diagnostics.map((diagnostic) => ({
            ...diagnostic,
            path: managedLocator(cwd, diagnostic.path),
        })),
    };
}

export async function listManagedArchives(cwd: string): Promise<ArchivedPlanEntry[]> {
    const owner = await managedPlanClient(cwd);
    if (!owner) return [];
    const result = (await owner.execute({ kind: "archive-catalog" })).result;
    if (!("archives" in result)) throw new Error("Managed owner returned another archive result.");
    return result.archives.map((entry) => ({ ...entry, path: managedLocator(cwd, entry.path) }));
}
export async function readManagedArchive(
    cwd: string,
    reference: string,
    byId = false,
): Promise<ArchivedPlanDocument | null> {
    if (byId) {
        const resource = await readManagedPlanResource(cwd, reference);
        return resource.attrs.archivedAt !== undefined ? resource : null;
    }
    const owner = await managedPlanClient(cwd);
    if (!owner) return null;
    const result = (await owner.execute({ kind: "read-archive", reference })).result;
    if (!("archived" in result)) throw new Error("Managed owner returned another archive result.");
    return result.archived ? { ...result.archived, path: managedLocator(cwd, result.archived.path) } : null;
}
