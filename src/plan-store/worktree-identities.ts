import { projects } from "@runwield/projects";
import {
    prepareRegistryForMigration,
    prepareRegistryFromPlanEvidence,
} from "@runwield/project-runtime/registry-maintenance";
import { inspectPlanIdentityDocuments } from "./diagnostics.ts";

/** Reconcile older registry records against the active Plan store's identity evidence. */
export async function prepareWorktreeRegistry(projectRoot: string) {
    const registry = await prepareRegistryForMigration(projectRoot);
    if (registry.kind === "ready") return registry.entries;
    const evidence = await inspectPlanIdentityDocuments(projects.checkout.primaryRoot(projectRoot), registry.entries);
    return await prepareRegistryFromPlanEvidence(projectRoot, evidence);
}
