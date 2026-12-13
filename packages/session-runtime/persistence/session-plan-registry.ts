import { openRegistry, projects } from "@runwield/projects";
import { projectSessionDirectory, sessionDirForManifestPath } from "./file-session-storage.ts";
import type { FileSessionManifest } from "./file-session-store-types.ts";

/** Link the Plan associations recorded in the saved Session manifest. */
export async function linkSavedSessionPlans(manifest: FileSessionManifest, path: string): Promise<void> {
    const planIds = new Set(manifest.planAssociations?.map((association) => association.planId));
    if (planIds.size === 0) return;
    const project = projects.byIdSync(manifest.projectId);
    if (!project || sessionDirForManifestPath(path) !== projectSessionDirectory(project)) return;
    const registry = openRegistry(project);
    for (const planId of planIds) {
        await registry.linkSession(planId, manifest.runwieldSessionId);
    }
}
