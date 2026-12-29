import { runRootTurn } from "./native-session.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
    emitAssistantMessage,
    requestHostedSessionInteraction,
    type HostedSession,
} from "@runwield/session-runtime/host";
import { agentRegistry } from "@runwield/agents";
import {
    hostedValidationAgents,
    sessionValidationFeedback,
    type ReviewerInput,
} from "@runwield/session-runtime/validation-feedback";
import { clearValidationPosition, rememberValidationPosition } from "@runwield/session-runtime/validation-position";
import { runFeaturePostVerificationHandoffs } from "./interactive-validation-handoffs.ts";
import { runAgentUntilWorkflowEvent } from "@runwield/session-runtime/agent-workflow-step";
import { logValidationFailure } from "@runwield/workflow/validation-state-errors";

import { createReviewCompletedTool } from "@runwield/session-runtime/review-complete-tool";
import { createQaChecklistGeneratedTool } from "./qa-checklist-generated.ts";
import { workflowEvents } from "@runwield/workflow/events";
import { releaseActiveAgent, switchActiveAgent } from "./active-agent.ts";
import { readSavedRepairSegment } from "./execution-workflow-recovery.ts";
import { executionRoles } from "@runwield/workflow/decisions";
import {
    acknowledgeTaskCompletion,
    claimPendingTaskCompletion,
    claimPendingValidationRepairCompletion,
    releaseTaskCompletion,
    type PendingTaskCompletionClaim,
} from "@runwield/workflow/completion-outbox";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { savedRepairReplyInstruction } from "@runwield/workflow/validation-repair-prompt";
import { sessionExecutionSetupInteraction } from "./execution-setup.ts";
import {
    type AgentTurnOutcome,
    type IsolatedAgentSessionOutcome,
    type IsolatedAgentSessionRequest,
    type SavedRepairTurnRequest,
    type ValidationSessionPort,
} from "@runwield/workflow/host-contract";
import type { LiveValidationInteractionMetadata } from "@runwield/workflow/validation-types";
import {
    classifyIsolatedAgentExecutionFailure,
    createHostedValidationReviewer,
    readReviewerProviderFailure,
    SYSTEM_SEMANTIC_REVIEW_PORT,
    type SemanticReviewPort,
} from "@runwield/session-runtime/validation-reviewer";

const { isolated: isolatedAgentIds } = agentRegistry.ids;
/**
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

/**
 * Run an isolated Agent until its accepted completion tool supplies a typed
 * outcome. Non-generic internally so the request discriminant
 * narrows naturally; the generic port method wraps it with a single boundary cast.
 */
async function runIsolatedRequest(
    hostedSession: HostedSession,
    isolatedSessions: SemanticReviewPort,
    request: IsolatedAgentSessionRequest,
    runReviewer: ReturnType<typeof createHostedValidationReviewer>,
): Promise<IsolatedAgentSessionOutcome> {
    if (request.kind === "reviewer") return await runReviewer(request);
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
function acceptedRepairOutcome(
    hostedSession: HostedSession,
    event: import("@runwield/workflow/events").WorkflowToolEvent | null,
    deferSettlement = false,
): AgentTurnOutcome {
    if (event?.kind !== "task_completed") {
        return {
            completed: false,
            report: "",
            blockerText: "The Engineer has not reported completion. Continue the repair to finish it.",
        };
    }
    const payload = event.payload as import("@runwield/workflow/events").TaskCompletedEventPayload;
    const events = workflowEvents(hostedSession);
    if (!deferSettlement) events.settle(event);
    return {
        completed: true,
        report: payload.message,
        ...(deferSettlement && {
            completionClaim: {
                settle: () => events.settle(event),
                release: () => events.release(event),
            },
        }),
    };
}

function repairCompletionOutcome(
    hostedSession: HostedSession,
    completion: PendingTaskCompletionClaim | null,
): AgentTurnOutcome | undefined {
    if (!completion) return undefined;
    return {
        completed: true,
        report: completion.report,
        completionClaim: {
            settle: () => acknowledgeTaskCompletion(hostedSession, completion),
            release: () => releaseTaskCompletion(hostedSession, completion),
        },
    };
}

function matchingSavedRepairSegment(hostedSession: HostedSession, repairGeneration: string) {
    const managed = hostedSession.getManagedMetadata();
    const saved = readSavedRepairSegment(hostedSession);
    const workflow = hostedSession.getActiveExecutionWorkflow();
    if (!managed || !saved || !workflow) return null;
    const { repair: continuation } = saved;
    if (continuation.repair.repairGeneration !== repairGeneration) return null;
    if (
        continuation.session.runwieldSessionId !== managed.runwieldSessionId ||
        !workflowSegmentHandoffs.matchesExecutionAttempt(continuation.activeWorkflow, workflow)
    )
        throw new Error("The repair segment does not match this Session and execution attempt.");

    return { ...saved, managed, workflow };
}

async function runSavedRepairTurn(
    hostedSession: HostedSession,
    request: SavedRepairTurnRequest,
    onDispatch?: (generation: string) => void,
): Promise<AgentTurnOutcome | null> {
    const saved = matchingSavedRepairSegment(hostedSession, request.repairGeneration);
    if (!saved) return null;
    const { marker, repair: continuation, managed, workflow } = saved;
    const dispatched = request.dispatched || workflowSegmentHandoffs.wasDispatched(marker);
    if (dispatched) onDispatch?.(request.repairGeneration);
    if (!workflow.writer) throw new Error("The Plan writer is required to continue its repair.");
    const cwd = await workflowSegmentHandoffs.repairCheckout(
        workflow.projectRoot || hostedSession.cwd,
        continuation,
        workflow.writer,
    );
    const claim = () =>
        repairCompletionOutcome(
            hostedSession,
            claimPendingTaskCompletion(hostedSession, hostedSession.getRootAgentSession()),
        );
    const pending = claim();
    if (pending) return pending;
    const paused = {
        completed: false,
        report: "",
        blockerText: "The Engineer has not reported completion. Continue the repair in this Session.",
    };
    if (dispatched) return paused;

    const resolved = await workflowSegmentHandoffs.resolvePending({
        marker,
        projectRoot: hostedSession.cwd,
        runwieldSessionId: managed.runwieldSessionId,
        expectedPlanName: workflow.planName,
    });
    if (resolved.kind !== "pending")
        throw new Error("message" in resolved ? resolved.message : "The repair segment cannot be resumed.");
    const agentName = agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER;
    await switchActiveAgent(hostedSession, { agentName, cwd });
    await runRootTurn({
        hostedSession,
        agentName,
        userRequest: `${request.userRequest}\n\n${savedRepairReplyInstruction}`,
        dispatchKind: "validation_repair",
        taskId: request.repairGeneration,
        prepareDispatch: request.prepareDispatch,
        recordDispatch: request.recordDispatch,
        onDispatch: () => onDispatch?.(request.repairGeneration),
    });
    return claim() ?? paused;
}

/** External services and reviewer input available to a live validation turn. */
export interface ValidationSessionOptions {
    semanticReviewPort?: SemanticReviewPort;
    reviewerInput?: ReviewerInput;
    supportsValidationRepairHandoff?: boolean;
    onSavedRepairDispatch?: (generation: string) => void;
}

/** Bind validation to a live Session and its external Agent runner. */
export function createValidationSessionPort(
    hostedSession: HostedSession,
    {
        semanticReviewPort,
        reviewerInput,
        supportsValidationRepairHandoff,
        onSavedRepairDispatch,
    }: ValidationSessionOptions = {},
): ValidationSessionPort<LiveValidationInteractionMetadata> {
    const isolatedSessions = semanticReviewPort || SYSTEM_SEMANTIC_REVIEW_PORT;
    const runReviewer = createHostedValidationReviewer(hostedSession, isolatedSessions, reviewerInput);
    const segmentSessionId = hostedSession.getManagedMetadata()?.runwieldSessionId;
    const stopSignal = hostedSession.operationStopSignal;
    return {
        assertLive: () => hostedSession.getManagedOperationCapability?.()?.assertLive(),
        cwd: hostedSession.cwd,
        operationStopSignal: stopSignal,
        setupInteraction: sessionExecutionSetupInteraction(hostedSession),
        metricsSession: hostedSession,
        getActiveWorkflow: () => hostedSession.getActiveExecutionWorkflow?.() || null,
        setActiveWorkflow: (workflow) => hostedSession.setActiveExecutionWorkflow?.(workflow),
        releaseActiveAgent: () => releaseActiveAgent(hostedSession),
        rememberPosition: (planName, position) => rememberValidationPosition(hostedSession, planName, position),
        clearPosition: (planName) => clearValidationPosition(hostedSession, planName),
        getCurrentProgress: () => sessionValidationFeedback.getProgress(hostedSession),
        setCurrentProgress: (progress) => sessionValidationFeedback.setProgress(hostedSession, progress),
        emitStatus: (message, level, progress, messageId) => {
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
            sessionValidationFeedback.emitStatus(hostedSession, message, level, progress, messageId);
            // Footer persistence can catch a save error. Do not return control to phase writes after it.
            hostedSession.getManagedOperationCapability?.()?.assertLive();
        },
        emitAssistantMessage: (agentName, text, options) => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            emitAssistantMessage(hostedSession, agentName, text, options);
            hostedSession.getManagedOperationCapability?.()?.assertLive();
        },
        async requestInteraction(request) {
            if (stopSignal.aborted) return { outcome: "canceled" };
            return await requestValidationInteraction(hostedSession, request);
        },
        registerActiveInteraction: (id, abortController) => hostedSession.addActiveInteraction(id, { abortController }),
        unregisterActiveInteraction: (id) => hostedSession.removeActiveInteraction(id),
        ...(segmentSessionId &&
            supportsValidationRepairHandoff && {
                segmentSessionId,
                hasSavedRepairDispatch: (generation: string) => {
                    const saved = matchingSavedRepairSegment(hostedSession, generation);
                    return !!saved && workflowSegmentHandoffs.wasDispatched(saved.marker);
                },
                runSavedRepairTurn: (request: SavedRepairTurnRequest) =>
                    runSavedRepairTurn(hostedSession, request, onSavedRepairDispatch),
                restoreExecutionAgentAfterRepair: async () => {
                    if (hostedSession.getRootAgentName() !== agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER)
                        return;
                    const workflow = hostedSession.getActiveExecutionWorkflow();
                    await switchActiveAgent(hostedSession, {
                        agentName: executionRoles.planRuntimeAgent(workflow?.executionAgent),
                        cwd: workflow?.executionCwd ?? hostedSession.cwd,
                    });
                },
            }),
        runIndependentRepairTurn: async ({ kind, userRequest, cwd, repairGeneration }) => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            const pending =
                repairGeneration &&
                repairCompletionOutcome(
                    hostedSession,
                    claimPendingValidationRepairCompletion(hostedSession, repairGeneration),
                );
            if (pending) return pending;
            const agentName = isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER;
            return await hostedValidationAgents.repair.run(
                hostedSession,
                { kind, userRequest, cwd, agentName },
                async (turn) => {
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
                    return acceptedRepairOutcome(hostedSession, event, Boolean(repairGeneration));
                },
            );
        },
        continueLastRepairTurn: async (userRequest) => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            return await hostedValidationAgents.repair.continueLast(hostedSession, userRequest, async (turn) => {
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
            if (!hostedSession.getRootAgentSession?.()) {
                hostedSession.rebindProjectRoot(projectRoot);
                return;
            }
            await switchActiveAgent(hostedSession, {
                agentName: agentRegistry.ids.primary.ENGINEER,
                cwd: projectRoot,
                forceRebuild: true,
            });
        },
        runPostVerificationHandoffs: async ({
            planName,
            planId,
            planContent,
            projectRoot,
            pendingPublication,
            recordOnly,
        }) => {
            return await runFeaturePostVerificationHandoffs({
                hostedSession,
                planName,
                planContent,
                projectRoot,
                pendingPublication,
                recordOnly,
                planId,
                runEpicChecklist: (request) =>
                    runIsolatedRequest(hostedSession, isolatedSessions, request, runReviewer),
            });
        },
    };
}

export async function requestValidationInteraction(
    hostedSession: HostedSession,
    request: Parameters<ValidationSessionPort<LiveValidationInteractionMetadata>["requestInteraction"]>[0],
) {
    const { onSurfaceReady, ...meta } = request._meta ?? {};
    const response = await requestHostedSessionInteraction(
        hostedSession,
        {
            ...request,
            prompt: request.prompt ?? request.message ?? "",
            _meta: {
                ...meta,
                onSurfaceReady:
                    onSurfaceReady &&
                    ((surface) => onSurfaceReady(typeof surface === "string" ? { url: surface } : surface)),
            },
        },
        undefined,
        hostedSession.getManagedOperationCapability?.() || null,
    );
    return { ...response, value: typeof response.value === "string" ? response.value : undefined };
}
