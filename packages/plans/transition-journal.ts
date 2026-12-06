import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, mkdir as fsMkdir, readdir as fsReaddir, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicWriteTextFile } from "@runwield/resources/fs";
import {
    enterProjectRuntime,
    inspectProjectRuntimeReadAccess,
    resolveProjectRuntimeLayout,
} from "@runwield/project-runtime/layout";
import type { PlanFrontMatter } from "./document.ts";
import type { ReviewAnswerReference } from "./lifecycle.ts";
import type { ProjectStoreBinding } from "./operation-receipts.ts";
import { plans } from "./index.ts";
import { SharedPlanLockError } from "./collaboration-lock.ts";
import { getRecordedPlanWriteRevision } from "./checkout-markdown.ts";
import { controllerStatesEqual, pickControllerState, type WorkflowControllerState } from "./controller-state.ts";
import { withControllerWriteTracking } from "./controller-write-tracking.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { inspectLocalHomeStore } from "./local-plan-owner.ts";
import {
    captureBatchOperation,
    pendingNativeSequenceApprovalIntent,
    pendingReviewAnswerIntent,
    readCommittedReviewAnswer,
    planOperationReceiptDirectory,
    settleSequenceOperationResult,
    verifyRetainedSequenceOperationResult,
    type BatchOperationIntent,
} from "./operation-receipts.ts";
import {
    planPackageJournalDirectory,
    readPlanPackageInput,
    updatePlanPackageMetadata,
    withPlanPackageCatalogDiscovery,
    withPlanPackageCatalogRead,
    type PackageAttemptReference,
    type PlanPackageMetadata,
} from "./package-storage.ts";
import {
    currentPackageProject,
    currentPackageSelection,
    preparePackageWorkflow,
    packageExecutionJournalOwner,
    packageWorkflowLocks,
    selectedPackage,
} from "./project-workflow-scope.ts";
import { getKnownFrontMatterRevision } from "./store-format.ts";
import type { PackageWorkflowInput } from "./store.ts";
import type { ProjectStoreIdentity } from "@runwield/projects";
import { CLI_BIN } from "@runwield/resources/cli-name";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";

export interface TransitionJournalEffect {
    effect: string;
    proof?: JsonRecord;
    completedAt?: string;
}

function sequenceReceiptPlan(value?: JsonValue) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { planName, afterRevision } = value;
    if (typeof afterRevision === "string") return { planName, afterRevision };
}

interface JournalResource {
    kind: string;
    id?: string;
    root?: string;
}

interface BeforePlanFacts {
    path?: string;
    status?: PlanFrontMatter["status"];
    planId?: string;
    revision?: string;
    missing?: boolean;
    controllerState?: WorkflowControllerState;
}

export interface TransitionJournalBeforeFacts extends BeforePlanFacts {
    plan?: BeforePlanFacts;
    supersededTransitionIds?: string[];
    worktreeRegistry?: Array<{ id: string; entry: Partial<WorktreeRegistryEntry> | null }>;
}

/** Attempt and Git baseline chosen before a managed recreation starts. */
export interface ManagedRecreateIntent {
    originalAttemptId: string;
    replacementAttemptId: string;
    baseCommit: string;
    baseBranch: string;
}

/** Persisted evidence shared by checkout and canonical Plan recovery. */
export interface TransitionJournalRecord {
    version?: number;
    uncertainty?: string;
    recoveryActions?: TransitionRecoveryAction[];
    intendedPostconditions?: {
        managedRecreation?: ManagedRecreateIntent;
    };
    transitionId?: string;
    planName?: string;
    operation?: string;
    state?: string;
    path?: string;
    error?: string;
    resources?: JournalResource[];
    completedEffects?: TransitionJournalEffect[];
    before?: TransitionJournalBeforeFacts;
    beforeFacts?: TransitionJournalBeforeFacts;
    packageSource?: PackageTransitionSource;
    packageWrites?: PackageMetadataWrite[];
}

/** Managed recreation stays open until its verified owner acknowledges the replacement. */
export function managedRecreatePending(record: Pick<TransitionJournalRecord, "operation" | "intendedPostconditions">) {
    return record.operation === "recovery_recreate" && Boolean(record.intendedPostconditions?.managedRecreation);
}

export function compactError<T>(value: T): string {
    return value instanceof Error ? value.message : String(value);
}

/** Retain an Error subclass exactly so callers can use its recovery details. */
export function transitionError<T>(value: T): Error {
    return value instanceof Error ? value : new Error(compactError(value), { cause: value });
}

function packageMetadataHash(metadata: PlanPackageMetadata): string {
    return createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
}

interface PackageTransitionSource {
    projectId: string;
    repositoryId: string;
    personalOwner: { kind: string; identity: string };
    planId: string;
    expectedRevision: number;
    input?: PackageWorkflowInput;
    attempt?: PackageAttemptReference;
}
interface PackageMetadataWrite {
    planId: string;
    beforeRevision: number;
    beforeMetadata: PlanPackageMetadata;
    afterRevision: number;
    metadataHash: string;
    reopenedHash?: string;
}
interface PackageJournalScope {
    projectRoot: string;
    transitionId: string;
}
const packageJournal = new AsyncLocalStorage<PackageJournalScope>();
const activeTransitions = new AsyncLocalStorage<Set<string>>();

export function activeTransitionIds(): ReadonlySet<string> {
    return activeTransitions.getStore() ?? new Set();
}

export function withActiveTransition<T>(id: string, run: () => Promise<T>) {
    return activeTransitions.run(new Set([...activeTransitionIds(), id]), run);
}

export function withPackageTransitionJournal<T>(projectRoot: string, transitionId: string, apply: () => Promise<T>) {
    return packageJournal.run({ projectRoot, transitionId }, apply);
}
/** The active transition records intent before the package owner atomically replaces metadata. */
export async function journalPackageMetadataWrite(
    before: PlanPackageMetadata,
    after: PlanPackageMetadata,
    reopened?: PlanPackageMetadata,
): Promise<void> {
    const scope = packageJournal.getStore();
    if (!scope || !currentPackageSelection()) return;
    const path = await enteredTransitionJournalPath(scope.projectRoot, scope.transitionId);
    const record: TransitionJournalRecord = JSON.parse(await fsReadFile(path, "utf8"));
    const write: PackageMetadataWrite = {
        planId: before.planId,
        beforeRevision: before.revision,
        beforeMetadata: before,
        afterRevision: after.revision,
        metadataHash: packageMetadataHash(after),
        reopenedHash: reopened && packageMetadataHash(reopened),
    };
    await writeJournal(scope.projectRoot, scope.transitionId, {
        ...record,
        packageWrites: [...(record.packageWrites || []), write],
    });
}

export function getTransitionJournalDir(projectRoot: string): string {
    const store = inspectLocalHomeStore(projectRoot);
    const identity = currentPackageProject() || (store.kind === "local" ? store.identity : undefined);
    if (identity)
        return packageExecutionJournalOwner()
            ? resolveProjectRuntimeLayout(packageExecutionJournalOwner()!).selected.transitionJournalsDir
            : planPackageJournalDirectory(identity);
    return resolveProjectRuntimeLayout(projectRoot).selected.transitionJournalsDir;
}

export function getTransitionJournalPath(projectRoot: string, transitionId: string): string {
    return join(getTransitionJournalDir(projectRoot), `${transitionId}.json`);
}

export async function enteredTransitionJournalDir(projectRoot: string): Promise<string> {
    if (currentPackageProject()) return getTransitionJournalDir(projectRoot);
    await enterProjectRuntime(projectRoot);
    return getTransitionJournalDir(projectRoot);
}

export async function enteredTransitionJournalPath(projectRoot: string, transitionId: string): Promise<string> {
    return join(await enteredTransitionJournalDir(projectRoot), `${transitionId}.json`);
}

export async function writeJournal<T extends Pick<TransitionJournalRecord, "planName" | "packageWrites">>(
    projectRoot: string,
    transitionId: string,
    record: T,
) {
    const path = await enteredTransitionJournalPath(projectRoot, transitionId);
    await fsMkdir(dirname(path), { recursive: true });
    if (currentPackageProject()) {
        const identity = currentPackageProject()!;
        const previous: TransitionJournalRecord | null = await fsReadFile(path, "utf8")
            .then((text) => JSON.parse(text))
            .catch((error) => {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
                throw error;
            });
        const current = previous?.packageSource?.planId
            ? await selectedPackage({ planId: previous.packageSource.planId })
            : record.planName
              ? await selectedPackage(String(record.planName))
              : null;
        const bound = {
            ...record,
            packageSource: previous?.packageSource || {
                expectedRevision: current?.metadata.revision,
                input: current?.metadata.workflow?.readiness,
                attempt: current?.metadata.workflow?.attempt,
                projectId: identity.projectId,
                repositoryId: identity.repositoryId,
                personalOwner: identity.personalOwner,
                planId: current?.metadata.planId,
            },
            ...(previous?.packageWrites && !record.packageWrites ? { packageWrites: previous.packageWrites } : {}),
        };
        await atomicWriteTextFile(path, `${JSON.stringify(bound, null, 2)}\n`);
        return;
    }
    await atomicWriteTextFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

export function isTransitionJournalId(id: string): boolean {
    return /^[a-zA-Z0-9_-]+$/.test(id);
}

/** A rejected journal can still identify the Plan or resources it claims. */
export class UnverifiedTransitionJournalError extends Error {
    constructor(
        message: string,
        readonly record?: TransitionJournalRecord,
    ) {
        super(message);
    }
}

/** Read a journal only when its saved ID identifies its own file. */
export async function readTransitionJournalFile(path: string) {
    try {
        if (!(await lstat(path)).isFile()) throw new Error("The journal path is not a regular file.");
        const id = basename(path, ".json");
        const record: TransitionJournalRecord & JsonRecord = JSON.parse(await fsReadFile(path, "utf8"));
        if (!record || typeof record !== "object" || Array.isArray(record))
            throw new Error("The journal does not contain a JSON record.");
        if (!isTransitionJournalId(id) || record.transitionId !== id)
            throw new UnverifiedTransitionJournalError(
                "The journal's transition ID does not match its filename.",
                record,
            );
        if (typeof record.state !== "string" || !record.state)
            throw new UnverifiedTransitionJournalError("The journal has no valid state.", record);
        return record;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") throw error;
        if (error instanceof UnverifiedTransitionJournalError) throw error;
        throw new UnverifiedTransitionJournalError(compactError(error));
    }
}

export async function removeJournal(projectRoot: string, transitionId: string) {
    if (!isTransitionJournalId(transitionId)) throw new UnverifiedTransitionJournalError("Invalid journal ID.");
    const path = await enteredTransitionJournalPath(projectRoot, transitionId);
    try {
        await readTransitionJournalFile(path);
        await fsRm(path);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
}

export interface JournalReconciliation {
    transitionId: string;
    resolvable: boolean;
    reason: string;
    resolved?: boolean;
}

/** Apply the proven verdicts, including cleanup of journals named by a committed recovery. */
export async function applyJournalReconciliations(
    projectRoot: string,
    records: readonly TransitionJournalRecord[],
    reconciliations: JournalReconciliation[],
): Promise<void> {
    for (const reconciliation of reconciliations) {
        if (!reconciliation.resolvable || reconciliation.resolved) continue;
        const committed = records.find(
            (record) => record.transitionId === reconciliation.transitionId && record.state === "committed",
        );
        const superseded = committed?.beforeFacts?.supersededTransitionIds ?? [];
        if (
            !Array.isArray(superseded) ||
            superseded.some(
                (id) => typeof id !== "string" || !isTransitionJournalId(id) || id === reconciliation.transitionId,
            )
        ) {
            reconciliation.resolvable = false;
            reconciliation.reason = "The recovery record does not identify its earlier journals.";
            continue;
        }
        try {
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
        } catch (error) {
            if (!(error instanceof UnverifiedTransitionJournalError)) throw error;
            reconciliation.resolvable = false;
            reconciliation.reason = error.message;
        }
    }
}

/**
 * Retire an already committed journal only after its receipt and prior records settle.
 * Keep the commit record available for recovery after any cleanup failure.
 */
export async function retireCommittedTransition(
    projectRoot: string,
    transitionId: string,
    sequenceEffects?: TransitionJournalEffect[],
    supersededTransitionIds: string[] = [],
): Promise<void> {
    try {
        if (sequenceEffects) settleAcceptedSequenceReceipt(sequenceEffects);
        for (const id of supersededTransitionIds) await removeJournal(projectRoot, id);
        await removeJournal(projectRoot, transitionId);
    } catch {
        // The decision is durable. A later recovery can retry the remaining cleanup.
    }
}

/** Return unresolved transition journal records for diagnostics. */
export async function listTransitionRecoveryRecords(projectRoot: string, options: { diagnostic?: boolean } = {}) {
    let dir = getTransitionJournalDir(projectRoot);
    if (!options.diagnostic && !currentPackageProject()) {
        const access = await inspectProjectRuntimeReadAccess(projectRoot);
        // Adopt legacy journals when needed; reading an adopted store never admits identity or writes.
        dir =
            access.kind === "ready" || access.kind === "fresh"
                ? access.layout.selected.transitionJournalsDir
                : await enteredTransitionJournalDir(projectRoot);
    }
    return await readTransitionJournalDirectory(dir);
}

async function readTransitionJournalDirectory(dir: string) {
    const records: TransitionJournalRecord[] = [];
    try {
        for await (const entry of await fsReaddir(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
            try {
                records.push(await readTransitionJournalFile(join(dir, entry.name)));
            } catch (error) {
                records.push({ state: "needs_recovery", path: join(dir, entry.name), error: compactError(error) });
            }
        }
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return records;
}

type SequenceHistoryPlan = Pick<PlanPackageMetadata, "planId" | "name" | "parentPlanId">;

async function packageSequenceApprovals(owner: ProjectStoreIdentity) {
    return (await readTransitionJournalDirectory(planPackageJournalDirectory(owner))).filter(
        (record) => record.operation === "sequence_review_approved",
    );
}

export async function interruptedSequenceApprovals(owner: ProjectStoreIdentity, plan: SequenceHistoryPlan) {
    return (await packageSequenceApprovals(owner)).filter((record) => {
        const writes = record.packageWrites;
        const hasWrites = Array.isArray(writes) && writes.length > 0;
        if (hasWrites && writes.some((write) => write?.planId === plan.planId)) return true;
        if (!hasWrites && record.state !== "prepared" && record.state !== "applying") return false;
        const source = record.packageSource;
        const resources = record.resources;
        return (
            (source?.planId === plan.planId || source?.planId === plan.parentPlanId) &&
            Array.isArray(resources) &&
            resources.some((resource) => resource?.kind === "plan" && resource.id === plan.name)
        );
    });
}

/** Settle only the canonical Sequence decisions relevant to the selected history. */
export async function settleInterruptedSequenceApprovals(
    owner: ProjectStoreIdentity,
    cwd: string,
    plan: SequenceHistoryPlan,
): Promise<void> {
    const names = new Set((await interruptedSequenceApprovals(owner, plan)).map((record) => String(record.planName)));
    const files = projectPlanFiles.forOwner(owner);
    for (const name of names) {
        const parent = await files.select(name);
        const selection = {
            identity: owner,
            planId: parent.metadata.planId,
            expectedRevision: parent.metadata.revision,
        };
        const { runSelected } = await preparePackageWorkflow(cwd, selection);
        // Re-enter the canonical selection so an execution checkout's journals stay outside this recovery.
        await runSelected(() => packageWorkflowLocks([name], () => settlePackageSequenceApprovals(owner, cwd, name)));
    }
}

async function settlePackageSequenceApprovals(owner: ProjectStoreIdentity, cwd: string, name: string): Promise<void> {
    const records = (await packageSequenceApprovals(owner)).filter(
        (record) => record.planName === name && !activeTransitionIds().has(String(record.transitionId || "")),
    );
    const files = projectPlanFiles.forOwner(owner);
    const reconciliations: JournalReconciliation[] = [];
    for (const record of records) {
        const transitionId = String(record.transitionId || "");
        if (!/^[a-zA-Z0-9_-]+$/.test(transitionId)) {
            reconciliations.push({ transitionId, resolvable: false, reason: "invalid journal identity" });
            continue;
        }
        const verdict = await reconcileRecordedJournal(record, true);
        if (verdict) {
            reconciliations.push({ transitionId, ...verdict });
            continue;
        }
        if (recordedTransitionEffects(record).length) {
            reconciliations.push({ transitionId, resolvable: false, reason: "the journal's effects require proof" });
            continue;
        }
        const observed = await files.readActiveWorkflowByName(name).catch(() => null);
        const current = observed?.kind === "loaded" ? observed : null;
        reconciliations.push({ transitionId, ...metadataOnlyJournalVerdict(record, current) });
    }
    await applyJournalReconciliations(cwd, records, reconciliations);
    if (!reconciliations.length || reconciliations.some((result) => !result.resolved))
        throw new Error("The Sequence decision requires recovery.");
}

function legacySequenceApprovalProof(effects: TransitionJournalEffect[]) {
    const accepted = effects.find((effect) => effect.effect === "sequence_review_accepted")?.proof;
    const prepared = effects.findLast((effect) => effect.effect === "sequence_review_prepared")?.proof?.plans;
    const members = accepted?.planIds;
    const parent = Array.isArray(prepared) ? sequenceReceiptPlan(prepared[0]) : undefined;
    const child = Array.isArray(prepared) ? sequenceReceiptPlan(prepared[1]) : undefined;
    const childId = Array.isArray(members) && typeof members[1] === "string" && plans.identity.parse(members[1]);
    return parent &&
        child &&
        Array.isArray(members) &&
        Array.isArray(prepared) &&
        prepared.length === members.length &&
        typeof members[0] === "string" &&
        childId &&
        typeof child.planName === "string" &&
        /^[0-9a-f]{64}$/.test(child.afterRevision)
        ? {
              parentPlanId: members[0],
              parentRevision: parent.afterRevision,
              childPlanName: child.planName,
              child: { planId: childId, revision: child.afterRevision },
          }
        : undefined;
}

function settleAcceptedSequenceReceipt(effects: TransitionJournalEffect[]): void {
    const accepted = effects.find((effect) => effect.effect === "sequence_review_accepted")?.proof;
    const operationId = accepted?.toolCallId;
    const owner = currentPackageProject();
    if (!owner || typeof operationId !== "string") return;
    settleSequenceOperationResult(
        planOperationReceiptDirectory(owner),
        operationId,
        legacySequenceApprovalProof(effects),
    );
}

async function restorePackageMetadata(before: PlanPackageMetadata, currentRevision: number) {
    return await updatePlanPackageMetadata(currentPackageSelection()!.identity, before.planId, currentRevision, {
        history: before.history,
        definition: before.definition,
        controller: before.controller,
        references: before.references,
        workflow: before.workflow,
        parentPlanId: before.parentPlanId,
        dependencyPlanIds: before.dependencyPlanIds,
    });
}

/** Immediately compensate only metadata the failing transition can prove it wrote. */
export async function compensateSequenceMetadata(projectRoot: string, transitionId: string) {
    const record: TransitionJournalRecord = JSON.parse(
        await fsReadFile(await enteredTransitionJournalPath(projectRoot, transitionId), "utf8"),
    );
    const writes = record.packageWrites ?? [];
    for (const id of new Set(writes.map((write) => write.planId))) {
        const owned = writes.filter((write) => write.planId === id);
        const before = owned[0].beforeMetadata;
        const { metadata } = await selectedPackage(before.name);
        if (!matchesWrittenMetadata(owned, metadata))
            throw new Error(`New metadata in ${before.name}; preserve it for recovery.`);
        await restorePackageMetadata(before, metadata.revision);
    }
}

function matchesWrittenMetadata(owned: PackageMetadataWrite[], metadata: PlanPackageMetadata): boolean {
    return owned.some(
        (write) => metadata.revision === write.afterRevision && packageMetadataHash(metadata) === write.metadataHash,
    );
}

function acceptedPackageSequenceProof(record: TransitionJournalRecord) {
    if (
        (record.operation !== "sequence_review_approved" && record.operation !== "sequence_review_feedback") ||
        (record.state !== "applying" && record.state !== "verifying" && record.state !== "committed") ||
        !Array.isArray(record.completedEffects)
    )
        return;
    const accepted = record.completedEffects.find((effect) => effect?.effect === "sequence_review_accepted")?.proof;
    const prepared = record.completedEffects.findLast((effect) => effect?.effect === "sequence_review_prepared")?.proof
        ?.plans;
    const members = accepted?.planIds;
    const parent = Array.isArray(prepared) ? sequenceReceiptPlan(prepared[0]) : undefined;
    if (
        accepted &&
        Array.isArray(members) &&
        Array.isArray(prepared) &&
        members.length === prepared.length &&
        members[0] === record.packageSource?.planId &&
        parent &&
        /^[a-f0-9]{64}$/.test(parent.afterRevision)
    )
        return { operationId: accepted.toolCallId, revision: parent.afterRevision };
}

/** Resume a recorded answer after its host lost the acknowledgement, preserving the original committed outcome. */
export async function recoverOwnerReviewAnswer(
    owner: ProjectStoreIdentity,
    binding: ProjectStoreBinding,
    reference: ReviewAnswerReference,
) {
    const directory = planOperationReceiptDirectory(owner);
    const inspect = () => readCommittedReviewAnswer(directory, binding, reference);
    const observation = await withPlanPackageCatalogRead(owner, () => {
        const answer = inspect();
        return Promise.resolve({
            answer,
            pending: answer ? undefined : pendingReviewAnswerIntent(directory, binding, reference),
        });
    });
    if (!observation.pending) return observation.answer;
    // Opening the writer also settles a package transaction interrupted after its durable commit.
    await recoverAcceptedSequenceReview(owner, observation.pending);
    return await withPlanPackageCatalogRead(owner, () => Promise.resolve(inspect()));
}

/** Recover the exact owner's operation from its durable acceptance before reading mutable Plans. */
export async function recoverAcceptedSequenceReview(
    owner: ProjectStoreIdentity,
    intent: BatchOperationIntent | undefined = captureBatchOperation(),
) {
    if (!intent) return;
    return await withPlanPackageCatalogDiscovery(owner, async () => {
        const directory = planPackageJournalDirectory(owner);
        for (const journal of await readTransitionJournalDirectory(directory)) {
            if (
                !Array.isArray(journal.completedEffects) ||
                !journal.completedEffects.some(
                    (effect) =>
                        effect?.effect === "sequence_review_accepted" &&
                        effect.proof?.toolCallId === intent.operationId,
                )
            )
                continue;
            const accepted = acceptedPackageSequenceProof(journal);
            if (!accepted || accepted.operationId !== intent.operationId)
                throw new Error("Accepted Sequence review has invalid journal evidence.");
            return await settleAcceptedPackageSequenceJournal(owner, journal, intent, accepted.revision);
        }
    });
}

async function settleAcceptedPackageSequenceJournal(
    owner: ProjectStoreIdentity,
    journal: TransitionJournalRecord,
    intent: BatchOperationIntent,
    revision: string,
) {
    if (
        !journal.transitionId ||
        !/^[a-f0-9-]{36}$/.test(journal.transitionId) ||
        !journal.packageSource ||
        !journalBelongsToPackageOwner(journal.packageSource, owner, intent.planId)
    )
        throw new Error("Accepted Sequence review belongs to another Plan owner.");
    const result = verifyRetainedSequenceOperationResult(
        planOperationReceiptDirectory(owner),
        intent,
        revision,
        true,
        undefined,
        legacySequenceApprovalProof(journal.completedEffects ?? []),
    );
    // The receipt is complete even when deleting its owner journal needs another attempt.
    await fsRm(join(planPackageJournalDirectory(owner), `${journal.transitionId}.json`)).catch(() => {});
    return result;
}

interface PendingPackageSequenceApproval {
    journal: TransitionJournalRecord;
    intent: BatchOperationIntent;
    revision: string;
}

/** Settle a native Run that committed its group but stopped before publishing the current authority. */
export async function recoverAcceptedPackageSequenceForParent(
    owner: ProjectStoreIdentity,
    planId: string,
    planName: string,
): Promise<void> {
    await withPlanPackageCatalogDiscovery(owner, async () => {
        const directory = planOperationReceiptDirectory(owner);
        let pending: PendingPackageSequenceApproval | undefined;
        for (const journal of await packageSequenceApprovals(owner)) {
            if (journal.planName !== planName || journal.packageSource?.planId !== planId) continue;
            const accepted = acceptedPackageSequenceProof(journal);
            if (typeof accepted?.operationId !== "string") continue;
            const intent = pendingNativeSequenceApprovalIntent(directory, planId, accepted.operationId);
            if (!intent) continue;
            if (pending) throw new Error("The accepted Sequence decision needs recovery.");
            pending = { journal, intent, revision: accepted.revision };
        }
        if (pending)
            await settleAcceptedPackageSequenceJournal(owner, pending.journal, pending.intent, pending.revision);
    });
}

function journalBelongsToPackageOwner(
    source: PackageTransitionSource,
    owner: ProjectStoreIdentity,
    planId: string,
): boolean {
    return (
        source.projectId === owner.projectId &&
        source.personalOwner?.identity === owner.personalOwner.identity &&
        source.personalOwner?.kind === owner.personalOwner.kind &&
        Number.isSafeInteger(source.expectedRevision) &&
        source.expectedRevision >= 1 &&
        (!packageExecutionJournalOwner() || source.repositoryId === owner.repositoryId) &&
        source.planId === planId
    );
}

export function recordedTransitionEffects(record: TransitionJournalRecord): TransitionJournalEffect[] {
    return Array.isArray(record.completedEffects)
        ? record.completedEffects.filter((effect) => typeof effect?.effect === "string")
        : [];
}

/** Reconcile a recorded decision against its committed state or canonical package evidence. */
export async function reconcileRecordedJournal(record: TransitionJournalRecord, apply: boolean) {
    const verdict = await reconcilePackageJournal(record, apply);
    if (verdict || record.state !== "committed") return verdict;
    if (apply && typeof record.operation === "string" && record.operation.startsWith("sequence_review_"))
        settleAcceptedSequenceReceipt(Array.isArray(record.completedEffects) ? record.completedEffects : []);
    return { resolvable: true, reason: "transition committed; only its journal cleanup was interrupted" };
}

/** Reconcile only facts owned by the canonical Plan package. */
async function reconcilePackageJournal(record: TransitionJournalRecord, apply: boolean) {
    const selection = currentPackageSelection();
    const { packageSource: source, packageWrites: writes } = record;
    if (!selection || !source) return;
    const planName = typeof record.planName === "string" ? record.planName : undefined;
    const operation = typeof record.operation === "string" ? record.operation : undefined;
    const state = typeof record.state === "string" ? record.state : undefined;
    if (!journalBelongsToPackageOwner(source, selection.identity, selection.planId)) {
        return { resolvable: false, reason: "package journal belongs to another source owner" };
    }
    if (acceptedPackageSequenceProof(record)) {
        if (apply) settleAcceptedSequenceReceipt(record.completedEffects!);
        return { resolvable: true, reason: "complete package Sequence decision retained" };
    }
    try {
        if (source.input) {
            for (const input of source.input.inputs) await readPlanPackageInput(selection.identity, input);
        }
        if (
            source.attempt &&
            planName &&
            JSON.stringify((await selectedPackage(planName)).metadata.workflow?.attempt) !==
                JSON.stringify(source.attempt)
        )
            throw new Error("Recorded package attempt binding changed.");
    } catch (error) {
        return {
            resolvable: false,
            reason: error instanceof Error ? error.message : String(error),
        };
    }
    if (operation?.startsWith("sequence_review_") && state === "committed" && Array.isArray(record.completedEffects)) {
        if (apply) settleAcceptedSequenceReceipt(record.completedEffects);
        return { resolvable: true, reason: "Sequence decision committed" };
    }
    if (
        !writes?.length &&
        planName &&
        (operation?.startsWith("plan_review_") ||
            operation?.startsWith("sequence_review_") ||
            ([
                "plan_event:review_approved",
                "plan_event:manual_closed_without_verification",
                "plan_event:manual_user_verified",
                "plan_event:epic_done_enough",
                "plan_event:epic_publication_confirmed",
            ].includes(operation || "") &&
                !record.completedEffects?.length))
    ) {
        const current = await selectedPackage(planName);
        return {
            resolvable: current.metadata.revision === source.expectedRevision,
            reason: "the decision recorded no metadata write; current editor documents are preserved",
        };
    }
    if (operation?.startsWith("sequence_review_") && writes?.length && state !== "committed") {
        let settled = true;
        for (const planId of new Set(writes.map((write) => write.planId))) {
            const owned = writes.filter((write) => write.planId === planId);
            const before = owned[0].beforeMetadata;
            const current = await selectedPackage(before.name);
            const { revision: _beforeRevision, ...original } = before;
            const { revision: _currentRevision, ...present } = current.metadata;
            // A prior recovery may have committed compensation and lost its acknowledgement.
            if (JSON.stringify(original) === JSON.stringify(present)) continue;
            if (!matchesWrittenMetadata(owned, current.metadata)) {
                settled = false;
                continue;
            }
            if (apply) await restorePackageMetadata(before, current.metadata.revision);
        }
        return {
            resolvable: settled,
            reason: "interrupted package Sequence metadata compensated without restoring editor bytes",
        };
    }
    if (
        writes?.length &&
        planName &&
        (!Array.isArray(record.completedEffects) || record.completedEffects.length === 0)
    ) {
        const current = await selectedPackage(planName);
        const last = writes.at(-1)!;
        const currentHash = packageMetadataHash(current.metadata);
        const applied = current.metadata.revision === last.afterRevision && currentHash === last.metadataHash;
        const reopened = current.metadata.revision === last.afterRevision && currentHash === last.reopenedHash;
        if (reopened) {
            return {
                resolvable: true,
                reason: "changed review inputs reopened the Plan; current editor documents are preserved",
            };
        }
        const unchanged = current.metadata.revision === writes[0].beforeRevision;
        const superseded = current.metadata.revision > last.afterRevision;
        return {
            resolvable: applied || unchanged || superseded,
            reason: applied
                ? "recorded package metadata write committed; editor bytes remain current"
                : unchanged
                  ? "package metadata intent did not land"
                  : superseded
                    ? "newer package metadata supersedes this metadata-only intent without replay"
                    : "package metadata cannot be matched to its recorded intent",
        };
    }
}

export interface TransitionRecoveryAction {
    label: string;
    description: string;
    command?: string;
}

/**
 * Actions for a Plan file RunWield cannot parse. The user owns the body and may
 * have edited the file by hand, so the fix is theirs to make — which means the
 * message has to name the file and the exact command that re-checks it.
 */
export function planFileActions(planName: string, path: string): TransitionRecoveryAction[] {
    return [
        {
            label: `Repair the Front Matter in ${planName}`,
            description: `Open ${path} and fix the YAML between the leading --- markers. RunWield owns that block; your body text below it is untouched and does not need to be valid YAML.`,
        },
        {
            label: "Re-check the Plan file",
            description: "Confirms RunWield can read the Plan again and reports anything else it finds.",
            command: `${CLI_BIN} plans doctor`,
        },
        {
            label: "Compare against the last committed version",
            description: "Shows what changed in the Front Matter if the file was working before.",
            command: `git diff -- ${path}`,
        },
    ];
}

/**
 * Explain a block caused by an unresolved journal in the user's terms.
 *
 * The record is RunWield's own bookkeeping, so a bare internal id and an
 * operation label is not an explanation — it reads as RunWield failing at its own
 * paperwork and handing the bill to the user. Say what is being protected, and
 * point at the command that resolves it.
 */
/**
 * Plain-language names for what RunWield was doing. The internal operation id is
 * meaningful to this module and to nobody else: a user in an unrelated project
 * reading "direct_delivery_publication" learns only that something inside RunWield
 * has a name.
 */
const OPERATION_DESCRIPTIONS: Record<string, string> = {
    direct_delivery_publication: "merging this Plan's finished work into the target branch",
    implementation_checkpoint: "saving a checkpoint of the implementation work",
    execution_preparation: "setting up the execution worktree",
    epic_decomposition_finalize: "writing this Epic's child Plans",
    plan_review_write: "saving the Plan review decision",
    review_reopened: "reopening this Plan for review",
    validation_merge_repair_worktree: "saving the merge repair worktree for publication retry",
};

function describeOperation(operation: string | undefined): string {
    if (typeof operation !== "string") return "an operation on this Plan";
    return OPERATION_DESCRIPTIONS[operation] || "an operation on this Plan";
}

export function unresolvedTransitionMessage(
    record: TransitionJournalRecord,
    _operation: string,
    planName: string,
): string {
    const completed = Array.isArray(record.completedEffects) ? record.completedEffects : [];
    const cause = typeof record.error === "string" && record.error.trim() ? record.error.trim() : "";

    const lines = [
        `RunWield stopped part-way through ${describeOperation(record.operation)} for ${planName}, ` +
            `and cannot tell by itself whether that finished.`,
    ];
    if (completed.length === 0) {
        lines.push("Nothing was changed: no work was merged and no files were moved.");
    } else {
        lines.push(
            `Some of it did complete, so the repository may already be partly updated. ` +
                `Do not repeat the step by hand until this is settled.`,
        );
    }
    // The reason lives in the record and is usually the whole answer — an overlapping
    // uncommitted file, a moved branch. Printing RunWield's caution while withholding
    // the cause leaves the user with a problem statement and no problem.
    if (cause) lines.push(`Why it stopped: ${cause}`);
    lines.push(
        `Until this is settled, RunWield will not make further changes to ${planName}, ` +
            `because a second change on top of an uncertain one is how work gets lost.`,
    );
    return lines.join("\n");
}

export function unresolvedTransitionActions(planName: string): TransitionRecoveryAction[] {
    return [
        {
            label: "Let RunWield close what it can prove",
            description:
                "Checks the repository and clears the record if the interrupted work is provably finished or provably never happened.",
            command: `${CLI_BIN} plans doctor --repair`,
        },
        {
            label: "See exactly what is unresolved",
            description: "Reports the record, the effects it names, and what evidence is still missing.",
            command: `${CLI_BIN} plans doctor`,
        },
        {
            label: "Resolve it through Plan Recovery",
            description:
                "Recovery supersedes the record: pick continue, retry, merge, or abandon and RunWield clears it on success.",
            command: `${CLI_BIN} load-plan ${planName}`,
        },
    ];
}

export function planAction(planName: string) {
    return [
        {
            label: "Reload the Plan and retry",
            description: `Re-read docs/plans/${planName}.md, then repeat the action so RunWield uses current Plan metadata.`,
        },
        {
            label: "Inspect with load-plan",
            description: "Open the Plan recovery flow for details and safe next actions.",
            command: `wld load-plan ${planName}`,
        },
    ];
}

interface SequenceReviewContext {
    transitionId: string;
    beforePlan: LoadedPlan | null;
    markEffect: (effect: string, proof?: JsonRecord) => Promise<void>;
    registerRollback: (label: string, run: () => Promise<void>) => void;
}

interface SequenceReviewTransitionOptions<T> {
    projectRoot: string;
    planName: string;
    planNames: string[];
    approved: boolean;
    decide: (context: SequenceReviewContext) => Promise<T>;
}

interface SequenceRollbackResult {
    label: string;
    status: "rolled_back" | "failed";
    error?: string;
}

/** One package transaction owns the Sequence and every member's Plan lock. */
export async function runSequenceReviewTransition<T>({
    projectRoot,
    planName,
    planNames,
    approved,
    decide,
}: SequenceReviewTransitionOptions<T>) {
    const owner = currentPackageProject();
    if (!owner || !currentPackageSelection()) throw new Error("Sequence review requires an admitted Plan package.");
    const files = projectPlanFiles.forOwner(owner);
    const transitionId = crypto.randomUUID();
    const operation = approved ? "sequence_review_approved" : "sequence_review_feedback";
    const resources = [{ kind: "catalog" }, ...planNames.map((id) => ({ kind: "plan", id }))];
    const completedEffects: TransitionJournalEffect[] = [];
    const rollbackActions: Array<{ label: string; run: () => Promise<void> }> = [];
    return await withActiveTransition(transitionId, () =>
        packageWorkflowLocks(planNames, () =>
            withControllerWriteTracking(async () => {
                const before = await files.readActiveWorkflowByName(planName);
                const beforePlan = before.kind === "loaded" ? before : null;
                const names = new Set(planNames);
                const conflict = (await listTransitionRecoveryRecords(projectRoot)).find(
                    (record) =>
                        !activeTransitionIds().has(String(record.transitionId || "")) &&
                        (record.planName === planName ||
                            (Array.isArray(record.resources) &&
                                record.resources.some(
                                    (resource) =>
                                        resource?.kind === "plan" &&
                                        typeof resource.id === "string" &&
                                        names.has(resource.id),
                                ))),
                );
                if (conflict) {
                    return {
                        status: "blocked" as const,
                        transitionId,
                        operation,
                        message: unresolvedTransitionMessage(conflict, operation, planName),
                        recoveryActions: unresolvedTransitionActions(planName),
                    };
                }
                const beforeFacts = {
                    plan: beforePlan
                        ? {
                              path: beforePlan.path,
                              planId: beforePlan.attrs.planId,
                              revision: beforePlan.revision,
                              status: beforePlan.attrs.status,
                              controllerState: pickControllerState(beforePlan.attrs),
                          }
                        : { missing: true },
                };
                const writeState = async <State>(state: string, fields?: State) => {
                    await writeJournal(projectRoot, transitionId, {
                        version: 1,
                        transitionId,
                        operation,
                        planName,
                        resources,
                        state,
                        intendedPostconditions: {},
                        completedEffects,
                        beforeFacts,
                        updatedAt: new Date().toISOString(),
                        ...fields,
                    });
                };
                await writeState("prepared", { preparedAt: new Date().toISOString() });
                let accepted = false;
                try {
                    await writeState("applying");
                    const value = await withPackageTransitionJournal(projectRoot, transitionId, () =>
                        decide({
                            transitionId,
                            beforePlan,
                            markEffect: async (effect, proof) => {
                                completedEffects.push({
                                    effect,
                                    ...(proof ? { proof } : {}),
                                    completedAt: new Date().toISOString(),
                                });
                                await writeState("applying");
                                if (effect === "sequence_review_accepted") accepted = true;
                            },
                            registerRollback: (label, run) => rollbackActions.push({ label, run }),
                        }),
                    );
                    await writeState("verifying", { proof: value });
                    for (const expectedEffect of ["sequence_review_prepared", "sequence_review_accepted"]) {
                        if (!completedEffects.some(({ effect }) => effect === expectedEffect))
                            throw new Error(
                                `Transition ${operation} did not prove expected effect: ${expectedEffect}.`,
                            );
                    }
                    const after = await files.readActiveWorkflowByName(planName);
                    const afterPlan = after.kind === "loaded" ? after : null;
                    await writeState("committed", {
                        committedAt: new Date().toISOString(),
                        proof: value,
                        afterFacts: {
                            plan: afterPlan
                                ? { path: afterPlan.path, revision: afterPlan.revision, status: afterPlan.attrs.status }
                                : { missing: true },
                        },
                    });
                    await retireCommittedTransition(projectRoot, transitionId, completedEffects);
                    return {
                        status: "committed" as const,
                        transitionId,
                        operation,
                        value,
                        planId: afterPlan?.attrs.planId || beforePlan?.attrs.planId,
                    };
                } catch (error) {
                    if ((accepted && captureBatchOperation()) || error instanceof SharedPlanLockError) throw error;
                    const message = compactError(error);
                    const rollbackResults: SequenceRollbackResult[] = [];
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
                    try {
                        await compensateSequenceMetadata(projectRoot, transitionId);
                        rollbackResults.push({ label: "Restore owned Sequence metadata", status: "rolled_back" });
                    } catch (rollbackError) {
                        rollbackResults.push({
                            label: "Restore owned Sequence metadata",
                            status: "failed",
                            error: compactError(rollbackError),
                        });
                    }
                    const failedRollback = rollbackResults.find((result) => result.status === "failed");
                    const recoveryActions = planAction(planName);
                    if (!failedRollback) {
                        await removeJournal(projectRoot, transitionId);
                        return {
                            status: "rolled_back" as const,
                            transitionId,
                            operation,
                            message,
                            recoveryActions,
                            cause: transitionError(error),
                        };
                    }
                    const current = await files.readActiveWorkflowByName(planName).catch(() => null);
                    await writeState("needs_recovery", {
                        error: message,
                        currentPlanRevision: current?.kind === "loaded" ? current.revision : undefined,
                        uncertainty: `rollback_failed:${failedRollback.label}`,
                        rollbackResults,
                        recoveryActions,
                    });
                    return {
                        status: "needs_recovery" as const,
                        transitionId,
                        operation,
                        message,
                        recoveryActions,
                        cause: transitionError(error),
                    };
                }
            }),
        ),
    );
}

/** Recover journals that recorded no effects by comparing the current Plan metadata. */
export function metadataOnlyJournalVerdict(record: TransitionJournalRecord, current: LoadedPlan | null) {
    const beforeFacts = record.beforeFacts || record.before || {};
    const journaledPlan = beforeFacts.plan || beforeFacts;
    const journaledRevision = typeof journaledPlan.revision === "string" ? journaledPlan.revision : undefined;
    if (journaledRevision === undefined && journaledPlan.missing !== true) {
        // No before-revision to compare, and no effect was ever marked. Completed
        // effects are the only ledger of durable change, so nothing here is known to
        // have happened — and anything that did happen without being marked is
        // visible to a different check that never deletes: an untracked worktree or
        // branch, a registry row without a Plan, drifted Plan status. Keeping the
        // record instead would block the Plan forever with nothing able to clear it,
        // which is how a cancelled execution start stranded a user.
        return {
            resolvable: true,
            reason:
                "no durable effect was recorded, so nothing is known to be outstanding; " +
                "any leftover worktree, branch, or registry row is reported separately",
        };
    }
    // Body drift is not drift: the user owns the body and may rewrite it at any
    // time, so a record whose Front Matter still matches describes no
    // outstanding RunWield work even though the file bytes differ.
    const unchanged =
        journaledPlan.missing === true
            ? !current
            : Boolean(
                  current &&
                  "attrs" in current &&
                  "revision" in current &&
                  (!journaledPlan.controllerState ||
                      controllerStatesEqual(journaledPlan.controllerState, current.attrs)) &&
                  (current.revision === journaledRevision ||
                      (current.frontMatterRevision !== undefined &&
                          current.frontMatterRevision === getKnownFrontMatterRevision(journaledRevision))),
              );
    return unchanged
        ? { resolvable: true, reason: "no durable effect recorded and the Plan metadata is unchanged" }
        : { resolvable: false, reason: "the Plan metadata changed after this transition was journaled" };
}

interface PackageReviewTransitionOptions<T> {
    projectRoot: string;
    planName: string;
    approved: boolean;
    decide: (context: { transitionId: string; beforePlan: LoadedPlan | null }) => Promise<T>;
}

/**
 * Decide whether the Plan file holds nothing this transaction left behind.
 *
 * Byte-identical is the easy proof. The other accepted proof is that the Front
 * Matter — the only part a lifecycle transition writes — is unchanged while the
 * body differs from bytes RunWield authored: that difference belongs to the user,
 * who owns the body, so there is nothing here for RunWield to undo. Body drift
 * that RunWield itself wrote is still outstanding work.
 */
export function planEffectsAreSettled(beforePlan: LoadedPlan | null, current: LoadedPlan | null): boolean {
    if (!beforePlan) return true;
    if (!current) return false;
    if (!controllerStatesEqual(beforePlan.attrs, current.attrs)) return false;
    if (current.revision === beforePlan.revision) return true;
    if (
        !current.frontMatterRevision ||
        !beforePlan.frontMatterRevision ||
        current.frontMatterRevision !== beforePlan.frontMatterRevision
    )
        return false;
    return current.revision !== getRecordedPlanWriteRevision(beforePlan.path);
}

/** Reconcile incomplete approvals and feedback under the admitted package's Plan lock. */
async function recoverInterruptedPackageReview(projectRoot: string, planName: string, owner: ProjectStoreIdentity) {
    const records = await listTransitionRecoveryRecords(projectRoot);
    for (const record of records) {
        if (
            !record.transitionId ||
            activeTransitionIds().has(record.transitionId) ||
            record.planName !== planName ||
            (record.operation !== "plan_review_approved" && record.operation !== "plan_review_feedback")
        )
            continue;
        const verdict = await reconcilePackageJournal(record, true);
        let settled = verdict?.resolvable ?? record.state === "committed";
        if (
            !verdict &&
            !settled &&
            (!Array.isArray(record.completedEffects) ||
                !record.completedEffects.some((effect) => effect && typeof effect.effect === "string"))
        ) {
            const observed = await projectPlanFiles
                .forOwner(owner)
                .readActiveWorkflowByName(planName)
                .catch(() => null);
            settled = metadataOnlyJournalVerdict(record, observed?.kind === "loaded" ? observed : null).resolvable;
        }
        if (settled) await removeJournal(projectRoot, record.transitionId);
    }
}

/** Commit individual review metadata and documents under the shared package journal. */
export async function runPackagePlanReviewDecisionTransition<T>({
    projectRoot,
    planName,
    approved,
    decide,
}: PackageReviewTransitionOptions<T>) {
    const owner = currentPackageProject();
    if (!owner || !currentPackageSelection()) throw new Error("Plan review requires an admitted Plan package.");
    const files = projectPlanFiles.forOwner(owner);
    const transitionId = crypto.randomUUID();
    const operation = approved ? "plan_review_approved" : "plan_review_feedback";
    return await withControllerWriteTracking(() =>
        packageWorkflowLocks([planName], async () => {
            await recoverInterruptedPackageReview(projectRoot, planName, owner);
            const current = await files.readActiveWorkflowByName(planName);
            const beforePlan = current.kind === "loaded" ? current : null;
            const conflict = (await listTransitionRecoveryRecords(projectRoot)).find(
                (record) =>
                    !activeTransitionIds().has(String(record.transitionId || "")) &&
                    (record.planName === planName ||
                        (Array.isArray(record.resources) &&
                            record.resources.some(
                                (resource) => resource?.kind === "plan" && resource.id === planName,
                            ))),
            );
            if (conflict) {
                return {
                    status: "blocked" as const,
                    transitionId,
                    operation,
                    message: unresolvedTransitionMessage(conflict, operation, planName),
                    recoveryActions: unresolvedTransitionActions(planName),
                };
            }
            const before = beforePlan
                ? { revision: beforePlan.revision, controllerState: pickControllerState(beforePlan.attrs) }
                : { missing: true };
            const writeState = async <State>(state: string, fields: State) => {
                await writeJournal(projectRoot, transitionId, {
                    version: 1,
                    transitionId,
                    operation,
                    planName,
                    state,
                    ...fields,
                });
            };
            await writeState("prepared", {
                preparedAt: new Date().toISOString(),
                before: beforePlan ? { path: beforePlan.path, ...before, status: beforePlan.attrs.status } : before,
            });
            try {
                await writeState("applying", { before, updatedAt: new Date().toISOString() });
                const value = await withPackageTransitionJournal(projectRoot, transitionId, () =>
                    decide({ transitionId, beforePlan }),
                );
                await writeState("committed", { committedAt: new Date().toISOString() });
                await retireCommittedTransition(projectRoot, transitionId);
                return {
                    status: "committed" as const,
                    transitionId,
                    operation,
                    value,
                    planId: beforePlan?.attrs.planId,
                };
            } catch (error) {
                if (error instanceof SharedPlanLockError) throw error;
                const message = compactError(error);
                const recoveryActions = planAction(planName);
                const observed = await files.readActiveWorkflowByName(planName).catch(() => null);
                const afterPlan = observed?.kind === "loaded" ? observed : null;
                if (planEffectsAreSettled(beforePlan, afterPlan)) {
                    await removeJournal(projectRoot, transitionId);
                    return {
                        status: "rolled_back" as const,
                        transitionId,
                        operation,
                        message,
                        recoveryActions,
                        cause: error,
                    };
                }
                await writeState("needs_recovery", {
                    error: message,
                    uncertainty: "plan_bytes_changed",
                    beforeFacts: { plan: before },
                    currentPlanRevision: afterPlan?.revision,
                    recoveryActions,
                    updatedAt: new Date().toISOString(),
                });
                return {
                    status: "needs_recovery" as const,
                    transitionId,
                    operation,
                    message,
                    recoveryActions,
                    cause: error,
                };
            }
        }),
    );
}
