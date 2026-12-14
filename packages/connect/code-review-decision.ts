/** Browser decisions use the same durable validation operation as the MCP carrier. */
import { saveAttachedReviewChat, runValidationOperation, type AttachedReviewDecision } from "./coordinator.ts";
import { loadReviewFeedbackImagePaths } from "@runwield/plans/review-images";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";
import { buildHumanReviewFeedbackText } from "@runwield/workflow/validation-human-review";
import type { CodeReviewAnnotation } from "@runwield/workflow/host-contract";

export interface AttachedCodeReviewAnswer {
    canceled: boolean;
    exit: boolean;
    feedback: string;
    annotations: CodeReviewAnnotation[];
}

export interface AttachedCodeReviewReceipt {
    operationId: string;
    workflowId: string;
    actionId: string;
    attemptId: string;
    generation: string;
    decisionKey: string;
}

export async function acceptAttachedCodeReview(
    projectRoot: string,
    workflowId: string,
    actionId: string,
    decision: AttachedReviewDecision,
    answer: AttachedCodeReviewAnswer,
): Promise<void | AttachedCodeReviewReceipt> {
    if (decision.conversationTurn) {
        await saveAttachedReviewChat(projectRoot, workflowId, actionId, decision);
        return;
    }
    const loaded = await loadAttachedWorkflowRecord(locateAttachedWorkflows(projectRoot), workflowId);
    if (loaded.status !== "found") throw new Error("The Attached workflow cannot be restored.");
    const record = loaded.record;
    if (record.validation?.actionId !== actionId) throw new Error("The code review round changed. Read status.");
    const request = record.validation.request;
    if (request?.kind !== "decision") throw new Error("The code review decision identity is missing.");
    const canceled = answer.canceled || answer.exit;
    const paths = await loadReviewFeedbackImagePaths(
        decision,
        String(
            record.validation?.request?.kind === "decision"
                ? record.validation.request.interaction._meta?.executionCwd
                : projectRoot,
        ),
    );
    const feedback = [
        buildHumanReviewFeedbackText(answer.feedback, answer.annotations),
        paths.length ? `Read these review image attachments before repairing:\n${paths.join("\n")}` : "",
    ]
        .filter(Boolean)
        .join("\n\n");
    const operationId = crypto.randomUUID();
    const result = await runValidationOperation("validation_decision", {
        projectRoot,
        workflowId,
        operationId,
        expectedRevision: record.revision,
        evidence: record.evidence,
        payload: {
            actionId,
            answer: {
                outcome: canceled ? "canceled" : decision.approved ? "approved" : "feedback",
                message: canceled || decision.approved ? undefined : feedback,
            },
        },
    });
    if (!result.ok) throw new Error(result.rejection.message);
    return {
        operationId,
        workflowId,
        actionId,
        attemptId: request.identity.attemptId,
        generation: request.identity.generation,
        decisionKey: request.identity.key,
    };
}
