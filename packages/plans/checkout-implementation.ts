import { isInValidation } from "./lifecycle.ts";
import { recordPlanEvent } from "./checkout-lifecycle-events.ts";
import { transitionRecovery } from "./transition-recovery.ts";
import { runImplementationCheckpointTransition } from "./checkout-transitions.ts";
import {
    openHostCheckoutWorktrees,
    readCheckoutWorktree,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";
import { checkoutPlanAccess, type PlanAccess } from "./checkout-access.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { checkoutExecutionDocuments } from "./checkout-execution-documents.ts";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import type { PlanFrontMatter } from "./document.ts";
import { acceptsImplementationRevision } from "./implementation-revision.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { currentPackageSelection, withPackageExecutionJournal } from "./project-workflow-scope.ts";
import type { PackageWorkflowInput } from "./store.ts";
import { selectedPackage } from "./lifecycle-metadata.ts";
import { readImportedExecutionPlan } from "./imported-publication.ts";
import { projects } from "@runwield/projects";

/** Identifies the saved execution and its admitted Plan access. */
export interface CheckoutImplementationExecution {
    planName: string;
    triageMeta: Partial<PlanFrontMatter>;
    projectRoot?: string;
    executionCwd?: string;
    executionMode?: "worktree" | "non_git_in_place";
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    nonGitInPlace?: boolean;
    packageAttemptId?: string;
    inPlaceAttemptId?: string;
    packageSelection?: PlanAccess;
    packageInput?: PackageWorkflowInput;
    baselineTree?: string;
}

/** Supplies the saved execution, implementation report, and Plan revisions to check during settlement. */
export interface CheckoutImplementationRequest {
    projectRoot: string;
    planName: string;
    triageMeta?: Partial<PlanFrontMatter>;
    executionContext: CheckoutImplementationExecution | null | undefined;
    expectedPlanId?: string;
    expectedPlanRevision?: string;
    expectedPlanBodyRevision?: string;
    executionReport?: string;
}

type CheckoutImplementationSource = Awaited<ReturnType<typeof observeImplementationAttempt>>;

/** Check the saved Plan, retained input and original checkout under its ordered write locks. */
async function withImplementationAttempt<T>(
    options: CheckoutImplementationRequest,
    complete: (source: CheckoutImplementationSource) => Promise<T>,
): Promise<T> {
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
            () => withImplementationAttempt(options, complete),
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
    return await holdImplementationAttempt(
        planCwd,
        planName,
        executionContext.worktreeId ?? executionContext.inPlaceAttemptId ?? executionContext.packageAttemptId,
        executionContext.packageInput,
        async () => complete(await observeImplementationAttempt({ ...options, executionContext })),
    );
}

async function holdImplementationAttempt<T>(
    cwd: string,
    planName: string,
    attemptId: string | undefined,
    input: PackageWorkflowInput | undefined,
    complete: () => Promise<T>,
): Promise<T> {
    return await withPackageExecutionJournal(() =>
        withOrderedTransitionResources(
            cwd,
            [{ kind: "plan", id: planName }, ...(attemptId ? [{ kind: "attempt" as const, id: attemptId }] : [])],
            async () => {
                const selection = currentPackageSelection();
                if (selection && input) {
                    await projectPlanFiles.forOwner(selection.identity).assertReviewInput(planName, selection, input);
                } else if (selection) {
                    const { identity } = selection;
                    const plan = await selectedPackage(planName);
                    const workflow = plan.metadata.workflow;
                    const original = workflow?.legacyContinuation;
                    if (
                        !attemptId ||
                        original?.attemptId !== attemptId ||
                        !original.controllerTransferred ||
                        workflow?.attempt ||
                        projects.home.isOwner(identity) ||
                        (await readImportedExecutionPlan(identity, plan)).kind !== "frozen"
                    )
                        throw new Error("Implementation retained input is missing.");
                }
                return await complete();
            },
        ),
    );
}

async function observeImplementationAttempt({
    projectRoot,
    planName,
    triageMeta = {},
    executionContext,
    expectedPlanId,
    expectedPlanRevision,
    expectedPlanBodyRevision,
}: CheckoutImplementationRequest & { executionContext: CheckoutImplementationExecution }) {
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
    const planId = boundPlanId || triageMeta.planId || registry?.planId;
    let restoredRevision: string | undefined;
    if (!currentPlan && executionContext.executionMode === "worktree") {
        const baselineTree = registry?.executionBaselineTree ?? executionContext.baselineTree;
        if (!executionContext.executionCwd || !baselineTree) {
            throw new Error(`Cannot complete ${planName}: the missing execution Plan has no recorded baseline source.`);
        }
        if (!planId)
            throw new Error(`Cannot complete ${planName}: the missing execution Plan has no recorded identity.`);
        const restored = await checkoutExecutionDocuments.restore({
            expectedPlanId: planId,
            attempt: executionContext.worktreeId
                ? {
                      projectRoot: executionContext.projectRoot || projectRoot,
                      worktreeId: executionContext.worktreeId,
                  }
                : undefined,
            executionCwd: executionContext.executionCwd,
            planName,
            baselineTree,
        });
        if (restored.kind !== "restored" && restored.kind !== "present") {
            throw new Error(
                `Cannot complete ${planName}: execution Plan ${restored.relativePath} could not be restored from the recorded baseline: ${
                    restored.reason || restored.kind
                }`,
            );
        }
        currentPlan = await checkoutPlanDocuments.open(executionContext.executionCwd).load(planName);
        restoredRevision = restored.restoredRevision;
    }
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
    if (
        !(await acceptsImplementationRevision({
            expectedPlanRevision,
            expectedPlanBodyRevision,
            currentPlan,
            restoredRevision,
        }))
    ) {
        throw new Error("The execution Plan changed since the implementation action was issued.");
    }
    return { currentPlan, planStatus, planId, planCwd, registry };
}

/** Reports the implementation commit and the transition committed during settlement, when available. */
export interface CheckoutImplementationSettlement {
    implementationCommit?: string;
    transitionId?: string;
}

/** Identifies a newly committed checkpoint and its checked Plan and worktree attempt, when present. */
export interface CommittedImplementationCheckpoint {
    transitionId: string;
    planId?: string;
    attemptId?: string;
}

/**
 * Finish the original execution checkpoint before the host observes its committed outcome.
 *
 * @param options - The execution and Plan evidence to settle.
 * @param observeCommit - Called under the attempt locks after a new transition commits.
 * @returns The recorded commit and the newly committed transition ID, when present.
 */
async function settleImplementation(
    options: CheckoutImplementationRequest,
    observeCommit: (commit: CommittedImplementationCheckpoint) => Promise<void>,
): Promise<CheckoutImplementationSettlement> {
    return await withImplementationAttempt(options, async (source) => {
        const settlement = await settleLockedImplementation(options, source);
        if (settlement.transitionId)
            await observeCommit({
                transitionId: settlement.transitionId,
                planId: source.currentPlan.attrs.planId || source.planId,
                attemptId: options.executionContext?.worktreeId,
            });
        return settlement;
    });
}

async function settleLockedImplementation(
    {
        projectRoot,
        planName,
        triageMeta = {},
        executionContext,
        executionReport = undefined,
    }: CheckoutImplementationRequest,
    { currentPlan, planStatus, planId, planCwd, registry }: CheckoutImplementationSource,
): Promise<CheckoutImplementationSettlement> {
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
                await recordPlanEvent({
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
                await recordPlanEvent({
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
    const { implementationCommit } = transition.value.value;
    return { implementationCommit, transitionId: transition.transitionId };
}

export const checkoutImplementation = {
    settle: settleImplementation,
};
