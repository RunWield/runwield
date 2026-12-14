import { Buffer } from "node:buffer";
import { extensionForMimeType } from "@runwield/resources/image-formats";
import type { ImageAttachment, SessionAttachmentData } from "../image-attachment.ts";
import { MAX_SESSION_BYTES } from "../persistence/session-jsonl.ts";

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

/** Check the exact receipt fields and bounded canonical image bytes returned by the laptop. */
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
