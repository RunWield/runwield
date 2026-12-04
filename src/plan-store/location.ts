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
import {
    lookupLocalPlanWorkflow,
    readSettledWorkflowCatalog,
    withPackageWorkflow,
} from "@runwield/plans/project-workflow-access";
import { loadPackageWorkflowPlan } from "@runwield/plans/lifecycle-metadata";
import { readPackageWorkflowGeneration } from "./workflows.ts";
import { effectiveDeliveryBranch } from "@runwield/workflow/publication";
import type { LoadedPlan } from "@runwield/plans/project-plan-catalog";
import { executionWorktreePathExists, readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { requiresTargetCheckout, resolveRetainedPlanLocation } from "@runwield/plans/retained-plan-location";

export { recoverMissingExecutionWorktreesForPlanLoading } from "../shared/workflow/execution-worktree-rescue.ts";
export type { MissingExecutionWorktreeRecovery } from "../shared/workflow/execution-worktree-rescue.ts";

interface ResolveWorkflowPlanLocationOptions {
    packageSelection?: PackageWorkflowSelection;
    /** Explicit child loading reads the published family, not sibling copies in the parent's planning checkout. */
    loadFromTarget?: boolean;
    /** Return an unstarted Plan snapshot instead of requiring a writable document root. Lookups never prepare worktrees. */
    readOnly?: boolean;
}

interface WorkflowPlanLocation {
    registryRoot: string;
    documentRoot: string;
    plan: LoadedPlan | null;
    archived?: boolean;
    missingExecutionCheckout?: boolean;
    packageSelection?: PackageWorkflowSelection;
    parentDocument?: boolean;
    planningNotStarted?: boolean;
    publishedSnapshot?: boolean;
    resumeInterruptedPreparation?: boolean;
}

/** A target-backed unfinished Plan starts or refreshes its isolated document at session start. */
export function needsSessionPlanningWorktree(attrs: LoadedPlan["attrs"]): boolean {
    if (currentPackageProject() || managedPlanStoreActive()) return false;
    return requiresTargetCheckout(attrs);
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

/** One Plan location lookup verifies each checkout's runtime layout once. */
export async function resolveWorkflowPlanLocation(
    cwd: string,
    planName: string,
    options: ResolveWorkflowPlanLocationOptions = {},
): Promise<WorkflowPlanLocation> {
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
): Promise<WorkflowPlanLocation> {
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
    return await resolveRetainedPlanLocation(cwd, planName, options);
}
