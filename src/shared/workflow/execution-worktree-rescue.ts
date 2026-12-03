import { findMissingExecutionSnapshot } from "@runwield/plans/retained-checkout";
import { projects, ProjectIdentityEntryRequired } from "@runwield/projects";
import {
    openHostCheckoutWorktrees,
    recoverDetachedCheckout,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";
import { lstat as fsLstat } from "node:fs/promises";
import { listPlanExecutionDocuments } from "@runwield/plans/checkout-execution";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { loadTargetPlan } from "./planning-worktree.ts";

interface RegisteredExecutionAttempt {
    id: string;
    planName: string;
    planId?: string;
    baseCommit: string;
    branch: string;
    path: string;
}

export interface MissingExecutionWorktreeRecovery {
    recovered: boolean;
    branch?: string;
    sourceRef?: string;
    reason?: string;
}

export interface RecoveredExecutionWorktree {
    planName: string;
    branch: string;
}

export async function executionWorktreePathExists(path: string): Promise<boolean> {
    try {
        await fsLstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

/** Read recoverable execution evidence without recreating its checkout or changing refs. */
export async function readMissingExecutionPlan(projectRoot: string, attempt: RegisteredExecutionAttempt) {
    const source = await findMissingExecutionSnapshot(projectRoot, attempt, "read");
    if (source.kind !== "recorded" && source.kind !== "rescue") return null;
    return await loadTargetPlan(projectRoot, attempt.planName, source.commit);
}

/**
 * Recreate RunWield's missing checkout from Git when a user has deliberately
 * rescued its commits onto one unambiguous branch. The Plan ID, lifecycle
 * status, and original base ancestry must all agree before any branch is made.
 */
export async function recoverMissingExecutionWorktree(
    projectRoot: string,
    attempt: RegisteredExecutionAttempt,
): Promise<MissingExecutionWorktreeRecovery> {
    if (await executionWorktreePathExists(attempt.path)) {
        return { recovered: false, reason: "recorded path still exists" };
    }

    const source = await findMissingExecutionSnapshot(projectRoot, attempt, "repair");
    const matchingSource = source.kind === "recorded" || source.kind === "rescue" ? source : null;
    // Retained branches can carry a stale copy's Plan ID. Runtime can repair
    // only the recorded branch using the canonical saved attempt backpointer.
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
        return { recovered: true, branch: attempt.branch, sourceRef };
    } catch (error) {
        return { recovered: false, reason: error instanceof Error ? error.message : String(error) };
    }
}

/** Repair dead execution checkouts before /load-plan builds its Plan picker. */
export async function recoverMissingExecutionWorktreesForPlanLoading(
    cwd: string,
): Promise<RecoveredExecutionWorktree[]> {
    const registryRoot = projects.checkout.primaryRoot(cwd);
    const recovered: RecoveredExecutionWorktree[] = [];
    for (const attempt of await listPlanExecutionDocuments(registryRoot)) {
        if (attempt.reattachment) {
            const worktree = (await openHostCheckoutWorktrees(registryRoot)).forAttempt(attempt.id);
            const result = await worktree.recover();
            if (result.kind === "recovered") recovered.push({ planName: attempt.planName, branch: attempt.branch });
            continue;
        }
        if (await executionWorktreePathExists(attempt.path)) continue;
        const result = await recoverMissingExecutionWorktree(registryRoot, attempt);
        if (result.recovered) recovered.push({ planName: attempt.planName, branch: attempt.branch });
    }
    return recovered;
}
