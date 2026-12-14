import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { withPlanLock } from "./checkout-locks.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { updatePlanFrontMatter } from "./checkout-plan-writes.ts";

/** Read the execution worktrees associated with checkout Plans. */
export {
    readControllerWorktree as readPlanExecution,
    listControllerDocumentWorktrees as listPlanExecutionDocuments,
} from "./workflow-controller.ts";

/** A Plan whose workflow has established that execution is in place outside Git. */
export interface RestoreNonGitExecutionBinding {
    /** The Project directory where execution takes place. */
    projectRoot: string;
    planName: string;
    /** The Plan revision observed when checking the execution context. */
    expectedRevision: string;
}

/** The selected execution checkout and its previously verified registry attempt. */
export interface ReconcileWorktreeExecutionBinding {
    executionCwd: string;
    planName: string;
    worktreeId: string;
}

/** The repair made and the execution mode observed on the loaded Plan. */
export interface WorktreeExecutionBindingRepair {
    /** Whether Plans replaced the Plan ID with the registry's ID. */
    identityRepaired: boolean;
    /** Whether the loaded Plan lacked worktree mode. False when the Plan is absent. */
    legacyExecutionMode: boolean;
}

/** Repair durable Plan execution bindings under the workflow authority and Plan lock. */
export interface CheckoutExecutionBindings {
    /**
     * Record non-Git execution and clear obsolete delivery evidence and the validated commit.
     * Reject a stale revision.
     */
    restoreNonGit(request: RestoreNonGitExecutionBinding): Promise<void>;
    /**
     * Re-read the recorded attempt and reject missing or mismatched registry evidence for a loaded Plan.
     * Update a diverged Plan ID and restore a missing attempt ID. At validated status, leave the attempt ID alone.
     * An absent Plan is a no-op and returns both flags false.
     */
    reconcileWorktree(request: ReconcileWorktreeExecutionBinding): Promise<WorktreeExecutionBindingRepair>;
}

async function restoreNonGit({
    projectRoot,
    planName,
    expectedRevision,
}: RestoreNonGitExecutionBinding): Promise<void> {
    await checkoutPlanAccess.withWorkflow(projectRoot, planName, () =>
        withPlanLock(projectRoot, planName, async () => {
            await updatePlanFrontMatter(
                projectRoot,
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

async function reconcileWorktree({
    executionCwd,
    planName,
    worktreeId,
}: ReconcileWorktreeExecutionBinding): Promise<WorktreeExecutionBindingRepair> {
    return await checkoutPlanAccess.withWorkflow(executionCwd, planName, () =>
        withPlanLock(executionCwd, planName, async () => {
            const plan = await checkoutPlanDocuments.open(executionCwd).load(planName);
            if (!plan) return { identityRepaired: false, legacyExecutionMode: false };
            const attempt = await readCheckoutWorktree(executionCwd, worktreeId);
            if (!attempt || attempt.planName !== planName) throw new Error("Recorded execution identity changed.");
            const identityRepaired = Boolean(attempt.planId && plan.attrs.planId !== attempt.planId);
            const missingAttempt = plan.attrs.status !== "validated" && !plan.attrs.worktreeId;
            if (identityRepaired || missingAttempt)
                await updatePlanFrontMatter(
                    executionCwd,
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

/** The checkout Plan owner's checked writes for execution binding recovery. */
export const checkoutExecutionBindings: CheckoutExecutionBindings = { restoreNonGit, reconcileWorktree };
