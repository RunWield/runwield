import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import { workflowEvents, type ReviewCompleteEventPayload } from "@runwield/workflow/events";
import type { IsolatedAgentSessionOutcome, IsolatedAgentSessionRequest } from "@runwield/workflow/host-contract";
import type { ReviewInspection } from "@runwield/workflow/state";
import {
    runAgentUntilWorkflowEvent,
    type IsolatedAgentSessionOptions,
    type IsolatedAgentSessionPort,
} from "./agent-workflow-step.ts";
import type { HostedSession } from "./hosted-session.ts";
import { createValidationReviewDiffTool } from "./review-diff-tool.ts";

const { isolated: isolatedAgentIds } = agentRegistry.ids;

type ReviewerRequest = Extract<IsolatedAgentSessionRequest, { kind: "reviewer" }>;
type ReviewerOutcome = Extract<IsolatedAgentSessionOutcome, { kind: "reviewer"; outcome: "completed" }>;

export interface ReviewerInput {
    text: string;
    images: NonNullable<IsolatedAgentSessionOptions["images"]>;
}

interface PendingReviewSession {
    planName: string;
    generation: string;
    key: string;
    manager: SessionManager;
    inspection: ReviewInspection;
}

// Model history is context, not workflow authority. Only an unchanged candidate
// in the same durable validation generation and round may reuse it.
const pendingReviewSessions = new WeakMap<HostedSession, PendingReviewSession>();

function isPaused(hostedSession: HostedSession): boolean {
    const pending = pendingReviewSessions.get(hostedSession);
    const workflow = hostedSession.getActiveExecutionWorkflow();
    const checkpoint = workflow?.triageMeta.validationCheckpoint;
    return Boolean(
        pending &&
        workflow?.planName === pending.planName &&
        checkpoint?.generation === pending.generation &&
        checkpoint.state === "paused" &&
        checkpoint.nextPhase === "semantic",
    );
}

function forValidationRequest(
    hostedSession: HostedSession,
    isolatedSessions: IsolatedAgentSessionPort,
    input?: ReviewerInput,
) {
    const reviewerManagers = new WeakMap<ReviewInspection, SessionManager>();
    let pendingInput = input;
    return async function runReviewer(request: ReviewerRequest, completionTool: ToolDefinition) {
        const reviewerInput = pendingInput;
        pendingInput = undefined;
        const workflow = hostedSession.getActiveExecutionWorkflow();
        const key =
            workflow?.validationGeneration && request.round !== undefined
                ? JSON.stringify([
                      workflow.planName,
                      workflow.validationGeneration,
                      request.round,
                      request.reviewerMode,
                      request.cwd,
                      request.review.fullDiff,
                      request.review.repairDiff,
                      request.ledger,
                  ])
                : "";
        const { inspection } = request.review;
        const previous = pendingReviewSessions.get(hostedSession);
        const resumed = Boolean(key && previous?.key === key && previous.inspection !== inspection);
        let manager = reviewerManagers.get(inspection);
        if (key && previous?.key === key) {
            manager = previous.manager;
            if (resumed) {
                for (const span of previous.inspection.recorded()) {
                    inspection.record(span.scope, span.path, span.start, span.end);
                }
            }
        }
        if (!manager) manager = SessionManager.inMemory(request.cwd);
        reviewerManagers.set(inspection, manager);
        if (key && workflow?.validationGeneration) {
            pendingReviewSessions.set(hostedSession, {
                planName: workflow.planName,
                generation: workflow.validationGeneration,
                key,
                manager,
                inspection,
            });
        }

        const mode = request.reviewerMode;
        const isIntegration = mode === "integration" || mode === "integration_verify";
        const id = isIntegration ? isolatedAgentIds.INTEGRATION_REVIEWER : isolatedAgentIds.REVIEWER;
        const reviewerMode = isIntegration ? (mode === "integration_verify" ? "verify" : "discovery") : mode;
        const prompt = resumed
            ? `Continue the pending review. Keep prior findings and diff reads. Do not restart.\n${inspection.feedback() || "Finish the review and call review_complete."}`
            : request.userRequest;
        const {
            event: reviewEvent,
            diffEvent,
            messages,
        } = await runAgentUntilWorkflowEvent(
            isolatedSessions,
            {
                hostedSession,
                agentName: request.agentName,
                userRequest: reviewerInput?.text ? `${prompt}\n\nUser direction:\n${reviewerInput.text}` : prompt,
                images: reviewerInput?.images,
                cwd: request.cwd,
                subAgentDefinition: { id, options: { reviewerMode } },
                toolNames: [...agentRegistry.isolated.toolCeiling(id)],
                customTools: [createValidationReviewDiffTool(hostedSession, request.review), completionTool],
                includeEditFallback: false,
                ...(request.controllerRequestId ? { controllerRequestId: request.controllerRequestId } : {}),
                sessionManager: manager,
            },
            "review_complete",
        );
        const reviewOutcome =
            reviewEvent?.kind === "review_complete" ? (reviewEvent.payload as ReviewCompleteEventPayload) : null;
        if (reviewOutcome && key) pendingReviewSessions.delete(hostedSession);
        if (reviewEvent) workflowEvents(hostedSession).settle(reviewEvent);
        if (diffEvent) workflowEvents(hostedSession).settle(diffEvent);
        const outcome: ReviewerOutcome = {
            kind: "reviewer",
            outcome: "completed",
            reviewOutcome,
            usedDiffTool: Boolean(diffEvent) || inspection.recorded().length > 0,
            trustedOpaqueMcpReview: Boolean(
                reviewEvent?.owningSession &&
                "kind" in reviewEvent.owningSession &&
                reviewEvent.owningSession.kind === "claude-cli",
            ),
        };
        return { outcome, messages };
    };
}

export const hostedReviewer = { forValidationRequest, isPaused };
