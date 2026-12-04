import {
    validateExecutionRecoveryEvidence,
    type ExecutionRecoveryEvidence,
    type ExecutionRecoveryRequest,
    type ManagedExecutionIdentity,
    type NonGitExecutionEvidence,
} from "./execution.ts";
import {
    executionRecoveryJournal,
    type ManagedRecreateJournal,
    type ManagedRecreationPlan,
    type RecordedReplacement,
} from "./execution-recovery-journal.ts";
import {
    recoveryCheckoutEvidence,
    type VerifiedReplacementCheckout,
} from "@runwield/project-runtime/recovery-checkout-evidence";
import { isNonterminalWorktreeStatus } from "@runwield/project-runtime/registry-inspection";
import { validateWorktreeRecreation } from "@runwield/project-runtime/retained-worktree-git";
import {
    inspectCheckoutWorktrees,
    openHostCheckoutWorktrees,
    readCheckoutWorktree,
} from "@runwield/project-runtime/retained-worktrees";
import { lstat } from "node:fs/promises";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import { managedPlanClient, mutateManagedPlan, readManagedExecution, readManagedPlan } from "./managed-plan-client.ts";
import {
    managedExecutionRoot,
    managedPlanStoreActive,
    withManagedProjectConnection,
} from "./managed-project-connection.ts";
import type { WorktreeSnapshot } from "@runwield/project-runtime";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { projects } from "@runwield/projects";

/** The Plan revision and original checkout confirmed before recreating a managed worktree. */
export interface StartManagedRecreation extends ManagedRecreationPlan {
    originalAttemptId: string;
    expectedRevision: string;
    originalPath: string;
    originalBranch: string;
    baseRef: string;
}

/** The Plan and its original attempt displayed before confirming a managed recreation. */
export interface InspectManagedRecreationOriginal {
    planName: string;
    planId?: string;
    attemptId?: string;
}

/** The Plan to resume and whether the user has confirmed discarding a checkout that still exists. */
export interface ResumeManagedRecreation extends ManagedRecreationPlan {
    mayDiscardOriginal?: boolean;
}

/** Verified replacement checkout and the canonical Plan returned by its authenticated owner. */
export interface ManagedRecreateResult {
    worktree: VerifiedReplacementCheckout;
    plan: LoadedPlan;
    cleanupMessage: string;
}

/** A replayed acknowledgement retired local journals and left the current Plan available to load. */
export interface ManagedRecreationCleanup {
    kind: "cleanup";
    plan: LoadedPlan;
}

/** The accepted host observation including the full replacement checkout snapshot. */
export interface ExecutionRecreationEvidence extends ExecutionRecoveryEvidence {
    entry: VerifiedReplacementCheckout;
}

function executionIdentity(cwd: string): ManagedExecutionIdentity {
    const owner = projects.checkout.inspect(cwd);
    if (owner.kind !== "existing") throw new Error("The execution Project identity is unavailable.");
    return {
        projectId: owner.identity.projectId,
        repositoryId: owner.identity.repositoryId,
        personalOwner: owner.identity.personalOwner.identity,
    };
}

function matchesOwner(cwd: string, request: ManagedExecutionIdentity): boolean {
    const identity = executionIdentity(cwd);
    return (
        identity.projectId === request.projectId &&
        identity.repositoryId === request.repositoryId &&
        identity.personalOwner === request.personalOwner
    );
}

async function proveOriginalDiscard(cwd: string, journal: ManagedRecreateJournal, retained: boolean): Promise<void> {
    await recoveryCheckoutEvidence.proveRecreationDiscard(
        cwd,
        journal.original,
        {
            attemptId: journal.intent.replacementAttemptId,
            baseCommit: journal.intent.baseCommit,
            baseBranch: journal.intent.baseBranch,
        },
        retained,
    );
}

async function inspectReplacement(
    cwd: string,
    request: ExecutionRecoveryRequest,
): Promise<ExecutionRecreationEvidence> {
    const replacement = await executionRecoveryJournal.readReplacement(cwd, request);
    return await proveReplacement(cwd, request, replacement);
}

async function proveReplacement(
    cwd: string,
    request: ExecutionRecoveryRequest,
    { journal, retained, path, branch }: RecordedReplacement,
): Promise<ExecutionRecreationEvidence> {
    await proveOriginalDiscard(cwd, journal, retained);
    const entry = await recoveryCheckoutEvidence.proveReplacement(cwd, {
        id: journal.intent.replacementAttemptId,
        planId: journal.planId,
        original: journal.original,
        path,
        branch,
        baseCommit: journal.intent.baseCommit,
        baseBranch: journal.intent.baseBranch,
    });
    const evidence = { request, entry, transitionId: journal.operationId, observedAt: new Date().toISOString() };
    validateExecutionRecoveryEvidence(request, evidence);
    return evidence;
}

async function inspectAttempt(cwd: string, request: ExecutionRecoveryRequest): Promise<ExecutionRecoveryEvidence> {
    const entry = await readCheckoutWorktree(cwd, request.attemptId);
    if (entry) {
        if (
            entry.planId !== request.planId ||
            entry.planName !== request.planName ||
            (request.purpose === "abandoned"
                ? entry.status !== "abandoned"
                : !isNonterminalWorktreeStatus(entry.status))
        )
            throw new Error("Execution recovery registry does not prove the requested state.");
        const { publication: _publication, ...recovery } = entry;
        return { request, entry: recovery, observedAt: new Date().toISOString() };
    }
    if (request.purpose !== "abandoned") throw new Error("Original execution registry is unavailable.");
    const retirement = await executionRecoveryJournal.readRetirement(cwd, request);
    await recoveryCheckoutEvidence.proveRetired(cwd, retirement.entry, false);
    return {
        request,
        entry: retirement.entry,
        transitionId: retirement.operationId,
        observedAt: new Date().toISOString(),
    };
}

/** Observe the requested state on the pinned execution host and validate the reply before returning it. */
async function inspect(cwd: string, request: ExecutionRecoveryRequest): Promise<ExecutionRecoveryEvidence> {
    if (!matchesOwner(cwd, request)) throw new Error("Execution recovery owner changed.");
    if (request.recreate) return await inspectReplacement(cwd, request);
    const evidence = await inspectAttempt(cwd, request);
    validateExecutionRecoveryEvidence(request, evidence);
    return evidence;
}

/** Prove the pinned directory is an ordinary non-Git Project and return its execution mode. */
async function inspectNonGit(cwd: string, request: ManagedExecutionIdentity): Promise<NonGitExecutionEvidence> {
    if (!matchesOwner(cwd, request)) throw new Error("Non-Git recovery belongs to another execution owner.");
    await recoveryCheckoutEvidence.proveNonGit(cwd);
    return { identity: request, executionMode: "non_git_in_place" };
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

async function assertOriginalReservation(
    cwd: string,
    scope: ManagedRecreationPlan,
    attemptId: string,
    revision: string,
) {
    const plan = await readManagedPlan(cwd, scope.planName);
    const reserved = await readManagedExecution(cwd, scope.planId);
    if (plan?.attrs.planId !== scope.planId || plan.revision !== revision || reserved?.attemptId !== attemptId)
        throw new Error("The Plan or its original reservation changed during worktree recreation.");
}

function recreationCommand(journal: ManagedRecreateJournal) {
    return {
        kind: "recover-execution" as const,
        operationId: journal.operationId,
        planId: journal.planId,
        expectedRevision: journal.expectedRevision,
        attemptId: journal.original.id,
        replacementAttemptId: journal.intent.replacementAttemptId,
        action: "recreate" as const,
        controllerRevision: null,
    };
}

async function replayAcknowledgedRecreation(
    cwd: string,
    journal: ManagedRecreateJournal,
    acknowledgedRevision?: string,
): Promise<LoadedPlan | null> {
    const { planId, operationId, original } = journal;
    const owner = await managedPlanClient(cwd, true);
    const { result: saved } = await owner.execute({ kind: "reconcile", operationId, planId });
    if (!("status" in saved) || saved.operationId !== operationId)
        throw new Error("The Plan owner returned another worktree recreation receipt.");
    if (saved.status !== "completed") return null;
    if (!saved.revision || (acknowledgedRevision && acknowledgedRevision !== saved.revision))
        throw new Error("The Plan owner did not preserve the original worktree recreation receipt.");
    const { result: replayed } = await owner.execute(recreationCommand(journal));
    if (
        !("status" in replayed) ||
        replayed.status !== "completed" ||
        replayed.operationId !== operationId ||
        replayed.revision !== saved.revision
    )
        throw new Error("The Plan owner did not replay the same worktree recreation receipt.");
    const plan = await readManagedPlan(cwd, original.planName);
    const reservation = await readManagedExecution(cwd, planId);
    if (plan?.attrs.planId !== planId || reservation?.attemptId === original.id)
        throw new Error("The Plan owner did not preserve the acknowledged replacement.");
    return plan;
}

async function continueRecreation(
    cwd: string,
    journal: ManagedRecreateJournal,
    mayDiscardOriginal: boolean,
): Promise<ManagedRecreateResult | ManagedRecreationCleanup | "confirmation"> {
    const { original, intent, planId, operationId, expectedRevision, effects } = journal;
    const planName = original.planName;
    const scope = { planName, planId };
    const superseded = await executionRecoveryJournal.verifySuperseded(cwd, journal);
    if (effects.settled) {
        const plan = await replayAcknowledgedRecreation(cwd, journal);
        if (plan) {
            await executionRecoveryJournal.retireRecreation(cwd, journal, superseded);
            return { kind: "cleanup", plan };
        }
        if (journal.committed) throw new Error("The Plan owner has no completed receipt for this worktree recreation.");
    }
    const savedDisposition = effects.discarded?.retained ?? effects.branchRetained;
    if (savedDisposition !== undefined) await proveOriginalDiscard(cwd, journal, savedDisposition);
    let cleanupMessage = "";
    if (!effects.settled) {
        await assertOriginalReservation(cwd, scope, original.id, expectedRevision);
        const worktrees = await openHostCheckoutWorktrees(cwd);
        const attempt = worktrees.forAttempt(original.id);
        const prior = await attempt.read();
        if (
            !prior ||
            prior.planId !== planId ||
            prior.planName !== planName ||
            prior.path !== original.path ||
            prior.branch !== original.branch ||
            prior.baseCommit !== original.baseCommit
        )
            throw new Error("The original execution registry changed during worktree recreation.");
        const originalExists = await originalPathExists(original.path);
        if (originalExists && (effects.pathRemoved || prior.status === "abandoned"))
            throw new Error("The original checkout appeared after the recorded discard began.");
        if (originalExists && !mayDiscardOriginal) return "confirmation";
        if (!effects.prepared)
            await executionRecoveryJournal.addRecreationEffect(cwd, journal, "recovery_recreate_prepared", {
                worktreeId: original.id,
            });
        if (effects.created)
            await recoveryCheckoutEvidence.proveReplacement(cwd, {
                ...effects.created,
                id: intent.replacementAttemptId,
                planId,
                original,
                baseBranch: intent.baseBranch,
            });
        const replacement = await attempt.recreate({
            planId,
            planName,
            originalPath: original.path,
            originalBranch: original.branch,
            originalBaseCommit: prior.baseCommit,
            replacementAttemptId: intent.replacementAttemptId,
            baseCommit: intent.baseCommit,
            baseBranch: intent.baseBranch,
        });
        if (!replacement.retiredBranch) throw new Error("The replacement checkout has no recorded cleanup.");
        const retained = replacement.retiredBranch === "retained";
        if (savedDisposition !== undefined && savedDisposition !== retained)
            throw new Error("The saved worktree discard does not match the original execution.");
        if (!effects.discarded) {
            if (!effects.pathRemoved && effects.branchRetained === undefined)
                await executionRecoveryJournal.addRecreationEffect(cwd, journal, "recovery_discard_path_removed", {
                    worktreeId: original.id,
                });
            if (effects.branchRetained === undefined)
                await executionRecoveryJournal.addRecreationEffect(
                    cwd,
                    journal,
                    retained ? "recovery_discard_retained" : "recovery_discard_complete",
                    { worktreeId: original.id },
                );
            await executionRecoveryJournal.addRecreationEffect(cwd, journal, "recovery_discard_registry_settled", {
                worktreeId: original.id,
                retained,
            });
        }
        cleanupMessage = retained
            ? `The worktree was removed. Branch ${original.branch} was kept for manual rescue because its commits are not proven merged.`
            : "The recorded worktree and branch are gone.";
        const proof = {
            worktreeId: replacement.id,
            path: replacement.path,
            branch: replacement.branch,
            baseCommit: replacement.baseCommit,
        };
        if (!effects.created)
            await executionRecoveryJournal.addRecreationEffect(
                cwd,
                journal,
                "recovery_recreate_git_worktree_created",
                proof,
            );
        await executionRecoveryJournal.addRecreationEffect(cwd, journal, "recovery_recreate_registry_settled", proof);
    }

    const request: ExecutionRecoveryRequest = {
        ...executionIdentity(cwd),
        ...scope,
        attemptId: original.id,
        purpose: "active",
        recreate: { operationId, expectedRevision, replacementAttemptId: intent.replacementAttemptId },
    };
    const { entry: worktree } = await inspectReplacement(cwd, request);
    const acknowledged = await mutateManagedPlan(cwd, recreationCommand(journal));
    const plan = await readManagedPlan(cwd, planName);
    const reservation = await readManagedExecution(cwd, planId);
    if (
        plan?.attrs.planId !== planId ||
        plan.attrs.status !== "ready_for_work" ||
        plan.revision !== acknowledged.revision ||
        reservation?.attemptId !== worktree.id
    ) {
        // Another client can advance the Plan after the owner commits and before our reads arrive.
        const current = await replayAcknowledgedRecreation(cwd, journal, acknowledged.revision);
        if (!current) throw new Error("The Plan owner did not acknowledge the same replacement reservation.");
        await executionRecoveryJournal.retireRecreation(cwd, journal, superseded);
        return { kind: "cleanup", plan: current };
    }
    await executionRecoveryJournal.retireRecreation(cwd, journal, superseded);
    return { worktree, plan, cleanupMessage };
}

/** Read the pinned original checkout for confirmation when a managed Plan store is active. */
async function inspectRecreationOriginal(request: InspectManagedRecreationOriginal): Promise<WorktreeSnapshot | null> {
    if (!managedPlanStoreActive()) return null;
    const { planId, planName, attemptId } = request;
    if (!planId || !attemptId) throw new Error("Managed worktree recreation requires the Plan's original attempt.");
    const original = await inspectCheckoutWorktrees(managedExecutionRoot())?.forAttempt(attemptId).read();
    if (!original || original.planId !== planId || original.planName !== planName || original.status === "abandoned")
        throw new Error("The original execution is not registered to this Plan.");
    return original;
}

/** Start a confirmed managed recreation on the pinned host, including Plan settlement and journal retirement. */
async function startRecreation(
    request: StartManagedRecreation,
): Promise<ManagedRecreateResult | ManagedRecreationCleanup> {
    return await withManagedProjectConnection(async () => {
        const cwd = managedExecutionRoot();
        const { planName, planId, expectedRevision, originalAttemptId } = request;
        return await withOrderedTransitionResources(
            cwd,
            executionRecoveryJournal.recreationResources(planName, originalAttemptId),
            async () => {
                await assertOriginalReservation(cwd, request, originalAttemptId, expectedRevision);
                const registered = await readCheckoutWorktree(cwd, originalAttemptId);
                if (
                    registered?.planId !== planId ||
                    registered.planName !== planName ||
                    registered.path !== request.originalPath ||
                    registered.branch !== request.originalBranch ||
                    !isNonterminalWorktreeStatus(registered.status)
                )
                    throw new Error("The original execution is not registered to this Plan.");
                const baseCommit = await validateWorktreeRecreation({ projectRoot: cwd, ...request });
                const { publication: _publication, ...original } = registered;
                const journal = await executionRecoveryJournal.createRecreation(cwd, {
                    scope: request,
                    expectedRevision,
                    original,
                    intent: {
                        originalAttemptId,
                        replacementAttemptId: crypto.randomUUID().slice(0, 8),
                        baseCommit,
                        baseBranch: original.baseBranch,
                    },
                });
                const result = await continueRecreation(cwd, journal, true);
                if (result === "confirmation")
                    throw new Error("The confirmed recreation did not return a replacement checkout.");
                return result;
            },
        );
    });
}

/** Resume a saved operation using its original IDs and the Plan owner's authenticated settlement receipt. */
async function resumeRecreation(
    request: ResumeManagedRecreation,
): Promise<ManagedRecreateResult | ManagedRecreationCleanup | "confirmation" | null> {
    if (!managedPlanStoreActive()) return null;
    return await withManagedProjectConnection(async () => {
        const cwd = managedExecutionRoot();
        const pending = await executionRecoveryJournal.findRecreation(cwd, request);
        if (!pending) return null;
        return await withOrderedTransitionResources(
            cwd,
            executionRecoveryJournal.recreationResources(request.planName, pending.original.id),
            async () => {
                const locked = await executionRecoveryJournal.findRecreation(cwd, request);
                if (!locked) return null;
                if (
                    locked.operationId !== pending.operationId ||
                    locked.original.id !== pending.original.id ||
                    locked.original.path !== pending.original.path ||
                    locked.original.branch !== pending.original.branch ||
                    locked.original.baseCommit !== pending.original.baseCommit ||
                    locked.expectedRevision !== pending.expectedRevision ||
                    locked.intent.replacementAttemptId !== pending.intent.replacementAttemptId ||
                    locked.intent.baseBranch !== pending.intent.baseBranch ||
                    locked.intent.baseCommit !== pending.intent.baseCommit
                )
                    throw new Error("Managed worktree recreation journal changed.");
                return await continueRecreation(cwd, locked, request.mayDiscardOriginal ?? false);
            },
        );
    });
}

/** Observe execution recovery and settle confirmed managed recreations through the Plan owner. */
export const executionRecoveryEvidence = {
    inspect,
    inspectNonGit,
    recreation: {
        original: inspectRecreationOriginal,
        start: startRecreation,
        resume: resumeRecreation,
    },
};
