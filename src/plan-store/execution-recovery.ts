import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { readManagedPlan } from "@runwield/plans/managed-plan-client";
import { recoverManagedExecution } from "./managed.ts";
/** Repairs bind execution evidence through the same Plan owner that persists normal transitions. */
import { updatePlanFrontMatter } from "@runwield/plans/checkout-plan-writes";
import { withPlanLock } from "@runwield/plans/checkout-locks";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";

export async function restoreNonGitPlanExecution(cwd: string, planName: string, expectedRevision: string) {
    if (managedPlanStoreActive()) return await recoverManagedExecution(cwd, planName, "non-git", expectedRevision);
    return await checkoutPlanAccess.withWorkflow(cwd, planName, () =>
        withPlanLock(cwd, planName, async () => {
            return await updatePlanFrontMatter(
                cwd,
                planName,
                {
                    executionMode: "non_git_in_place",
                    deliveryEvidence: null,
                    validatedCommit: null,
                },
                {},
                { expectedRevision },
            );
        }),
    );
}

export async function reconcilePlanExecutionBinding(cwd: string, planName: string, worktreeId: string) {
    if (managedPlanStoreActive()) {
        const plan = await readManagedPlan(cwd, planName);
        if (!plan) return { identityRepaired: false, legacyExecutionMode: false };
        await recoverManagedExecution(cwd, planName, "refresh", plan.revision, worktreeId);
        return { identityRepaired: false, legacyExecutionMode: plan.attrs.executionMode !== "worktree" };
    }
    return await checkoutPlanAccess.withWorkflow(cwd, planName, () =>
        withPlanLock(cwd, planName, async () => {
            const plan = await checkoutPlanDocuments.open(cwd).load(planName);
            if (!plan) return { identityRepaired: false, legacyExecutionMode: false };
            const attempt = await readCheckoutWorktree(cwd, worktreeId);
            if (!attempt || attempt.planName !== planName) throw new Error("Recorded execution identity changed.");
            const identityRepaired = Boolean(attempt.planId && plan.attrs.planId !== attempt.planId);
            const missingAttempt = plan.attrs.status !== "validated" && !plan.attrs.worktreeId;
            if (identityRepaired || missingAttempt)
                await updatePlanFrontMatter(
                    cwd,
                    planName,
                    {
                        ...(identityRepaired ? { planId: attempt.planId } : {}),
                        ...(missingAttempt ? { worktreeId } : {}),
                    },
                    plan.attrs,
                    { expectedRevision: plan.revision },
                );
            return { identityRepaired, legacyExecutionMode: plan.attrs.executionMode !== "worktree" };
        }),
    );
}
