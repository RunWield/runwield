/**
 * @module shared/workflow/validation-emit
 * Status and progress-panel emission for the session-independent engine.
 *
 * The engine's only window onto the progress panel is the port: it reads the
 * current record, patches it, and hands it back through {@link emitStatus}. The
 * record and its update rules belong to Workflow.
 */

import {
    completeValidationProgress,
    createValidationProgress,
    updateValidationProgress,
    type ValidationProgressPatch,
    type ValidationProgressRecord,
} from "@runwield/workflow/state";
import type { ValidationLoopArgs } from "./validation-types.ts";
import { SEMANTIC_REVIEW_CYCLES } from "@runwield/workflow/decisions";
import { validationHostEvidence } from "@runwield/workflow/validation-host-evidence";
import { readCiAttempts } from "./validation-context.ts";
import { agentRegistry } from "@runwield/agents";
import { buildValidationUserMessage } from "@runwield/workflow/decisions";

/**
 * The pause text for a repair turn that stopped on a blocker instead of
 * reporting completion. The repair Agent's own words are the account of what
 * stopped it, so they travel with the pause.
 */
export function repairBlockedReason(args: ValidationLoopArgs, projectRoot: string, blockerText?: string): string {
    return buildValidationUserMessage({
        kind: "repair_blocked",
        agent: args.session.getAgentDisplayName(agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER, projectRoot),
        blockerText,
    });
}

/**
 * Keep the displayed round inside the advertised limit.
 *
 * A Retry hands out a fresh set of rounds without resetting how many have run, so
 * the raw count legitimately passes the maximum; showing "round 4/3" would just
 * look broken. The total is what carries the real number.
 */
export function clampCycle(cycle: number, maximum = SEMANTIC_REVIEW_CYCLES): number {
    return Math.min(Math.max(1, cycle), maximum);
}

/**
 * Where a run picks up when nothing is held in memory.
 *
 * Status is the right answer for exactly this moment and no other: a fresh call
 * knows only what the Plan durably records, so the checks already behind the
 * current status are marked passed and the rest are left pending.
 */
export function seedProgressForStatus(args: ValidationLoopArgs): ValidationProgressRecord {
    const status = args.triageMeta.status;
    const semanticDone = status === "reviewed";
    const ciDone =
        semanticDone ||
        status === "validated_ci" ||
        (status === "implemented" && args.triageMeta.validationPhase === "semantic");
    const rounds = validationHostEvidence.reviewer.readLegacyRound(args.triageMeta);
    return createValidationProgress({
        kind: "workflow",
        outcome: "running",
        // Deliberately neutral. A stage has to agree with its own check — naming
        // `semantic_review` before the reviewer has started is rejected outright —
        // so the seed only says which checks are already behind us, and the first
        // real emit of a phase names the stage as it begins.
        stage: "cycle",
        cycle: clampCycle(rounds + 1),
        maxCycles: SEMANTIC_REVIEW_CYCLES,
        // Rounds and repairs both count as passes through the loop, so a user Retry
        // that resets the round counter still reads as forward motion rather than
        // starting over at one.
        totalCycle: rounds + readCiAttempts(args.triageMeta) + 1,
        checks: {
            ci: ciDone ? "passed" : "pending",
            semanticReview: semanticDone ? "passed" : ciDone ? "running" : "pending",
            humanReview: semanticDone ? "running" : "pending",
            merge: "pending",
        },
    });
}

/**
 * Say something to the user, carrying the validation panel with it.
 *
 * Every line the loop emits goes through here, and every one of them re-sends the
 * progress the session is currently holding. That is what keeps the panel pinned
 * for the whole run rather than only on the lines that happen to change a stage.
 */
export function emitStatus(
    args: ValidationLoopArgs,
    message: string,
    level: "info" | "success" | "warning" | "error" = "info",
    progress?: ValidationProgressRecord,
): void {
    args.session.emitStatus(message, level, progress);
}

/**
 * Move the loop's position and announce it.
 *
 * The patch applies to wherever the session already is, so checks accumulate
 * across phases within a run. On a cold start there is nothing to patch and the
 * position is seeded from the Plan's status by {@link seedProgressForStatus}.
 */
export function emitProgress(
    args: ValidationLoopArgs,
    message: string,
    level: "info" | "success" | "warning" | "error",
    patch: ValidationProgressPatch,
): void {
    const current = args.session.getCurrentProgress() || seedProgressForStatus(args);
    const next = updateValidationProgress(current, patch);
    // The total counts passes through the loop, so it can never sit below the round
    // it is qualifying. Rounds advance within a run while the total was seeded once
    // from durable counters, which is how the panel came to read "round 2/3 (total 1)".
    const total = Math.max(next.totalCycle || 0, next.cycle || 0, current.totalCycle || 0);
    emitStatus(args, message, level, total > 0 ? { ...next, totalCycle: total } : next);
}

/**
 * Close the panel out on a run that stopped.
 *
 * Terminal outcomes have to be internally consistent — no check left pending, none
 * left running — which is what {@link completeValidationProgress} settles. Patching
 * `outcome: "failed"` directly leaves the record contradicting itself and the event
 * is rejected, taking the whole halt path down with it.
 */
export function emitHalted(args: ValidationLoopArgs, message: string, reason: string): void {
    args.session.clearPosition(args.planName);
    const current = args.session.getCurrentProgress() || seedProgressForStatus(args);
    // A failed run has to name what failed. Checks caught mid-flight settle to
    // `failed` on their own; a halt that lands before anything started has nothing
    // to settle, and CI is the gate it never got through.
    const settled = Object.values(current.checks).some((check) => check === "running" || check === "failed")
        ? current
        : updateValidationProgress(current, { checks: { ci: "failed" } });
    emitStatus(args, message, "error", completeValidationProgress(settled, false, reason));
}
