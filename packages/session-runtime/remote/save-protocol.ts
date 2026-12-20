/** Frames the worker's existing Session save and attachment requests. */
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { MAX_REVIEW_IMAGE_BYTES } from "@runwield/session-files";
import type { TranscriptEvidence } from "../persistence/file-session-store-types.ts";
import { MAX_SESSION_BYTES } from "../persistence/session-jsonl.ts";
export const MAX_SESSION_SNAPSHOT_BYTES = MAX_SESSION_BYTES * 6 + 4096;
export const MAX_PLAN_REVIEW_IMAGE_BASE64 = Math.ceil(MAX_REVIEW_IMAGE_BYTES / 3) * 4;
export const MAX_PLAN_REVIEW_IMAGE_PART = 4 * 1024 * 1024;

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
        | "artifact"
        | "plan-association"
        | "plan-review"
        | "segment"
        | "records"
        | "plan-sessions"
        | "rollover";
    /** Exact JSONL bytes, attachment JSON, or an attachment ref; never a laptop transcript path. */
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

export interface RemoteTranscriptSelection {
    projectId: string;
    segmentId: string;
    piSessionId: string;
}

export interface RemoteSessionResponse {
    operation: string;
    sequence: number;
    contents: string;
    /** The snapshot returned by this read or the bytes accepted by this write. */
    evidence: TranscriptEvidence | null;
    selection?: RemoteTranscriptSelection;
}
export interface RemoteSessionConnection {
    baseUrl: string;
    credential: string;
    operation: string;
    timeoutMs?: number;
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
