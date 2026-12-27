/**
 * @module task-completed
 * Custom tool for execution agents to declare they have finished their current
 * task. This returns a terminal outcome that lets the orchestrator advance the
 * active workflow.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { isPlanExecutionWorkflow, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { HostedSession } from "../hosted-session.ts";
import { agentRegistry } from "@runwield/agents";
import { executionRoles } from "@runwield/workflow/decisions";
import { recordAcceptedTaskCompletion } from "@runwield/workflow/completion-outbox";
import { readRequestAttemptEntries } from "@runwield/session-runtime/request-attempts";
import {
    clearPairCheckpoint,
    hasFinalPairAssent,
    recordPairCheckpointReport,
    restorePairExecutionState,
} from "@runwield/session-runtime/pair-checkpoints";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { readSavedRepairSegment } from "../execution-workflow-recovery.ts";

import {
    toolRegistry,
    type BrowserPreflightOutcome,
    type TaskCompletedReportKind,
    type ToolParameters,
} from "@runwield/tools";

const taskCompleted = toolRegistry.get("task_completed");

/** Session-bound outcomes that depend on execution and Pair checkpoint state. */
export type TaskCompletedDetails =
    | {
          outcome: "rejected";
          reason:
              | "execution_not_started"
              | "pair_execution_paused"
              | "wrong_execution_owner"
              | "stale_validation_repair"
              | "pair_final_checkpoint_pending"
              | "pair_checkpoint_context_unavailable"
              | "background_tasks_pending"
              | "background_cleanup_failed";
      }
    | {
          outcome: "pair_completion_checkpoint";
          checkpointId: string;
          checkpointNumber: number;
          decision: "pending";
      }
    | {
          outcome: "task_completed";
          message: string;
          noRepoChanges?: boolean;
          browserPreflightOutcome?: BrowserPreflightOutcome;
      };

type TaskCompletedResult = AgentToolResult<TaskCompletedDetails> & { terminate: boolean };

interface TaskCompletedToolOptions {
    hostedSession: HostedSession;
    agentName?: string;
    now?: () => number;
}

function normalizeAgentName(agentName: string): string {
    return agentName.trim().toLowerCase().replaceAll(" ", "-");
}

function isExecutionAgent(agentName: string): boolean {
    const normalized = normalizeAgentName(agentName);
    return normalized === executionRoles.quickFixAgent || executionRoles.isPlanRuntimeAgent(normalized);
}

function isValidationRepairAgent(agentName: string): boolean {
    const normalized = normalizeAgentName(agentName);
    return (
        normalized === agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER ||
        normalized === "validation-repair-engineer"
    );
}

function reportKindForAgent(agentName: string): TaskCompletedReportKind {
    const normalized = normalizeAgentName(agentName);
    if (normalized === "frontend-engineer") return "frontend-implementation";
    if (normalized === executionRoles.quickFixAgent) return "quick-fix-implementation";
    if (isExecutionAgent(normalized) || isValidationRepairAgent(normalized)) return "implementation";
    return "summary";
}

function isInitialPairCompletionCheckpoint(
    activeWorkflow: ActiveExecutionWorkflow | null | undefined,
): activeWorkflow is ActiveExecutionWorkflow {
    return Boolean(
        activeWorkflow &&
        activeWorkflow.collaborationStyle === "pair" &&
        activeWorkflow.validationContinuation !== true &&
        executionRoles.isPlanPolicyOwner(activeWorkflow.executionAgent),
    );
}

export function createTaskCompletedTool({
    hostedSession,
    agentName = "agent",
    now = () => Date.now(),
}: TaskCompletedToolOptions) {
    if (!hostedSession) throw new Error("createTaskCompletedTool: hostedSession is required");
    const targetHostedSession = hostedSession;
    const definition = taskCompleted.define(reportKindForAgent(agentName));
    return defineTool<typeof definition.parameters, TaskCompletedDetails>({
        ...definition,
        async execute(_toolCallId, params: ToolParameters<"task_completed">, _signal): Promise<TaskCompletedResult> {
            await Promise.resolve();
            const activeWorkflow = targetHostedSession.getActiveExecutionWorkflow?.();
            const normalizedAgentName = normalizeAgentName(agentName);
            if (activeWorkflow?.executionStarted === false) {
                return {
                    content: [
                        {
                            type: "text",
                            text: "task_completed rejected: active workflow execution has not started.",
                        },
                    ],
                    details: { outcome: "rejected", reason: "execution_not_started" },
                    terminate: false,
                };
            }
            if (activeWorkflow?.pairPauseReason) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `task_completed rejected: Pair Execution is paused (${activeWorkflow.pairPauseReason}); leave the Plan In Progress.`,
                        },
                    ],
                    details: { outcome: "rejected", reason: "pair_execution_paused" },
                    terminate: false,
                };
            }
            const completingOnBehalfOfOwner = isValidationRepairAgent(agentName);
            const runtimeOwner = executionRoles.activeRuntimeAgent(activeWorkflow);
            if (runtimeOwner && runtimeOwner !== normalizedAgentName && !completingOnBehalfOfOwner) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `task_completed rejected: active workflow owner is ${runtimeOwner}, not ${normalizedAgentName}.`,
                        },
                    ],
                    details: { outcome: "rejected", reason: "wrong_execution_owner" },
                    terminate: false,
                };
            }
            const report = taskCompleted.normalizeReport(params.message);
            const noRepoChanges =
                normalizedAgentName === executionRoles.quickFixAgent &&
                !isPlanExecutionWorkflow(activeWorkflow) &&
                activeWorkflow?.validationContinuation !== true &&
                "noRepoChanges" in params &&
                params.noRepoChanges === true
                    ? true
                    : undefined;
            const browserPreflightOutcome =
                "browserPreflightOutcome" in params ? params.browserPreflightOutcome : undefined;
            if (
                isInitialPairCompletionCheckpoint(activeWorkflow) &&
                !hasFinalPairAssent(targetHostedSession, activeWorkflow)
            ) {
                const currentCheckpoint = restorePairExecutionState(targetHostedSession);
                if (currentCheckpoint?.report.report.final && !currentCheckpoint.resolution) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: "Final Pair checkpoint is still pending. Wait for the user's direction before task completion.",
                            },
                        ],
                        details: { outcome: "rejected", reason: "pair_final_checkpoint_pending" },
                        terminate: true,
                    };
                }
                try {
                    const checkpoint = recordPairCheckpointReport({
                        hostedSession: targetHostedSession,
                        toolCallId: _toolCallId,
                        report: {
                            summary: report,
                            final: true,
                            ...(browserPreflightOutcome ? { browserPreflightOutcome } : {}),
                        },
                        timestampMs: now(),
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: [
                                    `**Pair checkpoint ${checkpoint.report.checkpointNumber} — final.**`,
                                    "",
                                    report,
                                    "",
                                    "Reply normally to ask a question, request a change, approve completion, stop, or switch to autonomous work.",
                                ].join("\n"),
                            },
                        ],
                        details: {
                            outcome: "pair_completion_checkpoint",
                            checkpointId: checkpoint.report.checkpointId,
                            checkpointNumber: checkpoint.report.checkpointNumber,
                            decision: "pending",
                        },
                        terminate: true,
                    };
                } catch {
                    return {
                        content: [
                            {
                                type: "text",
                                text: "Final Pair checkpoint could not be recorded. Task completion was not accepted.",
                            },
                        ],
                        details: { outcome: "rejected", reason: "pair_checkpoint_context_unavailable" },
                        terminate: false,
                    };
                }
            }
            const cycle = activeWorkflow
                ? JSON.stringify([
                      runtimeOwner,
                      activeWorkflow.planName,
                      activeWorkflow.executionAttemptStartedAtMs,
                      activeWorkflow.validationGeneration,
                      activeWorkflow.validationRepairGeneration,
                      activeWorkflow.validationContinuation,
                  ])
                : `request:${
                      (targetHostedSession.getRootSessionManager()?.getBranch
                          ? readRequestAttemptEntries(
                                targetHostedSession.getRootSessionManager() as Parameters<
                                    typeof readRequestAttemptEntries
                                >[0],
                            )
                                .filter((entry) => entry.dispatchKind !== "background_task_result")
                                .at(-1)?.requestId
                          : null) ||
                      targetHostedSession.getActiveTurnId() ||
                      "standalone"
                  }`;
            const running = targetHostedSession.backgroundTasks.runningTasks();
            if (running.length && targetHostedSession.warnBackgroundCompletion(cycle)) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `task_completed rejected: Background Tasks still running:\n${running
                                .map((task) => `- ${task.task_id} (${task.kind})`)
                                .join(
                                    "\n",
                                )}\nUse background_task status or cancel to check them. Another eligible task_completed call cancels remaining tasks and accepts completion.`,
                        },
                    ],
                    details: { outcome: "rejected", reason: "background_tasks_pending" },
                    terminate: false,
                };
            }
            try {
                await targetHostedSession.settleBackgroundTasksForCompletion();
            } catch (error) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `task_completed rejected: background cleanup failed: ${String(error)}`,
                        },
                    ],
                    details: { outcome: "rejected", reason: "background_cleanup_failed" },
                    terminate: false,
                };
            }
            if (
                completingOnBehalfOfOwner &&
                targetHostedSession.getRootAgentName() === agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER
            ) {
                const saved = readSavedRepairSegment(targetHostedSession)?.repair;
                if (saved) {
                    try {
                        if (
                            !activeWorkflow?.writer ||
                            activeWorkflow.validationRepairGeneration !== saved.repair.repairGeneration ||
                            saved.session.runwieldSessionId !==
                                targetHostedSession.getManagedMetadata()?.runwieldSessionId
                        )
                            throw new Error("This Session no longer owns the saved repair.");
                        await workflowSegmentHandoffs.repairCheckout(
                            activeWorkflow.projectRoot || targetHostedSession.cwd,
                            saved,
                            activeWorkflow.writer,
                        );
                    } catch (error) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `task_completed rejected: ${error instanceof Error ? error.message : String(error)}`,
                                },
                            ],
                            details: { outcome: "rejected", reason: "stale_validation_repair" },
                            terminate: false,
                        };
                    }
                }
            }
            targetHostedSession.resetBackgroundCompletionWarning();
            const timestampMs = now();
            recordAcceptedTaskCompletion({
                hostedSession: targetHostedSession,
                toolCallId: _toolCallId,
                agentName: normalizedAgentName,
                report,
                ...(noRepoChanges ? { noRepoChanges: true } : {}),
                timestampMs,
            });
            if (isInitialPairCompletionCheckpoint(activeWorkflow)) {
                clearPairCheckpoint(targetHostedSession, "task_completion_accepted", timestampMs);
            }
            sessionValidationFeedback.presentTaskCompletion(targetHostedSession, agentName, report, _toolCallId);
            await workflowMetrics.recording.record(
                {
                    category: "execution",
                    event: "task_completed",
                    agentName,
                    details: {
                        hasMessage: Boolean(params.message),
                        ...(noRepoChanges ? { noRepoChanges: true } : {}),
                    },
                },
                targetHostedSession.cwd,
            );
            const completedWorkflow = targetHostedSession.getActiveExecutionWorkflow?.() || activeWorkflow;
            if (
                normalizedAgentName === "frontend-engineer" &&
                completedWorkflow?.executionAgent === "frontend-engineer"
            ) {
                const startMs = completedWorkflow.executionAttemptStartedAtMs;
                const elapsedMs =
                    typeof startMs === "number" && Number.isFinite(startMs) && startMs >= 0
                        ? Math.max(0, Math.trunc(now() - startMs))
                        : undefined;
                await workflowMetrics.recording.record(
                    {
                        category: "execution",
                        event: "frontend_execution_completed",
                        details: {
                            phase: completedWorkflow.validationContinuation ? "validation_repair" : "implementation",
                            runtimeStyle: completedWorkflow.collaborationStyle || "autonomous",
                            checkpointCount: completedWorkflow.pairCheckpointCount || 0,
                            switchedToAutonomous: completedWorkflow.pairSwitchedToAutonomous === true,
                            capabilityLost: completedWorkflow.pairCapabilityLost === true,
                            browserPreflightOutcome,
                            elapsedMs,
                        },
                    },
                    targetHostedSession.cwd,
                );
            }

            return {
                content: [],
                details: {
                    outcome: "task_completed",
                    message: report,
                    ...(noRepoChanges ? { noRepoChanges: true } : {}),
                    ...(normalizedAgentName === "frontend-engineer" ? { browserPreflightOutcome } : {}),
                },
                terminate: true,
            };
        },
    });
}
