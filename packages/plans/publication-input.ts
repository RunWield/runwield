import type { ProjectId } from "@runwield/projects";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { readManagedPublication } from "./managed-publication.ts";
import { readPlanPackagePublicationForCheckout } from "./package-storage.ts";
import { bindProjectPlanStore } from "./project-store-binding.ts";
import type { ProjectPlanStoreOptions } from "./store.ts";
import type { PackagePublicationReference, ProjectPublicationCopies } from "./publication-copies.ts";

export async function readPublicationInput(root: string, reference: PackagePublicationReference) {
    if (managedPlanStoreActive()) return await readManagedPublication(root, reference);
    return await readPlanPackagePublicationForCheckout(root, reference);
}

export function bindProjectPublicationCopies(projectId: ProjectId, options: ProjectPlanStoreOptions) {
    // Opening the shared store is passive. Later mutations still use their own preparation.
    const run = bindProjectPlanStore(projectId, options, "passive-registration");
    const publicationCopies: ProjectPublicationCopies = {
        read: (reference) =>
            run(async (cwd) => {
                if (reference.projectId !== projectId)
                    throw new Error("Publication reference belongs to another Project.");
                const manifest = await readPublicationInput(cwd, reference);
                return manifest.copies;
            }, "workflow-read"),
    };
    return { run, publicationCopies };
}
