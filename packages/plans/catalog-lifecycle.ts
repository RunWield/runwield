import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { isRecoverableWorktreeStatus, isTerminalArchivableStatus, type PlanId } from "./format.ts";
import type { ArchiveProjectPlan, ProjectPlanLifecycleResult } from "./lifecycle.ts";
import {
    archivePlanPackage,
    packageWorkflowRevision,
    restorePlanPackage,
    withPlanPackageLocks,
} from "./package-storage.ts";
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
            if (!projects.home.isOwner(owner) && references.legacyImport && !workflow?.legacySettlement) {
                const { retained } = await files.selectLifecycleSource(planId);
                if (retained) throw new Error(`Cannot archive ${name} before its original execution is settled.`);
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
