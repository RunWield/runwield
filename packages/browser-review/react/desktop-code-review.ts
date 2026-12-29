import type { WorkspaceCodeReviewAnnotation, WorkspaceCodeReviewDecision, WorkspaceCodeReviewImage } from "@runwield/acp/workspace-contract";

export type ReviewDecisionInput = Pick<WorkspaceCodeReviewDecision, "kind" | "message" | "annotations" | "editSuggestions" | "images">;

interface ReviewImageAttachment {
    path: string;
    name?: string;
}
interface ReviewNote {
    filePath?: string;
    lineStart?: number;
    text?: string;
    suggestedCode?: string;
    images?: ReviewImageAttachment[];
}

export function desktopReviewNotes(notes: ReviewNote[]): WorkspaceCodeReviewAnnotation[] {
    return notes.flatMap(({ filePath, lineStart, text, suggestedCode }) => {
        const message = suggestedCode === undefined ? text : [text, `Suggested code:\n${suggestedCode}`].filter(Boolean).join("\n\n");
        return message?.trim() ? [{ file: filePath || undefined, line: lineStart || undefined, text: message }] : [];
    });
}

export function desktopReviewImages(notes: ReviewNote[]): WorkspaceCodeReviewImage[] {
    return notes.flatMap((note) => (note.images ?? []).map(({ path, name }) => {
        const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z\d+/=]+)$/.exec(path);
        if (!data) throw new Error("Attach the image again before sending the review.");
        return { mimeType: data[1], base64: data[2], name: name || "Review image" };
    }));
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
