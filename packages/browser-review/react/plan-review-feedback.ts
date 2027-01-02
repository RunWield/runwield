import { parsePlanQuestions, formatPlanQuestionAnswers, type PlanQuestionAnswer } from "./plan-questions.ts";
import type { Annotation, Block, CodeAnnotation, ImageAttachment } from "@plannotator/ui/types.ts";
import { exportAnnotations, exportCodeFileAnnotations } from "@plannotator/ui/utils/parser.ts";
import { composeRunWieldPlanFeedback } from "./plan-review-direct-edits.ts";
import {
    formatPrototypeAnnotationsFeedback,
    formatPrototypeDecisionsFeedback,
    type PrototypeAnnotationItem,
    type PrototypeDecisionEntry,
} from "./plan-review-prototypes.ts";

const NO_CHANGES = "No changes detected.";

export interface PlanReviewFeedbackInput {
    blocks: Block[];
    annotations: Annotation[];
    globalAttachments: ImageAttachment[];
    codeAnnotations: CodeAnnotation[];
    prototypeAnnotations?: PrototypeAnnotationItem[];
    prototypeDecisions?: PrototypeDecisionEntry[];
    basePlan: string;
    reviewedPlan: string;
    questionAnswers?: PlanQuestionAnswer[];
}

export function buildPlanReviewFeedback(input: PlanReviewFeedbackInput): string {
    const hasPlanAnnotations = input.annotations.length > 0 || input.globalAttachments.length > 0;
    const annotationFeedback = hasPlanAnnotations
        ? exportAnnotations(input.blocks, input.annotations, input.globalAttachments)
        : NO_CHANGES;
    const planFeedback = composeRunWieldPlanFeedback(annotationFeedback, input.basePlan, input.reviewedPlan);
    const codeFeedback = exportCodeFileAnnotations(input.codeAnnotations).trim();
    const prototypeFeedback = formatPrototypeAnnotationsFeedback(input.prototypeAnnotations);
    const prototypeDecisionFeedback = formatPrototypeDecisionsFeedback(input.prototypeDecisions);

    const questionFeedback = formatPlanQuestionAnswers(
        parsePlanQuestions(input.reviewedPlan),
        input.questionAnswers ?? [],
    );
    const sections = [
        planFeedback,
        codeFeedback,
        prototypeFeedback,
        prototypeDecisionFeedback,
        questionFeedback,
    ].filter((section) => section && section !== NO_CHANGES);
    return sections.join("\n\n") || NO_CHANGES;
}
