import process from "node:process";
import { generateGuidedReview } from "../../../apps/cli/cmd/guided-review/index.ts";
import { RuntimeUsageTotals } from "@runwield/session-runtime/events";
import type { GuidedReviewUsage } from "@runwield/browser-review/guided-review-protocol";
import { runWldJobCommand, type GuideProgress } from "@runwield/browser-review/routes/api/review-agent-handlers";

export type { GuideProgress };

/** The remote view must configure personal resources, settings and the laptop model registry first. */
export async function runRemoteGuideCommand(
    prompt: string,
    signal: AbortSignal,
    cwd: string,
    progress: GuideProgress = {},
) {
    // An explicit user command keeps its existing subprocess semantics.
    if (process.env["RUNWIELD_GUIDED_REVIEW_COMMAND"]) {
        return runWldJobCommand(prompt, signal, cwd, progress);
    }
    let usage: GuidedReviewUsage | undefined;
    const totals = new RuntimeUsageTotals();
    const result = await generateGuidedReview(prompt, {
        cwd,
        signal,
        inMemory: true,
        onUsage: (event) => {
            totals.add(event);
            usage = { ...totals.usage };
            progress.onUsage?.(event);
        },
    });
    return { ...result, ...(usage ? { usage, cost: { usd: usage.costUsd } } : {}) };
}
