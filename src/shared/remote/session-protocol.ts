import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { MAX_REVIEW_IMAGE_BYTES } from "@runwield/plans/review-images";

export function sessionDigest(contents: string | Uint8Array): string {
    return createHash("sha256").update(contents).digest("hex");
}
/** File-free, operation-scoped messages on the existing authenticated control channel. */
import type { PlanAssociatedSession } from "../session/plan-session-lookup.ts";
import type { ManifestPlanAssociation } from "@runwield/session-runtime/transcript";
import type { TranscriptEvidence } from "../session/file-session-store-types.ts";

export const MAX_SESSION_BYTES = 16 * 1024 * 1024;
export const MAX_SESSION_SNAPSHOT_BYTES = MAX_SESSION_BYTES * 6 + 4096;
export const MAX_PLAN_REVIEW_IMAGE_BASE64 = Math.ceil(MAX_REVIEW_IMAGE_BYTES / 3) * 4;
export const MAX_PLAN_REVIEW_IMAGE_PART = 4 * 1024 * 1024;
export const REMOTE_SESSION_IDENTITY_ENTRY = "runwield.remote_identity";
export interface RemoteSessionRequest {
    operation: string;
    sequence: number;
    kind:
        | "hydrate"
        | "inspect"
        | "append"
        | "rewrite"
        | "attachment"
        | "attachment-read"
        | "plan-review-attachment-read"
        | "plan-review-image-part"
        | "plan-review-append"
        | "checkpoint"
        | "uncertain"
        | "artifact"
        | "plan-association"
        | "plan-review"
        | "segment"
        | "records"
        | "plan-sessions"
        | "rollover";
    /** Exact JSONL bytes, attachment JSON, or an attachment ref; never a path or a writer proof. */
    contents: string;
}
export interface RemotePlanReviewAttachmentQuery {
    segmentId: string;
    ref: string;
}

export interface RemotePlanReviewImageBlock extends RemotePlanReviewAttachmentQuery {
    index: number;
}

export interface RemotePlanReviewImagePart extends RemotePlanReviewImageBlock {
    offset: number;
    data: string;
}

export interface RemotePlanReviewAppend {
    entry: Extract<FileEntry, { type: "message" }>;
    blocks: RemotePlanReviewImageBlock[];
    digest: string;
}

export interface RemoteRolloverOptions {
    kind: "execution" | "semantic_repair";
    transcriptCwd?: string;
    continuation: import("../workflow/execution-segment-handoff.ts").SegmentHandoffPayload;
    expectedGeneration?: number | null;
    lineageGroupKey?: string | null;
}
export type RemoteRolloverResult = Omit<
    import("../session/segment-rollover.ts").SegmentRolloverResult,
    "transcriptPath" | "successorProof"
>;
export interface RemoteRolloverReceipt {
    operation: string;
    result: RemoteRolloverResult;
}
export interface RemotePlanSession extends PlanAssociatedSession {
    verified: boolean;
}
export interface RemotePlanSessionQuery {
    planId: string;
    sessionId?: string;
}
export interface RemoteSessionRecords {
    /** Present when the laptop has verified the Session's Project binding. */
    projectId?: import("@runwield/projects").ProjectId;
    planSessions: RemotePlanSession[];
    lastPlanReview: import("../session/file-session-store-types.ts").LastPlanReviewReference | null;
    planAssociations: ManifestPlanAssociation[];
}
export type RemoteArtifactOptions = Omit<
    import("../session/file-session-store-types.ts").RegisterSessionArtifactOptions,
    "idFactory" | "now"
>;
export type RemotePlanReview = Pick<
    import("../session/file-session-store-types.ts").LastPlanReviewReference,
    | "planId"
    | "planName"
    | "planningAgentName"
    | "submission"
    | "handledOperationId"
    | "workspaceSubmission"
    | "approvalImages"
>;
export interface RemoteSessionResponse {
    operation: string;
    sequence: number;
    contents: string;
    evidence: TranscriptEvidence;
}
export interface RemoteSessionConnection {
    baseUrl: string;
    credential: string;
    operation: string;
    timeoutMs?: number;
}
export interface RemoteSessionCreateRequest {
    kind: "create";
    sessionId: string;
    name: string;
    admissionId: string;
}
export interface RemoteSessionBeginRequest {
    kind: "begin";
    sessionId: string;
    admissionId: string;
}
export type RemoteSessionAdmissionRequest = RemoteSessionCreateRequest | RemoteSessionBeginRequest;
export type RemoteSessionControlRequest =
    | RemoteSessionAdmissionRequest
    | { kind: "checkpoint"; operation: string }
    | { kind: "markUncertain"; operation: string }
    | { kind: "markUncertain"; admissionId: string }
    | { kind: "list"; sessionId?: string }
    | { kind: "export"; sessionId: string };

export interface RemoteSessionSummary {
    id: string;
    name: string;
    firstMessage: string;
    messageCount: number;
    modified: string;
    generation?: number;
    contents?: string;
}

export interface RemoteSessionControlResponse {
    operation?: string;
    sessions?: RemoteSessionSummary[];
    exported?: import("../session/session-export.ts").SessionExport;
}

export function validateSessionControlRequest(input: RemoteSessionControlRequest): void {
    if (!input || typeof input !== "object") throw new Error("Invalid Session control request");
    const keys = Object.keys(input).sort().join(",");
    const validId = (id: string | undefined) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
    if ("sessionId" in input && !validId(input.sessionId)) throw new Error("Invalid Session control identity");
    if ("operation" in input && !validId(input.operation)) throw new Error("Invalid Session control identity");
    if ("admissionId" in input && !validId(input.admissionId)) throw new Error("Invalid Session admission identity");
    if (input.kind === "create") {
        if (
            keys === "admissionId,kind,name,sessionId" &&
            typeof input.name === "string" &&
            input.name.length <= 1024 &&
            validId(input.sessionId) &&
            validId(input.admissionId)
        )
            return;
    } else if (input.kind === "begin") {
        if (keys === "admissionId,kind,sessionId" && validId(input.sessionId) && validId(input.admissionId)) return;
    } else if (input.kind === "checkpoint" || input.kind === "markUncertain") {
        if (keys === "kind,operation" && "operation" in input && validId(input.operation)) return;
        if (input.kind === "markUncertain" && keys === "admissionId,kind" && "admissionId" in input) return;
    } else if (input.kind === "export") {
        if (keys === "kind,sessionId" && validId(input.sessionId)) return;
    } else if (input.kind === "list") {
        if (keys === "kind" || (keys === "kind,sessionId" && input.sessionId && validId(input.sessionId))) return;
    }
    throw new Error("Invalid Session control request");
}

export interface SessionWorkerRequest {
    connection: RemoteSessionConnection;
    payload: string;
    result: SharedArrayBuffer;
    fault: SharedArrayBuffer;
}

export function validateSessionRequest(input: RemoteSessionRequest): void {
    if (
        !input ||
        Object.keys(input).sort().join(",") !== "contents,kind,operation,sequence" ||
        typeof input.operation !== "string" ||
        !/^[a-zA-Z0-9-]{1,128}$/.test(input.operation) ||
        !Number.isSafeInteger(input.sequence) ||
        input.sequence < 0 ||
        ![
            "hydrate",
            "inspect",
            "append",
            "rewrite",
            "attachment",
            "attachment-read",
            "plan-review-attachment-read",
            "plan-review-image-part",
            "plan-review-append",
            "checkpoint",
            "uncertain",
            "artifact",
            "plan-association",
            "plan-review",
            "segment",
            "records",
            "plan-sessions",
            "rollover",
        ].includes(input.kind) ||
        typeof input.contents !== "string" ||
        new TextEncoder().encode(input.contents).length > MAX_SESSION_BYTES ||
        (![
            "append",
            "rewrite",
            "attachment",
            "attachment-read",
            "plan-review-attachment-read",
            "plan-review-image-part",
            "plan-review-append",
            "artifact",
            "plan-association",
            "plan-review",
            "plan-sessions",
            "rollover",
        ].includes(input.kind) &&
            input.contents !== "")
    )
        throw new Error("Invalid remote Session request");
}

/** Validate current Pi JSONL before admitting an in-memory remote manager. No file paths cross the wire. */
export function parseRemoteSessionTranscript(contents: string): FileEntry[] {
    if (!contents.endsWith("\n")) throw new Error("Session transcript must end with a newline");
    const entries: FileEntry[] = contents
        .slice(0, -1)
        .split("\n")
        .map((line) => JSON.parse(line));
    const header = entries[0];
    if (
        !header ||
        header.type !== "session" ||
        header.version !== 3 ||
        typeof header.id !== "string" ||
        !header.id ||
        typeof header.cwd !== "string" ||
        !header.cwd ||
        typeof header.timestamp !== "string" ||
        !Number.isFinite(Date.parse(header.timestamp))
    )
        throw new Error("Session header requires laptop migration or is invalid");
    const ids = new Set<string>();
    for (const entry of entries.slice(1)) {
        if (
            !entry ||
            entry.type === "session" ||
            ![
                "message",
                "thinking_level_change",
                "model_change",
                "usage",
                "compaction",
                "branch_summary",
                "custom",
                "custom_message",
                "context_edit",
                "label",
                "session_info",
            ].includes(entry.type) ||
            typeof entry.id !== "string" ||
            !entry.id ||
            ids.has(entry.id) ||
            typeof entry.timestamp !== "string" ||
            !Number.isFinite(Date.parse(entry.timestamp)) ||
            (entry.parentId !== null && (typeof entry.parentId !== "string" || !ids.has(entry.parentId)))
        )
            throw new Error("Invalid Session entry identity or parent");
        switch (entry.type) {
            case "message":
                if (!entry.message || typeof entry.message.role !== "string") {
                    throw new Error("Invalid Session message");
                }
                break;
            case "custom":
            case "custom_message":
                if (typeof entry.customType !== "string" || !entry.customType) {
                    throw new Error("Invalid Session custom entry");
                }
                break;
            case "model_change":
                if (typeof entry.provider !== "string" || typeof entry.modelId !== "string") {
                    throw new Error("Invalid model entry");
                }
                break;
            case "thinking_level_change":
                if (typeof entry.thinkingLevel !== "string") throw new Error("Invalid thinking entry");
                break;
            case "compaction":
                if (
                    typeof entry.summary !== "string" ||
                    typeof entry.firstKeptEntryId !== "string" ||
                    !Number.isFinite(entry.tokensBefore)
                )
                    throw new Error("Invalid compaction entry");
                break;
            case "branch_summary":
                if (typeof entry.summary !== "string" || typeof entry.fromId !== "string") {
                    throw new Error("Invalid branch entry");
                }
                break;
            case "context_edit":
            case "label":
                if (!ids.has(entry.targetId)) throw new Error("Invalid Session entry target");
                break;
        }
        ids.add(entry.id);
    }
    return entries;
}

export interface RecoverableSessionTranscript {
    contents: string;
    terminalEntryId: string | null;
}

/** Keep complete entries; an interrupted final JSONL write cannot authorize work or trigger effect replay. */
export function inspectRecoverableSessionTranscript(bytes: Uint8Array): RecoverableSessionTranscript {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let contents: string;
    let entries: FileEntry[];
    try {
        contents = decoder.decode(bytes);
        if (!contents.endsWith("\n")) contents += "\n";
        entries = parseRemoteSessionTranscript(contents);
    } catch (error) {
        // A malformed complete line is not an interrupted tail and must not be discarded.
        if (bytes.at(-1) === 10) throw error;
        contents = decoder.decode(bytes.subarray(0, bytes.lastIndexOf(10) + 1));
        entries = parseRemoteSessionTranscript(contents);
    }
    const last = entries.at(-1);
    return { contents, terminalEntryId: last?.type === "session" ? null : (last?.id ?? null) };
}
