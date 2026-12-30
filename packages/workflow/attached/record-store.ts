import { createHash } from "node:crypto";
import { projects } from "@runwield/projects";
import type { PlanStatus, PlanWriter } from "@runwield/plan-store";
import type { ReviewAnswerReference } from "@runwield/plan-lifecycle";
import type { Dirent } from "node:fs";
import { writeJsonAtomically } from "@runwield/resources/fs";
import {
    readdir as fsReaddir,
    writeFile as fsWriteFile,
    rm as fsRm,
    mkdir as fsMkdir,
    stat as fsStat,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
    readLockFileSnapshot,
    removeLockFileIfSnapshotMatches,
    getLockHostname,
    isLockHolderGone,
    isLockHolderUnattributable,
} from "@runwield/resources/locks";
import { type TriageOutcome } from "@runwield/tools";
import {
    type AttachedReviewChat,
    type AttachedExecution,
    type AttachedOperationName,
    type AttachedOperationResult,
    type AttachedRejection,
    type WorkflowOperationEnvelope,
    type AttachedPendingConsent,
    type AttachedPlanReference,
    type AttachedReviewRound,
    type AttachedReviewOutcome,
    type AttachedSequenceView,
    type AttachedWorkflowClosure,
    type AttachedWorkflowState,
    type PendingHostAction,
    type RecordedEvidence,
} from "./operations.ts";

import process from "node:process";
import { encodeAttachedRecord, readAttachedRecord } from "./record-encoding.ts";
/**
 * @module @runwield/workflow/attached-record-store
 * The Project holds workflow records, validation receipts and per-workflow locks.
 * Every write holds a per-workflow lock file, checks the expected revision, and
 * replaces the file atomically. A lock left by a dead process is reclaimed.
 */

const ATTACHED_DIR_NAME = "attached";
const WORKFLOWS_DIR_NAME = "workflows";
const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 20;
/** Private evidence for the version displayed by the review carrier. */
interface StoredAttachedReviewRound extends AttachedReviewRound {
    documentRevision?: string;
    basisStatus?: PlanStatus;
    basisApprovedHash?: string | null;
    submission?: AttachedReviewSubmission;
    approvalRevision?: string;
    approvalControllerEvidence?: string;
    approvalOperationId?: string;
    sequenceApprovalRevision?: string;
}

/** A private reference to the displayed answer at its Plan owner. */
interface ReviewedDocument {
    planId: string;
    beforeHash: string;
    afterHash: string;
    approvedHash: string | null;
    body?: string;
}

export interface AttachedReviewSubmission extends ReviewAnswerReference {
    outcome?: AttachedReviewOutcome;
    documents?: ReviewedDocument[];
    deviationReason?: string;
    runPlanId?: string;
}

/** A lock that names no checkable holder is a crash leftover once it is this old. */
const UNATTRIBUTABLE_LOCK_STALE_MS = 30_000;

export interface AcceptedOperation {
    result: AttachedOperationResult;
    evidence: RecordedEvidence;
    acceptedAt: string;
}

export interface AttachedSetupRepair {
    cwd: string;
    baseBranch?: string;
    command: string;
    repairs: number;
    repairGeneration: string;
    localCommand: string | null;
    expectedPlanRevision?: string;
    reviewOperationId?: string;
    phase: "repair" | "limit" | "command" | "moved_history";
    commandPrompt?: string;
    output: string;
    reason?: string;
    exitCode?: number;
}

export interface AttachedWorkflowRecord {
    setupRepair?: AttachedSetupRepair;
    /** Read-time execution root; omitted from persisted records and receipts. */
    currentProjectRoot?: string;
    validation?: AttachedValidationCheckpoint | null;
    schemaVersion: 1;
    workflowId: string;
    revision: number;
    projectId?: string;
    /** Original checkout path for the host request. */
    projectRoot: string;
    request: { text: string; hostRequestId: string };
    evidence: RecordedEvidence;
    state: AttachedWorkflowState;
    pendingAction: PendingHostAction | null;
    acceptedOperations: Record<string, AcceptedOperation>;
    triageOutcome: TriageOutcome | null;
    plan: AttachedPlanReference | null;
    sequence?: Pick<AttachedSequenceView, "parent">;
    /** Marks explicit preparation of this Planner action; paths remain Core-resolved. */
    planningActionId?: string;
    /** A new import identity after cleanup removes the workflow's linked Plan. */
    replacementPlanRevision?: number;
    review: StoredAttachedReviewRound | null;
    execution: AttachedExecution | null;
    executionWriter?: PlanWriter;
    pendingConsent: AttachedPendingConsent | null;
    closure: AttachedWorkflowClosure | null;
    createdAt: string;
    updatedAt: string;
}

/** Where one project's records live. */
/** One workflow per activation operation, so a retried activation finds its own record. */
export function attachedWorkflowIdFor(projectRoot: string, operationId: string): string {
    const hex = createHash("sha256").update(`${projectRoot}\n${operationId}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

type AttachedOperationCheck =
    | { kind: "replay"; result: AttachedOperationResult }
    | { kind: "rejected"; rejection: AttachedRejection }
    | { kind: "pending" };

/** Replay a saved receipt before checking whether the caller can change the current record. */
export function checkAttachedOperation(
    current: AttachedWorkflowRecord,
    envelope: WorkflowOperationEnvelope<{ actionId: string }>,
    pendingState: AttachedWorkflowState,
): AttachedOperationCheck {
    if (Object.hasOwn(current.acceptedOperations, envelope.operationId)) {
        return { kind: "replay", result: current.acceptedOperations[envelope.operationId].result };
    }
    if (current.revision !== envelope.expectedRevision) {
        return {
            kind: "rejected",
            rejection: { code: "revision_conflict", message: `The workflow is at revision ${current.revision}.` },
        };
    }
    if (current.state !== pendingState || current.pendingAction?.actionId !== envelope.payload.actionId) {
        return {
            kind: "rejected",
            rejection: {
                code: "action_superseded",
                message:
                    current.state === "awaiting_review"
                        ? "A browser review is pending. Wait for its decision before submitting another Plan."
                        : "This action is not the workflow's pending action.",
            },
        };
    }
    return { kind: "pending" };
}

export interface AttachedWorkflowLocation {
    projectId: string;
    projectRoot: string;
    workflowsDir: string;
    projectsDir: string;
}

export type LoadedAttachedWorkflow =
    | { status: "found"; record: AttachedWorkflowRecord }
    | { status: "moved"; record: AttachedWorkflowRecord }
    | { status: "missing" };

export type AttachedRecordWriteResult =
    { status: "written" } | { status: "conflict"; current: AttachedWorkflowRecord | null } | { status: "busy" };

export function locateAttachedWorkflows(projectRoot: string): AttachedWorkflowLocation {
    const project = projects.openSync(projectRoot);
    return {
        projectId: project.id,
        projectRoot: project.root,
        workflowsDir: join(project.path, ATTACHED_DIR_NAME, WORKFLOWS_DIR_NAME),
        projectsDir: dirname(project.path),
    };
}

function recordPath(workflowsDir: string, workflowId: string): string {
    return join(workflowsDir, `${workflowId}.json`);
}

function readRecordAt(path: string): AttachedWorkflowRecord | null {
    try {
        const record = readAttachedRecord(path);
        return {
            ...record,
            execution: record.execution ?? null,
            pendingConsent: record.pendingConsent ?? null,
            validation: record.validation ?? null,
        };
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

/** Find a record whose project folder moved: its key no longer matches this project. */
async function findMovedRecord(
    location: AttachedWorkflowLocation,
    workflowId: string,
): Promise<AttachedWorkflowRecord | null> {
    let entries: Dirent[];
    try {
        entries = await Array.fromAsync(await fsReaddir(location.projectsDir, { withFileTypes: true }));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const workflowsDir = join(location.projectsDir, entry.name, ATTACHED_DIR_NAME, WORKFLOWS_DIR_NAME);
        if (workflowsDir === location.workflowsDir) continue;
        const record = await readRecordAt(recordPath(workflowsDir, workflowId));
        if (record) return record;
    }
    return null;
}

/** Lookup does not transfer a linked repository's execution attempt. */
export function attachedWorkflowBelongsToLocation(
    location: AttachedWorkflowLocation,
    record: AttachedWorkflowRecord,
): boolean {
    if (record.projectId ? record.projectId !== location.projectId : record.projectRoot !== location.projectRoot)
        return false;
    return !record.execution || (record.execution.projectRoot ?? record.projectRoot) === location.projectRoot;
}

export function currentAttachedProjectRoot(record: AttachedWorkflowRecord): string {
    return record.currentProjectRoot ?? record.projectRoot;
}

function projectRecord(location: AttachedWorkflowLocation, record: AttachedWorkflowRecord): AttachedWorkflowRecord {
    return attachedWorkflowBelongsToLocation(location, record)
        ? { ...record, currentProjectRoot: location.projectRoot }
        : record;
}

export async function loadAttachedWorkflowRecord(
    location: AttachedWorkflowLocation,
    workflowId: string,
): Promise<LoadedAttachedWorkflow> {
    const path = recordPath(location.workflowsDir, workflowId);
    const record = await readRecordAt(path);
    if (record) {
        const bound = attachedWorkflowBelongsToLocation(location, record);
        return { status: bound ? "found" : "moved", record: projectRecord(location, record) };
    }
    const moved = await findMovedRecord(location, workflowId);
    return moved ? { status: "moved", record: moved } : { status: "missing" };
}

export async function loadLatestAttachedWorkflowRecord(
    location: AttachedWorkflowLocation,
): Promise<AttachedWorkflowRecord | null> {
    let latest: AttachedWorkflowRecord | null = null;
    const directory = location.workflowsDir;
    try {
        for (const entry of await fsReaddir(directory, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
            const record = await readRecordAt(join(directory, entry.name));
            if (
                record &&
                attachedWorkflowBelongsToLocation(location, record) &&
                record.state !== "closed" &&
                (!latest ||
                    record.updatedAt > latest.updatedAt ||
                    (record.updatedAt === latest.updatedAt && record.workflowId > latest.workflowId))
            )
                latest = projectRecord(location, record);
        }
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return latest;
}

interface LockDocument {
    pid: number;
    hostname: string;
    token: string;
    createdAt: number;
}

async function isReclaimable(lockText: string, mtime: number): Promise<boolean> {
    if (await isLockHolderGone(lockText)) return true;
    return isLockHolderUnattributable(lockText) && Date.now() - mtime > UNATTRIBUTABLE_LOCK_STALE_MS;
}

/** Take the lock, or return null when a live holder keeps it past the wait limit. */
async function acquireLock(lockPath: string): Promise<string | null> {
    const deadline = Date.now() + LOCK_WAIT_MS;
    const token = crypto.randomUUID();
    const document: LockDocument = { pid: process.pid, hostname: getLockHostname(), token, createdAt: Date.now() };
    while (true) {
        try {
            await fsWriteFile(lockPath, JSON.stringify(document), { flag: "wx" });
            return token;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }
        const snapshot = await readLockFileSnapshot(lockPath);
        if (snapshot && (await isReclaimable(snapshot.text, snapshot.mtime))) {
            await removeLockFileIfSnapshotMatches(lockPath, snapshot);
            continue;
        }
        if (Date.now() > deadline) return null;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, LOCK_RETRY_MS));
    }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
    const snapshot = await readLockFileSnapshot(lockPath);
    if (snapshot?.token === token) await removeLockFileIfSnapshotMatches(lockPath, snapshot);
}

/** Temporary files from a writer that died before its rename. Only safe to remove under the lock. */
async function removeAbandonedTemporaryFiles(path: string): Promise<void> {
    const prefix = `${basename(path)}.`;
    for await (const entry of await fsReaddir(dirname(path), { withFileTypes: true })) {
        if (
            entry.isFile() &&
            entry.name.startsWith(prefix) &&
            (entry.name.endsWith(".tmp") || entry.name.startsWith(`${basename(path)}.tmp-`))
        ) {
            await fsRm(join(dirname(path), entry.name)).catch((error) => {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            });
        }
    }
}

/** Receipts are durable workflow snapshots, never a second home for review text. */
export function withoutAttachedChat(result: AttachedOperationResult): AttachedOperationResult {
    const clean = { ...result };
    if (clean.ok) delete clean.reviewReply;
    if (clean.workflow) {
        clean.workflow = { ...clean.workflow, nextAction: { ...clean.workflow.nextAction } };
        if (clean.workflow.review) {
            clean.workflow.review = { ...clean.workflow.review };
            delete clean.workflow.review.chat;
        }
        const action = clean.workflow.nextAction;
        if (action.kind === "review" || action.kind === "code_review") delete action.chat;
    }
    return clean;
}

/** Apply privacy on every write, including external Core reconciliation and recovery. */
export function scrubAttachedChat(record: AttachedWorkflowRecord): AttachedWorkflowRecord {
    const clean = {
        ...record,
        ...(record.review && { review: { ...record.review } }),
        ...(record.validation && { validation: { ...record.validation } }),
        acceptedOperations: { ...record.acceptedOperations },
    };
    if (clean.review && (clean.state !== "awaiting_review" || clean.review.status !== "pending"))
        delete clean.review.chat;
    if (
        clean.validation &&
        (clean.state !== "validating" ||
            clean.validation.resume ||
            clean.validation.request?.kind !== "decision" ||
            clean.validation.request.interaction.type !== "code_review")
    )
        delete clean.validation.chat;
    const retiredChatActions = new Set<string>();
    for (const { result } of Object.values(clean.acceptedOperations)) {
        const action = result.workflow?.nextAction;
        if (
            result.operation === "review_reply" &&
            action?.kind === "plan" &&
            action.actionId !== clean.pendingAction?.actionId
        )
            retiredChatActions.add(action.actionId);
    }
    for (const [id, original] of Object.entries(clean.acceptedOperations)) {
        const receipt = { ...original };
        clean.acceptedOperations[id] = receipt;
        receipt.result = withoutAttachedChat(receipt.result);
        const action = receipt.result.workflow?.nextAction;
        if (action?.kind === "plan" && retiredChatActions.has(action.actionId)) delete action.note;
    }
    return clean;
}

function atomicWrite(path: string, record: AttachedWorkflowRecord): void {
    const { currentProjectRoot: _currentProjectRoot, ...persisted } = scrubAttachedChat(record);
    writeJsonAtomically(path, encodeAttachedRecord(persisted));
}

/**
 * Replace a record when its saved revision still equals `expectedRevision`
 * (`null`: no record may exist yet). A mismatch leaves the file unchanged and
 * returns the current record.
 */
export async function writeAttachedWorkflowRecord(
    location: AttachedWorkflowLocation,
    record: AttachedWorkflowRecord,
    expectedRevision: number | null,
): Promise<AttachedRecordWriteResult> {
    const transaction = await transactAttachedWorkflowRecord<AttachedRecordWriteResult>(
        location,
        record.workflowId,
        (current) => {
            if ((current?.revision ?? null) !== expectedRevision) {
                return Promise.resolve({ result: { status: "conflict" as const, current } });
            }
            return Promise.resolve({ result: { status: "written" as const }, next: record });
        },
    );
    return transaction.status === "busy" ? transaction : transaction.result;
}

export interface AttachedRecordDecision<Result> {
    result: Result;
    next?: AttachedWorkflowRecord;
}

/** Hold the workflow lock across domain checks, external document writes, and record acceptance. */
export async function transactAttachedWorkflowRecord<Result>(
    location: AttachedWorkflowLocation,
    workflowId: string,
    decide: (
        current: AttachedWorkflowRecord | null,
        checkpoint: (record: AttachedWorkflowRecord) => Promise<void>,
    ) => Promise<AttachedRecordDecision<Result>>,
): Promise<{ status: "committed"; result: Result } | { status: "busy" }> {
    const path = recordPath(location.workflowsDir, workflowId);
    await fsMkdir(dirname(path), { recursive: true });
    const lockPath = join(dirname(path), `${workflowId}.lock`);
    const token = await acquireLock(lockPath);
    if (!token) return { status: "busy" };
    try {
        const stored = await readRecordAt(path);
        const checkpoint = async (record: AttachedWorkflowRecord) => {
            await removeAbandonedTemporaryFiles(path);
            await atomicWrite(path, { ...record, projectId: location.projectId });
        };
        const decision = await decide(stored ? projectRecord(location, stored) : null, checkpoint);
        if (decision.next) await checkpoint(decision.next);
        return { status: "committed", result: decision.result };
    } finally {
        await releaseLock(lockPath, token);
    }
}

/** Carrier checkpoint only. The shared validation checkpoint owns all gate policy. */
export interface AttachedValidationCheckpoint {
    chat?: AttachedReviewChat;
    actionId?: string;
    request?: import("@runwield/workflow/host-contract").ValidationHostRequest;
    coverage: import("@runwield/workflow/state").ReviewDiffSpan[];
    resume?: import("@runwield/workflow/host-contract").ValidationHostResume;
    operationId?: string;
    operation?: AttachedOperationName;
    evidence?: RecordedEvidence;
    holder?: AttachedValidationHolder;
    reason?: string;
    resultKind?: "paused" | "failed";
    recovery?: import("../validation-checkpoint.ts").ValidationRecoveryResult;
}

export interface AttachedValidationHolder {
    token?: string;
    startedAt?: string;
    pid: number;
    hostname: string;
}

/** A settled call must not keep a live MCP process as its operation owner.
 * This receipt uses the claim token, independently of a contended workflow lock.
 */
export async function settleAttachedValidationHolder(location: AttachedWorkflowLocation, token: string): Promise<void> {
    await fsWriteFile(join(location.workflowsDir, `validation-${token}.settled`), "settled\n", {
        flag: "wx",
    });
}

export async function attachedValidationHolderSettled(
    location: AttachedWorkflowLocation,
    holder: AttachedValidationHolder,
): Promise<boolean> {
    if (!holder.token) return false;
    try {
        await fsStat(join(location.workflowsDir, `validation-${holder.token}.settled`));
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}
