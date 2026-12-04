import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { managedPlanStoreActive, withManagedProjectConnection } from "@runwield/plans/managed-project-connection";
import { currentExecutionRecoveryObservation } from "@runwield/plans/project-plan-files";
import type { ExecutionRecoveryAction } from "@runwield/plans/execution";
import { projects } from "@runwield/projects";
import {
    reopenManagedPlanReview,
    recoverManagedExecution,
    recreateManagedExecution,
    settleRetainedExecutionAbandonment,
} from "./managed.ts";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { type PlanFrontMatter } from "@runwield/plans";
import { updatePlanFrontMatter, writePlanMarkdownWithRevision } from "@runwield/plans/checkout-plan-writes";
import { getStoredPlanPath } from "../plan-store.ts";
import { withPlanLock } from "@runwield/plans/checkout-locks";
import { buildPlanEventUpdates, type PlanStatus } from "@runwield/plans/lifecycle";
import { writeControllerState } from "@runwield/plans/workflow-controller";
import { selectedPackage } from "@runwield/plans/lifecycle-metadata";
import { recoveryPlanSnapshot, runPlanFrontMatterTransition, runReviewReopenTransition } from "./transitions.ts";
import {
    openHostCheckoutWorktrees,
    readCheckoutWorktree,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";

async function observeRecoveryAttempt(
    cwd: string,
    planId: string | undefined,
    attemptId: string,
    action: ExecutionRecoveryAction,
) {
    const identity = currentPackageProject();
    if (!identity || !projects.home.isOwner(identity)) return await readCheckoutWorktree(cwd, attemptId);
    const plan = planId ? await selectedPackage({ planId }) : null;
    const binding = plan?.metadata.workflow?.attempt;
    const observation =
        plan && binding?.attemptId === attemptId
            ? currentExecutionRecoveryObservation(identity, plan, binding, action)
            : null;
    if (!observation) throw new Error("Recovery requires an observation for this Plan attempt and action.");
    return observation.entry;
}

/** Discard execution selection only after its external cleanup has settled. */
export async function detachPlanExecution(
    cwd: string,
    name: string,
    planId?: string,
    controllerRevision?: number,
): Promise<void> {
    if (managedPlanStoreActive()) {
        await recoverManagedExecution(cwd, name, "detach", undefined, undefined, controllerRevision);
        return;
    }
    await writeControllerState(
        cwd,
        { planName: name, planId },
        { executionMode: null, documentWorktreeId: null },
        { expectedRevision: controllerRevision, recovery: null },
    );
    await settleRetainedExecutionAbandonment(cwd, name);
}

export async function resetPlanExecutionMetadata(
    cwd: string,
    name: string,
    mode: "stop" | "clear",
    expectedRevision?: string,
) {
    if (managedPlanStoreActive()) return await recoverManagedExecution(cwd, name, mode, expectedRevision);
    const result = await withPlanLock(cwd, name, async () => {
        const plan = await checkoutPlanDocuments.open(cwd).load(name);
        if (!plan) throw new Error(`Plan not found: ${name}`);
        const updates = buildPlanEventUpdates("recovery_reset", plan.attrs.status, { triageMeta: plan.attrs });
        return await updatePlanFrontMatter(
            cwd,
            name,
            {
                ...updates,
                ...(mode === "stop"
                    ? { executionMode: null, worktreeId: null }
                    : {
                          executionBaselineTree: null,
                          worktreeId: null,
                          worktreePath: null,
                          worktreeBranch: null,
                          worktreeBaseBranch: null,
                          worktreeStatus: null,
                      }),
            },
            plan.attrs,
            { expectedRevision: expectedRevision ?? plan.revision },
        );
    });
    await settleRetainedExecutionAbandonment(cwd, name);
    return result;
}

export async function refreshPlanExecutionReference(
    cwd: string,
    name: string,
    attemptId: string,
    expectedRevision?: string,
): Promise<PlanFrontMatter> {
    if (managedPlanStoreActive())
        return await recoverManagedExecution(cwd, name, "refresh", expectedRevision, attemptId);
    const plan = await checkoutPlanDocuments.open(cwd).load(name);
    if (!plan) throw new Error(`Plan not found: ${name}`);
    if (plan.attrs.status === "validated" || plan.attrs.worktreeId) return plan.attrs;
    const entry = await observeRecoveryAttempt(cwd, plan.attrs.planId, attemptId, "refresh");
    if (
        entry
            ? entry.planName !== name || entry.planId !== plan.attrs.planId
            : (
                  await (
                      await import("./recovery-source.ts")
                  ).resolveRecoveryWorktree(cwd, { planName: name, attrs: plan.attrs })
              )?.id !== attemptId
    )
        throw new Error("Recovered execution no longer belongs to this Plan.");
    const result = await runPlanFrontMatterTransition({
        projectRoot: cwd,
        planName: name,
        operation: "recovery_metadata_refresh",
        updates: { worktreeId: attemptId },
        expectedRevision,
    });
    if (result.status !== "committed")
        throw new Error(result.message || `Recovery metadata transition failed for ${name}.`);
    return result.value as PlanFrontMatter;
}

export async function reopenPlanReview(
    cwd: string,
    name: string,
    attemptId: string,
    status: PlanStatus,
    expectedRevision?: string,
) {
    if (managedPlanStoreActive()) return await reopenManagedPlanReview(cwd, name, attemptId, expectedRevision);
    const result = await runReviewReopenTransition({
        projectRoot: cwd,
        planName: name,
        worktreeId: attemptId,
        expectedRevision,
        reopen: async ({ beforePlan, markEffect }) => {
            if (!beforePlan) throw new Error(`Plan not found: ${name}`);
            const updates = buildPlanEventUpdates("review_reopened", status, { triageMeta: beforePlan.attrs });
            const attrs = await updatePlanFrontMatter(cwd, name, updates, beforePlan.attrs, {
                expectedRevision: beforePlan.revision,
            });
            await markEffect("plan_event_recorded", { planName: name, event: "review_reopened" });
            return attrs;
        },
    });
    if (result.status !== "committed")
        throw new Error(result.message || `Review reopen transition failed for ${name}.`);
}

export interface ManagedExecutionRecreationContext {
    planId: string;
    originalAttemptId: string;
    operationId: string;
    expectedRevision: string;
}

/** Restore the owner-captured document into the freshly registered execution attempt. */
export async function restoreRecreatedPlanExecution(
    cwd: string,
    name: string,
    attemptId: string,
    managed?: ManagedExecutionRecreationContext,
) {
    if (managedPlanStoreActive()) {
        if (!managed) throw new Error("Recreation requires the saved host recovery operation.");
        return await recreateManagedExecution(cwd, attemptId, managed);
    }
    const source = projects.home.current()
        ? await checkoutPlanDocuments.open(cwd).load(name)
        : recoveryPlanSnapshot(name);
    if (!source) throw new Error("The recovery transaction has no retained Plan source.");
    const attempt = await observeRecoveryAttempt(cwd, source.attrs.planId, attemptId, "recreate");
    if (!attempt || attempt.planName !== name || attempt.planId !== source.attrs.planId)
        throw new Error("Recreated execution identity changed.");
    if (!currentPackageProject()) {
        const path = getStoredPlanPath(attempt.path, name);
        const current = await checkoutPlanDocuments.open(attempt.path).load(name);
        if (current?.attrs.planId && current.attrs.planId !== source.attrs.planId)
            throw new Error("The recreated checkout contains a different Plan.");
        await mkdir(dirname(path), { recursive: true });
        await writePlanMarkdownWithRevision(path, source.markdown, current?.revision);
    }
    const ownerCwd = projects.home.current() ? cwd : attempt.path;
    const current = await checkoutPlanDocuments.open(ownerCwd).load(name);
    if (!current) throw new Error(`Recreated execution Plan is missing: ${name}`);
    const updates = buildPlanEventUpdates("recovery_reset", source.attrs.status, {
        triageMeta: source.attrs,
        worktreeId: attempt.id,
        worktreePath: attempt.path,
        worktreeBranch: attempt.branch,
        worktreeBaseBranch: attempt.baseBranch,
        worktreeStatus: "active",
        executionBaselineTree: attempt.baseTree,
    });
    return await updatePlanFrontMatter(
        ownerCwd,
        name,
        { ...updates, worktreeBaseCommit: attempt.baseCommit },
        current.attrs,
        { expectedRevision: current.revision },
    );
}

/** Keep the user-accepted document authoritative before its execution checkout is discarded. */
export async function retainUserVerifiedPlan(
    cwd: string,
    name: string,
    expectedRevision: string,
    attemptId?: string,
): Promise<void> {
    if (managedPlanStoreActive()) {
        return await withManagedProjectConnection(async () => {
            const accepted = await checkoutPlanDocuments.open(cwd).load(name);
            if (!accepted || accepted.attrs.status !== "user_verified" || accepted.revision !== expectedRevision)
                throw new Error("The accepted Plan changed. Reload it.");
            if (attemptId) {
                const attempt = await readCheckoutWorktree(cwd, attemptId);
                if (!attempt || attempt.planName !== name || attempt.planId !== accepted.attrs.planId)
                    throw new Error("Accepted Plan execution identity changed.");
                await (await openHostCheckoutWorktrees(cwd)).forAttempt(attemptId).recordOutcome({
                    planId: requireWorktreePlanId(accepted.attrs.planId),
                    status: "abandoned",
                    userVerifiedRevision: expectedRevision,
                });
            }
            await recoverManagedExecution(cwd, name, "user-verified", expectedRevision, attemptId);
            return;
        });
    }
    const { runRecoveryTransition } = await import("./transitions.ts");

    const root = projects.checkout.primaryRoot(cwd);
    const location = projects.home.current()
        ? { documentRoot: cwd, plan: await checkoutPlanDocuments.open(cwd).load(name) }
        : await checkoutPlanLocations.resolve(cwd, name);
    const accepted = location.plan;
    if (!accepted || accepted.attrs.status !== "user_verified" || accepted.revision !== expectedRevision)
        throw new Error("The accepted Plan changed. Reload it.");
    if (!currentPackageProject() && location.documentRoot !== root) {
        await withPlanLock(location.documentRoot, name, async () => {
            const current = await checkoutPlanDocuments.open(location.documentRoot).load(name);
            if (!current || current.revision !== expectedRevision)
                throw new Error("The accepted Plan changed. Reload it.");
            await withPlanLock(root, name, async () => {
                const primary = await checkoutPlanDocuments.open(root).load(name);
                if (primary && primary.attrs.planId !== accepted.attrs.planId)
                    throw new Error("The primary checkout contains a different Plan. Nothing was overwritten.");
                await writePlanMarkdownWithRevision(
                    primary?.path || getStoredPlanPath(root, name),
                    accepted.markdown,
                    primary?.revision,
                );
            });
        });
    }
    const result = await runRecoveryTransition({
        projectRoot: root,
        planName: name,
        planId: accepted.attrs.planId,
        worktreeId: attemptId,
        action: "recover",
        recover: async ({ markEffect }) => {
            const attempt = attemptId
                ? await observeRecoveryAttempt(root, accepted.attrs.planId, attemptId, "user-verified")
                : null;
            if (attempt) {
                if (attempt.planName !== name || attempt.planId !== accepted.attrs.planId)
                    throw new Error("Accepted Plan execution identity changed.");
                if (!projects.home.current())
                    await (await openHostCheckoutWorktrees(root)).forAttempt(attempt.id).recordOutcome({
                        planId: requireWorktreePlanId(accepted.attrs.planId),
                        status: "abandoned",
                        userVerifiedRevision: expectedRevision,
                    });
            }
            await writeControllerState(
                root,
                { planName: name, planId: accepted.attrs.planId },
                {
                    documentWorktreeId: null,
                    executionMode: null,
                    validationCheckpoint: null,
                },
                {
                    recovery:
                        !attempt && accepted.attrs.worktreeId
                            ? {
                                  worktreeId: accepted.attrs.worktreeId,
                                  worktreePath: accepted.attrs.worktreePath,
                                  worktreeBranch: accepted.attrs.worktreeBranch,
                                  worktreeBaseBranch: accepted.attrs.worktreeBaseBranch,
                                  worktreeStatus: "abandoned",
                              }
                            : null,
                },
            );
            await markEffect("user_verified_primary_selected", {
                path: currentPackageProject() ? accepted.path : getStoredPlanPath(root, name),
            });
        },
    });
    if (result.status !== "committed") throw new Error(result.message || "User Verification handoff is incomplete.");
}

export async function clearPlanRecoveryAfterCleanup(cwd: string, name: string, planId?: string): Promise<void> {
    if (managedPlanStoreActive()) {
        await recoverManagedExecution(cwd, name, "clear-recovery");
        return;
    }
    await writeControllerState(cwd, { planName: name, planId }, {}, { recovery: null });
}
