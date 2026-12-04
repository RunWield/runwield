import { inspectLocalHomeStore } from "./local-plan-owner.ts";
import { managedPlanStoreActive, withManagedProjectConnection } from "./managed-project-connection.ts";
import {
    currentPackageSelection,
    currentPackageProject,
    packageWorkflowLocks,
    withPackageProject,
} from "./project-workflow-scope.ts";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { PlanPackageError } from "./package-data.ts";
import type { PlanPackageMetadata } from "./package-storage.ts";
import { readManagedExecution, readManagedPlan } from "./managed-plan-client.ts";
import { lookupLocalPlanWorkflow, readSettledWorkflowCatalog } from "./project-workflow-access.ts";
import { inspectPackageAttemptOwner, projectPlanFiles } from "./project-plan-files.ts";
import { checkoutPlanAccess, retainLocalPlanAccess, type PlanAccess } from "./checkout-workflow-access.ts";
import { effectiveDeliveryBranch } from "@runwield/workflow-publication-format";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { executionWorktreePathExists, readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { requiresTargetCheckout, resolveRetainedPlanLocation } from "./retained-plan-location.ts";

export interface CheckoutPlanLocationOptions {
    /** Read the published child family when the parent names a target branch. */
    loadFromTarget?: boolean;
}

const executionRegistryRoot = Symbol("Plan execution registry");

export interface CheckoutPlanLocation {
    readonly [executionRegistryRoot]?: string;
    /** The original checkout that owns the selected Plan’s worktree records. */
    registryRoot: string;
    /** The checkout or logical directory from which the document was selected. */
    documentRoot: string;
    /** The authoritative loaded Plan, when available and active. */
    plan: LoadedPlan | null;
    /** Whether the selected authority holds an archived Plan. */
    archived?: boolean;
    /** Whether a passive read recovered Git evidence for a missing checkout. */
    missingExecutionCheckout?: boolean;
    /** A local admission that can reopen the selected Plan under its verified owner. */
    access?: PlanAccess;
    /** Whether a Sequence child is being read from its parent's checkout. */
    parentDocument?: boolean;
    /** Whether a target-backed Plan still needs an isolated planning checkout. */
    planningNotStarted?: boolean;
    /** Whether the selected document comes from the target branch. */
    publishedSnapshot?: boolean;
    /** Whether the selected authority has evidence of execution to resume. */
    resumeInterruptedPreparation?: boolean;
}

interface FindCheckoutPlanLocationOptions extends CheckoutPlanLocationOptions {
    readOnly: boolean;
}

/** A target-backed unfinished Plan starts or refreshes its isolated document at session start. */
function needsSessionPlanningWorktree(attrs: LoadedPlan["attrs"]): boolean {
    if (currentPackageProject() || managedPlanStoreActive()) return false;
    return requiresTargetCheckout(attrs);
}

async function packagePlanningSource(cwd: string, planName: string, plan: LoadedPlan, requested?: boolean) {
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

/** Keep a recorded attempt bound to its verified repository, including across linked clones. */
function packageExecutionRegistry(
    identity: ProjectStoreIdentity,
    metadata: PlanPackageMetadata,
    worktreeId: LoadedPlan["attrs"]["worktreeId"],
): string | undefined {
    const attempt = metadata.workflow?.attempt;
    if (attempt && attempt.attemptId === worktreeId)
        return inspectPackageAttemptOwner(identity, metadata.planId, attempt)?.checkoutRoot;
}

/** One Plan location lookup verifies each checkout's runtime layout once. */
async function findCheckoutPlanLocation(
    cwd: string,
    planName: string,
    options: FindCheckoutPlanLocationOptions,
): Promise<CheckoutPlanLocation> {
    if (managedPlanStoreActive())
        return await withManagedProjectConnection(async () => {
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
                resumeInterruptedPreparation: Boolean(execution),
            };
        });
    if (!currentPackageSelection()) {
        const store = inspectLocalHomeStore(cwd);
        if (store.kind === "empty") return { registryRoot: cwd, documentRoot: cwd, plan: null };
        if (store.kind === "local") {
            return await withPackageProject(cwd, store.identity, async () => {
                const { selection, plan, metadata } = await readSettledWorkflowCatalog(store.identity, async () => {
                    const selection = await lookupLocalPlanWorkflow(store.identity, planName);
                    const { selected, loaded } = await projectPlanFiles
                        .forOwner(store.identity)
                        .readWorkflowGeneration({ planId: selection.planId });
                    if (selected.metadata.revision !== selection.expectedRevision)
                        throw new PlanPackageError(
                            "pending_recovery",
                            "The Plan changed during workflow lookup; retry the read.",
                        );
                    return { selection, plan: loaded, metadata: selected.metadata };
                });
                const archived = typeof plan.attrs.archivedAt === "string";
                return {
                    registryRoot: projects.home.requireCheckout(store.identity).checkoutRoot,
                    [executionRegistryRoot]: packageExecutionRegistry(store.identity, metadata, plan.attrs.worktreeId),
                    ...(await packagePlanningSource(cwd, planName, plan, options.loadFromTarget)),
                    plan: archived ? null : plan,
                    archived,
                    access: retainLocalPlanAccess(selection),
                    resumeInterruptedPreparation: Boolean(plan.attrs.worktreeId),
                };
            });
        }
    }
    return await withProjectRuntimeReadScope(() => findCheckoutPlanLocationInScope(cwd, planName, options));
}

async function findCheckoutPlanLocationInScope(
    cwd: string,
    planName: string,
    options: FindCheckoutPlanLocationOptions,
): Promise<CheckoutPlanLocation> {
    const selection = currentPackageSelection();
    if (selection) {
        const { selected, loaded: plan } = await readSettledWorkflowCatalog(selection.identity, () =>
            projectPlanFiles.forOwner(selection.identity).readWorkflowGeneration(planName, selection),
        );
        const archived = typeof plan.attrs.archivedAt === "string";
        return {
            registryRoot: projects.home.requireCheckout(selection.identity).checkoutRoot,
            [executionRegistryRoot]: packageExecutionRegistry(
                selection.identity,
                selected.metadata,
                plan.attrs.worktreeId,
            ),
            ...(await packagePlanningSource(cwd, planName, plan, options.loadFromTarget)),
            plan: archived ? null : plan,
            archived,
            access: retainLocalPlanAccess({ ...selection, expectedRevision: selected.metadata.revision }),
            resumeInterruptedPreparation: Boolean(plan.attrs.worktreeId || selected.metadata.workflow?.attempt),
        };
    }
    return await resolveRetainedPlanLocation(cwd, planName, options);
}

/** Match the active worktree in the verified registry bound to the location. */
async function hasActiveExecutionCheckout(location: CheckoutPlanLocation): Promise<boolean> {
    const attrs = location.plan?.attrs;
    if (!attrs) return false;
    return (await readCheckoutWorktrees(location[executionRegistryRoot] ?? location.registryRoot)).some(
        (entry) =>
            entry.planId === attrs.planId &&
            entry.status === "active" &&
            (location.access ? entry.id === attrs.worktreeId : entry.path === location.documentRoot),
    );
}

/** Choose what the host must prepare to continue planning from this location. */
function planningPreparation(location: CheckoutPlanLocation): "session" | "workflow" | undefined {
    if (!location.access) return "session";
    return location.planningNotStarted === undefined ? undefined : "workflow";
}

/** Recheck the inspected Plan under its workflow locks before the host prepares a checkout. */
async function withPlanningWorkflow<T>(
    cwd: string,
    planName: string,
    location: CheckoutPlanLocation,
    prepare: (plan: LoadedPlan) => Promise<T>,
): Promise<T> {
    const { access, plan: observed } = location;
    if (!access || !observed?.attrs.planId) throw new Error("The selected Plan is unavailable for preparation.");
    return await checkoutPlanAccess.withAccess(
        cwd,
        access,
        () =>
            packageWorkflowLocks([planName], async () => {
                const admitted = await findCheckoutPlanLocationInScope(cwd, planName, { readOnly: true });
                const current = admitted.plan;
                if (
                    !admitted.access ||
                    !current ||
                    current.attrs.planId !== observed.attrs.planId ||
                    current.revision !== observed.revision
                )
                    throw new Error(
                        "The selected Plan changed after inspection. Reload it before preparing a checkout.",
                    );
                return await prepare(current);
            }),
        planName,
    );
}

/** Checkout-bound location and planning authority for Workflow Plans. */
export const checkoutPlanLocations = {
    /** Inspect a Plan passively, allowing read-only snapshots and unstarted planning. */
    inspect(cwd: string, planName: string, options: CheckoutPlanLocationOptions = {}) {
        return findCheckoutPlanLocation(cwd, planName, { ...options, readOnly: true });
    },
    /** Locate the existing actionable Plan, admitting managed execution context when needed. */
    resolve(cwd: string, planName: string, options: CheckoutPlanLocationOptions = {}) {
        return findCheckoutPlanLocation(cwd, planName, { ...options, readOnly: false });
    },
    hasActiveExecutionCheckout,
    planningPreparation,
    withPlanningWorkflow,
    needsSessionPlanningWorktree,
} as const;
