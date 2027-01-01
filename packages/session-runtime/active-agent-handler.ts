import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { planTriage } from "@runwield/workflow/state";
import { planActionEvidenceMismatch } from "@runwield/workflow/plan-actions";
import { runSlicerAgent } from "@runwield/session-runtime/slicer";
import { SavedExecutionOriginError, WorkflowAttemptChangedError } from "@runwield/workflow";
import { readRetainedExecutionAssociation } from "@runwield/session-runtime/transcript";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { readSavedRepairSegment } from "./execution-workflow-recovery.ts";
import { compareWorkflowAttempts } from "@runwield/workflow/events";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { parseProjectId } from "@runwield/projects";
/**
 * @module shared/session/agent-handler
 * Workflow-aware handler for the active Agent. It runs one Agent turn, then
 * lets workflow tool outcomes decide whether any follow-up workflow step runs.
 */

import { runRootTurnUntilRootWorkflowEvent } from "./root-workflow-turn.ts";
import { executePlan } from "./interactive-execution.ts";
import { runPlanningAgent } from "./interactive-planning.ts";
import { dispatchPostTriage } from "./interactive-routing.ts";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { projectGit } from "@runwield/projects";
import {
    executionRoles,
    decidePostExecution,
    decidePostPlanning,
    shouldRunWorkflowValidation,
    summarizeWorkflowDecision,
} from "@runwield/workflow/decisions";
import { workflowMetrics, type WorkflowMetricV1Input } from "@runwield/workflow/metrics";
import { SYSTEM_SEMANTIC_REVIEW_PORT } from "@runwield/session-runtime/validation-reviewer";
import { runMechanicalValidation, skipQuickFixMechanicalValidation } from "./interactive-validation.ts";
import { runWorkflowValidationToStableBoundary } from "./interactive-validation.ts";
import { switchActiveAgent } from "./active-agent.ts";
import { isPlanningAgent, withPlanningTurnCheckout } from "./planning-checkout.ts";
import { agentRegistry } from "@runwield/agents";
import {
    emitHostedSessionRuntimeEvent,
    emitSystemStatus,
    requestHostedSessionInteraction,
    type AgentHandler,
    type AgentTurnResult,
    type HostedSession,
} from "@runwield/session-runtime/host";
import { hostedValidationAgents } from "@runwield/session-runtime/validation-feedback";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import {
    acknowledgeTaskCompletion,
    claimPendingTaskCompletion,
    listPendingTaskCompletions,
    releaseTaskCompletion,
    type PendingTaskCompletionClaim,
} from "@runwield/workflow/completion-outbox";
import { type PlanReviewEventPayload, workflowEvents, type WorkflowToolEvent } from "@runwield/workflow/events";

import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";

import { isPlanExecutionWorkflow, rearmQuickFixExecution } from "@runwield/workflow/state";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TriageOutcome } from "@runwield/tools";
import type { ImageAttachment } from "@runwield/session-runtime/events";

async function readPlan(cwd: string, id: string) {
    const project = projects.inspect(cwd);
    if (!project) throw new Error("The saved Project is unavailable.");
    const plan = await openPlanStore(project).plans.get(id);
    if (plan.archived) throw new Error("Restore the Plan before continuing.");
    return plan;
}
const SAVED_APPROVAL_CHANGED = "The saved Plan changed. Review the current Plan before starting.";
const { primary: primaryAgentIds } = agentRegistry.ids;
const SAVED_EXECUTION_ORIGIN_REQUIRED =
    "The saved report cannot be matched to its original execution. Open the current Plan and prepare new execution evidence.";

type ActiveExecutionWorkflow = import("@runwield/workflow/state").ActiveExecutionWorkflow;
type TriageMeta = import("@runwield/workflow/state").TriageMeta;
type PlanExecutionResult = import("./interactive-execution.ts").PlanExecutionResult;
type WorkflowMetric = WorkflowMetricV1Input;

/** Inputs for the live root Agent handler. */
export interface AgentHandlerOptions {
    hostedSession: HostedSession;
    customTools?: ToolDefinition[];
}

/**
 * @param {string} agentName
 * @param {import("@runwield/workflow/state").ActiveExecutionWorkflow} workflow
 * @returns {boolean}
 */
function canCompleteActiveExecutionWorkflow(agentName: string, workflow: ActiveExecutionWorkflow): boolean {
    return (
        agentName === executionRoles.activeRuntimeAgent(workflow) ||
        (agentName === agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER &&
            workflow.validationContinuation === true &&
            Boolean(workflow.validationRepairGeneration))
    );
}

/**
 * @param {string} planName
 * @returns {boolean}
 */
function isMissingPrimaryPlanError(error: Error | string, planName: string): boolean {
    const reason = error instanceof Error ? error.message : String(error);
    return reason === `Plan not found: ${planName}` || reason === `Plan not found in primary checkout: ${planName}`;
}

function reportResumeErrorMessage(error: Error | string): string {
    if (error instanceof SavedExecutionOriginError || error instanceof WorkflowAttemptChangedError)
        return SAVED_EXECUTION_ORIGIN_REQUIRED;
    const detail = error instanceof Error ? error.message : String(error);
    return `The saved report is pending. ${detail} Retry to verify the original attempt.`;
}

function sameSavedPlan(recorded: ActiveExecutionWorkflow, active: ActiveExecutionWorkflow): boolean {
    return recorded.triageMeta.planId && active.triageMeta.planId
        ? recorded.triageMeta.planId === active.triageMeta.planId
        : recorded.planName === active.planName;
}

async function resumeReportedPlanAttempt(
    hostedSession: HostedSession,
    projectRoot: string,
    saved: ActiveExecutionWorkflow,
) {
    const plan = await openCheckoutWorkflow({
        cwd: saved.projectRoot || projectRoot,
        planName: saved.planName,
        planId: saved.triageMeta.planId,
        projectId: parseProjectId(hostedSession.getManagedMetadata?.()?.projectId),
    });
    const approval = readRetainedExecutionAssociation(
        hostedSession.getRootSessionManager(),
        saved,
        hostedSession.getManagedMetadata()?.runwieldSessionId,
    );
    return await plan.resumeSavedAttempt({
        workflow: saved,
        reviewOperationId: approval?.reviewOperationId,
        reviewAttemptId: approval?.reviewAttemptId,
        hostedSession,
    });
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
            return workflowMetrics.recording.record(metric, projectRoot);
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

        const resumeCommand = /^(continue|resume|retry)[.!]?$/i.test(userRequest.trim());
        let taskCompletion: PendingTaskCompletionClaim | null = claimPendingTaskCompletion(
            hostedSession,
            rootAgentSession,
        );
        const activeAtResume = hostedSession.getActiveExecutionWorkflow();
        if (
            resumeCommand &&
            !taskCompletion &&
            activeAtResume &&
            activeAtResume.executionStarted !== false &&
            isPlanExecutionWorkflow(activeAtResume) &&
            listPendingTaskCompletions(hostedSession).some(
                ({ workflow }) =>
                    workflow &&
                    isPlanExecutionWorkflow(workflow) &&
                    sameSavedPlan(workflow, activeAtResume) &&
                    workflow.validationRepairGeneration === activeAtResume.validationRepairGeneration,
            )
        ) {
            emitSystemStatus(hostedSession, SAVED_EXECUTION_ORIGIN_REQUIRED, { level: "error", header: "RunWield" });
            requestAgentStoppedAttention();
            return { kind: "complete" };
        }
        if (taskCompletion?.workflow && !activeAtResume) {
            const saved = taskCompletion.workflow;
            if (!isPlanExecutionWorkflow(saved)) {
                hostedSession.setActiveExecutionWorkflow({ ...saved });
            } else {
                try {
                    await resumeReportedPlanAttempt(hostedSession, projectRoot, saved);
                    hostedSession.setActiveExecutionWorkflow({ ...saved });
                } catch (error) {
                    // Do not make an unverified saved report the Session's active execution.
                    releaseTaskCompletion(hostedSession, taskCompletion);
                    if (resumeCommand) {
                        emitSystemStatus(
                            hostedSession,
                            reportResumeErrorMessage(error instanceof Error ? error : String(error)),
                            {
                                level: "error",
                                header: "RunWield",
                            },
                        );
                        requestAgentStoppedAttention();
                        return { kind: "complete" };
                    }
                    taskCompletion = null;
                }
            }
        }
        let rootWorkflowEvent: WorkflowToolEvent | null = null;
        const pausedReviewer = hostedValidationAgents.reviewer.isPaused(hostedSession);
        if (
            !taskCompletion &&
            (resumeCommand || pausedReviewer || agentName === primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER)
        ) {
            const workflow = hostedSession.getActiveExecutionWorkflow();
            if (
                workflow?.planName &&
                (workflow.triageMeta.classification !== "QUICK_FIX" || workflow.validationRepairGeneration)
            ) {
                const plan = await readPlan(projectRoot, workflow.triageMeta.planId ?? workflow.planName);
                const checkpoint = readValidationCheckpoint(plan);
                const resumeReviewer =
                    pausedReviewer &&
                    checkpoint?.step === "review" &&
                    checkpoint.generation === workflow.validationGeneration;
                const savedRepair = readSavedRepairSegment(hostedSession);
                const matchingRepair =
                    savedRepair && workflowSegmentHandoffs.matchesPendingRepair(checkpoint, savedRepair.repair);
                const repairAlreadyDispatched =
                    matchingRepair && workflowSegmentHandoffs.wasDispatched(savedRepair.marker);
                if (
                    checkpoint &&
                    checkpoint.attemptId === workflow.executionId &&
                    (resumeReviewer || ((resumeCommand || matchingRepair) && !repairAlreadyDispatched))
                ) {
                    const validationResult = await runWorkflowValidationToStableBoundary({
                        hostedSession,
                        planName: workflow.planName,
                        planContent: plan.body,
                        triageMeta: planTriage(plan, workflow.triageMeta),
                        sessionManager,
                        finalAgentName: agentName,
                        git: projectGit,
                        localCI: sessionMechanicalValidation,
                        semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                        supportsValidationRepairHandoff: true,
                        ...(resumeReviewer
                            ? { reviewerInput: { text: resumeCommand ? "" : userRequest, images } }
                            : {}),
                    });
                    requestAgentStoppedAttention();
                    return { kind: "complete", validationResult };
                }
            }
        }
        if (!taskCompletion) {
            // The first planning turn selects the checkout; later turns and new runtimes find it again.
            const planningPlanId = hostedSession.getWorkflowContext()?.planId;
            const projectId = hostedSession.getManagedMetadata()?.projectId;
            const selectedDraft =
                planningPlanId && projectId && hostedSession.getPlanningWriter(projectId, planningPlanId);
            if (isPlanningAgent(agentName)) {
                await withPlanningTurnCheckout(
                    hostedSession,
                    agentName,
                    selectedDraft ? planningPlanId : undefined,
                    async (cwd) => {
                        const rootCwd = hostedSession.rootAgentState.readSelection()?.cwd ?? hostedSession.cwd;
                        if (cwd && cwd !== rootCwd)
                            await switchActiveAgent(hostedSession, { agentName, cwd, customTools });
                    },
                );
            }
            const rootTurnResult = await runRootTurnUntilRootWorkflowEvent({
                hostedSession,
                agentName,
                userRequest,
                images,
                customTools,
                rootAgentSession: hostedSession.getRootAgentSession() ?? rootAgentSession,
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
                    localCI: sessionMechanicalValidation,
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

        // If review publishes an accepted event, dispatch from that event.
        // Tool-result transcript messages are display and audit data only.
        const planEvent = rootWorkflowEvent?.kind === "plan_review" ? rootWorkflowEvent : null;
        const reviewOutcome = planEvent?.kind === "plan_review" ? (planEvent.payload as PlanReviewEventPayload) : null;
        if (planEvent) {
            try {
                workflowEvents(hostedSession).settle(planEvent);
            } catch (error) {
                completeWorkflowTransition();
                throw error;
            }
        }
        const handoff =
            reviewOutcome?.outcome === "product_accepted_continue" ? reviewOutcome.productHandoff : undefined;
        const planningAgentName = handoff?.destination ?? agentName;
        const outcome = handoff
            ? await runDuringWorkflowTransition(() =>
                  runPlanningAgent({
                      agentName: handoff.destination,
                      initialRequest: handoff.initialRequest,
                      planName: handoff.planName,
                      triageMeta: reviewOutcome?.triageMeta,
                      images: reviewOutcome?.images,
                      intent: "resume",
                      hostedSession,
                      sessionManager,
                      signal,
                  }),
              )
            : reviewOutcome;
        const planningDecision = decidePostPlanning(outcome, {
            planningAgentName,
            fallbackTriageMeta: {},
        });
        await runDuringWorkflowTransition(() =>
            recordWorkflowMetricImpl({
                category: "planning",
                event: "decision",
                agentName: planningAgentName,
                planName:
                    typeof planningDecision.payload.planName === "string"
                        ? planningDecision.payload.planName
                        : undefined,
                details: summarizeWorkflowDecision(planningDecision),
            }),
        );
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
            const observed = approval && (await loadPlanActionEvidence(projectRoot, approval.planId));
            const approvalEvidence =
                approval && observed?.kind === "success" && !planActionEvidenceMismatch(observed.evidence, approval)
                    ? approval
                    : undefined;
            if (approval && !approvalEvidence) {
                emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                completeWorkflowTransition();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            if (hostedSession.getManagedMetadata?.()) {
                return await runDuringWorkflowTransition(async (): Promise<AgentTurnResult> => {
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
                const executionOwner = executionRoles.planRuntimeAgent(
                    hostedSession.getActiveExecutionWorkflow()?.executionAgent ||
                        executionRoles.planPolicyOwner(triageMeta),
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

            const executionPlan = await readPlan(projectRoot, triageMeta.planId ?? planName);
            const planContent = executionPlan.body;
            const validationTriageMeta = planTriage(executionPlan, triageMeta);

            const activeWorkflowAfterExecution = hostedSession.getActiveExecutionWorkflow();
            const executionCanceledBeforeStart = executionResult?.canceled && !activeWorkflowAfterExecution;
            const executionOwner = executionCanceledBeforeStart
                ? planningAgentName
                : executionRoles.planRuntimeAgent(
                      activeWorkflowAfterExecution?.executionAgent || executionRoles.planPolicyOwner(triageMeta),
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
                    finalAgentName: planningAgentName,
                    git: projectGit,
                    localCI: sessionMechanicalValidation,
                    semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                    supportsValidationRepairHandoff: true,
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
            const savedWorkflow = acceptedCompletion.workflow;
            const planned = isPlanExecutionWorkflow(workflow);
            const savedPlan = isPlanExecutionWorkflow(savedWorkflow);
            if (
                workflow &&
                (planned !== savedPlan ||
                    (planned &&
                        (!savedWorkflow ||
                            !sameSavedPlan(savedWorkflow, workflow) ||
                            compareWorkflowAttempts(savedWorkflow, workflow) !== "match")) ||
                    savedWorkflow?.validationRepairGeneration !== workflow.validationRepairGeneration)
            ) {
                emitSystemStatus(hostedSession, SAVED_EXECUTION_ORIGIN_REQUIRED, {
                    level: "error",
                    header: "RunWield",
                });
                releaseTaskCompletion(hostedSession, acceptedCompletion);
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            if (workflow?.executionStarted === false) {
                if (planned) releaseTaskCompletion(hostedSession, acceptedCompletion);
                else acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            if (workflow?.pairPauseReason || workflow?.pairStopRequested) {
                if (planned) releaseTaskCompletion(hostedSession, acceptedCompletion);
                else acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }
            if (workflow && !canCompleteActiveExecutionWorkflow(agentName, workflow)) {
                if (planned) releaseTaskCompletion(hostedSession, acceptedCompletion);
                else acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }

            const planRepair = planned && Boolean(workflow?.validationRepairGeneration);
            const quickFix = workflow?.triageMeta.classification === "QUICK_FIX" && !planRepair;
            if (workflow && !planRepair && !quickFix && !shouldRunWorkflowValidation(workflow.triageMeta)) {
                if (planned) {
                    releaseTaskCompletion(hostedSession, acceptedCompletion);
                } else {
                    hostedSession.clearActiveExecutionWorkflow();
                    acknowledgeCompletion();
                }
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }

            let completionCwd = workflow?.executionCwd || projectRoot;
            if (workflow && planned && savedWorkflow) {
                while (true) {
                    let verified = false;
                    try {
                        const attempt = await resumeReportedPlanAttempt(hostedSession, projectRoot, savedWorkflow);
                        verified = true;
                        completionCwd = attempt.state.executionCwd || projectRoot;
                        if (!quickFix && !workflow.validationContinuation) {
                            const { adjustment } = await attempt.acceptCompletion({
                                executionReport: acceptedCompletion.report,
                            });
                            if (adjustment)
                                emitSystemStatus(hostedSession, `Git hook adjusted: ${adjustment.files.join(", ")}.`, {
                                    header: "RunWield",
                                });
                            // A saved hook rejection continues into validation for repair.
                        }
                        break;
                    } catch (error) {
                        const failure = error instanceof Error ? error.message : String(error);
                        if (verified && isMissingPrimaryPlanError(failure, workflow.planName)) {
                            const retry = await requestMissingPrimaryPlanRetry(hostedSession, workflow.planName);
                            if (retry) continue;
                        } else {
                            emitSystemStatus(
                                hostedSession,
                                verified
                                    ? `Could not save the implementation checkpoint. The execution files are preserved: ${failure}`
                                    : reportResumeErrorMessage(error instanceof Error ? error : String(error)),
                                { level: "error", header: "RunWield" },
                            );
                        }
                        releaseTaskCompletion(hostedSession, acceptedCompletion);
                        requestAgentStoppedAttention();
                        return { kind: "complete" };
                    }
                }
            }

            if (workflow && quickFix) {
                if (acceptedCompletion.noRepoChanges === true && workflow.validationContinuation !== true) {
                    skipQuickFixMechanicalValidation(hostedSession, workflow, acknowledgeCompletion);
                    requestAgentStoppedAttention();
                    return { kind: "complete" };
                }
                hostedSession.clearActiveExecutionWorkflow();
                await runMechanicalValidation(
                    {
                        completingWorkflow: workflow,
                        hostedSession,
                        sessionManager,
                        cwd: completionCwd,
                        manualQaName: workflow.manualQaName,
                        manualQaContext: workflow.manualQaContext,
                    },
                    sessionMechanicalValidation,
                ).catch((error) => {
                    if (!hostedSession.getActiveExecutionWorkflow()) hostedSession.setActiveExecutionWorkflow(workflow);
                    releaseTaskCompletion(hostedSession, acceptedCompletion);
                    throw error;
                });
                acknowledgeCompletion();
                if (!hostedSession.getActiveExecutionWorkflow()) {
                    hostedSession.setActiveExecutionWorkflow(rearmQuickFixExecution(workflow, Date.now()));
                }
                requestAgentStoppedAttention();
                return { kind: "complete" };
            }

            if (workflow) {
                let planContent = "";
                let validationTriageMeta = workflow.triageMeta;
                if (planned) {
                    const executionPlan = await readPlan(
                        completionCwd,
                        workflow.triageMeta.planId ?? workflow.planName,
                    );
                    planContent = executionPlan.body;
                    validationTriageMeta = planTriage(executionPlan, workflow.triageMeta);
                }

                const validationResult = await runWorkflowValidationToStableBoundary({
                    hostedSession,
                    planName: workflow.planName,
                    planContent,
                    triageMeta: validationTriageMeta,
                    sessionManager,
                    finalAgentName: agentName,
                    git: projectGit,
                    localCI: sessionMechanicalValidation,
                    semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                    supportsValidationRepairHandoff: true,
                    ...(acceptedCompletion.completionId && {
                        taskCompletionId: acceptedCompletion.completionId,
                        taskCompletionReport: acceptedCompletion.report,
                    }),
                }).catch((error) => {
                    releaseTaskCompletion(hostedSession, acceptedCompletion);
                    throw error;
                });
                if (validationResult?.retainTaskCompletionClaim)
                    releaseTaskCompletion(hostedSession, acceptedCompletion);
                else acknowledgeCompletion();
                requestAgentStoppedAttention();
                return { kind: "complete", validationResult };
            } else if (!savedWorkflow || !isPlanExecutionWorkflow(savedWorkflow)) {
                acknowledgeCompletion();
            } else {
                releaseTaskCompletion(hostedSession, acceptedCompletion);
            }
        }

        requestAgentStoppedAttention();
        return { kind: "complete" };
    };
}
