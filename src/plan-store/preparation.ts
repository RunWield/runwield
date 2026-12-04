import type { LoadedPlan } from "@runwield/plans/project-plan-catalog";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { selectManagedPlan } from "@runwield/plans/managed-plan-review";
import { selectLocalPlanAccess } from "@runwield/plans/checkout-access-host";
import { checkoutPlanAccess, type PlanAccess } from "@runwield/plans/checkout-access";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { packageWorkflowLocks, loadPackageWorkflowPlan } from "@runwield/plans/lifecycle-metadata";
import { LegacyPackageContinuation, releaseSettledPackageAttempt } from "./workflows.ts";
/** Action-owned runtime preparation. Passive lookups must not call this module. */
import { isProjectPlan, parsePlanFrontMatter } from "@runwield/plans/format";
import { ensurePlanIdentity } from "./index.ts";

import { prepareWorktreeRegistry } from "./worktree-identities.ts";
import {
    executionWorktreePathExists,
    readLegacyActiveCheckoutWorktree,
} from "@runwield/project-runtime/retained-worktrees";
import {
    assertControllerDocumentAvailable,
    listControllerDocumentWorktrees,
    prepareControllerView,
    readControllerRecord,
    writeControllerState,
} from "@runwield/plans/workflow-controller";
import { planPublicationRecovery } from "@runwield/plans/publication-recovery";
import { effectiveDeliveryBranch } from "@runwield/workflow/publication";
import { findTargetBranchPlan } from "@runwield/plans/project-plan-catalog";

import { needsSessionPlanningWorktree, resolveWorkflowPlanLocation } from "./location.ts";

/** Prepare legacy controller state from the document, never from its read projection. */
async function prepareDocument(cwd: string, planName: string, prepareIdentity = false) {
    const plan = await checkoutPlanDocuments.open(cwd).load(planName);
    if (!plan) return;
    if (prepareIdentity && !plan.attrs.planId && plan.hasFrontMatter) await ensurePlanIdentity(cwd, planName);
    const attrs = parsePlanFrontMatter(
        (await checkoutPlanDocuments.open(cwd).load(planName))?.markdown || plan.markdown,
    ).attrs;
    await prepareControllerView(cwd, { planId: attrs.planId, planName }, attrs);
}

/** Admit a deliberate Plan action before it selects authority or checks revisions. */
export async function preparePlanController(projectRoot: string, planName: string): Promise<string> {
    if (managedPlanStoreActive()) {
        await selectManagedPlan(projectRoot, planName);
        await enterProjectRuntime(projectRoot);
        return projectRoot;
    }
    if (!currentPackageSelection() && inspectLocalHomeStore(projectRoot).kind === "local")
        return await checkoutPlanAccess.withWorkflow(projectRoot, planName, () =>
            preparePlanController(projectRoot, planName),
        );
    if (currentPackageSelection()) {
        await loadPackageWorkflowPlan(planName);
        return projectRoot;
    }
    // Registry preparation enters the runtime before taking its own lock.
    await prepareWorktreeRegistry(projectRoot);
    const registered = (await listControllerDocumentWorktrees(projectRoot)).find(
        (entry) => entry.planName === planName,
    );
    const registeredExists = registered && (await executionWorktreePathExists(registered.path));
    if (registeredExists) assertControllerDocumentAvailable(registered);
    const documentRoot = registeredExists ? registered.path : projectRoot;
    await prepareDocument(documentRoot, planName);
    return documentRoot;
}

/** Prepare controller authority, then select the actionable document. */
export async function preparePlanWorkflow(projectRoot: string, planName: string, packageSelection?: PlanAccess) {
    if (managedPlanStoreActive()) {
        await preparePlanController(projectRoot, planName);
        return await resolveWorkflowPlanLocation(projectRoot, planName, { readOnly: true });
    }
    if (!packageSelection && !currentPackageSelection())
        packageSelection = await selectLocalPlanAccess(projectRoot, planName);
    if (packageSelection) {
        try {
            return await checkoutPlanAccess.withAccess(
                projectRoot,
                packageSelection,
                () => preparePlanWorkflowInScope(projectRoot, planName),
                planName,
            );
        } catch (error) {
            if (!(error instanceof LegacyPackageContinuation)) throw error;
            return {
                ...(await preparePlanWorkflowInScope(error.repositoryRoot, error.planName)),
                legacyContinuation: { repositoryRoot: error.repositoryRoot, attemptId: error.attemptId },
            };
        }
    }
    return await preparePlanWorkflowInScope(projectRoot, planName);
}
async function preparePlanWorkflowInScope(projectRoot: string, planName: string) {
    if (currentPackageSelection()) {
        await enterProjectRuntime(projectRoot);
        const recovery = await packageWorkflowLocks([planName], () =>
            transitionRecovery.reconcile(projectRoot, { planName }),
        );
        const pending = recovery.remaining[0];
        if (pending) throw new Error(`Package transition needs current evidence: ${pending.reason}`);
        await releaseSettledPackageAttempt(planName);
        return await resolveWorkflowPlanLocation(projectRoot, planName, { readOnly: true });
    }
    await preparePlanController(projectRoot, planName);
    let location = await resolveWorkflowPlanLocation(projectRoot, planName, { readOnly: true });
    if (
        location.plan &&
        !location.publishedSnapshot &&
        !location.missingExecutionCheckout &&
        !location.planningNotStarted
    ) {
        await prepareDocument(location.documentRoot, planName, !needsSessionPlanningWorktree(location.plan.attrs));
        // Identity preparation can rewrite the document. Publication proof must
        // update that identity, not the obsolete name-only controller record.
        location = await resolveWorkflowPlanLocation(projectRoot, planName, { readOnly: true });
    }
    if (location.plan) {
        await preparePlanPublication(projectRoot, planName, location.plan);
        const branch = effectiveDeliveryBranch(location.plan.attrs);
        const target =
            branch && (location.planningNotStarted || location.publishedSnapshot)
                ? await findTargetBranchPlan(projectRoot, branch, planName)
                : null;
        if (target) await preparePlanPublication(projectRoot, planName, target);
    }
    return await resolveWorkflowPlanLocation(projectRoot, planName, { readOnly: true });
}

/** Fresh publication proof belongs to actions, including target-only documents. */
export async function preparePlanPublication(projectRoot: string, planName: string, plan: LoadedPlan) {
    const raw = parsePlanFrontMatter(plan.markdown).attrs;
    if (raw.status !== "validated" || plan.attrs.verifiedAt || plan.attrs.worktreeId) return;
    if (isProjectPlan(plan.attrs) && plan.attrs.targetBranch) return;
    if (await readLegacyActiveCheckoutWorktree(projectRoot, planName)) return;
    const identity = { planId: raw.planId, planName };
    const before = await readControllerRecord(projectRoot, identity);
    const proof = await planPublicationRecovery
        .inspectRecorded(
            projectRoot,
            { ...raw, ...plan.attrs, status: raw.status },
            {
                planName,
                markdown: plan.markdown,
            },
        )
        .catch(() => ({ published: false }));
    if (!proof.published) return;
    await writeControllerState(
        projectRoot,
        identity,
        { verifiedAt: new Date().toISOString() },
        {
            expectedRevision: before?.revision || 0,
        },
    );
}

/** Prepare sibling workflow facts before a selected child's dependency decision. */
export async function preparePlanDependencies(projectRoot: string, parentPlan: string) {
    for (const child of await checkoutPlanDocuments.open(projectRoot).children(parentPlan)) {
        await preparePlanWorkflow(projectRoot, child.name);
    }
}
