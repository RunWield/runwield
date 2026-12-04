import {
    extensionForMimeType,
    mimeTypeForImagePath,
    supportedImageExtensions,
} from "@runwield/resources/image-formats";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdirSync, openSync, writeSync, fsyncSync, closeSync, statSync, fstatSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { MAX_REVIEW_IMAGE_BYTES } from "@runwield/plans/review-images";
import type { ImageAttachment, SessionAttachmentData } from "../image-attachment.ts";
import { MAX_SESSION_BYTES } from "./session-jsonl.ts";
import type {
    PlanReviewImageReference,
    PlanReviewImages,
    SessionTranscriptSegment,
} from "./file-session-store-types.ts";

export interface ResolvedImageReference {
    path: string;
    mimeType: string;
    refType: "attachment" | "local";
}

/** Save Session-owned bytes before any transcript can refer to them. */
export function saveImageAttachment(
    image: ImageAttachment,
    directory: string,
): SessionAttachmentData & { path: string } {
    const ext = extensionForMimeType(image.mimeType);
    const uuid = crypto.randomUUID();
    const bytes = Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${uuid}${ext}`);
    const file = openSync(path, "wx", 0o600);
    try {
        let written = 0;
        while (written < bytes.length) written += writeSync(file, bytes.subarray(written));
        fsyncSync(file);
    } finally {
        closeSync(file);
    }
    return { ...image, ref: `attachment:${uuid}`, path };
}

export interface PlanReviewImage extends ImageAttachment {
    name: string;
}

function reviewImageDigest(base64: string) {
    return createHash("sha256").update(base64, "base64").digest("hex");
}

function reviewImageDirectory(segment: SessionTranscriptSegment) {
    if (!segment.piSessionId || basename(segment.piSessionId) !== segment.piSessionId)
        throw new Error("Plan review attachment Session is unavailable.");
    return join(dirname(segment.transcriptPath), `${segment.piSessionId}_images`);
}

/** Keep the submitted bytes in the original Session segment before accepting approval. */
export function savePlanReviewImages(
    images: PlanReviewImage[],
    segment: SessionTranscriptSegment,
): PlanReviewImages | undefined {
    if (!images.length) return undefined;
    const directory = reviewImageDirectory(segment);
    const attachments = images.map((image) => {
        const saved = saveImageAttachment(image, directory);
        return { ref: saved.ref, name: image.name, mimeType: image.mimeType, digest: reviewImageDigest(image.base64) };
    });
    return { segmentId: segment.segmentId, attachments };
}

export function checkedPlanReviewImage(image: ImageAttachment, reference: PlanReviewImageReference): PlanReviewImage {
    if (image.mimeType !== reference.mimeType || reviewImageDigest(image.base64) !== reference.digest)
        throw new Error("A saved Plan review attachment changed.");
    return { base64: image.base64, mimeType: image.mimeType, name: reference.name };
}

export function readPlanReviewSegmentImages(source: PlanReviewImages, segment: SessionTranscriptSegment) {
    if (source.segmentId !== segment.segmentId) throw new Error("Plan review attachment Session is unavailable.");
    const directory = reviewImageDirectory(segment);
    return source.attachments.map((reference) =>
        checkedPlanReviewImage(readSessionImageAttachment(reference.ref, directory, MAX_REVIEW_IMAGE_BYTES), reference),
    );
}

export function parseAttachmentRef(imageRef: string): string | null {
    const match = /^attachment:([0-9a-fA-F-]{32,36})$/.exec(imageRef.trim());
    return match ? match[1] : null;
}

/** Read laptop-owned attachment bytes without exposing a laptop path to a remote caller. */
export function readSessionImageAttachment(
    imageRef: string,
    directory: string,
    maxBytes = MAX_SESSION_BYTES,
): SessionAttachmentData {
    const ref = String(imageRef || "").trim();
    const uuid = parseAttachmentRef(ref);
    if (!uuid) throw new Error(`Invalid image attachment reference: ${ref}`);
    const resolved = resolveAttachmentPath(ref, uuid, directory);
    return { ...readImageFile(resolved.path, resolved.mimeType, maxBytes), ref };
}

export function resolveAttachmentPath(ref: string, uuid: string, directory: string): ResolvedImageReference {
    for (const ext of supportedImageExtensions()) {
        const candidate = join(directory, `${uuid}${ext}`);
        try {
            if (statSync(candidate).isFile()) {
                return { path: candidate, mimeType: mimeTypeForImagePath(candidate), refType: "attachment" };
            }
        } catch {
            /* try next extension */
        }
    }
    throw new Error(`Image attachment not found in this session: ${ref}`);
}

/** Bound file reads even if a file grows after it is opened. The wire carries base64, not paths. */
function readImageFile(
    path: string,
    mimeType: string,
    maxBytes = MAX_SESSION_BYTES,
): Pick<SessionAttachmentData, "base64" | "mimeType"> {
    const file = openSync(path, "r");
    try {
        const size = fstatSync(file).size;
        if (size > maxBytes) throw new Error("Session image exceeds the read limit");
        const bytes = new Uint8Array(size + 1);
        let length = 0;
        while (length < bytes.length) {
            const count = readSync(file, bytes.subarray(length));
            if (count === 0) break;
            length += count;
        }
        if (length > size) throw new Error("Session image changed during read");
        return { base64: Buffer.from(bytes.subarray(0, length)).toString("base64"), mimeType };
    } finally {
        closeSync(file);
    }
}
