import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT, type WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import {
    emitAssistantMessage,
    requestHostedSessionInteraction,
    type HostedSession,
} from "@runwield/session-runtime/host";
import { runIsolatedAgentSession } from "@runwield/session-runtime/host/native-agent-turns";
import { agentRegistry } from "@runwield/agents";
import { ClaudeCliBackendError } from "@runwield/session-runtime/host/claude-cli";
import {
    hostedValidationAgents,
    sessionValidationFeedback,
    type ReviewerInput,
} from "@runwield/session-runtime/validation-feedback";
import { clearValidationPosition, rememberValidationPosition } from "@runwield/session-runtime/validation-position";
import { runFeaturePostVerificationHandoffs } from "./validation-helpers.ts";
import {
    runAgentUntilWorkflowEvent,
    type IsolatedAgentSessionPort,
} from "@runwield/session-runtime/agent-workflow-step";
import { logValidationFailure } from "@runwield/workflow/validation-state-errors";

import { workflowMetrics } from "@runwield/workflow/metrics";
import { getLockHostname } from "@runwield/resources/locks";
import { makeValidationCheckpoint } from "@runwield/workflow/state";
import { validationAttempt } from "@runwield/workflow/validation-attempt";
import { createReviewCompletedTool } from "../../tools/review-complete.ts";
import { createQaChecklistGeneratedTool } from "../../tools/qa-checklist-generated.ts";
import { workflowEvents } from "@runwield/workflow/events";
import { releaseActiveAgent, switchActiveAgent } from "../session/agent-switching.ts";
import {
    type AgentTurnOutcome,
    type IndependentRepairTurnRequest,
    type IsolatedAgentSessionOutcome,
    type IsolatedAgentSessionRequest,
    type ValidationSessionPort,
} from "@runwield/workflow/host-contract";
import type { LiveValidationInteractionMetadata } from "@runwield/workflow/validation-types";
import {
    validationRecovery,
    type ProviderErrorKind,
    type ValidationOperation,
    type ValidationOperationalFailure,
} from "@runwield/workflow/validation-recovery";
import process from "node:process";

const { isolated: isolatedAgentIds } = agentRegistry.ids;
/**
 * @module shared/workflow/validation-session-adapter
 * The only session/Pi-coupled module in the session-independent validation engine.
 *
 * Implements {@link ValidationSessionPort} over the real HostedSession machinery:
 * workflow state, phase position, progress panel, interactions, escape-cancel
 * registration, completion-gated repair turns, isolated Agent sessions, display
 * names, and post-verification handoffs. The engine never imports Pi/session
 * modules; everything it needs arrives through the port this module builds.
 *
 * This adapter binds executable acceptance tools and prepares durable repairs.
 * Session Runtime owns isolated Reviewer and Repair continuation.
 * Accepted tools carry workflow outcomes. Provider failure metadata is handled
 * separately and can never count as review feedback or repair completion.
 */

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

function classifyIsolatedAgentExecutionFailure(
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

function readReviewerProviderFailure(messages: AgentMessage[]): ValidationOperationalFailure | undefined {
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

/**
 * Run an isolated Agent until its accepted completion tool supplies a typed
 * outcome. Non-generic internally so the request discriminant
 * narrows naturally; the generic port method wraps it with a single boundary cast.
 */
async function runIsolatedRequest(
    hostedSession: HostedSession,
    isolatedSessions: SemanticReviewPort,
    request: IsolatedAgentSessionRequest,
    runReviewer: ReturnType<typeof hostedValidationAgents.reviewer.forValidationRequest>,
): Promise<IsolatedAgentSessionOutcome> {
    if (request.kind === "reviewer") {
        const { outcome, messages } = await runReviewer(
            request,
            createReviewCompletedTool({ hostedSession, inspection: request.review.inspection, ledger: request.ledger }),
        );
        const failure = outcome.reviewOutcome ? undefined : readReviewerProviderFailure(messages);
        return failure ? { kind: "reviewer", outcome: "operational_failure", failure } : outcome;
    }
    if (request.kind === "manual_qa") {
        const manualQaManager = SessionManager.inMemory(request.cwd);
        const { event: qaEvent } = await runAgentUntilWorkflowEvent(
            isolatedSessions,
            {
                hostedSession,
                agentName: request.agentName,
                userRequest: request.userRequest,
                cwd: request.cwd,
                subAgentDefinition: { id: isolatedAgentIds.MANUAL_QA },
                customTools: [createQaChecklistGeneratedTool({ ...request.manualQa, hostedSession })],
                includeEditFallback: false,
                sessionManager: manualQaManager,
            },
            "qa_checklist_generated",
        );
        if (qaEvent?.kind !== "qa_checklist_generated") {
            return {
                kind: "manual_qa",
                outcome: "missing_tool_call",
                warning: "Manual QA Agent did not call qa_checklist_generated.",
            };
        }
        workflowEvents(hostedSession).settle(qaEvent);
        const payload = qaEvent.payload as import("@runwield/workflow/events").QaChecklistGeneratedEventPayload;
        return {
            kind: "manual_qa",
            outcome: payload.outcome,
            relativePath: payload.artifactPath,
        };
    }
    const report = await hostedValidationAgents.repair.run(
        hostedSession,
        { ...request, kind: request.conversationTurn ? "conversation" : "validation" },
        async (turn) => {
            if (!request.conversationTurn) await prepareRepairInvocation(hostedSession, request.cwd);
            // An automatic repair is fresh non-generated work, not a continuation of the completed task.
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            hostedSession.backgroundTasks.resumeDelivery();
            const { event, messages } = await runAgentUntilWorkflowEvent(
                isolatedSessions,
                {
                    hostedSession,
                    ...turn,
                    dispatchKind: "validation_repair",
                    ...(request.images ? { images: request.images } : {}),
                    subAgentDefinition: { id: isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER },
                    customTools: [
                        sessionValidationFeedback.createValidationReviewDiffTool(hostedSession, request.review),
                        createReviewCompletedTool({ hostedSession, inspection: request.review.inspection }),
                    ],
                },
                "task_completed",
            );
            if (!request.conversationTurn) return acceptedRepairOutcome(hostedSession, event);

            const providerFailure = readReviewerProviderFailure(messages);
            if (providerFailure) {
                return { outcome: "operational_failure" as const, failure: providerFailure };
            }
            if (event?.kind === "task_completed") {
                workflowEvents(hostedSession).settle(event);
                const payload = event.payload as import("@runwield/workflow/events").TaskCompletedEventPayload;
                return { completed: true, report: payload.message };
            }
            const text = messages
                .filter((message) => message.role === "assistant")
                .flatMap((message) => message.content.filter((part) => part.type === "text").map((part) => part.text))
                .join("\n")
                .trim();
            return { completed: false, report: text, blockerText: text };
        },
    );
    if ("outcome" in report) return { kind: "feedback_engineer", ...report };
    return {
        kind: "feedback_engineer",
        outcome: "completed",
        taskReport: report,
    };
}

/** Returned messages are presentation only; only an accepted tool can complete repair. */
async function acceptedRepairOutcome(
    hostedSession: HostedSession,
    event: import("@runwield/workflow/events").WorkflowToolEvent | null,
    kind: IndependentRepairTurnRequest["kind"] = "validation",
): Promise<AgentTurnOutcome> {
    if (event?.kind !== "task_completed") {
        return {
            completed: false,
            report: "",
            blockerText: "The Engineer has not reported completion. Continue the repair to finish it.",
        };
    }
    const payload = event.payload as import("@runwield/workflow/events").TaskCompletedEventPayload;
    const workflow = event.workflow;
    if (kind === "validation" && workflow?.validationRepairGeneration && workflow.executionCwd) {
        hostedSession.getManagedOperationCapability?.()?.assertLive();
        await validationAttempt
            .recordRepairCompletion({
                projectRoot: workflow.executionCwd,
                planName: workflow.planName,
                repairGeneration: workflow.validationRepairGeneration,
                report: payload.message,
                session: hostedSession,
                owner: { pid: process.pid, hostname: getLockHostname() },
            })
            .catch((error) => {
                workflowEvents(hostedSession).release(event);
                throw error;
            });
    }
    workflowEvents(hostedSession).settle(event);
    return { completed: true, report: payload.message };
}

/** Bind every repair invocation to current durable state, never a cached prior repair. */
async function prepareRepairInvocation(hostedSession: HostedSession, cwd: string): Promise<void> {
    const workflow = hostedSession.getActiveExecutionWorkflow();
    if (!workflow?.planName) return;
    await checkoutWorkflowPreparation.prepareWorkflow(cwd, workflow.planName);
    const plan = await checkoutPlanDocuments.open(cwd).load(workflow.planName);
    if (!plan) return;
    const prior = plan.attrs.validationCheckpoint;
    const repairGeneration =
        prior?.state === "awaiting_repair" && !prior.repairCompletedOperationId
            ? prior.repairGeneration || crypto.randomUUID()
            : crypto.randomUUID();
    const reviewState =
        prior?.reviewState ||
        (workflow.reviewLedger && workflow.repairBaselineTree
            ? {
                  semanticRound: workflow.semanticRound || 0,
                  reviewLedger: workflow.reviewLedger,
                  repairBaselineTree: workflow.repairBaselineTree,
                  lastRepairReport: workflow.lastRepairReport,
              }
            : undefined);
    const checkpoint = makeValidationCheckpoint({
        attemptId: workflow.worktreeId || "in-place",
        generation: prior?.generation || workflow.validationGeneration || crypto.randomUUID(),
        status: plan.attrs.status,
        phase: "mechanical",
        state: "awaiting_repair",
        ownerPid: prior?.ownerPid,
        ownerHostname: prior?.ownerHostname,
        repairKind: reviewState ? "semantic" : "ci",
        repairGeneration,
        reviewState,
        lastSettledOperationId: prior?.lastSettledOperationId,
    });
    hostedSession.getManagedOperationCapability?.()?.assertLive();
    await checkoutPlanUpdates.saveValidationCheckpoint(cwd, workflow.planName, checkpoint, {
        expectedPlanId: plan.attrs.planId,
        expectedRevision: plan.revision,
        expectedControllerRevision: plan.controllerRevision,
    });
    hostedSession.setActiveExecutionWorkflow({ ...workflow, validationRepairGeneration: repairGeneration });
    await workflowMetrics.outcomes.capture(cwd, {
        category: "recovery",
        event: "repair_round",
        operationId: repairGeneration,
        roundId: repairGeneration,
        attemptId: workflow.worktreeId,
        planName: workflow.planName,
        round: checkpoint.repairKind === "semantic" ? reviewState?.semanticRound : plan.attrs.validationCiAttempts,
        phase: checkpoint.repairKind === "semantic" ? "semantic" : "mechanical",
        outcome: "ongoing",
        session: hostedSession,
    });
}

/** Bind validation to a live Session and its external Agent runner. */
export function createValidationSessionPort(
    hostedSession: HostedSession,
    {
        semanticReviewPort,
        reviewerInput,
        workRecordMnemotecaPort = SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
    }: {
        workRecordMnemotecaPort?: WorkRecordMnemotecaPort;
        semanticReviewPort?: SemanticReviewPort;
        reviewerInput?: ReviewerInput;
    } = {},
): ValidationSessionPort<LiveValidationInteractionMetadata> {
    const isolatedSessions = semanticReviewPort || SYSTEM_SEMANTIC_REVIEW_PORT;
    const runReviewer = hostedValidationAgents.reviewer.forValidationRequest(
        hostedSession,
        isolatedSessions,
        reviewerInput,
    );
    return {
        assertLive: () => hostedSession.getManagedOperationCapability?.()?.assertLive(),
        cwd: hostedSession.cwd,
        metricsSession: hostedSession,
        getActiveWorkflow: () => hostedSession.getActiveExecutionWorkflow?.() || null,
        setActiveWorkflow: (workflow) => hostedSession.setActiveExecutionWorkflow?.(workflow),
        releaseActiveAgent: () => releaseActiveAgent(hostedSession),
        rememberPosition: (planName, position) => rememberValidationPosition(hostedSession, planName, position),
        clearPosition: (planName) => clearValidationPosition(hostedSession, planName),
        getCurrentProgress: () => sessionValidationFeedback.getProgress(hostedSession),
        setCurrentProgress: (progress) => sessionValidationFeedback.setProgress(hostedSession, progress),
        emitStatus: (message, level, progress) => {
            const capability = hostedSession.getManagedOperationCapability?.();
            if (progress?.deliveryReport && capability) {
                progress = {
                    ...progress,
                    deliveryReport: {
                        ...progress.deliveryReport,
                        artifacts: progress.deliveryReport.artifacts.map((artifact) => {
                            if (artifact.artifactId || artifact.path.startsWith("../") || artifact.path.startsWith("/"))
                                return artifact;
                            const reference = capability.registerArtifact({
                                kind: artifact.kind,
                                path: artifact.path,
                                title: artifact.title,
                                registeredBy: "delivery-report",
                            });
                            return { ...artifact, artifactId: reference.artifactId };
                        }),
                    },
                };
            }
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            sessionValidationFeedback.emitStatus(hostedSession, message, level, progress);
            // Footer persistence can catch a save error. Do not return control to phase writes after it.
            hostedSession.getManagedOperationCapability?.()?.assertLive();
        },
        emitAssistantMessage: (agentName, text, options) => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            emitAssistantMessage(hostedSession, agentName, text, options);
            hostedSession.getManagedOperationCapability?.()?.assertLive();
        },
        requestInteraction: (request) =>
            requestHostedSessionInteraction(
                hostedSession,
                request,
                undefined,
                hostedSession.getManagedOperationCapability?.() || null,
            ),
        registerActiveInteraction: (id, abortController) => hostedSession.addActiveInteraction(id, { abortController }),
        unregisterActiveInteraction: (id) => hostedSession.removeActiveInteraction(id),
        runIndependentRepairTurn: async ({ kind, userRequest, cwd }) => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            const agentName = isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER;
            return await hostedValidationAgents.repair.run(
                hostedSession,
                { kind, userRequest, cwd, agentName },
                async (turn) => {
                    if (kind === "validation") {
                        await prepareRepairInvocation(hostedSession, cwd);
                    } else {
                        // Publication owns its saved attempt and Git checkout. It must not
                        // manufacture a CI/review checkpoint in that independent clone.
                        const workflow = hostedSession.getActiveExecutionWorkflow();
                        if (workflow) {
                            hostedSession.setActiveExecutionWorkflow({
                                ...workflow,
                                validationRepairGeneration: undefined,
                            });
                        }
                    }
                    hostedSession.getManagedOperationCapability?.()?.assertLive();
                    hostedSession.backgroundTasks.resumeDelivery();
                    const { event } = await runAgentUntilWorkflowEvent(
                        isolatedSessions,
                        {
                            hostedSession,
                            ...turn,
                            dispatchKind: "validation_repair",
                            subAgentDefinition: { id: isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER },
                        },
                        "task_completed",
                    );
                    return acceptedRepairOutcome(hostedSession, event, kind);
                },
            );
        },
        continueLastRepairTurn: async (userRequest) => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            return await hostedValidationAgents.repair.continueLast(hostedSession, userRequest, async (turn) => {
                await prepareRepairInvocation(hostedSession, turn.cwd);
                hostedSession.getManagedOperationCapability?.()?.assertLive();
                hostedSession.backgroundTasks.resumeDelivery();
                const { event } = await runAgentUntilWorkflowEvent(
                    isolatedSessions,
                    {
                        hostedSession,
                        ...turn,
                        dispatchKind: "validation_repair",
                        subAgentDefinition: { id: isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER },
                    },
                    "task_completed",
                );
                return acceptedRepairOutcome(hostedSession, event);
            });
        },
        runIsolatedAgentSession: async <K extends IsolatedAgentSessionRequest["kind"]>(
            request: Extract<IsolatedAgentSessionRequest, { kind: K }>,
        ): Promise<Extract<IsolatedAgentSessionOutcome, { kind: K }>> => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            try {
                const outcome = await runIsolatedRequest(hostedSession, isolatedSessions, request, runReviewer);
                return outcome as Extract<IsolatedAgentSessionOutcome, { kind: K }>;
            } catch (error) {
                const failureError = error instanceof Error ? error : new Error(String(error));
                await logValidationFailure(failureError, `validation_${request.kind}`);
                const outcome = classifyIsolatedAgentExecutionFailure(request, failureError);
                return outcome as Extract<IsolatedAgentSessionOutcome, { kind: K }>;
            }
        },
        getAgentDisplayName: (agentName, projectRoot) => agentRegistry.displayName(agentName, projectRoot),
        handoffVerifiedPublication: async (projectRoot) => {
            if (!hostedSession.getRootAgentSession?.()) return;
            await switchActiveAgent(hostedSession, {
                agentName: agentRegistry.ids.primary.ENGINEER,
                cwd: projectRoot,
                forceRebuild: true,
            });
        },
        runPostVerificationHandoffs: async ({ planName, planContent, projectRoot, pendingPublication }) => {
            await runFeaturePostVerificationHandoffs({
                hostedSession,
                planName,
                planContent,
                projectRoot,
                mnemotecaPort: workRecordMnemotecaPort,
                pendingPublication,
            });
        },
    };
}
