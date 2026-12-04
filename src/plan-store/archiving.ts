import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { readRetainedManagedExecution } from "@runwield/plans/managed-retained-execution-files";
import { readLocalArchivedPlan as loadArchivedPlan } from "@runwield/plans/project-plan-catalog";
import { withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { isCanonicalPlanStatus } from "@runwield/plans/store-format";
import { isChildFeaturePlan, compareChildPlansByOrder, planArtifactReference } from "@runwield/plans/format";
import { plans, type PlanId } from "@runwield/plans";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { catalogPlanLifecycle } from "@runwield/plans/catalog-lifecycle";
import { packageWorkflowRevision, readPlanImportEvidence, withPlanPackageLocks } from "@runwield/plans/package-storage";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import { PlanNotFoundError, StalePlanWriteError } from "@runwield/plans/store";
import { readManagedArchive } from "@runwield/plans/managed-plan-catalog";
import {
    archiveManagedPlan,
    archiveManagedProjectPlan,
    restoreManagedPlan,
    restoreManagedProjectPlan,
} from "./managed.ts";
import { rmdir } from "node:fs/promises";
import { relative } from "node:path";
import { getPlanDocumentRoot } from "@runwield/plans/checkout-plan-read";
import { archivePlan, restoreArchivedPlan } from "../plan-store.ts";

import { runArchiveTransition, type TransitionResult } from "./transitions.ts";
import { type ObservedCheckoutPlan } from "./project-lifecycle.ts";

export interface ArchivePlanOptions {
    reason?: string;
    force?: boolean;
    now?: string;
    expectedRevision?: string;
    expectedPlanId?: string;
    abandonedWorktree?: boolean;
}
interface ArchiveTransitionValue<T> {
    value: T;
}
export function committedArchive<T>(result: TransitionResult): T {
    if (result.status === "committed") return (result.value as ArchiveTransitionValue<T>).value;
    const recovery = (result.recoveryActions || [])
        .map((action) => (action.command ? `${action.label}: ${action.command}` : action.label))
        .join("; ");
    throw new Error(
        `${result.operation} for Plan needs recovery: ${result.message || result.status}${recovery ? `. Recovery: ${recovery}` : ""}`,
    );
}

/** Keep the home owner's package move gated by the exact original execution's durable settlement. */
export async function archiveProjectCatalogPlan(
    owner: ProjectStoreIdentity,
    planId: PlanId,
    options: Parameters<typeof catalogPlanLifecycle.archive>[2],
) {
    if (!projects.home.isOwner(owner)) return await catalogPlanLifecycle.archive(owner, planId, options);
    return await withPlanPackageLocks(owner, [planId], async () => {
        const { selected } = await projectPlanFiles.forOwner(owner).selectLifecycleSource(planId);
        const { name, archive, references, workflow } = selected.metadata;
        if (archive && !archive.restoredAt) throw new PlanNotFoundError(planId);
        if (options.expectedRevision !== undefined) {
            const revision = packageWorkflowRevision(selected);
            if (options.expectedRevision !== revision)
                throw new StalePlanWriteError(options.expectedRevision, revision);
        }
        if (references.legacyImport && !workflow?.legacySettlement) {
            const evidence = await readPlanImportEvidence(owner, references.legacyImport, planId);
            for (const attempt of evidence.attempts) {
                if (attempt.status === "validated" || attempt.status === "abandoned") continue;
                const retained = await readRetainedManagedExecution(owner, planId, attempt.id);
                if (!retained?.cleanupComplete && !retained?.abandonmentComplete)
                    throw new Error(`Cannot archive ${name} before its original execution is settled.`);
            }
        }
        return await catalogPlanLifecycle.archive(owner, planId, options);
    });
}

/** Journal, source resolution, revision preconditions and moves are one owner operation. */
export async function archiveSavedPlan(cwd: string, name: string, options: ArchivePlanOptions = {}) {
    if (managedPlanStoreActive()) return await archiveManagedPlan(cwd, name, options);
    return await withLocalProjectAction(cwd, async () => {
        return committedArchive<Awaited<ReturnType<typeof archivePlan>>>(
            await runArchiveTransition({
                projectRoot: cwd,
                planName: name,
                action: "archive",
                expectedRevision: options.expectedRevision,
                move: () => archivePlan(cwd, name, options),
            }),
        );
    });
}

type ObservedArchiveOptions = Omit<ArchivePlanOptions, "expectedRevision" | "expectedPlanId">;

/** Archive a displayed checkout Plan while preserving the command's path and artifact report. */
export async function archiveObservedPlan(
    cwd: string,
    plan: ObservedCheckoutPlan,
    options: ObservedArchiveOptions = {},
) {
    if (!plan.revision) throw new Error("Archive requires an observed Plan revision.");
    if (managedPlanStoreActive() && plans.identity.isValid(plan.planId)) {
        const lifecycle = await archiveManagedProjectPlan(
            cwd,
            plan.planId,
            { ...options, expectedRevision: plan.revision },
            options.now,
        );
        return { name: plan.planName, relativePath: planArtifactReference(lifecycle.planId), artifacts: [] };
    }
    return await archiveSavedPlan(cwd, plan.planName, {
        ...options,
        expectedRevision: plan.revision,
        expectedPlanId: plan.planId,
    });
}

/** Restore the observed archived entry with its saved name and ID. */
export async function restoreObservedPlan(
    cwd: string,
    source: Pick<ObservedCheckoutPlan, "planName" | "planId" | "revision">,
) {
    if (!source.revision) throw new Error("Restore requires an observed Plan revision.");
    if (managedPlanStoreActive() && plans.identity.isValid(source.planId)) {
        const lifecycle = await restoreManagedProjectPlan(cwd, source.planId, source.revision);
        return { name: source.planName, relativePath: planArtifactReference(lifecycle.planId) };
    }
    return await restoreSavedPlan(cwd, source.planName, {
        expectedRevision: source.revision,
        byId: false,
        expectedPlanId: source.planId,
    });
}

interface RestoreSavedPlanOptions {
    expectedRevision?: string;
    byId?: boolean;
    expectedPlanId?: string;
}

export async function restoreSavedPlan(cwd: string, reference: string, options: RestoreSavedPlanOptions = {}) {
    const { expectedRevision, byId = expectedRevision !== undefined, expectedPlanId } = options;
    if (managedPlanStoreActive()) return await restoreManagedPlan(cwd, reference, expectedRevision, byId);
    return await withLocalProjectAction(cwd, async () => {
        const canonicalId = currentPackageProject() ? expectedPlanId : undefined;
        const selected = canonicalId ?? reference;
        const selectById = byId || canonicalId !== undefined;
        const source = await loadArchivedPlan(cwd, selected, selectById);
        if (!source) throw new Error(`Archived Plan not found: ${reference}`);
        if (expectedPlanId !== undefined && source.attrs.planId !== expectedPlanId)
            throw new Error("Restore source changed Plan ID.");
        return committedArchive<Awaited<ReturnType<typeof restoreArchivedPlan>>>(
            await runArchiveTransition({
                projectRoot: cwd,
                planName: source.name,
                action: "restore",
                move: () =>
                    restoreArchivedPlan(cwd, selected, {
                        byId: selectById,
                        expectedPlanId,
                        expectedRevision,
                    }),
            }),
        );
    });
}

export async function archivedPlanProjectRoot(cwd: string, reference: string): Promise<string> {
    const source = managedPlanStoreActive()
        ? await readManagedArchive(cwd, reference)
        : await loadArchivedPlan(cwd, reference);
    return source ? getPlanDocumentRoot(source.path) : cwd;
}

/** The legacy child directory is disposable only after its Plans have been archived. */
export async function archiveEpicPlanFamily(
    cwd: string,
    observedEpic: ObservedCheckoutPlan,
    children: ObservedCheckoutPlan[],
) {
    return await withLocalProjectAction(cwd, async () => {
        const epic = await checkoutPlanDocuments.open(cwd).load(observedEpic.planName);
        if (!epic) throw new Error(`Epic not found: ${observedEpic.planName}`);
        const legacyDirectory =
            currentPackageProject() || managedPlanStoreActive()
                ? null
                : epic.path.endsWith(".md")
                  ? epic.path.slice(0, -3)
                  : `${epic.path}.children`;
        const now = new Date().toISOString();
        const archived: Awaited<ReturnType<typeof archiveObservedPlan>>[] = [];
        for (const child of children) archived.push(await archiveObservedPlan(cwd, child, { now, force: true }));
        archived.push(await archiveObservedPlan(cwd, observedEpic, { now }));
        let cleanupMessage: string | undefined;
        if (legacyDirectory) {
            const path = relative(cwd, legacyDirectory).replaceAll("\\", "/");
            try {
                await rmdir(legacyDirectory);
            } catch (error) {
                cleanupMessage =
                    error instanceof Error && "code" in error && error.code === "ENOENT"
                        ? `Active Epic child directory was already absent: ${path}`
                        : `Active Epic child directory was left in place because it is missing protected cleanup preconditions or is not empty: ${path}. ${error instanceof Error ? error.message : String(error)}`;
            }
        }
        return { archived, cleanupMessage };
    });
}

export async function archivePlansByStatus(
    cwd: string,
    status: import("@runwield/plans").PlanFrontMatter["status"],
    options: ArchivePlanOptions = {},
): Promise<import("../plan-store.ts").BulkArchivePlansResult> {
    if (!isCanonicalPlanStatus(status)) {
        throw new Error(`Unknown Plan status for bulk archive: ${status}`);
    }

    if (!managedPlanStoreActive())
        await (await import("@runwield/plans/checkout-worktree-registry")).prepareWorktreeRegistry(cwd);
    const { preparePlanWorkflow } = await import("./preparation.ts");
    for (const plan of await checkoutPlanDocuments.open(cwd).list()) await preparePlanWorkflow(cwd, plan.name);
    const plans = await checkoutPlanDocuments.open(cwd).list();
    const childrenByParent = new Map<string, typeof plans>();
    for (const plan of plans) {
        if (!isChildFeaturePlan(plan)) continue;
        const parentPlan = plan.attrs.parentPlan || "";
        const children = childrenByParent.get(parentPlan) || [];
        children.push(plan);
        childrenByParent.set(parentPlan, children);
    }
    for (const children of childrenByParent.values()) children.sort(compareChildPlansByOrder);

    const matchingParentPlans = plans
        .filter((plan) => !isChildFeaturePlan(plan) && plan.attrs.status === status)
        .sort((a, b) => a.name.localeCompare(b.name));
    const matchingPlans = matchingParentPlans.flatMap((plan) => [plan, ...(childrenByParent.get(plan.name) || [])]);
    const matched = matchingPlans.map((plan) => ({
        name: plan.name,
        relativePath: relative(cwd, plan.path).replaceAll("\\", "/"),
    }));
    const now = options.now || new Date().toISOString();
    const archived: import("../plan-store.ts").BulkArchivePlansResult["archived"] = [];
    const failed: import("../plan-store.ts").BulkArchivePlansResult["failed"] = [];

    for (const parentPlan of matchingParentPlans) {
        try {
            const result = await (managedPlanStoreActive()
                ? archiveManagedPlan(cwd, parentPlan.name, { ...options, now })
                : archivePlan(cwd, parentPlan.name, { ...options, now }));
            archived.push({ name: result.name, relativePath: result.relativePath });
        } catch (error) {
            failed.push({
                name: parentPlan.name,
                relativePath: relative(cwd, parentPlan.path).replaceAll("\\", "/"),
                message: error instanceof Error ? error.message : String(error),
            });
            continue;
        }

        for (const childPlan of childrenByParent.get(parentPlan.name) || []) {
            try {
                const result = await (managedPlanStoreActive()
                    ? archiveManagedPlan(cwd, childPlan.name, { ...options, force: true, now })
                    : archivePlan(cwd, childPlan.name, { ...options, force: true, now }));
                archived.push({ name: result.name, relativePath: result.relativePath });
            } catch (error) {
                failed.push({
                    name: childPlan.name,
                    relativePath: relative(cwd, childPlan.path).replaceAll("\\", "/"),
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
    }

    return { matched, archived, failed };
}
