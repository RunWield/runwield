import { openPlanStore, type Plan } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
/** Native QA, repair, and Work Record handoffs for validation. */

import { agentRegistry } from "@runwield/agents";

import { runIsolatedAgentSession } from "@runwield/session-runtime/host/native-agent-turns";
import type { LocalCIPort } from "@runwield/session-runtime/mechanical-validation";
import {
    buildValidationUserMessage,
    decideQuickFixMechanicalOutcome,
    executionRoles,
    QUICK_FIX_REPAIR_ATTEMPT_LIMIT,
} from "@runwield/workflow/decisions";
import {
    completeValidationProgress,
    createValidationProgress,
    createPendingQuickFixRepair,
    rearmQuickFixExecution,
    updateValidationProgress,
    type ActiveExecutionWorkflow,
} from "@runwield/workflow/state";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";

import { runAgentUntilWorkflowEvent } from "@runwield/session-runtime/agent-workflow-step";
import { workflowEvents } from "@runwield/workflow/events";
import { isEpicChild, isEpicRepair } from "@runwield/workflow/epic-child-policy";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { createManualQaCompletedTool } from "./manual-qa-completed.ts";
import { logValidationFailure } from "@runwield/workflow/validation-state-errors";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runActiveAgentTurn, switchActiveAgent } from "./active-agent.ts";
import { emitSystemStatus, requestHostedSessionInteraction } from "@runwield/session-runtime/host";
import { RuntimeInteractionOutcomes, RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";

import { workflowMetrics, type WorkflowMetricV1Input } from "@runwield/workflow/metrics";
import type { IsolatedAgentSessionOutcome, IsolatedAgentSessionRequest } from "@runwield/workflow/host-contract";

import {
    openNativeWorkRecordRecording,
    resolveWorkRecordSupersessionProposals,
    type WorkRecordSupersessionDecision,
} from "./native-work-records.ts";
/** The verified source shown to the native QA Agent. */
export interface RunManualQaChecklistPromptOptions {
    hostedSession: import("@runwield/session-runtime/host").HostedSession;
    name: string;
    classification: "QUICK_FIX" | "PLANNED_CHANGE";
    context: string;
    cwd: string;
}

/**
 * Run a transient, tool-free prompt that presents manual checks to the user
 * after automated verification succeeds.
 *
 * @param {Object} args
 * @param {import('@runwield/session-runtime/host').HostedSession} args.hostedSession
 * @param {string} args.name
 * @param {"QUICK_FIX"|"PLANNED_CHANGE"} args.classification
 * @param {string} args.context
 * @param {string} args.cwd
 * @returns {Promise<import('@earendil-works/pi-agent-core').AgentMessage[]>}
 */
export async function runManualQaChecklistPrompt({
    hostedSession,
    name,
    classification,
    context,
    cwd,
}: RunManualQaChecklistPromptOptions) {
    const userRequest = [
        "Prepare the post-verification checklist from this source material.",
        `Name: ${name}`,
        `Classification: ${classification}`,
        "",
        "### Source context",
        context,
    ].join("\n");

    const { event } = await runAgentUntilWorkflowEvent(
        { runIsolatedAgentSession },
        {
            hostedSession,
            agentName: agentRegistry.ids.primary.OPERATOR,
            userRequest: userRequest + "\nCall manual_qa_completed with the checklist. Do not finish with plain text.",
            cwd,
            sessionManager: SessionManager.inMemory(cwd),
            subAgentDefinition: { id: agentRegistry.ids.isolated.MANUAL_QA },
            includeEditFallback: false,
            customTools: [createManualQaCompletedTool({ hostedSession, name, classification })],
        },
        "manual_qa_completed",
    );
    if (!event) throw new Error("Manual QA has not submitted a checklist.");
    workflowEvents(hostedSession).settle(event);
    return [];
}

interface PresentManualQaChecklistOptions {
    hostedSession: import("@runwield/session-runtime/host").HostedSession;
    name: string;
    classification: "QUICK_FIX" | "PLANNED_CHANGE";
    context: string;
    cwd: string;
}

/**
 * Checklist generation is a post-verification handoff. A model failure should
 * be visible, but must not retroactively fail successful validation.
 *
 * @param {Object} args
 * @param {import('@runwield/session-runtime/host').HostedSession} args.hostedSession
 * @param {string} args.name
 * @param {"QUICK_FIX"|"PLANNED_CHANGE"} args.classification
 * @param {string} args.context
 * @param {string} args.cwd
 * @returns {Promise<void>}
 */
async function presentManualQaChecklist({
    hostedSession,
    name,
    classification,
    context,
    cwd,
}: PresentManualQaChecklistOptions) {
    try {
        await runManualQaChecklistPrompt({ hostedSession, name, classification, context, cwd });
    } catch (error) {
        await logValidationFailure(error instanceof Error ? error : new Error(String(error)), "manual_qa");
        sessionValidationFeedback.emitStatus(
            hostedSession,
            buildValidationUserMessage({ kind: "manual_qa_failed" }),
            true,
        );
    }
}

interface RunFeaturePostVerificationHandoffsOptions {
    pendingPublication?: boolean;
    recordOnly?: boolean;
    planId?: string;
    hostedSession: import("@runwield/session-runtime/host").HostedSession;
    planName: string;
    planContent: string;
    projectRoot: string;
    runEpicChecklist: (
        request: Extract<IsolatedAgentSessionRequest, { kind: "manual_qa" }>,
    ) => Promise<IsolatedAgentSessionOutcome>;
}

async function presentEpicChecklist(options: RunFeaturePostVerificationHandoffsOptions, child: Plan, parentId: string) {
    const { hostedSession, projectRoot, runEpicChecklist } = options;
    try {
        if (!child.manualQaAttachment) {
            sessionValidationFeedback.emitStatus(
                hostedSession,
                buildValidationUserMessage({ kind: "manual_qa_start" }),
            );
            const result = await runEpicChecklist({
                kind: "manual_qa",
                agentName: agentRegistry.ids.primary.OPERATOR,
                cwd: projectRoot,
                userRequest: [
                    `Prepare the post-verification checklist for ${child.name}.`,
                    "Call qa_checklist_generated with the checklist. Do not finish with plain text.",
                    "",
                    "### Source context",
                    child.body,
                ].join("\n"),
                manualQa: {
                    projectRoot,
                    epicPlanName: parentId,
                    childPlanName: child.id,
                    childHeading: `## ${child.name}`,
                },
            });
            if (result.kind !== "manual_qa" || (result.outcome !== "recorded" && result.outcome !== "already_present"))
                throw new Error("Manual QA has not saved a checklist for the Epic child.");
        }
        hostedSession.getManagedOperationCapability()?.registerArtifact({
            kind: "epic-artifact",
            path: `qa/${child.id}`,
            title: `Manual QA for ${child.name}`,
            registeredBy: "manual-qa",
        });
    } catch (error) {
        await logValidationFailure(error instanceof Error ? error : new Error(String(error)), "manual_qa");
        sessionValidationFeedback.emitStatus(
            hostedSession,
            buildValidationUserMessage({ kind: "manual_qa_failed" }),
            true,
        );
    }
}

/**
 * @param {Object} args
 * @param {import('@runwield/session-runtime/host').HostedSession} args.hostedSession
 * @param {string} args.planName
 * @param {string} args.planContent
 * @param {string} args.projectRoot
 */
export async function runFeaturePostVerificationHandoffs(options: RunFeaturePostVerificationHandoffsOptions) {
    const { hostedSession, planName, planContent, projectRoot, pendingPublication, recordOnly, planId } = options;
    const generateChecklist = !recordOnly && workflowExecutionPreferences.read(projectRoot).generateManualQaChecklist;
    if (pendingPublication && !generateChecklist) return;
    const project = projects.inspect(projectRoot);
    const store = project && openPlanStore(project);
    const planRef = planId ?? planName;
    const plan = await store?.plans.get(planRef).catch((error: Error) => {
        if (error.message !== `Document not found: ${planRef}`) throw error;
        return undefined;
    });
    const epicChild = plan && store && (await isEpicChild(plan, store.plans));
    const manualQa = async () => {
        if (!generateChecklist || (plan && isEpicRepair(plan))) return;
        if (plan?.parentId) {
            if (epicChild) await presentEpicChecklist(options, plan, plan.parentId);
            return;
        }
        sessionValidationFeedback.emitStatus(hostedSession, buildValidationUserMessage({ kind: "manual_qa_start" }));
        await presentManualQaChecklist({
            hostedSession,
            name: planName,
            classification: "PLANNED_CHANGE",
            context: planContent,
            cwd: projectRoot,
        });
    };
    const manualQaPromise = manualQa();
    if (pendingPublication) return manualQaPromise;
    if (!epicChild) {
        sessionValidationFeedback.emitStatus(
            hostedSession,
            buildValidationUserMessage({ kind: "work_record_start" }),
            "info",
        );
    }
    const workRecordPromise = openNativeWorkRecordRecording(projectRoot, {
        store,
        signal: hostedSession.getManagedOperationCapability?.()?.signal,
    }).automatic(planRef);
    const [, workRecordResult] = await Promise.all([manualQaPromise, workRecordPromise]);
    sessionValidationFeedback.emitStatus(
        hostedSession,
        workRecordResult.status === "failed"
            ? workRecordResult.message
            : buildValidationUserMessage({
                  kind: "work_record_result",
                  status: workRecordResult.status,
                  reason: workRecordResult.status === "skipped" ? workRecordResult.reason : undefined,
              }),
        workRecordResult.status === "failed"
            ? "warning"
            : workRecordResult.status === "generated" || workRecordResult.status === "linked"
              ? "success"
              : "info",
    );
    if (
        !recordOnly &&
        (workRecordResult.status === "generated" || workRecordResult.status === "linked") &&
        workRecordResult.recordId &&
        workRecordResult.supersessionProposals?.length
    ) {
        await resolveWorkRecordSupersessionProposals({
            projectRoot,
            successorRecordId: workRecordResult.recordId,
            proposals: workRecordResult.supersessionProposals,
            choose: async (proposal) => {
                const response = await requestHostedSessionInteraction(
                    hostedSession,
                    {
                        type: RuntimeInteractionTypes.SELECT,
                        prompt: buildValidationUserMessage({
                            kind: "work_record_prompt",
                            recordId: proposal.recordId,
                            reason: proposal.reason,
                        }),
                        options: [
                            { value: "confirm", label: "Confirm supersession" },
                            { value: "reject", label: "Reject proposal" },
                            { value: "later", label: "Decide later" },
                        ],
                    },
                    undefined,
                    hostedSession.getManagedOperationCapability?.() || null,
                );
                return response.outcome === RuntimeInteractionOutcomes.SELECTED &&
                    ["confirm", "reject", "later"].includes(String(response.value))
                    ? (response.value as WorkRecordSupersessionDecision)
                    : null;
            },
            notify: (message, warning = false) =>
                sessionValidationFeedback.emitStatus(
                    hostedSession,
                    buildValidationUserMessage({ kind: "work_record_notice", message }),
                    warning ? "warning" : "info",
                ),
        });
    }
    return workRecordResult;
}

interface RunCompletionGatedRepairOptions {
    agentName: string;
    userRequest: string;
    images?: Array<{ base64: string; mimeType: string }>;
    sessionManager: import("@earendil-works/pi-coding-agent").SessionManager | undefined;
    cwd?: string;
    hostedSession: import("@runwield/session-runtime/host").HostedSession;
}

async function runCompletionGatedRepair({
    agentName,
    userRequest,
    images = [],
    sessionManager,
    cwd,
    hostedSession,
}: RunCompletionGatedRepairOptions): Promise<boolean> {
    const { event } = await runAgentUntilWorkflowEvent(
        { runIsolatedAgentSession: runActiveAgentTurn },
        {
            hostedSession,
            agentName,
            userRequest,
            images,
            sessionManager,
            cwd: cwd || hostedSession.cwd,
            dispatchKind: "validation_repair",
        },
        "task_completed",
    );
    if (!event) return false;
    workflowEvents(hostedSession).settle(event);
    return true;
}

/** Live Session and optional checkout override for no-Plan Mechanical Validation. */
export interface RunMechanicalValidationOptions {
    /** The attempt whose caller cleared the live binding before validation. */
    completingWorkflow?: ActiveExecutionWorkflow;
    sessionManager?: import("@earendil-works/pi-coding-agent").SessionManager;
    hostedSession: import("@runwield/session-runtime/host").HostedSession;
    cwd?: string;
    manualQaName?: string;
    manualQaContext?: string;
}

/** The outcome of configured local CI and any completion-gated repair attempts. */
export interface MechanicalValidationResult {
    passed: boolean;
    skipped?: true;
    attempts: number;
    reason?: string;
}

/** Acknowledge a no-repo-change QUICK_FIX completion, skip Mechanical Validation, and rearm for later edits. */
export function skipQuickFixMechanicalValidation(
    hostedSession: import("@runwield/session-runtime/host").HostedSession,
    workflow: ActiveExecutionWorkflow | null | undefined,
    acknowledge: () => void,
): void {
    hostedSession.clearActiveExecutionWorkflow();
    acknowledge();
    if (workflow) {
        hostedSession.setActiveExecutionWorkflow(rearmQuickFixExecution(workflow, Date.now()));
    }
    emitSystemStatus(hostedSession, "No repository files changed; Mechanical Validation skipped.", {
        header: "RunWield",
    });
}

/**
 * No-plan Mechanical Validation for direct QUICK_FIX work. Runs configured local
 * CI and sends failures back to Engineer, without Plan lifecycle, semantic
 * review, code review, implementation diff checks, worktree merge-back, or
 * worktree registry updates.
 *
 * @param {Object} args
 * @param {import('@earendil-works/pi-coding-agent').SessionManager | undefined} args.sessionManager
 * @param {import('@runwield/session-runtime/host').HostedSession} [args.hostedSession]
 * @param {string} [args.cwd]
 * @param {string} [args.manualQaName]
 * @param {string} [args.manualQaContext]
 * @param {LocalCIPort} localCI External local-CI process boundary. Required on
 *   purpose: a port with a production default is an override bag wearing a port's
 *   name, because a caller that passes nothing gets the real thing silently.
 * @returns {Promise<{ passed: boolean, attempts: number, reason?: string }>}
 */
export async function runMechanicalValidation(
    {
        completingWorkflow,
        sessionManager,
        hostedSession,
        cwd,
        manualQaName: qaName,
        manualQaContext: qaContext,
    }: RunMechanicalValidationOptions,
    localCI: LocalCIPort,
): Promise<MechanicalValidationResult> {
    if (!hostedSession) throw new Error("runMechanicalValidation: hostedSession is required");
    hostedSession.getManagedOperationCapability?.()?.assertLive();
    const projectRoot = hostedSession?.cwd || cwd;
    if (!projectRoot) throw new Error("runMechanicalValidation: hostedSession or cwd is required");
    const active = completingWorkflow ?? hostedSession.getActiveExecutionWorkflow();
    const workflow = active?.triageMeta.classification === "QUICK_FIX" ? active : undefined;
    const manualQaName = qaName ?? workflow?.manualQaName ?? "quick-fix";
    const manualQaContext = qaContext ?? workflow?.manualQaContext ?? "The Quick Fix implementation is complete.";
    const metricProjectRoot = projectRoot;
    const validationCwd = cwd || workflow?.executionCwd || hostedSession.getActiveExecutionCwd() || projectRoot;
    const validationOperationId = crypto.randomUUID();
    function recordWorkflowMetricImpl(metric: WorkflowMetricV1Input) {
        if (metric.event === "mechanical_validation_finished") {
            const details = metric.details;
            return workflowMetrics.outcomes.capture(metricProjectRoot, {
                category: "validation",
                event: "mechanical_validation_finished",
                operationId: validationOperationId,
                outcome:
                    details && typeof details === "object" && "passed" in details && details.passed === true
                        ? "succeeded"
                        : "ongoing",
                session: hostedSession,
            });
        }
        return workflowMetrics.recording.record(metric, metricProjectRoot);
    }
    /** @param {string} agentName */
    const activateAgent = async (agentName: string) => {
        if (!hostedSession) return;
        await switchActiveAgent(hostedSession, { agentName });
    };
    const maxRepairAttempts = QUICK_FIX_REPAIR_ATTEMPT_LIMIT;
    let repairAttempts = 0;
    let quickFixRequiresFull = workflow?.quickFixRequiresFull;
    let progress = createValidationProgress({
        kind: "mechanical",
        outcome: "running",
        stage: "cycle",
        checks: { ci: "pending", semanticReview: "skipped", humanReview: "skipped", merge: "skipped" },
    });

    await recordWorkflowMetricImpl({
        category: "validation",
        event: "mechanical_validation_started",
        planName: "quick-fix",
        details: { maxRepairAttempts },
    });
    sessionValidationFeedback.emitStatus(
        hostedSession,
        buildValidationUserMessage({ kind: "quick_fix_start" }),
        "info",
        progress,
    );

    while (true) {
        progress = updateValidationProgress(progress, {
            outcome: "running",
            stage: "cycle",
            repairAttempt: repairAttempts > 0 ? repairAttempts : null,
            maxRepairAttempts: repairAttempts > 0 ? maxRepairAttempts : null,
        });
        sessionValidationFeedback.emitStatus(
            hostedSession,
            buildValidationUserMessage({
                kind: "quick_fix_running",
                attempt: repairAttempts,
                maxAttempts: maxRepairAttempts,
            }),
            "info",
            progress,
        );
        hostedSession.getManagedOperationCapability?.()?.assertLive();
        const ciOperationId = crypto.randomUUID();
        const ciResult = await localCI.run({
            hostedSession,
            cwd: validationCwd,
            affectedSince: quickFixRequiresFull ? undefined : workflow?.checkBaseTree,
            settingsPolicy: "exact-project",
            onCommandStart(_command, check) {
                progress = updateValidationProgress(progress, { stage: "ci", checks: { ci: "running" } });
                sessionValidationFeedback.emitStatus(
                    hostedSession,
                    buildValidationUserMessage({ kind: "ci_running", check }),
                    "info",
                    progress,
                );
            },
        });
        if (
            ciResult.kind === "completed" &&
            ciResult.check.coverage === "full" &&
            (ciResult.exitCode !== 0 || ciResult.timedOut)
        ) {
            quickFixRequiresFull = true;
        }

        if (ciResult.kind !== "skipped")
            await workflowMetrics.outcomes.capture(metricProjectRoot, {
                category: "validation",
                event: "validation_attempt",
                operationId: ciOperationId,
                attempt: repairAttempts + 1,
                phase: "mechanical",
                outcome:
                    ciResult.kind === "operational_failure"
                        ? "incomplete"
                        : ciResult.kind === "canceled"
                          ? "interrupted"
                          : ciResult.kind === "completed" && ciResult.exitCode === 0 && !ciResult.timedOut
                            ? "succeeded"
                            : "failed",
            });
        const decision = decideQuickFixMechanicalOutcome(ciResult, repairAttempts);
        if (decision.kind === "blocked") {
            progress = updateValidationProgress(progress, {
                outcome: "paused",
                stage: "terminal",
                message: decision.reason,
                checks: { ci: "canceled" },
            });
            sessionValidationFeedback.emitStatus(hostedSession, decision.reason, "warning", progress);
            await activateAgent(executionRoles.quickFixAgent);
            return { passed: false, attempts: repairAttempts, reason: decision.reason };
        }
        if (decision.kind === "canceled") {
            progress = updateValidationProgress(progress, {
                outcome: "paused",
                stage: "terminal",
                message: buildValidationUserMessage({ kind: "quick_fix_canceled" }),
                checks: { ci: "canceled" },
            });
            sessionValidationFeedback.emitStatus(
                hostedSession,
                buildValidationUserMessage({ kind: "quick_fix_canceled" }),
                false,
                progress,
            );
            await recordWorkflowMetricImpl({
                category: "validation",
                event: "mechanical_validation_finished",
                planName: "quick-fix",
                details: { passed: false, canceled: true, attempts: repairAttempts },
            });
            await activateAgent(executionRoles.quickFixAgent);
            return { passed: false, attempts: repairAttempts, reason: "canceled" };
        }
        if (decision.kind === "passed" || decision.kind === "skipped") {
            const skipped = decision.kind === "skipped";
            const message =
                ciResult.kind === "completed"
                    ? buildValidationUserMessage({ kind: "checks_passed", check: ciResult.check })
                    : buildValidationUserMessage({ kind: "checks_skipped" });
            progress = updateValidationProgress(progress, {
                stage: "cycle",
                checks: { ci: skipped ? "skipped" : "passed" },
            });
            sessionValidationFeedback.emitStatus(hostedSession, message, skipped ? "info" : "success", progress);
            if (!skipped)
                await recordWorkflowMetricImpl({
                    category: "validation",
                    event: "mechanical_validation_finished",
                    planName: "quick-fix",
                    details: { passed: true, attempts: repairAttempts },
                });
            if (workflowExecutionPreferences.read(workflow?.projectRoot ?? projectRoot).generateManualQaChecklist) {
                progress = updateValidationProgress(progress, {
                    outcome: "running",
                    stage: "manual_qa",
                    message: "Preparing QUICK_FIX manual QA checklist.",
                });
                sessionValidationFeedback.emitStatus(
                    hostedSession,
                    buildValidationUserMessage({ kind: "quick_fix_qa" }),
                    "info",
                    progress,
                );
                await presentManualQaChecklist({
                    hostedSession,
                    name: manualQaName,
                    classification: "QUICK_FIX",
                    context: `${manualQaContext}\n\n${skipped ? "Automated checks did not run." : message}`,
                    cwd: validationCwd,
                });
            }
            const finished = `Quick Fix complete. ${message}`;
            progress = completeValidationProgress(progress, true, finished);
            sessionValidationFeedback.emitStatus(hostedSession, finished, skipped ? "info" : "success", progress);
            await activateAgent(executionRoles.quickFixAgent);
            return { passed: !skipped, ...(skipped && { skipped: true }), attempts: repairAttempts };
        }

        if (decision.kind === "attempt_limit") {
            const reason = `QUICK_FIX Mechanical Validation failed after ${maxRepairAttempts} Engineer repair attempts.`;
            progress = completeValidationProgress(
                updateValidationProgress(progress, { checks: { ci: "failed" } }),
                false,
                buildValidationUserMessage({ kind: "quick_fix_failed", maxAttempts: maxRepairAttempts }),
            );
            sessionValidationFeedback.emitStatus(
                hostedSession,
                buildValidationUserMessage({ kind: "quick_fix_failed", maxAttempts: maxRepairAttempts }),
                true,
                progress,
            );
            await recordWorkflowMetricImpl({
                category: "validation",
                event: "mechanical_validation_finished",
                planName: "quick-fix",
                details: { passed: false, attempts: repairAttempts, reason: "max_repair_attempts" },
            });
            await activateAgent(executionRoles.quickFixAgent);
            return { passed: false, attempts: repairAttempts, reason };
        }

        repairAttempts++;
        await recordWorkflowMetricImpl({
            category: "validation",
            event: "mechanical_repair_dispatched",
            agentName: executionRoles.quickFixAgent,
            planName: "quick-fix",
            details: { repairAttempt: repairAttempts },
        });
        progress = updateValidationProgress(progress, {
            outcome: "running",
            stage: "engineer_repair",
            repairAttempt: repairAttempts,
            maxRepairAttempts,
            checks: { ci: "failed" },
        });
        sessionValidationFeedback.emitStatus(
            hostedSession,
            buildValidationUserMessage({
                kind: "quick_fix_repair",
                agent: agentRegistry.displayName(executionRoles.quickFixAgent, projectRoot),
                attempt: repairAttempts,
                maxAttempts: maxRepairAttempts,
            }),
            true,
            progress,
        );
        hostedSession.getManagedOperationCapability?.()?.assertLive();
        const roundId = crypto.randomUUID();
        const completed = await runCompletionGatedRepair({
            agentName: executionRoles.quickFixAgent,
            userRequest:
                "The no-plan QUICK_FIX failed Mechanical Validation. Fix the following CI errors, do not expand scope, " +
                "run appropriate verification, then call task_completed when the repair is complete. " +
                "If something blocks the repair, do not call task_completed: end your turn in plain text with what " +
                "you fixed and what stopped you. " +
                "The output below is a tail; the full log path is at its end. Read the log from the start when the tail shows timeouts, interrupted checks, or failures that could be caused by an earlier error. " +
                "If the repair involves tests, follow the write-tests skill for sound testing behavior:\n\n" +
                decision.output,
            sessionManager,
            cwd: validationCwd,
            hostedSession,
        });
        await workflowMetrics.outcomes.capture(metricProjectRoot, {
            category: "recovery",
            event: "repair_round",
            operationId: roundId,
            roundId,
            round: repairAttempts,
            phase: "mechanical",
            outcome: completed ? "succeeded" : "ongoing",
        });
        if (!completed) {
            const reason = `${agentRegistry.displayName(
                executionRoles.quickFixAgent,
                projectRoot,
            )} stopped on a blocker during the QUICK_FIX repair. Its last message says what stopped it.`;
            progress = updateValidationProgress(progress, {
                outcome: "paused",
                message: buildValidationUserMessage({
                    kind: "quick_fix_waiting",
                    agent: agentRegistry.displayName(executionRoles.quickFixAgent, projectRoot),
                }),
            });
            sessionValidationFeedback.emitStatus(
                hostedSession,
                buildValidationUserMessage({
                    kind: "quick_fix_waiting",
                    agent: agentRegistry.displayName(executionRoles.quickFixAgent, projectRoot),
                }),
                true,
                progress,
            );
            await recordWorkflowMetricImpl({
                category: "validation",
                event: "mechanical_validation_finished",
                planName: "quick-fix",
                details: { passed: false, attempts: repairAttempts, reason: "repair_without_task_completed" },
            });
            hostedSession.setActiveExecutionWorkflow(
                createPendingQuickFixRepair(
                    {
                        projectRoot,
                        executionCwd: validationCwd,
                        quickFixRequiresFull,
                        manualQaName,
                        manualQaContext,
                    },
                    workflow,
                ),
            );
            await activateAgent(executionRoles.quickFixAgent);
            return { passed: false, attempts: repairAttempts, reason };
        }
    }
}
