import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import {
    currentPackageSelection,
    currentPackageProject,
    withPackageProject,
    type PackageWorkflowSelection,
} from "@runwield/plans/project-workflow-scope";
import { projects } from "@runwield/projects";
import { PlanPackageError } from "@runwield/plans/file-snapshots";
import { readManagedPlan } from "@runwield/plans/managed-plan-client";
import { readManagedExecution } from "./managed.ts";
import { lookupLocalPlanWorkflow } from "./access.ts";
import { loadPackageWorkflowPlan } from "@runwield/plans/lifecycle-metadata";
import { withPackageWorkflow, readPackageWorkflowGeneration, readSettledWorkflowCatalog } from "./workflows.ts";
import { effectiveDeliveryBranch, isPublicationCleanupPending } from "@runwield/workflow/publication";
import { readLegacyEpicBranch } from "../shared/workflow/epic-branch.ts";
/** Locate the editable document independently from the shared controller files. */
import { canonicalizeStoredPlanName, isCompletedPlanStatus, isSequencePlan } from "@runwield/plans/format";
import { loadPlan } from "./queries.ts";
import {
    executionWorktreePathExists,
    readLegacyActiveCheckoutWorktree,
    readCheckoutWorktrees,
} from "@runwield/project-runtime/retained-worktrees";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { inspectProjectRuntimeReadAccess, withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import {
    assertControllerDocumentAvailable,
    inspectControllerDocumentWorktrees,
    listControllerDocumentWorktrees,
} from "@runwield/plans/workflow-controller";
import { findTargetBranchPlan } from "../shared/workflow/planning-worktree.ts";
import {
    readMissingExecutionPlan,
    type MissingExecutionWorktreeRecovery,
} from "../shared/workflow/execution-worktree-rescue.ts";

export { recoverMissingExecutionWorktreesForPlanLoading } from "../shared/workflow/execution-worktree-rescue.ts";
export type { MissingExecutionWorktreeRecovery } from "../shared/workflow/execution-worktree-rescue.ts";

interface ResolveWorkflowPlanLocationOptions {
    packageSelection?: PackageWorkflowSelection;
    /** Explicit child loading reads the published family, not sibling copies in the parent's planning checkout. */
    loadFromTarget?: boolean;
    /** Return an unstarted Plan snapshot instead of requiring a writable document root. Lookups never prepare worktrees. */
    readOnly?: boolean;
}

type PlanningAttributes = NonNullable<Awaited<ReturnType<typeof loadPlan>>>["attrs"];

/** A target-backed unfinished Plan starts or refreshes its isolated document at session start. */
export function needsSessionPlanningWorktree(attrs: PlanningAttributes): boolean {
    if (currentPackageProject() || managedPlanStoreActive()) return false;
    return requiresTargetCheckout(attrs);
}

function requiresTargetCheckout(attrs: PlanningAttributes): boolean {
    return Boolean(
        effectiveDeliveryBranch(attrs) &&
        (attrs.parentPlan || attrs.deliveryBranch) &&
        !isCompletedPlanStatus(attrs.status) &&
        attrs.worktreeStatus !== "active",
    );
}

async function packagePlanningSource(
    cwd: string,
    planName: string,
    plan: Awaited<ReturnType<typeof loadPackageWorkflowPlan>>,
    requested?: boolean,
) {
    if (!requested || !requiresTargetCheckout(plan.attrs) || !(await isGitRepository(cwd)))
        return { documentRoot: cwd };
    const entries = await readCheckoutWorktrees(cwd);
    const matches = entries.filter((entry) => entry.planId === plan.attrs.planId && entry.status === "planning");
    if (matches.length > 1) throw new Error("Multiple planning worktrees are registered for this Plan.");
    const [entry] = matches;
    const planning =
        entry &&
        entry.planName === planName &&
        entry.baseBranch === effectiveDeliveryBranch(plan.attrs) &&
        (await executionWorktreePathExists(entry.path))
            ? entry
            : undefined;
    return { documentRoot: planning?.path || cwd, planningNotStarted: !planning };
}

export class PlanningNotStartedError extends Error {
    constructor(planName: string) {
        super(`Start planning ${planName} first: load it and choose Resume planning. Nothing was changed.`);
        this.name = "PlanningNotStartedError";
    }
}

export class WorkflowPlanDocumentUnavailable extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorkflowPlanDocumentUnavailable";
    }
}

function inferParentPlanName(planName: string): string {
    const segments = planName.split("/");
    segments.pop();
    return segments.join("/");
}

/** One Plan location lookup verifies each checkout's runtime layout once. */
export async function resolveWorkflowPlanLocation(
    cwd: string,
    planName: string,
    options: ResolveWorkflowPlanLocationOptions = {},
): Promise<Awaited<ReturnType<typeof resolveWorkflowPlanLocationInScope>>> {
    if (managedPlanStoreActive()) {
        const plan = await readManagedPlan(cwd, planName);
        const execution = plan?.attrs.planId
            ? await readManagedExecution(cwd, plan.attrs.planId, options.readOnly ? "inspect" : "admit")
            : null;
        const archived = typeof plan?.attrs.archivedAt === "string";
        return {
            registryRoot: projects.checkout.primaryRoot(cwd),
            documentRoot: cwd,
            plan: archived ? null : plan,
            archived,
            packageSelection: undefined,
            resumeInterruptedPreparation: Boolean(execution),
        };
    }
    if (!options.packageSelection && !currentPackageSelection()) {
        const store = inspectLocalHomeStore(cwd);
        if (store.kind === "empty") return { registryRoot: cwd, documentRoot: cwd, plan: null };
        if (store.kind === "local") {
            return await withPackageProject(cwd, store.identity, async () => {
                const { selection, plan } = await readSettledWorkflowCatalog(store.identity, async () => {
                    const selection = await lookupLocalPlanWorkflow(store.identity, planName);
                    const { selected, loaded } = await readPackageWorkflowGeneration({ planId: selection.planId });
                    if (selected.metadata.revision !== selection.expectedRevision)
                        throw new PlanPackageError(
                            "pending_recovery",
                            "The Plan changed during workflow lookup; retry the read.",
                        );
                    return { selection, plan: loaded };
                });
                const archived = typeof plan.attrs.archivedAt === "string";
                return {
                    registryRoot: projects.home.requireCheckout(store.identity).checkoutRoot,
                    ...(await packagePlanningSource(cwd, planName, plan, options.loadFromTarget)),
                    plan: archived ? null : plan,
                    archived,
                    packageSelection: selection,
                    resumeInterruptedPreparation: Boolean(plan.attrs.worktreeId),
                };
            });
        }
    }
    if (options.packageSelection)
        return await withPackageWorkflow(
            cwd,
            options.packageSelection,
            () => resolveWorkflowPlanLocationInScope(cwd, planName, { ...options, packageSelection: undefined }),
            planName,
        );
    return await withProjectRuntimeReadScope(() => resolveWorkflowPlanLocationInScope(cwd, planName, options));
}

async function resolveWorkflowPlanLocationInScope(
    cwd: string,
    planName: string,
    options: ResolveWorkflowPlanLocationOptions,
) {
    const selection = currentPackageSelection();
    if (selection) {
        const { selected, loaded: plan } = await readSettledWorkflowCatalog(selection.identity, () =>
            readPackageWorkflowGeneration(planName),
        );
        const archived = typeof plan.attrs.archivedAt === "string";
        return {
            registryRoot: projects.home.requireCheckout(selection.identity).checkoutRoot,
            ...(await packagePlanningSource(cwd, planName, plan, options.loadFromTarget)),
            plan: archived ? null : plan,
            archived,
            packageSelection: currentPackageSelection(),
            resumeInterruptedPreparation: Boolean(plan.attrs.worktreeId || selected.metadata.workflow?.attempt),
        };
    }
    planName = canonicalizeStoredPlanName(planName).name;
    const registryRoot = projects.checkout.primaryRoot(cwd);
    if (options.readOnly && (await inspectProjectRuntimeReadAccess(cwd)).kind === "pending") {
        // Partly moved stores cannot select document authority. Keep safe local bytes browseable.
        return { registryRoot, documentRoot: cwd, plan: await loadPlan(cwd, planName) };
    }
    let registeredParentTarget = "";
    const attempt = await readLegacyActiveCheckoutWorktree(registryRoot, planName);
    if (attempt && !isPublicationCleanupPending(attempt.publication)) {
        // A missing execution checkout can use separate Git recovery evidence, never foreign bytes.
        if (await executionWorktreePathExists(attempt.path)) {
            const [checked] = await inspectControllerDocumentWorktrees(registryRoot, [attempt]);
            assertControllerDocumentAvailable(checked);
        }
        const plan = (await executionWorktreePathExists(attempt.path)) ? await loadPlan(attempt.path, planName) : null;
        const recoveredWorktree: MissingExecutionWorktreeRecovery | undefined = undefined;
        if (plan) {
            if (attempt.planId && plan.attrs.planId && plan.attrs.planId !== attempt.planId) {
                throw new Error("The execution directory contains a different Plan. Your files have not been changed.");
            }
            return { registryRoot, documentRoot: attempt.path, plan, recoveredWorktree };
        }
        if (options.readOnly && !(await executionWorktreePathExists(attempt.path))) {
            const snapshot = await readMissingExecutionPlan(registryRoot, attempt);
            if (snapshot)
                return { registryRoot, documentRoot: attempt.path, plan: snapshot, missingExecutionCheckout: true };
        }
        if (
            (await executionWorktreePathExists(attempt.path)) &&
            (await loadPlan(attempt.path, `archived/${planName}`))
        ) {
            return { registryRoot, documentRoot: attempt.path, plan: null, archived: true };
        }
        throw new WorkflowPlanDocumentUnavailable(
            `The execution Plan is missing at ${attempt.path}/docs/plans/${planName}.md. ` +
                "Your branch and other files are unchanged. Restore that Plan file from Git history or a backup before continuing; the primary copy will not be used.",
        );
    } else {
        // Planning and reopened documents are document authorities too. They do
        // not supply execution identity, but primary cannot shadow them.
        const registered = (await listControllerDocumentWorktrees(registryRoot)).find(
            (entry) => entry.planName === planName,
        );
        if (registered) {
            assertControllerDocumentAvailable(registered);
            const plan = await loadPlan(registered.path, planName);
            if (plan && (!registered.planId || plan.attrs.planId === registered.planId)) {
                return { registryRoot, documentRoot: registered.path, plan };
            }
            if (await loadPlan(registered.path, `archived/${planName}`)) {
                return { registryRoot, documentRoot: registered.path, plan: null, archived: true };
            }
            throw new WorkflowPlanDocumentUnavailable(
                `The registered Plan is missing or has a different identity at ${registered.path}/docs/plans/${planName}.md. ` +
                    "Your files are unchanged. Restore that Plan file before continuing; the primary copy will not be used.",
            );
        }
        const parentName = inferParentPlanName(planName);
        const parentEntry =
            parentName &&
            (await listControllerDocumentWorktrees(registryRoot)).find((entry) => entry.planName === parentName);
        if (parentEntry) {
            assertControllerDocumentAvailable(parentEntry);
            const parent = await loadPlan(parentEntry.path, parentName);
            if (!parent || (parentEntry.planId && parent.attrs.planId !== parentEntry.planId)) {
                throw new Error(`The registered parent Plan ${parentName} is missing or has a different identity.`);
            }
            registeredParentTarget = await readLegacyEpicBranch(registryRoot, parentName, parent.attrs);
            // Sequence review saves the whole group in its parent's document. Epic siblings use the published branch.
            const child =
                options.loadFromTarget || !isSequencePlan(parent.attrs)
                    ? null
                    : await loadPlan(parentEntry.path, planName);
            if (child?.attrs.parentPlan === parentName) {
                const planningNotStarted = needsSessionPlanningWorktree(child.attrs);
                if (planningNotStarted && !options.readOnly) throw new PlanningNotStartedError(planName);
                return {
                    registryRoot,
                    documentRoot: parentEntry.path,
                    plan: child,
                    parentDocument: true,
                    planningNotStarted,
                };
            }
        }
    }
    if (options.loadFromTarget && !registeredParentTarget) {
        const parentName = inferParentPlanName(planName);
        const parent = parentName ? await loadPlan(cwd, parentName) : null;
        if (parentName) registeredParentTarget = await readLegacyEpicBranch(registryRoot, parentName, parent?.attrs);
    }
    // A checkout child is not an input once its parent's branch is known.
    const plan = options.loadFromTarget && registeredParentTarget ? null : await loadPlan(cwd, planName);
    if (plan?.attrs.planId) {
        const registered = (await listControllerDocumentWorktrees(registryRoot)).find(
            (entry) => entry.planId === plan.attrs.planId,
        );
        if (registered && registered.planName !== planName) {
            throw new Error(
                `This Plan is now named ${registered.planName}. Load that name to continue; the older primary copy is unchanged.`,
            );
        }
    }
    if (!(await isGitRepository(registryRoot))) return { registryRoot, documentRoot: cwd, plan };

    const localTargetBranch = plan ? effectiveDeliveryBranch(plan.attrs) || "" : "";
    const parentPlanName =
        typeof plan?.attrs.parentPlan === "string" && plan.attrs.parentPlan.trim()
            ? plan.attrs.parentPlan.trim()
            : inferParentPlanName(planName);
    let targetBranch = registeredParentTarget || localTargetBranch;
    if (!targetBranch && parentPlanName) {
        const parentPlan = await loadPlan(cwd, parentPlanName);
        targetBranch = await readLegacyEpicBranch(registryRoot, parentPlanName, parentPlan?.attrs);
    }
    if (targetBranch && (parentPlanName || plan?.attrs.deliveryBranch)) {
        const targetPlan = await findTargetBranchPlan(registryRoot, targetBranch, planName);
        if (targetPlan) {
            // Reading a published child must not start a fresh planning attempt after its worktree was cleaned up.
            if (!needsSessionPlanningWorktree(targetPlan.attrs)) {
                return {
                    registryRoot,
                    documentRoot: cwd,
                    // Explicit child loading reads the published snapshot; document
                    // operations and standalone Plans retain their local lifecycle state.
                    plan: options.loadFromTarget && parentPlanName ? targetPlan : plan || targetPlan,
                    publishedSnapshot: Boolean(options.loadFromTarget && parentPlanName) || !plan,
                };
            }
            if (options.readOnly) {
                return {
                    registryRoot,
                    documentRoot: cwd,
                    plan: plan || targetPlan,
                    publishedSnapshot: !plan,
                    planningNotStarted: true,
                };
            }
            throw new PlanningNotStartedError(planName);
        }
        if (options.loadFromTarget && parentPlanName && targetPlan === null) {
            throw new Error(
                `Plan ${planName} does not exist on target ${targetBranch}. The current checkout is not used.`,
            );
        }
        // A saved Plan can name a branch this checkout has not fetched yet.
        // Session preparation fetches it; lookup only returns the saved metadata.
        if (targetPlan === undefined && plan && needsSessionPlanningWorktree(plan.attrs)) {
            if (!options.readOnly) throw new PlanningNotStartedError(planName);
            return { registryRoot, documentRoot: cwd, plan, planningNotStarted: true };
        }
    }
    return { registryRoot, documentRoot: cwd, plan };
}
