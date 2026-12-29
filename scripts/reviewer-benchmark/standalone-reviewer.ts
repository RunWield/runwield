import { createHash } from "node:crypto";
import { agentTurnControl } from "@runwield/session-runtime/host/turn-control";
import { agentRegistry } from "@runwield/agents";
import { HostedSession } from "@runwield/session-runtime/host";
import { getReviewerConfiguration, type ReviewerConfigurationOptions } from "./reviewer-configuration.ts";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { createLedger } from "@runwield/workflow/state";
import { ReviewerPaused, runSemanticReviewer, reviewerPrompt } from "@runwield/workflow/validation-semantic";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import type { ValidationReviewOutcome } from "@runwield/workflow/host-contract";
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
                buildValidationUserMessage({ kind: "reviewer_nudge", round: 1, attempt: nudgeAttempts + 1 })
        )
            nudgeAttempts += 1;
    });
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
        const ledger = createLedger();
        const outcome = await runSemanticReviewer(
            createValidationSessionPort(hosted),
            {
                kind: "reviewer",
                identity: {
                    attemptId: crypto.randomUUID(),
                    generation: crypto.randomUUID(),
                    semanticRound: 1,
                    reviewMode: "discovery",
                    correctionCount: 0,
                    diffHash: createHash("sha256").update(options.diffText).digest("hex"),
                },
                cwd: options.cwd,
                reviewMode: "discovery",
                requiredScope: "full",
                fullDiff: options.diffText,
                repairDiff: "",
                inherited: [],
                prompt: reviewerPrompt(options.planContent, options.diffText, ledger),
            },
            ledger,
        );
        result = { kind: "complete", outcome };
    } catch (error) {
        result = {
            kind: error instanceof ReviewerPaused ? "paused" : "failed",
            reason: error instanceof Error ? error.message : String(error),
        };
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
