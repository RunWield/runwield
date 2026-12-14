import { agentTurnControl } from "@runwield/session-runtime/host/turn-control";
import { agentRegistry } from "@runwield/agents";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { HostedSession } from "@runwield/session-runtime/host";
import { getReviewerConfiguration, type ReviewerConfigurationOptions } from "./reviewer-configuration.ts";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { createLedger } from "@runwield/workflow/state";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { runReviewerRound } from "@runwield/workflow/validation-semantic";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import type { ValidationReviewOutcome } from "@runwield/workflow/host-contract";
import type { PhaseContext, ValidationLoopArgs } from "@runwield/workflow/validation-types";
import { buildValidationUserMessage } from "@runwield/workflow/decisions";

const { primary: primaryAgentIds } = agentRegistry.ids;

export interface StandaloneReviewerRequest extends ReviewerConfigurationOptions {
    cwd: string;
    planName: string;
    planContent: string;
    diffText: string;
    timeoutMs: number;
}

export interface StandaloneReviewerResult {
    kind: "complete" | "paused" | "failed" | "timeout";
    outcome?: ValidationReviewOutcome;
    reason?: string;
    nudgeAttempts: number;
}

/** Own the Session lifecycle for one standalone production discovery round. */
export async function runStandaloneReviewerRound(
    options: StandaloneReviewerRequest,
): Promise<StandaloneReviewerResult> {
    const selected = await getReviewerConfiguration(options);
    setExactProjectCustomSetting("workflowMetrics", true, options.cwd);
    modelPreferences.setCheckoutAgent(options.cwd, primaryAgentIds.REVIEWER, {
        model: `${selected.provider}/${selected.model}`,
        thinkingLevel: selected.thinkingLevel || undefined,
        temperature: selected.temperature,
    });
    const hosted = new HostedSession({ id: `reviewer-benchmark:${crypto.randomUUID()}`, cwd: options.cwd });
    let nudgeAttempts = 0;
    hosted.subscribeRuntimeEvents((event) => {
        if (
            event.type === "system_status" &&
            "message" in event &&
            typeof event.message === "string" &&
            event.message ===
                buildValidationUserMessage({ kind: "reviewer_nudge", round: 1, attempt: nudgeAttempts + 2 })
        )
            nudgeAttempts += 1;
    });
    const args: ValidationLoopArgs = {
        planName: options.planName,
        planContent: options.planContent,
        triageMeta: {},
        session: createValidationSessionPort(hosted),
        git: createGitPort(),
        localCI: { run: ({ cwd }) => sessionMechanicalValidation.run({ hostedSession: hosted, cwd }) },
        workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
    };
    const context: PhaseContext = {
        args,
        projectRoot: options.cwd,
        executionCwd: options.cwd,
        executionAgent: "engineer",
        nonGitInPlace: false,
        executionContext: {
            executionMode: "worktree",
            planName: options.planName,
            projectRoot: options.cwd,
            executionCwd: options.cwd,
            source: "explicit",
        },
        workflowBase: {
            planName: options.planName,
            triageMeta: {},
            executionAgent: "engineer",
            projectRoot: options.cwd,
            executionCwd: options.cwd,
        },
    };
    let timedOut = false;
    let cancellation: Promise<void> | undefined;
    const timer = setTimeout(() => {
        timedOut = true;
        agentTurnControl.abortActive(hosted);
        hosted.cancelActiveInteractions();
        // Disposal also closes the build-to-registration race: a late child cannot start a turn.
        cancellation = hosted.dispose();
    }, options.timeoutMs);
    let result: Pick<StandaloneReviewerResult, "kind" | "outcome" | "reason">;
    try {
        const round = await runReviewerRound(
            args,
            context,
            {
                semanticRound: 1,
                reviewLedger: createLedger(),
                repairBaselineTree: "",
                lastRepairReport: "",
            },
            "discovery",
            options.diffText,
        );
        result =
            round.kind === "complete"
                ? { kind: "complete", outcome: round.outcome }
                : round.kind === "failed"
                  ? { kind: "failed", reason: round.reason }
                  : { kind: round.result.kind === "failed" ? "failed" : "paused", reason: round.result.reason };
    } catch (error) {
        result = { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
    } finally {
        clearTimeout(timer);
        await cancellation;
        await hosted.dispose();
    }
    return {
        ...(timedOut ? ({ kind: "timeout", reason: `Reviewer exceeded ${options.timeoutMs} ms` } as const) : result),
        nudgeAttempts,
    };
}
