import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { projects } from "@runwield/projects";
import { readManagedPlan } from "@runwield/plans/managed-plan-client";
import { selectManagedPlan, withManagedPlan } from "@runwield/plans/managed-plan-review";
import { readManagedRetainedExecution } from "@runwield/plans/managed-plan-client";
import { importPlans } from "./imports.ts";
import { retainPlanAccess, withPlanAccess, type PlanAccess } from "./handles.ts";
import { readPlanPackage, readPlanImportEvidence, listPlanPackages } from "@runwield/plans/package-storage";
import { importLocalPlanReference } from "./access.ts";
import { selectLocalPlanWorkflow } from "./access.ts";
import { LegacyPackageContinuation } from "./workflows.ts";
import { executionWorktreePathExists } from "../shared/workflow/execution-worktree-rescue.ts";
import { listControllerDocumentWorktrees } from "@runwield/plans/workflow-controller";
import { preparePlanWorkflow } from "./index.ts";
import { realpath as fsRealpath } from "node:fs/promises";
import { updatePlanFrontMatter } from "../plan-store.ts";
import { canonicalizeStoredPlanName, canonicalPlanStatus, getDeclaredPlanStatus } from "@runwield/plans/format";
import { findPlanEvidenceById, loadPlan, resolvePlan } from "./queries.ts";
import { type MissingExecutionWorktreeRecovery } from "./location.ts";
import { resolveWorkflowPlanLocation } from "./index.ts";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { prepareWorktreeRegistry } from "./worktree-identities.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { isPublicationCleanupPending } from "@runwield/workflow/publication";

type ResolvedPlan = Awaited<ReturnType<typeof resolvePlan>>;

function isPlanIdArgument(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
}

export interface LoadPlanResolution {
    plan: ResolvedPlan;
    recoveredWorktree?: MissingExecutionWorktreeRecovery;
    recoveredStatus?: { from: string; to: string };
}

export interface PublicationCleanupNotice {
    planName: string;
    targetBranch: string;
    complete: boolean;
    details: string[];
    preservedFiles?: string;
}

async function canonicalFilePath(path: string): Promise<string> {
    try {
        return await fsRealpath(path);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        const parent = dirname(path);
        return parent === path ? path : resolve(await canonicalFilePath(parent), basename(path));
    }
}

async function normalizePlanArgument(projectRoot: string, planArg: string): Promise<string> {
    const pathArgument = await canonicalFilePath(resolve(projectRoot, planArg));
    // A path into this project's Plan directory is the same resource as its name,
    // even when that primary file is absent. Only genuinely external files bypass
    // controller selection.
    for (const root of [projectRoot, projects.checkout.primaryRoot(projectRoot)]) {
        const storedPath = relative(await canonicalFilePath(resolve(root, "docs/plans")), pathArgument).replaceAll(
            "\\",
            "/",
        );
        if (!isAbsolute(storedPath) && storedPath !== ".." && !storedPath.startsWith("../")) {
            planArg = storedPath;
            break;
        }
    }
    return planArg;
}

async function repairRetiredPlanStatus(
    documentRoot: string,
    planName: string,
    plan: ResolvedPlan,
): Promise<Pick<LoadPlanResolution, "plan" | "recoveredStatus">> {
    const declaredStatus = getDeclaredPlanStatus(plan.markdown);
    const canonicalStatus = canonicalPlanStatus(declaredStatus);
    if (!declaredStatus || !canonicalStatus || declaredStatus === canonicalStatus) return { plan };

    await updatePlanFrontMatter(
        documentRoot,
        planName,
        { status: canonicalStatus },
        {},
        {
            expectedRevision: plan.revision,
        },
    );
    const repaired = await loadPlan(documentRoot, planName);
    if (!repaired) throw new Error(`Plan not found after repairing its retired status: ${planName}`);
    return {
        plan: { ...repaired, planName },
        recoveredStatus: { from: declaredStatus, to: canonicalStatus },
    };
}

/** Explicitly requested cleanup, independent of an already-removed Plan directory. */
export async function resumePlanPublicationCleanup(
    projectRoot: string,
    planArg: string,
): Promise<PublicationCleanupNotice[]> {
    await prepareWorktreeRegistry(projectRoot);
    const registryRoot = projects.checkout.primaryRoot(projectRoot);
    const planName = canonicalizeStoredPlanName(await normalizePlanArgument(projectRoot, planArg)).name;
    const entries = (await readCheckoutWorktrees(registryRoot)).filter(
        (entry) => entry.status !== "abandoned" && entry.planName === planName,
    );
    if (entries.some((entry) => entries.filter((candidate) => candidate.planName === entry.planName).length > 1)) {
        throw new Error(
            "More than one execution attempt owns this Plan. Inspect the saved worktree records before cleanup.",
        );
    }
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

/**
 * Execution owns its document. A missing or edited primary copy is irrelevant.
 */
export async function resolvePlanWithPrimaryRecovery(
    projectRoot: string,
    planArg: string,
    packageSelection?: PlanAccess,
): Promise<LoadPlanResolution> {
    if (!packageSelection && managedPlanStoreActive()) {
        let reference = planArg;
        if (planArg.endsWith(".md") && !(await readManagedPlan(projectRoot, planArg))) {
            const retained = await readManagedRetainedExecution(projectRoot, planArg);
            if (!retained || retained.cleanupComplete || retained.abandonmentComplete) {
                const imported = await importPlans(projectRoot, planArg);
                if (imported.planIds.length !== 1) throw new Error("Load one Plan document at a time.");
                reference = imported.planIds[0];
            }
        }
        const selected = await selectManagedPlan(projectRoot, reference);
        if (selected.retainedAttemptId)
            return await withManagedPlan(projectRoot, selected, () =>
                resolvePlanWithPrimaryRecovery(projectRoot, selected.planName),
            );
        return { plan: await resolvePlan(projectRoot, selected.planId) };
    }
    if (!packageSelection && !currentPackageSelection()) {
        await prepareWorktreeRegistry(projectRoot);
        const local = await importLocalPlanReference(projectRoot, planArg);
        if (local)
            return await resolvePlanWithPrimaryRecovery(projectRoot, local.name, retainPlanAccess(local.selection));
    }
    if (packageSelection) {
        try {
            return await withPlanAccess(
                projectRoot,
                packageSelection,
                () => resolvePlanWithPrimaryRecovery(projectRoot, planArg),
                planArg,
            );
        } catch (error) {
            if (!(error instanceof LegacyPackageContinuation)) throw error;
            return await resolvePlanWithPrimaryRecovery(error.repositoryRoot, error.planName);
        }
    }
    if (currentPackageSelection()) {
        const location = await preparePlanWorkflow(projectRoot, planArg);
        if (!location.plan) throw new Error("Canonical package Plan is unavailable.");
        return { plan: { ...location.plan, planName: planArg } };
    }
    await prepareWorktreeRegistry(projectRoot);
    if (isPlanIdArgument(planArg)) {
        const selected = await findPlanEvidenceById(projectRoot, planArg);
        if (!selected) throw new Error("Plan not found.");
        await preparePlanWorkflow(projectRoot, selected.planName);
        return {
            plan: await findPlanEvidenceById(projectRoot, planArg),
        };
    }
    planArg = await normalizePlanArgument(projectRoot, planArg);
    let name: string;
    try {
        name = canonicalizeStoredPlanName(planArg).name;
    } catch {
        return { plan: await resolvePlan(projectRoot, planArg) };
    }
    await preparePlanWorkflow(projectRoot, name);
    const location = await resolveWorkflowPlanLocation(projectRoot, name, {
        loadFromTarget: true,
        readOnly: true,
    });
    if (location.archived) {
        throw new Error(`This Plan is archived. Run wld plans archive restore ${name} before continuing it.`);
    }
    const resolvedPlan = location.plan ? { ...location.plan, planName: name } : await resolvePlan(projectRoot, planArg);
    if (location.planningNotStarted || location.missingExecutionCheckout) return { plan: resolvedPlan };
    const repaired = await repairRetiredPlanStatus(location.documentRoot, name, resolvedPlan);
    return {
        ...repaired,
        plan: repaired.plan,
        recoveredWorktree: location.recoveredWorktree,
    };
}

export interface PlanDocumentTarget {
    path: string;
    missingExecutionCheckout?: boolean;
}

/** Select document authority without recovery, status repair, or activation. */
export async function discoverPlanDocumentRoot(projectRoot: string, planArg: string): Promise<PlanDocumentTarget> {
    if (managedPlanStoreActive()) {
        const retained = await readManagedRetainedExecution(projectRoot, planArg);
        if (retained && !retained.cleanupComplete)
            return {
                path: retained.attempt.path,
                missingExecutionCheckout: !(await executionWorktreePathExists(retained.attempt.path)),
            };
        return { path: projectRoot };
    }
    const store = inspectLocalHomeStore(projectRoot);
    if (store.kind === "local") {
        const catalog = await listPlanPackages(store.identity, true);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        const known = catalog.packages.find(
            (entry) =>
                entry.metadata.name === planArg ||
                entry.metadata.planId === planArg ||
                resolve(entry.path, "context.md") === resolve(projectRoot, planArg),
        );
        if (!known && planArg.endsWith(".md")) return { path: dirname(resolve(projectRoot, planArg)) };
        const selection = currentPackageSelection() || (await selectLocalPlanWorkflow(projectRoot, planArg));
        const plan = await readPlanPackage(store.identity, { planId: selection!.planId });
        if (plan.kind !== "loaded") throw new Error(plan.message);
        const reference = plan.metadata.references.legacyImport;
        if (reference && !plan.metadata.workflow?.legacySettlement) {
            const retained = await readPlanImportEvidence(store.identity, reference);
            const unfinished = retained.attempts.filter((entry) => !["validated", "abandoned"].includes(entry.status));
            if (unfinished.length > 1) throw new Error("Imported execution ownership is ambiguous.");
            const prior = unfinished[0] || retained.attempts.at(-1);
            if (prior)
                return {
                    path: prior.path,
                    missingExecutionCheckout: !(await executionWorktreePathExists(prior.path)),
                };
        }
        return { path: projectRoot };
    }
    if (currentPackageSelection()) return { path: projectRoot };
    // Directory consent precedes authority validation or repair. This is only a
    // guard target: resolving the workflow below must still reject foreign trees.
    const normalized = await normalizePlanArgument(projectRoot, planArg);
    const registered = (await listControllerDocumentWorktrees(projectRoot)).filter(
        (entry) => entry.planName === normalized || entry.planId === planArg,
    );
    if (registered.length === 1)
        return {
            path: registered[0].path,
            missingExecutionCheckout: !(await executionWorktreePathExists(registered[0].path)),
        };

    if (isPlanIdArgument(planArg)) {
        const plan = await findPlanEvidenceById(projectRoot, planArg);
        return { path: resolve(plan.path, ...plan.relativePath.split("/").map(() => "..")) };
    }
    planArg = await normalizePlanArgument(projectRoot, planArg);
    let name: string;
    try {
        name = canonicalizeStoredPlanName(planArg).name;
    } catch {
        const plan = await resolvePlan(projectRoot, planArg);
        return { path: dirname(plan.path) };
    }
    const location = await resolveWorkflowPlanLocation(projectRoot, name, { readOnly: true });
    return {
        path: location.documentRoot,
        missingExecutionCheckout: location.missingExecutionCheckout,
    };
}
