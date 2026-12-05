import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { PlanPackageError, statPackagePath } from "@runwield/plans/file-snapshots";
import {
    commitPlanPackageImport,
    findImportedPlansForMissingSource,
    readPlanPackageImportState,
    validatePlanPackageImportDestinations,
    withPlanPackageCatalogDiscovery,
    withPlanPackageLocks,
    type PlanImportResult,
    type PlanImportOptions,
} from "@runwield/plans/package-storage";
import {
    omitBlockedPlanImports,
    preparePlanPackageImport,
    revalidatePlanImport,
    skipPlanImportSource,
} from "./import-source.ts";

export async function importPlanPackages(
    identity: ProjectStoreIdentity,
    selection: string,
    options: PlanImportOptions = {},
): Promise<PlanImportResult> {
    try {
        return await withPlanPackageCatalogDiscovery(identity, async () => {
            const state = await readPlanPackageImportState(identity, selection);
            if ("kind" in state) return state;
            const { catalog, allocations } = state;
            if (!(await statPackagePath(selection))) {
                const imported = await findImportedPlansForMissingSource(identity, selection, catalog);
                if (imported) return imported;
            }
            const checkout = projects.home.requireCheckout(identity);
            const prepared = await preparePlanPackageImport(
                checkout,
                selection,
                allocations,
                catalog,
                new Date().toISOString(),
                options,
            );
            return await withPlanPackageLocks(
                identity,
                prepared.members.map((member) => member.metadata.planId),
                async () => {
                    if (prepared.members.length) await revalidatePlanImport(checkout, prepared, catalog, allocations);
                    await validatePlanPackageImportDestinations(identity, prepared, (member, error) =>
                        skipPlanImportSource(prepared, member.evidence.source.path, error),
                    );
                    omitBlockedPlanImports(prepared, catalog);
                    if (prepared.skipped?.length) {
                        const skippedPaths = new Set(prepared.skipped.map(({ path }) => path));
                        prepared.observations = prepared.observations.filter(({ path }) => !skippedPaths.has(path));
                    }
                    return await commitPlanPackageImport(identity, prepared);
                },
            );
        });
    } catch (error) {
        return {
            kind:
                error instanceof PlanPackageError
                    ? error.kind === "collision"
                        ? "conflict"
                        : ["pending_recovery", "changed_input"].includes(error.kind)
                          ? "pending"
                          : ["malformed_metadata", "unsupported_metadata", "unsafe_path"].includes(error.kind)
                            ? "invalid"
                            : "unavailable"
                    : "unavailable",
            message: error instanceof Error ? error.message : String(error),
        };
    }
}
