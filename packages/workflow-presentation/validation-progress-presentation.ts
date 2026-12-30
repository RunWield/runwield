import type { ValidationProgressRecord } from "@runwield/workflow/state";

export type RuntimeValidationProgressPresentationInput = Pick<
    ValidationProgressRecord,
    "kind" | "outcome" | "stage" | "checks"
>;

type ValidationProgressStage = ValidationProgressRecord["stage"];
type ValidationProgressOutcome = ValidationProgressRecord["outcome"];
type ValidationProgressCheckName = keyof ValidationProgressRecord["checks"];

const STAGE_LABELS: Record<ValidationProgressStage, string> = {
    cycle: "Validation",
    ci: "Mechanical Validation",
    engineer_repair: "Repair",
    semantic_review: "AI review",
    human_review: "Code review",
    merge: "Merge worktree",
    manual_qa: "Manual QA",
    terminal: "Validation result",
};

const CHECK_LABELS: Record<ValidationProgressCheckName, string> = {
    ci: "Mechanical Validation",
    semanticReview: "AI review",
    humanReview: "Code review",
    merge: "Merge worktree",
};

const OUTCOME_LABELS: Record<ValidationProgressOutcome, string> = {
    running: "running",
    paused: "paused",
    verified: "passed",
    failed: "failed",
};

export function validationStageLabel(stage: ValidationProgressStage): string {
    return STAGE_LABELS[stage];
}

export function validationCheckLabel(check: ValidationProgressCheckName): string {
    return CHECK_LABELS[check];
}

export function validationOutcomeLabel(outcome: ValidationProgressOutcome): string {
    return OUTCOME_LABELS[outcome];
}

export function validationProgressHeading(progress: RuntimeValidationProgressPresentationInput): string {
    if (progress.kind === "mechanical") {
        const outcome =
            progress.outcome === "verified"
                ? progress.checks.ci === "skipped"
                    ? "skipped"
                    : "done"
                : validationOutcomeLabel(progress.outcome);
        return `${validationCheckLabel("ci")} ${outcome}`;
    }
    if (progress.outcome === "verified")
        return progress.checks.ci === "skipped" ? "Validation complete" : "Validation passed";
    if (progress.outcome === "failed") return "Validation failed";
    return `${validationStageLabel(progress.stage)} ${validationOutcomeLabel(progress.outcome)}`;
}

export function validationProgressCheckSummary(progress: RuntimeValidationProgressPresentationInput): string {
    const ci = `${validationCheckLabel("ci")} ${progress.checks.ci === "passed" ? "done" : progress.checks.ci}`;
    if (progress.kind === "mechanical") return ci;
    return [
        ci,
        `${validationCheckLabel("semanticReview")} ${progress.checks.semanticReview}`,
        `${validationCheckLabel("humanReview")} ${progress.checks.humanReview}`,
        `${validationCheckLabel("merge")} ${progress.checks.merge}`,
    ].join(", ");
}
