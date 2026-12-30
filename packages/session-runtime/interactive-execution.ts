import {
    SetupMovedHistory,
    SetupRejected,
    STARTUP_SETUP_REPAIR_LIMIT,
    workflowExecutionSetup,
} from "@runwield/workflow/execution-setup";
import { buildSetupRepairPrompt } from "@runwield/workflow/validation-repair-prompt";
import { createValidationSessionPort } from "./validation-session-adapter.ts";
import { planTakeoverPrompt, takeoverConfirmed } from "@runwield/workflow/plan-takeover";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { WorkflowAttempt } from "@runwield/workflow";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { ExecutionStartCanceled } from "@runwield/workflow/execution-start";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { acknowledgeTaskCompletion, releaseTaskCompletion } from "@runwield/workflow/completion-outbox";
import { executionRoles, type PostExecutionReport } from "@runwield/workflow/decisions";
import { loadPlanActionEvidence, planActionEvidenceMismatch } from "@runwield/workflow/plan-actions";
import { workflowSegmentHandoffs, type ExecutionSegmentContinuation } from "@runwield/workflow/segment-handoff";
import { planTriage, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import { emitSystemStatus, type HostedSession } from "./host.ts";
import { runEngineerWithPlan, runEngineerWithSegmentHandoff, type EngineerTurnResult } from "./execution-agent.ts";
import { sessionExecutionPreparationHost, sessionExecutionSetupInteraction } from "./execution-setup.ts";
import type { RuntimeExecutePlanOptions } from "./runtime/workflow-options.ts";

/** Outcome of a native execution turn or a prepared handoff to its next segment. */
export interface PlanExecutionResult extends PostExecutionReport {
    paused?: boolean;
    checkpointPending?: boolean;
    checkpointId?: string;
    canceled?: boolean;
    intentionalComplete?: boolean;
    intentionalCompleteReason?: string;
    message?: string;
    feedback?: string;
    pauseReason?: "stop" | "canceled";
    completionReport?: string;
    executionContext?: ActiveExecutionWorkflow;
    executionSegmentHandoff?: import("@runwield/workflow/segment-handoff").ExecutionSegmentContinuation;
}

/** Execution request with an identified Plan and live Session. */
export interface ExecutePlanOptions extends Omit<
    RuntimeExecutePlanOptions,
    "planName" | "initialRequest" | "planContent"
> {
    planName: string;
    hostedSession: HostedSession;
}

export interface PreparedPlanSegmentHandoffOptions {
    continuation: ExecutionSegmentContinuation;
    sessionManager?: SessionManager;
    hostedSession: HostedSession;
}

function stopped(error: Error | string, executionContext?: ActiveExecutionWorkflow): PlanExecutionResult {
    return {
        executionComplete: false,
        repairRequired: true,
        error: error instanceof Error ? error.message : error,
        executionContext,
    };
}

async function settle(
    session: HostedSession,
    attempt: WorkflowAttempt,
    result: EngineerTurnResult,
): Promise<PlanExecutionResult> {
    const executionContext = attempt.state;
    if (!result.completed) {
        const { paused, pauseReason, checkpointId, checkpointPending, error } = result;
        const { executionId, projectRoot, planName, triageMeta } = executionContext;
        if (executionId && projectRoot && triageMeta.planId) {
            await workflowMetrics.outcomes
                .capture(projectRoot, {
                    category: "execution",
                    event: "plan_execution_result",
                    operationId: executionId,
                    attemptId: executionId,
                    planId: triageMeta.planId,
                    planName,
                    session,
                    outcome: "ongoing",
                })
                .catch(() => {});
        }
        return {
            executionComplete: false,
            repairRequired: false,
            executionContext,
            paused,
            pauseReason,
            checkpointId,
            checkpointPending,
            error,
        };
    }
    const { completionReport, completionClaim } = result;
    try {
        session.getManagedOperationCapability?.()?.assertLive();
        const reported = completionClaim?.workflow;
        if (
            reported &&
            (reported.executionId !== executionContext.executionId ||
                reported.triageMeta.planId !== executionContext.triageMeta.planId)
        ) {
            throw new Error("The completion belongs to another execution.");
        }
        const { adjustment } = await attempt.acceptCompletion({ executionReport: completionReport });
        if (adjustment)
            emitSystemStatus(session, `Git hook adjusted: ${adjustment.files.join(", ")}.`, { header: "RunWield" });
        // The saved checkpoint owns any hook rejection. Validation now handles the repair.
        if (completionClaim) acknowledgeTaskCompletion(session, completionClaim);
        return { executionComplete: true, repairRequired: false, executionContext, completionReport };
    } catch (error) {
        if (completionClaim) releaseTaskCompletion(session, completionClaim);
        return stopped(error instanceof Error ? error : String(error), executionContext);
    }
}

function announce(session: HostedSession, workflow: ActiveExecutionWorkflow) {
    const agent = executionRoles.planRuntimeAgent(workflow.executionAgent);
    emitSystemStatus(session, `Starting ${agentRegistry.displayName(agent, session.cwd)}...`, { header: "RunWield" });
}

/** Bind the reviewed Plan to its writer and execution before switching Session segments. */
export async function executePlan(options: ExecutePlanOptions): Promise<PlanExecutionResult> {
    const { hostedSession: session, planName, approvalEvidence: approval, reviewImages, reviewFeedback } = options;
    try {
        session.getManagedOperationCapability?.()?.assertLive();
        const project = projects.inspect(session.cwd);
        if (!project) return stopped("Select a saved Project before starting a Plan.");
        const { plans } = openPlanStore(project);
        const selected = await plans.get(approval?.planId ?? options.triageMeta?.planId ?? planName);
        if (
            selected.name !== planName ||
            selected.archived ||
            (options.triageMeta?.planId && selected.id !== options.triageMeta.planId)
        )
            return stopped("The selected Plan changed. Refresh before starting.");
        const managed = session.getManagedMetadata?.();
        if (options.prepareSegmentHandoff && !managed?.runwieldSessionId)
            return stopped("A saved Session is required for handoff.");
        const observed = await loadPlanActionEvidence(session.cwd, selected.id);
        if (observed.kind !== "success") return stopped(observed.message);
        if (
            planRevision(selected) !== observed.evidence.revision ||
            (approval && planActionEvidenceMismatch(observed.evidence, approval))
        )
            return stopped("The reviewed Plan or its worktree changed. Refresh before starting.");
        const triage = planTriage(selected);
        const collaboration = executionRoles.collaboration(
            {
                executionAgent: triage.executionAgent ?? "engineer",
                collaborationRecommendation: triage.collaborationRecommendation ?? "autonomous",
            },
            Boolean(session.getInteractionAdapter?.()),
        );
        if (collaboration.resolutionReason === "canonical_pair_unavailable")
            emitSystemStatus(session, "Pair execution is unavailable in this host. Continuing autonomously.", {
                header: "RunWield",
            });
        const workflow = await openCheckoutWorkflow({
            cwd: session.cwd,
            planId: selected.id,
            planName,
            projectId: project.id,
        });
        const executionHost = sessionExecutionPreparationHost(session);
        let expectedRevision = observed.evidence.revision;
        let retryAfterRepair = false;
        let repairLocalCommandBaseline: string | null | undefined;
        let repairs = 0;
        let attempt: WorkflowAttempt;
        while (true) {
            try {
                attempt = await workflow.startOrResume({
                    hostedSession: session,
                    executionHost,
                    expectedRevision,
                    reviewOperationId: approval?.reviewOperationId,
                    collaborationStyle: collaboration.style,
                    collaborationRecommendation: collaboration.recommendation,
                    retryAfterRepair,
                    repairLocalCommandBaseline,
                });
                break;
            } catch (error) {
                if (!(error instanceof SetupRejected || error instanceof SetupMovedHistory)) throw error;
                const ready = await plans.get(selected.id);
                if (
                    ready.body !== selected.body ||
                    ready.state.approvedHash !== approvalHash(selected.body) ||
                    ready.state.status !== "ready_for_work" ||
                    ready.state.executionId
                )
                    throw error;
                expectedRevision = planRevision(ready);
                const pausedSetup = { ...stopped(error), paused: true };
                const options = [
                    ...(error instanceof SetupRejected ? [{ value: "continue", label: "Try another repair" }] : []),
                    { value: "edit_command", label: "Edit the setup command" },
                    { value: "stop", label: "Stop" },
                ];
                if (error instanceof SetupMovedHistory || repairs >= STARTUP_SETUP_REPAIR_LIMIT) {
                    const answer = await executionHost.requestInteraction({
                        type: "select",
                        prompt: error.message,
                        options,
                    });
                    if (answer.outcome !== "selected" || answer.value === "stop") return pausedSetup;
                    if (answer.value === "edit_command") {
                        const command = await sessionExecutionSetupInteraction(session).requestCommand({
                            prompt: "Enter the Project setup command, or leave it empty to skip setup.",
                            defaultValue: error.command,
                        });
                        if (command === null) return pausedSetup;
                        executionHost.assertLive();
                        workflowExecutionSetup.saveApprovedCommand(project.root, command);
                        repairLocalCommandBaseline = undefined;
                        retryAfterRepair = true;
                        continue;
                    }
                    if (answer.value !== "continue") return pausedSetup;
                }
                if (!(error instanceof SetupRejected)) return pausedSetup;
                repairLocalCommandBaseline = workflowExecutionSetup.readLocalCommand(error.cwd);
                const repair = await createValidationSessionPort(session).runIndependentRepairTurn({
                    kind: "validation",
                    agentName: agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER,
                    cwd: error.cwd,
                    userRequest: buildSetupRepairPrompt({
                        executionCwd: error.cwd,
                        repairCwd: error.cwd,
                        command: error.command,
                        exitCode: error.exitCode,
                        output: error.output,
                    }),
                });
                if (!repair.completed) return { ...stopped(repair.blockerText || error.message), paused: true };
                repairs++;
                executionHost.assertLive();
                retryAfterRepair = true;
            }
        }
        const active = attempt.state;
        if (active.setupHookAdjustment)
            emitSystemStatus(session, `Worktree setup adjusted: ${active.setupHookAdjustment.files.join(", ")}.`, {
                header: "RunWield",
            });
        if (!active.writer || !active.executionCwd)
            return stopped("The execution writer or checkout is missing.", active);
        const current = await plans.checkWriter(active.writer);
        if (
            current.state.executionId !== active.executionId ||
            current.state.approvedHash !== approvalHash(current.body)
        )
            return stopped("The Plan changed after execution preparation.", active);
        if (options.prepareSegmentHandoff && managed) {
            const prepared = await loadPlanActionEvidence(session.cwd, current.id);
            if (prepared.kind !== "success") return stopped(prepared.message, active);
            if (prepared.evidence.revision !== planRevision(current))
                return stopped("Refresh the changed Plan before starting.", active);
            return {
                executionComplete: false,
                repairRequired: false,
                executionContext: active,
                executionSegmentHandoff: workflowSegmentHandoffs.prepareExecution({
                    runwieldSessionId: managed.runwieldSessionId,
                    planId: current.id,
                    planName,
                    approvedRevision: current.state.approvedHash,
                    approvedStatus: observed.evidence.status,
                    approvedMarkdown: current.body,
                    approvalFeedback: reviewFeedback,
                    approvalImages: options.approvalImageSegmentId ? undefined : reviewImages,
                    approvalImageSegmentId: options.approvalImageSegmentId,
                    approvalPrototypeAnnotations: options.reviewPrototypeAnnotations,
                    reviewOperationId: approval?.reviewOperationId,
                    preparedEvidence: prepared.evidence,
                    activeWorkflow: active,
                    executionOwner: executionRoles.planRuntimeAgent(active.executionAgent),
                    collaborationStyle: collaboration.style,
                    collaborationRecommendation: collaboration.recommendation,
                }),
            };
        }
        announce(session, active);
        const turn = await runEngineerWithPlan(
            planName,
            current.body,
            options.sessionManager,
            active.executionCwd,
            session,
            project.root,
            options.routerMessage,
            reviewFeedback,
            reviewImages,
            active.executionAgent,
            options.resumePreviousRequest &&
                !active.worktreeRecreated &&
                selected.state.executionId === active.executionId,
            options.reviewPrototypeAnnotations,
        );
        return await settle(session, attempt, turn);
    } catch (error) {
        if (error instanceof ExecutionStartCanceled) {
            emitSystemStatus(session, error.message, { header: "RunWield" });
            return { executionComplete: false, repairRequired: false, canceled: true };
        }
        const message = error instanceof Error ? error.message : String(error);
        emitSystemStatus(session, message, { level: "error", header: "RunWield" });
        return stopped(message);
    }
}

export async function executePreparedPlanSegmentHandoff(
    options: PreparedPlanSegmentHandoffOptions,
): Promise<PlanExecutionResult> {
    const { hostedSession: session, continuation } = options;
    session.getManagedOperationCapability?.()?.assertLive();
    const active = continuation.activeWorkflow;
    const project = projects.inspect(session.cwd);
    if (!project || project.id !== (active.project?.id ?? session.getManagedMetadata()?.projectId))
        return stopped("The execution Project changed.");
    const { plans } = openPlanStore(project);
    let writer = active.writer;
    if (writer) {
        try {
            await plans.checkWriter(writer);
        } catch (error) {
            if (!(error instanceof Error) || error.message !== "Plan lock lost") throw error;
            writer = undefined;
        }
    }
    const needsWriter = !writer;
    const host = sessionExecutionPreparationHost(session);
    writer ??= await plans.lock(continuation.plan.planId, "execution continuation", async (owner) => {
        const response = await host.requestInteraction({
            type: "select",
            ...planTakeoverPrompt(continuation.plan.planName, owner),
        });
        host.assertLive();
        return response.outcome === "selected" && takeoverConfirmed(response.value);
    });
    let adopted = false;
    try {
        host.assertLive();
        const current = await plans.checkWriter(writer);
        if (
            planRevision(current) !== continuation.preparedEvidence.revision ||
            current.state.approvedHash !== approvalHash(continuation.plan.markdown) ||
            current.id !== continuation.plan.planId ||
            current.state.executionId !== active.executionId
        )
            return stopped("The prepared Plan changed. Refresh the Plan before continuing.");
        const workflow = await openCheckoutWorkflow({
            cwd: session.cwd,
            planName: current.name,
            planId: current.id,
            projectId: project.id,
        });
        const attempt = await workflow.resumeSavedAttempt({ workflow: { ...active, writer }, hostedSession: session });
        session.setActiveExecutionWorkflow(attempt.state);
        adopted = true;
        announce(session, attempt.state);
        return settle(session, attempt, await runEngineerWithSegmentHandoff(options));
    } finally {
        if (needsWriter && !adopted) await plans.unlock(writer).catch(() => {});
    }
}
