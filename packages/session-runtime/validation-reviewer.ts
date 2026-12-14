import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { IsolatedAgentSessionOutcome, IsolatedAgentSessionRequest } from "@runwield/workflow/host-contract";
import {
    validationRecovery,
    type ProviderErrorKind,
    type ValidationOperation,
    type ValidationOperationalFailure,
} from "@runwield/workflow/validation-recovery";
import { logValidationFailure } from "@runwield/workflow/validation-state-errors";
import type { HostedSession } from "./hosted-session.ts";
import { hostedReviewer, type ReviewerInput } from "./hosted-reviewer.ts";
import { createReviewCompletedTool } from "./review-complete-tool.ts";
import { runIsolatedAgentSession } from "@runwield/session-runtime/host/native-agent-turns";
import type { IsolatedAgentSessionPort } from "./agent-workflow-step.ts";
import { ClaudeCliBackendError } from "./claude-cli/failure.ts";

export type SemanticReviewPort = IsolatedAgentSessionPort;

export const SYSTEM_SEMANTIC_REVIEW_PORT: SemanticReviewPort = Object.freeze({
    runIsolatedAgentSession,
});

type ProviderFailureIdentity = {
    kind: ProviderErrorKind;
    code?: string;
};

function providerFailureIdentity(error: Error): ProviderFailureIdentity {
    if (error instanceof ClaudeCliBackendError) {
        switch (error.kind) {
            case "auth_failed":
                return { kind: "authentication", code: error.kind };
            case "bridge_disconnected":
                return { kind: "network", code: error.kind };
            case "bridge_startup_failed":
                return { kind: "service_unavailable", code: error.kind };
            case "missing_executable":
            case "non_zero_exit":
            case "malformed_stream":
            case "canceled":
                return { kind: "legacy_text", code: error.kind };
        }
    }

    switch (error.name) {
        case "RateLimitError":
            return { kind: "rate_limited", code: error.name };
        case "APIConnectionTimeoutError":
        case "TimeoutError":
            return { kind: "timeout", code: error.name };
        case "APIConnectionError":
        case "NetworkError":
            return { kind: "network", code: error.name };
        case "InternalServerError":
        case "ServiceUnavailableError":
            return { kind: "service_unavailable", code: error.name };
        case "AuthenticationError":
            return { kind: "authentication", code: error.name };
        case "PermissionDeniedError":
            return { kind: "permission_denied", code: error.name };
        default:
            return { kind: "legacy_text" };
    }
}

function classifyProviderFailure(
    operation: ValidationOperation,
    message: string,
    identity: ProviderFailureIdentity,
): ValidationOperationalFailure {
    return validationRecovery.classify({
        source: "provider",
        kind: identity.kind,
        operation,
        message,
        code: identity.code,
    });
}

export function classifyIsolatedAgentExecutionFailure(
    request: IsolatedAgentSessionRequest,
    error: Error,
): Extract<IsolatedAgentSessionOutcome, { outcome: "operational_failure" }> {
    const operation: ValidationOperation = request.kind === "reviewer" ? "semantic_review" : "agent_session";
    const identity = providerFailureIdentity(error);
    return {
        kind: request.kind,
        outcome: "operational_failure",
        failure: classifyProviderFailure(operation, "The model provider could not complete this operation.", identity),
    };
}

export function readReviewerProviderFailure(messages: AgentMessage[]): ValidationOperationalFailure | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message.role !== "assistant") continue;
        if (message.stopReason !== "error") return undefined;
        return classifyProviderFailure("semantic_review", "The model provider could not complete AI review.", {
            kind: "service_unavailable",
            code: "provider/turn_failed",
        });
    }
    return undefined;
}

/** Keep native validation and Epic integration on the same isolated Reviewer and accepted tool. */
export function createHostedValidationReviewer(
    hostedSession: HostedSession,
    isolatedSessions = SYSTEM_SEMANTIC_REVIEW_PORT,
    input?: ReviewerInput,
) {
    const runReviewer = hostedReviewer.forValidationRequest(hostedSession, isolatedSessions, input);
    return async (
        request: Extract<IsolatedAgentSessionRequest, { kind: "reviewer" }>,
    ): Promise<Extract<IsolatedAgentSessionOutcome, { kind: "reviewer" }>> => {
        hostedSession.getManagedOperationCapability?.()?.assertLive();
        try {
            const { outcome, messages } = await runReviewer(
                request,
                createReviewCompletedTool({
                    hostedSession,
                    inspection: request.review.inspection,
                    ledger: request.ledger,
                }),
            );
            const failure = outcome.reviewOutcome ? undefined : readReviewerProviderFailure(messages);
            return failure ? { kind: "reviewer", outcome: "operational_failure", failure } : outcome;
        } catch (error) {
            const failure = error instanceof Error ? error : new Error(String(error));
            await logValidationFailure(failure, "validation_reviewer");
            return { ...classifyIsolatedAgentExecutionFailure(request, failure), kind: "reviewer" };
        }
    };
}
