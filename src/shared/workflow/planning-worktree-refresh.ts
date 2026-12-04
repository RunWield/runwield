import type { PlanningWorktreeResult } from "./planning-worktree.ts";
import { runExecutionPreparationTransition } from "../../plan-store/index.ts";
import { openHostCheckoutWorktrees, requireWorktreePlanId } from "@runwield/project-runtime/retained-worktrees";
import { transitionRecovery } from "@runwield/plans/transition-recovery";

/** Import published code before resuming an unstarted child's planning checkout. */
export async function refreshPlanningWorktree(
    projectRoot: string,
    entry: PlanningWorktreeResult["entry"],
    targetCommit: string,
    targetRef: string,
) {
    await transitionRecovery.reconcile(entry.path, { planName: entry.planName });
    if (entry.baseCommit === targetCommit) return entry;
    const worktrees = await openHostCheckoutWorktrees(projectRoot);
    const attempt = worktrees.forAttempt(entry.id);
    const planId = requireWorktreePlanId(entry.planId);
    const transition = await runExecutionPreparationTransition({
        projectRoot: entry.path,
        planName: entry.planName,
        planId,
        worktreeId: entry.id,
        targetRef: entry.baseBranch,
        expectedPlanEvent: false,
        prepare: async ({ markEffect }) => {
            const updated = await attempt.syncPlanning({
                kind: "refresh",
                planId,
                expectedBaseCommit: entry.baseCommit,
                baseRef: targetRef,
                baseCommit: targetCommit,
            });
            if (updated.status === "planning" && updated.baseCommit === targetCommit)
                await markEffect("planning_target_refreshed", { worktreeId: entry.id, baseCommit: targetCommit });
            return updated;
        },
    });
    if (transition.status !== "committed") {
        throw new Error(transition.message || `Cannot refresh planning for ${entry.planName}.`);
    }
    return transition.value as PlanningWorktreeResult["entry"];
}
