import { readdir, rm } from "node:fs/promises";
import { atomicWriteTextFile, syncDirectory } from "@runwield/resources/fs";
import { join } from "node:path";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { assertManagedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { isNonterminalWorktreeStatus } from "@runwield/project-runtime/registry-inspection";
import { projects } from "@runwield/projects";
import type { TransitionResource } from "./checkout-locks.ts";
import type { RecoveryExecutionRecord } from "./execution.ts";
import { isPlanEvent } from "./lifecycle.ts";
import {
    isTransitionJournalId,
    managedRecreatePending,
    compactError,
    readTransitionJournalFile,
    type ManagedRecreateIntent,
    type TransitionJournalEffect,
    type TransitionJournalRecord,
    UnverifiedTransitionJournalError,
} from "./transition-journal.ts";

const operationIdPattern = /^[a-f0-9-]{36}$/;
const baseCommitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Immutable operation identity and the original reservation saved before recreation started. */
export interface ManagedRecreateJournal {
    operationId: string;
    planId: string;
    expectedRevision: string;
    committed: boolean;
    intent: ManagedRecreateIntent;
    original: RecoveryExecutionRecord;
    effects: ManagedRecreateEffects;
    supersededTransitionIds: readonly string[];
}

/** Validated progress of the executor's saved recreation, including interrupted effects. */
export interface ManagedRecreateEffects {
    prepared: boolean;
    pathRemoved: boolean;
    branchRetained?: boolean;
    discarded?: RecordedDiscard;
    created?: ReplacementEffect;
    settled?: ReplacementEffect;
}

/** The journal proves what happened to the old branch. */
export interface RecordedDiscard {
    retained: boolean;
}

/** The exact registry path and baseline recorded by the replacement executor. */
export interface ReplacementEffect {
    worktreeId: string;
    path: string;
    branch: string;
    baseCommit: string;
}

/** Names the Plan that owns a recreation on this execution host. */
export interface ManagedRecreationPlan {
    planName: string;
    planId: string;
}

interface PriorTransition {
    id: string;
    bytes: string;
}

const recoverableStates = ["prepared", "applying", "verifying", "needs_recovery", "committed"];

function hostJournalLocation(cwd: string) {
    const owner = projects.checkout.inspect(cwd);
    if (owner.kind !== "existing") throw new Error("The execution Project identity is unavailable.");
    return {
        directory: resolveProjectRuntimeLayout(cwd).selected.transitionJournalsDir,
        home: owner.identity.executionAccountHome,
        identity: owner.identity,
    };
}

async function readRecord(cwd: string, operationId: string) {
    if (!isTransitionJournalId(operationId)) throw new Error("Execution recovery has no valid host operation ID.");
    const { directory, home, identity } = hostJournalLocation(cwd);
    const path = join(directory, `${operationId}.json`);
    await assertManagedRuntimePath(path, home).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") throw error;
        throw new UnverifiedTransitionJournalError(compactError(error));
    });
    const record = await readTransitionJournalFile(path);
    const source = record.packageSource;
    if (
        source &&
        (source.projectId !== identity.projectId ||
            source.repositoryId !== identity.repositoryId ||
            source.personalOwner?.identity !== identity.personalOwner.identity ||
            source.personalOwner?.kind !== identity.personalOwner.kind)
    )
        throw new UnverifiedTransitionJournalError(
            "The host recovery journal belongs to another execution Project.",
            record,
        );
    return record;
}

function readRecreationEffects(
    effects: readonly TransitionJournalEffect[],
    intent: ManagedRecreateIntent,
    original: RecoveryExecutionRecord,
): ManagedRecreateEffects {
    const saved: ManagedRecreateEffects = { prepared: false, pathRemoved: false };
    const invalid = () => new Error("The host operation does not link the discarded and replacement attempts.");
    let pathRecordedSinceDisposition = false;
    for (const effect of effects) {
        const proof = effect?.proof;
        const matchesOriginal =
            proof?.worktreeId === original.id &&
            (proof.path === undefined || proof.path === original.path) &&
            (proof.branch === undefined || proof.branch === original.branch) &&
            (proof.baseCommit === undefined || proof.baseCommit === original.baseCommit);
        switch (effect?.effect) {
            case "recovery_recreate_prepared":
                if (saved.prepared || !matchesOriginal) throw invalid();
                saved.prepared = true;
                break;
            case "recovery_discard_path_removed":
                if (!saved.prepared || saved.discarded || !matchesOriginal) throw invalid();
                // Older writers start each retry by recording this path again until discard settlement.
                pathRecordedSinceDisposition = true;
                saved.pathRemoved = true;
                break;
            case "recovery_discard_retained":
            case "recovery_discard_complete": {
                const retained = effect.effect === "recovery_discard_retained";
                if (
                    !saved.prepared ||
                    saved.discarded ||
                    !matchesOriginal ||
                    (proof?.retained !== undefined && proof.retained !== retained) ||
                    (saved.branchRetained !== undefined &&
                        (!pathRecordedSinceDisposition || saved.branchRetained !== retained))
                )
                    throw invalid();
                saved.branchRetained = retained;
                pathRecordedSinceDisposition = false;
                break;
            }
            case "recovery_discard_registry_settled":
                if (
                    !saved.prepared ||
                    saved.discarded ||
                    !matchesOriginal ||
                    typeof proof?.retained !== "boolean" ||
                    (saved.branchRetained !== undefined && saved.branchRetained !== proof.retained)
                )
                    throw invalid();
                saved.discarded = { retained: proof.retained };
                break;
            case "recovery_recreate_git_worktree_created":
            case "recovery_recreate_registry_settled": {
                if (
                    !saved.discarded ||
                    proof?.worktreeId !== intent.replacementAttemptId ||
                    proof.baseCommit !== intent.baseCommit ||
                    typeof proof.path !== "string" ||
                    !proof.path.startsWith("/") ||
                    proof.path === original.path ||
                    typeof proof.branch !== "string" ||
                    !proof.branch ||
                    proof.branch === original.branch
                )
                    throw invalid();
                const replacement = {
                    worktreeId: proof.worktreeId,
                    path: proof.path,
                    branch: proof.branch,
                    baseCommit: proof.baseCommit,
                };
                if (effect.effect === "recovery_recreate_git_worktree_created") {
                    if (saved.created) throw invalid();
                    saved.created = replacement;
                } else {
                    if (
                        saved.created?.path !== replacement.path ||
                        saved.created.branch !== replacement.branch ||
                        saved.settled
                    )
                        throw invalid();
                    saved.settled = replacement;
                }
                break;
            }
        }
    }
    return saved;
}

function savedSupersededIds(record: TransitionJournalRecord): string[] {
    const ids = record.beforeFacts?.supersededTransitionIds;
    if (ids === undefined) return [];
    if (
        !Array.isArray(ids) ||
        ids.some((id) => typeof id !== "string" || !isTransitionJournalId(id) || id === record.transitionId) ||
        new Set(ids).size !== ids.length
    )
        throw new Error("Managed worktree recreation journal names invalid prior operations.");
    return ids;
}

function normalizeRecreation(record: TransitionJournalRecord, scope: ManagedRecreationPlan): ManagedRecreateJournal {
    const { planName, planId } = scope;
    const intent = record.intendedPostconditions?.managedRecreation;
    const plan = record.beforeFacts?.plan;
    const originalFacts = record.beforeFacts?.worktreeRegistry?.filter((fact) => fact.id === intent?.originalAttemptId);
    const original = originalFacts?.length === 1 ? originalFacts[0].entry : undefined;
    if (
        record.operation !== "recovery_recreate" ||
        record.planName !== planName ||
        !record.transitionId ||
        !operationIdPattern.test(record.transitionId) ||
        !record.state ||
        !recoverableStates.includes(record.state) ||
        typeof intent?.originalAttemptId !== "string" ||
        !intent.originalAttemptId ||
        !/^[a-f0-9]{8}$/.test(intent.replacementAttemptId) ||
        intent.replacementAttemptId === intent.originalAttemptId ||
        typeof intent.baseBranch !== "string" ||
        !intent.baseBranch ||
        !baseCommitPattern.test(intent.baseCommit) ||
        plan?.planId !== planId ||
        typeof plan.revision !== "string" ||
        !plan.revision ||
        (record.packageSource?.planId !== undefined && record.packageSource.planId !== planId) ||
        original?.planId !== planId ||
        (original.id !== undefined && original.id !== intent.originalAttemptId) ||
        original.planName !== planName ||
        typeof original.path !== "string" ||
        !original.path.startsWith("/") ||
        typeof original.branch !== "string" ||
        !original.branch ||
        typeof original.baseCommit !== "string" ||
        !original.baseCommit ||
        !original.status ||
        !isNonterminalWorktreeStatus(original.status) ||
        !Array.isArray(record.completedEffects)
    )
        throw new Error("The host recreation journal does not prove the original Plan attempt.");
    const originalRecord: RecoveryExecutionRecord = {
        ...original,
        id: intent.originalAttemptId,
        planId,
        planName,
        path: original.path,
        branch: original.branch,
        status: original.status,
    };
    const effects = readRecreationEffects(record.completedEffects, intent, originalRecord);
    if (record.state === "committed" && !effects.settled)
        throw new Error("The committed host journal does not prove a settled recreation.");
    return {
        operationId: record.transitionId,
        planId,
        expectedRevision: plan.revision,
        committed: record.state === "committed",
        intent,
        original: originalRecord,
        effects,
        supersededTransitionIds: savedSupersededIds(record),
    };
}

async function* discoverScopedJournals(cwd: string, claimsScope: (record: TransitionJournalRecord) => boolean) {
    const { directory, home } = hostJournalLocation(cwd);
    await assertManagedRuntimePath(directory, home);
    const files = await readdir(directory, { withFileTypes: true }).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    });
    for (const file of files) {
        if (!file.isFile() || !file.name.endsWith(".json")) continue;
        const id = file.name.slice(0, -5);
        if (!isTransitionJournalId(id)) continue;
        try {
            const record = await readRecord(cwd, id);
            if (claimsScope(record)) yield record;
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
            if (error instanceof UnverifiedTransitionJournalError && (!error.record || !claimsScope(error.record)))
                continue;
            throw error;
        }
    }
}

/** Find the open recreation for this Plan, refusing competing host operations. */
async function findRecreation(cwd: string, scope: ManagedRecreationPlan): Promise<ManagedRecreateJournal | null> {
    let found: ManagedRecreateJournal | null = null;
    for await (const record of discoverScopedJournals(
        cwd,
        (record) =>
            managedRecreatePending(record) &&
            (record.planName === scope.planName ||
                record.beforeFacts?.plan?.planId === scope.planId ||
                overlapsRecreation(record, scope.planName)),
    )) {
        if (found) throw new Error("Several host recreation journals claim this Plan.");
        found = normalizeRecreation(record, scope);
    }
    return found;
}

function recreationResources(planName: string, originalId: string, replacementId: string): TransitionResource[] {
    return [
        { kind: "plan", id: planName },
        { kind: "attempt", id: originalId },
        { kind: "attempt", id: replacementId },
    ];
}

function overlapsRecreation(record: TransitionJournalRecord, planName: string, originalId?: string) {
    return (
        Array.isArray(record.resources) &&
        record.resources.some(
            (resource) =>
                (resource?.kind === "plan" && resource.id === planName) ||
                (originalId !== undefined && resource?.kind === "attempt" && resource.id === originalId),
        )
    );
}

const retainedTransitionOperations = new Set([
    "collaboration_clear",
    "collaboration_update",
    "epic_decomposition_finalize",
    "execution_preparation",
    "implementation_checkpoint",
    "plan_archive",
    "plan_restore",
    "plan_review_approved",
    "plan_review_feedback",
    "plan_review_write",
    "recovery_abandon",
    "recovery_metadata_refresh",
    "recovery_recover",
    "recovery_recreate",
    "recovery_reset",
    "review_reopened",
    "sequence_review_approved",
    "sequence_review_feedback",
    "validation_failed",
    "validation_human_review_metadata",
    "validation_merge_failed",
    "validation_passed",
    "validation_retry",
    "work_record_backlink",
]);

function isRetainedTransitionOperation(value?: string) {
    return (
        typeof value === "string" &&
        (retainedTransitionOperations.has(value) ||
            (value.startsWith("plan_event:") && isPlanEvent(value.slice("plan_event:".length))))
    );
}

function ownsSupersededTransition(
    cwd: string,
    record: TransitionJournalRecord,
    original: RecoveryExecutionRecord,
): boolean {
    const { planName, planId } = original;
    if (
        managedRecreatePending(record) ||
        !isRetainedTransitionOperation(record.operation) ||
        !record.state ||
        !recoverableStates.includes(record.state) ||
        record.planName !== planName ||
        !Array.isArray(record.resources) ||
        !overlapsRecreation(record, planName, original.id) ||
        (record.version !== undefined && record.version !== 1)
    )
        return false;
    const allowedResourceRoots = new Set([cwd, original.path]);
    const resourceKeys = new Set<string>();
    for (const resource of record.resources) {
        if (!resource || (resource.root !== undefined && !allowedResourceRoots.has(resource.root))) return false;
        switch (resource.kind) {
            case "catalog":
                if (resource.id !== undefined) return false;
                break;
            case "plan":
                if (resource.id !== planName) return false;
                break;
            case "attempt":
                if (resource.id !== original.id) return false;
                break;
            case "target_ref":
                if (typeof resource.id !== "string" || !resource.id || resource.id.includes("\0")) return false;
                break;
            default:
                return false;
        }
        const key = `${resource.kind}:${resource.id ?? ""}:${resource.root ?? ""}`;
        if (resourceKeys.has(key)) return false;
        resourceKeys.add(key);
    }
    const boundPlanIds: string[] = [];
    for (const facts of [record.beforeFacts, record.before]) {
        if (facts === undefined) continue;
        if (!facts || typeof facts !== "object" || Array.isArray(facts)) return false;
        if (facts.plan !== undefined && (!facts.plan || typeof facts.plan !== "object" || Array.isArray(facts.plan)))
            return false;
        for (const id of [facts.planId, facts.plan?.planId]) {
            if (id !== undefined) boundPlanIds.push(id);
        }
        if (facts.worktreeRegistry === undefined) continue;
        if (!Array.isArray(facts.worktreeRegistry)) return false;
        const attempts = new Set<string>();
        for (const fact of facts.worktreeRegistry) {
            if (
                !fact ||
                fact.id !== original.id ||
                attempts.has(fact.id) ||
                !record.resources.some((resource) => resource.kind === "attempt" && resource.id === fact.id)
            )
                return false;
            attempts.add(fact.id);
            const entry = fact.entry;
            if (entry === null) continue;
            if (
                !entry ||
                typeof entry !== "object" ||
                Array.isArray(entry) ||
                (entry.id !== undefined && entry.id !== fact.id) ||
                (entry.planName !== undefined && entry.planName !== planName) ||
                (entry.path !== undefined && entry.path !== original.path) ||
                (entry.branch !== undefined && entry.branch !== original.branch)
            )
                return false;
            if (entry.planId !== undefined) boundPlanIds.push(entry.planId);
        }
    }
    if (record.packageSource?.planId !== undefined) boundPlanIds.push(record.packageSource.planId);
    if (
        record.completedEffects !== undefined &&
        (!Array.isArray(record.completedEffects) ||
            record.completedEffects.some(
                (effect) =>
                    !effect ||
                    typeof effect.effect !== "string" ||
                    !effect.effect ||
                    (effect.proof !== undefined &&
                        (!effect.proof || typeof effect.proof !== "object" || Array.isArray(effect.proof))),
            ))
    )
        return false;
    return boundPlanIds.length > 0 && boundPlanIds.every((id) => id === planId);
}

/** Validate the predecessor journals the historical operation explicitly replaced. */
async function verifySuperseded(cwd: string, journal: ManagedRecreateJournal): Promise<PriorTransition[]> {
    const checked: PriorTransition[] = [];
    for (const id of journal.supersededTransitionIds) {
        const prior = await readRecord(cwd, id).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                if (journal.committed) return null;
                throw new Error(`Managed worktree recreation is missing a named predecessor (${id}).`);
            }
            throw error;
        });
        if (!prior) continue;
        if (!ownsSupersededTransition(cwd, prior, journal.original))
            throw new Error("Managed worktree recreation cannot supersede an unrelated or unproven transition.");
        checked.push({ id, bytes: JSON.stringify(prior) });
    }
    return checked;
}

/** Record completion before retiring verified journals from the original checkout layout. */
async function retireRecreation(
    cwd: string,
    journal: ManagedRecreateJournal,
    previous: PriorTransition[],
): Promise<void> {
    const record = await readRecord(cwd, journal.operationId);
    const scope = { planName: journal.original.planName, planId: journal.planId };
    const settled = normalizeRecreation(record, scope);
    if (JSON.stringify(settled) !== JSON.stringify(journal))
        throw new Error("The saved worktree recreation changed before retirement.");
    const checked = await verifySuperseded(cwd, settled);
    if (checked.some(({ id, bytes }) => !previous.some((prior) => prior.id === id && prior.bytes === bytes)))
        throw new Error("A superseded transition changed while worktree recreation was running.");
    const { directory } = hostJournalLocation(cwd);
    const operationPath = join(directory, `${journal.operationId}.json`);
    if (!settled.committed)
        await atomicWriteTextFile(
            operationPath,
            `${JSON.stringify({ ...record, state: "committed", committedAt: new Date().toISOString() }, null, 2)}\n`,
        );
    for (const { id, bytes } of checked) {
        if (JSON.stringify(await readRecord(cwd, id)) !== bytes)
            throw new Error("A superseded transition changed before retirement.");
        await rm(join(directory, `${id}.json`));
    }
    await syncDirectory(directory);
    await rm(operationPath);
    await syncDirectory(directory);
}

/** Internal managed recovery journal operations. */
export const executionRecoveryJournal = {
    recreationResources,
    findRecreation,
    verifySuperseded,
    retireRecreation,
};
