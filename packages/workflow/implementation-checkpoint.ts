import { checkoutImplementation, type CheckoutImplementationSource } from "@runwield/plans/checkout-implementation";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { WorkflowTaskCompletionHost } from "./events.ts";

import { openHostCheckoutWorktrees, requireWorktreePlanId } from "@runwield/project-runtime/retained-worktrees";
import { isInValidation } from "@runwield/plans/lifecycle";
import { applyWorkflowPlanEvent } from "../../src/plan-store/project-lifecycle.ts";
import { recordWorkflowOutcome } from "../../src/shared/workflow/outcome-observations.ts";
import type { OutcomeSession } from "./host-contract.ts";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { runImplementationCheckpointTransition } from "../../src/plan-store/index.ts";

/** Identify the managed Session that owns implementation. */
export interface ImplementationCompletionHost extends WorkflowTaskCompletionHost {
    getManagedMetadata(): OutcomeSession | null;
}

/** Supplies the captured execution context and revision checks used to checkpoint a completion report. */
export interface FinalizePlanImplementationOptions {
    projectRoot: string;
    planName: string;
    triageMeta?: ActiveExecutionWorkflow["triageMeta"];
    executionContext: ActiveExecutionWorkflow | null | undefined;
    executionReport?: string;
    expectedPlanId?: string;
    expectedPlanRevision?: string;
    expectedPlanBodyRevision?: string;
    hostedSession?: ImplementationCompletionHost;
}

/** Reports the implementation commit when the completed attempt has one on record. */
export interface PlanImplementationResult {
    implementationCommit?: string;
}

/**
 * Settle execution-worktree changes and registry state before accepting
 * implementation completion, including retry after its Plan Event. This
 * boundary must not depend on volatile Hosted Session state being retained.
 *
 * @param {FinalizePlanImplementationOptions} options
 * @returns {Promise<{ implementationCommit?: string }>}
 */
export async function finalizePlanImplementation(
    options: FinalizePlanImplementationOptions,
): Promise<PlanImplementationResult> {
    return await checkoutImplementation.withAttempt(options, (source) => finalizeLockedImplementation(options, source));
}

async function finalizeLockedImplementation(
    {
        projectRoot,
        planName,
        triageMeta = {},
        executionContext,
        executionReport = undefined,
        hostedSession = undefined,
    }: FinalizePlanImplementationOptions,
    { currentPlan, planStatus, planId, planCwd, registry }: CheckoutImplementationSource,
) {
    if (!executionContext) throw new Error(`Cannot complete ${planName}: durable execution context is missing.`);
    const completed =
        planStatus === "implemented" &&
        (registry?.status === "completed" ||
            executionContext.executionMode === "non_git_in_place" ||
            executionContext.nonGitInPlace);
    const savedReceipt = registry?.implementationCommit ? { implementationCommit: registry.implementationCommit } : {};
    // The registry/document already settled the report. Only continue a journal whose final write was interrupted.
    const journalPending =
        completed &&
        (await transitionRecovery.list(planCwd)).some(
            (record) => record.operation === "implementation_checkpoint" && record.planName === planName,
        );
    if (
        (completed && !journalPending) ||
        (planStatus !== "implemented" &&
            (isInValidation(planStatus) || planStatus === "verified" || planStatus === "user_verified"))
    ) {
        return savedReceipt;
    }
    if (planStatus && !["in_progress", "ready_for_work", "implemented"].includes(planStatus)) {
        throw new Error(
            `Cannot complete ${planName}: Plan status is "${planStatus}", expected "in_progress" or "ready_for_work".`,
        );
    }
    const transition = await runImplementationCheckpointTransition({
        projectRoot: planCwd,
        planName,
        planId,
        worktreeId: executionContext.worktreeId,
        expectedRevision: currentPlan?.revision,
        resumeInterrupted: planStatus === "implemented",
        checkpoint: async ({ markEffect }) => {
            if (completed) return savedReceipt;
            let implementationCommit: string | undefined;
            if (
                executionContext.executionMode !== "worktree" &&
                executionContext.executionMode !== "non_git_in_place" &&
                executionContext.nonGitInPlace !== true
            ) {
                throw new Error(`Cannot complete ${planName}: execution mode is missing or unknown.`);
            }
            if (planStatus === "ready_for_work") {
                await applyWorkflowPlanEvent({
                    cwd: planCwd,
                    planName,
                    event: "execution_started",
                    currentStatus: "ready_for_work",
                    details: {
                        triageMeta,
                        nonGitInPlace: executionContext.nonGitInPlace === true,
                        executionMode: executionContext.executionMode,
                        executionBaselineTree: executionContext.baselineTree,
                        worktreeId: executionContext.worktreeId,
                        worktreePath: executionContext.executionCwd,
                        worktreeBranch: executionContext.worktreeBranch,
                        worktreeBaseBranch: executionContext.worktreeBaseBranch,
                        worktreeStatus: executionContext.executionMode === "worktree" ? "active" : undefined,
                    },
                });
            }
            if (planStatus !== "implemented") {
                await applyWorkflowPlanEvent({
                    cwd: planCwd,
                    planName,
                    event: "implementation_finished",
                    currentStatus: "in_progress",
                    details: {
                        triageMeta,
                        nonGitInPlace: executionContext.nonGitInPlace === true,
                        executionMode: executionContext.executionMode,
                        executionBaselineTree: executionContext.baselineTree,
                        worktreeId: executionContext.worktreeId,
                        worktreePath: executionContext.executionCwd,
                        worktreeBranch: executionContext.worktreeBranch,
                        worktreeBaseBranch: executionContext.worktreeBaseBranch,
                        executionReport,
                    },
                });
            }
            if (executionContext.executionMode === "worktree") {
                if (!executionContext.executionCwd || !executionContext.worktreeBranch || !registry) {
                    throw new Error(
                        `Cannot complete ${planName}: worktree execution context is missing its path or branch.`,
                    );
                }
                const checkout = await openHostCheckoutWorktrees(executionContext.projectRoot || projectRoot);
                const attempt = checkout.forAttempt(registry.id);
                const stablePlanId = requireWorktreePlanId(planId ?? registry.planId ?? currentPlan.attrs.planId);
                if (!registry.planId) await attempt.recover();
                const checkpoint = await attempt.checkpoint({
                    phase: "implementation",
                    planId: stablePlanId,
                    planDescription: typeof triageMeta.summary === "string" ? triageMeta.summary : undefined,
                });
                implementationCommit = checkpoint.commit;
                await attempt.recordOutcome({ planId: stablePlanId, status: "completed", implementationCommit });
                await markEffect("implementation_checkpoint_settled", {
                    implementationCommit,
                    worktreeId: executionContext.worktreeId,
                    worktreeBranch: executionContext.worktreeBranch,
                });
            }
            return implementationCommit ? { implementationCommit } : {};
        },
    });
    if (transition.status !== "committed") {
        throw new Error(transition.message || `Implementation checkpoint did not commit for ${planName}.`);
    }
    const transitionValue = transition.value as { value?: PlanImplementationResult };
    const implementationCommit = transitionValue?.value?.implementationCommit;
    await recordWorkflowOutcome(projectRoot, {
        category: "execution",
        event: "implementation_finished",
        operationId: transition.transitionId,
        transitionId: transition.transitionId,
        attemptId: executionContext.worktreeId,
        planName,
        outcome: "succeeded",
        session: hostedSession?.getManagedMetadata(),
    });
    return implementationCommit ? { implementationCommit } : {};
}
