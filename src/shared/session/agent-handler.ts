import { openCheckoutWorkflow } from "../workflow/checkout-workflow.ts";
import { parseProjectId } from "@runwield/projects";
/**
 * @module shared/session/agent-handler
 * Workflow-aware handler for the active Agent. It runs one Agent turn, then
 * lets workflow tool outcomes decide whether any follow-up workflow step runs.
 */

import { runRootTurnUntilRootWorkflowEvent } from "./root-workflow-turn.ts";
import { executePlan, resolveExecutionOwner, runSlicerAgent } from "../workflow/workflow.ts";
import { dispatchPostTriage } from "../workflow/orchestrator.ts";
import { systemLocalCIPort } from "../workflow/validation-local-ci.ts";
import { createGitPort } from "../git-port.ts";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "../work-records/mnemoteca-port.ts";
import {
    decidePostExecution,
    decidePostPlanning,
    shouldRunWorkflowValidation,
    summarizeWorkflowDecision,
} from "@runwield/workflow/decisions";
import { recordWorkflowMetric } from "../workflow/metrics.ts";
import {
    runMechanicalValidation,
    SYSTEM_SEMANTIC_REVIEW_PORT,
    type WorkflowValidationResult,
} from "../workflow/validation.ts";
import { runWorkflowValidationToStableBoundary } from "../workflow/validation.ts";
import { switchActiveAgent } from "./agent-switching.ts";
import { agentRegistry } from "@runwield/agents";
import {
    emitHostedSessionRuntimeEvent,
    emitSystemStatus,
    requestHostedSessionInteraction,
} from "@runwield/session-runtime/host";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import {
    acknowledgeTaskCompletion,
    claimPendingTaskCompletion,
    type PendingTaskCompletionClaim,
} from "@runwield/workflow/completion-outbox";
import { type PlanWrittenEventPayload, workflowEvents, type WorkflowToolEvent } from "@runwield/workflow/events";
import { planDocumentsForCheckout } from "../../plan-store/index.ts";
import { resolvePlanExecutionRuntimeAgent } from "../workflow/execution-agent.ts";
import {
    loadPlanActionEvidence,
    readApprovedExecutionEvidence,
    SAVED_APPROVAL_CHANGED,
} from "../workflow/plan-actions.ts";
import { resolveWorkflowPlanLocation } from "../../plan-store/index.ts";
import { isValidationCheckpoint } from "@runwield/plans/controller-state";
import { validationCheckpointCanResume } from "@runwield/workflow/state";
import { hasPausedReviewer } from "../workflow/validation-session-adapter.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TriageOutcome } from "@runwield/tools";
import type { ImageAttachment } from "@runwield/session-runtime/events";

const { primary: primaryAgentIds } = agentRegistry.ids;

type ActiveExecutionWorkflow = import("@runwield/workflow/state").ActiveExecutionWorkflow;
type HostedSession = import("@runwield/session-runtime/host").HostedSession;
type SessionManager = import("@earendil-works/pi-coding-agent").SessionManager;
type TriageMeta = import("@runwield/workflow/state").TriageMeta;
type PlanExecutionResult = import("../workflow/workflow.ts").PlanExecutionResult;
type WorkflowMetric = Parameters<typeof recordWorkflowMetric>[0];

export type SessionContentBlock = {
    type?: string;
    text?: string;
    // JavaScript Session Manager adapters can carry provider-specific content fields.
    [key: string]: unknown;
};

export type SessionMessageLike = {
    role: string;
    content: SessionContentBlock[];
    stopReason?: string;
    errorMessage?: string;
};

export type BashExecutionMessageLike = {
    role: "bashExecution";
    command: string;
    output: string;
    exitCode: number | undefined;
    cancelled: boolean;
    truncated: boolean;
    fullOutputPath?: string;
    timestamp: number;
    excludeFromContext?: boolean;
};

type SessionHeaderLike = {
    timestamp?: string;
};

type SessionManagerExtensions = {
    addMessage?: (message: SessionMessageLike | BashExecutionMessageLike) => void;
    appendMessage?: (message: SessionMessageLike | BashExecutionMessageLike) => string;
    appendCustomMessageEntry?: (role: string, text: string, visible: boolean, persisted?: string) => void;
    getHeader?: () => SessionHeaderLike | null;
};

export type SessionManagerLike = SessionManager & SessionManagerExtensions;

export type AgentTurnCompleteResult = {
    kind: "complete";
};

export type AgentTurnResult = AgentTurnCompleteResult;

export type AgentMessageHandler = (
    userRequest: string,
    images: ImageAttachment[],
    sessionManager: SessionManager,
) => Promise<AgentTurnResult>;

interface AgentHandlerCompleteResult extends AgentTurnCompleteResult {
    validationResult?: WorkflowValidationResult;
    executionToStart?: import("@runwield/session-runtime/services").RuntimeExecutePlanOptions;
}

type AgentHandlerTurnResult = AgentHandlerCompleteResult;

export interface AgentHandlerOptions {
    hostedSession: HostedSession;
    customTools?: ToolDefinition[];
}

export type AgentHandler = (
    userRequest: string,
    images: ImageAttachment[],
    sessionManager: SessionManager,
    signal?: AbortSignal,
) => Promise<AgentHandlerTurnResult>;

/**
 * @param {string} agentName
 * @param {import("@runwield/workflow/state").ActiveExecutionWorkflow} workflow
 * @returns {boolean}
 */
function canCompleteActiveExecutionWorkflow(agentName: string, workflow: ActiveExecutionWorkflow): boolean {
    if (workflow.triageMeta?.classification === "QUICK_FIX") return agentName === primaryAgentIds.ENGINEER;
    return agentName === resolvePlanExecutionRuntimeAgent(workflow.executionAgent);
}

/**
 * @param {string} planName
 * @returns {boolean}
 */
function isMissingPrimaryPlanError(error: Error | string, planName: string): boolean {
    const reason = error instanceof Error ? error.message : String(error);
    return reason === `Plan not found: ${planName}` || reason === `Plan not found in primary checkout: ${planName}`;
}

function refreshedQuickFixWorkflow(workflow: ActiveExecutionWorkflow): ActiveExecutionWorkflow {
    return {
        ...workflow,
        executionStarted: true,
        executionAttemptStartedAtMs: Date.now(),
    };
}

/**
 * Ask the user to restore a newly-created Plan that was stashed out of the
 * primary checkout while its execution worktree was active.
 *
 * @param {import('@runwield/session-runtime/host').HostedSession} hostedSession
 * @param {string} planName
 * @returns {Promise<boolean>}
 */
async function requestMissingPrimaryPlanRetry(hostedSession: HostedSession, planName: string): Promise<boolean> {
    const planPath = `docs/plans/${planName}.md`;
    const message = `The Plan file "${planPath}" is missing from the main checkout. Restore it in the main checkout, then come back and pick Retry.`;
    emitSystemStatus(hostedSession, message, { level: "warning", header: "RunWield" });
    const response = await requestHostedSessionInteraction(
        hostedSession,
        {
            type: RuntimeInteractionTypes.SELECT,
            prompt: message,
            options: [
                { value: "retry", label: "Retry" },
                { value: "stop", label: "Stop" },
            ],
        },
        undefined,
        hostedSession.getManagedOperationCapability?.() || null,
    );
    return response.outcome === "selected" && response.value === "retry";
}

/**
 * Create an onMessage handler for the active Agent.
 *
 * The returned function produces the typed turn result consumed by
 * `SessionRuntime` prompt handling.
 *
 * After the Agent finishes, the handler checks the message stream for workflow
 * Custom Tool outcomes. The tool outcome, not the Agent name, decides whether
 * RunWield starts Triage dispatch, Plan execution, or Workflow Validation.
 *
 * The only options are the HostedSession it owns and any custom tools already
 * installed in that root session. Workflow machinery is always RunWield's real
 * implementation; tests control model output through the provider boundary.
 */
export function createAgentHandler(agentName: string, options: AgentHandlerOptions): AgentHandler {
    if (!options?.hostedSession) throw new Error("createAgentHandler: hostedSession is required");
    const { hostedSession, customTools } = options;

    return async (userRequest, images, sessionManager, signal) => {
        const projectRoot = hostedSession.cwd;
        function recordWorkflowMetricImpl(metric: WorkflowMetric) {
            return recordWorkflowMetric(metric, projectRoot);
        }

        // Interactive handlers must match the live root. A mismatched handler
        // would make the UI's active agent label and the callable tool set
        // diverge, so fail before any model turn can run.
        const rootAgentName = hostedSession.getRootAgentName();
        if (!rootAgentName) {
            throw new Error(`createAgentHandler: active handler "${agentName}" has no root Agent`);
        }
        if (rootAgentName && rootAgentName !== agentName) {
            throw new Error(
                `createAgentHandler: active handler "${agentName}" does not match root agent "${rootAgentName}"`,
            );
        }
        const rootAgentSession = hostedSession.getRootAgentSession();
        let agentStoppedAttentionRequested = false;
        const requestAgentStoppedAttention = () => {
            if (agentStoppedAttentionRequested) return;
            if (hostedSession.consumeSuppressedAgentStoppedAttention()) return;
            agentStoppedAttentionRequested = true;
            emitHostedSessionRuntimeEvent(hostedSession, {
                type: RuntimeEventTypes.ATTENTION_REQUESTED,
                reason: "agentStopped",
                agentName: hostedSession.getRootAgentName() || agentName,
            });
        };

        let taskCompletion: PendingTaskCompletionClaim | null = claimPendingTaskCompletion(
            hostedSession,
            rootAgentSession,
        );
        if (taskCompletion?.workflow && !hostedSession.getActiveExecutionWorkflow()) {
            hostedSession.setActiveExecutionWorkflow({ ...taskCompletion.workflow });
        }
        let rootWorkflowEvent: WorkflowToolEvent | null = null;
        const resumeCommand = /^(continue|resume|retry)[.!]?$/i.test(userRequest.trim());
        const pausedReviewer = hasPausedReviewer(hostedSession);
        if (!taskCompletion && (resumeCommand || pausedReviewer)) {
            const workflow = hostedSession.getActiveExecutionWorkflow();
            if (workflow?.planName && workflow.triageMeta.classification !== "QUICK_FIX") {
                const location = await resolveWorkflowPlanLocation(projectRoot, workflow.planName);
                const plan = location.plan;
                const checkpoint = plan?.attrs.validationCheckpoint;
                const resumeReviewer =
                    pausedReviewer &&
                    checkpoint?.nextPhase === "semantic" &&
                    checkpoint.generation === workflow.validationGeneration;
                if (
                    (resumeCommand || resumeReviewer) &&
                    plan &&
                    checkpoint &&
                    isValidationCheckpoint(checkpoint) &&
                    checkpoint.state === "paused" &&
                    (!checkpoint.repairGeneration || checkpoint.repairCompletedOperationId) &&
                    validationCheckpointCanResume(
                        checkpoint,
                        plan.attrs.worktreeId || "in-place",
                        plan.attrs.status,
                        plan.attrs.validationPhase,
                    )
                ) {
                    const validationResult = await runWorkflowValidationToStableBoundary({
                        hostedSession,
                        planName: workflow.planName,
                        planContent: plan.markdown,
                        triageMeta: plan.attrs,
                        sessionManager,
                        finalAgentName: agentName,
                        git: createGitPort(),
                        localCI: systemLocalCIPort,
                        workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                        semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                        supportsSemanticRepairHandoff: true,
                        ...(resumeReviewer
                            ? { reviewerInput: { text: resumeCommand ? "" : userRequest, images } }
                            : {}),
                        trigger: "session_resume",
                    });
                    requestAgentStoppedAttention();
                    return { kind: "complete", validationResult };
                }
            }
        }
        if (!taskCompletion) {
            const rootTurnResult = await runRootTurnUntilRootWorkflowEvent({
                hostedSession,
                agentName,
                userRequest,
                images,
                customTools,
                rootAgentSession,
                signal,
            });
            rootWorkflowEvent = rootTurnResult.event;
        }
        const completeWorkflowTransition = () => {
            const transitionId = hostedSession.getAgentTransitionId?.();
            if (transitionId) hostedSession.completeAgentTransition(transitionId);
        };
        const runDuringWorkflowTransition = async <T>(operation: () => Promise<T>): Promise<T> => {
            try {
                return await operation();
            } catch (error) {
                completeWorkflowTransition();
                throw error;
            }
        };

        const triageEvent = rootWorkflowEvent?.kind === "triage_report" ? rootWorkflowEvent : null;
        if (triageEvent?.kind === "triage_report") {
            try {
                const triage = triageEvent.payload as TriageOutcome;
                const validationResult = await dispatchPostTriage({
                    hostedSession,
                    triage,
                    userRequest,
                    images,
                    sessionManager,
                    localCI: systemLocalCIPort,
                    signal,
                });
                if (validationResult?.kind === "approved_execution") {
                    return { kind: "complete", executionToStart: validationResult.executionToStart };
                }
                if (validationResult) return { kind: "complete", validationResult };
                return { kind: "complete" };
            } finally {
                try {
                    workflowEvents(hostedSession).settle(triageEvent);
                } finally {
                    completeWorkflowTransition();
                }
            }
        }

        // If plan_written publishes an accepted event, dispatch from that event.
        // Tool-result transcript messages are display and audit data only.
        const planEvent = rootWorkflowEvent?.kind === "plan_written" ? rootWorkflowEvent : null;
        const outcome = planEvent?.kind === "plan_written" ? (planEvent.payload as PlanWrittenEventPayload) : null;
        const planningDecision = decidePostPlanning(outcome, {
            planningAgentName: agentName,
            fallbackTriageMeta: {},
        });
        await runDuringWorkflowTransition(() =>
            recordWorkflowMetricImpl({
                category: "planning",
                event: "decision",
                agentName,
                planName:
                    typeof planningDecision.payload.planName === "string"
                        ? planningDecision.payload.planName
                        : undefined,
                details: summarizeWorkflowDecision(planningDecision),
            }),
        );
        if (planEvent) {
            try {
                workflowEvents(hostedSession).settle(planEvent);
            } catch (error) {
                completeWorkflowTransition();
                throw error;
            }
        }
        if (signal?.aborted) {
            completeWorkflowTransition();
            signal.throwIfAborted();
        }
        if (planningDecision.kind === "start_slicer") {
            const planName =
                typeof planningDecision.payload.planName === "string" ? planningDecision.payload.planName : "";
            const triageMeta = (planningDecision.payload.triageMeta || {}) as TriageMeta;
            const reviewFeedback =
                typeof planningDecision.payload.reviewFeedback === "string"
                    ? planningDecision.payload.reviewFeedback
                    : undefined;
            const reviewImages = (
                Array.isArray(planningDecision.payload.reviewImages) ? planningDecision.payload.reviewImages : undefined
            ) as ImageAttachment[] | undefined;
            signal?.throwIfAborted();
            const slicerResult = await runDuringWorkflowTransition(() =>
                runSlicerAgent({
                    planName,
                    triageMeta,
                    reviewFeedback,
                    reviewImages,
                    decompositionApproval: planningDecision.payload.decompositionApproval,
                    hostedSession,
                    sessionManager,
                }),
            );
            completeWorkflowTransition();
            await recordWorkflowMetricImpl({
                category: "planning",
                event: "active_agent_transition",
                agentName: slicerResult.ok ? primaryAgentIds.SLICER : agentName,
                planName,
                details: {
                    transition: slicerResult.ok ? "start_slicer" : "slicer_start_failed",
                    decisionKind: planningDecision.kind,
                },
            });
            completeWorkflowTransition();
            requestAgentStoppedAttention();
            return { kind: "complete" };
        }
        if (planningDecision.kind === "execute_plan") {
            await runDuringWorkflowTransition(() =>
                recordWorkflowMetricImpl({
                    category: "planning",
                    event: "active_agent_transition",
                    agentName,
                    planName:
                        typeof planningDecision.payload.planName === "string"
                            ? planningDecision.payload.planName
                            : undefined,
                    details: { transition: "execute_plan", decisionKind: planningDecision.kind },
                }),
            );
            const planName =
                typeof planningDecision.payload.planName === "string" ? planningDecision.payload.planName : "";
            const triageMeta = (planningDecision.payload.triageMeta || {}) as TriageMeta;
            const reviewFeedback =
                typeof planningDecision.payload.reviewFeedback === "string"
                    ? planningDecision.payload.reviewFeedback
                    : undefined;
            const reviewImages = (
                Array.isArray(planningDecision.payload.reviewImages) ? planningDecision.payload.reviewImages : undefined
            ) as ImageAttachment[] | undefined;
            if (signal?.aborted) {
                completeWorkflowTransition();
                signal.throwIfAborted();
            }
            const approval = planningDecision.payload.approval;
            const approvalEvidence = approval && (await readApprovedExecutionEvidence(projectRoot, planName, approval));
            if (approval && !approvalEvidence) {
                emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                completeWorkflowTransition();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            if (hostedSession.getManagedMetadata?.()) {
                return await runDuringWorkflowTransition(async (): Promise<AgentHandlerTurnResult> => {
                    const evidence = approvalEvidence
                        ? { kind: "success" as const, evidence: approvalEvidence }
                        : await loadPlanActionEvidence(projectRoot, triageMeta.planId || "");
                    signal?.throwIfAborted();
                    if (evidence.kind !== "success") throw new Error(evidence.message);
                    completeWorkflowTransition();
                    return {
                        kind: "complete",
                        executionToStart: {
                            planName,
                            triageMeta,
                            reviewFeedback,
                            reviewImages,
                            approvalEvidence: evidence.evidence,
                        },
                    };
                });
            }
            let executionResult: PlanExecutionResult;
            try {
                executionResult = await executePlan({
                    planName,
                    triageMeta,
                    approvalEvidence,
                    sessionManager,
                    hostedSession,
                    reviewFeedback,
                    reviewImages,
                });
            } catch (error) {
                completeWorkflowTransition();
                const reason = error instanceof Error ? error.message : String(error);
                const executionOwner = resolvePlanExecutionRuntimeAgent(
                    hostedSession.getActiveExecutionWorkflow()?.executionAgent || resolveExecutionOwner(triageMeta),
                );
                emitSystemStatus(
                    hostedSession,
                    `Plan execution failed: ${reason}. ${agentRegistry.displayName(
                        executionOwner,
                        projectRoot,
                    )} may need manual intervention.`,
                    { level: "error", header: "RunWield" },
                );
                await switchActiveAgent(hostedSession, { agentName: executionOwner });
                completeWorkflowTransition();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            completeWorkflowTransition();

            let planContent = "";
            let validationTriageMeta = triageMeta;
            try {
                const validationRoot = executionResult.executionContext?.executionCwd || projectRoot;
                const executionPlan = await planDocumentsForCheckout(validationRoot).load(planName);
                planContent = executionPlan?.markdown || executionPlan?.body || "";
                if (executionPlan?.attrs) {
                    validationTriageMeta = { ...triageMeta, ...executionPlan.attrs };
                }
            } catch {
                try {
                    planContent = (await planDocumentsForCheckout(projectRoot).load(planName))?.markdown || "";
                } catch {
                    // The owner could not supply the Plan; do not substitute a checkout copy.
                }
            }

            const activeWorkflowAfterExecution = hostedSession.getActiveExecutionWorkflow();
            const executionCanceledBeforeStart = executionResult?.canceled && !activeWorkflowAfterExecution;
            const executionOwner = executionCanceledBeforeStart
                ? agentName
                : resolvePlanExecutionRuntimeAgent(
                      activeWorkflowAfterExecution?.executionAgent || resolveExecutionOwner(triageMeta),
                  );
            const executionDecision = decidePostExecution(executionResult, {
                planName,
                triageMeta,
                executionAgentName: executionOwner,
            });
            await recordWorkflowMetricImpl({
                category: "execution",
                event: "decision",
                agentName: executionOwner,
                planName,
                details: summarizeWorkflowDecision(executionDecision),
            });

            if (executionDecision.kind === "complete_session") {
                if (typeof executionDecision.payload.message === "string" && executionDecision.payload.message) {
                    emitSystemStatus(hostedSession, executionDecision.payload.message, { header: "RunWield" });
                }
                requestAgentStoppedAttention();
            } else if (executionDecision.kind === "run_validation") {
                await recordWorkflowMetricImpl({
                    category: "execution",
                    event: "active_agent_transition",
                    agentName: executionOwner,
                    planName,
                    details: { transition: "run_validation", decisionKind: executionDecision.kind },
                });
                const validationResult = await runWorkflowValidationToStableBoundary({
                    hostedSession,
                    planName,
                    planContent,
                    triageMeta: validationTriageMeta,
                    sessionManager,
                    executionContext: executionResult.executionContext,
                    finalAgentName: agentName,
                    git: createGitPort(),
                    localCI: systemLocalCIPort,
                    workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                    semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                    supportsSemanticRepairHandoff: true,
                });
                completeWorkflowTransition();
                requestAgentStoppedAttention();
                return { kind: "complete", validationResult };
            } else if (executionDecision.kind === "stay_with_agent") {
                if (executionCanceledBeforeStart) {
                    completeWorkflowTransition();
                    requestAgentStoppedAttention();
                    return { kind: "complete" };
                }
                const nextAgentName =
                    typeof executionDecision.payload.agentName === "string"
                        ? executionDecision.payload.agentName
                        : primaryAgentIds.ENGINEER;
                await recordWorkflowMetricImpl({
                    category: "execution",
                    event: "active_agent_transition",
                    agentName: nextAgentName,
                    planName,
                    details: { transition: "stay_with_agent", decisionKind: executionDecision.kind },
                });
                await switchActiveAgent(hostedSession, { agentName: nextAgentName });
                requestAgentStoppedAttention();
            } else {
                // halt — stay with the execution owner for manual recovery
                const reason = executionDecision.payload?.reason || "unknown";
                await recordWorkflowMetricImpl({
                    category: "execution",
                    event: "active_agent_transition",
                    agentName: executionOwner,
                    planName,
                    details: {
                        transition: executionDecision.kind === "halt" ? "halt" : "stay_with_agent",
                        decisionKind: executionDecision.kind,
                        hasReason: Boolean(reason),
                    },
                });
                emitSystemStatus(
                    hostedSession,
                    `Execution stopped: ${reason}. Staying with ${executionOwner} for manual intervention.`,
                    { level: "error", header: "RunWield" },
                );
                await switchActiveAgent(hostedSession, { agentName: executionOwner });
                requestAgentStoppedAttention();
            }
            completeWorkflowTransition();
            return { kind: "complete" };
        }

        if (planningDecision.kind === "stay_with_agent" || planningDecision.kind === "save_plan") {
            await recordWorkflowMetricImpl({
                category: "planning",
                event: "active_agent_transition",
                agentName,
                details: { transition: "stay_with_agent", decisionKind: planningDecision.kind },
            });
        } else if (planningDecision.kind === "halt") {
            await recordWorkflowMetricImpl({
                category: "planning",
                event: "active_agent_transition",
                agentName,
                details: { transition: "halt", decisionKind: planningDecision.kind },
            });
        }

        if (outcome) {
            completeWorkflowTransition();
            return { kind: "complete" };
        }

        // If the agent declared they finished an assigned workflow task, consume the session-scoped
        // completion record produced by task_completed rather than inferring completion from the
        // root turn's message window. Steering and isolated sessions can both write outside this
        // handler's returned message slice, so the owning root session is the source of truth.
        taskCompletion ||= claimPendingTaskCompletion(hostedSession, rootAgentSession);
        if (taskCompletion) {
            const acceptedCompletion = taskCompletion;
            const acknowledgeCompletion = () => acknowledgeTaskCompletion(hostedSession, acceptedCompletion);
            const workflow = hostedSession.getActiveExecutionWorkflow();
            if (workflow?.executionStarted === false) {
                acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            if (workflow?.pairPauseReason || workflow?.pairStopRequested) {
                acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            if (workflow && !canCompleteActiveExecutionWorkflow(agentName, workflow)) {
                acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }

            if (workflow?.triageMeta?.classification === "QUICK_FIX") {
                hostedSession.clearActiveExecutionWorkflow();
                await runMechanicalValidation(
                    {
                        hostedSession,
                        sessionManager,
                        cwd: workflow.executionCwd || projectRoot,
                        manualQaName: workflow.manualQaName,
                        manualQaContext: workflow.manualQaContext,
                    },
                    systemLocalCIPort,
                );
                acknowledgeCompletion();
                hostedSession.setActiveExecutionWorkflow(refreshedQuickFixWorkflow(workflow));
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }

            if (workflow && !shouldRunWorkflowValidation(workflow.triageMeta)) {
                hostedSession.clearActiveExecutionWorkflow();
                acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }

            if (workflow) {
                if (workflow.planName && workflow.planName !== "quick-fix") {
                    if (!workflow.validationContinuation) {
                        while (true) {
                            try {
                                const planWorkflow = await openCheckoutWorkflow({
                                    cwd: projectRoot,
                                    planName: workflow.planName,
                                    planId: workflow.triageMeta.planId,
                                    projectId: parseProjectId(hostedSession.getManagedMetadata?.()?.projectId),
                                });
                                const attempt = await planWorkflow.resumeAttempt({
                                    attemptId: workflow.packageAttemptId || workflow.worktreeId,
                                    hostedSession,
                                });
                                await attempt.acceptCompletion({ executionReport: acceptedCompletion.report });
                                break;
                            } catch (error) {
                                const failure = error instanceof Error ? error : String(error);
                                if (isMissingPrimaryPlanError(failure, workflow.planName)) {
                                    const retry = await requestMissingPrimaryPlanRetry(
                                        hostedSession,
                                        workflow.planName,
                                    );
                                    if (retry) continue;
                                } else {
                                    const reason = error instanceof Error ? error.message : String(error);
                                    emitSystemStatus(
                                        hostedSession,
                                        `Workflow halted before validation because the implementation checkpoint failed: ${reason}`,
                                        { level: "error", header: "RunWield" },
                                    );
                                }
                                requestAgentStoppedAttention();
                                return { kind: "complete" };
                            }
                        }
                    }
                }

                let planContent = "";
                let validationTriageMeta = workflow.triageMeta;
                if (workflow.planName && workflow.planName !== "quick-fix") {
                    try {
                        const validationRoot = workflow.executionCwd || projectRoot;
                        const executionPlan = await planDocumentsForCheckout(validationRoot).load(workflow.planName);
                        planContent = executionPlan?.markdown || executionPlan?.body || "";
                        if (executionPlan?.attrs) {
                            validationTriageMeta = { ...workflow.triageMeta, ...executionPlan.attrs };
                        }
                    } catch {
                        // Ignore
                    }
                }

                const validationResult = await runWorkflowValidationToStableBoundary({
                    hostedSession,
                    planName: workflow.planName,
                    planContent,
                    triageMeta: validationTriageMeta,
                    sessionManager,
                    finalAgentName: agentName,
                    git: createGitPort(),
                    localCI: systemLocalCIPort,
                    workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                    semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                    supportsSemanticRepairHandoff: true,
                    ...(acceptedCompletion.completionId ? { taskCompletionId: acceptedCompletion.completionId } : {}),
                });
                if (!validationResult?.retainTaskCompletionClaim) acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete", validationResult };
            } else {
                acknowledgeCompletion();
            }
        }

        requestAgentStoppedAttention();
        return { kind: "complete" };
    };
}
