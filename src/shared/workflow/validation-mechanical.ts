import { recordValidationLifecycleEvent } from "@runwield/workflow/validation-lifecycle";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordDeliveryEvidence } from "@runwield/workflow/delivery-evidence";
/**
 * @module shared/workflow/validation-mechanical
 * Repository CI and the repair loop that returns failures to the execution Agent.
 */

import { workflowMetrics } from "@runwield/workflow/metrics";
import { agentRegistry } from "@runwield/agents";

import type { AgentTurnOutcome, ValidationLocalCIResult } from "@runwield/workflow/host-contract";
import type { PhaseContext, ValidationLoopArgs, ValidationPhaseResult } from "./validation-types.ts";
import type { UserActionPause } from "@runwield/workflow/decisions";
import { getProjectRoot, preserveValidationContinuationState, resolvePhaseContext } from "./validation-context.ts";
import { CI_REPAIR_CYCLES, readCiAttempts } from "@runwield/workflow/decisions";
import type { UserActionOption } from "@runwield/workflow/decisions";
import { clampCycle, emitProgress, emitStatus, repairBlockedReason } from "@runwield/workflow/validation-feedback";
import { pauseForUserAction, requestInteraction } from "@runwield/workflow/interactions";
import { ValidationInteractionTypes } from "@runwield/workflow/decisions";
import { validationHostEvidence } from "@runwield/workflow/validation-host-evidence";
import { buildValidationUserMessage, candidateIdentity } from "@runwield/workflow/decisions";
import { validationRecovery } from "@runwield/workflow/validation-recovery";

import type { CiRunEvidence } from "@runwield/plans/controller-state";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { ValidationHostShutdown } from "@runwield/workflow/host-contract";

const { primary: primaryAgentIds } = agentRegistry.ids;

const ENGINEER_FOLLOW_UP_OPTIONS: UserActionOption[] = [
    { value: "engineer_follow_up", label: "Engineer follow-up" },
    { value: "retry", label: "Retry" },
    { value: "stop", label: "Stop" },
];

function adoptRecordedPlanState(
    args: ValidationLoopArgs,
    context: PhaseContext,
    attrs: Awaited<ReturnType<typeof recordValidationLifecycleEvent>>,
): void {
    args.triageMeta = attrs as ValidationLoopArgs["triageMeta"];
    context.workflowBase.triageMeta = args.triageMeta;
    const activeWorkflow = args.session.getActiveWorkflow();
    if (activeWorkflow?.planName === args.planName) {
        args.session.setActiveWorkflow({ ...activeWorkflow, triageMeta: args.triageMeta });
    }
}

function pausedResult(args: ValidationLoopArgs, context: PhaseContext, reason: string): ValidationPhaseResult {
    return { kind: "paused", planName: args.planName, projectRoot: context.projectRoot, reason };
}

async function handleMechanicalOperationalFailure(
    args: ValidationLoopArgs,
    context: PhaseContext,
    ciResult: Extract<ValidationLocalCIResult, { kind: "operational_failure" }>,
    operationalAttempt: number,
): Promise<{ kind: "retry" } | { kind: "done"; result: ValidationPhaseResult }> {
    const decision = validationRecovery.decide({
        failure: ciResult.failure,
        attempt: operationalAttempt,
        policy: validationRecovery.readRetryPolicy(context.projectRoot),
        nextPhase: "mechanical",
    });
    await workflowMetrics.outcomes.recordOperationalRecovery(args, context.projectRoot);
    emitStatus(args, decision.result.message, decision.action === "halt" ? "error" : "warning");
    if (decision.action === "retry" && args.hostTurn) {
        await validationHostEvidence.saveCheckpoint(args, { operationalAttempts: operationalAttempt });
        return {
            kind: "done",
            result: {
                kind: "paused",
                planName: args.planName,
                projectRoot: context.projectRoot,
                reason: decision.result.message,
                recovery: decision.result,
            },
        };
    }
    if (decision.action === "retry") {
        const wait = await validationRecovery.waitForRetry(args, decision.delayMs, "mechanical");
        if (wait === "completed") return { kind: "retry" };
        return {
            kind: "done",
            result: pausedResult(
                args,
                context,
                "Validation retry was canceled. Run this Plan again when you are ready.",
            ),
        };
    }
    return {
        kind: "done",
        result: {
            kind: decision.action === "halt" ? "failed" : "paused",
            planName: args.planName,
            projectRoot: context.projectRoot,
            reason: decision.result.message,
            recovery: decision.result,
        },
    };
}

async function requestEngineerFollowUpFeedback(
    args: ValidationLoopArgs,
    prompt: string,
    defaultValue: string,
): Promise<string | null> {
    const response = await requestInteraction(args, { type: ValidationInteractionTypes.TEXT, prompt, defaultValue });
    if (response.outcome !== "text") return null;
    return typeof response.value === "string" && response.value.trim() ? response.value.trim() : defaultValue;
}

async function continueLastRepairSession(
    args: ValidationLoopArgs,
    context: PhaseContext,
    prompt: string,
    defaultValue: string,
    evidence?: CiRunEvidence,
) {
    const feedback = await requestEngineerFollowUpFeedback(args, prompt, defaultValue);
    if (feedback === null) return null;
    const repairPrompt = validationHostEvidence.repair.prompt({
        executionCwd: context.executionCwd,
        repairCwd: context.executionCwd,
        worktreeId: context.worktreeId,
        worktreeBranch: context.worktreeBranch,
        worktreeBaseBranch: context.worktreeBaseBranch,
        repairsNeeded: [
            "Latest failed CI run:",
            ...(evidence ? [`Run ID: ${evidence.runId}`] : []),
            ...(evidence?.candidateIdentity ? [`Candidate: ${evidence.candidateIdentity}`] : []),
            defaultValue,
            "User follow-up:",
            feedback,
        ].join("\n\n"),
        completionInstruction:
            "Inspect the current files before editing. After completing the repair, call task_completed. RunWield will rerun the complete configured CI command; full validation remains pending.",
    });
    if (args.hostTurn) {
        return await validationHostEvidence.repair.wait(args, context, repairPrompt, "engineer_follow_up");
    }
    return await args.session.continueLastRepairTurn(repairPrompt);
}

async function reloadValidationPlanSnapshot(args: ValidationLoopArgs): Promise<ValidationPhaseResult | null> {
    const projectRoot = getProjectRoot(args);
    const activeWorkflow = args.session.getActiveWorkflow();
    const planCwd =
        activeWorkflow?.executionMode === "worktree" && activeWorkflow.executionCwd
            ? activeWorkflow.executionCwd
            : args.executionContext?.executionMode === "worktree" && args.executionContext.executionCwd
              ? args.executionContext.executionCwd
              : projectRoot;
    const plan = await checkoutPlanDocuments.open(planCwd).load(args.planName);
    if (!plan) {
        const message = buildValidationUserMessage({
            kind: "user_action",
            whatHappened: `The Plan "${args.planName}" is missing.`,
            doThis: "Restore it before retrying validation.",
        });
        emitStatus(args, message, "error");
        return { kind: "failed", planName: args.planName, projectRoot, reason: message };
    }
    args.triageMeta = plan.attrs as ValidationLoopArgs["triageMeta"];
    args.validationCheckpoint = plan.attrs.validationCheckpoint || undefined;
    args.planContent = plan.markdown;
    return null;
}

export async function runMechanicalValidationPhase(args: ValidationLoopArgs): Promise<ValidationPhaseResult> {
    let ciAttempts = readCiAttempts(args.triageMeta);
    let operationalAttempts = args.hostTurn ? args.validationCheckpoint?.operationalAttempts || 0 : 0;
    for (;;) {
        const reloadFailure = await reloadValidationPlanSnapshot(args);
        if (reloadFailure) return reloadFailure;
        const phase = await resolvePhaseContext(args);
        if (phase.kind === "blocked") return phase.result;
        ciAttempts = readCiAttempts(args.triageMeta);

        emitProgress(
            args,
            buildValidationUserMessage({ kind: "ci_running", cwd: phase.context.executionCwd }),
            "info",
            {
                outcome: "running",
                stage: "ci",
                repairAttempt: ciAttempts > 0 ? clampCycle(ciAttempts, CI_REPAIR_CYCLES) : null,
                maxRepairAttempts: ciAttempts > 0 ? CI_REPAIR_CYCLES : null,
                checks: { ci: "running" },
            },
        );
        const operationId = crypto.randomUUID();
        const pending = args.hostTurn && args.validationCheckpoint?.pendingCiDecision;
        const resumePending = pending && args.hostTurn?.resume?.kind === "decision" && !args.hostTurn.consumed;
        let ciEvidence: CiRunEvidence | undefined = resumePending ? pending.evidence : undefined;
        const captureCiEvidence = async () => {
            ciEvidence = {
                runId: operationId,
                ...(!phase.context.nonGitInPlace && {
                    candidateIdentity: candidateIdentity(
                        await getWorktreeReviewDiff(
                            phase.context.executionCwd,
                            phase.context.worktreeBaseBranch || "",
                            phase.context.worktreeBaseRef,
                        ),
                        args.planName,
                    ),
                }),
            };
        };
        let ciResult: ValidationLocalCIResult;
        if (resumePending) {
            ciResult = { kind: "completed", exitCode: 1, output: pending.failureReason };
        } else if (args.hostTurn) {
            if (pending) {
                await validationHostEvidence.saveCheckpoint(args, {
                    pendingCiDecision: undefined,
                    pendingHostDecision: undefined,
                    hostDecisionChoices: undefined,
                });
            }
            let commandResult = await workflowValidationCommand.run({
                cwd: phase.context.executionCwd,
                settingsPolicy: "exact-project",
                signal: args.hostTurn.signal,
                onCommandStart: captureCiEvidence,
            });
            if (commandResult.kind === "command_missing") {
                const response = await requestInteraction(args, {
                    type: ValidationInteractionTypes.TEXT,
                    prompt: buildValidationUserMessage({ kind: "validation_command_prompt" }),
                    allowEmpty: false,
                });
                await workflowValidationCommand.save(
                    phase.context.executionCwd,
                    String(response.value || ""),
                    "exact-project",
                );
                commandResult = await workflowValidationCommand.run({
                    cwd: phase.context.executionCwd,
                    settingsPolicy: "exact-project",
                    signal: args.hostTurn.signal,
                    onCommandStart: captureCiEvidence,
                });
            }
            if (commandResult.kind === "command_missing") throw new Error("Validation command is still missing.");
            ciResult = commandResult;
        } else ciResult = await args.localCI.run({ cwd: phase.context.executionCwd });
        if (ciResult.kind === "canceled" && args.hostTurn?.signal?.aborted) throw new ValidationHostShutdown();
        if (!resumePending) {
            await recordDeliveryEvidence(
                phase.context.projectRoot,
                args.planName,
                phase.context.worktreeId || "in-place",
                "ci",
                ciResult.kind === "completed" ? `Exit ${ciResult.exitCode}` : ciResult.kind,
                [
                    ...(ciEvidence ? [`Run ID: ${ciEvidence.runId}`] : []),
                    ...(ciEvidence?.candidateIdentity ? [`Candidate: ${ciEvidence.candidateIdentity}`] : []),
                    ciResult.output ? "````text\n" + ciResult.output + "\n````" : "No command output recorded.",
                ].join("\n\n"),
            );
            await workflowMetrics.outcomes.capture(phase.context.projectRoot, {
                category: "validation",
                event: "validation_attempt",
                operationId,
                attemptId: phase.context.worktreeId,
                planName: args.planName,
                attempt: ciAttempts + 1,
                phase: "mechanical",
                outcome:
                    ciResult.kind === "operational_failure"
                        ? "incomplete"
                        : ciResult.kind === "canceled"
                          ? "interrupted"
                          : ciResult.kind === "completed" && ciResult.exitCode === 0
                            ? "succeeded"
                            : "failed",
                session: args.session.metricsSession,
            });
            if (ciResult.kind === "operational_failure") {
                operationalAttempts += 1;
                const recovery = await handleMechanicalOperationalFailure(
                    args,
                    phase.context,
                    ciResult,
                    operationalAttempts,
                );
                if (recovery.kind === "retry") continue;
                return recovery.result;
            }
            operationalAttempts = 0;
            if (args.hostTurn && args.validationCheckpoint?.operationalAttempts) {
                await validationHostEvidence.saveCheckpoint(args, { operationalAttempts: 0 });
            }
        }
        if (ciResult.kind === "canceled") {
            const pause: UserActionPause = {
                whatHappened: `The tests for "${args.planName}" were stopped before they finished, so RunWield cannot tell yet whether the work is good.`,
                doThis: `Pick Engineer follow-up to return to the ${args.session.getAgentDisplayName(
                    phase.context.executionAgent,
                    phase.context.projectRoot,
                )} session, Retry to run them again now, or Stop to come back to this later.`,
                options: ENGINEER_FOLLOW_UP_OPTIONS,
            };
            const action = await pauseForUserAction(args, pause);
            if (action === "retry") continue;
            if (action === "engineer_follow_up") {
                return pauseForEngineerFollowUp(args, phase.context, pause.whatHappened);
            }
            return pausedResult(args, phase.context, `${pause.whatHappened} Run this Plan again when you are ready.`);
        }

        if (ciResult.kind === "completed" && ciResult.exitCode === 0) {
            await recordValidationLifecycleEvent(
                args,
                phase.context.projectRoot,
                "mechanical_validation_passed",
                "implemented",
            );
            preserveValidationContinuationState(args, phase.context);
            emitProgress(args, buildValidationUserMessage({ kind: "checks_passed" }), "success", {
                stage: "cycle",
                checks: { ci: "passed" },
            });
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: phase.context.projectRoot,
                reason: "Mechanical Validation passed.",
                continueValidation: true,
            };
        }

        const failureReason = getCiFailureReason(ciResult);
        if (ciAttempts >= CI_REPAIR_CYCLES) {
            const pause: UserActionPause = {
                whatHappened: `The tests for "${args.planName}" are still failing. ${args.session.getAgentDisplayName(
                    primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER,
                    phase.context.projectRoot,
                )} tried ${CI_REPAIR_CYCLES} times and could not get them passing.`,
                doThis: "Pick Engineer follow-up to reopen the last repair session, Retry only after you fixed the tests outside RunWield, or Stop to come back to this later.",
                details: [failureReason],
                options: ENGINEER_FOLLOW_UP_OPTIONS,
            };
            if (args.hostTurn && !resumePending) {
                await validationHostEvidence.saveCheckpoint(args, {
                    pendingCiDecision: { ciAttempts, failureReason, evidence: ciEvidence },
                });
            }
            const action = await pauseForUserAction(args, pause);
            if (args.hostTurn && action !== "engineer_follow_up") {
                await validationHostEvidence.saveCheckpoint(args, {
                    pendingCiDecision: undefined,
                    pendingHostDecision: undefined,
                    hostDecisionChoices: undefined,
                });
            }
            if (action === "retry") {
                continue;
            }
            if (action === "engineer_follow_up") {
                const followUp = await continueLastRepairSession(
                    args,
                    phase.context,
                    "Tell the Validation Repair Engineer what to try next.",
                    failureReason,
                    ciEvidence,
                );
                if (followUp?.completed) continue;
                return pausedResult(
                    args,
                    phase.context,
                    repairBlockedReason(args.session, phase.context.projectRoot, followUp?.blockerText),
                );
            }
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: phase.context.projectRoot,
                reason: `${pause.whatHappened} ${pause.doThis}`,
            };
        }
        const attrs = await recordValidationLifecycleEvent(
            args,
            phase.context.projectRoot,
            "mechanical_validation_failed",
            "implemented",
            failureReason,
            { mechanicalFailureKind: "ci", validationCheckpoint: args.validationCheckpoint },
        );
        adoptRecordedPlanState(args, phase.context, attrs);
        const repair = await dispatchCiRepair(args, phase.context, ciResult);
        if (!repair.completed) {
            const reason = repairBlockedReason(args.session, phase.context.projectRoot, repair.blockerText);
            emitStatus(
                args,
                buildValidationUserMessage({
                    kind: "user_action",
                    whatHappened: reason,
                    doThis: "Clear the blocker, then continue the repair. Validation resumes when it reports complete.",
                }),
                "warning",
            );
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: phase.context.projectRoot,
                reason,
                awaitingTaskCompletion: true,
            };
        }
    }
}

function pauseForEngineerFollowUp(
    args: ValidationLoopArgs,
    context: PhaseContext,
    reason: string,
): ValidationPhaseResult {
    args.session.setActiveWorkflow({ ...context.workflowBase });
    emitStatus(
        args,
        buildValidationUserMessage({
            kind: "engineer_follow_up",
            agent: args.session.getAgentDisplayName(primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER, context.projectRoot),
        }),
        "warning",
    );
    return {
        kind: "paused",
        planName: args.planName,
        projectRoot: context.projectRoot,
        reason: `Mechanical Validation paused for ${args.session.getAgentDisplayName(
            context.executionAgent,
            context.projectRoot,
        )} follow-up. ${reason}`,
        awaitingTaskCompletion: true,
    };
}

export async function dispatchCiRepair(
    args: ValidationLoopArgs,
    context: PhaseContext,
    ciResult: ValidationLocalCIResult,
): Promise<AgentTurnOutcome> {
    args.session.setActiveWorkflow({ ...context.workflowBase });
    emitProgress(
        args,
        buildValidationUserMessage({
            kind: "ci_repair",
            agent: args.session.getAgentDisplayName(primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER, context.projectRoot),
        }),
        "warning",
        { outcome: "running", stage: "engineer_repair", checks: { ci: "failed" } },
    );
    await recordDeliveryEvidence(
        context.projectRoot,
        args.planName,
        context.worktreeId || "in-place",
        "ci-repair",
        "Started",
    );
    const request = {
        kind: "validation" as const,
        agentName: primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER,
        userRequest: validationHostEvidence.repair.prompt({
            executionCwd: context.executionCwd,
            repairCwd: context.executionCwd,
            worktreeId: context.worktreeId,
            worktreeBranch: context.worktreeBranch,
            worktreeBaseBranch: context.worktreeBaseBranch,
            repairsNeeded:
                "The project failed CI validation. The failing command is configured in this repair checkout's `.wld/settings.json` as `verification_command`. " +
                "On a new project, that command can be the thing that is broken. Inspect `.wld/settings.json`; correct the command or implementation as needed. " +
                "Run focused checks for the reported failure before you call `task_completed`. Run the full configured command only when needed to diagnose the failure or explicitly requested by the user. " +
                "RunWield will independently reload `.wld/settings.json` and run the complete command after Task Completion; report that full validation as pending. " +
                "The output below is a tail; the full log path is at its end. Read the log from the start when the tail shows timeouts, interrupted checks, or failures that could be caused by an earlier error. " +
                "If the repair involves tests, follow the write-tests skill for sound testing behavior.\n\n" +
                getCiFailureReason(ciResult),
        }),
        cwd: context.executionCwd,
    };
    if (args.hostTurn) return await validationHostEvidence.repair.wait(args, context, request.userRequest, "ci");
    return await args.session.runIndependentRepairTurn(request);
}

export function getCiFailureReason(ciResult: ValidationLocalCIResult): string {
    if (ciResult.kind === "completed") return ciResult.output || "Mechanical Validation failed.";
    if (ciResult.kind === "canceled") return "Mechanical Validation was canceled.";
    return ciResult.failure.message;
}
