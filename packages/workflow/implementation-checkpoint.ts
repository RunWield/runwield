import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { WorkflowTaskCompletionHost } from "./events.ts";
import { withPlanImplementationCompletion } from "../../src/plan-store/index.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { getPlanRevisionForText } from "@runwield/plans/format";

import {
    openHostCheckoutWorktrees,
    readCheckoutWorktree,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";
import { isInValidation } from "@runwield/plans/lifecycle";
import { applyWorkflowPlanEvent } from "../../src/plan-store/project-lifecycle.ts";
import { restoreExecutionPlanFromBaseline } from "../../src/plan-store/index.ts";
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
    const { executionContext, projectRoot, planName, expectedPlanId } = options;
    if (
        executionContext &&
        (executionContext.planName !== planName ||
            (expectedPlanId &&
                executionContext.triageMeta.planId &&
                executionContext.triageMeta.planId !== expectedPlanId))
    )
        throw new Error("Completion report belongs to a different Plan.");
    if (executionContext?.packageSelection && !checkoutPlanAccess.capture()) {
        const selection = executionContext.packageSelection;
        return await checkoutPlanAccess.resumeAttempt(
            projectRoot,
            selection,
            executionContext.packageAttemptId || executionContext.worktreeId,
            () => finalizePlanImplementation(options),
        );
    }
    if (!executionContext) {
        throw new Error(`Cannot complete ${planName}: durable execution context is missing.`);
    }
    if (!executionContext.worktreeId && !executionContext.packageAttemptId && !executionContext.inPlaceAttemptId)
        throw new Error("The saved report cannot be matched to its original execution.");
    const planCwd =
        executionContext.executionMode === "worktree" && executionContext.executionCwd
            ? executionContext.executionCwd
            : projectRoot;
    return await withPlanImplementationCompletion(
        planCwd,
        planName,
        executionContext.worktreeId ?? executionContext.inPlaceAttemptId,
        executionContext.packageInput,
        () => finalizeLockedImplementation(options),
    );
}

async function finalizeLockedImplementation({
    projectRoot,
    planName,
    triageMeta = {},
    executionContext,
    executionReport = undefined,
    expectedPlanId,
    expectedPlanRevision,
    expectedPlanBodyRevision,
    hostedSession = undefined,
}: FinalizePlanImplementationOptions) {
    if (!executionContext) {
        throw new Error(`Cannot complete ${planName}: durable execution context is missing.`);
    }

    const boundPlanId = expectedPlanId || executionContext.triageMeta.planId;
    if (executionContext.packageAttemptId && checkoutPlanAccess.hasCanonicalAccess()) {
        const retained = await checkoutPlanAccess.captureExecutionContext(planName);
        if (retained?.packageAttemptId !== executionContext.packageAttemptId)
            throw new Error("The recorded execution attempt changed.");
    }
    const registry = executionContext.worktreeId
        ? await readCheckoutWorktree(executionContext.projectRoot || projectRoot, executionContext.worktreeId)
        : null;
    if (
        executionContext.worktreeId &&
        (registry?.id !== executionContext.worktreeId ||
            registry.planName !== planName ||
            registry.status === "planning" ||
            registry.status === "abandoned" ||
            registry.path !== executionContext.executionCwd ||
            registry.branch !== executionContext.worktreeBranch ||
            (boundPlanId && registry.planId !== boundPlanId))
    )
        throw new Error("The recorded execution attempt changed.");
    const planCwd =
        executionContext.executionMode === "worktree" && executionContext.executionCwd
            ? executionContext.executionCwd
            : projectRoot;
    let currentPlan = await (async () => {
        try {
            return await checkoutPlanDocuments.open(planCwd).load(planName);
        } catch {
            return null;
        }
    })();
    let restoredMissingPlan = false;
    if (!currentPlan && executionContext.executionMode === "worktree") {
        if (!executionContext.executionCwd || !executionContext.baselineTree) {
            throw new Error(`Cannot complete ${planName}: the missing execution Plan has no recorded baseline source.`);
        }
        const restored = await restoreExecutionPlanFromBaseline({
            executionCwd: executionContext.executionCwd,
            planName,
            baselineTree: executionContext.baselineTree,
        });
        if (restored.kind !== "restored" && restored.kind !== "present") {
            throw new Error(
                `Cannot complete ${planName}: execution Plan ${restored.relativePath} could not be restored from the recorded baseline: ${
                    restored.reason || restored.kind
                }`,
            );
        }
        currentPlan = await checkoutPlanDocuments.open(executionContext.executionCwd).load(planName);
        restoredMissingPlan = true;
    }
    const planId = boundPlanId || triageMeta.planId;
    if (!currentPlan) throw new Error(`Cannot complete ${planName}: execution Plan is missing.`);
    const recoverableLegacyIdentity =
        !currentPlan.attrs.planId &&
        currentPlan.hasFrontMatter &&
        currentPlan.attrs.status === "ready_for_work" &&
        registry?.planId === planId;
    if (planId && currentPlan.attrs.planId !== planId && !recoverableLegacyIdentity) {
        throw new Error(
            `Cannot complete ${planName}: execution Plan identity is ${
                currentPlan.attrs.planId || "missing"
            }, expected ${planId}.`,
        );
    }
    if (
        executionContext.inPlaceAttemptId &&
        (checkoutPlanAccess.hasCanonicalAccess() ||
            currentPlan.attrs.executionMode !== "non_git_in_place" ||
            (currentPlan.attrs.inPlaceAttemptId ?? currentPlan.attrs.retainedReviewExecution?.attemptId) !==
                executionContext.inPlaceAttemptId)
    )
        throw new Error("The recorded execution attempt changed.");
    const planStatus = currentPlan?.attrs?.status;
    // Attached binds completion to the issued document. Check under the same
    // ordered locks as restoration, lifecycle writes, checkpoint, and registry settlement.
    if (expectedPlanRevision && currentPlan.revision !== expectedPlanRevision) {
        const sameBody =
            expectedPlanBodyRevision && (await getPlanRevisionForText(currentPlan.body)) === expectedPlanBodyRevision;
        if (!(sameBody && (planStatus === "implemented" || restoredMissingPlan))) {
            throw new Error("The execution Plan changed since the implementation action was issued.");
        }
    }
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
