import { PlanAccessMismatchError } from "./store-errors.ts";
import { projects, ProjectIdentityEntryRequired } from "@runwield/projects";
import { effectiveDeliveryBranch, isPublicationCleanupPending } from "@runwield/workflow-publication-format";
import {
    executionWorktreePathExists,
    readLegacyActiveCheckoutWorktree,
    recoverDetachedCheckout,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { enterProjectRuntime, inspectProjectRuntimeReadAccess } from "@runwield/project-runtime/layout";
import { canonicalizeStoredPlanName, isCompletedPlanStatus, isSequencePlan } from "./format.ts";
import type { PlanFrontMatter } from "./document.ts";
import { inspectPlanTextStrict, loadPlan, storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import {
    assertControllerDocumentAvailable,
    inspectControllerDocumentWorktrees,
    listControllerDocumentWorktrees,
} from "./workflow-controller.ts";
import {
    findMissingExecutionSnapshot,
    readMissingExecutionSnapshot,
    type ExecutionPlanSnapshotSource,
} from "./execution-git-snapshot.ts";
import { findTargetBranchPlan } from "./target-plan-read.ts";
import { readLegacyEpicBranch } from "./epic-branch.ts";

interface RetainedPlanLocationOptions {
    loadFromTarget?: boolean;
    readOnly?: boolean;
}

export function requiresTargetCheckout(attrs: PlanFrontMatter): boolean {
    return Boolean(
        effectiveDeliveryBranch(attrs) &&
        (attrs.parentPlan || attrs.deliveryBranch) &&
        !isCompletedPlanStatus(attrs.status) &&
        attrs.worktreeStatus !== "active",
    );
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

/** Resolve the original checkout document and its checked Git authority. */
export async function resolveRetainedPlanLocation(cwd: string, planName: string, options: RetainedPlanLocationOptions) {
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
        if (plan) {
            if (attempt.planId && plan.attrs.planId && plan.attrs.planId !== attempt.planId) {
                throw new PlanAccessMismatchError(
                    "The execution directory contains a different Plan. Your files have not been changed.",
                );
            }
            return { registryRoot, documentRoot: attempt.path, plan };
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
            const detail =
                `The registered Plan is missing or has a different identity at ${registered.path}/docs/plans/${planName}.md. ` +
                "Your files are unchanged. Restore that Plan file before continuing; the primary copy will not be used.";
            if (plan?.attrs.planId) throw new PlanAccessMismatchError(detail);
            throw new WorkflowPlanDocumentUnavailable(detail);
        }
        const parentName = inferParentPlanName(planName);
        const parentEntry =
            parentName &&
            (await listControllerDocumentWorktrees(registryRoot)).find((entry) => entry.planName === parentName);
        if (parentEntry) {
            assertControllerDocumentAvailable(parentEntry);
            const parent = await loadPlan(parentEntry.path, parentName);
            const detail = `The registered parent Plan ${parentName} is missing or has a different identity.`;
            if (!parent) throw new Error(detail);
            if (parentEntry.planId && parent.attrs.planId !== parentEntry.planId) {
                if (!parent.attrs.planId) throw new Error(detail);
                throw new PlanAccessMismatchError(detail);
            }
            registeredParentTarget = await readLegacyEpicBranch(registryRoot, parentName, parent.attrs);
            // Sequence review saves the whole group in its parent's document. Epic siblings use the published branch.
            const child =
                options.loadFromTarget || !isSequencePlan(parent.attrs)
                    ? null
                    : await loadPlan(parentEntry.path, planName);
            if (child?.attrs.parentPlan === parentName) {
                const planningNotStarted = requiresTargetCheckout(child.attrs);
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
            throw new PlanAccessMismatchError(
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
            if (!requiresTargetCheckout(targetPlan.attrs)) {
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
        if (targetPlan === undefined && plan && requiresTargetCheckout(plan.attrs)) {
            if (!options.readOnly) throw new PlanningNotStartedError(planName);
            return { registryRoot, documentRoot: cwd, plan, planningNotStarted: true };
        }
    }
    return { registryRoot, documentRoot: cwd, plan };
}

/** Read a Git snapshot as a checkout Plan, including its local controller projection. */
export async function readMissingExecutionPlan(projectRoot: string, attempt: ExecutionPlanSnapshotSource) {
    const source = await readMissingExecutionSnapshot(projectRoot, attempt);
    if (!source) return null;
    const plan = await inspectPlanTextStrict(
        source.markdown,
        source.filePath,
        storedCheckoutPlanPath(projectRoot, source.relativePath),
    );
    if (plan.kind === "malformed") throw plan.error;
    return plan;
}

export interface MissingExecutionCheckoutAttempt extends ExecutionPlanSnapshotSource {
    id: string;
    path: string;
}

export type MissingExecutionCheckoutRecovery =
    { recovered: true; sourceRef: string } | { recovered: false; reason: string };

/** Select the missing checkout's Git source and let Runtime verify and reattach the recorded attempt. */
export async function recoverMissingExecutionCheckout(
    projectRoot: string,
    attempt: MissingExecutionCheckoutAttempt,
): Promise<MissingExecutionCheckoutRecovery> {
    if (await executionWorktreePathExists(attempt.path)) {
        return { recovered: false, reason: "recorded path still exists" };
    }

    const source = await findMissingExecutionSnapshot(projectRoot, attempt, "repair");
    const matchingSource = source.kind === "recorded" || source.kind === "rescue" ? source : null;
    // Runtime can prove a stale Plan ID from the canonical backpointer only on the recorded branch.
    const sourceRef = matchingSource?.sourceRef ?? `refs/heads/${attempt.branch}`;
    try {
        const checkout = await projects.checkout.admit(projectRoot);
        if (checkout.kind !== "existing") throw new ProjectIdentityEntryRequired(checkout);
        await recoverDetachedCheckout(checkout.identity, {
            attemptId: attempt.id,
            planId: requireWorktreePlanId(attempt.planId),
            planName: attempt.planName,
            path: attempt.path,
            branch: attempt.branch,
            baseCommit: attempt.baseCommit,
            sourceCommit: matchingSource?.commit,
            sourceRef,
            sourceKind: matchingSource?.kind ?? "recorded",
        });
        await enterProjectRuntime(attempt.path);
        return { recovered: true, sourceRef };
    } catch (error) {
        return { recovered: false, reason: error instanceof Error ? error.message : String(error) };
    }
}

/** Try to recover the existing retained document before Session planning selects its location. */
export async function recoverMissingExecutionCheckoutForPlanning(cwd: string, planName: string): Promise<void> {
    const registryRoot = projects.checkout.primaryRoot(cwd);
    const attempt = await readLegacyActiveCheckoutWorktree(registryRoot, planName);
    if (attempt && !isPublicationCleanupPending(attempt.publication))
        await recoverMissingExecutionCheckout(registryRoot, attempt);
}
