/** File-free, operation-scoped messages on the existing authenticated control channel. */
import type { PlanAssociatedSession } from "../plan-session-lookup.ts";
import type { ManifestPlanAssociation } from "../plan-association.ts";
import type { SessionExport } from "../session-export.ts";
import type { CommittedSegmentRollover as RemoteRolloverResult, SegmentRolloverRequest } from "../segment-rollover.ts";
export type { CommittedSegmentRollover as RemoteRolloverResult } from "../segment-rollover.ts";
export interface RemoteRolloverOptions extends SegmentRolloverRequest {
    successorSegmentId?: string;
}

export interface RemoteRolloverRecovery {
    predecessorSegmentId: string;
    successorSegmentId: string;
}
import type {
    LastPlanReviewReference,
    RegisterSessionArtifactOptions,
} from "../persistence/file-session-store-types.ts";

export {
    MAX_SESSION_SNAPSHOT_BYTES,
    MAX_PLAN_REVIEW_IMAGE_BASE64,
    MAX_PLAN_REVIEW_IMAGE_PART,
    validateSessionRequest,
    type RemotePlanReviewAppend,
    type RemotePlanReviewAttachmentQuery,
    type RemotePlanReviewImageBlock,
    type RemotePlanReviewImagePart,
    type RemoteSessionConnection,
    type RemoteSessionRequest,
    type RemoteSessionResponse,
    type RemoteTranscriptSelection,
} from "./save-protocol.ts";
export { REMOTE_SESSION_IDENTITY_ENTRY } from "../persistence/segment-lineage.ts";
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
    rollover?: RemoteRolloverRecovery;
}
export type RemoteSessionAdmissionRequest = RemoteSessionCreateRequest | RemoteSessionBeginRequest;
export type RemoteSessionControlRequest =
    | RemoteSessionAdmissionRequest
    | { kind: "close"; operation: string }
    | { kind: "close"; admissionId: string }
    | { kind: "list"; sessionId?: string }
    | { kind: "export"; sessionId: string };

export interface RemoteSessionSummary {
    id: string;
    name: string;
    firstMessage: string;
    messageCount: number;
    modified: string;
    contents?: string;
}

export interface RemoteSessionControlResponse {
    operation?: string;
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
        if (!validId(input.sessionId) || !validId(input.admissionId))
            throw new Error("Invalid Session admission identity");
        if (keys === "admissionId,kind,sessionId") return;
        if (
            keys === "admissionId,kind,rollover,sessionId" &&
            input.rollover &&
            Object.keys(input.rollover).sort().join(",") === "predecessorSegmentId,successorSegmentId" &&
            validId(input.rollover.predecessorSegmentId) &&
            validId(input.rollover.successorSegmentId)
        )
            return;
    } else if (input.kind === "close") {
        if (keys === "kind,operation" && "operation" in input && validId(input.operation)) return;
        if (keys === "admissionId,kind" && "admissionId" in input) return;
    } else if (input.kind === "export") {
        if (keys === "kind,sessionId" && validId(input.sessionId)) return;
    } else if (input.kind === "list") {
        if (keys === "kind" || (keys === "kind,sessionId" && input.sessionId && validId(input.sessionId))) return;
    }
    throw new Error("Invalid Session control request");
}
