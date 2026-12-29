import type { DeliveryReport } from "./delivery-report.ts";
import type { HostDeliveryMode } from "./host-contract.ts";

/** One check's verdict in the progress panel. */
export type ValidationCheckResult = "pending" | "running" | "passed" | "failed" | "skipped" | "canceled";

/** The four workflow validation checks, one verdict each. */
export type ValidationCheckResults = {
    ci: ValidationCheckResult;
    semanticReview: ValidationCheckResult;
    humanReview: ValidationCheckResult;
    merge: ValidationCheckResult;
};

/** The current state of a validation run and its checks. */
export type ValidationProgressRecord = {
    kind: "workflow" | "mechanical";
    outcome: "running" | "paused" | "verified" | "failed";
    stage: "cycle" | "ci" | "engineer_repair" | "semantic_review" | "human_review" | "merge" | "manual_qa" | "terminal";
    checks: ValidationCheckResults;
    cycle?: number;
    maxCycles?: number;
    totalCycle?: number;
    repairAttempt?: number;
    maxRepairAttempts?: number;
    message?: string;
    completionMode?: HostDeliveryMode;
    workRecordFailed?: boolean;
    workRecordPlanName?: string;
    deliveryReport?: DeliveryReport;
};

/**
 * Fields accepted when creating or amending a record. `null` clears a counter, which is how a
 * terminal update drops cycle numbers that no longer mean anything.
 */
export type ValidationProgressPatch = Omit<
    Partial<ValidationProgressRecord>,
    "checks" | "cycle" | "maxCycles" | "totalCycle" | "repairAttempt" | "maxRepairAttempts" | "message"
> & {
    checks?: Partial<ValidationCheckResults>;
    cycle?: number | null;
    maxCycles?: number | null;
    totalCycle?: number | null;
    repairAttempt?: number | null;
    maxRepairAttempts?: number | null;
    message?: string | null;
};

const CLEARABLE_COUNTERS = ["cycle", "maxCycles", "totalCycle", "repairAttempt", "maxRepairAttempts"] as const;
const CHECK_KEYS = ["ci", "semanticReview", "humanReview", "merge"] as const;

export function createValidationProgress(values: ValidationProgressPatch): ValidationProgressRecord {
    return {
        kind: values.kind || "workflow",
        outcome: values.outcome || "running",
        stage: values.stage || "cycle",
        checks: {
            ci: values.checks?.ci || "pending",
            semanticReview: values.checks?.semanticReview || "pending",
            humanReview: values.checks?.humanReview || "pending",
            merge: values.checks?.merge || "pending",
        },
        ...(values.cycle ? { cycle: values.cycle } : {}),
        ...(values.maxCycles ? { maxCycles: values.maxCycles } : {}),
        ...(values.kind === "workflow"
            ? { totalCycle: values.totalCycle || values.cycle || 1 }
            : values.totalCycle
              ? { totalCycle: values.totalCycle }
              : {}),
        ...(values.repairAttempt ? { repairAttempt: values.repairAttempt } : {}),
        ...(values.maxRepairAttempts ? { maxRepairAttempts: values.maxRepairAttempts } : {}),
        ...(values.message ? { message: values.message } : {}),
        ...(values.completionMode ? { completionMode: values.completionMode } : {}),
        ...(values.deliveryReport ? { deliveryReport: values.deliveryReport } : {}),
        ...(values.workRecordPlanName ? { workRecordPlanName: values.workRecordPlanName } : {}),
        ...(values.workRecordFailed !== undefined ? { workRecordFailed: values.workRecordFailed } : {}),
    };
}

export function updateValidationProgress(
    progress: ValidationProgressRecord,
    patch: ValidationProgressPatch,
): ValidationProgressRecord {
    const next = createValidationProgress({
        ...progress,
        ...patch,
        checks: { ...progress.checks, ...(patch.checks || {}) },
    });
    for (const field of CLEARABLE_COUNTERS) {
        if (patch[field] === null) delete next[field];
    }
    if (!Object.hasOwn(patch, "message") || patch.message === null) delete next.message;
    return next;
}

/**
 * Close a progress record out.
 *
 * Checks still `pending` were never reached, so they report `skipped`. A check
 * still `running` when validation ended is the interesting case: on success it was
 * abandoned harmlessly, but on failure it is what stopped, so it reports `failed`.
 */
export function completeValidationProgress(
    progress: ValidationProgressRecord,
    passed: boolean,
    message: string,
): ValidationProgressRecord {
    const terminalChecks = { ...progress.checks };
    for (const key of CHECK_KEYS) {
        if (terminalChecks[key] === "pending") terminalChecks[key] = "skipped";
        else if (terminalChecks[key] === "running") terminalChecks[key] = passed ? "skipped" : "failed";
    }
    return updateValidationProgress(progress, {
        outcome: passed ? "verified" : "failed",
        stage: "terminal",
        checks: terminalChecks,
        message,
        repairAttempt: progress.repairAttempt || null,
        maxRepairAttempts: progress.maxRepairAttempts || null,
    });
}
