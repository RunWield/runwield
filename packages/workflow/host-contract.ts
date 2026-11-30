export type HostDeliveryMode = "publication" | "in_place";
/** Typed process-independent waits. Outcomes are claims; the engine checks them. */
import type { ReviewCompleteParams } from "@runwield/tools";
import { canonicalJson } from "@runwield/resources/canonical-json";
import type { ReviewDiffScope, ReviewDiffSpan } from "../../src/shared/workflow/review-inspection.ts";
import type {
    PendingHostDecision,
    PendingHostRecorder,
    PendingHostRepair,
    SettledHostOutcome,
    ValidationDecisionIdentity,
    ValidationHostIdentity,
    ValidationHostReportReceipt,
    ValidationInteractionResponse,
    ValidationRepairIdentity,
    ValidationRecoveryResult,
} from "@runwield/plans/controller-state";

export type ValidationReviewerIdentity = ValidationHostIdentity & {
    semanticRound: number;
    reviewMode: "discovery" | "verify";
    correctionCount: number;
    retryCount?: number;
    diffHash: string;
};
/** Describes the review, repair, decision, or recording work validation needs from the host. */
export type ValidationHostRequest =
    | {
          kind: "reviewer";
          identity: ValidationReviewerIdentity;
          prompt: string;
          cwd: string;
          reviewMode: "discovery" | "verify";
          requiredScope: ReviewDiffScope;
          fullDiff: string;
          repairDiff: string;
      }
    | PendingHostRepair
    | PendingHostDecision
    | PendingHostRecorder;
/** Pairs a host response with the request identity that validation must check before continuing. */
export type ValidationHostResume =
    | {
          kind: "reviewer";
          identity: ValidationReviewerIdentity;
          outcome: ReviewCompleteParams | null;
          coverage: ReviewDiffSpan[];
          failure?: import("../../src/shared/workflow/validation-operational-errors.ts").ValidationOperationalFailure;
      }
    | { kind: "decision"; identity: ValidationDecisionIdentity; answer: ValidationInteractionResponse }
    | { kind: "task_completed"; identity: ValidationRepairIdentity; report: string }
    | { kind: "recorder"; identity: ValidationHostIdentity; sections: string };

/** The user answer and the identity displayed with the interaction. */
export type HostValidationAnswer = Extract<ValidationHostResume, { kind: "decision" }>;

/** Evidence returned by a host turn for the corresponding saved request. */
export type HostValidationReport = Exclude<ValidationHostResume, HostValidationAnswer>;

/** Hash host evidence independently of JSON object key order. */
export async function hostResponseDigest(json: string): Promise<string> {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(json)));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Identify the exact reviewer or Recorder report without duplicating its content in the checkpoint. */
export async function hostReportReceipt(
    report: Exclude<HostValidationReport, { kind: "task_completed" }>,
): Promise<ValidationHostReportReceipt> {
    const evidence = report.kind === "reviewer" ? [report.outcome, report.coverage, report.failure] : report.sections;
    const [request, reportHash] = await Promise.all([
        hostResponseDigest(JSON.stringify([report.kind, report.identity])),
        hostResponseDigest(JSON.stringify(evidence)),
    ]);
    return { request, reportHash };
}

/** Recover a Recorder submission's rejection after its carrier loses the acknowledgement. */
export async function hostRecorderSubmissionError(
    submitted: Extract<HostValidationReport, { kind: "recorder" }> | undefined,
    workRecord: VerifiedHostValidationResult["workRecord"],
): Promise<string | undefined> {
    if (!submitted) return;
    const { parseRecorderSections } = await import("../../src/shared/work-records/generation.ts");
    try {
        parseRecorderSections(submitted.sections);
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    return workRecord?.status === "failed" ? workRecord.error : undefined;
}

export interface HostValidationOptions {
    signal?: AbortSignal;
    /** The carrier saved this response before a previous process lost its acknowledgement. */
    recover?: boolean;
}
/** Confirmed delivery and the Work Record linked to it. */
export interface VerifiedHostValidationResult {
    kind: "verified";
    planName: string;
    completionMode?: HostDeliveryMode;
    workRecord?: import("@runwield/plans").PlanFrontMatter["workRecord"];
}

/** Reports the next host request or the outcome of this validation turn. */
export type HostTurnValidationResult =
    { kind: "host_request"; request: ValidationHostRequest } | VerifiedHostValidationResult | SettledHostOutcome;

export function hostValidationPause(
    kind: SettledHostOutcome["kind"],
    reason?: string,
    recovery?: ValidationRecoveryResult,
): SettledHostOutcome {
    return { kind, reason: reason || "Validation paused.", recovery };
}

/** Drives host validation for one recorded execution attempt. */
export interface HostValidationAttempt {
    /** Continue from the saved checkpoint until the next host request or outcome. */
    advanceHostValidation(options?: HostValidationOptions): Promise<HostTurnValidationResult>;
    /** Check and apply a report to the corresponding host request. */
    continueHostValidation(
        report: HostValidationReport,
        options?: HostValidationOptions,
    ): Promise<HostTurnValidationResult>;
    /** Check and apply the user answer for the displayed interaction. */
    answerInteraction(answer: HostValidationAnswer, options?: HostValidationOptions): Promise<HostTurnValidationResult>;
    /** Check reviewer evidence before claiming external work. The acceptance path checks it again. */
    preflightHostValidation(response: ValidationHostResume, options?: HostValidationOptions): Promise<void>;
    /** Read the current repair diff for the matching pending request. */
    readHostRepairDiff(identity: ValidationRepairIdentity): Promise<string>;
}
export type ValidationHostTurn = { resume?: ValidationHostResume; consumed?: boolean; signal?: AbortSignal };

/** Check that both host requests carry the same identity fields and values. */
export function sameHostIdentity(
    left: ValidationHostIdentity | ValidationReviewerIdentity | ValidationDecisionIdentity | ValidationRepairIdentity,
    right: ValidationHostIdentity | ValidationReviewerIdentity | ValidationDecisionIdentity | ValidationRepairIdentity,
): boolean {
    const canonical = (value: typeof left) =>
        JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
    return canonical(left) === canonical(right);
}

/** A typed suspension, not an operational error. Only the shared attempt owner settles it. */
export class ValidationHostWait extends Error {
    constructor(readonly request: ValidationHostRequest) {
        super("Validation is waiting for the host.");
    }
}
export class ValidationHostRejected extends Error {
    constructor(message = "The supplied outcome does not match the current validation request.") {
        super(message);
    }
}

/** Host shutdown leaves the canonical validation checkpoint resumable. */
export class ValidationHostShutdown extends Error {
    constructor() {
        super("The validation host stopped.");
    }
}
