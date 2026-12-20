/** Durable request receipts for Owner Workspace operations. */

import type { SQLOutputValue } from "node:sqlite";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import type { OwnerCoordinationDatabase } from "./database.ts";

interface SessionIdentity {
    runwieldSessionId: string;
    projectId: string;
}

interface ClockOptions {
    now?: () => string;
}

type OperationKind = "bootstrap" | "continuation" | "plan_action";
type OperationStatus = "accepted" | "running" | "completed" | "failed" | "conflict";

interface OperationRequestIdentity {
    deviceId?: string | null;
    requestId: string;
    requestHash: string;
    /** Older receipts hashed the Session generation. Check that hash only on retries; store requestHash for new receipts. */
    legacyRequestHash?: string;
}

interface CreateReceiptOptions extends SessionIdentity, OperationRequestIdentity, ClockOptions {
    kind: OperationKind;
    operationId?: string;
    idFactory?: () => string;
}

interface FindReceiptOptions extends Partial<SessionIdentity>, OperationRequestIdentity {}

interface ReceiptLookupOptions
    extends Partial<SessionIdentity>, Pick<OperationRequestIdentity, "deviceId" | "requestId"> {}

interface UpdateReceiptOptions extends ClockOptions {
    status: OperationStatus;
    resultHttpStatus?: number | null;
    resultBody?: JsonRecord;
    errorCode?: string | null;
    errorMessage?: string | null;
}

// SQLite exposes generic values. These row shapes follow the owner schema.
type SqlRow = Record<string, SQLOutputValue>;

interface OperationRow extends SqlRow {
    id: string;
    device_id: string | null;
    request_id: string;
    request_hash: string;
    runwield_session_id: string;
    project_id: string;
    kind: OperationKind;
    status: OperationStatus;
    operation_id: string;
    started_at: string;
    updated_at: string;
    completed_at: string | null;
    result_http_status: number | null;
    result_json: string | null;
    error_code: string | null;
    error_message: string | null;
}

function requireDatabase(value: OwnerCoordinationDatabase) {
    if (!value || typeof value !== "object" || !("handle" in value)) throw new Error("Owner database is required");
    return value;
}

function isoNow(now?: () => string) {
    return now ? now() : new Date().toISOString();
}

function newId(idFactory?: () => string) {
    return idFactory ? idFactory() : crypto.randomUUID();
}

const MAX_OPERATION_RESULT_JSON_BYTES = 32 * 1024;

function encodeOperationResult(result: JsonRecord | undefined) {
    if (result === undefined) return null;
    const text = JSON.stringify(result);
    if (new TextEncoder().encode(text).byteLength > MAX_OPERATION_RESULT_JSON_BYTES) {
        throw new Error("Operation receipt result is too large");
    }
    return text;
}

function decodeOperationResult(value: SQLOutputValue | undefined): JsonRecord | null {
    if (typeof value !== "string") return null;
    if (!value) return null;
    try {
        return JSON.parse(value) as JsonRecord;
    } catch {
        return null;
    }
}

export function createOrGetOperationReceipt(database: OwnerCoordinationDatabase, options: CreateReceiptOptions) {
    const ownerDb = requireDatabase(database);
    const now = isoNow(options.now);
    return ownerDb.transaction(() => {
        const existing = ownerDb.handle
            .prepare(
                "SELECT * FROM owner_session_operations WHERE device_id IS ? AND runwield_session_id = ? AND request_id = ?",
            )
            .get(options.deviceId ?? null, options.runwieldSessionId, options.requestId);
        if (existing) {
            if (existing.request_hash !== options.requestHash && existing.request_hash !== options.legacyRequestHash) {
                throw new Error("Operation request id was reused with different input");
            }
            return { ...operationFromRow(existing)!, wasCreated: false };
        }
        const id = newId(options.idFactory);
        const operationId = options.operationId || newId(options.idFactory);
        ownerDb.handle
            .prepare(
                `INSERT INTO owner_session_operations(id, device_id, request_id, request_hash, runwield_session_id,
                project_id, kind, status, operation_id, started_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?, ?)`,
            )
            .run(
                id,
                options.deviceId ?? null,
                options.requestId,
                options.requestHash,
                options.runwieldSessionId,
                options.projectId,
                options.kind,
                operationId,
                now,
                now,
            );
        const created = operationFromRow(
            ownerDb.handle.prepare("SELECT * FROM owner_session_operations WHERE id = ?").get(id),
        );
        return { ...created!, wasCreated: true };
    });
}

export function findOperationReceiptByRequest(
    database: OwnerCoordinationDatabase,
    options: FindReceiptOptions,
    projectRowKeys: string[] = [],
) {
    const receipt = readOperationReceiptByRequest(database, options, projectRowKeys);
    if (receipt && receipt.requestHash !== options.requestHash && receipt.requestHash !== options.legacyRequestHash) {
        throw new Error("Operation request id was reused with different input");
    }
    return receipt;
}

/** Read the outcome of a request without resending its input or changing its receipt. */
export function readOperationReceiptByRequest(
    database: OwnerCoordinationDatabase,
    options: ReceiptLookupOptions,
    projectRowKeys: string[] = [],
) {
    const ownerDb = requireDatabase(database);
    if (!options.runwieldSessionId && !options.projectId) {
        throw new Error("Operation lookup requires a Session or Project.");
    }
    const existing = options.runwieldSessionId
        ? ownerDb.handle
              .prepare(
                  "SELECT * FROM owner_session_operations WHERE device_id IS ? AND runwield_session_id = ? AND request_id = ?",
              )
              .get(options.deviceId ?? null, options.runwieldSessionId, options.requestId)
        : ownerDb.handle
              .prepare(
                  `SELECT * FROM owner_session_operations
                   WHERE device_id IS ? AND request_id = ?
                     AND (project_id = ? OR project_id IN (SELECT value FROM json_each(?)))
                   ORDER BY started_at, id LIMIT 1`,
              )
              .get(
                  options.deviceId ?? null,
                  options.requestId,
                  options.projectId ?? null,
                  JSON.stringify(projectRowKeys),
              );
    return operationFromRow(existing);
}

export function updateOperationReceipt(
    database: OwnerCoordinationDatabase,
    operationId: string,
    updates: UpdateReceiptOptions,
) {
    const ownerDb = requireDatabase(database);
    const now = isoNow(updates.now);
    const completedAt =
        updates.status === "completed" || updates.status === "failed" || updates.status === "conflict" ? now : null;
    if (updates.resultHttpStatus !== undefined && updates.resultHttpStatus !== null) {
        const status = Number(updates.resultHttpStatus);
        if (!Number.isInteger(status) || status < 100 || status > 599) {
            throw new Error("Operation receipt result HTTP status is invalid");
        }
    }
    const resultJson = encodeOperationResult(updates.resultBody);
    const result = ownerDb.handle
        .prepare(
            `UPDATE owner_session_operations
            SET status = ?, updated_at = ?, completed_at = COALESCE(?, completed_at),
                result_http_status = ?, result_json = COALESCE(?, result_json), error_code = ?, error_message = ?
          WHERE operation_id = ?`,
        )
        .run(
            updates.status,
            now,
            completedAt,
            updates.resultHttpStatus ?? null,
            resultJson,
            updates.errorCode ?? null,
            updates.errorMessage ?? null,
            operationId,
        );
    if (result.changes !== 1) throw new Error("Operation receipt not found");
    return getOperationReceipt(database, operationId);
}

export function getOperationReceipt(database: OwnerCoordinationDatabase, operationId: string) {
    const ownerDb = requireDatabase(database);
    return operationFromRow(
        ownerDb.handle.prepare("SELECT * FROM owner_session_operations WHERE operation_id = ?").get(operationId),
    );
}

function operationFromRow(row: SqlRow | undefined) {
    if (!row) return null;
    const stored = row as OperationRow;
    return {
        id: stored.id,
        deviceId: stored.device_id,
        requestId: stored.request_id,
        requestHash: stored.request_hash,
        runwieldSessionId: stored.runwield_session_id,
        projectId: stored.project_id,
        kind: stored.kind,
        status: stored.status,
        operationId: stored.operation_id,
        startedAt: stored.started_at,
        updatedAt: stored.updated_at,
        completedAt: stored.completed_at,
        resultHttpStatus:
            stored.result_http_status === null || stored.result_http_status === undefined
                ? null
                : Number(stored.result_http_status),
        resultBody: decodeOperationResult(stored.result_json),
        errorCode: stored.error_code,
        errorMessage: stored.error_message,
    };
}
