import { readPlanPublicationCleanupTarget } from "@runwield/plans/checkout-plan-resolution";
import { isPublicationCleanupPending } from "@runwield/workflow-publication-format";
import { openPublication } from "./publication-runtime.ts";

export interface PublicationCleanupNotice {
    planName: string;
    targetBranch: string;
    complete: boolean;
    details: string[];
    preservedFiles?: string;
}

/** Explicitly requested cleanup, independent of an already-removed Plan directory. */
export async function resumePlanPublicationCleanup(
    projectRoot: string,
    planArg: string,
): Promise<PublicationCleanupNotice[]> {
    const { registryRoot, entries } = await readPlanPublicationCleanupTarget(projectRoot, planArg);
    const publications = openPublication(registryRoot);
    const notices: PublicationCleanupNotice[] = [];
    for (const entry of entries) {
        if (!isPublicationCleanupPending(entry.publication)) continue;
        const publication = await publications.attempt(entry.id).load();
        if (!publication) continue;
        const cleanup = await publications.resume(publication).cleanup();
        notices.push({
            planName: publication.planName,
            targetBranch: publication.targetBranch,
            complete: cleanup.complete,
            details: cleanup.details,
            preservedFiles: cleanup.preservedFiles,
        });
    }
    return notices;
}
