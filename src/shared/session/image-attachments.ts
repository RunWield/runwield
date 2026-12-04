import { extensionForMimeType, mimeTypeForImagePath } from "@runwield/resources/image-formats";
import type { ImageAttachment } from "@runwield/session-runtime/events";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
/**
 * @module shared/session/image-attachments
 * Helpers for session-scoped image attachments and vision fallback routing.
 */

import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { discoverProviderModel } from "@runwield/pi-ai/models";
import { assertModelExecutionBackendSupported } from "@runwield/pi-ai";
import { parseProviderModel } from "@runwield/pi-ai";
import { isRemovedAgyProvider, removedAgyModelError } from "@runwield/pi-ai/models";
import { getResolvedVisionFallbackModelSetting } from "../settings.ts";
import { getRemoteSessionSaveBridge } from "./remote-root-session.ts";
import { Buffer } from "node:buffer";
import { MAX_SESSION_BYTES } from "@runwield/session-runtime/persistence/jsonl";
import {
    checkedPlanReviewImage,
    getRunWieldSessionDir,
    parseAttachmentRef,
    readPlanReviewSegmentImages,
    resolveAttachmentPath,
    saveImageAttachment,
    type ResolvedImageReference,
} from "@runwield/session-runtime/persistence/host";
import {
    type LocalFileSessionStore,
    type PlanReviewImage,
    type PlanReviewImages,
} from "@runwield/session-runtime/persistence";

import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TurnImage } from "@runwield/pi-ai/turn";
import type { ModelDiscoveryNetworkPort, RunWieldModel, RunWieldModelRegistry } from "@runwield/pi-ai/models";

export interface ImageInputModel {
    input?: string[];
}
export interface ImageReferenceOptions {
    sessionManager?: SessionManager;
    cwd: string;
}
export interface ImageRoutingOptions {
    activeModel?: ImageInputModel | null;
    fallbackModelRef?: string;
}
export interface PrepareImagesOptions extends ImageRoutingOptions {
    text: string;
    images?: ImageAttachment[];
}
export type ImageRoutingMode = "direct" | "fallback" | "none";
export interface PreparedImages {
    ok: true;
    text: string;
    images: TurnImage[] | undefined;
    mode: ImageRoutingMode;
}
export interface ImageRoutingFailure {
    ok: false;
    message: string;
}
export interface ImagePreflightSuccess {
    ok: true;
    warning?: string;
    mode: ImageRoutingMode;
}
export interface VisionFallbackModel {
    model: RunWieldModel;
    modelRef: string;
}

export const IMAGE_FALLBACK_BLOCK_MESSAGE =
    "Cannot attach image: current model does not support vision and no visionFallback.model is configured.\nSee https://docs.runwield.dev/settings/#visionfallback to configure an image fallback model.";

export function modelSupportsImageInput(model: ImageInputModel | null | undefined): boolean {
    const input = (model || {}).input;
    return Array.isArray(input) && input.includes("image");
}

export function getSessionImageDir(sessionManager: SessionManager | undefined, cwd: string): string {
    if (!sessionManager || typeof sessionManager.getSessionId !== "function") {
        throw new Error("Cannot persist image attachment: no active session is available.");
    }
    if (getRemoteSessionSaveBridge(sessionManager)) {
        throw new Error("Session attachment files are owned by the laptop");
    }
    return join(getRunWieldSessionDir(cwd), `${sessionManager.getSessionId()}_images`);
}

// Keep the Promise API; the laptop-owned save itself must complete synchronously.
// deno-lint-ignore require-await
export async function persistImageAttachment(
    image: ImageAttachment,
    sessionManager: SessionManager | undefined,
    cwd: string,
): Promise<ImageAttachment> {
    const bridge = getRemoteSessionSaveBridge(sessionManager);
    if (bridge) {
        const response = bridge.request(
            "attachment",
            JSON.stringify({ base64: image.base64, mimeType: image.mimeType }),
        );
        return JSON.parse(response.contents);
    }
    return saveImageAttachment(image, getSessionImageDir(sessionManager, cwd));
}

interface PlanReviewImageContext {
    runwieldSessionId: string;
    store?: Pick<LocalFileSessionStore, "listSessionTranscriptSegments"> | null;
    manager?: SessionManager;
}

/** Verify the original Session's attachment bytes before handing an approval to Workflow. */
export function readPlanReviewImages(
    source: PlanReviewImages | undefined,
    { runwieldSessionId, store, manager }: PlanReviewImageContext,
): PlanReviewImage[] {
    if (!source) return [];
    const segment = store
        ?.listSessionTranscriptSegments(runwieldSessionId)
        .find(({ segmentId }) => segmentId === source.segmentId);
    if (segment) return readPlanReviewSegmentImages(source, segment);
    const bridge = getRemoteSessionSaveBridge(manager);
    if (!bridge) throw new Error("The original Plan review attachment segment is missing.");
    try {
        return source.attachments.map((reference) => {
            const image = bridge.readPlanReviewAttachment({ segmentId: source.segmentId, ref: reference.ref });
            return checkedPlanReviewImage(image, reference);
        });
    } catch (error) {
        return bridge.fail(error instanceof Error ? error : new Error(String(error)));
    }
}

/** Byte-reading contract for vision callers; path-based callers keep resolveImageRef. */
export async function readImageRef(imageRef: string, opts: ImageReferenceOptions): Promise<ImageAttachment> {
    const ref = String(imageRef || "").trim();
    if (!ref) throw new Error("imageRef is required.");
    const bridge = getRemoteSessionSaveBridge(opts.sessionManager);
    if (bridge && ref.startsWith("attachment:")) {
        if (!parseAttachmentRef(ref)) throw new Error(`Invalid image attachment reference: ${ref}`);
        const response = bridge.request("attachment-read", ref);
        try {
            const image: ImageAttachment = JSON.parse(response.contents);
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
            if (bytes.length > MAX_SESSION_BYTES || bytes.toString("base64") !== image.base64) {
                throw new Error("Invalid Session attachment bytes");
            }
            extensionForMimeType(image.mimeType);
            return image;
        } catch (error) {
            return bridge.fail(error instanceof Error ? error : new Error(String(error)));
        }
    }
    const resolved = await resolveImageRef(ref, opts);
    const bytes = await fsReadFile(resolved.path);
    return { base64: Buffer.from(bytes).toString("base64"), mimeType: resolved.mimeType, ref };
}

export async function resolveImageRef(imageRef: string, opts: ImageReferenceOptions): Promise<ResolvedImageReference> {
    const ref = String(imageRef || "").trim();
    if (!ref) throw new Error("imageRef is required.");

    const attachmentUuid = parseAttachmentRef(ref);
    if (attachmentUuid) {
        return resolveAttachmentPath(ref, attachmentUuid, getSessionImageDir(opts.sessionManager, opts.cwd));
    }

    if (ref.startsWith("attachment:")) throw new Error(`Invalid image attachment reference: ${ref}`);
    if (isAbsolute(ref)) throw new Error("Local image paths must be project-relative.");

    const cleaned = ref.startsWith("@") ? ref.slice(1) : ref;
    const normalized = normalize(cleaned);
    if (normalized.startsWith("..") || normalized === ".." || isAbsolute(normalized)) {
        throw new Error("Local image path escapes the project directory.");
    }

    const root = resolve(opts.cwd);
    const path = resolve(root, normalized);
    const rel = relative(root, path);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Local image path escapes the project directory.");

    const stat = await fsStat(path).catch(() => null);
    if (!stat?.isFile()) throw new Error(`Image file not found: ${cleaned}`);
    return { path, mimeType: mimeTypeForImagePath(path), refType: "local" };
}

export function formatImageAttachmentMarker(image: ImageAttachment): string {
    const ref = image.ref || (image.path ? basename(image.path) : "unpersisted-image");
    return `[Image attached: ${ref} ${image.mimeType}]`;
}

export function prepareImagesForModel(opts: PrepareImagesOptions): PreparedImages | ImageRoutingFailure {
    const images = opts.images || [];
    if (images.length === 0) return { ok: true, text: opts.text, images: undefined, mode: "none" };
    if (modelSupportsImageInput(opts.activeModel)) {
        const markers = images
            .filter((image) => image.ref && !image.path)
            .map(formatImageAttachmentMarker)
            .join("\n");
        return {
            ok: true,
            text: markers ? `${opts.text}\n\n${markers}` : opts.text,
            images: images.map((img) => ({ type: "image", data: img.base64, mimeType: img.mimeType })),
            mode: "direct",
        };
    }
    if (opts.fallbackModelRef) {
        const markers = images.map(formatImageAttachmentMarker).join("\n");
        return { ok: true, text: `${opts.text}\n\n${markers}`, images: undefined, mode: "fallback" };
    }
    return { ok: false, message: IMAGE_FALLBACK_BLOCK_MESSAGE };
}

export function preflightImageAttachments(
    images: ImageAttachment[],
    opts: ImageRoutingOptions,
): ImagePreflightSuccess | ImageRoutingFailure {
    if (!images || images.length === 0) return { ok: true, mode: "none" };
    if (modelSupportsImageInput(opts.activeModel)) return { ok: true, mode: "direct" };
    if (opts.fallbackModelRef) {
        return {
            ok: true,
            mode: "fallback",
            warning: `Current model does not support vision. Images will be described using visionFallback.model: ${opts.fallbackModelRef}.`,
        };
    }
    return { ok: false, message: IMAGE_FALLBACK_BLOCK_MESSAGE };
}

export async function resolveVisionFallbackModel(
    modelRegistry: RunWieldModelRegistry,
    projectRoot: string,
    network?: ModelDiscoveryNetworkPort,
): Promise<VisionFallbackModel | undefined> {
    const configured = getResolvedVisionFallbackModelSetting(projectRoot);
    if (!configured) return undefined;

    const parsed = parseProviderModel(configured);
    if (!parsed.ok) throw new Error(`Invalid visionFallback.model: ${configured}. Use provider/id.`);
    if (isRemovedAgyProvider(parsed.provider))
        throw removedAgyModelError(configured, "Choose a supported visionFallback.model or remove that setting.");
    assertModelExecutionBackendSupported({ provider: parsed.provider, id: parsed.id });

    let found = modelRegistry.find(parsed.provider, parsed.id);
    if (!found) {
        try {
            // The fallback model is explicitly configured for vision, so register
            // discovered models with image input even though /models can't report it.
            found = await discoverProviderModel(
                modelRegistry,
                parsed.provider,
                parsed.id,
                {
                    input: ["text", "image"],
                },
                network,
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`Unknown visionFallback.model: ${configured}. ${message}`);
        }
    }
    if (!found) throw new Error(`Unknown visionFallback.model: ${configured}`);
    if (!modelRegistry.hasConfiguredAuth(found)) {
        throw new Error(`No API key configured for visionFallback.model: ${configured}`);
    }
    if (!modelSupportsImageInput(found)) throw new Error(`visionFallback.model is not vision-capable: ${configured}`);
    return { model: found, modelRef: `${found.provider}/${found.id}` };
}
