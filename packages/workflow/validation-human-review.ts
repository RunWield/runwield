import type { CodeReviewAnnotation, ValidationInteractionResponse } from "./host-contract.ts";

type HumanReviewAnnotations = readonly CodeReviewAnnotation[];

export function codeReviewPlanTitle(planContent: string, planName: string): string {
    const heading = planContent.split(/\r?\n/).find((line) => /^#\s+\S/.test(line));
    const title = heading ? heading.replace(/^#\s+/, "").trim() : "";
    return title || planName.trim();
}

export function normalizeHumanReview(response: ValidationInteractionResponse): {
    approved: boolean;
    feedback: string;
    annotations: HumanReviewAnnotations;
    images: Array<{ base64: string; mimeType: string }>;
    exit: boolean;
    canceled: boolean;
    conversationTurn: boolean;
} {
    const meta =
        response._meta && typeof response._meta === "object"
            ? (response._meta as {
                  approved?: boolean;
                  feedback?: string;
                  annotations?: HumanReviewAnnotations;
                  images?: Array<{ base64: string; mimeType: string }>;
                  exit?: boolean;
                  canceled?: boolean;
                  conversationTurn?: boolean;
              })
            : {};
    const canceled =
        meta.canceled === true || meta.exit === true || response.canceled === true || response.outcome === "canceled";
    if (canceled) {
        return {
            approved: false,
            feedback: "",
            annotations: [],
            images: [],
            exit: true,
            canceled: true,
            conversationTurn: false,
        };
    }
    return {
        approved: meta.approved === true || response.outcome === "approved",
        feedback: typeof meta.feedback === "string" ? meta.feedback : response.message || "",
        annotations: Array.isArray(meta.annotations) ? meta.annotations : [],
        images: Array.isArray(meta.images) ? meta.images : [],
        exit: meta.exit === true,
        canceled: false,
        conversationTurn: meta.conversationTurn === true,
    };
}

export function buildHumanReviewFeedbackText(feedback: string, annotations: HumanReviewAnnotations): string {
    const baseFeedback = feedback.trim() || "(no free-text feedback provided)";
    const missingAnnotations = feedback.trim()
        ? annotations.filter((annotation) => !feedbackIncludesAnnotation(feedback, annotation))
        : annotations;
    const annotationText = formatCodeReviewAnnotations(missingAnnotations);
    return [baseFeedback, annotationText ? `Annotations:\n${annotationText}` : ""].filter(Boolean).join("\n\n");
}

function feedbackIncludesAnnotation(feedback: string, annotation: HumanReviewAnnotations[number]): boolean {
    const text = annotation.text || annotation.body || "";
    const normalizedText = normalizeFeedbackText(text);
    if (!normalizedText) return true;
    return normalizeFeedbackText(feedback).includes(normalizedText);
}

function normalizeFeedbackText(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

export function formatCodeReviewAnnotations(annotations: HumanReviewAnnotations): string {
    return annotations
        .map((annotation, index) => {
            const location = [annotation.file, annotation.line]
                .filter((part) => part !== undefined && part !== "")
                .join(":");
            const text = annotation.text || annotation.body || "(no annotation text)";
            return `${index + 1}. ${location ? `${location}: ` : ""}${text}`;
        })
        .join("\n");
}
