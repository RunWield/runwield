/** Payload validation runs after the host admits an operation and checks its replay state. */
import { Buffer } from "node:buffer";
import { isAbsolute } from "node:path";
import type { JsonValue } from "@runwield/parsing/jsonc";
import { isArtifactKind } from "@runwield/resources/artifact-kind";
import { extensionForMimeType } from "@runwield/resources/image-formats";
import type { ImageAttachment, SessionAttachmentData } from "../image-attachment.ts";
import { MAX_SESSION_BYTES } from "../persistence/session-jsonl.ts";
import { normalizePlanAssociation, type PlanAssociation } from "../plan-association.ts";
import {
    MAX_PLAN_REVIEW_IMAGE_PART,
    type RemotePlanReviewImageBlock,
    type RemotePlanReviewImagePart,
    type RemotePlanSessionQuery,
    type RemoteRolloverOptions,
} from "./protocol.ts";

interface RemoteArtifactFields {
    kind?: JsonValue;
    path?: JsonValue;
    title?: JsonValue;
    registeredBy?: JsonValue;
}

/** Check the artifact fields owned by the wire guard. The laptop preserves legacy source provenance. */
export function validateRemoteArtifactFields<Fields extends RemoteArtifactFields | null>(options: Fields): void {
    if (
        !options ||
        typeof options.kind !== "string" ||
        !isArtifactKind(options.kind) ||
        ![options.path, options.title, options.registeredBy].every(
            (value) => typeof value === "string" && value.length > 0,
        ) ||
        Object.keys(options).some((key) => !["kind", "path", "title", "registeredBy", "sourceSegmentId"].includes(key))
    ) {
        throw new Error("Invalid Session artifact");
    }
}

export function parseRemotePlanAssociation(contents: string): PlanAssociation {
    const entry: PlanAssociation = JSON.parse(contents);
    const normalized = normalizePlanAssociation(entry);
    if (
        !normalized ||
        entry.planId !== normalized.planId ||
        entry.planName !== normalized.planName ||
        entry.purpose !== normalized.purpose ||
        entry.segmentId !== normalized.segmentId ||
        entry.segmentKind !== normalized.segmentKind ||
        entry.recordedAt !== normalized.recordedAt ||
        entry.reviewOperationId !== normalized.reviewOperationId ||
        entry.reviewAttemptId !== normalized.reviewAttemptId ||
        Object.keys(entry).sort().join(",") !== Object.keys(normalized).sort().join(",")
    )
        throw new Error("Invalid Plan association");
    return normalized;
}

interface RemotePlanReviewFields {
    planId?: JsonValue;
    planName?: JsonValue;
    planningAgentName?: JsonValue;
}

/** Validate the request fields before native submission and attachment checks. */
export function validateRemotePlanReviewFields<Fields extends RemotePlanReviewFields | null>(review: Fields): void {
    if (
        !review ||
        Object.keys(review).some(
            (key) =>
                ![
                    "planId",
                    "planName",
                    "planningAgentName",
                    "submission",
                    "handledOperationId",
                    "workspaceSubmission",
                    "approvalImages",
                ].includes(key),
        ) ||
        ![review.planId, review.planName, review.planningAgentName].every(
            (value) => typeof value === "string" && value.trim(),
        )
    ) {
        throw new Error("Invalid Plan review");
    }
}

export function hasRemoteSessionAttachmentFields(image: ImageAttachment): boolean {
    return (
        !!image &&
        Object.keys(image).sort().join(",") === "base64,mimeType" &&
        typeof image.base64 === "string" &&
        typeof image.mimeType === "string"
    );
}

export function parseRemoteSessionAttachment(contents: string): Pick<ImageAttachment, "base64" | "mimeType"> {
    const image: ImageAttachment = JSON.parse(contents);
    if (!hasRemoteSessionAttachmentFields(image)) throw new Error("Invalid Session attachment");
    return image;
}

export function parseRemotePlanSessionQuery(contents: string): RemotePlanSessionQuery {
    const query: RemotePlanSessionQuery = JSON.parse(contents);
    if (
        !query ||
        !query.planId ||
        typeof query.planId !== "string" ||
        (query.sessionId !== undefined && typeof query.sessionId !== "string") ||
        Object.keys(query).some((key) => !["planId", "sessionId"].includes(key))
    )
        throw new Error("Invalid Plan Session query");
    return query;
}

export function parseRemoteRolloverOptions(contents: string): RemoteRolloverOptions {
    const options: RemoteRolloverOptions = JSON.parse(contents);
    if (
        !options ||
        !["execution", "semantic_repair"].includes(options.kind) ||
        !Object.hasOwn(options, "continuation") ||
        (options.transcriptCwd !== undefined &&
            (typeof options.transcriptCwd !== "string" || !isAbsolute(options.transcriptCwd))) ||
        (options.expectedGeneration !== undefined &&
            options.expectedGeneration !== null &&
            (!Number.isSafeInteger(options.expectedGeneration) || options.expectedGeneration < 0)) ||
        (options.lineageGroupKey !== undefined &&
            options.lineageGroupKey !== null &&
            typeof options.lineageGroupKey !== "string") ||
        Object.keys(options).some(
            (key) => !["kind", "transcriptCwd", "continuation", "expectedGeneration", "lineageGroupKey"].includes(key),
        )
    ) {
        throw new Error("Invalid Session rollover");
    }
    return options;
}

interface RemotePlanReviewAppendBlock {
    type?: JsonValue;
    data?: JsonValue;
    mimeType?: JsonValue;
}

interface RemotePlanReviewAppendFields {
    blocks?: readonly (JsonValue | RemotePlanReviewImageBlock)[] | null;
    digest?: JsonValue;
    entry?: {
        type?: JsonValue;
        id?: JsonValue;
        message?: {
            role?: JsonValue;
            content?: string | readonly RemotePlanReviewAppendBlock[] | null;
        } | null;
    } | null;
}

interface CheckedRemotePlanReviewAppendFields extends RemotePlanReviewAppendFields {
    entry: {
        type: "message";
        id: string;
        message: { role: "user"; content: readonly RemotePlanReviewAppendBlock[] };
    };
}

/** Validate the wrapper and content container. The message's contents retain their input type. */
export function validateRemotePlanReviewAppendFields<Fields extends RemotePlanReviewAppendFields | null>(
    input: Fields,
): asserts input is Fields & CheckedRemotePlanReviewAppendFields {
    if (
        !input ||
        Object.keys(input).sort().join(",") !== "blocks,digest,entry" ||
        typeof input.digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(input.digest) ||
        !Array.isArray(input.blocks) ||
        !input.blocks.length ||
        input.entry?.type !== "message" ||
        typeof input.entry.id !== "string" ||
        input.entry.id.length > 128 ||
        input.entry.message?.role !== "user" ||
        !Array.isArray(input.entry.message.content)
    )
        throw new Error("Invalid approved Plan review Session entry");
}

interface RemotePlanReviewAttachmentFields {
    ref?: JsonValue;
    segmentId?: JsonValue;
}

export function validateRemotePlanReviewAttachmentReadKeys(query: RemotePlanReviewAttachmentFields | null): void {
    if (!query || Object.keys(query).sort().join(",") !== "ref,segmentId")
        throw new Error("Invalid Plan review attachment read");
}

export function hasRemotePlanReviewAttachmentFields(query: RemotePlanReviewAttachmentFields | null): boolean {
    return !!query && typeof query.ref === "string" && typeof query.segmentId === "string";
}

export function hasRemotePlanReviewImageIndex(block: RemotePlanReviewImageBlock): boolean {
    return Number.isSafeInteger(block.index) && block.index >= 0;
}

export function hasRemotePlanReviewImagePartKeys(part: RemotePlanReviewImagePart): boolean {
    return Object.keys(part).sort().join(",") === "data,index,offset,ref,segmentId";
}

export function hasRemotePlanReviewImagePartData(part: RemotePlanReviewImagePart): boolean {
    return (
        typeof part.data === "string" &&
        part.data.length > 0 &&
        part.data.length <= MAX_PLAN_REVIEW_IMAGE_PART &&
        part.data.length % 4 === 0 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(part.data)
    );
}

interface RemotePlanReviewImagePlaceholder {
    type: "image";
    data: string;
    mimeType: string;
}

function isRemotePlanReviewImagePlaceholder(
    target: RemotePlanReviewAppendBlock | undefined,
): target is RemotePlanReviewImagePlaceholder {
    return (
        target?.type === "image" &&
        target.data === "" &&
        typeof target.mimeType === "string" &&
        ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(target.mimeType)
    );
}

export function requireRemotePlanReviewImagePlaceholder(
    block: RemotePlanReviewImageBlock,
    target: RemotePlanReviewAppendBlock | undefined,
    indexes: ReadonlySet<number>,
    references: ReadonlySet<string>,
): RemotePlanReviewImagePlaceholder {
    if (
        Object.keys(block).sort().join(",") !== "index,ref,segmentId" ||
        indexes.has(block.index) ||
        references.has(block.ref) ||
        !isRemotePlanReviewImagePlaceholder(target)
    )
        throw new Error("Invalid approved Plan review image block");
    return target;
}

export function validateRemotePlanReviewImageBindings(
    content: readonly RemotePlanReviewAppendBlock[],
    indexes: ReadonlySet<number>,
    stagedIndexes: Iterable<number>,
): void {
    if (
        [...stagedIndexes].some((index) => !indexes.has(index)) ||
        content.some((block, index) => block.type === "image" && !indexes.has(index))
    )
        throw new Error("Plan review Session entry has unbound images");
}

export function validateRemoteSessionAppendCardinality(contents: string): void {
    if (contents.trimEnd().split("\n").length !== 1) throw new Error("Session append must contain exactly one entry");
}

export function parseRemoteSessionAttachmentReadAcknowledgement(contents: string, ref: string): SessionAttachmentData {
    const image: SessionAttachmentData = JSON.parse(contents);
    if (
        !image ||
        Object.keys(image).sort().join(",") !== "base64,mimeType,ref" ||
        typeof image.base64 !== "string" ||
        typeof image.mimeType !== "string" ||
        image.ref !== ref ||
        image.base64.length > Math.ceil(MAX_SESSION_BYTES / 3) * 4
    )
        throw new Error("Invalid Session attachment read acknowledgement");
    const bytes = Buffer.from(image.base64, "base64");
    if (bytes.length > MAX_SESSION_BYTES || bytes.toString("base64") !== image.base64)
        throw new Error("Invalid Session attachment bytes");
    extensionForMimeType(image.mimeType);
    return image;
}
