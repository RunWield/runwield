import { join } from "node:path";
import { isPlanId } from "@runwield/plan-storage-format";
import { projects, type ProjectIdentity, type ProjectStoreIdentity } from "@runwield/projects";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { PlanPackageError } from "./file-snapshots.ts";
import { PlanNotFoundError } from "./store-errors.ts";
import { readRetainedManagedAttempt } from "./managed-retained-execution-files.ts";
import {
    listPlanPackages,
    readPlanImportEvidence,
    withPlanPackageCatalogRead,
    type LoadedPlanPackage,
} from "./package-storage.ts";
import { assertOriginalWorktree, openImportedPlanRecovery } from "./imported-publication.ts";
import { preparePackageWorkflow, type PackageWorkflowSelection } from "./project-workflow-scope.ts";
import { withoutRetainedCheckoutSource } from "./retained-checkout.ts";
import { resolveRetainedPlanLocation } from "./retained-plan-location.ts";
import { transitionRecovery } from "./transition-recovery.ts";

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
    return await continueImportedPackage(selection.identity, selected, run, canonical);
}

/** Resume the original execution under its checked checkout and return to the package after settlement. */
async function continueImportedPackage<T>(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
    run: () => Promise<T>,
    canonical: (expectedRevision?: number) => Promise<T>,
): Promise<T> {
    const recovery = await openImportedPlanRecovery(identity, selected);
    if (!recovery) return await canonical();
    const { planName } = recovery;
    return await recovery.withOriginalCheckout(async () => {
        await recovery.checkOriginalWorktree();
        const recovered = await transitionRecovery.reconcile(identity.checkoutRoot, { planName });
        if (recovered.remaining.length) throw new Error(recovered.remaining[0].reason);
        const settle = async () => {
            const location = await withProjectRuntimeReadScope(() =>
                resolveRetainedPlanLocation(identity.checkoutRoot, planName, { readOnly: true, loadFromTarget: true }),
            );
            return await recovery.settle(location.plan);
        };
        const committed = await settle();
        if (committed !== false) return await withoutRetainedCheckoutSource(() => canonical(committed));
        await recovery.assertOriginalDocumentAvailable();
        const result = await run();
        await settle();
        return result;
    });
}
