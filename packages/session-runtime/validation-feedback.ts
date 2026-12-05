/** Native host entry for live validation Agents, review tools, and presentation. */
import { hostedReviewer } from "./hosted-reviewer.ts";
import { hostedRepair } from "./hosted-repair.ts";
import { createReviewDiffTool, createValidationReviewDiffTool } from "./review-diff-tool.ts";
import {
    emitRunWieldSystemStatus,
    getCurrentValidationProgress,
    setCurrentValidationProgress,
} from "./validation-progress.ts";
import { emitReviewResultMessage, emitTaskCompletedMessage, presentManualQaChecklist } from "./workflow-messages.ts";

export type { ReviewerInput } from "./hosted-reviewer.ts";
export type { RepairAgentTurn } from "./hosted-repair.ts";
export type { ReviewDiffTool, ReviewDiffToolOptions } from "./review-diff-tool.ts";
export type { ManualQaChecklist } from "./workflow-messages.ts";

/** Bind review tools and publish validation feedback for a live Session. */
export const sessionValidationFeedback = {
    createReviewDiffTool,
    createValidationReviewDiffTool,
    getProgress: getCurrentValidationProgress,
    setProgress: setCurrentValidationProgress,
    emitStatus: emitRunWieldSystemStatus,
    presentTaskCompletion: emitTaskCompletedMessage,
    presentReviewResult: emitReviewResultMessage,
    presentManualQaChecklist,
};

/** Run and resume isolated validation Agents in a live Hosted Session. */
export const hostedValidationAgents = { reviewer: hostedReviewer, repair: hostedRepair };
