import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { projects } from "@runwield/projects";
import { retainUserVerifiedPlan, clearPlanRecoveryAfterCleanup } from "@runwield/plans/checkout-recovery";

import { cleanupConfirmedCheckoutWorktree } from "./plan-recovery-discard.ts";
import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { runRecoveryTransition as runPlanRecoveryEffects } from "@runwield/plans/checkout-transitions";
import { hasWorktreeContext } from "./plan-recovery-worktree.ts";
import { resolveRecoveryWorktree } from "@runwield/plans/checkout-recovery-source";
import type { HoldablePlan } from "./plan-hold.ts";
import type { PlanSessionSurface } from "./plan-session-types.ts";
import type { UiAPI } from "../../../apps/tui/api.ts";

interface CompleteUserVerificationOptions {
    projectRoot: string;
    plan: HoldablePlan;
    uiAPI: UiAPI;
    session: PlanSessionSurface;
}

/** Carry the accepted document home before asking permission to discard its execution checkout. */
export async function completeUserVerification({
    projectRoot,
    plan,
    uiAPI,
    session,
}: CompleteUserVerificationOptions): Promise<boolean> {
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const location = await checkoutPlanLocations.resolve(projectRoot, plan.planName);
    const accepted = location.plan;
    if (!accepted || accepted.attrs.status !== "user_verified") {
        throw new Error("User Verification must be recorded before completing the worktree.");
    }
    const recorded = await resolveRecoveryWorktree(primaryRoot, { planName: plan.planName, attrs: accepted.attrs });
    // A declined or interrupted cleanup leaves a retired record so the next
    // Archive action can retry without making the old document authoritative.
    const retired =
        !recorded &&
        (await readCheckoutWorktrees(primaryRoot))
            .filter(
                (entry) =>
                    entry.planName === plan.planName &&
                    entry.planId === accepted.attrs.planId &&
                    entry.status === "abandoned",
            )
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const attempt = recorded || retired || null;
    await retainUserVerifiedPlan(projectRoot, plan.planName, accepted.revision, attempt?.id);
    if (session.getActiveExecutionWorkflow()?.planName === plan.planName) await session.clearActiveExecutionWorkflow();
    if (session.cwd !== primaryRoot && (session.cwd === location.documentRoot || session.cwd === attempt?.path)) {
        await session.switchAgent(session.getEffectiveAgentName() || "planner", {
            cwd: primaryRoot,
            forceRebuild: true,
        });
    }
    const retained = await checkoutPlanDocuments.open(primaryRoot).load(plan.planName);
    if (!retained || retained.attrs.status !== "user_verified" || retained.attrs.planId !== accepted.attrs.planId)
        throw new Error("The saved User Verified Plan changed before cleanup.");
    Object.assign(plan, retained);
    if (hasWorktreeContext(attempt)) {
        uiAPI.appendSystemMessage(
            "The User Verified Plan is saved in the primary checkout. Removing its worktree discards remaining uncommitted changes; branches with unmerged commits are kept.",
            false,
            "RunWield",
        );
        const answer = await uiAPI.promptSelect(`Remove the worktree for ${plan.planName}?`, [
            { value: "confirm", label: "Remove worktree and clear its records" },
            { value: "cancel", label: "Keep worktree for now" },
        ]);
        if (answer !== "confirm") {
            Object.assign(plan, await checkoutPlanDocuments.open(primaryRoot).load(plan.planName));
            return false;
        }
    }
    if (attempt && hasWorktreeContext(attempt)) {
        const cleanup = await runPlanRecoveryEffects({
            projectRoot: primaryRoot,
            planName: plan.planName,
            planId: accepted.attrs.planId,
            worktreeId: attempt?.id,
            action: "recover",
            expectedRevision: retained.revision,
            recover: async ({ beforePlan, markEffect }) => {
                if (
                    beforePlan?.revision !== retained.revision ||
                    beforePlan.attrs.status !== "user_verified" ||
                    beforePlan.attrs.planId !== accepted.attrs.planId
                )
                    throw new Error("The saved User Verified Plan changed while confirming cleanup.");
                const result = await cleanupConfirmedCheckoutWorktree(primaryRoot, attempt, {
                    kind: "user_verified",
                    planName: plan.planName,
                    planId: accepted.attrs.planId || "",
                    acceptedRevision: retained.revision,
                });
                const message = result.details.join("\n");
                if (result.worktree !== "removed" || result.branch === "blocked") throw new Error(message);
                await markEffect(`user_verified_cleanup_${result.branch === "retained" ? "retained" : "complete"}`, {
                    ...result,
                });
                if (message) uiAPI.appendSystemMessage(message, false, "RunWield");
                await clearPlanRecoveryAfterCleanup(primaryRoot, plan.planName, accepted.attrs.planId);
            },
        });
        if (cleanup.status !== "committed") {
            throw new Error(cleanup.message || "User Verification cleanup is incomplete.");
        }
    }
    const primary = await checkoutPlanDocuments.open(primaryRoot).load(plan.planName);
    if (primary) Object.assign(plan, primary);
    return true;
}
