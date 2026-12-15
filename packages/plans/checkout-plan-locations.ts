import { inspectLocalHomeStore } from "./local-plan-owner.ts";
import { currentPackageSelection, currentPackageProject, withPackageProject } from "./project-workflow-scope.ts";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { PlanPackageError } from "./package-data.ts";
import type { PlanPackageMetadata } from "./package-storage.ts";
import { lookupLocalPlanWorkflow, readSettledWorkflowCatalog } from "./project-workflow-access.ts";
import { inspectPackageAttemptOwner, projectPlanFiles } from "./project-plan-files.ts";
import { retainLocalPlanAccess, type PlanAccess } from "./checkout-workflow-access.ts";
import { effectiveDeliveryBranch } from "@runwield/workflow-publication-format";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { readAttachedCheckoutWorktree, readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import {
    readMissingExecutionPlan,
    recoverMissingExecutionCheckout as recoverRetainedExecutionCheckout,
    requiresTargetCheckout,
    resolveRetainedPlanLocation,
    type MissingExecutionCheckoutAttempt,
    type MissingExecutionCheckoutRecovery,
} from "./retained-plan-location.ts";

export type { ExecutionPlanSnapshotSource } from "./execution-git-snapshot.ts";
export type { MissingExecutionCheckoutAttempt, MissingExecutionCheckoutRecovery };

async function recoverMissingExecutionCheckout(
    projectRoot: string,
    attempt: MissingExecutionCheckoutAttempt,
): Promise<MissingExecutionCheckoutRecovery> {
    if (currentPackageSelection() || inspectLocalHomeStore(projectRoot).kind === "local")
        return { recovered: false, reason: "Use Plan Recovery to reattach the recorded execution checkout." };
    return await recoverRetainedExecutionCheckout(projectRoot, attempt);
}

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
    if (currentPackageProject()) return false;
    return requiresTargetCheckout(attrs);
}

async function packagePlanningSource(cwd: string, planName: string, plan: LoadedPlan, requested?: boolean) {
    if (!requested || !requiresTargetCheckout(plan.attrs) || !(await isGitRepository(cwd)))
        return { documentRoot: cwd };
    const matches = (await readCheckoutWorktrees(cwd)).filter(
        (entry) => entry.planId === plan.attrs.planId && entry.status === "planning",
    );
    if (matches.length > 1) throw new Error("Multiple planning worktrees are registered for this Plan.");
    const target = effectiveDeliveryBranch(plan.attrs);
    const entry = target && matches[0] ? await readAttachedCheckoutWorktree(cwd, matches[0].id) : null;
    const planning =
        entry?.planId === plan.attrs.planId &&
        entry?.planName === planName &&
        entry.status === "planning" &&
        target &&
        entry.baseBranch === (await resolveTargetBranchName(cwd, target))
            ? entry
            : undefined;
    return { documentRoot: planning?.path ?? cwd, planningNotStarted: !planning };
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
                    [executionRegistryRoot]: options.readOnly
                        ? undefined
                        : packageExecutionRegistry(store.identity, metadata, plan.attrs.worktreeId),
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
            [executionRegistryRoot]: options.readOnly
                ? undefined
                : packageExecutionRegistry(selection.identity, selected.metadata, plan.attrs.worktreeId),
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
    /** Inspect historical Git evidence without selecting live Plan content. */
    readMissingExecutionPlan,
    recoverMissingExecutionCheckout,
    hasActiveExecutionCheckout,
    needsSessionPlanningWorktree,
} as const;

/** Plan identity and revision captured before confirming a checkout mutation. */
export interface CheckoutPlanObservation {
    planName: string;
    planId?: string;
    revision: string;
}
