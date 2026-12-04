import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { MAX_REVIEW_IMAGE_BYTES } from "@runwield/plans/review-images";

/** File-free, operation-scoped messages on the existing authenticated control channel. */
import type { PlanAssociatedSession } from "../session/plan-session-lookup.ts";
import type { ManifestPlanAssociation } from "@runwield/session-runtime/transcript";
import type { TranscriptEvidence } from "@runwield/session-runtime/persistence";

import { MAX_SESSION_BYTES } from "@runwield/session-runtime/persistence/jsonl";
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
    lastPlanReview: import("@runwield/session-runtime/persistence").LastPlanReviewReference | null;
    planAssociations: ManifestPlanAssociation[];
}
export type RemoteArtifactOptions = Omit<
    import("@runwield/session-runtime/persistence").RegisterSessionArtifactOptions,
    "idFactory" | "now"
>;
export type RemotePlanReview = Pick<
    import("@runwield/session-runtime/persistence").LastPlanReviewReference,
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
