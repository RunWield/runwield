import { openRegistry, projects } from "@runwield/projects";
import { projectSessionDirectory, sessionDirForManifestPath } from "./file-session-storage.ts";
import type { FileSessionManifest } from "./file-session-store-types.ts";

/** Link only the Plan associations the prepared Session generation is about to publish. */
export async function linkPublishingSessionPlans(manifest: FileSessionManifest, path: string): Promise<void> {
    const generation = manifest.generation?.generation;
    const planIds = new Set(
        manifest.planAssociations
            ?.filter((association) => association.committedGeneration === generation)
            .map((association) => association.planId),
    );
    if (planIds.size === 0) return;
    const project = projects.byIdSync(manifest.projectId);
    if (!project || sessionDirForManifestPath(path) !== projectSessionDirectory(project)) return;
    const registry = openRegistry(project);
    for (const planId of planIds) {
        await registry.linkSession(planId, manifest.runwieldSessionId);
    }
}
