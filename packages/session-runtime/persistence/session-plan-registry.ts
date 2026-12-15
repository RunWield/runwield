import { openRegistry, projects } from "@runwield/projects";
import { dirname } from "node:path";
import { projectSessionDirectory } from "./file-session-storage.ts";
import type { FileActivationProof, LocalFileSessionStore } from "./file-session-store-types.ts";

type SessionIdentity = Pick<FileActivationProof, "projectId" | "runwieldSessionId">;

/** Add the Plan links committed by this local Session generation. */
export async function syncSessionPlanRegistry(
    store: LocalFileSessionStore,
    { projectId, runwieldSessionId }: SessionIdentity,
    generation: number,
): Promise<void> {
    const manifest = store.readSessionManifest(runwieldSessionId, projectId);
    const origin = manifest?.segments[0];
    const planIds = new Set(
        manifest?.planAssociations
            ?.filter((association) => association.committedGeneration === generation)
            .map((association) => association.planId),
    );
    if (!origin || planIds.size === 0) return;
    const project = projects.byIdSync(projectId);
    if (!project || dirname(origin.transcriptPath) !== projectSessionDirectory(project)) return;
    const registry = openRegistry(project);
    for (const planId of planIds) {
        await registry.linkSession(planId, runwieldSessionId);
    }
}
