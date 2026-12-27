/** Native Session image storage, reference resolution, and model routing. */
import { Buffer } from "node:buffer";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { assertModelExecutionBackendSupported, parseProviderModel } from "@runwield/pi-ai";
import {
    discoverProviderModel,
    isRemovedAgyProvider,
    removedAgyModelError,
    type ModelDiscoveryNetworkPort,
    type RunWieldModel,
    type RunWieldModelRegistry,
} from "@runwield/pi-ai/models";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import type { TurnImage } from "@runwield/pi-ai/turn";
import { getCwd } from "@runwield/resources/home";
import { mimeTypeForImagePath } from "@runwield/resources/image-formats";
import type { ImageAttachment } from "./image-attachment.ts";
import type { LocalFileSessionStore, PlanReviewImages } from "./persistence/file-session-store-types.ts";
import { getRunWieldSessionDir } from "./persistence/local-root-session.ts";
import {
    checkedPlanReviewImage,
    parseAttachmentRef,
    readPlanReviewSegmentImages,
    resolveAttachmentPath,
    saveImageAttachment,
    type PlanReviewImage,
    type ResolvedImageReference,
} from "./persistence/session-attachments.ts";
import { parseRemoteSessionAttachmentReadAcknowledgement } from "./remote/attachment-payloads.ts";
import { getRemoteSessionSaveBridge } from "./remote/root-session.ts";

interface ImageInputModel {
    input?: string[];
}
interface ImageReferenceOptions {
    sessionManager?: SessionManager;
    cwd: string;
}
interface ImageRoutingOptions {
    activeModel?: ImageInputModel | null;
    fallbackModelRef?: string;
}
interface PrepareImagesOptions extends ImageRoutingOptions {
    text: string;
    images?: ImageAttachment[];
}
type ImageRoutingMode = "direct" | "fallback" | "none";
interface PreparedImages {
    ok: true;
    text: string;
    images: TurnImage[] | undefined;
    mode: ImageRoutingMode;
}
interface ImageRoutingFailure {
    ok: false;
    message: string;
}
interface ImagePreflightSuccess {
    ok: true;
    warning?: string;
    mode: ImageRoutingMode;
}
interface VisionFallbackModel {
    model: RunWieldModel;
    modelRef: string;
}

const IMAGE_FALLBACK_BLOCK_MESSAGE =
    "Cannot attach image: current model does not support vision and no visionFallback.model is configured.\nSee https://docs.runwield.dev/settings/#visionfallback to configure an image fallback model.";

function modelSupportsImageInput(model: ImageInputModel | null | undefined): boolean {
    const input = (model || {}).input;
    return Array.isArray(input) && input.includes("image");
}

function getSessionImageDir(sessionManager: SessionManager | undefined, cwd: string): string {
    if (!sessionManager || typeof sessionManager.getSessionId !== "function") {
        throw new Error("Cannot persist image attachment: no active session is available.");
    }
    if (getRemoteSessionSaveBridge(sessionManager)) {
        throw new Error("Session attachment files are owned by the laptop");
    }
    return join(getRunWieldSessionDir(cwd), `${sessionManager.getSessionId()}_images`);
}

// Keep the Promise API; the laptop-owned save itself must complete synchronously.
// eslint-disable-next-line require-await
async function persistImageAttachment(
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

function readPlanReviewImages(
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

async function readImageRef(imageRef: string, opts: ImageReferenceOptions): Promise<ImageAttachment> {
    const ref = String(imageRef || "").trim();
    if (!ref) throw new Error("imageRef is required.");
    const bridge = getRemoteSessionSaveBridge(opts.sessionManager);
    if (bridge && ref.startsWith("attachment:")) {
        if (!parseAttachmentRef(ref)) throw new Error(`Invalid image attachment reference: ${ref}`);
        const response = bridge.request("attachment-read", ref);
        try {
            return parseRemoteSessionAttachmentReadAcknowledgement(response.contents, ref);
        } catch (error) {
            return bridge.fail(error instanceof Error ? error : new Error(String(error)));
        }
    }
    const resolved = await resolveImageRef(ref, opts);
    const bytes = await fsReadFile(resolved.path);
    return { base64: Buffer.from(bytes).toString("base64"), mimeType: resolved.mimeType, ref };
}

async function resolveImageRef(imageRef: string, opts: ImageReferenceOptions): Promise<ResolvedImageReference> {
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

function formatImageAttachmentMarker(image: ImageAttachment): string {
    const ref = image.ref || (image.path ? basename(image.path) : "unpersisted-image");
    return `[Image attached: ${ref} ${image.mimeType}]`;
}

function prepareImagesForModel(opts: PrepareImagesOptions): PreparedImages | ImageRoutingFailure {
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

function preflightImageAttachments(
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

async function resolveVisionFallbackModel(
    modelRegistry: RunWieldModelRegistry,
    projectRoot: string = getCwd(),
    network?: ModelDiscoveryNetworkPort,
): Promise<VisionFallbackModel | undefined> {
    const configured = modelPreferences.visionFallback(projectRoot);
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

/** Native hosts use the current Session owner for image access and the active Project for model routing. */
export const sessionImageAttachments = {
    /** Find the current Pi Session's local attachment directory. */
    localDirectory: getSessionImageDir,
    /** Save through the current Session owner and return an attachment reference. */
    persist: persistImageAttachment,
    /** Read a Session attachment or a Project-relative image as bytes. */
    read: readImageRef,
    /** Resolve a local Session attachment or Project-relative image to a file path. */
    resolveLocalPath: resolveImageRef,
    /** Verify the accepted review images from their original Session segment. */
    readPlanReview: readPlanReviewImages,
    /** Check whether the selected model accepts native image input. */
    modelSupportsImages: modelSupportsImageInput,
    /** Resolve and validate the Project's configured fallback model at use time. */
    resolveVisionFallback: resolveVisionFallbackModel,
    /** Check the image delivery route before dispatching the turn. */
    preflight: preflightImageAttachments,
    /** Prepare direct image bytes or reference markers for the configured fallback. */
    prepareForTurn: prepareImagesForModel,
    /** Format a reference a later model turn can use to retrieve the image. */
    formatMarker: formatImageAttachmentMarker,
};
