/** Native host entry for review tools and validation presentation. */
import { createReviewDiffTool } from "./review-diff-tool.ts";
import {
    emitRunWieldSystemStatus,
    getCurrentValidationProgress,
    setCurrentValidationProgress,
} from "./validation-progress.ts";
import { emitReviewResultMessage, emitTaskCompletedMessage, presentManualQaChecklist } from "./workflow-messages.ts";

export type { ReviewDiffTool, ReviewDiffToolOptions } from "./review-diff-tool.ts";
export type { ManualQaChecklist } from "./workflow-messages.ts";

/** Bind review tools and publish validation feedback for a live Session. */
export const sessionValidationFeedback = {
    createReviewDiffTool,
    getProgress: getCurrentValidationProgress,
    setProgress: setCurrentValidationProgress,
    emitStatus: emitRunWieldSystemStatus,
    presentTaskCompletion: emitTaskCompletedMessage,
    presentReviewResult: emitReviewResultMessage,
    presentManualQaChecklist,
};
