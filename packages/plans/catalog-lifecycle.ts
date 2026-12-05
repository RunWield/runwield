import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { isRecoverableWorktreeStatus, isTerminalArchivableStatus, type PlanId } from "./format.ts";
import { readRetainedManagedExecution } from "./managed-retained-execution-files.ts";
import type { ArchiveProjectPlan, ProjectPlanLifecycleResult } from "./lifecycle.ts";
import {
    archivePlanPackage,
    packageWorkflowRevision,
    readPlanImportEvidence,
    restorePlanPackage,
    withPlanPackageLocks,
} from "./package-storage.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { planStorePreconditions } from "./project-store-binding.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { PlanNotFoundError, StalePlanWriteError } from "./store-errors.ts";

interface ArchiveCatalogPlan extends Omit<ArchiveProjectPlan, "expectedRevision"> {
    expectedRevision?: string;
    now?: string;
    abandonedWorktree?: boolean;
}

interface RestoreCatalogPlan {
    expectedRevision?: string;
}

function requireObservedRevision(expected: string | undefined, actual: string): void {
    if (expected !== undefined && expected !== actual) throw new StalePlanWriteError(expected, actual);
}

/** Canonical catalog transitions keep source checks, history, and commit under the same Plan locks. */
export const catalogPlanLifecycle = {
    async archive(
        owner: ProjectStoreIdentity,
        planId: PlanId,
        options: ArchiveCatalogPlan,
    ): Promise<ProjectPlanLifecycleResult> {
        const files = projectPlanFiles.forOwner(owner);
        return await withPlanPackageLocks(owner, [planId], async () => {
            const source = await files.select({ planId }, undefined, true);
            if (source.metadata.archive && !source.metadata.archive.restoredAt) throw new PlanNotFoundError(planId);
            const sourceRevision = packageWorkflowRevision(source);
            requireObservedRevision(options.expectedRevision, sourceRevision);
            const { name, definition, references, workflow } = source.metadata;
            if (references.legacyImport && !workflow?.legacySettlement) {
                if (projects.home.isOwner(owner)) {
                    const evidence = await readPlanImportEvidence(owner, references.legacyImport, planId);
                    for (const attempt of evidence.attempts) {
                        if (attempt.status === "validated" || attempt.status === "abandoned") continue;
                        const retained = await readRetainedManagedExecution(owner, planId, attempt.id);
                        if (!retained?.cleanupComplete && !retained?.abandonmentComplete)
                            throw new Error(`Cannot archive ${name} before its original execution is settled.`);
                    }
                } else {
                    const { retained } = await files.selectLifecycleSource(planId);
                    if (retained) throw new Error(`Cannot archive ${name} before its original execution is settled.`);
                }
            }
            const worktreeStatus = options.abandonedWorktree ? "abandoned" : await files.archiveWorktreeStatus(source);
            if (isRecoverableWorktreeStatus(worktreeStatus))
                throw new Error(`Cannot archive ${name}: worktreeStatus ${worktreeStatus} is recoverable.`);
            if (!options.force && !isTerminalArchivableStatus(definition.status))
                throw new Error(`Cannot archive ${name} with status ${definition.status} without --force.`);
            const metadata = await archivePlanPackage(
                owner,
                planId,
                source.metadata.revision,
                options.reason || "",
                options.now,
                sourceRevision,
            );
            return { planId, revision: packageWorkflowRevision({ ...source, metadata }) };
        });
    },
    async restore(
        owner: ProjectStoreIdentity,
        planId: PlanId,
        options: RestoreCatalogPlan,
    ): Promise<ProjectPlanLifecycleResult> {
        const files = projectPlanFiles.forOwner(owner);
        return await withPlanPackageLocks(owner, [planId], async () => {
            const source = await files.select({ planId }, undefined, true);
            if (!source.metadata.archive || source.metadata.archive.restoredAt) throw new PlanNotFoundError(planId);
            const sourceRevision = packageWorkflowRevision(source);
            requireObservedRevision(options.expectedRevision, sourceRevision);
            const metadata = await restorePlanPackage(
                owner,
                planId,
                source.metadata.revision,
                undefined,
                sourceRevision,
            );
            return { planId, revision: packageWorkflowRevision({ ...source, metadata }) };
        });
    },
};

/** Resolve the observed canonical or retained generation for a Project lifecycle transition. */
export async function observeCatalogPlan(planId: PlanId, expectedRevision: string, archived = false) {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Plan lifecycle requires its canonical Project owner.");
    const { selected: plan, retained } = await projectPlanFiles.forOwner(owner).selectLifecycleSource(planId);
    const activeArchive = Boolean(plan.metadata.archive && !plan.metadata.archive.restoredAt);
    if (activeArchive !== archived) throw new PlanNotFoundError(planId);
    // Workflow observations still carry the legacy document byte revision.
    if (expectedRevision !== retained?.revision)
        planStorePreconditions.checkRevision(
            expectedRevision,
            retained?.projectRevision ?? packageWorkflowRevision(plan),
        );
    return { owner, name: plan.metadata.name, retained };
}
