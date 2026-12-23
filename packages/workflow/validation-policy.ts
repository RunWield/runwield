import { PlanStatuses } from "@runwield/plan-lifecycle";
import type { TriageMeta } from "./state.ts";
import type { ValidationPhaseName } from "./state.ts";

export const ValidationInteractionTypes = Object.freeze({
    SELECT: "select",
    TEXT: "text",
    CODE_REVIEW: "code_review",
});

export type ValidationInteractionType = (typeof ValidationInteractionTypes)[keyof typeof ValidationInteractionTypes];

/** Independent automatic repair budgets. Keep these separate so each can be tuned. */
export const CI_REPAIR_CYCLES = 3;
export const SEMANTIC_REVIEW_CYCLES = 3;

// An extra AI review includes its repair if the Reviewer requests changes.
export const extraValidationOperations = ["ci_repair", "ai_review"] as const;
export type ExtraValidationOperation = (typeof extraValidationOperations)[number];

/** Plan statuses visited during validation in the order the loop passes through them. */
export const VALIDATION_STATUS_ORDER = [PlanStatuses.IMPLEMENTED, "validated_ci", PlanStatuses.REVIEWED, "validated"];

/** The status a phase expects to find on the Plan it is about to run. */
export const PHASE_STATUS: Record<ValidationPhaseName, string> = {
    mechanical: PlanStatuses.IMPLEMENTED,
    semantic: "validated_ci",
    delivery: PlanStatuses.REVIEWED,
};

/** How many times an Agent may be sent at the same merge before the user is asked. */
export const MAX_AGENT_MERGE_REPAIRS = 2;

/** The first two semantic rounds discover defects; later rounds verify repairs. */
export function semanticReviewMode(round: number): "discovery" | "verify" {
    return round <= 2 ? "discovery" : "verify";
}

/** Read the saved CI repair count projected from Plan metadata. */
export function readCiAttempts(meta: TriageMeta): number {
    return typeof meta.validationCiAttempts === "number" && meta.validationCiAttempts > 0
        ? meta.validationCiAttempts
        : 0;
}
