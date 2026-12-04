/** File-free, operation-scoped messages on the existing authenticated control channel. */
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { MAX_REVIEW_IMAGE_BYTES } from "@runwield/plans/review-images";

import type { PlanAssociatedSession } from "../plan-session-lookup.ts";
import type { ManifestPlanAssociation } from "../plan-association.ts";
import type { SessionExport } from "../session-export.ts";
import type { CommittedSegmentRollover as RemoteRolloverResult } from "../segment-rollover.ts";
export type {
    CommittedSegmentRollover as RemoteRolloverResult,
    SegmentRolloverRequest as RemoteRolloverOptions,
} from "../segment-rollover.ts";
import type {
    LastPlanReviewReference,
    RegisterSessionArtifactOptions,
    TranscriptEvidence,
} from "../persistence/file-session-store-types.ts";

import { MAX_SESSION_BYTES } from "../persistence/session-jsonl.ts";
export const MAX_SESSION_SNAPSHOT_BYTES = MAX_SESSION_BYTES * 6 + 4096;
export const MAX_PLAN_REVIEW_IMAGE_BASE64 = Math.ceil(MAX_REVIEW_IMAGE_BYTES / 3) * 4;
export const MAX_PLAN_REVIEW_IMAGE_PART = 4 * 1024 * 1024;
export { REMOTE_SESSION_IDENTITY_ENTRY } from "../persistence/segment-lineage.ts";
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

export interface RemoteRolloverReceipt {
    operation: string;
    result: RemoteRolloverResult;
}
export interface RemotePlanSession extends PlanAssociatedSession {
    transcriptPath: "";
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
    lastPlanReview: LastPlanReviewReference | null;
    planAssociations: ManifestPlanAssociation[];
}
export type RemoteArtifactOptions = Omit<RegisterSessionArtifactOptions, "idFactory" | "now">;
export type RemotePlanReview = Pick<
    LastPlanReviewReference,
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
    expectedGeneration?: number | null;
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
    active?: true;
    contents?: string;
}

export interface RemoteSessionControlResponse {
    operation?: string;
    refreshRequired?: true;
    sessions?: RemoteSessionSummary[];
    exported?: SessionExport;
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
        if (
            validId(input.sessionId) &&
            validId(input.admissionId) &&
            (keys === "admissionId,kind,sessionId" ||
                (keys === "admissionId,expectedGeneration,kind,sessionId" &&
                    (input.expectedGeneration === null ||
                        (typeof input.expectedGeneration === "number" &&
                            Number.isSafeInteger(input.expectedGeneration) &&
                            input.expectedGeneration >= 0))))
        )
            return;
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
