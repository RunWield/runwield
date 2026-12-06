import { SAVED_APPROVAL_CHANGED, checkoutPlanApproval } from "@runwield/plans/checkout-plan-review";
import { runSlicerAgent } from "@runwield/session-runtime/slicer";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
/**
 * @module shared/workflow/orchestrator
 * Workflow Orchestrator for Triage outcomes.
 *
 * When any active Agent calls `triage_report`, the tool terminates that Agent's
 * turn and returns a Triage Report. The active Agent handler consumes the tool
 * outcome and dispatches the next Agent:
 *
 * INQUIRY   → Guide
 * IDEATION  → Ideator
 * OPERATION → Operator
 * QUICK_FIX → Engineer → on `task_completed`, runs no-plan Mechanical Validation
 * PLANNED_CHANGE → Planner  → on `approved_execute`, runs `executePlan`
 * PROJECT        → Architect → on `approved_decompose`, starts Slicer decomposition
 *
 * After dispatch, the specialist remains the active root agent so follow-up
 * messages can continue the same topic with useful context. Users can start a
 * fresh routed thread with /new, or explicitly return to routing with
 * /agent router.
 *
 * Plan-feedback loops stay inside the planning session because plan_written
 * returns `feedback` non-terminating — the planner sees the tool result and
 * iterates without rebuilding LLM context.
 */

import { routeInteractiveTriage } from "@runwield/workflow/routing";
import { agentRegistry } from "@runwield/agents";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { probeGitRepository } from "@runwield/project-runtime/git-probe";
import { switchActiveAgent } from "../session/agent-switching.ts";
import { runRootTurn } from "@runwield/session-runtime/host/native-session";
import { toolRegistry, type TriageOutcome, type TriageOutcomeInput } from "@runwield/tools";
import {
    emitHostedSessionRuntimeEvent,
    emitSystemStatus,
    requestHostedSessionInteraction,
} from "@runwield/session-runtime/host";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import {
    executionRoles,
    decidePostExecution,
    decidePostPlanning,
    shouldRunWorkflowValidation,
    summarizeWorkflowDecision,
} from "@runwield/workflow/decisions";
import { workflowMetrics, type WorkflowMetricV1Input } from "@runwield/workflow/metrics";
import { workflowPrompts } from "@runwield/workflow/prompts";
import { extractAssistantOutput } from "@runwield/session-runtime/transcript";
import { executePlan, runPlanningAgent } from "./workflow.ts";
import { SYSTEM_SEMANTIC_REVIEW_PORT } from "@runwield/session-runtime/validation-reviewer";
import { runMechanicalValidation } from "./validation.ts";
import { runWorkflowValidationToStableBoundary } from "./validation.ts";
import type { LocalCIPort } from "@runwield/session-runtime/mechanical-validation";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { acknowledgeTaskCompletion, openTaskCompletionTurn } from "@runwield/workflow/completion-outbox";
import { WorkflowStepCompleted } from "@runwield/workflow/events";
import type { DeferredPlanExecution } from "@runwield/session-runtime/services";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";

export { runMechanicalValidation } from "./validation.ts";

const { normalizeOutcome: normalizeTriageOutcome } = toolRegistry.get("triage_report");
const { sanitize: sanitizeSessionName } = toolRegistry.get("set_session_name");

interface TriageToolResultMessage {
    role: "toolResult";
    toolName: string;
    details?: TriageOutcomeInput;
}

export interface DispatchPostTriageArgs {
    hostedSession: import("@runwield/session-runtime/host").HostedSession;
    triage: TriageOutcomeInput;
    userRequest: string;
    images?: import("@runwield/session-runtime/events").ImageAttachment[];
    sessionManager?: SessionManager;
    localCI: LocalCIPort;
    signal?: AbortSignal;
}

/**
 * @param {string} decoratedRequest
 * @param {import('@earendil-works/pi-agent-core').AgentMessage[]} [messages]
 * @returns {string}
 */
function buildQuickFixManualQaContext(decoratedRequest: string, messages?: AgentMessage[]): string {
    const manualQaSummary = messages ? extractAssistantOutput(messages) : null;
    return [decoratedRequest, manualQaSummary ? `## Implementation Summary\n${manualQaSummary}` : ""]
        .filter(Boolean)
        .join("\n\n");
}

/**
 * @param {TriageOutcome} triage
 * @param {string} projectRoot
 * @param {string} manualQaName
 * @param {string} manualQaContext
 * @returns {import("@runwield/workflow/state").ActiveExecutionWorkflow}
 */
function createQuickFixWorkflow(
    triage: TriageOutcome,
    projectRoot: string,
    manualQaName: string,
    manualQaContext: string,
): import("@runwield/workflow/state").ActiveExecutionWorkflow {
    return {
        planName: "quick-fix",
        triageMeta: { ...triage, classification: "QUICK_FIX" },
        executionAgent: executionRoles.quickFixAgent,
        executionStarted: true,
        executionAttemptStartedAtMs: Date.now(),
        projectRoot,
        executionCwd: projectRoot,
        manualQaName,
        manualQaContext,
    };
}

function refreshedQuickFixWorkflow(
    workflow: import("@runwield/workflow/state").ActiveExecutionWorkflow,
): import("@runwield/workflow/state").ActiveExecutionWorkflow {
    return {
        ...workflow,
        executionStarted: true,
        executionAttemptStartedAtMs: Date.now(),
    };
}

async function runRootTurnUntilTaskCompletion(args: {
    hostedSession: import("@runwield/session-runtime/host").HostedSession;
    agentName: string;
    userRequest: string;
    images?: import("@runwield/session-runtime/events").ImageAttachment[];
    dispatchKind?: import("@runwield/session-runtime/request-attempts").RequestDispatchKind;
    signal?: AbortSignal;
}) {
    const turnId = args.hostedSession.getActiveTurnId?.() || undefined;
    const owner = args.hostedSession.getRootAgentSession() || null;
    const completions = openTaskCompletionTurn(args.hostedSession, owner, turnId);
    const waitController = new AbortController();
    const turnController = new AbortController();
    const abortBoth = () => {
        const reason = args.signal?.reason || new DOMException("Workflow turn canceled.", "AbortError");
        waitController.abort(reason);
        turnController.abort(reason);
    };
    if (args.signal?.aborted) abortBoth();
    args.signal?.addEventListener("abort", abortBoth, { once: true });
    const completionPromise = completions.wait(waitController.signal);
    const turnPromise = runRootTurn({
        hostedSession: args.hostedSession,
        agentName: args.agentName,
        userRequest: args.userRequest,
        images: args.images,
        dispatchKind: args.dispatchKind,
        signal: turnController.signal,
    });
    try {
        const first = await Promise.race([
            completionPromise.then((completion) => ({ kind: "completion" as const, completion })),
            turnPromise.then((messages) => ({ kind: "turn" as const, messages })),
        ]);
        if (first.kind === "completion") {
            // Completion stops provider work, but the turn still has metrics and
            // request-attempt writes to finish before the Session can checkpoint.
            turnController.abort(new WorkflowStepCompleted());
            await turnPromise.catch(() => undefined);
            return { messages: [], completion: first.completion };
        }
        waitController.abort(new DOMException("Agent turn finished without workflow event.", "AbortError"));
        const completion = (await completionPromise.catch(() => null)) ?? completions.claim();
        return { messages: first.messages, completion };
    } finally {
        waitController.abort();
        await completionPromise.catch(() => undefined);
        args.signal?.removeEventListener("abort", abortBoth);
    }
}

/**
 * @param {import('@runwield/session-runtime/host').HostedSession} hostedSession
 * @param {string} projectRoot
 * @returns {Promise<boolean>}
 */
async function confirmNonGitQuickFixExecution(
    hostedSession: import("@runwield/session-runtime/host").HostedSession,
    projectRoot: string,
): Promise<boolean> {
    const response = await requestHostedSessionInteraction(
        hostedSession,
        {
            type: RuntimeInteractionTypes.SELECT,
            prompt: "Git is not available for this project. RunWield recommends using Git before QUICK_FIX edits so changes can be reviewed and recovered with normal Git tools. Proceeding will modify the current files directly.",
            options: [
                { value: "proceed", label: "Proceed in current files and remember for QUICK_FIX work" },
                { value: "cancel", label: "Cancel QUICK_FIX" },
            ],
        },
        undefined,
        hostedSession.getManagedOperationCapability?.() || null,
    );
    if (response.outcome !== "selected" || response.value !== "proceed") return false;
    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "quickFix");
    return true;
}

/**
 * Read the latest triage_report tool result's details from a message stream.
 * This is a compatibility helper for legacy tests and transcript display. Live
 * routing uses accepted Workflow Tool Events.
 *
 * @param {import('@earendil-works/pi-agent-core').AgentMessage[]} messages
 * @param {number} [fromIndex]
 * @returns {TriageOutcome | null}
 */
export function readLatestTriageOutcome(messages: AgentMessage[], fromIndex?: number): TriageOutcome | null {
    const start = fromIndex != null ? fromIndex : 0;
    for (let i = messages.length - 1; i >= start; i--) {
        const msg = messages[i];
        if (
            msg &&
            "role" in msg &&
            msg.role === "toolResult" &&
            "toolName" in msg &&
            msg.toolName === "triage_report"
        ) {
            const toolResult = msg as AgentMessage & TriageToolResultMessage;
            const normalized = normalizeTriageOutcome(toolResult.details);
            if (normalized) return normalized;
        }
    }
    return null;
}

/**
 * @param {TriageOutcome} triage
 */
/**
 * Apply a Router-provided Session Name only when the session is currently unnamed.
 * Always mirror the effective Session Name to the Terminal Title when available.
 *
 * @param {import('@earendil-works/pi-coding-agent').SessionManager | undefined} sessionManager
 * @param {TriageOutcome} triage
 * @param {import('@runwield/session-runtime/host').HostedSession} hostedSession
 */
function applyAutoSessionName(
    sessionManager: SessionManager | undefined,
    triage: TriageOutcome,
    hostedSession: import("@runwield/session-runtime/host").HostedSession,
): void {
    if (!sessionManager) return;

    const existingName = sanitizeSessionName(sessionManager.getSessionName?.() || "");
    if (existingName) {
        emitHostedSessionRuntimeEvent(hostedSession, { type: RuntimeEventTypes.SESSION_RENAMED, name: existingName });
        return;
    }

    const sessionName = sanitizeSessionName(triage.sessionName || "");
    if (!sessionName) return;

    sessionManager.appendSessionInfo?.(sessionName);
    emitHostedSessionRuntimeEvent(hostedSession, { type: RuntimeEventTypes.SESSION_RENAMED, name: sessionName });
}

/** Dispatch the next Agent from a Triage Report and run the resulting workflow. */
export async function dispatchPostTriage({
    hostedSession,
    triage,
    userRequest,
    images,
    sessionManager,
    localCI,
    signal,
}: DispatchPostTriageArgs): Promise<
    Awaited<ReturnType<typeof runWorkflowValidationToStableBoundary>> | DeferredPlanExecution | undefined
> {
    if (!hostedSession || typeof hostedSession.getRootAgentName !== "function") {
        throw new Error("dispatchPostTriage: hostedSession is required");
    }
    const projectRoot = hostedSession.cwd;
    const recordMetric = (metric: WorkflowMetricV1Input) => {
        if (
            metric.event === "feature_project_outcome" ||
            metric.event === "operation_completed_observed" ||
            metric.event === "quick_fix_completed_observed"
        ) {
            const details = metric.details;
            const completed =
                details &&
                typeof details === "object" &&
                "taskCompletedObserved" in details &&
                details.taskCompletedObserved === true;
            return workflowMetrics.outcomes.capture(projectRoot, {
                category: "execution",
                event: metric.event,
                operationId: crypto.randomUUID(),
                planName: typeof metric.planName === "string" ? metric.planName : undefined,
                attemptId: hostedSession.getActiveExecutionWorkflow()?.worktreeId,
                session: hostedSession,
                outcome: completed ? "succeeded" : "ongoing",
            });
        }
        return workflowMetrics.recording.record(metric, projectRoot);
    };

    const route = routeInteractiveTriage(triage);
    if (!route) throw new Error("dispatchPostTriage: routingIntent is required");
    const { report: normalizedTriage, agentName: dispatchTarget } = route;

    const checkCanceled = () => signal?.throwIfAborted();
    const activateAgent = async (agentName: string): Promise<void> => {
        checkCanceled();
        await switchActiveAgent(hostedSession, { agentName });
        checkCanceled();
    };
    applyAutoSessionName(sessionManager, normalizedTriage, hostedSession);

    checkCanceled();
    const decoratedRequest = workflowPrompts.postTriageRequest({ userRequest, triage: normalizedTriage });
    await recordMetric({
        category: "routing",
        event: "dispatch_selected",
        agentName: dispatchTarget,
        details: {
            routingIntent: normalizedTriage.routingIntent,
            targetAgent: dispatchTarget,
            classification: normalizedTriage.classification,
            complexity: normalizedTriage.complexity,
        },
    });
    checkCanceled();

    if (route.kind === "conversation") {
        const agentName = route.agentName;
        await activateAgent(agentName);

        await runRootTurn({
            hostedSession,
            agentName,
            userRequest: decoratedRequest,
            images,
            signal,
        });
        return;
    }

    if (route.kind === "operation") {
        const operatorDisplay = agentRegistry.displayName(route.agentName, projectRoot);
        await activateAgent(route.agentName);

        const { completion: acceptedCompletion } = await runRootTurnUntilTaskCompletion({
            hostedSession,
            agentName: route.agentName,
            userRequest: decoratedRequest,
            images,
            signal,
        });
        const completed = Boolean(acceptedCompletion);
        if (acceptedCompletion) acknowledgeTaskCompletion(hostedSession, acceptedCompletion);
        await recordMetric({
            category: "execution",
            event: "operation_completed_observed",
            agentName: route.agentName,
            details: { taskCompletedObserved: Boolean(completed), mechanicalValidationRan: false },
        });
        if (!completed) {
            emitSystemStatus(
                hostedSession,
                `${operatorDisplay} stopped before reporting the operation complete. Read its last message for the blocker; the operation is unfinished.`,
                { header: "RunWield" },
            );
        }
        return;
    }

    if (route.kind === "quick_fix") {
        const engineerDisplay = agentRegistry.displayName(route.agentName, projectRoot);
        const manualQaName = normalizedTriage.sessionName || "quick-fix";
        const initialManualQaContext = buildQuickFixManualQaContext(decoratedRequest);
        const gitProbe = await probeGitRepository(projectRoot);
        if (
            !gitProbe.ok &&
            !workflowExecutionPreferences.hasNonGitConsent(projectRoot, "quickFix") &&
            !(await confirmNonGitQuickFixExecution(hostedSession, projectRoot))
        ) {
            emitSystemStatus(
                hostedSession,
                "QUICK_FIX canceled because Git is not available and in-place edits were not approved.",
                { header: "RunWield" },
            );
            await recordMetric({
                category: "execution",
                event: "quick_fix_non_git_canceled",
                agentName: route.agentName,
                details: { gitState: gitProbe.state },
            });
            return;
        }

        await activateAgent(route.agentName);
        hostedSession.setActiveExecutionWorkflow(
            createQuickFixWorkflow(normalizedTriage, projectRoot, manualQaName, initialManualQaContext),
        );

        const { messages, completion: acceptedCompletion } = await runRootTurnUntilTaskCompletion({
            hostedSession,
            agentName: route.agentName,
            userRequest: decoratedRequest,
            images,
            dispatchKind: "quick_fix",
            signal,
        });
        if (!acceptedCompletion) {
            await recordMetric({
                category: "execution",
                event: "quick_fix_completed_observed",
                agentName: route.agentName,
                details: { taskCompletedObserved: false, mechanicalValidationRan: false },
            });
            emitSystemStatus(
                hostedSession,
                `${engineerDisplay} stopped before reporting the task complete, so Mechanical Validation did not run. Read its last message for the blocker. Staying with ${engineerDisplay}; validation resumes once the work is reported complete.`,
                { header: "RunWield" },
            );
            return;
        }

        const manualQaContext = buildQuickFixManualQaContext(decoratedRequest, messages);
        const quickFixWorkflow = hostedSession.getActiveExecutionWorkflow();
        hostedSession.clearActiveExecutionWorkflow();
        const mechanicalResult = await runMechanicalValidation(
            {
                hostedSession,
                sessionManager,
                manualQaName,
                manualQaContext,
            },
            localCI,
        );
        acknowledgeTaskCompletion(hostedSession, acceptedCompletion);
        if (quickFixWorkflow) {
            hostedSession.setActiveExecutionWorkflow(refreshedQuickFixWorkflow(quickFixWorkflow));
        }
        await recordMetric({
            category: "execution",
            event: "quick_fix_completed_observed",
            agentName: route.agentName,
            details: {
                taskCompletedObserved: true,
                mechanicalValidationRan: true,
                mechanicalValidationPassed: mechanicalResult?.passed,
                attempts: mechanicalResult?.attempts,
            },
        });
        return;
    }

    if (route.kind === "planning") {
        const agentName = route.agentName;
        checkCanceled();

        const outcome = await runPlanningAgent({
            agentName,
            initialRequest: decoratedRequest,
            intent: "plan",
            triageMeta: normalizedTriage,
            sessionManager,
            hostedSession,
            signal,
        });

        const decision = decidePostPlanning(outcome, {
            planningAgentName: agentName,
            fallbackTriageMeta: normalizedTriage,
        });
        await recordMetric({
            category: "planning",
            event: "decision",
            agentName,
            planName: typeof decision.payload.planName === "string" ? decision.payload.planName : undefined,
            details: summarizeWorkflowDecision(decision),
        });
        checkCanceled();

        if (decision.kind === "start_slicer") {
            const planName = String(decision.payload.planName);
            const slicerTriageMeta = normalizeTriageOutcome(decision.payload.triageMeta) || normalizedTriage;
            const slicerResult = await runSlicerAgent({
                planName,
                triageMeta: slicerTriageMeta,
                reviewFeedback: decision.payload.reviewFeedback,
                reviewImages: decision.payload.reviewImages,
                decompositionApproval: decision.payload.decompositionApproval,
                hostedSession,
                sessionManager,
            });
            await recordMetric({
                category: "planning",
                event: "active_agent_transition",
                agentName: slicerResult.ok ? agentRegistry.ids.primary.SLICER : agentName,
                planName,
                details: {
                    transition: slicerResult.ok ? "start_slicer" : "slicer_start_failed",
                    decisionKind: decision.kind,
                },
            });
            return;
        }

        if (decision.kind === "stay_with_agent" || decision.kind === "save_plan") {
            await recordMetric({
                category: "execution",
                event: "feature_project_outcome",
                agentName,
                planName: typeof decision.payload.planName === "string" ? decision.payload.planName : undefined,
                details: {
                    routingIntent: normalizedTriage.routingIntent,
                    outcome: decision.kind === "save_plan" ? "plan_saved" : "planning_incomplete",
                    decisionKind: decision.kind,
                },
            });
            await activateAgent(agentName);
            return;
        }

        if (decision.kind !== "execute_plan") {
            await recordMetric({
                category: "execution",
                event: "feature_project_outcome",
                agentName,
                details: {
                    routingIntent: normalizedTriage.routingIntent,
                    outcome: "planning_halted",
                    decisionKind: decision.kind,
                },
            });
            emitSystemStatus(hostedSession, `Workflow halted: ${String(decision.payload.reason || "unknown reason")}`);
            await activateAgent(agentName);
            return;
        }

        const planName = String(decision.payload.planName);
        const decisionTriageMeta = normalizeTriageOutcome(decision.payload.triageMeta) || normalizedTriage;
        const approval = decision.payload.approval;
        const { reviewFeedback, reviewImages } = decision.payload;
        const approvalEvidence =
            approval && (await checkoutPlanApproval.readExecutionEvidence(projectRoot, planName, approval));
        checkCanceled();
        if (approval && !approvalEvidence) {
            emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
            await activateAgent(agentName);
            return;
        }
        if (hostedSession.getManagedMetadata?.()) {
            if (approvalEvidence) {
                return {
                    kind: "approved_execution",
                    executionToStart: {
                        planName,
                        triageMeta: decisionTriageMeta,
                        routerMessage: userRequest,
                        reviewFeedback,
                        reviewImages,
                        approvalEvidence,
                    },
                };
            }
            const approvedPlan = await checkoutPlanDocuments.open(projectRoot).load(planName);
            const evidence = await loadPlanActionEvidence(projectRoot, approvedPlan?.attrs.planId || "");
            checkCanceled();
            if (evidence.kind !== "success") throw new Error(evidence.message);
            return {
                kind: "approved_execution",
                executionToStart: {
                    planName,
                    triageMeta: { ...decisionTriageMeta, ...approvedPlan?.attrs },
                    routerMessage: userRequest,
                    reviewFeedback,
                    reviewImages,
                    approvalEvidence: evidence.evidence,
                },
            };
        }
        let executionResult: Awaited<ReturnType<typeof executePlan>>;
        try {
            executionResult = await executePlan({
                planName,
                triageMeta: decisionTriageMeta,
                approvalEvidence,
                routerMessage: userRequest,
                reviewFeedback,
                reviewImages,
                sessionManager,
                hostedSession,
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            const executionOwner = executionRoles.planRuntimeAgent(
                hostedSession.getActiveExecutionWorkflow()?.executionAgent ||
                    executionRoles.planPolicyOwner(decisionTriageMeta),
            );
            await recordMetric({
                category: "execution",
                event: "feature_project_outcome",
                agentName: executionOwner,
                planName,
                details: {
                    routingIntent: normalizedTriage.routingIntent,
                    outcome: "execution_threw",
                    hasError: Boolean(reason),
                },
            });
            emitSystemStatus(
                hostedSession,
                `Plan execution failed: ${reason}. ${agentRegistry.displayName(
                    executionOwner,
                    projectRoot,
                )} may need manual intervention.`,
                { level: "error", header: "RunWield" },
            );
            await activateAgent(executionOwner);
            return;
        }

        const executionOwner = executionRoles.planRuntimeAgent(
            hostedSession.getActiveExecutionWorkflow()?.executionAgent ||
                executionRoles.planPolicyOwner(decisionTriageMeta),
        );
        const executionDecision = decidePostExecution(executionResult, {
            planName,
            triageMeta: decisionTriageMeta,
            executionAgentName: executionOwner,
        });
        await recordMetric({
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
            await recordMetric({
                category: "execution",
                event: "feature_project_outcome",
                agentName,
                planName,
                details: {
                    routingIntent: normalizedTriage.routingIntent,
                    outcome: "session_complete",
                    executionDecisionKind: executionDecision.kind,
                    reason: executionDecision.payload.reason,
                },
            });
            return;
        }
        if (executionDecision.kind === "run_validation") {
            const validationRoot = executionResult.executionContext?.executionCwd || projectRoot;
            const plan = await checkoutPlanDocuments.open(validationRoot).load(planName);
            const validationTriageMeta = plan?.attrs ? { ...decisionTriageMeta, ...plan.attrs } : decisionTriageMeta;
            if (shouldRunWorkflowValidation(decisionTriageMeta)) {
                const validationResult = await runWorkflowValidationToStableBoundary({
                    hostedSession,
                    planName,
                    planContent: plan?.markdown || "",
                    triageMeta: validationTriageMeta,
                    sessionManager,
                    finalAgentName: agentName,
                    executionContext: executionResult.executionContext,
                    git: createGitPort(),
                    localCI,
                    workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                    semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
                    supportsSemanticRepairHandoff: true,
                });
                await recordMetric({
                    category: "execution",
                    event: "feature_project_outcome",
                    agentName: executionOwner,
                    planName,
                    details: {
                        routingIntent: normalizedTriage.routingIntent,
                        outcome: "validation_completed",
                        executionDecisionKind: executionDecision.kind,
                    },
                });
                return validationResult;
            } else {
                await recordMetric({
                    category: "execution",
                    event: "feature_project_outcome",
                    agentName: executionOwner,
                    planName,
                    details: {
                        routingIntent: normalizedTriage.routingIntent,
                        outcome: "validation_skipped",
                        executionDecisionKind: executionDecision.kind,
                    },
                });
            }
        } else if (executionDecision.kind === "stay_with_agent") {
            const nextAgentName =
                typeof executionDecision.payload.agentName === "string"
                    ? executionDecision.payload.agentName
                    : agentRegistry.ids.primary.ENGINEER;
            await recordMetric({
                category: "execution",
                event: "feature_project_outcome",
                agentName: nextAgentName,
                planName,
                details: {
                    routingIntent: normalizedTriage.routingIntent,
                    outcome: "execution_incomplete",
                    executionDecisionKind: executionDecision.kind,
                },
            });
            await activateAgent(nextAgentName);
        } else {
            // halt — stay with the execution owner for manual recovery
            const reason = executionDecision.payload?.reason || "unknown";
            await recordMetric({
                category: "execution",
                event: "feature_project_outcome",
                agentName: executionOwner,
                planName,
                details: {
                    routingIntent: normalizedTriage.routingIntent,
                    outcome: "execution_halted",
                    executionDecisionKind: executionDecision.kind,
                    hasReason: Boolean(reason),
                },
            });
            emitSystemStatus(
                hostedSession,
                `Execution stopped: ${reason}. Staying with ${executionOwner} for manual intervention.`,
                { level: "error", header: "RunWield" },
            );
            await activateAgent(executionOwner);
        }
    }
}
