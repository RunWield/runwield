import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import type { WorktreeCleanupResult } from "@runwield/project-runtime/worktrees";
import type { RecoveryWorktreeContext } from "./checkout-recovery-source.ts";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import type { PlanFrontMatter } from "./document.ts";
import type { PlanHumanReviewMetadata } from "./lifecycle.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";

import { readLocalArchivedPlan as loadArchivedPlan } from "./project-plan-catalog.ts";
import { transitionRecovery } from "./transition-recovery.ts";
import { restoreOwnPlanWrite } from "./checkout-rollback.ts";
import { transitionResourceKey, withOrderedTransitionResources, type TransitionResource } from "./checkout-locks.ts";
import {
    activeTransitionIds,
    managedRecreatePending,
    type TransitionRecoveryAction,
    withActiveTransition,
    planFileActions,
    unresolvedTransitionMessage,
    unresolvedTransitionActions,
    planAction,
    planEffectsAreSettled,
    compensateSequenceMetadata,
    compactError,
    transitionError,
    runSequenceReviewTransition as runPackageSequenceReviewTransition,
    removeJournal,
    retireCommittedTransition,
    withPackageTransitionJournal,
    writeJournal,
    type TransitionJournalEffect,
    type TransitionJournalBeforeFacts,
    type TransitionJournalRecord,
} from "./transition-journal.ts";
import { inspectLocalHomeStore, withLocalProjectAction } from "./local-plan-owner.ts";
import { currentPackageSelection, currentPackageProject } from "./project-workflow-scope.ts";

/**
 * Transaction boundary helpers for Plan Lifecycle mutations.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { pickControllerState, type WorkflowControllerState, WORKTREE_CONTEXT_FIELDS } from "./controller-state.ts";
import { withControllerWriteTracking } from "./controller-write-tracking.ts";
import { writeControllerState } from "./workflow-controller.ts";
import { getKnownFrontMatterRevision } from "./store-format.ts";
import { getPlanDocumentRoot } from "./checkout-plan-read.ts";
import { updatePlanFrontMatter, writePlanMarkdownWithRevision } from "./checkout-plan-writes.ts";
import { withPlanLock } from "./checkout-locks.ts";
import { SharedPlanLockError } from "./collaboration-lock.ts";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { recordCommittedCheckoutTransition } from "@runwield/workflow-metrics-journal/checkout-transition";

interface TransitionIdentity {
    transitionId: string;
    operation: string;
}

interface TransitionFailureDetails extends TransitionIdentity {
    message: string;
    recoveryActions: TransitionRecoveryAction[];
}

/** A refused or interrupted transaction carries its recovery options. */
export type TransitionFailure = TransitionFailureDetails &
    ({ status: "blocked"; cause?: never } | { status: "rolled_back" | "needs_recovery"; cause: Error });

/** Only committed transactions expose the operation's typed return value. */
export type TransitionResult<T> = (TransitionIdentity & { status: "committed"; value: T }) | TransitionFailure;

type PlanSnapshot = LoadedPlan | null;

type RecoveryDiscardEvidence = RecoveryWorktreeContext & WorktreeCleanupResult;
type EffectProofDraft = Partial<JsonRecord> | RecoveryDiscardEvidence;

/** Record a durably-completed external effect in the transition journal. */
type MarkEffect<Effect extends string, Proof extends EffectProofDraft> = (
    effect: Effect,
    proof?: Proof,
) => Promise<void>;

function journalEffectProof(proof: EffectProofDraft): JsonRecord {
    const saved: JsonValue = JSON.parse(JSON.stringify(proof));
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
        throw new Error("A transition effect must record a JSON record.");
    }
    return saved;
}

function journalResources(record: TransitionJournalRecord): NonNullable<TransitionJournalRecord["resources"]> {
    return Array.isArray(record.resources) ? record.resources : [];
}

/** Register a compensating action run only if the transition rolls back. */
type RegisterRollback = (label: string, run: () => Promise<void>) => void;

/** Context for callbacks that only read canonical Plan state. */
interface BaseTransitionContext {
    transitionId: string;
    beforePlan: PlanSnapshot;
}

/** Context for callbacks that perform journaled external effects. */
interface EffectTransitionContext<
    Effect extends string = string,
    Proof extends EffectProofDraft = EffectProofDraft,
> extends BaseTransitionContext {
    markEffect: MarkEffect<Effect, Proof>;
}

/** Context for callbacks that may also register compensating rollbacks. */
interface RollbackTransitionContext<
    Effect extends string = string,
    Proof extends EffectProofDraft = EffectProofDraft,
> extends EffectTransitionContext<Effect, Proof> {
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

const activeRecoveryPlanSource = new AsyncLocalStorage<RecoveryPlanSource>();
export function recoveryPlanSnapshot(planName: string): PlanSnapshot {
    const source = activeRecoveryPlanSource.getStore();
    if (!source || source.planName !== planName)
        throw new Error("Plan recreation requires its admitted recovery transaction.");
    return source.snapshot;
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
    completedEffects: TransitionJournalEffect[];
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

interface CommittedPlanFacts {
    plan:
        | {
              path: string;
              revision: string;
              status: PlanFrontMatter["status"];
          }
        | { missing: true };
}

type CheckoutJournalPhase<T> =
    | { state: "prepared"; preparedAt: string; beforeFacts: TransitionJournalBeforeFacts }
    | { state: "applying" }
    | { state: "verifying"; proof: T }
    | { state: "committed"; committedAt: string; proof: T; afterFacts: CommittedPlanFacts }
    | {
          state: "needs_recovery";
          error: string;
          currentPlanRevision?: string;
          uncertainty?: string;
          rollbackResults?: RollbackResult[];
          recoveryActions: TransitionRecoveryAction[];
      };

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
    expectedEffects = [],
    irreversibleEffects = [],
    supersedesUnresolved = false,
    supersedesOperations = [],
}: TransitionOptionsBase & {
    operation: string;
    resources: TransitionResource[];
    apply: (ctx: RollbackTransitionContext & { expectedRevision?: string }) => Promise<T>;
    recoveryActions?: TransitionRecoveryAction[];
    /**
     * Effects the transition refuses to commit without.
     *
     * Only ever effects the caller marks. Listing an effect this wrapper marks
     * itself asserts that the wrapper called its own function, which is not a
     * postcondition — it reads like proof while guaranteeing nothing.
     */
    expectedEffects?: string[];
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
}): Promise<TransitionResult<T>> {
    const transitionId = crypto.randomUUID();
    const completedEffects: TransitionJournalEffect[] = [];
    const rollbackActions: Array<{ label: string; run: () => Promise<void> }> = [];
    // Before-facts are recorded once, at prepare, and every later state carries them.
    // Each write replaces the whole record, so a state change used to erase them — and a
    // record with no before-revision can never be proven settled, which permanently
    // strands its Plan. That is exactly what a cancelled execution start produced: state
    // "applying", no effects, nothing to compare, no way back.
    let journaledBeforeFacts: TransitionJournalBeforeFacts | undefined;
    const writeState = async (phase: CheckoutJournalPhase<T>) => {
        if (phase.state === "prepared") journaledBeforeFacts = phase.beforeFacts;
        const { state, ...extra } = phase;
        await writeJournal(projectRoot, transitionId, {
            version: 1,
            transitionId,
            operation,
            planName,
            resources,
            state,
            intendedPostconditions: {},
            completedEffects,
            ...(journaledBeforeFacts ? { beforeFacts: journaledBeforeFacts } : {}),
            updatedAt: new Date().toISOString(),
            ...extra,
        });
    };
    const markEffect: MarkEffect<string, EffectProofDraft> = async (effect, proof) => {
        completedEffects.push({
            effect,
            ...(proof ? { proof: journalEffectProof(proof) } : {}),
            completedAt: new Date().toISOString(),
        });
        await writeState({ state: "applying" });
    };
    const registerRollback: RegisterRollback = (label, run) => {
        rollbackActions.push({ label, run });
    };
    const actions = recoveryActions || planAction(planName);
    return await withActiveTransition(
        transitionId,
        async () =>
            await withOrderedTransitionResources(projectRoot, resources, async () => {
                const strictBefore = await checkoutPlanDocuments.open(projectRoot).strict(planName);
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
                const existingRecoveryRecords = await transitionRecovery.list(projectRoot);
                const resourceKeys = ownershipResourceKeys(resources);
                const conflictsWithThisTransition = (record: TransitionJournalRecord) => {
                    if (
                        record.transitionId === transitionId ||
                        activeTransitionIds().has(String(record.transitionId || ""))
                    )
                        return false;
                    if (record.planName === planName) return true;
                    return journalResources(record).some((resource) => {
                        if (typeof resource?.kind !== "string") return false;
                        const key = `${resource.kind}:${typeof resource.id === "string" ? resource.id : ""}`;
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
                await writeState({
                    state: "prepared",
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
                    await writeState({ state: "applying" });
                    const value = await withPackageTransitionJournal(projectRoot, transitionId, () =>
                        apply({
                            transitionId,
                            beforePlan,
                            expectedRevision: beforePlan?.revision,
                            markEffect,
                            registerRollback,
                        }),
                    );
                    await writeState({ state: "verifying", proof: value });
                    for (const expectedEffect of expectedEffects) {
                        if (!completedEffects.some((effect) => effect.effect === expectedEffect)) {
                            throw new Error(
                                `Transition ${operation} did not prove expected effect: ${expectedEffect}.`,
                            );
                        }
                    }
                    const afterPlan = await checkoutPlanDocuments.open(projectRoot).load(planName);
                    await writeState({
                        state: "committed",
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
                    });
                    await recordCommittedCheckoutTransition(projectRoot, {
                        operation,
                        planId: afterPlan?.attrs.planId || beforePlan?.attrs.planId,
                        transitionId,
                        planName,
                        attemptId: worktreeId,
                    });
                    await retireCommittedTransition(
                        projectRoot,
                        transitionId,
                        operation.startsWith("sequence_review_") ? completedEffects : undefined,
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
                    const currentPlan = await checkoutPlanDocuments
                        .open(projectRoot)
                        .load(planName)
                        .catch(() => null);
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
                            cause: transitionError(error),
                        };
                    }
                    await writeState({
                        state: "needs_recovery",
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
                        cause: transitionError(error),
                    };
                }
            }),
    );
}

type ExecutionPreparationEffect =
    | "git_worktree_created"
    | "git_worktree_reused"
    | "worktree_registry_settled"
    | "worktree_registry_updated"
    | "execution_preparation_checkpoint_settled"
    | "planning_preparation_checkpoint_settled"
    | "planning_refresh_prepared"
    | "planning_target_refreshed"
    | "controller_document_worktree_recorded"
    | "plan_event_recorded";

type ExecutionPreparationEvidence = {
    planName: string;
    executionMode?: "non_git_in_place";
    projectRoot?: string;
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    baselineTree?: string;
    planRevision?: string;
    status?: WorktreeRegistryEntry["status"];
    documentWorktreeId?: string;
};

interface ExecutionPreparationRequest<T> extends TransitionOptionsBase {
    expectedPlanEvent?: boolean;
    /** Original source authority proved this first preparation is safe to resume. */
    resumeInterrupted?: boolean;
    prepare: (ctx: RollbackTransitionContext<ExecutionPreparationEffect, Partial<JsonRecord>>) => Promise<T>;
    verifyPreparation?: (
        value: T,
        ctx: BaseTransitionContext,
    ) => Promise<ExecutionPreparationEvidence> | ExecutionPreparationEvidence;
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
}: ExecutionPreparationRequest<T>): Promise<TransitionResult<T>> {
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
            await ctx.markEffect("execution_prepared", preparationProof ?? { planName });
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
}): Promise<TransitionResult<T>> {
    const transitionId = crypto.randomUUID();
    return await withTrackedPlanLock(projectRoot, planName, async () => {
        const strictBefore = await checkoutPlanDocuments.open(projectRoot).strict(planName);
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
        const existingRecoveryRecords = await transitionRecovery.list(projectRoot);
        const conflictingRecoveryRecord = existingRecoveryRecords.find((record) => {
            if (record.transitionId === transitionId || activeTransitionIds().has(String(record.transitionId || ""))) {
                return false;
            }
            if (record.planName === planName) return true;
            return journalResources(record).some((resource) => resource?.kind === "plan" && resource.id === planName);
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
            await recordCommittedCheckoutTransition(projectRoot, {
                operation,
                planId: beforePlan?.attrs.planId,
                transitionId,
                planName,
                attemptId: worktreeId,
            });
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
            const currentPlan = await checkoutPlanDocuments
                .open(projectRoot)
                .load(planName)
                .catch(() => null);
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
                    cause: transitionError(error),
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
                cause: transitionError(error),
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
): Promise<TransitionResult<T>> {
    if (opts.resources && opts.resources.length > 0) {
        const plan =
            opts.event === "validation_passed"
                ? await checkoutPlanDocuments.open(opts.projectRoot).load(opts.planName)
                : null;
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
): Promise<TransitionResult<T>> {
    if (currentPackageSelection()) {
        const result = await runPackageSequenceReviewTransition({
            ...opts,
            decide: (context) =>
                opts.decide({
                    ...context,
                    markEffect: (effect, proof) =>
                        context.markEffect(effect, proof ? journalEffectProof(proof) : undefined),
                }),
        });
        if (result.status === "committed")
            await recordCommittedCheckoutTransition(opts.projectRoot, {
                planName: opts.planName,
                transitionId: result.transitionId,
                operation: result.operation,
                planId: result.planId,
                attemptId: opts.worktreeId,
            });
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

/**
 * Semantic boundary for reopening review while retaining its execution attempt.
 */
export async function runReviewReopenTransition<T>(
    opts: TransitionOptionsBase & { worktreeId: string; reopen: (ctx: EffectTransitionContext) => Promise<T> },
): Promise<TransitionResult<T>> {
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
    updates: Partial<PlanFrontMatter>;
    recoveryAttrs?: Partial<PlanFrontMatter>;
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
            const after = await checkoutPlanDocuments.open(projectRoot).load(planName);
            if (!after) throw new Error(`Plan disappeared during ${operation}: ${planName}`);
            for (const key of Object.keys(updates) as (keyof PlanFrontMatter)[]) {
                const value = updates[key];
                if (value === undefined) continue;
                // These fields are now read-only registry projections, not Plan writes.
                // The worktree operation verifies its own registry mutation.
                if (WORKTREE_CONTEXT_FIELDS.some((field) => field === key)) continue;
                const actual = after.attrs[key];
                if (JSON.stringify(actual ?? null) !== JSON.stringify(value ?? null)) {
                    throw new Error(`Plan transition ${operation} did not persist ${key}.`);
                }
            }
            return attrs;
        },
    });
}

/** Record the Code Review outcome without exposing an arbitrary metadata transition. */
export async function recordPlanHumanReview(
    cwd: string,
    planName: string,
    metadata: PlanHumanReviewMetadata,
): Promise<void> {
    const result = await runPlanFrontMatterTransition({
        projectRoot: cwd,
        planName,
        operation: "validation_human_review_metadata",
        updates: {
            humanReviewMode: metadata.humanReviewMode,
            humanReviewDecision: metadata.humanReviewDecision,
            humanReviewedAt: metadata.humanReviewedAt,
        },
    });
    if (result.status !== "committed") throw new Error(result.message || "Code Review outcome needs recovery.");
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

type ImplementationCheckpointEvidence = { implementationCommit?: string };

interface ImplementationTransitionReceipt<T> {
    checkpointProof: ImplementationCheckpointEvidence;
    postconditions: { planEvent: "implementation_finished"; registryStatus: "completed" };
    value: T;
}

/**
 * Semantic boundary for settling an implementation checkpoint. Callers provide
 * the already-captured checkpoint proof plus the bounded implementation effect;
 * the journal records the intended postcondition for recovery/doctor scans.
 */
export async function runImplementationCheckpointTransition<T>(
    opts: TransitionOptionsBase & {
        checkpointProof?: ImplementationCheckpointEvidence;
        resumeInterrupted?: boolean;
        checkpoint: (ctx: EffectTransitionContext) => Promise<T>;
    },
): Promise<TransitionResult<ImplementationTransitionReceipt<T>>> {
    const resources: TransitionResource[] = [{ kind: "plan", id: opts.planName }];
    if (opts.worktreeId) resources.push({ kind: "attempt", id: opts.worktreeId });
    return await runSemanticTransition<ImplementationTransitionReceipt<T>>({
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

type ValidationOutcome = "passed" | "failed" | "retry" | "merge_failed";

type ValidationTransitionEvidence = { reason?: string };

interface ValidationTransitionReceipt<T> {
    proof: ValidationTransitionEvidence;
    postconditions: { outcome: ValidationOutcome };
    value: T;
}

/**
 * Semantic boundary for validation pass/fail/retry outcomes.
 */
export async function runValidationOutcomeTransition<T>(
    opts: TransitionOptionsBase & {
        outcome: ValidationOutcome;
        proof?: ValidationTransitionEvidence;
        settle: (ctx: EffectTransitionContext) => Promise<T>;
    },
): Promise<TransitionResult<ValidationTransitionReceipt<T>>> {
    const resources: TransitionResource[] = [{ kind: "catalog" }, { kind: "plan", id: opts.planName }];
    if (opts.worktreeId) resources.push({ kind: "attempt", id: opts.worktreeId });
    if (opts.targetRef) resources.push({ kind: "target_ref", id: opts.targetRef });
    return await runSemanticTransition<ValidationTransitionReceipt<T>>({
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

interface EpicDecompositionEvidence {
    childNames?: string[];
    alreadyReady?: boolean;
}

interface EpicDecompositionFinalizeRequest<T> extends TransitionOptionsBase {
    childPlanNames: readonly string[];
    finalize: () => Promise<T & EpicDecompositionEvidence>;
}

/**
 * Semantic boundary for Epic decomposition finalization.
 */
export async function runEpicDecompositionFinalizeTransition<T>(
    opts: EpicDecompositionFinalizeRequest<T>,
): Promise<TransitionResult<T & EpicDecompositionEvidence>> {
    return await runSemanticTransition({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: "epic_decomposition_finalize",
        resources: [
            { kind: "catalog" },
            { kind: "plan", id: opts.planName },
            ...opts.childPlanNames.map((id) => ({ kind: "plan" as const, id })),
        ],
        expectedRevision: opts.expectedRevision,
        apply: async (ctx) => {
            const value = await opts.finalize();
            await ctx.markEffect("decomposition_finalized", {
                children: Array.isArray(value?.childNames) ? value.childNames : [],
                alreadyReady: Boolean(value?.alreadyReady),
            });
            return value;
        },
    });
}

type CheckoutRecoveryEffect =
    | "recovery_discard_complete"
    | "recovery_discard_retained"
    | "recovery_discard_registry_settled"
    | "recovery_recreate_registry_settled"
    | "user_verified_cleanup_complete"
    | "user_verified_cleanup_retained"
    | "user_verified_primary_selected";

type CheckoutRecoveryAction = "recover" | "reset" | "recreate" | "abandon";

interface ActionTransitionReceipt<T, Action extends CheckoutRecoveryAction | "archive" | "restore"> {
    postconditions: { action: Action };
    value: T;
}

interface CheckoutRecoveryRequest<T> extends TransitionOptionsBase {
    action: CheckoutRecoveryAction;
    recover: (ctx: RollbackTransitionContext<CheckoutRecoveryEffect>) => Promise<T>;
}

/**
 * Semantic boundary for recovery/reset/recreate/abandon actions.
 */
export async function runRecoveryTransition<T>(
    opts: CheckoutRecoveryRequest<T>,
): Promise<TransitionResult<ActionTransitionReceipt<T, CheckoutRecoveryAction>>> {
    const resources: TransitionResource[] = [{ kind: "plan", id: opts.planName }];
    if (opts.worktreeId) resources.push({ kind: "attempt", id: opts.worktreeId });
    return await runSemanticTransition<ActionTransitionReceipt<T, CheckoutRecoveryAction>>({
        projectRoot: opts.projectRoot,
        planName: opts.planName,
        worktreeId: opts.worktreeId,
        operation: `recovery_${opts.action}`,
        resources,
        supersedesUnresolved: true,
        expectedRevision: opts.expectedRevision,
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

interface CheckoutArchiveRequest<T> extends TransitionOptionsBase {
    action: "archive" | "restore";
    move: (ctx: BaseTransitionContext) => Promise<T>;
}

/**
 * Semantic boundary for archive/restore file movement.
 */
export async function runArchiveTransition<T>(
    opts: CheckoutArchiveRequest<T>,
): Promise<TransitionResult<ActionTransitionReceipt<T, "archive" | "restore">>> {
    if (!currentPackageProject() && inspectLocalHomeStore(opts.projectRoot).kind === "local")
        return await withLocalProjectAction(opts.projectRoot, () => runArchiveTransition(opts));
    const source =
        opts.action === "archive"
            ? (await checkoutPlanLocations.inspect(opts.projectRoot, opts.planName)).plan
            : await loadArchivedPlan(opts.projectRoot, opts.planName);
    const projectRoot = source ? getPlanDocumentRoot(source.path) : opts.projectRoot;
    return await runSemanticTransition<ActionTransitionReceipt<T, "archive" | "restore">>({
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
