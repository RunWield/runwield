import { join } from "node:path";
import { isPlanId } from "@runwield/plan-storage-format";
import { projects, type ProjectIdentity, type ProjectStoreIdentity } from "@runwield/projects";
import { PlanPackageError } from "./file-snapshots.ts";
import { PlanNotFoundError } from "./store-errors.ts";
import { readRetainedManagedAttempt } from "./managed-retained-execution-files.ts";
import {
    listPlanPackages,
    readPlanImportEvidence,
    withPlanPackageCatalogRead,
    type LoadedPlanPackage,
} from "./package-storage.ts";
import {
    admitImportedPlanExecution,
    assertOriginalWorktree,
    settleImportedPlanExecution,
} from "./imported-publication.ts";
import { preparePackageWorkflow, type PackageWorkflowSelection } from "./project-workflow-scope.ts";

/** Resolve the canonical binding within the caller's workflow observation. */
export async function lookupLocalPlanWorkflow(
    identity: ProjectStoreIdentity,
    reference: string,
    byId = false,
): Promise<PackageWorkflowSelection> {
    const catalog = await listPlanPackages(identity, true);
    const issue = catalog.issues[0];
    if (issue) throw new PlanPackageError(issue.kind, issue.message);
    const plan = catalog.packages.find(
        (entry) =>
            entry.metadata.planId === reference ||
            (!byId && (entry.metadata.name === reference || join(entry.path, "context.md") === reference)),
    );
    if (!plan)
        throw new PlanNotFoundError(
            reference,
            `No canonical Plan named ${reference}. Import external Markdown explicitly.`,
        );
    return { identity, planId: plan.metadata.planId, expectedRevision: plan.metadata.revision };
}

/** Healthy workflow observations must remain available while a writer runs delivery or cleanup. */
export async function readSettledWorkflowCatalog<T>(
    identity: ProjectStoreIdentity,
    read: () => Promise<T>,
): Promise<T> {
    try {
        return await read();
    } catch (error) {
        if (!(error instanceof PlanPackageError) || error.kind !== "pending_recovery") throw error;
        return await withPlanPackageCatalogRead(identity, read);
    }
}

/** Route selected Plan access through its recorded execution owner. */
export async function withPackageWorkflow<T>(
    cwd: string,
    selection: PackageWorkflowSelection,
    run: () => Promise<T>,
    planName?: string,
    recordedAttemptId?: string,
): Promise<T> {
    const { selected, runSelected } = await preparePackageWorkflow(cwd, selection, planName, recordedAttemptId);
    const canonical = (expectedRevision?: number) => runSelected(run, expectedRevision);
    if (projects.home.isOwner(selection.identity)) {
        if (selected.metadata.references.legacyImport && !selected.metadata.workflow?.legacySettlement) {
            const planId = selected.metadata.planId;
            if (!isPlanId(planId)) throw new Error("Imported execution Plan identity changed.");
            const evidence = await readPlanImportEvidence(
                selection.identity,
                selected.metadata.references.legacyImport,
                planId,
            );
            if (evidence.attempts.length && evidence.repositoryId !== selection.identity.repositoryId)
                throw new Error("Imported execution belongs to another repository.");
            const unfinished = evidence.attempts.filter(
                (attempt) => !["validated", "abandoned"].includes(attempt.status),
            );
            if (unfinished.length > 1)
                throw new Error("Imported execution ownership is ambiguous; preserve all attempts for recovery.");
            const [original] = unfinished;
            if (original) {
                if (original.planId !== planId) throw new Error("Imported execution Plan identity changed.");
                const retained = await readRetainedManagedAttempt(selection.identity, planId, original.id);
                assertOriginalWorktree(original, retained?.attempt ?? null);
                if (!retained?.cleanupComplete && !retained?.abandonmentComplete)
                    throw new Error("Imported execution requires its original execution owner.");
            }
        }
        return await canonical();
    }
    return await continueImportedPackage(selection.identity, selected, canonical);
}

/** Continue using canonical documents after admitting the original execution evidence. */
async function continueImportedPackage<T>(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
    canonical: (expectedRevision?: number) => Promise<T>,
): Promise<T> {
    const { planId, references, workflow } = selected.metadata;
    if (!references.legacyImport || workflow?.legacySettlement || workflow?.attempt) return await canonical();
    const admitted = await admitImportedPlanExecution(identity, selected);
    const current = await settleImportedPlanExecution(identity, planId);
    const result = await canonical(Math.max(admitted, current));
    await settleImportedPlanExecution(identity, planId);
    return result;
}
