import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT, type WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import { preparePlanWorkflow } from "../../plan-store/index.ts";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import {
    emitAssistantMessage,
    requestHostedSessionInteraction,
    type HostedSession,
} from "@runwield/session-runtime/host";
import { runIsolatedAgentSession } from "../session/session.ts";
import { readRequestAttemptEntries } from "@runwield/session-runtime/request-attempts";
import { agentRegistry } from "@runwield/agents";
import { ClaudeCliBackendError } from "../session/backends/claude-cli/failure.ts";
import {
    emitRunWieldSystemStatus,
    getCurrentValidationProgress,
    setCurrentValidationProgress,
} from "./validation-progress.ts";
import { clearValidationPosition, rememberValidationPosition } from "./validation-position.ts";
import { runFeaturePostVerificationHandoffs } from "./validation-helpers.ts";
import { runValidationAgentUntilEvent } from "../session/agent-workflow-step.ts";
import { logValidationFailure } from "./validation-state-errors.ts";

import { recordWorkflowOutcome } from "./outcome-observations.ts";
import { getLockHostname } from "@runwield/resources/locks";
import { makeValidationCheckpoint, renderOpenItems, type ReviewInspection } from "@runwield/workflow/state";
import { recordValidationRepairCompletion } from "./validation-supervisor.ts";
import { createReviewDiffTool } from "./review-diff-tool.ts";
import { createReviewCompletedTool } from "../../tools/review-complete.ts";
import { createQaChecklistGeneratedTool } from "../../tools/qa-checklist-generated.ts";
import { workflowEvents } from "@runwield/workflow/events";
import { releaseActiveAgent, switchActiveAgent } from "../session/agent-switching.ts";
import {
    type AgentTurnOutcome,
    type IndependentRepairTurnRequest,
    type IsolatedAgentSessionOutcome,
    type IsolatedAgentSessionRequest,
    type ValidationReviewData,
} from "@runwield/workflow/host-contract";
import { type ValidationSessionPort } from "./validation-types.ts";
import {
    classifyValidationOperationalError,
    type ProviderErrorKind,
    type ValidationOperation,
    type ValidationOperationalFailure,
} from "@runwield/workflow/decisions";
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
 * This adapter builds executable tools from request data and owns the Pi
 * SessionManager for each reviewer round, including every nudge in that round.
 * Accepted tools carry workflow outcomes. Provider failure metadata is handled
 * separately and can never count as review feedback or repair completion.
 */

/**
 * The options shape the pre-existing isolated-session boundary takes.
 *
 * Kept structurally identical to the shape `runIsolatedAgentSession` in
 * `session.ts` consumes, so injected `semanticReviewPort` fixtures and the system
 * implementation both see exactly what they saw before the split.
 */
export type IsolatedAgentSessionOptions = {
    signal?: AbortSignal;
    hostedSession: HostedSession;
    agentName: string;
    userRequest: string;
    images?: Array<{ base64: string; mimeType: string }>;
    cwd: string;
    resumePreviousRequest?: boolean;
    subAgentDefinition?: {
        id: import("@runwield/agents").SubAgentDefinitionId;
        options?: import("@runwield/agents").LoadSubAgentDefinitionOptions;
    };
    toolNames?: string[];
    customTools?: ToolDefinition[];
    includeEditFallback?: boolean;
    sessionManager?: SessionManager;
    dispatchKind?: import("@runwield/session-runtime/request-attempts").RequestDispatchKind;
    /** Request identity owned by a controller that runs several attempts as one unfinished unit of work. */
    controllerRequestId?: string;
};

export type SemanticReviewPort = {
    runIsolatedAgentSession: (options: IsolatedAgentSessionOptions) => Promise<AgentMessage[]>;
};

export const SYSTEM_SEMANTIC_REVIEW_PORT: SemanticReviewPort = Object.freeze({
    runIsolatedAgentSession,
});

export type ReviewerInput = {
    text: string;
    images: NonNullable<IsolatedAgentSessionOptions["images"]>;
};

type PendingReviewSession = {
    planName: string;
    generation: string;
    key: string;
    manager: SessionManager;
    inspection: ReviewInspection;
};
// Model history is context, not workflow authority. Only an unchanged candidate
// in the same durable validation generation and round may reuse it.
const pendingReviewSessions = new WeakMap<HostedSession, PendingReviewSession>();

export function hasPausedReviewer(hostedSession: HostedSession): boolean {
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

const pendingRepairManagers = new WeakMap<HostedSession, Map<string, SessionManager>>();
type RepairSession = { manager: SessionManager; cwd: string; agentName: string; planName?: string };
const lastRepairSessions = new WeakMap<HostedSession, RepairSession>();

function hasUnfinishedRepairAttempt(manager: SessionManager): boolean {
    const latest = readRequestAttemptEntries(manager).at(-1);
    return Boolean(latest && latest.dispatchKind === "validation_repair" && latest.phase !== "completed");
}

function getPendingRepairManager(hostedSession: HostedSession, cwd: string, userRequest: string): SessionManager {
    let managers = pendingRepairManagers.get(hostedSession);
    if (!managers) {
        managers = new Map();
        pendingRepairManagers.set(hostedSession, managers);
    }
    const key = `${cwd}\u0000${userRequest}`;
    let manager = managers.get(key);
    if (!manager) {
        manager = SessionManager.inMemory(cwd);
        managers.set(key, manager);
    }
    return manager;
}

function clearPendingRepairManager(hostedSession: HostedSession, cwd: string, userRequest: string): void {
    pendingRepairManagers.get(hostedSession)?.delete(`${cwd}\u0000${userRequest}`);
}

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
    return classifyValidationOperationalError({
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

function buildReviewTools(
    hostedSession: HostedSession,
    review: ValidationReviewData,
    ledger?: import("@runwield/plans/controller-state").ReviewLedger,
): ToolDefinition[] {
    const hasRepairScope = review.hasRepairScope ?? (review.requiredScope === "repair" || Boolean(review.repairDiff));
    const diffs = hasRepairScope ? { full: review.fullDiff, repair: review.repairDiff } : { full: review.fullDiff };
    const options = { hostedSession, inspection: review.inspection, ledger };
    return [createReviewDiffTool(diffs, options), createReviewCompletedTool(options)];
}

/**
 * Build the engine's session port over a real HostedSession.
 *
 * `semanticReviewPort` is an optional external Agent-session boundary used by
 * tests. Production uses the system implementation. Every repair session owns an
 * in-memory manager so it cannot inherit or extend the root execution transcript.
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
    reviewerManagers: WeakMap<ReviewInspection, SessionManager>,
    reviewerInput?: ReviewerInput,
): Promise<IsolatedAgentSessionOutcome> {
    if (request.kind === "reviewer") {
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
        const previous = pendingReviewSessions.get(hostedSession);
        const resumed = Boolean(key && previous?.key === key && previous.inspection !== request.review.inspection);
        let manager = reviewerManagers.get(request.review.inspection);
        if (key && previous?.key === key) {
            manager = previous.manager;
            if (resumed) {
                for (const span of previous.inspection.recorded()) {
                    request.review.inspection.record(span.scope, span.path, span.start, span.end);
                }
            }
        }
        if (!manager) manager = SessionManager.inMemory(request.cwd);
        reviewerManagers.set(request.review.inspection, manager);
        if (key && workflow?.validationGeneration) {
            pendingReviewSessions.set(hostedSession, {
                planName: workflow.planName,
                generation: workflow.validationGeneration,
                key,
                manager,
                inspection: request.review.inspection,
            });
        }
        const mode = request.reviewerMode;
        const isIntegration = mode === "integration" || mode === "integration_verify";
        const id = isIntegration ? isolatedAgentIds.INTEGRATION_REVIEWER : isolatedAgentIds.REVIEWER;
        const reviewerMode = isIntegration ? (mode === "integration_verify" ? "verify" : "discovery") : mode;
        const prompt = resumed
            ? `Continue the pending review. Keep prior findings and diff reads. Do not restart.\n${request.review.inspection.feedback() || "Finish the review and call review_complete."}`
            : request.userRequest;
        const result = await runValidationAgentUntilEvent(
            isolatedSessions,
            {
                hostedSession,
                agentName: request.agentName,
                userRequest: reviewerInput?.text ? `${prompt}\n\nUser direction:\n${reviewerInput.text}` : prompt,
                images: reviewerInput?.images,
                cwd: request.cwd,
                subAgentDefinition: { id, options: { reviewerMode } },
                toolNames: [...agentRegistry.isolated.toolCeiling(id)],
                customTools: buildReviewTools(hostedSession, request.review, request.ledger),
                includeEditFallback: false,
                ...(request.controllerRequestId ? { controllerRequestId: request.controllerRequestId } : {}),
                sessionManager: manager,
            },
            "review_complete",
        );
        const { event: reviewEvent, diffEvent, messages } = result;
        const reviewOutcome =
            reviewEvent?.kind === "review_complete"
                ? (reviewEvent.payload as import("@runwield/workflow/events").ReviewCompleteEventPayload)
                : null;
        if (reviewOutcome && key) pendingReviewSessions.delete(hostedSession);
        const providerFailure = reviewOutcome ? undefined : readReviewerProviderFailure(messages);
        if (providerFailure) {
            if (diffEvent) workflowEvents(hostedSession).settle(diffEvent);
            return {
                kind: "reviewer",
                outcome: "operational_failure",
                failure: providerFailure,
            };
        }
        if (reviewEvent) workflowEvents(hostedSession).settle(reviewEvent);
        if (diffEvent) workflowEvents(hostedSession).settle(diffEvent);
        return {
            kind: "reviewer",
            outcome: "completed",
            reviewOutcome,
            usedDiffTool: Boolean(diffEvent) || request.review.inspection.recorded().length > 0,
            trustedOpaqueMcpReview: Boolean(
                reviewEvent?.owningSession &&
                "kind" in reviewEvent.owningSession &&
                reviewEvent.owningSession.kind === "claude-cli",
            ),
        };
    }
    if (request.kind === "manual_qa") {
        const manualQaManager = SessionManager.inMemory(request.cwd);
        const { event: qaEvent } = await runValidationAgentUntilEvent(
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
    const repairManager = request.conversationTurn
        ? SessionManager.inMemory(request.cwd)
        : getPendingRepairManager(hostedSession, request.cwd, request.userRequest);
    if (!request.conversationTurn) await prepareRepairInvocation(hostedSession, request.cwd);
    // An automatic repair is fresh non-generated work, not a continuation of the completed task.
    hostedSession.getManagedOperationCapability?.()?.assertLive();
    hostedSession.backgroundTasks.resumeDelivery();
    const { event, messages } = await runValidationAgentUntilEvent(
        isolatedSessions,
        {
            hostedSession,
            agentName: request.agentName,
            userRequest: request.userRequest,
            dispatchKind: "validation_repair",
            ...(request.images ? { images: request.images } : {}),
            cwd: request.cwd,
            subAgentDefinition: { id: isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER },
            customTools: buildReviewTools(hostedSession, request.review),
            resumePreviousRequest: hasUnfinishedRepairAttempt(repairManager),
            sessionManager: repairManager,
        },
        "task_completed",
    );
    let report: AgentTurnOutcome;
    if (request.conversationTurn) {
        const providerFailure = readReviewerProviderFailure(messages);
        if (providerFailure) {
            return { kind: "feedback_engineer", outcome: "operational_failure", failure: providerFailure };
        }
        if (event?.kind === "task_completed") {
            workflowEvents(hostedSession).settle(event);
            const payload = event.payload as import("@runwield/workflow/events").TaskCompletedEventPayload;
            report = { completed: true, report: payload.message };
        } else {
            const text = messages
                .filter((message) => message.role === "assistant")
                .flatMap((message) => message.content.filter((part) => part.type === "text").map((part) => part.text))
                .join("\n")
                .trim();
            report = { completed: false, report: text, blockerText: text };
        }
    } else {
        report = await acceptedRepairOutcome(hostedSession, event);
    }
    lastRepairSessions.set(hostedSession, {
        manager: repairManager,
        cwd: request.cwd,
        agentName: request.agentName,
        planName: hostedSession.getActiveExecutionWorkflow()?.planName,
    });
    if (report.completed) {
        clearPendingRepairManager(hostedSession, request.cwd, request.userRequest);
    }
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
        await recordValidationRepairCompletion({
            projectRoot: workflow.executionCwd,
            planName: workflow.planName,
            repairGeneration: workflow.validationRepairGeneration,
            report: payload.message,
            session: hostedSession.getManagedMetadata(),
            owner: { pid: process.pid, hostname: getLockHostname() },
        }).catch((error) => {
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
    await preparePlanWorkflow(cwd, workflow.planName);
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
    await recordWorkflowOutcome(cwd, {
        category: "recovery",
        event: "repair_round",
        operationId: repairGeneration,
        roundId: repairGeneration,
        attemptId: workflow.worktreeId,
        planName: workflow.planName,
        round: checkpoint.repairKind === "semantic" ? reviewState?.semanticRound : plan.attrs.validationCiAttempts,
        phase: checkpoint.repairKind === "semantic" ? "semantic" : "mechanical",
        outcome: "ongoing",
        session: hostedSession.getManagedMetadata(),
    });
}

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
): ValidationSessionPort {
    const isolatedSessions = semanticReviewPort || SYSTEM_SEMANTIC_REVIEW_PORT;
    const reviewerManagers = new WeakMap<ReviewInspection, SessionManager>();
    let pendingReviewerInput = reviewerInput;
    return {
        assertLive: () => hostedSession.getManagedOperationCapability?.()?.assertLive(),
        cwd: hostedSession.cwd,
        get metricsSession() {
            return hostedSession.getManagedMetadata();
        },
        getActiveWorkflow: () => hostedSession.getActiveExecutionWorkflow?.() || null,
        setActiveWorkflow: (workflow) => hostedSession.setActiveExecutionWorkflow?.(workflow),
        releaseActiveAgent: () => releaseActiveAgent(hostedSession),
        rememberPosition: (planName, position) => rememberValidationPosition(hostedSession, planName, position),
        clearPosition: (planName) => clearValidationPosition(hostedSession, planName),
        getCurrentProgress: () => getCurrentValidationProgress(hostedSession),
        setCurrentProgress: (progress) => setCurrentValidationProgress(hostedSession, progress),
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
            emitRunWieldSystemStatus(hostedSession, message, level, progress);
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
            const repairManager = getPendingRepairManager(hostedSession, cwd, userRequest);
            if (kind === "validation") {
                await prepareRepairInvocation(hostedSession, cwd);
            } else {
                // Publication owns its saved attempt and Git checkout. It must not
                // manufacture a CI/review checkpoint in that independent clone.
                const workflow = hostedSession.getActiveExecutionWorkflow();
                if (workflow) {
                    hostedSession.setActiveExecutionWorkflow({ ...workflow, validationRepairGeneration: undefined });
                }
            }
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            hostedSession.backgroundTasks.resumeDelivery();
            const { event } = await runValidationAgentUntilEvent(
                isolatedSessions,
                {
                    hostedSession,
                    agentName,
                    userRequest,
                    cwd,
                    dispatchKind: "validation_repair",
                    resumePreviousRequest: hasUnfinishedRepairAttempt(repairManager),
                    subAgentDefinition: { id: isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER },
                    sessionManager: repairManager,
                },
                "task_completed",
            );
            const completion = await acceptedRepairOutcome(hostedSession, event, kind);
            if (kind === "validation") {
                lastRepairSessions.set(hostedSession, {
                    manager: repairManager,
                    cwd,
                    agentName,
                    planName: hostedSession.getActiveExecutionWorkflow()?.planName,
                });
            }
            if (completion.completed) clearPendingRepairManager(hostedSession, cwd, userRequest);
            return completion;
        },
        continueLastRepairTurn: async (userRequest) => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            let repair = lastRepairSessions.get(hostedSession);
            const workflow = hostedSession.getActiveExecutionWorkflow();
            if (repair && repair.planName !== workflow?.planName) repair = undefined;
            let prompt = userRequest;
            if (!repair) {
                const cwd = workflow?.executionCwd || hostedSession.cwd;
                const plan = workflow?.planName ? await checkoutPlanDocuments.open(cwd).load(workflow.planName) : null;
                const review = plan?.attrs.validationCheckpoint?.reviewState;
                prompt = [
                    "Continue the interrupted validation repair in this checkout. Inspect the current files before editing.",
                    plan?.markdown || "",
                    review ? renderOpenItems(review.reviewLedger) : "",
                    review?.lastRepairReport || workflow?.lastRepairReport || "",
                    String(plan?.attrs.failureReason || ""),
                    "User follow-up:",
                    userRequest,
                    "After completing the repair, call task_completed. RunWield will rerun CI.",
                ]
                    .filter(Boolean)
                    .join("\n\n");
                repair = {
                    manager: SessionManager.inMemory(cwd),
                    cwd,
                    agentName: isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER,
                    planName: workflow?.planName,
                };
                lastRepairSessions.set(hostedSession, repair);
            }
            await prepareRepairInvocation(hostedSession, repair.cwd);
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            hostedSession.backgroundTasks.resumeDelivery();
            const { event } = await runValidationAgentUntilEvent(
                isolatedSessions,
                {
                    hostedSession,
                    agentName: repair.agentName,
                    userRequest: prompt,
                    cwd: repair.cwd,
                    dispatchKind: "validation_repair",
                    subAgentDefinition: { id: isolatedAgentIds.REVIEWER_FEEDBACK_ENGINEER },
                    sessionManager: repair.manager,
                },
                "task_completed",
            );
            return acceptedRepairOutcome(hostedSession, event);
        },
        runIsolatedAgentSession: async <K extends IsolatedAgentSessionRequest["kind"]>(
            request: Extract<IsolatedAgentSessionRequest, { kind: K }>,
        ): Promise<Extract<IsolatedAgentSessionOutcome, { kind: K }>> => {
            hostedSession.getManagedOperationCapability?.()?.assertLive();
            try {
                const input = request.kind === "reviewer" ? pendingReviewerInput : undefined;
                if (input) pendingReviewerInput = undefined;
                const outcome = await runIsolatedRequest(
                    hostedSession,
                    isolatedSessions,
                    request,
                    reviewerManagers,
                    input,
                );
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
