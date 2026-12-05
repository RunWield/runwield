import type { PlanStatus } from "@runwield/plans";
import type { ValidationRecoveryResult } from "@runwield/plans/controller-state";
import type { ValidationPhaseName } from "./state.ts";

export type UserActionChoice = "engineer_follow_up" | "retry" | "stop";

/** Describe a paused validation phase the host can try again. */
export function retryValidationLater(
    code: string,
    message: string,
    nextPhase?: ValidationRecoveryResult["nextPhase"],
): ValidationRecoveryResult {
    return { kind: "retry_later", code, message, action: "retry_later", ...(nextPhase ? { nextPhase } : {}) };
}

export type UserActionOption = {
    value: UserActionChoice;
    label: string;
    description?: string;
};

/** A pause for a decision only the user can make. */
export type UserActionPause = {
    /** One sentence, past tense: the thing that stopped. */
    whatHappened: string;
    /** One or two sentences, imperative: the user's move. */
    doThis: string;
    /** Optional paths or names the sentences refer to. */
    details?: string[];
    /** Optional choices. Defaults to Retry and Stop. */
    options?: UserActionOption[];
};

export const ValidationInteractionTypes = Object.freeze({
    SELECT: "select",
    TEXT: "text",
    CODE_REVIEW: "code_review",
});

export type ValidationInteractionType = (typeof ValidationInteractionTypes)[keyof typeof ValidationInteractionTypes];

/** Independent automatic repair budgets. Keep these separate so each can be tuned. */
export const CI_REPAIR_CYCLES = 3;
export const SEMANTIC_REVIEW_CYCLES = 3;

/**
 * How many phases one call may drive. Validation has three, and a repair can send
 * the Plan back to the start, so this bounds a pathological ping-pong without
 * capping any real run.
 */
export const MAX_PHASES_PER_CALL = 12;

/** Plan statuses visited during validation in the order the loop passes through them. */
export const VALIDATION_STATUS_ORDER = ["implemented", "validated_ci", "reviewed", "validated"];

/** The status a phase expects to find on the Plan it is about to run. */
export const PHASE_STATUS: Record<ValidationPhaseName, PlanStatus> = {
    mechanical: "implemented",
    semantic: "validated_ci",
    delivery: "reviewed",
};

/** How many times an Agent may be sent at the same merge before the user is asked. */
export const MAX_AGENT_MERGE_REPAIRS = 2;

/** The first two semantic rounds discover defects; later rounds verify repairs. */
export function semanticReviewMode(round: number): "discovery" | "verify" {
    return round <= 2 ? "discovery" : "verify";
}
