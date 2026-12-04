import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import { inspectCommitAtRef } from "@runwield/project-runtime/publication-git";
import type { WorktreeRegistryInspection } from "@runwield/project-runtime/registry-inspection";
import { inspectAttachedWorktreeHead, inspectEntryGit } from "@runwield/project-runtime/retained-worktree-git";
import {
    executionWorktreePathExists,
    inspectCheckoutWorktreeRegistry,
} from "@runwield/project-runtime/retained-worktrees";
import { atomicWriteTextFile } from "@runwield/resources/fs";
import { bindCheckoutPlanRead, readWorkflowPlanStrict } from "./project-plan-read-access.ts";
import { isRetainedSequenceJournal, reconcileRetainedSequenceJournal } from "./retained-sequence-journal.ts";
import {
    activeTransitionIds,
    applyJournalReconciliations,
    compactError,
    enteredTransitionJournalDir,
    getTransitionJournalPath,
    isTransitionJournalId,
    listTransitionRecoveryRecords,
    managedRecreatePending,
    metadataOnlyJournalVerdict,
    readTransitionJournalFile,
    reconcileRecordedJournal,
    recordedTransitionEffects,
    removeJournal,
    type JournalReconciliation,
    type TransitionJournalEffect,
    type TransitionJournalRecord,
    type TransitionRecoveryAction,
} from "./transition-journal.ts";

interface JournalScope {
    /** Match the Plan or a verified Sequence journal that includes it. */
    planName?: string;
}

interface JournalListOptions extends JournalScope {
    /** Read only the current layout. Live reads can adopt legacy runtime storage. */
    diagnostic?: boolean;
}

interface TransitionReconciliationOptions extends JournalScope {
    /** Inspect without writing or adopting runtime storage when false. Defaults to true. */
    apply?: boolean;
    /** Checkout that owns the registry and Git evidence when the journal is in a linked worktree. */
    evidenceProjectRoot?: string;
}

interface EffectVerdict {
    settled: boolean;
    reason: string;
    /** The effect may have left unsaved work. */
    destructive?: true;
}

/** Evidence and verdict for one interrupted transition. */
export interface TransitionReconciliation extends JournalReconciliation {
    planName?: string;
    operation?: string;
    state?: string;
    effects?: Array<TransitionJournalEffect & { verdict: EffectVerdict }>;
    recoveryActions?: TransitionRecoveryAction[];
    path?: string;
}

interface TransitionRecoveryResult {
    /** Journals retired after all recorded effects settled. */
    closed: TransitionReconciliation[];
    /** Journals still on disk. During inspection each includes whether recovery can close it. */
    remaining: TransitionReconciliation[];
}

interface AttestationOptions {
    note?: string;
}

interface AttestationResult {
    closed: boolean;
    archivedPath?: string;
    reason?: string;
}

const completionMarkers = new Set([
    "execution_prepared",
    "implementation_checkpoint_settled",
    "validation_outcome_settled",
    "decomposition_finalized",
    "review_reopened_settled",
    "archive_archive_settled",
    "archive_restore_settled",
    "recovery_recover_settled",
    "recovery_reset_settled",
    "recovery_recreate_settled",
    "recovery_abandon_settled",
    "plan_event_recorded",
]);

const registryUpdates = new Set([
    "worktree_registry_updated",
    "worktree_registry_settled",
    "worktree_registry_abandoned",
    "recovery_recreate_registry_settled",
]);

const worktreeCreations = new Set([
    "git_worktree_created",
    "git_worktree_reused",
    "recovery_recreate_git_worktree_created",
]);

function jsonRecord(value: JsonValue | undefined): JsonRecord | undefined {
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

interface SequencePlanRevision {
    planName: string;
    beforeRevision: string;
    afterRevision: string;
}

function sequencePlanRevision(value: JsonValue): SequencePlanRevision | undefined {
    const { planName, beforeRevision, afterRevision } = jsonRecord(value) ?? {};
    if (typeof planName === "string" && typeof beforeRevision === "string" && typeof afterRevision === "string")
        return { planName, beforeRevision, afterRevision };
}

type ReadPlan = ReturnType<typeof planReader>;

function planReader(root: string) {
    try {
        const read = bindCheckoutPlanRead(root);
        return (name: string) => read((cwd) => readWorkflowPlanStrict(cwd, name));
    } catch (error) {
        return () => Promise.reject(error);
    }
}

async function proveSequence(value: JsonValue | undefined, readPlan: ReadPlan): Promise<EffectVerdict> {
    const members = Array.isArray(value) ? value.map(sequencePlanRevision) : [];
    const plans = members.filter((member) => member !== undefined);
    if (!plans.length || plans.length !== members.length) {
        return { settled: false, reason: "Sequence journal has no complete document set" };
    }
    const states = await Promise.all(
        plans.map(async ({ planName, beforeRevision, afterRevision }) => {
            const loaded = await readPlan(planName);
            return {
                planName,
                before: loaded.kind === "loaded" && loaded.revision === beforeRevision,
                after: loaded.kind === "loaded" && loaded.revision === afterRevision,
            };
        }),
    );
    if (states.every((state) => state.before) || states.every((state) => state.after)) {
        return { settled: true, reason: "every Sequence document matches the complete before or after decision" };
    }
    const detail = states.map(
        ({ planName, before, after }) => `${planName} (${before ? "before" : after ? "after" : "changed"})`,
    );
    return {
        settled: false,
        reason: `Sequence review is incomplete. Preserve new edits and restore the complete before set or finish the after set recorded in this journal before resuming: ${detail.join(", ")}`,
    };
}

interface RepositoryEvidence {
    projectRoot: string;
    registry(): Promise<WorktreeRegistryInspection>;
}

function repositoryEvidence(projectRoot: string): RepositoryEvidence {
    let registry: Promise<WorktreeRegistryInspection> | undefined;
    return {
        projectRoot,
        registry: () => (registry ??= inspectCheckoutWorktreeRegistry(projectRoot)),
    };
}

async function proveRegistryEffect(
    effect: TransitionJournalEffect,
    evidence: RepositoryEvidence,
): Promise<EffectVerdict> {
    const proof = jsonRecord(effect.proof) ?? {};
    const worktreeId = typeof proof.worktreeId === "string" ? proof.worktreeId : undefined;
    const registry = await evidence.registry();

    if (registry.readError || registry.integrityIssues.some(({ ids }) => !ids.length)) {
        return { settled: false, reason: "the worktree registry cannot confirm recorded attempts or their absence" };
    }
    const entry = registry.entries.find(({ id }) => id === worktreeId);

    if (worktreeCreations.has(effect.effect)) {
        const path = typeof proof.path === "string" ? proof.path : undefined;
        if (!path) return { settled: false, reason: "the record names no worktree path to inspect" };
        const exists = await executionWorktreePathExists(path).catch(() => undefined);
        if (exists === undefined) return { settled: false, reason: `worktree path ${path} could not be inspected` };
        if (!exists) return { settled: true, reason: `worktree ${path} does not exist, so nothing was left behind` };
        const claims = registry.entries.filter((entry) => entry.path === path);
        const [claim] = claims;
        if (
            claims.length === 1 &&
            (worktreeId === undefined || claim.id === worktreeId) &&
            !registry.integrityIssues.some(({ ids }) => ids.includes(claim.id))
        ) {
            return { settled: true, reason: `worktree ${path} exists and the registry tracks it` };
        }
        return {
            settled: false,
            reason: `worktree ${path} exists but no unambiguous registry attempt claims it, so it may hold unsaved work`,
            destructive: true,
        };
    }
    if (worktreeId && registry.integrityIssues.some(({ ids }) => ids.includes(worktreeId))) {
        return { settled: false, reason: "the worktree registry could not uniquely confirm this attempt" };
    }

    if (registryUpdates.has(effect.effect)) {
        // Registry replacement is atomic. Either the entire update landed or there is nothing partial to repair.
        if (!worktreeId) return { settled: true, reason: "no attempt named, so no registry row is outstanding" };
        return {
            settled: true,
            reason: entry
                ? `registry attempt ${worktreeId} reads ${entry.status} and registry writes are atomic, so no partial update is outstanding`
                : `attempt ${worktreeId} is not in the registry, so the recorded status change has nothing left to apply`,
        };
    }

    if (effect.effect === "planning_refresh_prepared") {
        const { beforeHead, afterHead } = proof;
        if (entry?.status !== "planning" || typeof beforeHead !== "string" || typeof afterHead !== "string") {
            return { settled: false, reason: "planning refresh has no tracked planning attempt or commit pair" };
        }
        const git = await inspectAttachedWorktreeHead(evidence.projectRoot, entry);
        const settled = git.kind === "attached" && (git.headCommit === beforeHead || git.headCommit === afterHead);
        return {
            settled,
            reason: settled
                ? "planning branch retains the complete before or after snapshot"
                : "planning branch moved beyond the recorded refresh or could not be verified",
        };
    }

    if (effect.effect === "planning_target_refreshed") {
        const { baseCommit } = proof;
        if (entry?.status === "planning" && typeof baseCommit === "string" && baseCommit === entry.baseCommit) {
            const git = await inspectEntryGit(evidence.projectRoot, entry);
            if (git.kind === "attached") {
                return { settled: true, reason: "planning baseline and Git history include the refreshed target" };
            }
        }
        return { settled: false, reason: "planning target refresh cannot be confirmed" };
    }

    // Older checkpoints recorded only an attempt and a commit. A recorded branch must also match.
    const { preparationCommit, worktreeBranch } = proof;
    if (
        !entry ||
        typeof preparationCommit !== "string" ||
        (worktreeBranch !== undefined && worktreeBranch !== entry.branch)
    ) {
        return { settled: false, reason: "the preparation checkpoint has no matching registered attempt and commit" };
    }
    const git = await inspectEntryGit(evidence.projectRoot, entry);
    const settled =
        git.kind === "attached" &&
        (await inspectCommitAtRef(evidence.projectRoot, git.headCommit, preparationCommit)).kind === "contained";
    return {
        settled,
        reason: settled
            ? "recorded preparation commit is retained in the attempt"
            : "preparation commit cannot be confirmed in the registered attempt",
    };
}

async function proveEffect(
    effect: TransitionJournalEffect,
    planName: string | undefined,
    readPlan: ReadPlan,
    evidence: RepositoryEvidence,
): Promise<EffectVerdict> {
    if (effect.effect === "sequence_review_prepared") {
        return await proveSequence(jsonRecord(effect.proof)?.plans, readPlan);
    }
    if (effect.effect === "sequence_review_accepted") {
        return {
            settled: true,
            reason: "the complete decision was accepted; document proof is checked separately, and dispatch requires transition commit",
        };
    }
    if (
        registryUpdates.has(effect.effect) ||
        worktreeCreations.has(effect.effect) ||
        effect.effect === "planning_refresh_prepared" ||
        effect.effect === "planning_target_refreshed" ||
        effect.effect === "execution_preparation_checkpoint_settled"
    ) {
        return await proveRegistryEffect(effect, evidence);
    }
    if (completionMarkers.has(effect.effect)) {
        if (!planName) return { settled: false, reason: "the record names no Plan to confirm" };
        const loaded = await readPlan(planName);
        if (loaded.kind !== "loaded") {
            return { settled: false, reason: `Plan ${planName} cannot be read (${loaded.kind})` };
        }
        return {
            settled: true,
            reason: `the operation had already applied and proved itself when it was interrupted; Plan ${planName} reads ${loaded.attrs.status ?? "an unset status"}`,
        };
    }
    return { settled: false, reason: `RunWield has no evidence rule for the effect ${effect.effect}` };
}

/** A verified Sequence interruption owns the named child resources as well as its parent. */
function namesPlan(record: TransitionJournalRecord, planName: string): boolean {
    return (
        record.planName === planName ||
        (isRetainedSequenceJournal(record) &&
            Array.isArray(record.resources) &&
            record.resources.some((resource) => resource?.kind === "plan" && resource.id === planName))
    );
}

async function list(projectRoot: string, { diagnostic, planName }: JournalListOptions = {}) {
    const records = await listTransitionRecoveryRecords(projectRoot, { diagnostic });
    return planName === undefined ? records : records.filter((record) => namesPlan(record, planName));
}

async function reconcile(
    projectRoot: string,
    { apply = true, planName, evidenceProjectRoot = projectRoot }: TransitionReconciliationOptions = {},
): Promise<TransitionRecoveryResult> {
    const active = activeTransitionIds();
    const records = (await list(projectRoot, { diagnostic: !apply, planName })).filter(
        (record) => !active.has(String(record.transitionId || "")),
    );
    if (!records.length) return { closed: [], remaining: [] };

    const evidence = repositoryEvidence(evidenceProjectRoot);
    const readPlan = planReader(projectRoot);
    const reconciliations: TransitionReconciliation[] = [];
    for (const record of records) {
        const transitionId =
            typeof record.transitionId === "string" && isTransitionJournalId(record.transitionId)
                ? record.transitionId
                : "";
        const planName = typeof record.planName === "string" ? record.planName : undefined;
        const operation = typeof record.operation === "string" ? record.operation : undefined;
        const state = typeof record.state === "string" ? record.state : undefined;
        const path =
            typeof record.path === "string"
                ? record.path
                : transitionId
                  ? getTransitionJournalPath(projectRoot, transitionId)
                  : undefined;
        const recoveryActions = Array.isArray(record.recoveryActions)
            ? record.recoveryActions.filter(
                  (action) => typeof action?.label === "string" && typeof action.description === "string",
              )
            : undefined;
        const base = { transitionId, planName, operation, state, recoveryActions, path };

        if (!transitionId) {
            reconciliations.push({
                ...base,
                resolvable: false,
                reason: record.error || "journal file is unreadable or has no valid id",
            });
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
            reconciliations.push({ ...base, ...retainedSequence });
            continue;
        }
        const verdict = await reconcileRecordedJournal(record, apply);
        if (verdict) {
            reconciliations.push({ ...base, ...verdict });
            continue;
        }
        const completedEffects = recordedTransitionEffects(record);
        if (completedEffects.length) {
            const effects = [];
            for (const effect of completedEffects) {
                effects.push({ ...effect, verdict: await proveEffect(effect, planName, readPlan, evidence) });
            }
            const unsettled = effects.filter(({ verdict }) => !verdict.settled);
            reconciliations.push({
                ...base,
                effects,
                resolvable: !unsettled.length,
                reason: unsettled.length
                    ? unsettled.map(({ effect, verdict }) => `${effect}: ${verdict.reason}`).join("; ")
                    : effects.map(({ effect, verdict }) => `${effect} (${verdict.reason})`).join("; "),
            });
            continue;
        }
        if (!planName) {
            reconciliations.push({ ...base, resolvable: false, reason: "no Plan recorded; cannot prove Plan state" });
            continue;
        }
        const current = await readPlan(planName).catch(() => null);
        reconciliations.push({
            ...base,
            ...metadataOnlyJournalVerdict(record, current?.kind === "loaded" ? current : null),
        });
    }
    if (apply) await applyJournalReconciliations(projectRoot, records, reconciliations);
    return {
        closed: reconciliations.filter(({ resolved }) => resolved),
        remaining: reconciliations.filter(({ resolved }) => !resolved),
    };
}

async function attest(
    projectRoot: string,
    transitionId: string,
    { note }: AttestationOptions = {},
): Promise<AttestationResult> {
    if (!isTransitionJournalId(transitionId))
        return { closed: false, reason: "No valid lifecycle record ID to close." };
    const dir = await enteredTransitionJournalDir(projectRoot);
    let record: JsonRecord;
    try {
        record = await readTransitionJournalFile(join(dir, `${transitionId}.json`));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return { closed: false, reason: `No lifecycle record ${transitionId} to close.` };
        }
        return { closed: false, reason: compactError(error) };
    }
    if (record.operation === "recovery_recreate" && jsonRecord(record.intendedPostconditions)?.managedRecreation) {
        return { closed: false, reason: "The managed worktree recreation must finish against its Plan owner." };
    }
    const archive = join(dir, "attested");
    const archivedPath = join(archive, `${transitionId}.json`);
    await mkdir(archive, { recursive: true });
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

/** Internal recovery interface for the admitted Plan store or retained checkout. */
export const transitionRecovery = {
    /** List interrupted records, optionally limited to one Plan and its verified Sequences. */
    list,
    /** Prove settled effects and retire their journals, or report verdicts without writes. */
    reconcile,
    /** Archive an explicitly attested record that the store could not prove automatically. */
    attest,
};
