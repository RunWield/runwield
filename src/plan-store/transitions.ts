import { isRetainedSequenceJournal, reconcileRetainedSequenceJournal } from "@runwield/plans/sequence-review";
import { restoreOwnPlanWrite } from "@runwield/plans/checkout-rollback";
import {
    transitionResourceKey,
    withOrderedTransitionResources,
    type TransitionResource,
} from "@runwield/plans/checkout-locks";
import {} from "@runwield/plans/checkout-markdown";
import {
    activeTransitionIds,
    withActiveTransition,
    planFileActions,
    unresolvedTransitionMessage,
    unresolvedTransitionActions,
    planAction,
    planEffectsAreSettled,
    compensateSequenceMetadata,
    enteredTransitionJournalDir,
    enteredTransitionJournalPath,
    getTransitionJournalPath,
    interruptedSequenceApprovals,
    listTransitionRecoveryRecords as readTransitionRecoveryRecords,
    metadataOnlyJournalVerdict,
    reconcilePackageJournal,
    runSequenceReviewTransition as runPackageSequenceReviewTransition,
    removeJournal,
    retireCommittedTransition,
    settleAcceptedSequenceReceipt,
    withPackageTransitionJournal,
    writeJournal,
    type TransitionJournalEffect,
    type TransitionJournalRecord,
} from "@runwield/plans/transition-journal";
import { inspectLocalHomeStore, withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import { currentPackageSelection, currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { loadPlan, loadPlanStrict, inspectPlanStrict } from "./queries.ts";
import { withLocalPlanWorkflow } from "./access.ts";
import { packageWorkflowLocks } from "@runwield/plans/lifecycle-metadata";
import { type PlanPackageMetadata } from "@runwield/plans/package-storage";
import { mkdir as fsMkdir, readFile as fsReadFile } from "node:fs/promises";
/**
 * @module shared/workflow/state-transition
 * Transaction boundary helpers for Plan Lifecycle mutations.
 */

import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import {
    pickControllerState,
    type WorkflowControllerState,
    WORKTREE_CONTEXT_FIELDS,
} from "@runwield/plans/controller-state";
import { withControllerWriteTracking, writeControllerState } from "@runwield/plans/workflow-controller";
import { getKnownFrontMatterRevision } from "@runwield/plans/store-format";
import { parsePlanFrontMatter } from "@runwield/plans/format";
import {
    getPlanDocumentRoot,
    loadArchivedPlan,
    updatePlanFrontMatter,
    writePlanMarkdownWithRevision,
} from "../plan-store.ts";
import { withPlanLock } from "@runwield/plans/checkout-locks";
import { atomicWriteTextFile } from "@runwield/resources/fs";
import { SharedPlanLockError } from "@runwield/plans/collaboration-lock";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { recordWorkflowOutcome } from "../shared/workflow/outcome-observations.ts";
import { resolveWorkflowPlanLocation } from "./location.ts";
import type {
    ManagedRecreateIntent,
    MarkManagedRecreateEffect,
    RecoveryJournal,
} from "../shared/workflow/execution-recovery-proof.ts";
import { projects } from "@runwield/projects";
import { assertManagedRuntimePath } from "../shared/project-runtime-managed.ts";

export interface TransitionRecoveryAction {
    label: string;
    description: string;
    command?: string;
}

export interface TransitionResult {
    status: "committed" | "rolled_back" | "needs_recovery" | "blocked";
    transitionId: string;
    operation: string;
    value?: unknown;
    message?: string;
    recoveryActions?: TransitionRecoveryAction[];
    /**
     * The error that ended the transition, unchanged.
     *
     * Turning a failure into a result must not flatten it to a string. Callers
     * classify typed failures — a merge conflict carries the worktree to repair in
     * and the kind of conflict it was — and reducing that to `message` silently
     * downgrades their recovery to a generic one. Present only on `rolled_back` and
     * `needs_recovery`, where something actually threw.
     */
    cause?: unknown;
}

/**
 * A resource as it appears when read back from a journal file, where nothing is
 * yet proven to match {@link TransitionResource}.
 */
interface JournaledResource {
    kind?: unknown;
    id?: unknown;
}

/** Canonical Plan snapshot handed to transition callbacks. */
type PlanSnapshot = Awaited<ReturnType<typeof loadPlan>>;
/** Return unresolved transition journal records for diagnostics. */
export async function listTransitionRecoveryRecords(
    projectRoot: string,
    options: { diagnostic?: boolean; planName?: string } = {},
) {
    const records = await readTransitionRecoveryRecords(projectRoot, options);
    const { planName } = options;
    if (planName === undefined) return records;
    return records.filter((record) => transitionJournalNamesPlan(record, planName));
}

/** Record a durably-completed external effect in the transition journal. */
type MarkEffect = (effect: string, proof?: Record<string, unknown>) => Promise<void>;

/** Register a compensating action run only if the transition rolls back. */
type RegisterRollback = (label: string, run: () => Promise<void>) => void;

/** Context for callbacks that only read canonical Plan state. */
interface BaseTransitionContext {
    transitionId: string;
    beforePlan: PlanSnapshot;
}

/** Context for callbacks that perform journaled external effects. */
interface EffectTransitionContext extends BaseTransitionContext {
    markEffect: MarkEffect;
}

/** Context for callbacks that may also register compensating rollbacks. */
interface RollbackTransitionContext extends EffectTransitionContext {
    registerRollback: RegisterRollback;
}

/** Fields every semantic transition entry point accepts. */
interface TransitionOptionsBase {
    projectRoot: string;
    planName: string;
    planId?: string;
    worktreeId?: string;
    targetRef?: string;
    expectedRevision?: string;
}

interface RecoveryPlanSource {
    planName: string;
    snapshot: PlanSnapshot;
}

function managedRecreatePending(record: Partial<RecoveryJournal>): boolean {
    return record.operation === "recovery_recreate" && Boolean(record.intendedPostconditions?.managedRecreation);
}
const activeRecoveryPlanSource = new AsyncLocalStorage<RecoveryPlanSource>();
export function recoveryPlanSnapshot(planName: string): PlanSnapshot {
    const source = activeRecoveryPlanSource.getStore();
    if (!source || source.planName !== planName)
        throw new Error("Plan recreation requires its admitted recovery transaction.");
    return source.snapshot;
}

function compactError(value: unknown): string {
    return value instanceof Error ? value.message : String(value);
}

/**
 * Whether a resource key identifies something a stalled transition can still own.
 *
 * The catalog is a lock-ordering device, not a claim: almost every composite
 * operation takes it, so treating it as ownership makes one unresolved journal
 * block validation, publication, and archive for every Plan in the project — a
 * project-wide outage caused by a single stranded Plan. Ownership is the Plan
 * itself, the exact attempt, and the target ref, which are the resources whose
 * state a half-finished transition can actually have left uncertain.
 */
function isOwnershipResourceKey(key: string): boolean {
    return !key.startsWith("catalog:");
}

function ownershipResourceKeys(resources: TransitionResource[]): Set<string> {
    return new Set(resources.map(transitionResourceKey).filter(isOwnershipResourceKey));
}

function withTrackedPlanLock<T>(projectRoot: string, planName: string, run: () => Promise<T>): Promise<T> {
    return withControllerWriteTracking(() => withPlanLock(projectRoot, planName, run));
}

/**
 * Decide whether an expected Plan revision is still a usable precondition.
 *
 * RunWield owns Plan Front Matter; the user owns the body and may edit it with any
 * tool, at any time, without telling RunWield. A whole-file revision token goes
 * stale for both reasons at once, and only one of them is a conflict: another
 * writer changed the metadata this operation is about to change. Rejecting a
 * lifecycle action because someone rewrote a paragraph of prose would make the
 * body RunWield's property, which it is not.
 *
 * Body-only drift is proven, never assumed: the expected token's Front Matter
 * block must be known to this process and byte-identical to what is on disk now.
 * An unknown token (a different process, a restart) falls back to strict
 * whole-file comparison.
 */
function classifyPlanPrecondition(
    expectedRevision: string,
    beforePlan: PlanSnapshot,
): {
    stale: boolean;
    bodyOnlyDrift: boolean;
} {
    if (!beforePlan) return { stale: true, bodyOnlyDrift: false };
    if (beforePlan.revision === expectedRevision) return { stale: false, bodyOnlyDrift: false };
    const expectedFrontMatterRevision = getKnownFrontMatterRevision(expectedRevision);
    const bodyOnlyDrift = Boolean(
        expectedFrontMatterRevision &&
        beforePlan.frontMatterRevision &&
        expectedFrontMatterRevision === beforePlan.frontMatterRevision,
    );
    return { stale: !bodyOnlyDrift, bodyOnlyDrift };
}

/** One compensating action's outcome, as recorded during failure handling. */
interface RollbackResult {
    label: string;
    status: "rolled_back" | "failed";
    error?: string;
}

/** A durable effect the transition marked as completed before it failed. */
interface CompletedEffect {
    effect: string;
    proof?: Record<string, unknown>;
    completedAt: string;
}

/**
 * Decide whether a failed transition provably left nothing behind.
 *
 * The journal is a blocking record: while one exists, every later transition on
 * the same resources refuses to run. That is the right behavior for a genuinely
 * uncertain repository, and the wrong behavior for a failure that never got far
 * enough to change anything — a disallowed Plan Event, a stale review decision,
 * a failed precondition. Those must stay retryable.
 *
 * "Provably clean" therefore requires positive evidence, never an assumption:
 * the Plan file is byte-identical to what was read under the lock, no
 * irreversible effect was marked, and every marked effect was undone by a
 * compensation that itself succeeded.
 */
function classifyTransitionFailure({
    planSettled,
    completedEffects,
    rollbackResults,
    irreversibleEffects,
}: {
    planSettled: boolean;
    completedEffects: CompletedEffect[];
    rollbackResults: RollbackResult[];
    irreversibleEffects: string[];
}): { provablyClean: boolean; reason?: string } {
    const completedEffectNames = new Set(completedEffects.map((effect) => effect.effect));
    const irreversible = irreversibleEffects.filter((effect) => completedEffectNames.has(effect));
    if (irreversible.length > 0) {
        return { provablyClean: false, reason: `irreversible_effect:${irreversible.join(",")}` };
    }
    const failedRollback = rollbackResults.find((result) => result.status === "failed");
    if (failedRollback) {
        return { provablyClean: false, reason: `rollback_failed:${failedRollback.label}` };
    }
    // Effects were marked but nothing was registered to undo them, so their
    // external state (Git refs, worktrees, registry rows) is unaccounted for.
    if (completedEffects.length > 0 && rollbackResults.length === 0) {
        return { provablyClean: false, reason: "effects_without_compensation" };
    }
    // Checked last because, unlike the conditions above, this one is repairable:
    // the caller can undo a Plan write it can prove it made and ask again.
    if (!planSettled) return { provablyClean: false, reason: "plan_bytes_changed" };
    return { provablyClean: true };
}

/**
 * Run a semantic lifecycle transition across ordered resources with a durable
 * recovery journal. This is the boundary for operations that include Plan,
 * registry, Git/worktree, and target-ref effects.
 */
async function runSemanticTransition<T>({
    projectRoot,
    planName,
    operation,
    worktreeId,
    resources,
    apply,
    expectedRevision,
    recoveryActions,
    postconditions = {},
    expectedEffects = [],
    verify,
    irreversibleEffects = [],
    supersedesUnresolved = false,
    supersedesOperations = [],
}: TransitionOptionsBase & {
    operation: string;
    resources: TransitionResource[];
    apply: (ctx: RollbackTransitionContext & { expectedRevision?: string }) => Promise<T>;
    recoveryActions?: TransitionRecoveryAction[];
    postconditions?: Record<string, unknown>;
    /**
     * Effects the transition refuses to commit without.
     *
     * Only ever effects the caller marks. Listing an effect this wrapper marks
     * itself asserts that the wrapper called its own function, which is not a
     * postcondition — it reads like proof while guaranteeing nothing.
     */
    expectedEffects?: string[];
    verify?: (value: T) => Promise<Record<string, unknown> | void>;
    /**
     * Effects that cannot be compensated once marked (a moved target ref).
     * Marking one forces `needs_recovery` even if every rollback succeeded.
     */
    irreversibleEffects?: string[];
    /**
     * Set by operations whose purpose is to resolve an uncertain repository
     * (Plan Recovery). They must run despite an unresolved journal on their
     * own resources, otherwise the only recovery path is blocked by the very
     * record it exists to clear, and the Plan is stranded for good.
     */
    supersedesUnresolved?: boolean;
    /** Resume only named operations; unrelated uncertainty still blocks. */
    supersedesOperations?: string[];
}): Promise<TransitionResult> {
    const transitionId = crypto.randomUUID();
    const completedEffects: Array<{ effect: string; proof?: Record<string, unknown>; completedAt: string }> = [];
    const rollbackActions: Array<{ label: string; run: () => Promise<void> }> = [];
    // Before-facts are recorded once, at prepare, and every later state carries them.
    // Each write replaces the whole record, so a state change used to erase them — and a
    // record with no before-revision can never be proven settled, which permanently
    // strands its Plan. That is exactly what a cancelled execution start produced: state
    // "applying", no effects, nothing to compare, no way back.
    let journaledBeforeFacts: Record<string, unknown> | undefined;
    const writeState = async (state: string, extra: Record<string, unknown> = {}) => {
        if (extra.beforeFacts && typeof extra.beforeFacts === "object") {
            journaledBeforeFacts = extra.beforeFacts as Record<string, unknown>;
        }
        await writeJournal(projectRoot, transitionId, {
            version: 1,
            transitionId,
            operation,
            planName,
            resources,
            state,
            intendedPostconditions: postconditions,
            completedEffects,
            ...(journaledBeforeFacts ? { beforeFacts: journaledBeforeFacts } : {}),
            updatedAt: new Date().toISOString(),
            ...extra,
        });
    };
    const markEffect: MarkEffect = async (effect, proof) => {
        completedEffects.push({ effect, ...(proof ? { proof } : {}), completedAt: new Date().toISOString() });
        await writeState("applying");
    };
    const registerRollback: RegisterRollback = (label, run) => {
        rollbackActions.push({ label, run });
    };
    const actions = recoveryActions || planAction(planName);
    return await withActiveTransition(
        transitionId,
        async () =>
            await withOrderedTransitionResources(projectRoot, resources, async () => {
                const strictBefore = await loadPlanStrict(projectRoot, planName);
                // A Plan file RunWield cannot read is a blocked precondition, not a
                // partial transition: nothing has been applied yet, so there is
                // nothing to recover. Journaling it would leave a record no evidence
                // can ever close — the journal carries no before-revision to compare
                // — and that record would block every later operation on this Plan
                // even after the file is fixed. `wld plans doctor` reports the file
                // itself, which is the actual problem to solve.
                if (strictBefore.kind !== "loaded" && strictBefore.kind !== "not_found") {
                    const message =
                        strictBefore.kind === "malformed"
                            ? strictBefore.error.message
                            : "message" in strictBefore
                              ? strictBefore.message
                              : "error" in strictBefore
                                ? strictBefore.error.message
                                : `Plan not found: ${planName}`;
                    return {
                        status: "blocked",
                        transitionId,
                        operation,
                        message,
                        recoveryActions: planFileActions(planName, strictBefore.path),
                    };
                }
                const beforePlan =
                    strictBefore.kind === "loaded"
                        ? {
                              path: strictBefore.path,
                              markdown: strictBefore.markdown,
                              attrs: strictBefore.attrs,
                              controllerRevision: strictBefore.controllerRevision,
                              body: strictBefore.body,
                              revision: strictBefore.revision,
                              frontMatterRevision: strictBefore.frontMatterRevision,
                          }
                        : null;
                const existingRecoveryRecords = await listTransitionRecoveryRecords(projectRoot);
                const resourceKeys = ownershipResourceKeys(resources);
                const conflictsWithThisTransition = (record: TransitionJournalRecord) => {
                    if (
                        record.transitionId === transitionId ||
                        activeTransitionIds().has(String(record.transitionId || ""))
                    )
                        return false;
                    if (record.planName === planName) return true;
                    if (!Array.isArray(record.resources)) return false;
                    return record.resources.some((resource: unknown) => {
                        if (!resource || typeof resource !== "object") return false;
                        const { kind, id } = resource as JournaledResource;
                        if (typeof kind !== "string") return false;
                        const key = `${kind}:${typeof id === "string" ? id : ""}`;
                        return isOwnershipResourceKey(key) && resourceKeys.has(key);
                    });
                };
                const canSupersede = (record: TransitionJournalRecord) =>
                    !managedRecreatePending(record) &&
                    (supersedesUnresolved ||
                        (record.planName === planName &&
                            typeof record.operation === "string" &&
                            supersedesOperations.includes(record.operation)));
                const conflictingRecoveryRecord = existingRecoveryRecords.find(
                    (record) => conflictsWithThisTransition(record) && !canSupersede(record),
                );
                if (conflictingRecoveryRecord) {
                    return {
                        status: "blocked",
                        transitionId,
                        operation,
                        message: unresolvedTransitionMessage(conflictingRecoveryRecord, operation, planName),
                        recoveryActions: unresolvedTransitionActions(planName),
                    };
                }
                const supersededRecords = existingRecoveryRecords.filter(
                    (record) => conflictsWithThisTransition(record) && canSupersede(record),
                );
                if (expectedRevision !== undefined) {
                    const precondition = classifyPlanPrecondition(expectedRevision, beforePlan);
                    if (precondition.stale) {
                        const message = beforePlan
                            ? `${planName} changed after this operation read it, so RunWield stopped instead of overwriting the newer Plan metadata.`
                            : `${planName} is missing, so this operation has nothing to update.`;
                        // Stale/precondition mismatches are typed caller outcomes, not partial lifecycle effects.
                        // Do not durably journal them: recovery scans treat any remaining journal as unresolved work.
                        return { status: "blocked", transitionId, operation, message, recoveryActions: actions };
                    }
                }
                const attemptBeforeFacts = await Promise.all(
                    resources
                        .filter((resource) => resource.kind === "attempt")
                        .map(async (resource) => {
                            if (!resource.id) return { id: "", entry: null };
                            // Non-migrating: this read only records before-facts, and
                            // the migrating variant backfills missing planIds into
                            // Plan Front Matter — including the Plan snapshotted in
                            // `beforePlan` moments ago, whose Front Matter revision
                            // later preconditions compare against.
                            const entry = await readCheckoutWorktree(projectRoot, resource.id).catch(() => null);
                            return {
                                id: resource.id,
                                entry: entry
                                    ? {
                                          planName: entry.planName,
                                          planId: entry.planId,
                                          path: entry.path,
                                          branch: entry.branch,
                                          status: entry.status,
                                          baseCommit: entry.baseCommit,
                                          baseBranch: entry.baseBranch,
                                          executionBaselineTree: entry.executionBaselineTree,
                                          updatedAt: entry.updatedAt,
                                      }
                                    : null,
                            };
                        }),
                );
                await writeState("prepared", {
                    preparedAt: new Date().toISOString(),
                    beforeFacts: {
                        plan: beforePlan
                            ? {
                                  path: beforePlan.path,
                                  planId: beforePlan.attrs.planId,
                                  revision: beforePlan.revision,
                                  status: beforePlan.attrs.status,
                                  controllerState: pickControllerState(beforePlan.attrs),
                              }
                            : { missing: true },
                        ...(attemptBeforeFacts.length > 0 ? { worktreeRegistry: attemptBeforeFacts } : {}),
                        ...(supersededRecords.length > 0 && {
                            supersededTransitionIds: supersededRecords
                                .map((record) => record.transitionId)
                                .filter((id): id is string => Boolean(id)),
                        }),
                    },
                });
                try {
                    await writeState("applying");
                    const value = await withPackageTransitionJournal(projectRoot, transitionId, () =>
                        apply({
                            transitionId,
                            beforePlan,
                            expectedRevision: beforePlan?.revision,
                            markEffect,
                            registerRollback,
                        }),
                    );
                    await writeState("verifying", { proof: value });
                    for (const expectedEffect of expectedEffects) {
                        if (!completedEffects.some((effect) => effect.effect === expectedEffect)) {
                            throw new Error(
                                `Transition ${operation} did not prove expected effect: ${expectedEffect}.`,
                            );
                        }
                    }
                    const afterPlan = await loadPlan(projectRoot, planName);
                    const verificationProof = verify ? await verify(value) : undefined;
                    await writeState("committed", {
                        committedAt: new Date().toISOString(),
                        proof: value,
                        afterFacts: afterPlan
                            ? {
                                  plan: {
                                      path: afterPlan.path,
                                      revision: afterPlan.revision,
                                      status: afterPlan.attrs.status,
                                  },
                              }
                            : { plan: { missing: true } },
                        ...(verificationProof ? { verificationProof } : {}),
                    });
                    await recordWorkflowOutcome(projectRoot, {
                        category: "recovery",
                        event: "workflow_transition_committed",
                        operation,
                        planId: afterPlan?.attrs.planId || beforePlan?.attrs.planId,
                        operationId: transitionId,
                        transitionId,
                        planName,
                        attemptId: worktreeId,
                        outcome: "succeeded",
                    }).catch(() => {});
                    await retireCommittedTransition(
                        projectRoot,
                        transitionId,
                        operation.startsWith("sequence_review_")
                            ? (completedEffects as TransitionJournalEffect[])
                            : undefined,
                        supersededRecords.map((record) => String(record.transitionId || "")).filter(Boolean),
                    );

                    return { status: "committed", transitionId, operation, value };
                } catch (error) {
                    if (error instanceof SharedPlanLockError) throw error;
                    const message = compactError(error);
                    // Fail closed instead of restoring Plan bytes here. A logical RunWield
                    // lock does not prove that the current file revision belongs to this
                    // transition; an editor, Git checkout, or recovery operator may have
                    // changed the same bytes outside the lock. The journal keeps the
                    // before facts and completed effect proofs so doctor/recovery can make
                    // an explicit, evidence-based repair without overwriting uncertain work.
                    const rollbackResults: RollbackResult[] = [];
                    for (const rollback of rollbackActions.toReversed()) {
                        try {
                            await rollback.run();
                            rollbackResults.push({ label: rollback.label, status: "rolled_back" });
                        } catch (rollbackError) {
                            rollbackResults.push({
                                label: rollback.label,
                                status: "failed",
                                error: compactError(rollbackError),
                            });
                        }
                    }
                    let packageMetadataCompensated = false;
                    if (currentPackageSelection() && operation.startsWith("sequence_review_")) {
                        try {
                            await compensateSequenceMetadata(projectRoot, transitionId);
                            packageMetadataCompensated = true;
                            rollbackResults.push({ label: "Restore owned Sequence metadata", status: "rolled_back" });
                        } catch (rollbackError) {
                            rollbackResults.push({
                                label: "Restore owned Sequence metadata",
                                status: "failed",
                                error: compactError(rollbackError),
                            });
                        }
                    }
                    const currentPlan = await loadPlan(projectRoot, planName).catch(() => null);
                    const currentPlanRevision = currentPlan?.revision;
                    const classify = (planSettled: boolean) =>
                        classifyTransitionFailure({
                            planSettled,
                            completedEffects,
                            rollbackResults,
                            irreversibleEffects,
                        });
                    let outcome = classify(
                        packageMetadataCompensated || planEffectsAreSettled(beforePlan, currentPlan),
                    );
                    // Registered compensations already ran above; the Plan write is
                    // the one effect they cannot cover, so undo it here when this
                    // transaction can prove it was the writer. Only worth trying when
                    // nothing else is outstanding — otherwise the journal stays either
                    // way and restoring would just move bytes for no gain.
                    if (!outcome.provablyClean && outcome.reason === "plan_bytes_changed" && beforePlan) {
                        const restoredRevision = await restoreOwnPlanWrite({
                            projectRoot,
                            planName,
                            beforePlan,
                            currentRevision: currentPlanRevision,
                        });
                        if (restoredRevision) outcome = classify(true);
                    }
                    // A journal blocks every later transition on these resources until
                    // something proves the repository safe, so only write one when this
                    // failure could actually have left durable state behind. A rejected
                    // precondition that never touched a byte must not strand the Plan.
                    if (outcome.provablyClean) {
                        await removeJournal(projectRoot, transitionId);
                        return {
                            status: "rolled_back",
                            transitionId,
                            operation,
                            message,
                            recoveryActions: actions,
                            cause: error,
                        };
                    }
                    await writeState("needs_recovery", {
                        error: message,
                        currentPlanRevision,
                        uncertainty: outcome.reason,
                        ...(rollbackResults.length > 0 ? { rollbackResults } : {}),
                        recoveryActions: actions,
                    });
                    return {
                        status: "needs_recovery",
                        transitionId,
                        operation,
                        message,
                        recoveryActions: actions,
                        cause: error,
                    };
                }
            }),
    );
}

/**
 * Prepare FEATURE execution as one semantic transition: worktree selection or
 * creation, Plan materialization, baseline capture, registry settlement, and
 * execution_started Plan Event recording must all happen while holding the Plan,
 * exact attempt, and target-ref resources.
 */
export async function runExecutionPreparationTransition<T>({
    projectRoot,
    planName,
    planId: _planId,
    worktreeId,
    targetRef,
    expectedRevision,
    expectedPlanEvent = true,
    resumeInterrupted = false,
    prepare,
    verifyPreparation,
}: TransitionOptionsBase & {
    expectedPlanEvent?: boolean;
    /** Original source authority proved this first preparation is safe to resume. */
    resumeInterrupted?: boolean;
    prepare: (ctx: RollbackTransitionContext) => Promise<T>;
    verifyPreparation?: (value: T, ctx: BaseTransitionContext) => Promise<unknown> | unknown;
}): Promise<TransitionResult> {
    const resources: TransitionResource[] = [{ kind: "plan", id: planName }];
    if (worktreeId) resources.push({ kind: "attempt", id: worktreeId });
    if (targetRef) resources.push({ kind: "target_ref", id: targetRef });
    return await runSemanticTransition({
        projectRoot,
        planName,
        worktreeId,
        operation: "execution_preparation",
        supersedesOperations: resumeInterrupted ? ["execution_preparation"] : [],
        resources,
        expectedRevision,
        expectedEffects: expectedPlanEvent ? ["plan_event_recorded"] : [],
        apply: async (ctx) => {
            const value = await prepare(ctx);
            const preparationProof = verifyPreparation ? await verifyPreparation(value, ctx) : { planName };
            await ctx.markEffect("execution_prepared", (preparationProof || { planName }) as Record<string, unknown>);
            return value;
        },
        recoveryActions: [
            ...planAction(planName),
            {
                label: "Inspect execution worktree evidence",
                description:
                    "If worktree creation or registry settlement was interrupted, inspect the recorded worktree path/branch before deleting or recreating it.",
            },
        ],
    });
}

/**
 * Run one same-Plan transaction with a durable journal and conservative rollback.
 * The apply callback must perform only effects protected by the acquired Plan lock
 * unless it records its own external proof before mutating Git or registry state.
 */
async function runPlanTransition<T>({
    projectRoot,
    planName,
    worktreeId,
    operation,
    apply,
    expectedRevision,
}: TransitionOptionsBase & {
    operation: string;
    apply: (ctx: BaseTransitionContext) => Promise<T>;
}): Promise<TransitionResult> {
    const transitionId = crypto.randomUUID();
    return await withTrackedPlanLock(projectRoot, planName, async () => {
        const strictBefore = await loadPlanStrict(projectRoot, planName);
        // Unreadable Plan bytes are a blocked precondition, not partial work. See
        // the matching branch in runSemanticTransition: journaling this would
        // create a record nothing can ever close.
        if (strictBefore.kind !== "loaded" && strictBefore.kind !== "not_found") {
            const message =
                strictBefore.kind === "malformed"
                    ? strictBefore.error.message
                    : "message" in strictBefore
                      ? strictBefore.message
                      : "error" in strictBefore
                        ? strictBefore.error.message
                        : `Plan not found: ${planName}`;
            return {
                status: "blocked",
                transitionId,
                operation,
                message,
                recoveryActions: planFileActions(planName, strictBefore.path),
            };
        }
        const beforePlan =
            strictBefore.kind === "loaded"
                ? {
                      path: strictBefore.path,
                      markdown: strictBefore.markdown,
                      attrs: strictBefore.attrs,
                      controllerRevision: strictBefore.controllerRevision,
                      body: strictBefore.body,
                      revision: strictBefore.revision,
                      frontMatterRevision: strictBefore.frontMatterRevision,
                  }
                : null;
        const existingRecoveryRecords = await listTransitionRecoveryRecords(projectRoot);
        const conflictingRecoveryRecord = existingRecoveryRecords.find((record) => {
            if (record.transitionId === transitionId || activeTransitionIds().has(String(record.transitionId || ""))) {
                return false;
            }
            if (record.planName === planName) return true;
            if (!Array.isArray(record.resources)) return false;
            return record.resources.some((resource: unknown) => {
                if (!resource || typeof resource !== "object") return false;
                const { kind, id } = resource as JournaledResource;
                return kind === "plan" && id === planName;
            });
        });
        if (conflictingRecoveryRecord) {
            const message = unresolvedTransitionMessage(conflictingRecoveryRecord, operation, planName);
            return {
                status: "blocked",
                transitionId,
                operation,
                message,
                recoveryActions: unresolvedTransitionActions(planName),
            };
        }
        if (expectedRevision !== undefined) {
            const precondition = classifyPlanPrecondition(expectedRevision, beforePlan);
            if (precondition.stale) {
                const message = beforePlan
                    ? `${planName} changed after this operation read it, so RunWield stopped instead of overwriting the newer Plan metadata.`
                    : `${planName} is missing, so this operation has nothing to update.`;
                // Stale/precondition mismatches are typed caller outcomes, not partial lifecycle effects.
                // Do not durably journal them: recovery scans treat any remaining journal as unresolved work.
                return {
                    status: "blocked",
                    transitionId,
                    operation,
                    message,
                    recoveryActions: planAction(planName),
                };
            }
        }
        await writeJournal(projectRoot, transitionId, {
            version: 1,
            transitionId,
            operation,
            planName,
            state: "prepared",
            preparedAt: new Date().toISOString(),
            before: beforePlan
                ? {
                      path: beforePlan.path,
                      revision: beforePlan.revision,
                      status: beforePlan.attrs.status,
                      controllerState: pickControllerState(beforePlan.attrs),
                  }
                : { missing: true },
        });
        try {
            await writeJournal(projectRoot, transitionId, {
                version: 1,
                transitionId,
                operation,
                planName,
                state: "applying",
                before: beforePlan
                    ? { revision: beforePlan.revision, controllerState: pickControllerState(beforePlan.attrs) }
                    : { missing: true },
                updatedAt: new Date().toISOString(),
            });
            const value = await withPackageTransitionJournal(projectRoot, transitionId, () =>
                apply({ transitionId, beforePlan }),
            );
            await writeJournal(projectRoot, transitionId, {
                version: 1,
                transitionId,
                operation,
                planName,
                state: "committed",
                committedAt: new Date().toISOString(),
            });
            await recordWorkflowOutcome(projectRoot, {
                category: "recovery",
                event: "workflow_transition_committed",
                operation,
                planId: beforePlan?.attrs.planId,
                operationId: transitionId,
                transitionId,
                planName,
                attemptId: worktreeId,
                outcome: "succeeded",
            }).catch(() => {});
            await retireCommittedTransition(projectRoot, transitionId);

            return { status: "committed", transitionId, operation, value };
        } catch (error) {
            if (error instanceof SharedPlanLockError) throw error;
            const message = compactError(error);
            // Do not restore beforePlan bytes over the current file here. At this
            // layer we cannot prove whether a revision change is this transition's
            // partial write or an unmanaged external edit, so fail closed and keep
            // the journal for explicit recovery instead of overwriting another
            // writer's bytes.
            //
            // When the bytes are unchanged there is nothing to fail closed over:
            // this layer's only durable effect is the Plan write itself, so an
            // identical revision proves the write never landed. Rejections that
            // belong to normal operation reach here — a stale review decision is
            // the designed outcome of reviewing an edited Plan — and must leave
            // the Plan retryable rather than blocked.
            const currentPlan = await loadPlan(projectRoot, planName).catch(() => null);
            const currentPlanRevision = currentPlan?.revision;
            // Undoing a partial write is the whole compensation at this layer: the
            // Plan file is the only durable thing `apply` may touch here. When
            // nothing RunWield owns changed, or when it changed and we can prove we
            // were the writer, the repository is provably back to its starting state
            // and the Plan must stay usable rather than be blocked by a journal.
            const settled = planEffectsAreSettled(beforePlan, currentPlan);
            const restoredRevision =
                beforePlan && !settled
                    ? await restoreOwnPlanWrite({
                          projectRoot,
                          planName,
                          beforePlan,
                          currentRevision: currentPlanRevision,
                      })
                    : null;
            if (!beforePlan || settled || restoredRevision) {
                await removeJournal(projectRoot, transitionId);
                return {
                    status: "rolled_back",
                    transitionId,
                    operation,
                    message,
                    recoveryActions: planAction(planName),
                    cause: error,
                };
            }
            await writeJournal(projectRoot, transitionId, {
                version: 1,
                transitionId,
                operation,
                planName,
                state: "needs_recovery",
                error: message,
                uncertainty: "plan_bytes_changed",
                beforeFacts: {
                    plan: { revision: beforePlan.revision, controllerState: pickControllerState(beforePlan.attrs) },
                },
                currentPlanRevision,
                recoveryActions: planAction(planName),
                updatedAt: new Date().toISOString(),
            });
            return {
                status: "needs_recovery",
                transitionId,
                operation,
                message,
                recoveryActions: planAction(planName),
                cause: error,
            };
        }
    });
}

/**
 * Apply Plan Events defined by @runwield/plans/lifecycle to stored Plans.
 */
export async function runPlanLifecycleEventTransition<T>(
    opts: TransitionOptionsBase & {
        event: string;
        resources?: TransitionResource[];
        record: (ctx: BaseTransitionContext) => Promise<T>;
    },
): Promise<TransitionResult> {
    if (opts.resources && opts.resources.length > 0) {
        const plan = opts.event === "validation_passed" ? await loadPlan(opts.projectRoot, opts.planName) : null;
        // In-place verification has no Git effect to replay. Complete a stopped
        // metadata write under the normal Plan CAS, without replaying model work.
        const interruptedInPlaceVerification =
            plan?.attrs.status === "reviewed" &&
            plan.attrs.deliveryEvidence?.mode === "non_git_in_place" &&
            Boolean(plan.attrs.validatedAt);
        return await runSemanticTransition({
            projectRoot: opts.projectRoot,
            planName: opts.planName,
            worktreeId: opts.worktreeId,
            supersedesOperations: interruptedInPlaceVerification ? ["plan_event:validation_passed"] : [],
            operation: `plan_event:${opts.event}`,
            resources: opts.resources,
            expectedRevision: opts.expectedRevision,
            apply: async (ctx) => {
                const value = await opts.record(ctx);
                await ctx.markEffect("plan_event_recorded", { planName: opts.planName, event: opts.event });
                return value;
            },
        });
    }
    return await runPlanTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: `plan_event:${opts.event}`,
        expectedRevision: opts.expectedRevision,
        apply: opts.record,
    });
}

/** One review decision owns the complete Sequence, including every child lock. */
interface SequenceReviewTransitionOptions<T> extends TransitionOptionsBase {
    approved: boolean;
    planNames: string[];
    decide: (ctx: RollbackTransitionContext) => Promise<T>;
}

export async function runSequenceReviewTransition<T>(
    opts: SequenceReviewTransitionOptions<T>,
): Promise<TransitionResult> {
    if (currentPackageSelection()) {
        const result = await runPackageSequenceReviewTransition({
            ...opts,
            decide: (context) => opts.decide({ ...context, markEffect: context.markEffect as MarkEffect }),
        });
        if (result.status === "committed")
            await recordReviewTransitionOutcome(opts.projectRoot, opts.planName, result, opts.worktreeId);
        return result;
    }
    return await runSemanticTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: opts.approved ? "sequence_review_approved" : "sequence_review_feedback",
        resources: [{ kind: "catalog" }, ...opts.planNames.map((id) => ({ kind: "plan" as const, id }))],
        expectedEffects: ["sequence_review_prepared", "sequence_review_accepted"],
        apply: opts.decide,
    });
}

export async function recordReviewTransitionOutcome(
    projectRoot: string,
    planName: string,
    commit: { transitionId: string; operation: string; planId?: string },
    attemptId?: string,
) {
    await recordWorkflowOutcome(projectRoot, {
        category: "recovery",
        event: "workflow_transition_committed",
        operation: commit.operation,
        planId: commit.planId,
        operationId: commit.transitionId,
        transitionId: commit.transitionId,
        planName,
        attemptId,
        outcome: "succeeded",
    }).catch(() => {});
}

export const recordSequenceReviewTransitionOutcome = recordReviewTransitionOutcome;

/**
 * Semantic boundary for reopening review while retaining its execution attempt.
 */
export async function runReviewReopenTransition<T>(
    opts: TransitionOptionsBase & { worktreeId: string; reopen: (ctx: EffectTransitionContext) => Promise<T> },
): Promise<TransitionResult> {
    return await runSemanticTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: "review_reopened",
        resources: [
            { kind: "plan", id: opts.planName },
            { kind: "attempt", id: opts.worktreeId },
        ],
        expectedRevision: opts.expectedRevision,
        expectedEffects: ["plan_event_recorded"],
        apply: async (ctx) => {
            const value = await opts.reopen(ctx);
            await ctx.markEffect("review_reopened_settled", { planName: opts.planName, worktreeId: opts.worktreeId });
            return value;
        },
    });
}

/**
 * Transactionally update Plan Front Matter and verify the requested fields.
 */
export async function runPlanFrontMatterTransition({
    projectRoot,
    planName,
    operation,
    updates,
    recoveryAttrs = {},
    expectedRevision,
}: {
    projectRoot: string;
    planName: string;
    operation: string;
    updates: Record<string, unknown>;
    recoveryAttrs?: Record<string, unknown>;
    expectedRevision?: string;
}) {
    return await runPlanTransition({
        projectRoot,
        planName,
        operation,
        expectedRevision,
        apply: async ({ beforePlan }) => {
            if (!beforePlan) throw new Error(`Plan not found: ${planName}`);
            const attrs = await updatePlanFrontMatter(projectRoot, planName, updates, recoveryAttrs, {
                expectedRevision: beforePlan.revision,
            });
            const after = await loadPlan(projectRoot, planName);
            if (!after) throw new Error(`Plan disappeared during ${operation}: ${planName}`);
            for (const [key, value] of Object.entries(updates)) {
                if (value === undefined) continue;
                // These fields are now read-only registry projections, not Plan writes.
                // The worktree operation verifies its own registry mutation.
                if (WORKTREE_CONTEXT_FIELDS.some((field) => field === key)) continue;
                const actual = (after.attrs as unknown as Record<string, unknown>)[key];
                if (JSON.stringify(actual ?? null) !== JSON.stringify(value ?? null)) {
                    throw new Error(`Plan transition ${operation} did not persist ${key}.`);
                }
            }
            return attrs;
        },
    });
}

interface PlanDocumentUpdate {
    projectRoot: string;
    planName: string;
    operation: "collaboration_update" | "collaboration_clear";
    markdown: string;
    controllerUpdates: WorkflowControllerState;
    expectedRevision: string;
    expectedControllerRevision: number;
}

/** Publish a document and its controller state through one recoverable transition. */
export async function writePlanDocumentAndController(opts: PlanDocumentUpdate) {
    const result = await runPlanTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        operation: opts.operation,
        expectedRevision: opts.expectedRevision,
        apply: async ({ beforePlan }) => {
            if (!beforePlan) throw new Error(`Plan not found: ${opts.planName}`);
            await writeControllerState(
                opts.projectRoot,
                { planName: opts.planName, planId: beforePlan.attrs.planId },
                opts.controllerUpdates,
                { expectedRevision: opts.expectedControllerRevision },
            );
            await writePlanMarkdownWithRevision(beforePlan.path, opts.markdown, beforePlan.revision);
        },
    });
    if (result.status !== "committed") {
        throw new Error(result.message || "The Plan update could not finish. Your previous version was preserved.");
    }
}

export async function hasInterruptedSequenceHistory(
    cwd: string,
    plan: Pick<PlanPackageMetadata, "planId" | "name" | "parentPlanId">,
): Promise<boolean> {
    return (await interruptedSequenceApprovals(cwd, plan)).length > 0;
}

/** A crashed Sequence review can leave individual member writes ahead of the family decision. */
export async function settleSequenceHistory(
    cwd: string,
    plan: Pick<PlanPackageMetadata, "planId" | "name" | "parentPlanId">,
): Promise<void> {
    const names = new Set((await interruptedSequenceApprovals(cwd, plan)).map((record) => String(record.planName)));
    for (const name of names) {
        await withLocalPlanWorkflow(cwd, name, () =>
            packageWorkflowLocks([name], async () => {
                const outcomes = await reconcileTransitionRecoveryRecords(cwd, {
                    planName: name,
                    apply: true,
                    operations: ["sequence_review_approved"],
                });
                if (outcomes.some((result) => !result.resolved) || !outcomes.length)
                    throw new Error("The Sequence decision requires recovery.");
            }),
        );
    }
}

/**
 * Close a record RunWield cannot prove, on the user's word instead of evidence.
 *
 * Some records are genuinely unprovable — the worktree was deleted by hand, a
 * branch was force-pushed, the machine died mid-merge. RunWield must not close
 * those on its own, because closing without proof can hide unpublished work. But
 * refusing forever leaves the Plan permanently stuck, with `rm` on a JSON file as
 * the only way out. That is the corner this exists to remove: the user can take
 * responsibility explicitly, and RunWield records that they did.
 *
 * The record is moved, never deleted. It stays readable under `attested/` so the
 * decision is auditable and recoverable if the attestation turns out to be wrong.
 */
export async function closeTransitionRecordByAttestation(
    projectRoot: string,
    transitionId: string,
    { note }: { note?: string } = {},
): Promise<{ closed: boolean; archivedPath?: string; reason?: string }> {
    const activePath = await enteredTransitionJournalPath(projectRoot, transitionId);
    let record: Record<string, unknown>;
    try {
        record = JSON.parse(await fsReadFile(activePath, "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return { closed: false, reason: `No lifecycle record ${transitionId} to close.` };
        }
        // Unreadable bytes are exactly when the user most needs the escape, so keep
        // going with what we know rather than making the corner permanent.
        record = { transitionId, unreadable: compactError(error) };
    }
    if (managedRecreatePending(record as Partial<RecoveryJournal>))
        return { closed: false, reason: "The managed worktree recreation must finish against its Plan owner." };
    const archiveDir = join(await enteredTransitionJournalDir(projectRoot), "attested");
    const archivedPath = join(archiveDir, `${transitionId}.json`);
    await fsMkdir(archiveDir, { recursive: true });
    await atomicWriteTextFile(
        archivedPath,
        `${JSON.stringify(
            {
                ...record,
                state: "closed_by_user_attestation",
                closedByUserAttestationAt: new Date().toISOString(),
                ...(note ? { attestationNote: note } : {}),
            },
            null,
            2,
        )}\n`,
    );
    await removeJournal(projectRoot, transitionId);
    return { closed: true, archivedPath };
}

/** A durable effect as read back from a journal, before anything is proven. */
export interface JournaledEffect {
    effect: string;
    proof?: Record<string, unknown>;
    completedAt?: string;
}

/**
 * A verdict on one journaled effect, from current repository facts.
 *
 * `settled` means the effect needs nothing further: either its intended
 * postcondition is present, or it provably never landed. Both are closable —
 * what is not closable is not knowing which.
 */
export interface EffectVerdict {
    settled: boolean;
    reason: string;
    /** Set when resolving this effect would destroy something (a branch, a worktree). */
    destructive?: boolean;
}

/** Proves journaled effects from repository facts. Supplied by the reconciliation caller. */
export type EffectProver = (
    effect: JournaledEffect,
    record: TransitionJournalRecord,
) => Promise<EffectVerdict> | EffectVerdict;

/** A journal record paired with whether it can be retired without a human. */
export interface TransitionReconciliation {
    transitionId: string;
    planName?: string;
    operation?: string;
    state?: string;
    /** True when repository facts prove the record describes no outstanding work. */
    resolvable: boolean;
    /** Why it is resolvable, or what remains uncertain. */
    reason: string;
    resolved?: boolean;
    /** The effects the record claims, with each one's verdict when a prover ran. */
    effects?: Array<JournaledEffect & { verdict?: EffectVerdict }>;
    /** The recovery recipe the transition itself journaled, when it left one. */
    recoveryActions?: TransitionRecoveryAction[];
    /** Journal file path, so a report can name the artifact it is talking about. */
    path?: string;
}

/** A verified Sequence interruption owns the named child resources as well as its parent. */
function transitionJournalNamesPlan(record: TransitionJournalRecord, planName: string): boolean {
    return (
        record.planName === planName ||
        (isRetainedSequenceJournal(record) &&
            Array.isArray(record.resources) &&
            record.resources.some((resource) => resource?.kind === "plan" && resource.id === planName))
    );
}

/**
 * Decide, from current repository facts, which unresolved journals are safe to
 * retire — and retire them when `apply` is set.
 *
 * Without this, a journal is written on failure but nothing ever removes one, so
 * a single interrupted transition blocks its Plan permanently and the only way
 * out is deleting a file by hand. RunWield owns this store, so it has to be able
 * to close its own records.
 *
 * A record is resolvable only on positive evidence: the transition already
 * committed (so only the cleanup delete was lost), it marked no durable effect and
 * the Plan still holds the metadata it read, or a caller-supplied prover confirmed
 * every effect it did mark. Anything else — changed metadata, an effect nothing
 * can vouch for, an irreversible Git move that is not visible in the repository —
 * stays for a human.
 *
 * @param proveEffect supplies repository evidence about journaled effects. Without
 * one, any recorded effect keeps the record open, because this module can see Plan
 * bytes but not Git refs or the worktree registry.
 * @param planName limits reconciliation, including what `apply` removes, to records
 * that name this Plan. Records without a Plan name stay untouched, so a scoped
 * caller can never close another Plan's journal. Without it, reconciliation is
 * repository-wide.
 */
export async function reconcileTransitionRecoveryRecords(
    projectRoot: string,
    {
        apply = false,
        proveEffect,
        planName,
        diagnostic = false,
        operations,
    }: {
        apply?: boolean;
        proveEffect?: EffectProver;
        planName?: string;
        diagnostic?: boolean;
        operations?: readonly string[];
    } = {},
): Promise<TransitionReconciliation[]> {
    let records = await listTransitionRecoveryRecords(projectRoot, { diagnostic, planName });
    const active = activeTransitionIds();
    if (active) records = records.filter((record) => !active.has(String(record.transitionId || "")));
    if (operations)
        records = records.filter(
            (record) => typeof record.operation === "string" && operations.includes(record.operation),
        );
    const reconciliations: TransitionReconciliation[] = [];
    for (const record of records) {
        const transitionId = String(record.transitionId || "");
        const planName = typeof record.planName === "string" ? record.planName : undefined;
        const operation = typeof record.operation === "string" ? record.operation : undefined;
        const state = typeof record.state === "string" ? record.state : undefined;
        const recoveryActions = Array.isArray(record.recoveryActions)
            ? (record.recoveryActions as TransitionRecoveryAction[])
            : undefined;
        const path =
            typeof record.path === "string"
                ? record.path
                : transitionId
                  ? getTransitionJournalPath(projectRoot, transitionId)
                  : undefined;
        const base = { transitionId, planName, operation, state, recoveryActions, path };

        if (!transitionId) {
            reconciliations.push({ ...base, resolvable: false, reason: "journal file is unreadable or has no id" });
            continue;
        }
        if (managedRecreatePending(record)) {
            reconciliations.push({
                ...base,
                resolvable: false,
                reason: "The managed worktree recreation is awaiting verification against its Plan owner",
            });
            continue;
        }
        const retainedSequence = await reconcileRetainedSequenceJournal(projectRoot, record, apply);
        if (retainedSequence) {
            const { resolvable, resolved, reason } = retainedSequence;
            reconciliations.push({ ...base, resolvable, resolved, reason });
            continue;
        }
        const packageVerdict = await reconcilePackageJournal(record, apply);
        if (packageVerdict) {
            reconciliations.push({ ...base, ...packageVerdict });
            continue;
        }
        if (state === "committed") {
            if (apply && operation?.startsWith("sequence_review_"))
                settleAcceptedSequenceReceipt(Array.isArray(record.completedEffects) ? record.completedEffects : []);
            reconciliations.push({
                ...base,
                resolvable: true,
                reason: "transition committed; only its journal cleanup was interrupted",
            });
            continue;
        }
        const completedEffects: JournaledEffect[] = (
            Array.isArray(record.completedEffects) ? record.completedEffects : []
        ).filter(
            (effect: unknown): effect is JournaledEffect =>
                Boolean(effect) && typeof (effect as JournaledEffect).effect === "string",
        );
        if (completedEffects.length > 0) {
            if (!proveEffect) {
                reconciliations.push({
                    ...base,
                    effects: completedEffects,
                    resolvable: false,
                    reason: `durable effects were recorded and need proof before closing: ${completedEffects
                        .map((effect) => effect.effect)
                        .join(", ")}`,
                });
                continue;
            }
            const judged = [];
            for (const effect of completedEffects) {
                judged.push({ ...effect, verdict: await proveEffect(effect, record) });
            }
            const unsettled = judged.filter((effect) => !effect.verdict.settled);
            reconciliations.push({
                ...base,
                effects: judged,
                resolvable: unsettled.length === 0,
                reason:
                    unsettled.length === 0
                        ? judged.map((effect) => `${effect.effect} (${effect.verdict.reason})`).join("; ")
                        : unsettled.map((effect) => `${effect.effect}: ${effect.verdict.reason}`).join("; "),
            });
            continue;
        }
        if (!planName) {
            reconciliations.push({ ...base, resolvable: false, reason: "no Plan recorded; cannot prove Plan state" });
            continue;
        }
        const current = diagnostic
            ? await inspectPlanStrict(projectRoot, planName).then((result) =>
                  result.kind === "loaded" ? result : null,
              )
            : await loadPlan(projectRoot, planName).catch(() => null);
        reconciliations.push({ ...base, ...metadataOnlyJournalVerdict(record, current) });
    }
    if (apply) {
        for (const reconciliation of reconciliations) {
            if (!reconciliation.resolvable || reconciliation.resolved) continue;
            // A committed recovery may have lost the unlink of one of its older journals.
            const committed = records.find(
                (record) => record.transitionId === reconciliation.transitionId && record.state === "committed",
            );
            const superseded = committed?.beforeFacts?.supersededTransitionIds ?? [];
            if (
                !Array.isArray(superseded) ||
                superseded.some(
                    (id) =>
                        typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id) || id === reconciliation.transitionId,
                )
            ) {
                reconciliation.resolvable = false;
                reconciliation.reason = "The recovery record does not identify its earlier journals.";
                continue;
            }
            for (const id of superseded) {
                await removeJournal(projectRoot, id);
                const prior = reconciliations.find((item) => item.transitionId === id);
                if (prior) {
                    prior.resolvable = true;
                    prior.resolved = true;
                    prior.reason = "Superseded by the committed recovery";
                }
            }
            await removeJournal(projectRoot, reconciliation.transitionId);
            reconciliation.resolved = true;
        }
    }
    return reconciliations;
}

export async function applyReviewedPlanMarkdown({
    projectRoot,
    planName,
    reviewedMarkdown,
    expectedRevision,
}: {
    projectRoot: string;
    planName: string;
    reviewedMarkdown: string;
    expectedRevision?: string;
}) {
    return await runPlanTransition({
        projectRoot,
        planName,
        operation: "plan_review_write",
        apply: async ({ beforePlan }) => {
            if (!beforePlan) throw new Error(`Plan not found: ${planName}`);
            if (expectedRevision && beforePlan.revision !== expectedRevision) {
                throw new Error("Plan changed after review opened; reload the review before applying this decision.");
            }
            await writePlanMarkdownWithRevision(beforePlan.path, reviewedMarkdown, beforePlan.revision);
            return parsePlanFrontMatter(reviewedMarkdown).attrs;
        },
    });
}

/**
 * Semantic boundary for settling an implementation checkpoint. Callers provide
 * the already-captured checkpoint proof plus the bounded implementation effect;
 * the journal records the intended postcondition for recovery/doctor scans.
 */
export async function runImplementationCheckpointTransition<T>(
    opts: TransitionOptionsBase & {
        checkpointProof?: Record<string, unknown>;
        resumeInterrupted?: boolean;
        checkpoint: (ctx: EffectTransitionContext) => Promise<T>;
    },
): Promise<TransitionResult> {
    const resources: TransitionResource[] = [{ kind: "plan", id: opts.planName }];
    if (opts.worktreeId) resources.push({ kind: "attempt", id: opts.worktreeId });
    return await runSemanticTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: "implementation_checkpoint",
        supersedesOperations: opts.resumeInterrupted ? ["implementation_checkpoint"] : [],
        resources,
        expectedRevision: opts.expectedRevision,
        apply: async (ctx) => {
            const value = await opts.checkpoint(ctx);
            await ctx.markEffect("implementation_checkpoint_settled", opts.checkpointProof || {});
            return {
                checkpointProof: opts.checkpointProof || {},
                postconditions: { planEvent: "implementation_finished", registryStatus: "completed" },
                value,
            };
        },
    });
}

/**
 * Semantic boundary for validation pass/fail/retry outcomes.
 */
export async function runValidationOutcomeTransition<T>(
    opts: TransitionOptionsBase & {
        outcome: "passed" | "failed" | "retry" | "merge_failed";
        proof?: Record<string, unknown>;
        settle: (ctx: EffectTransitionContext) => Promise<T>;
    },
): Promise<TransitionResult> {
    const resources: TransitionResource[] = [{ kind: "catalog" }, { kind: "plan", id: opts.planName }];
    if (opts.worktreeId) resources.push({ kind: "attempt", id: opts.worktreeId });
    if (opts.targetRef) resources.push({ kind: "target_ref", id: opts.targetRef });
    return await runSemanticTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: `validation_${opts.outcome}`,
        resources,
        expectedRevision: opts.expectedRevision,
        apply: async (ctx) => {
            const value = await opts.settle(ctx);
            await ctx.markEffect("validation_outcome_settled", { outcome: opts.outcome, ...(opts.proof || {}) });
            return {
                proof: opts.proof || {},
                postconditions: { outcome: opts.outcome },
                value,
            };
        },
    });
}

/**
 * Semantic boundary for Epic decomposition finalization.
 */
export async function runEpicDecompositionFinalizeTransition<T>(
    opts: TransitionOptionsBase & {
        resources: TransitionResource[];
        finalize: (ctx: EffectTransitionContext) => Promise<T & { childNames?: string[]; alreadyReady?: boolean }>;
    },
): Promise<TransitionResult> {
    return await runSemanticTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: "epic_decomposition_finalize",
        resources: opts.resources,
        expectedRevision: opts.expectedRevision,
        apply: async (ctx) => {
            const value = await opts.finalize(ctx);
            await ctx.markEffect("decomposition_finalized", {
                children: Array.isArray(value?.childNames) ? value.childNames : [],
                alreadyReady: Boolean(value?.alreadyReady),
            });
            return value;
        },
    });
}

/**
 * Semantic boundary for recovery/reset/recreate/abandon actions.
 */
export async function runRecoveryTransition<T>(
    opts: TransitionOptionsBase & {
        action: "recover" | "reset" | "recreate" | "abandon";
        managedRecreation?: ManagedRecreateIntent;
        recover: (ctx: RollbackTransitionContext) => Promise<T>;
    },
): Promise<TransitionResult> {
    const resources: TransitionResource[] = [{ kind: "plan", id: opts.planName }];
    if (opts.worktreeId) resources.push({ kind: "attempt", id: opts.worktreeId });
    return await runSemanticTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: `recovery_${opts.action}`,
        resources,
        supersedesUnresolved: true,
        expectedRevision: opts.expectedRevision,
        postconditions: opts.managedRecreation ? { managedRecreation: opts.managedRecreation } : undefined,
        irreversibleEffects: opts.managedRecreation ? ["recovery_recreate_prepared"] : undefined,
        apply: async (ctx) => {
            const value = await activeRecoveryPlanSource.run(
                { planName: opts.planName, snapshot: ctx.beforePlan },
                () => opts.recover(ctx),
            );
            await ctx.markEffect(`recovery_${opts.action}_settled`, { action: opts.action });
            return { postconditions: { action: opts.action }, value };
        },
    });
}

/** Resume the original host journal under the same locks as the first recovery request. */
export async function replayManagedRecreateTransition<T>(
    projectRoot: string,
    planName: string,
    transitionId: string,
    intent: ManagedRecreateIntent,
    replay: (
        record: RecoveryJournal,
        markEffect: MarkManagedRecreateEffect,
    ) => Promise<{ value: T; complete: boolean }>,
): Promise<T | null> {
    return await withOrderedTransitionResources(
        projectRoot,
        [
            { kind: "plan", id: planName },
            { kind: "attempt", id: intent.originalAttemptId },
        ],
        async () => {
            const path = await enteredTransitionJournalPath(projectRoot, transitionId);
            const owner = projects.checkout.inspect(projectRoot);
            if (owner.kind !== "existing") throw new Error("The execution Project identity is unavailable.");
            await assertManagedRuntimePath(path, owner.identity.executionAccountHome);
            const record: RecoveryJournal | null = await fsReadFile(path, "utf8")
                .then((value) => JSON.parse(value))
                .catch((error) => {
                    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
                    throw error;
                });
            if (!record) return null;
            const saved = record.intendedPostconditions?.managedRecreation;
            if (
                !managedRecreatePending(record) ||
                record.transitionId !== transitionId ||
                record.planName !== planName ||
                saved?.originalAttemptId !== intent.originalAttemptId ||
                saved.replacementAttemptId !== intent.replacementAttemptId ||
                saved.baseCommit !== intent.baseCommit ||
                saved.baseBranch !== intent.baseBranch ||
                !Array.isArray(record.completedEffects)
            )
                throw new Error("Managed worktree recreation journal changed.");
            const superseded = record.beforeFacts?.supersededTransitionIds ?? [];
            if (
                !Array.isArray(superseded) ||
                superseded.some((id) => !/^[a-f0-9-]{36}$/.test(id) || id === transitionId)
            )
                throw new Error("Managed worktree recreation journal names invalid prior operations.");
            const markEffect: MarkManagedRecreateEffect = async (effect, proof) => {
                record.completedEffects!.push({
                    effect,
                    proof,
                    completedAt: new Date().toISOString(),
                });
                await writeJournal(projectRoot, transitionId, {
                    ...record,
                    state: "applying",
                    updatedAt: new Date().toISOString(),
                });
            };
            const { value, complete } = await replay(record, markEffect);
            if (complete) {
                await writeJournal(projectRoot, transitionId, {
                    ...record,
                    state: "committed",
                    committedAt: new Date().toISOString(),
                });
                await retireCommittedTransition(projectRoot, transitionId, undefined, superseded);
            }
            return value;
        },
    );
}

/**
 * Semantic boundary for archive/restore file movement.
 */
export async function runArchiveTransition<T>(
    opts: TransitionOptionsBase & { action: "archive" | "restore"; move: (ctx: BaseTransitionContext) => Promise<T> },
): Promise<TransitionResult> {
    if (!currentPackageProject() && inspectLocalHomeStore(opts.projectRoot).kind === "local")
        return await withLocalProjectAction(opts.projectRoot, () => runArchiveTransition(opts));
    const source =
        opts.action === "archive"
            ? (await resolveWorkflowPlanLocation(opts.projectRoot, opts.planName, { readOnly: true })).plan
            : await loadArchivedPlan(opts.projectRoot, opts.planName);
    const projectRoot = source ? getPlanDocumentRoot(source.path) : opts.projectRoot;
    return await runSemanticTransition({
        projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: `plan_${opts.action}`,
        resources: [{ kind: "catalog" }, { kind: "plan", id: opts.planName }],
        expectedRevision:
            opts.expectedRevision ??
            (opts.action === "archive" && source && "revision" in source ? source.revision : undefined),
        apply: async (ctx) => {
            const value = await opts.move(ctx);
            await ctx.markEffect(`archive_${opts.action}_settled`, { action: opts.action });
            return { postconditions: { action: opts.action }, value };
        },
    });
}
