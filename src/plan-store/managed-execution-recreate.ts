import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { lstat } from "node:fs/promises";
import { projects } from "@runwield/projects";
import { managedPlanStoreActive, managedExecutionRoot } from "@runwield/plans/managed-project-connection";

import { readManagedExecution } from "@runwield/plans/managed-plan-client";

import { restoreRecreatedPlanExecution } from "./recovery.ts";
import { getTransitionJournalDir } from "@runwield/plans/transition-journal";
import { replayManagedRecreateTransition, runRecoveryTransition } from "./transitions.ts";
import { assertManagedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { inspectCheckoutWorktrees, openHostCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import type { WorktreeSnapshot } from "@runwield/project-runtime";
import { validateWorktreeRecreation } from "@runwield/project-runtime/retained-worktree-git";
import {
    inspectExecutionRecoveryEvidence,
    managedRecreateJournal,
    readHostRecreationJournal,
    type ManagedRecreateIntent,
    type ManagedRecreateJournal,
    type MarkManagedRecreateEffect,
    type RecoveryJournal,
} from "../shared/workflow/execution-recovery-proof.ts";

export interface ManagedRecreateResult {
    worktree: Omit<WorktreeSnapshot, "publication">;
    cleanupMessage: string;
}

async function originalPathExists(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

async function completeManagedRecreation(
    projectRoot: string,
    journal: ManagedRecreateJournal,
    effects: NonNullable<RecoveryJournal["completedEffects"]>,
    markEffect: MarkManagedRecreateEffect,
    mayDiscardOriginal: boolean,
): Promise<ManagedRecreateResult | "confirmation"> {
    const { original, intent, planId, operationId, expectedRevision } = journal;
    const planName = original.planName;
    const effectProof = (name: string) => effects.find((effect) => effect.effect === name)?.proof;
    const handoff = effectProof("recovery_recreate_registry_settled");
    const worktrees = await openHostCheckoutWorktrees(projectRoot);
    let replacement = await worktrees.forAttempt(intent.replacementAttemptId).read();
    let cleanupMessage = "";
    if (!handoff) {
        const current = await checkoutPlanDocuments.open(projectRoot).load(planName);
        const execution = await readManagedExecution(projectRoot, planId);
        if (
            current?.attrs.planId !== planId ||
            current.revision !== expectedRevision ||
            execution?.attemptId !== original.id
        )
            throw new Error("The Plan or its original reservation changed during worktree recreation.");

        const prior = await worktrees.forAttempt(original.id).read();
        if (!prior) throw new Error("The original execution registry changed during worktree recreation.");
        const originalExists = await originalPathExists(original.path);
        if (originalExists && (effectProof("recovery_discard_path_removed") || prior.status === "abandoned"))
            throw new Error("The original checkout appeared after the recorded discard began.");
        if (originalExists && !mayDiscardOriginal) return "confirmation";
        if (!effects.some((effect) => effect.effect === "recovery_recreate_prepared"))
            await markEffect("recovery_recreate_prepared", { worktreeId: original.id });

        const result = await worktrees.forAttempt(original.id).recreate({
            planId,
            planName,
            originalPath: original.path,
            originalBranch: original.branch,
            originalBaseCommit: original.baseCommit || prior.baseCommit,
            replacementAttemptId: intent.replacementAttemptId,
            baseCommit: intent.baseCommit,
            baseBranch: intent.baseBranch,
        });
        replacement = result;
        if (!result.retiredBranch) throw new Error("The replacement checkout has no recorded cleanup.");
        const retained = result.retiredBranch === "retained";
        const discarded = effectProof("recovery_discard_registry_settled");
        if (discarded && (discarded.worktreeId !== original.id || discarded.retained !== retained))
            throw new Error("The saved worktree discard does not match the original execution.");
        if (!discarded) {
            await markEffect("recovery_discard_path_removed", { worktreeId: original.id });
            await markEffect(retained ? "recovery_discard_retained" : "recovery_discard_complete", {
                worktreeId: original.id,
            });
            await markEffect("recovery_discard_registry_settled", { worktreeId: original.id, retained });
        }
        cleanupMessage = retained
            ? `The worktree was removed. Branch ${original.branch} was kept for manual rescue because its commits are not proven merged.`
            : "The recorded worktree and branch are gone.";
        const created = effectProof("recovery_recreate_git_worktree_created");
        if (
            created &&
            (created.worktreeId !== replacement.id ||
                created.path !== replacement.path ||
                created.branch !== replacement.branch ||
                created.baseCommit !== replacement.baseCommit)
        )
            throw new Error("The replacement checkout changed after its creation was recorded.");
        const proof = {
            worktreeId: replacement.id,
            path: replacement.path,
            branch: replacement.branch,
            baseCommit: replacement.baseCommit,
        };
        if (!created) await markEffect("recovery_recreate_git_worktree_created", proof);
        await markEffect("recovery_recreate_registry_settled", proof);
    }

    if (!replacement) throw new Error("The replacement execution registry is missing.");
    const worktree = worktrees.forAttempt(replacement.id);
    const verifiedReplacement = await worktree.read();
    if (!verifiedReplacement) throw new Error("The replacement execution registry is missing.");
    const owner = projects.checkout.inspect(projectRoot);
    if (owner.kind !== "existing") throw new Error("The execution Project identity is unavailable.");
    await inspectExecutionRecoveryEvidence(projectRoot, {
        projectId: owner.identity.projectId,
        repositoryId: owner.identity.repositoryId,
        personalOwner: owner.identity.personalOwner.identity,
        planId,
        planName,
        attemptId: original.id,
        purpose: "active",
        recreate: { operationId, expectedRevision, replacementAttemptId: replacement.id },
    });
    await restoreRecreatedPlanExecution(projectRoot, planName, replacement.id, {
        planId,
        originalAttemptId: original.id,
        operationId,
        expectedRevision,
    });
    const { publication: _publication, ...recreated } = verifiedReplacement;
    return { worktree: recreated, cleanupMessage };
}

/** Replay one saved managed recreation against the reserved Plan. */
export async function replayManagedWorktreeRecreation(
    planName: string,
    planId: string | undefined,
    mayDiscardOriginal = false,
): Promise<ManagedRecreateResult | "confirmation" | null> {
    if (!managedPlanStoreActive() || !planId) return null;
    const hostRoot = managedExecutionRoot();
    const records = (await transitionRecovery.list(hostRoot)).filter(
        (record): record is typeof record & RecoveryJournal =>
            record.operation === "recovery_recreate" &&
            typeof record.transitionId === "string" &&
            typeof record.state === "string" &&
            record.planName === planName &&
            Boolean(record.intendedPostconditions?.managedRecreation),
    );
    if (!records.length) return null;
    if (records.length !== 1) throw new Error("Several host recreation journals claim this Plan.");
    const journal = managedRecreateJournal(records[0], planName, planId);
    return await replayManagedRecreateTransition(
        hostRoot,
        planName,
        journal.operationId,
        journal.intent,
        async (record, markEffect) => {
            const value = await completeManagedRecreation(
                hostRoot,
                managedRecreateJournal(record, planName, journal.planId),
                record.completedEffects!,
                markEffect,
                mayDiscardOriginal,
            );
            return { value, complete: value !== "confirmation" };
        },
    );
}

/** Read the registered original from the pinned execution host before prompting for cleanup. */
export async function readManagedRecreationOriginal(
    planName: string,
    planId: string | undefined,
    attemptId: string | undefined,
): Promise<WorktreeSnapshot | null> {
    if (!managedPlanStoreActive()) return null;
    if (!planId || !attemptId) throw new Error("Managed worktree recreation requires the Plan's original attempt.");
    const original = await inspectCheckoutWorktrees(managedExecutionRoot())?.forAttempt(attemptId).read();
    if (!original || original.planId !== planId || original.planName !== planName || original.status === "abandoned")
        throw new Error("The original execution is not registered to this Plan.");
    return original;
}

/** Read the Plan and the replacement reservation confirmed by its canonical owner. */
export async function readManagedRecreatedPlan(planName: string, planId: string | undefined, attemptId: string) {
    const hostRoot = managedExecutionRoot();
    const current = await checkoutPlanDocuments.open(hostRoot).load(planName);
    if (
        !current ||
        !planId ||
        current.attrs.planId !== planId ||
        current.attrs.status !== "ready_for_work" ||
        (await readManagedExecution(hostRoot, planId))?.attemptId !== attemptId
    )
        throw new Error("The Plan owner did not return the replacement execution.");
    return current;
}

/** Begin a recreation after the user has confirmed cleanup of the original checkout. */
export async function recreateManagedWorktree(
    planName: string,
    planId: string,
    expectedRevision: string,
    original: WorktreeSnapshot,
    baseRef: string,
): Promise<ManagedRecreateResult> {
    const hostRoot = managedExecutionRoot();
    const owner = projects.checkout.inspect(hostRoot);
    if (owner.kind !== "existing") throw new Error("The execution Project identity is unavailable.");
    await assertManagedRuntimePath(getTransitionJournalDir(hostRoot), owner.identity.executionAccountHome);
    const baseCommit = await validateWorktreeRecreation({ projectRoot: hostRoot, planName, planId, baseRef });
    const intent: ManagedRecreateIntent = {
        originalAttemptId: original.id,
        replacementAttemptId: crypto.randomUUID().slice(0, 8),
        baseCommit,
        baseBranch: original.baseBranch,
    };
    const transition = await runRecoveryTransition({
        projectRoot: hostRoot,
        planName,
        planId,
        worktreeId: original.id,
        expectedRevision,
        action: "recreate",
        managedRecreation: intent,
        recover: async ({ transitionId, beforePlan, markEffect }) => {
            if (!beforePlan?.revision || beforePlan.attrs.planId !== planId)
                throw new Error("The recreation source Plan changed.");
            const record = await readHostRecreationJournal(hostRoot, transitionId);
            return await completeManagedRecreation(
                hostRoot,
                managedRecreateJournal(record, planName, planId),
                record.completedEffects!,
                markEffect,
                true,
            );
        },
    });
    if (transition.status !== "committed")
        throw new Error(transition.message || "Worktree recreation did not settle.", { cause: transition.cause });
    const { value } = transition.value as { value: ManagedRecreateResult };
    return value;
}
