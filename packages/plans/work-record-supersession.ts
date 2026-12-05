import { workRecordCollections } from "./project-store-collections.ts";
import { workRecordIndex } from "./work-record-index.ts";
import { currentWorkRecordOwner, withWorkRecordMutation } from "./work-record-files.ts";
import { platform } from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { type NativeFileLock, openNativeFileLock } from "@runwield/resources/fs";
import { mkdir as fsMkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
    type LockFileSnapshot,
    readLockFileSnapshot,
    removeLockFileIfSnapshotMatches,
} from "@runwield/resources/locks";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { workRecords, type WorkRecordResource } from "./work-records.ts";
import { listWorkRecords, replaceWorkRecord, withLocalWorkRecordMutation } from "./work-record-store.ts";
import { supersedeWorkRecord } from "./work-records.ts";
import type { WorkRecordMnemotecaPort } from "./work-record-mnemoteca.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCK_WAIT_TIMEOUT_MS = 5 * 60_000;
const LOCK_STALE_MS = 10 * 60_000;
const RECOVERY_LOCK_STALE_MS = 30_000;
const LOCK_HEARTBEAT_MS = Math.floor(LOCK_STALE_MS / 3);
const RECOVERY_LOCK_HEARTBEAT_MS = Math.floor(RECOVERY_LOCK_STALE_MS / 3);
const LOCK_RETRY_MS = 50;
const INDEX_GUIDANCE = "Run `wld wr index rebuild` to repair the derived Work Record index.";

export interface WorkRecordSupersessionRecords {
    successorRecordId: string;
    predecessorRecordIds: string[];
}

export interface WorkRecordSupersessionOptions extends WorkRecordSupersessionRecords {
    mnemotecaPort: WorkRecordMnemotecaPort;
}

export interface WorkRecordSupersessionProposalEntry {
    successorRecordId: string;
    predecessorRecordId: string;
    reason: string;
}

interface PreparedReplacement {
    current: WorkRecordResource;
    markdown: string;
    parsed: WorkRecordResource;
}

export class WorkRecordSupersessionRollbackError extends Error {
    readonly uncertainRelativePaths: string[];
    readonly originalError: Error;

    constructor(originalError: Error, uncertainRelativePaths: string[], rollbackErrors: string[]) {
        super(
            `Work Record supersession failed and rollback was incomplete. Uncertain canonical paths: ${uncertainRelativePaths.join(
                ", ",
            )}. Original error: ${originalError.message}. Rollback errors: ${rollbackErrors.join(
                "; ",
            )}. Inspect these files before retrying; do not delete the successor blindly.`,
            { cause: originalError },
        );
        this.name = "WorkRecordSupersessionRollbackError";
        this.uncertainRelativePaths = uncertainRelativePaths;
        this.originalError = originalError;
    }
}

function validateId(value: string, label: string): string {
    if (typeof value !== "string" || !UUID_RE.test(value.trim())) {
        throw new Error(`${label} must be a plain UUID string.`);
    }
    return value.trim();
}

interface LockRecord {
    token: string;
    createdAt: number;
    updatedAt: number;
}

interface LockSnapshot extends LockFileSnapshot {
    record?: LockRecord;
}

async function readLockSnapshot(lockPath: string): Promise<LockSnapshot | undefined> {
    const snapshot = await readLockFileSnapshot(lockPath).catch((error: NodeJS.ErrnoException) => {
        // An active Windows holder prevents reads; no snapshot permits retirement.
        if (platform === "win32" && error.code === "EBUSY") return null;
        throw error;
    });
    if (!snapshot) return undefined;
    const record =
        snapshot.token && snapshot.createdAt !== undefined && snapshot.updatedAt !== undefined
            ? { token: snapshot.token, createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt }
            : undefined;
    return { ...snapshot, ...(record ? { record } : {}) };
}

async function readLockRecord(lockPath: string): Promise<LockRecord | undefined> {
    return (await readLockSnapshot(lockPath))?.record;
}

function createLock(lockPath: string, token: string): NativeFileLock {
    const file = openNativeFileLock(lockPath, "exclusive");
    try {
        file.lockSync(true);
        const now = Date.now();
        writeLockRecord(file, { token, createdAt: now, updatedAt: now });
        return file;
    } catch (error) {
        file.close();
        throw error;
    }
}

function writeLockRecord(file: NativeFileLock, record: LockRecord): void {
    file.replaceTextSync(JSON.stringify(record));
}

async function removeLockIfOwned(lockPath: string, token: string): Promise<void> {
    const current = await readLockSnapshot(lockPath);
    if (current?.record?.token !== token) return;
    await removeLockFileIfSnapshotMatches(lockPath, current);
}

function startLockHeartbeat(
    file: NativeFileLock,
    lockPath: string,
    token: string,
    intervalMs: number,
): ReturnType<typeof setInterval> {
    const timer = setInterval(async () => {
        try {
            const current = await readLockRecord(lockPath);
            if (current?.token !== token) return;
            writeLockRecord(file, { ...current, updatedAt: Date.now() });
        } catch {
            // A release or replacement can race with a heartbeat.
        }
    }, intervalMs);
    timer.unref();
    return timer;
}

function lockRelease(
    lockPath: string,
    file: NativeFileLock,
    token: string,
    heartbeat: ReturnType<typeof setInterval>,
): () => Promise<void> {
    return async () => {
        clearInterval(heartbeat);
        file.close();
        await removeLockIfOwned(lockPath, token);
    };
}

export async function acquireRecoveryLock(cwd: string): Promise<() => Promise<void>> {
    const lockPath = (await enterProjectRuntime(cwd)).selected.workRecordSupersessionRecoveryLockPath;
    await fsMkdir(dirname(lockPath), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
    const token = crypto.randomUUID();
    while (true) {
        try {
            const file = createLock(lockPath, token);
            return lockRelease(
                lockPath,
                file,
                token,
                startLockHeartbeat(file, lockPath, token, RECOVERY_LOCK_HEARTBEAT_MS),
            );
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
            const snapshot = await readLockSnapshot(lockPath);
            if (Date.now() >= deadline) {
                throw new Error(`Timed out waiting for the Work Record supersession recovery lock: ${lockPath}`);
            }
            if (
                snapshot &&
                Date.now() - (snapshot.record?.updatedAt ?? snapshot.mtime) > RECOVERY_LOCK_STALE_MS &&
                (await removeLockFileIfSnapshotMatches(lockPath, snapshot))
            ) {
                continue;
            }
            await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
        }
    }
}

export async function acquireSupersessionLock(cwd: string): Promise<() => Promise<void>> {
    if (currentWorkRecordOwner()) return async () => {};
    const lockPath = (await enterProjectRuntime(cwd)).selected.workRecordSupersessionLockPath;
    await fsMkdir(dirname(lockPath), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
    const token = crypto.randomUUID();
    while (true) {
        const releaseRecovery = await acquireRecoveryLock(cwd);
        try {
            try {
                const file = createLock(lockPath, token);
                const heartbeat = startLockHeartbeat(file, lockPath, token, LOCK_HEARTBEAT_MS);
                return async () => {
                    clearInterval(heartbeat);
                    const release = await acquireRecoveryLock(cwd);
                    try {
                        file.close();
                        await removeLockIfOwned(lockPath, token);
                    } finally {
                        await release();
                    }
                };
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
                const snapshot = await readLockSnapshot(lockPath);
                if (snapshot && Date.now() - (snapshot.record?.updatedAt ?? snapshot.mtime) > LOCK_STALE_MS) {
                    await removeLockFileIfSnapshotMatches(lockPath, snapshot);
                }
            }
        } finally {
            await releaseRecovery();
        }
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for the Work Record supersession lock: ${lockPath}`);
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
}

function uniqueRecordMap(records: WorkRecordResource[]): Map<string, WorkRecordResource> {
    const byId = new Map<string, WorkRecordResource>();
    for (const record of records) {
        const identity = record.attrs.recordId.toLowerCase();
        if (byId.has(identity)) {
            throw new Error(`Duplicate canonical Work Record recordId: ${record.attrs.recordId}.`);
        }
        byId.set(identity, record);
    }
    return byId;
}

function requestedIds(options: WorkRecordSupersessionRecords): { successorId: string; predecessorIds: string[] } {
    const successorId = validateId(options.successorRecordId, "successorRecordId");
    if (!Array.isArray(options.predecessorRecordIds) || options.predecessorRecordIds.length === 0) {
        throw new Error("predecessorRecordIds must contain at least one Work Record UUID.");
    }
    const predecessorIds = options.predecessorRecordIds.map((id, index) =>
        validateId(id, `predecessorRecordIds[${index}]`),
    );
    if (new Set(predecessorIds.map((id) => id.toLowerCase())).size !== predecessorIds.length) {
        throw new Error("predecessorRecordIds must not contain duplicates.");
    }
    if (predecessorIds.some((id) => id.toLowerCase() === successorId.toLowerCase())) {
        throw new Error("A Work Record cannot supersede itself.");
    }
    return { successorId, predecessorIds };
}

function supersedesList(value: string | string[] | undefined): string[] {
    if (Array.isArray(value)) return value;
    return value ? [value] : [];
}

function removeProposalCandidates(record: WorkRecordResource, ids: Set<string>) {
    const proposal = record.attrs.supersessionProposal;
    if (!proposal) return record.attrs;
    const candidates = proposal.candidates.filter((candidate) => !ids.has(candidate.recordId.toLowerCase()));
    const attrs = { ...record.attrs };
    if (candidates.length) attrs.supersessionProposal = { candidates };
    else delete attrs.supersessionProposal;
    return attrs;
}

function prepareReplacement(current: WorkRecordResource, attrs: WorkRecordResource["attrs"]): PreparedReplacement {
    const markdown = workRecords.documents.format(attrs, current.body);
    const parsed = workRecords.documents.parse(markdown, {
        path: current.path,
        relativePath: current.relativePath,
    });
    return { current, markdown, parsed };
}

async function writePrepared(cwd: string, replacements: PreparedReplacement[]): Promise<void> {
    const ordered = [...replacements].sort((a, b) => a.current.relativePath.localeCompare(b.current.relativePath));
    const written: PreparedReplacement[] = [];
    try {
        for (const replacement of ordered) {
            await replaceWorkRecord(cwd, replacement.current, replacement.markdown);
            written.push(replacement);
        }
    } catch (error) {
        const rollbackErrors: string[] = [];
        const uncertainRelativePaths: string[] = [];
        for (const replacement of written.reverse()) {
            try {
                await replaceWorkRecord(cwd, replacement.parsed, replacement.current.markdown);
            } catch (rollbackError) {
                uncertainRelativePaths.push(replacement.current.relativePath);
                rollbackErrors.push(
                    `${replacement.current.relativePath}: ${
                        rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
                    }`,
                );
            }
        }
        if (rollbackErrors.length) {
            const originalError = error instanceof Error ? error : new Error(String(error));
            throw new WorkRecordSupersessionRollbackError(originalError, uncertainRelativePaths, rollbackErrors);
        }
        throw error;
    }
}

export async function projectFreshCanonicalRecords(
    cwd: string,
    changedRecordIds: string[],
    mnemotecaPort: WorkRecordMnemotecaPort,
): Promise<{ records?: WorkRecordResource[]; warning?: string }> {
    let release: (() => Promise<void>) | undefined;
    const failures: string[] = [];
    try {
        release = await acquireSupersessionLock(cwd);
        return await withLocalWorkRecordMutation(cwd, async () => {
            const byId = uniqueRecordMap(await listWorkRecords(cwd, { createDir: false }));
            const records = changedRecordIds.map((recordId) => {
                const record = byId.get(recordId.toLowerCase());
                if (!record) throw new Error(`Changed Work Record was not found during index projection: ${recordId}.`);
                return record;
            });
            for (const record of records) {
                try {
                    await workRecordIndex.sync(cwd, record, { mnemotecaPort });
                } catch (error) {
                    failures.push(
                        `${record.attrs.recordId}: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            }
            return {
                records,
                ...(failures.length
                    ? {
                          warning: `Canonical Work Records were updated, but index sync failed: ${failures.join(
                              "; ",
                          )} ${INDEX_GUIDANCE}`,
                      }
                    : {}),
            };
        });
    } catch (error) {
        return {
            warning: `Canonical Work Records were updated, but index sync failed: ${
                error instanceof Error ? error.message : String(error)
            } ${INDEX_GUIDANCE}`,
        };
    } finally {
        await release?.();
    }
}

async function applyLocked(
    cwd: string,
    options: WorkRecordSupersessionRecords,
    requirePending: boolean,
): Promise<WorkRecordResource[]> {
    const { successorId, predecessorIds } = requestedIds(options);
    const records = await listWorkRecords(cwd, { createDir: false });
    const byId = uniqueRecordMap(records);
    const successor = byId.get(successorId.toLowerCase());
    if (!successor) throw new Error(`Successor Work Record was not found: ${successorId}.`);
    const predecessors = predecessorIds.map((id) => {
        const record = byId.get(id.toLowerCase());
        if (!record) throw new Error(`Predecessor Work Record was not found: ${id}.`);
        if (
            record.attrs.supersededBy &&
            record.attrs.supersededBy.toLowerCase() !== successor.attrs.recordId.toLowerCase()
        ) {
            throw new Error(
                `Work Record ${record.attrs.recordId} is already superseded by ${record.attrs.supersededBy}.`,
            );
        }
        return record;
    });
    const pending = new Set(
        (successor.attrs.supersessionProposal?.candidates || []).map((item) => item.recordId.toLowerCase()),
    );
    if (requirePending) {
        const absent = predecessorIds.filter((id) => !pending.has(id.toLowerCase()));
        if (absent.length) throw new Error(`Supersession proposal is not pending for: ${absent.join(", ")}.`);
    }
    const requested = new Set(predecessorIds.map((id) => id.toLowerCase()));
    const successorAttrs = removeProposalCandidates(successor, requested);
    const priorIds = supersedesList(successorAttrs.supersedes);
    const seenSupersedes = new Set(priorIds.map((id) => id.toLowerCase()));
    successorAttrs.supersedes = [...priorIds];
    for (const predecessor of predecessors) {
        const identity = predecessor.attrs.recordId.toLowerCase();
        if (seenSupersedes.has(identity)) continue;
        seenSupersedes.add(identity);
        successorAttrs.supersedes.push(predecessor.attrs.recordId);
    }
    const replacements = [
        prepareReplacement(successor, successorAttrs),
        ...predecessors.map((record) =>
            prepareReplacement(record, supersedeWorkRecord(record.attrs, successor.attrs.recordId)),
        ),
    ];
    await writePrepared(cwd, replacements);
    return replacements.map((replacement) => replacement.parsed);
}

export async function applyWorkRecordSupersession(cwd: string, options: WorkRecordSupersessionOptions) {
    return await withWorkRecordMutation(() => applyWorkRecordSupersessionLocked(cwd, options));
}

/** Settle canonical relationships before exposing a pending recording to the index. */
export async function writeWorkRecordSupersession(cwd: string, options: WorkRecordSupersessionRecords) {
    const release = await acquireSupersessionLock(cwd);
    try {
        return await withLocalWorkRecordMutation(cwd, () => applyLocked(cwd, options, false));
    } finally {
        await release();
    }
}

async function applyWorkRecordSupersessionLocked(cwd: string, options: WorkRecordSupersessionOptions) {
    const records = await writeWorkRecordSupersession(cwd, options);
    const projection = await projectFreshCanonicalRecords(
        cwd,
        records.map((record) => record.attrs.recordId),
        options.mnemotecaPort,
    );
    return {
        records: projection.records || records,
        ...(projection.warning ? { indexWarning: projection.warning } : {}),
    };
}

export async function listWorkRecordSupersessionProposals(cwd: string): Promise<WorkRecordSupersessionProposalEntry[]> {
    const records = await workRecordCollections.forCheckout(cwd).list();
    return records.flatMap((record) =>
        (record.attrs.supersessionProposal?.candidates || []).map((candidate) => ({
            successorRecordId: record.attrs.recordId,
            predecessorRecordId: candidate.recordId,
            reason: candidate.reason,
        })),
    );
}

export async function confirmWorkRecordSupersession(cwd: string, options: WorkRecordSupersessionOptions) {
    return await withWorkRecordMutation(() => confirmWorkRecordSupersessionLocked(cwd, options));
}

async function confirmWorkRecordSupersessionLocked(cwd: string, options: WorkRecordSupersessionOptions) {
    const release = await acquireSupersessionLock(cwd);
    let records: WorkRecordResource[];
    try {
        records = await withLocalWorkRecordMutation(cwd, () => applyLocked(cwd, options, true));
    } finally {
        await release();
    }
    const projection = await projectFreshCanonicalRecords(
        cwd,
        records.map((record) => record.attrs.recordId),
        options.mnemotecaPort,
    );
    return {
        records: projection.records || records,
        ...(projection.warning ? { indexWarning: projection.warning } : {}),
    };
}

export async function rejectWorkRecordSupersession(cwd: string, options: WorkRecordSupersessionOptions) {
    return await withWorkRecordMutation(() => rejectWorkRecordSupersessionLocked(cwd, options));
}

async function rejectWorkRecordSupersessionLocked(cwd: string, options: WorkRecordSupersessionOptions) {
    const release = await acquireSupersessionLock(cwd);
    let successor: WorkRecordResource;
    try {
        successor = await withLocalWorkRecordMutation(cwd, async () => {
            const { successorId, predecessorIds } = requestedIds(options);
            const records = await listWorkRecords(cwd, { createDir: false });
            const current = uniqueRecordMap(records).get(successorId.toLowerCase());
            if (!current) throw new Error(`Successor Work Record was not found: ${successorId}.`);
            const pending = new Set(
                (current.attrs.supersessionProposal?.candidates || []).map((item) => item.recordId.toLowerCase()),
            );
            const absent = predecessorIds.filter((id) => !pending.has(id.toLowerCase()));
            if (absent.length) throw new Error(`Supersession proposal is not pending for: ${absent.join(", ")}.`);
            const replacement = prepareReplacement(
                current,
                removeProposalCandidates(current, new Set(predecessorIds.map((id) => id.toLowerCase()))),
            );
            await writePrepared(cwd, [replacement]);
            return replacement.parsed;
        });
    } finally {
        await release();
    }
    const projection = await projectFreshCanonicalRecords(cwd, [successor.attrs.recordId], options.mnemotecaPort);
    return {
        record: projection.records?.[0] || successor,
        ...(projection.warning ? { indexWarning: projection.warning } : {}),
    };
}

export interface WorkRecordSupersessionProposalDecisionOptions {
    successorRecordId: string;
    predecessorRecordId: string;
    mnemotecaPort: WorkRecordMnemotecaPort;
}

export function confirmWorkRecordSupersessionProposal(
    cwd: string,
    options: WorkRecordSupersessionProposalDecisionOptions,
) {
    return confirmWorkRecordSupersession(cwd, {
        successorRecordId: options.successorRecordId,
        predecessorRecordIds: [options.predecessorRecordId],
        mnemotecaPort: options.mnemotecaPort,
    });
}

export function rejectWorkRecordSupersessionProposal(
    cwd: string,
    options: WorkRecordSupersessionProposalDecisionOptions,
) {
    return rejectWorkRecordSupersession(cwd, {
        successorRecordId: options.successorRecordId,
        predecessorRecordIds: [options.predecessorRecordId],
        mnemotecaPort: options.mnemotecaPort,
    });
}

export const listPendingWorkRecordSupersessionProposals = listWorkRecordSupersessionProposals;
