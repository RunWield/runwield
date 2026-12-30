/** Progress updates and user feedback during validation. */
import { PlanStatuses } from "@runwield/plan-lifecycle";
import {
    completeValidationProgress,
    createValidationProgress,
    updateValidationProgress,
    type ValidationProgressPatch,
    type ValidationProgressRecord,
    type TriageMeta,
} from "./state.ts";
import type { ValidationSessionPort, ValidationStatusLevel, ValidationStatusOptions } from "./host-contract.ts";
import { readCiAttempts, SEMANTIC_REVIEW_CYCLES } from "./validation-policy.ts";
import { agentRegistry } from "@runwield/agents";
import { buildValidationUserMessage, validationUserMessage } from "./validation-user-messages.ts";

/** The host capability that publishes validation status. */
export interface ValidationStatusContext {
    session: Pick<ValidationSessionPort, "emitStatus">;
}

/** Plan state and feedback operations needed to present an active run. */
export interface ValidationProgressContext extends ValidationStatusContext {
    triageMeta: TriageMeta;
    session: Pick<ValidationSessionPort, "emitStatus" | "getCurrentProgress">;
}

/** Progress plus the host's position for terminal failure. */
export interface HaltedValidationContext extends ValidationProgressContext {
    planName: string;
    session: ValidationProgressContext["session"] & Pick<ValidationSessionPort, "clearPosition">;
}

/** The pause text for a repair turn that stopped on a blocker instead of
 * reporting completion. The repair Agent's own words are the account of what
 * stopped it, so they travel with the pause.
 */
export function repairBlockedReason(
    session: Pick<ValidationSessionPort, "getAgentDisplayName">,
    projectRoot: string,
    blockerText?: string,
): string {
    return buildValidationUserMessage({
        kind: "repair_blocked",
        agent: session.getAgentDisplayName(agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER, projectRoot),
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
function seedProgressForStatus(triageMeta: TriageMeta): ValidationProgressRecord {
    const status = triageMeta.status;
    const semanticDone = status === PlanStatuses.REVIEWED;
    const ciDone =
        semanticDone ||
        status === "validated_ci" ||
        (status === PlanStatuses.IMPLEMENTED && triageMeta.validationPhase === "semantic");
    const rounds = triageMeta.validationSemanticRounds ?? 0;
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
        totalCycle: rounds + readCiAttempts(triageMeta) + 1,
        checks: {
            ci: triageMeta.validationCiSkipped ? "skipped" : ciDone ? "passed" : "pending",
            semanticReview: semanticDone ? "passed" : ciDone ? "running" : "pending",
            humanReview: semanticDone ? "running" : "pending",
            merge: "pending",
        },
    });
}

/**
 * Say something to the user, carrying the validation panel with it.
 *
 * When progress is absent, the adapter decides how to carry its current panel.
 */
export function emitStatus(
    args: ValidationStatusContext,
    message: string,
    level: ValidationStatusLevel = "info",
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
    args: ValidationProgressContext,
    message: string,
    level: ValidationStatusLevel,
    patch: ValidationProgressPatch,
    options?: ValidationStatusOptions,
): void {
    const current = args.session.getCurrentProgress() || seedProgressForStatus(args.triageMeta);
    const next = updateValidationProgress(current, patch);
    if (args.triageMeta.validationCiSkipped && !patch.checks?.ci) next.checks.ci = "skipped";
    // The total counts passes through the loop, so it can never sit below the round
    // it is qualifying. Rounds advance within a run while the total was seeded once
    // from durable counters, which is how the panel came to read "round 2/3 (total 1)".
    const total = Math.max(next.totalCycle || 0, next.cycle || 0, current.totalCycle || 0);
    args.session.emitStatus(message, level, total > 0 ? { ...next, totalCycle: total } : next, options);
}

/**
 * Close the panel out on a run that stopped.
 *
 * Terminal outcomes have to be internally consistent — no check left pending, none
 * left running — which is what {@link completeValidationProgress} settles. Patching
 * `outcome: "failed"` directly leaves the record contradicting itself and the event
 * is rejected, taking the whole halt path down with it.
 */
export function emitHalted(args: HaltedValidationContext, message: string, reason: string): void {
    args.session.clearPosition(args.planName);
    const current = args.session.getCurrentProgress() || seedProgressForStatus(args.triageMeta);
    // A failed run has to name what failed. Checks caught mid-flight settle to
    // `failed` on their own; a halt that lands before anything started has nothing
    // to settle, and CI is the gate it never got through.
    const settled = Object.values(current.checks).some((check) => check === "running" || check === "failed")
        ? current
        : updateValidationProgress(current, { checks: { ci: "failed" } });
    emitStatus(args, message, "error", completeValidationProgress(settled, false, reason));
}

/** Display a settled pause. A missing panel yields only a status line. */
export function emitPausedProgress(args: ValidationProgressContext, reason?: string): void {
    const current = args.session.getCurrentProgress();
    const message = reason || validationUserMessage("retry_pause");
    if (!current) {
        emitStatus(args, message, "warning");
        return;
    }
    if (current.outcome !== "running") return;
    emitProgress(args, message, "warning", {
        outcome: "paused",
        stage: "terminal",
        message,
        checks: {
            ci: current.checks.ci === "running" ? "canceled" : current.checks.ci,
            semanticReview: current.checks.semanticReview === "running" ? "canceled" : current.checks.semanticReview,
            humanReview: current.checks.humanReview === "running" ? "canceled" : current.checks.humanReview,
            merge: current.checks.merge === "running" ? "canceled" : current.checks.merge,
        },
    });
}
