import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import { type PlanFrontMatter } from "./index.ts";

import { readPublicationRegistryEntry } from "@runwield/project-runtime/publication-registry";
import { readLegacyActiveCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { checkoutPlanAccess } from "./checkout-access.ts";

export interface PlanRecoveryIdentity {
    planName: string;
    attrs: PlanFrontMatter;
    revision?: string;
}
export interface RecoveryWorktreeContext {
    id?: string;
    path?: string;
    branch?: string;
    baseBranch?: string;
    status?: string;
    baseRef?: string;
    baseCommit?: string;
    baseTree?: string;
    executionBaselineTree?: string;
    reattachmentPending?: boolean;
    checkoutId?: string;
    publication?: PublicationAttempt;
}
export async function resolveRecoveryWorktree(
    projectRoot: string,
    plan: PlanRecoveryIdentity,
): Promise<RecoveryWorktreeContext | null> {
    const recorded = await checkoutPlanAccess.readRecoveryAttempt(projectRoot, plan.attrs.planId);
    let entry = recorded;
    if (recorded === null) return null;
    if (recorded === undefined) {
        entry = plan.attrs.worktreeId ? await readPublicationRegistryEntry(projectRoot, plan.attrs.worktreeId) : null;
        entry ??= await readLegacyActiveCheckoutWorktree(projectRoot, plan.planName);
    }
    const path = entry?.path || plan.attrs.worktreePath || undefined;
    const branch = entry?.branch || plan.attrs.worktreeBranch || undefined;
    const id = entry?.id || plan.attrs.worktreeId || undefined;
    const recordedBaseBranch = entry?.baseBranch || plan.attrs.worktreeBaseBranch || undefined;
    const baseBranch = recordedBaseBranch === "HEAD" ? undefined : recordedBaseBranch;
    if (!path && !branch && !id) return null;
    return {
        id,
        path,
        branch,
        baseBranch,
        // Once execution starts, the registry records operational attempt state.
        // The primary-checkout Plan is intentionally immutable during publication,
        // so its older worktreeStatus must not hide a failed push or conflict.
        status: entry?.status || plan.attrs.worktreeStatus || undefined,
        baseRef: entry?.baseRef || plan.attrs.worktreeBaseCommit || undefined,
        baseCommit: entry?.baseCommit || plan.attrs.worktreeBaseCommit || undefined,
        baseTree: entry?.baseTree,
        executionBaselineTree: entry?.executionBaselineTree || plan.attrs.executionBaselineTree || undefined,
        ...(entry?.reattachment && { reattachmentPending: true }),
        publication: entry?.publication,
        checkoutId: entry?.checkoutId,
    };
}

/** Recheck the package binding inside the recovery transition, before touching Git. */
export async function assertRecoveryWorktreeBinding(
    projectRoot: string,
    planId: string | undefined,
    observed: RecoveryWorktreeContext | null,
): Promise<boolean> {
    const current = await checkoutPlanAccess.readRecoveryAttempt(projectRoot, planId);
    if (current === undefined) return false;
    if (
        !current ||
        !observed ||
        current.id !== observed.id ||
        current.path !== observed.path ||
        current.branch !== observed.branch ||
        current.baseCommit !== observed.baseCommit ||
        current.checkoutId !== observed.checkoutId
    )
        throw new Error("The confirmed recovery attempt changed. Reload the saved Plan before retrying.");
    return true;
}

/**
 * Refuse to detach a generation RunWield does not manage.
 *
 * Worktree metadata with a path or branch but no registry id is a worktree
 * nothing can abandon: there is no entry to mark. Detaching the Plan from it
 * anyway would strand a real working tree with no record pointing at it.
 *
 * @param {string} planName
 * @param {RecoveryWorktreeContext | null | undefined} priorWorktree
 */
export function assertRecoveryWorktreeIsManaged(
    planName: string,
    priorWorktree: RecoveryWorktreeContext | null | undefined,
): void {
    if (priorWorktree?.id) return;
    if (!priorWorktree?.path && !priorWorktree?.branch) return;
    throw new Error(
        `Cannot reopen ${planName} for review while recovery worktree metadata lacks a registry id. Resolve or abandon the recorded worktree (${
            priorWorktree.path || "unknown path"
        }, ${priorWorktree.branch || "unknown branch"}) before reopening review.`,
    );
}
