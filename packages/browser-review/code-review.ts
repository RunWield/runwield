import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
/**
 * @module ui/review/code-review
 * Launches the browser code-review surface for a completed workflow diff.
 */

import { type StandaloneReviewPayload, startCodeReviewSurface } from "./review-launcher.ts";
import { isAbsolute, resolve } from "node:path";
import type {
    CodeReviewAnnotation,
    ReviewConversation,
    ReviewDecisionValue,
} from "@runwield/session-runtime/interactions";
import { mimeTypeForImagePath } from "@runwield/resources/image-formats";
import type { GuidedReviewPolicy } from "@runwield/workflow/review";
import type { ReviewSnapshot, ReviewTrees } from "@runwield/projects";
import type { ReviewImageUploads } from "./routes/api/review-image-handlers.ts";
import type { BrowserPort } from "@runwield/resources/browser";

const MAX_CODE_REVIEW_IMAGE_BYTES = 20 * 1024 * 1024;

type ReviewData = ReviewDecisionValue;

interface ReviewDataRecord {
    [key: string]: ReviewData;
}

interface ReviewImageAttachment {
    path: string;
    name: string;
}

interface LoadedReviewImage {
    base64: string;
    mimeType: string;
    name: string;
}

export interface CodeReviewDecision {
    [key: string]: ReviewData | Array<ReviewImageAttachment | LoadedReviewImage>;
    approved: boolean;
    feedback: string;
    annotations: CodeReviewAnnotation[];
    exit: boolean;
    canceled: boolean;
    conversationTurn?: boolean;
    images?: Array<ReviewImageAttachment | LoadedReviewImage>;
    globalAttachments?: ReviewImageAttachment[];
}

interface CodeReviewSurfaceReady {
    url: string;
    opened: boolean;
}

interface RunCodeReviewOptions {
    imageUploads?: ReviewImageUploads;
    standaloneReview?: StandaloneReviewPayload;
    gitRef?: string;
    planName: string;
    planTitle?: string;
    diffText: string;
    sourceTrees?: ReviewTrees;
    readCodeReviewSnapshot?(): Promise<ReviewSnapshot>;
    planContent?: string;
    planAttrs?: Record<string, ReviewData>;
    executionCwd: string;
    guidedReview?: GuidedReviewPolicy;
    reviewConversation?: ReviewConversation;
    agentLabel?: string;
    signal?: AbortSignal;
    browser: BrowserPort;
    onSurfaceReady?(surface: CodeReviewSurfaceReady): void;
}

function isReviewDataRecord(value: ReviewData): value is ReviewDataRecord {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizeAnnotations(value: ReviewData): CodeReviewAnnotation[] {
    if (!Array.isArray(value)) return [];
    return value.filter(isReviewDataRecord) as CodeReviewAnnotation[];
}

function normalizeImageAttachments(value: ReviewData): ReviewImageAttachment[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((image) => {
        if (!isReviewDataRecord(image)) return [];
        const path = typeof image.path === "string" ? image.path.trim() : "";
        if (!path) return [];
        const name = typeof image.name === "string" && image.name.trim() ? image.name.trim() : "image";
        return [{ path, name }];
    });
}

export function normalizeCodeReviewDecision(decision: ReviewData): CodeReviewDecision {
    if (!isReviewDataRecord(decision)) {
        return { approved: false, feedback: "", annotations: [], exit: true, canceled: false };
    }

    const approved = decision.approved === true;
    const feedback = typeof decision.feedback === "string" ? decision.feedback : "";
    const annotations = normalizeAnnotations(decision.annotations);
    const images = normalizeImageAttachments(decision.images);
    const canceled = decision.canceled === true || decision.cancelled === true;
    const explicitlyExited = decision.exit === true || canceled;
    const reviewAction = ["post_comments", "approve_pr", "approve_commit"].includes(String(decision.reviewAction))
        ? decision.reviewAction
        : undefined;
    const noDecision =
        !reviewAction && !approved && !feedback.trim() && annotations.length === 0 && images.length === 0;

    return {
        approved,
        ...(reviewAction && { reviewAction }),
        feedback,
        annotations,
        exit: explicitlyExited || noDecision,
        canceled,
        ...(decision.conversationTurn === true && { conversationTurn: true }),
        ...(images.length > 0 && { images }),
        ...(Array.isArray(decision.globalAttachments) && {
            globalAttachments: normalizeImageAttachments(decision.globalAttachments),
        }),
    };
}

/**
 * Read code-review images before the temporary upload files are removed.
 * Invalid files stay fail-soft so text and inline feedback are still delivered.
 */
async function loadCodeReviewImages(attachments: ReviewImageAttachment[], cwd: string): Promise<LoadedReviewImage[]> {
    const images: LoadedReviewImage[] = [];
    for (const attachment of attachments) {
        try {
            const path = isAbsolute(attachment.path) ? attachment.path : resolve(cwd, attachment.path);
            const stat = await fsStat(path);
            if (!stat.isFile() || stat.size > MAX_CODE_REVIEW_IMAGE_BYTES) {
                throw new Error(stat.size > MAX_CODE_REVIEW_IMAGE_BYTES ? "image exceeds 20 MB" : "path is not a file");
            }
            const bytes = await fsReadFile(path);
            images.push({
                base64: bytesToBase64(bytes),
                mimeType: mimeTypeForImagePath(path),
                name: attachment.name,
            });
        } catch (_error) {
            // The review decision remains usable when an attachment disappears.
        }
    }
    return images;
}

function bytesToBase64(bytes: Uint8Array): string {
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
    }
    return btoa(chunks.join(""));
}

export function formatCodeReviewAnnotations(annotations: CodeReviewAnnotation[]): string {
    if (annotations.length === 0) return "";

    return annotations
        .map((annotation, index) => {
            const file = annotation.file || annotation.path || annotation.filePath || "unknown file";
            const line = typeof annotation.line === "number" ? `:${annotation.line}` : "";
            const text = annotation.text || annotation.comment || "";
            return `${index + 1}. ${file}${line}${text ? `\n${text}` : ""}`;
        })
        .join("\n\n");
}

/**
 * Launch the browser code-review surface for the supplied diff.
 */
export async function runCodeReview({
    standaloneReview,
    imageUploads,
    gitRef,
    planName,
    planTitle,
    diffText,
    sourceTrees,
    readCodeReviewSnapshot,
    planContent,
    planAttrs,
    executionCwd,
    guidedReview,
    reviewConversation,
    agentLabel,
    signal,
    browser,
    onSurfaceReady,
}: RunCodeReviewOptions): Promise<CodeReviewDecision> {
    const server = await startCodeReviewSurface<ReviewData>({
        standaloneReview,
        imageUploads,
        rawPatch: diffText,
        sourceTrees,
        readCodeReviewSnapshot,
        gitRef: gitRef || `RunWield workflow diff: ${planName}`,
        agentCwd: executionCwd,
        planName,
        planTitle: typeof planTitle === "string" && planTitle.trim() ? planTitle.trim() : planName.trim(),
        planContent,
        planAttrs,
        guidedReview,
        reviewConversation,
        agentLabel,
        browser,
        onSurfaceReady,
    });

    let keepSurfaceOpen = false;
    let cancelListener: (() => void) | undefined;
    try {
        const canceled = new Promise<ReviewDataRecord>((resolveCanceled) => {
            if (signal?.aborted) {
                resolveCanceled({ canceled: true });
                return;
            }
            cancelListener = () => resolveCanceled({ canceled: true });
            signal?.addEventListener("abort", cancelListener, { once: true });
        });
        const rawDecision: ReviewData = await (signal
            ? Promise.race([server.waitForDecision(), canceled])
            : server.waitForDecision());
        const decision = normalizeCodeReviewDecision(rawDecision);
        keepSurfaceOpen = decision.conversationTurn === true || Boolean(standaloneReview && decision.reviewAction);
        if (
            standaloneReview?.mode === "pr" &&
            (decision.reviewAction === "post_comments" || decision.reviewAction === "approve_pr")
        )
            return decision;
        if (!decision.images?.length) return decision;
        const attachments = decision.images.filter((image): image is ReviewImageAttachment => "path" in image);
        const ownedAttachments = imageUploads
            ? attachments.flatMap(({ path }) => {
                  const image = imageUploads.get(path);
                  return image ? [{ path: image.filePath, name: image.name }] : [];
              })
            : attachments;
        const images = await loadCodeReviewImages(ownedAttachments, executionCwd);
        return { ...decision, images };
    } finally {
        if (cancelListener) signal?.removeEventListener("abort", cancelListener);
        // Conversation turns keep the token page alive until the refreshed diff is published.
        if (!keepSurfaceOpen) await server.stop();
    }
}
