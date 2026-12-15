import type { WorktreeCleanupDecision, WorktreeCleanupResult } from "@runwield/project-runtime";
import { openHostCheckoutWorktrees, requireWorktreePlanId } from "@runwield/project-runtime/retained-worktrees";
import {
    cleanupRetainedCheckout,
    restoreRetainedCheckout,
    type RetainedWorktreeReference,
} from "@runwield/project-runtime/retained-recovery";
import { assertRecoveryWorktreeBinding, type RecoveryWorktreeContext } from "@runwield/plans/checkout-recovery-source";

/** Preserve the attempt identity after confirmed discard, including retained rescue branches. */
export async function settleDiscardedRecoveryAttempt(
    projectRoot: string,
    planName: string,
    planId: string | undefined,
    attempt: RecoveryWorktreeContext | null,
    retained: boolean,
): Promise<void> {
    if (!attempt?.id) {
        if (retained) {
            throw new Error(`Rescue branch ${attempt?.branch} remains; the attempt has no registry identity.`);
        }
        return;
    }
    const worktrees = await openHostCheckoutWorktrees(projectRoot);
    const registered = worktrees.forAttempt(attempt.id);
    const entry = await registered.read();
    if (entry) {
        if (entry.status !== "abandoned") {
            await registered.recordOutcome({
                planId: requireWorktreePlanId(planId),
                status: "abandoned",
                expectedStatus: entry.status,
            });
        }
        return;
    }
    if (!retained) return;
    await restoreRetainedCheckout(
        projectRoot,
        { ...retainedWorktreeReference(attempt, planName, planId), id: attempt.id },
        "abandoned",
        "retain",
    );
}

export function retainedWorktreeReference(
    context: RecoveryWorktreeContext,
    planName: string,
    planId: string | undefined,
): RetainedWorktreeReference {
    if (!context.path || !context.branch)
        throw new Error("The retained Plan does not identify the original path, branch, and target.");
    return {
        id: context.id,
        planId: requireWorktreePlanId(planId),
        planName,
        path: context.path,
        branch: context.branch,
        baseBranch: context.baseBranch || "HEAD",
        baseRef: context.baseRef,
        baseCommit: context.baseCommit,
        baseTree: context.baseTree,
        executionBaselineTree: context.executionBaselineTree,
    };
}

type ConfirmedDiscard = Extract<WorktreeCleanupDecision, { kind: "abandonment" | "user_verified" }>;

export async function cleanupConfirmedCheckoutWorktree(
    projectRoot: string,
    context: RecoveryWorktreeContext,
    decision: ConfirmedDiscard & { planName: string },
): Promise<WorktreeCleanupResult> {
    const canonicalPlan = await assertRecoveryWorktreeBinding(projectRoot, decision.planId, context);
    if (context.id) {
        const worktrees = await openHostCheckoutWorktrees(projectRoot);
        const attempt = worktrees.forAttempt(context.id);
        let entry = await attempt.read();
        if (!canonicalPlan && !entry?.planId) {
            const recovery = await attempt.recover();
            if (recovery.kind === "recovered" || recovery.kind === "unchanged") entry = recovery.worktree;
            if (recovery.kind === "blocked") throw new Error(recovery.reason);
        }
        if (entry) {
            if (
                (context.path && context.path !== entry.path) ||
                (context.branch && context.branch !== entry.branch) ||
                (context.baseCommit && context.baseCommit !== entry.baseCommit)
            )
                throw new Error("The confirmed worktree reservation changed before cleanup.");
            return await attempt.cleanup({
                ...decision,
                canonicalPlan,
                expected: {
                    path: entry.path,
                    branch: entry.branch,
                    baseCommit: entry.baseCommit,
                    checkoutId: context.checkoutId,
                },
            });
        }
    }
    if (canonicalPlan) throw new Error("The recorded worktree is unavailable.");
    return await cleanupRetainedCheckout(
        projectRoot,
        retainedWorktreeReference(context, decision.planName, decision.planId),
        decision,
    );
}
