import type { WorkspaceCodeReviewAnnotation, WorkspaceCodeReviewDecision, WorkspaceCodeReviewImage } from "@runwield/acp/workspace-contract";

export type ReviewDecisionInput = Pick<WorkspaceCodeReviewDecision, "kind" | "message" | "annotations" | "editSuggestions" | "images">;

interface ReviewImageAttachment {
    path: string;
    name?: string;
}
interface ReviewNote {
    filePath?: string;
    scope?: "general" | "file" | "line";
    lineStart?: number;
    lineEnd?: number;
    side?: "old" | "new";
    text?: string;
    suggestedCode?: string;
    originalCode?: string;
    images?: ReviewImageAttachment[];
}

export function desktopReviewDecision(kind: ReviewDecisionInput["kind"], message: string, notes: ReviewNote[]): ReviewDecisionInput {
    const annotations: WorkspaceCodeReviewAnnotation[] = [];
    const editSuggestions: WorkspaceCodeReviewAnnotation[] = [];
    const images: WorkspaceCodeReviewImage[] = [];
    for (const { filePath, scope, lineStart, lineEnd, side, text, originalCode, suggestedCode, images: attachments } of notes) {
        const imageIndexes = attachments?.map(({ path, name }) => {
            const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z\d+/=]+)$/.exec(path);
            if (!data) throw new Error("Attach the image again before sending the review.");
            return images.push({ mimeType: data[1], base64: data[2], name: name || "Review image" }) - 1;
        });
        const file = scope === "general" ? undefined : filePath || undefined;
        const line = file && scope !== "file" ? lineStart : undefined;
        const note = { file, line,
            endLine: line === undefined ? undefined : lineEnd, side: line === undefined ? undefined : side,
            text: text ?? "", originalCode, suggestedCode, imageIndexes };
        if (originalCode !== undefined || suggestedCode !== undefined) editSuggestions.push(note);
        else if (text?.trim() || imageIndexes?.length) annotations.push(note);
    }
    return { kind, message, annotations, editSuggestions, images };
}

export function uploadDesktopReviewImage(file: File): Promise<{ path: string; originalName: string }> {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024)
        return Promise.reject(new Error("Use a PNG, JPEG, GIF, or WebP image up to 5 MiB."));
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === "string"
            ? resolve({ path: reader.result, originalName: file.name })
            : reject(new Error("Could not read the review image."));
        reader.onerror = () => reject(new Error("Could not read the review image."));
        reader.readAsDataURL(file);
    });
}
