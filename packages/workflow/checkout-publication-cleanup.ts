import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { projects } from "@runwield/projects";
import { isPublicationCleanupPending } from "@runwield/workflow-publication-format";
import { openPublication } from "./publication-runtime.ts";

export interface PublicationCleanupNotice {
    planName: string;
    targetBranch: string;
    complete: boolean;
    details: string[];
    preservedFiles?: string;
}

/** Resume only the selected Plan's recorded cleanup, even if the execution directory is gone. */
export async function resumePlanPublicationCleanup(
    projectRoot: string,
    planId: string,
    attemptId: string,
): Promise<PublicationCleanupNotice[]> {
    if (!planId || !attemptId) throw new Error("Cleanup requires saved Plan and attempt IDs.");
    const access = await checkoutPlanAccess.select(projectRoot, planId, planId);
    const registryRoot = projects.checkout.primaryRoot(projectRoot);
    const cleanup = () =>
        checkoutPlanPublication.withCleanup(registryRoot, planId, () =>
            cleanupRecordedPublication(registryRoot, planId, attemptId),
        );
    if (!access) return await cleanup();
    return await checkoutPlanAccess.withAccess(projectRoot, access, cleanup);
}

async function cleanupRecordedPublication(
    registryRoot: string,
    planId: string,
    attemptId: string,
): Promise<PublicationCleanupNotice[]> {
    const publications = openPublication(registryRoot);
    const publication = await publications.attempt(attemptId).load();
    if (!publication) return [];
    if (publication.planId !== planId || publication.attemptId !== attemptId)
        throw new Error("Publication cleanup does not match the recorded attempt for this saved Plan.");
    if (!isPublicationCleanupPending(publication)) return [];
    const cleanup = await publications.resume(publication).cleanup();
    return [
        {
            planName: publication.planName,
            targetBranch: publication.targetBranch,
            complete: cleanup.complete,
            details: cleanup.details,
            preservedFiles: cleanup.preservedFiles,
        },
    ];
}
