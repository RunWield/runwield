import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { createHash } from "node:crypto";
import { openHostCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { resetPlanExecutionMetadata, restoreRecreatedPlanExecution } from "../../plan-store/index.ts";

import { applyObservedPlanEventAndRead, observeCheckoutPlan } from "../../plan-store/index.ts";
import { runPlanRecoveryEffects } from "../../plan-store/index.ts";
import { buildPlanRecoveryUserMessage, planRecoveryMessage } from "@runwield/workflow/decisions";
import { restoreRetainedCheckout, retireLostCheckout } from "@runwield/project-runtime/retained-recovery";
import { restoreWorktreeTree } from "@runwield/project-runtime/git-snapshot";
import { formatGitRequiredMessage, isGitRepositoryRequiredError } from "@runwield/project-runtime/git-probe";
import {
    confirmBaselineReset,
    confirmMetadataOnlyRecoveryCleanup,
    confirmMissingWorktreeRecreate,
    confirmWorktreeAction,
    getRecordedWorktreeRecreateBase,
    hasWorktreeContext,
    pathExists,
} from "./plan-recovery-worktree.ts";
import { executeReadyPlanWithRepair } from "./plan-execution.ts";
import { retainedWorktreeReference } from "./plan-recovery-discard.ts";
import { transitionFailureError } from "./transition-failure.ts";
import {
    executionRecoveryEvidence,
    type ManagedRecreateResult,
    type ManagedRecreationCleanup,
} from "@runwield/plans/execution-recovery-evidence";
import type { PlanFrontMatter } from "@runwield/plans";
import type { RecoveryWorktreeContext } from "./plan-session-types.ts";
import type { RecoveryActionContext, RecoveryActionOutcome } from "./plan-recovery-actions.ts";
import type { RecoveryFlowPlan } from "./plan-recovery-flow.ts";

interface RecoveryPlanTransitionValue {
    value?: PlanFrontMatter;
}

interface RecoveryRecreateTransitionResult {
    attrs: PlanFrontMatter;
    worktree: RecoveryWorktreeContext;
}

interface RecoveryRecreateTransitionValue {
    value?: RecoveryRecreateTransitionResult;
}

/** Replay the host operation before showing a menu or starting implementation. */
export async function replayManagedWorktreeRecreation(
    plan: RecoveryFlowPlan,
    mayDiscardOriginal = false,
): Promise<ManagedRecreateResult | ManagedRecreationCleanup | "confirmation" | null> {
    if (!plan.attrs.planId) return null;
    const result = await executionRecoveryEvidence.recreation.resume({
        planName: plan.planName,
        planId: plan.attrs.planId,
        mayDiscardOriginal,
    });
    if (result && result !== "confirmation") Object.assign(plan, result.plan);
    return result;
}

type RecoveryExecutionContext = Pick<
    RecoveryActionContext,
    "projectRoot" | "plan" | "uiAPI" | "agentName" | "session" | "recordRecoveryResult"
>;

export async function executeRecreatedRecovery(context: RecoveryExecutionContext): Promise<RecoveryActionOutcome> {
    const { projectRoot, plan, uiAPI } = context;
    await executeReadyPlanWithRepair({
        projectRoot,
        plan,
        agentName: context.agentName,
        uiAPI,
        executePlan: context.session.executePlan,
        continueWorkflowValidation: context.session.runValidation,
        session: context.session,
    });
    await context.recordRecoveryResult("reset", "handled");
    return { kind: "handled" };
}

export async function resetRecoveryPlan(
    context: RecoveryActionContext,
    gitRecoveryBlocked: boolean,
    gitState: string,
): Promise<RecoveryActionOutcome> {
    const { projectRoot, plan, uiAPI } = context;
    const hasWorktree = hasWorktreeContext(context.worktreeContext);
    if (!hasWorktree && !plan.attrs.executionBaselineTree) {
        uiAPI.appendSystemMessage(buildPlanRecoveryUserMessage({ kind: "reset_baseline_missing" }), true, "RunWield");
        return { kind: "menu" };
    }
    if (gitRecoveryBlocked && !hasWorktree) {
        if (!(await confirmMetadataOnlyRecoveryCleanup(plan.planName, uiAPI))) {
            return { kind: "menu" };
        }
        const transition = await runPlanRecoveryEffects({
            projectRoot,
            planName: plan.planName,
            planId: plan.attrs.planId,
            worktreeId: context.worktreeContext?.id,
            expectedRevision: plan.revision,
            action: "reset",
            recover: async ({ beforePlan }) => {
                if (context.worktreeContext?.id && beforePlan?.attrs.planId) {
                    await retireLostCheckout(projectRoot, {
                        id: context.worktreeContext.id,
                        planId: beforePlan.attrs.planId,
                        planName: plan.planName,
                    });
                }
                return await resetPlanExecutionMetadata(projectRoot, plan.planName, "clear", beforePlan?.revision);
            },
        });
        if (transition.status !== "committed") {
            throw transitionFailureError(transition, `Recovery reset transaction failed for ${plan.planName}.`);
        }
        const transitionValue = (transition.value || {}) as RecoveryPlanTransitionValue;
        plan.attrs = transitionValue.value as PlanFrontMatter;
        context.worktreeContext = null;
        uiAPI.appendSystemMessage(buildPlanRecoveryUserMessage({ kind: "reset_done" }), false, "RunWield");
        await context.recordRecoveryResult("reset", "metadata_only", { gitState: gitState });
        return { kind: "handled" };
    }
    let recreatedWorktree = false;
    if (hasWorktree) {
        const recreated = await recreateRecoveryWorktree(context);
        if (!recreated) {
            return { kind: "menu" };
        }
        context.worktreeContext = recreated;
        plan.attrs = { ...plan.attrs, status: "ready_for_work" };
        recreatedWorktree = true;
    } else {
        if (!(await confirmBaselineReset(plan.planName, uiAPI))) {
            return { kind: "menu" };
        }
        try {
            await restoreWorktreeTree(projectRoot, plan.attrs.executionBaselineTree as string);
        } catch (error) {
            const message = isGitRepositoryRequiredError(error)
                ? formatGitRequiredMessage(error)
                : error instanceof Error
                  ? error.message
                  : String(error);
            console.error("[RunWield] Baseline reset failed", message);
            uiAPI.appendSystemMessage(planRecoveryMessage("baseline_reset_failed"), true, "RunWield");
            return { kind: "menu" };
        }
    }
    if (!recreatedWorktree) {
        const observed = await observeCheckoutPlan(projectRoot, plan);
        const resetTransition = await runPlanRecoveryEffects({
            projectRoot,
            planName: plan.planName,
            planId: plan.attrs.planId,
            worktreeId: context.worktreeContext?.id,
            expectedRevision: observed.revision,
            action: "reset",
            recover: () => applyObservedPlanEventAndRead(projectRoot, observed, "recovery_reset"),
        });
        if (resetTransition.status !== "committed") {
            throw transitionFailureError(resetTransition, `Recovery reset transaction failed for ${plan.planName}.`);
        }
        const resetTransitionValue = (resetTransition.value || {}) as RecoveryPlanTransitionValue;
        plan.attrs = { ...plan.attrs, ...resetTransitionValue.value, status: "ready_for_work" };
    }
    return await executeRecreatedRecovery(context);
}

async function recreateRecoveryWorktree(context: RecoveryActionContext): Promise<RecoveryWorktreeContext | null> {
    const { projectRoot, plan, uiAPI } = context;
    const worktreeContext = context.worktreeContext;
    try {
        let resumed = await replayManagedWorktreeRecreation(plan);
        if (resumed === "confirmation") {
            if (!(await confirmWorktreeAction(plan.planName, uiAPI, "Delete/recreate"))) return null;
            resumed = await replayManagedWorktreeRecreation(plan, true);
            return resumed && resumed !== "confirmation" && "worktree" in resumed ? resumed.worktree : null;
        }
        if (resumed) return "worktree" in resumed ? resumed.worktree : null;
        const original = await executionRecoveryEvidence.recreation.original({
            planName: plan.planName,
            planId: plan.attrs.planId,
            attemptId: worktreeContext?.id,
        });
        if (original) return await startManagedWorktreeRecreation(context, original);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        uiAPI.appendSystemMessage(
            buildPlanRecoveryUserMessage({ kind: "worktree_cleanup_result", failed: true, detail }),
            true,
            "RunWield",
        );
        return null;
    }
    const recreateBaseRef = getRecordedWorktreeRecreateBase(worktreeContext);
    if (!recreateBaseRef) {
        uiAPI.appendSystemMessage(buildPlanRecoveryUserMessage({ kind: "recreate_base_missing" }), true, "RunWield");
        return null;
    }
    const primaryPlan = await checkoutPlanDocuments.open(projectRoot).load(plan.planName);
    if (!primaryPlan || primaryPlan.attrs.planId !== plan.attrs.planId) {
        uiAPI.appendSystemMessage(
            buildPlanRecoveryUserMessage({
                kind: "worktree_cleanup_result",
                failed: true,
                detail: "The primary checkout does not have the recorded Plan.",
            }),
            true,
            "RunWield",
        );
        return null;
    }
    const displayedRevision = plan.revision;
    const recordedPathExists = await pathExists(worktreeContext?.path);
    const changedPlanMessage = "The selected Plan changed. Reload it before recreating the worktree.";
    if (!recordedPathExists && displayedRevision !== primaryPlan.revision) {
        uiAPI.appendSystemMessage(
            buildPlanRecoveryUserMessage({ kind: "worktree_cleanup_result", failed: true, detail: changedPlanMessage }),
            true,
            "RunWield",
        );
        return null;
    }
    const confirmed = recordedPathExists
        ? await confirmWorktreeAction(plan.planName, uiAPI, "Delete/recreate")
        : await confirmMissingWorktreeRecreate(plan.planName, worktreeContext, uiAPI);
    if (!confirmed) {
        return null;
    }
    const recreateBaseBranch = worktreeContext?.baseBranch;
    let cleanupMessage = "";
    try {
        const planId = plan.attrs.planId;
        if (!planId || !worktreeContext)
            throw new Error("Worktree recreation requires the original Plan and worktree.");
        const originalId =
            worktreeContext.id ||
            createHash("sha256").update(`legacy:${planId}:${worktreeContext.branch}`).digest("hex").slice(0, 16);
        const worktrees = await openHostCheckoutWorktrees(projectRoot);
        const attempt = worktrees.forAttempt(originalId);
        const transition = await runPlanRecoveryEffects({
            projectRoot,
            planName: plan.planName,
            planId: plan.attrs.planId,
            worktreeId: worktreeContext?.id,
            action: "recreate",
            expectedRevision: primaryPlan.revision,
            recover: async ({ beforePlan, markEffect }) => {
                if (!recordedPathExists && beforePlan?.revision !== displayedRevision)
                    throw new Error(changedPlanMessage);
                // A retained execution copy can have a different revision from
                // the primary Plan snapshot that the recovery transaction owns.
                if (recordedPathExists && displayedRevision) {
                    const location = await checkoutPlanLocations.inspect(projectRoot, plan.planName);
                    if (location.plan?.revision !== displayedRevision || location.plan.attrs.planId !== planId)
                        throw new Error(changedPlanMessage);
                }
                let original = await attempt.read();
                if (!original?.planId) {
                    const recovered = await attempt.recover();
                    if (recovered.kind === "recovered" || recovered.kind === "unchanged") original = recovered.worktree;
                    if (recovered.kind === "blocked") throw new Error(recovered.reason);
                }
                if (!original) {
                    const retained = await restoreRetainedCheckout(
                        projectRoot,
                        { ...retainedWorktreeReference(worktreeContext, plan.planName, planId), id: originalId },
                        "active",
                        "recreate",
                    );
                    original = retained.entry;
                }
                if (worktreeContext.baseCommit && worktreeContext.baseCommit !== original.baseCommit)
                    throw new Error("The recorded base commit changed before recreation.");
                const replacementAttemptId = createHash("sha256")
                    .update(`recreate:${original.id}`)
                    .digest("hex")
                    .slice(0, 16);
                const nextWorktree = await attempt.recreate({
                    planId,
                    planName: plan.planName,
                    originalPath: worktreeContext.path || original.path,
                    originalBranch: worktreeContext.branch || original.branch,
                    originalBaseCommit: original.baseCommit,
                    replacementAttemptId,
                    baseCommit: original.baseCommit,
                    baseBranch: recreateBaseBranch,
                });
                if (!nextWorktree.retiredBranch) throw new Error("The replacement checkout has no recorded cleanup.");
                const retained = nextWorktree.retiredBranch === "retained";
                cleanupMessage = retained
                    ? `The worktree was removed. Branch ${original.branch} was kept for manual rescue because its commits are not proven merged.`
                    : "The recorded worktree and branch are gone.";
                await markEffect("recovery_discard_registry_settled", { worktreeId: original.id, retained });
                await markEffect("recovery_recreate_registry_settled", {
                    worktreeId: nextWorktree.id,
                    path: nextWorktree.path,
                    branch: nextWorktree.branch,
                    baseCommit: nextWorktree.baseCommit,
                });
                const attrs = await restoreRecreatedPlanExecution(projectRoot, plan.planName, nextWorktree.id);
                const { publication: _publication, ...worktree } = nextWorktree;
                return { attrs, worktree };
            },
        });
        if (transition.status !== "committed") {
            throw new Error(transition.message || `Recovery recreate transaction failed for ${plan.planName}.`);
        }
        const transitionValue = (transition.value || {}) as RecoveryRecreateTransitionValue;
        plan.attrs = transitionValue.value?.attrs as PlanFrontMatter;
        const recreated = transitionValue.value?.worktree;
        if (!recreated) {
            throw new Error(`Recovery recreate transaction returned no worktree for ${plan.planName}.`);
        }
        if (!recreated.path) throw new Error(`Recreated worktree has no path for ${plan.planName}.`);
        const refreshedPlan = await checkoutPlanDocuments.open(recreated.path).load(plan.planName);
        if (refreshedPlan?.revision) {
            plan.attrs = refreshedPlan.attrs;
            plan.revision = refreshedPlan.revision;
        }
        uiAPI.appendSystemMessage(
            buildPlanRecoveryUserMessage({ kind: "worktree_cleanup_result", detail: cleanupMessage }),
            false,
            "RunWield",
        );
        return {
            id: recreated.id,
            path: recreated.path,
            branch: recreated.branch,
            baseBranch: recreated.baseBranch,
            status: recreated.status,
            baseRef: recreated.baseRef,
            baseCommit: recreated.baseCommit,
            baseTree: recreated.baseTree,
        };
    } catch (error) {
        const message = isGitRepositoryRequiredError(error)
            ? formatGitRequiredMessage(error)
            : error instanceof Error
              ? error.message
              : String(error);
        console.error("[RunWield] Worktree recreation failed", message);
        uiAPI.appendSystemMessage(
            buildPlanRecoveryUserMessage({ kind: "worktree_cleanup_result", failed: true, detail: message }),
            true,
            "RunWield",
        );
        return null;
    }
}

async function startManagedWorktreeRecreation(
    context: RecoveryActionContext,
    original: NonNullable<Awaited<ReturnType<typeof executionRecoveryEvidence.recreation.original>>>,
): Promise<RecoveryWorktreeContext | null> {
    const { plan, worktreeContext, uiAPI } = context;
    const planId = plan.attrs.planId;
    if (
        !planId ||
        !plan.revision ||
        original.path !== worktreeContext?.path ||
        original.branch !== worktreeContext?.branch
    )
        throw new Error("Managed worktree recreation requires the Plan's original attempt and revision.");
    const baseRef = original.baseCommit || original.baseRef;
    if (!baseRef) {
        uiAPI.appendSystemMessage(buildPlanRecoveryUserMessage({ kind: "recreate_base_missing" }), true, "RunWield");
        return null;
    }
    const confirmed = (await pathExists(original.path))
        ? await confirmWorktreeAction(plan.planName, uiAPI, "Delete/recreate")
        : await confirmMissingWorktreeRecreate(plan.planName, worktreeContext, uiAPI);
    if (!confirmed) return null;
    const value = await executionRecoveryEvidence.recreation.start({
        planName: plan.planName,
        planId,
        expectedRevision: plan.revision,
        originalAttemptId: original.id,
        originalPath: original.path,
        originalBranch: original.branch,
        baseRef,
    });
    Object.assign(plan, value.plan);
    if ("kind" in value) return null;
    uiAPI.appendSystemMessage(
        buildPlanRecoveryUserMessage({ kind: "worktree_cleanup_result", detail: value.cleanupMessage }),
        false,
        "RunWield",
    );
    return value.worktree;
}
