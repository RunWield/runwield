import {
    checkoutWorkRecords,
    type WorkRecordBackfillEligible,
    type WorkRecordRecordingIntent,
    type WorkRecordRecordingOptions,
    type WorkRecordRecordingResult,
    type WorkRecordRecordingStage,
} from "@runwield/plans/checkout-work-records";
import { withLocalWorkRecordIndexProcess, type WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { ValidationHostRejected, ValidationHostShutdown, ValidationHostWait } from "./host-contract.ts";

/** Canonical recording outcome with a message for the invoking host. */
export type WorkRecordResult = WorkRecordRecordingResult & { message: string };

/** Recorder execution and optional local index process supplied at host composition. */
export type WorkRecordRecordingHost = WorkRecordRecordingOptions & {
    /** Process override for local indexing; Plans selects the database and collection. */
    localIndexProcess?: WorkRecordMnemotecaPort;
};

/** Recording operations bound to the host and its checkout. */
export interface WorkRecordRecording {
    /** Record a completed Plan or prepare the record during publication. */
    automatic(planName: string, stage?: WorkRecordRecordingStage): Promise<WorkRecordResult>;
    /** Reconcile the named delivery and run a Recorder if it still needs sections. */
    retry(planName: string): Promise<WorkRecordResult>;
    /** Recheck and apply one eligible row from an approved backfill preview. */
    backfill(reviewed: WorkRecordBackfillEligible): Promise<WorkRecordResult>;
}

function conciseError(value: Error | string): string {
    const message = value instanceof Error ? value.message : value || "Unknown Work Record generation failure.";
    return message.replace(/\s+/g, " ").trim().slice(0, 240) || "Unknown Work Record generation failure.";
}

/** Format the retry command so the delivered Plan name is one literal POSIX shell argument. */
export function formatWorkRecordRetryCommand(planName: string): string {
    const argument = /^[a-zA-Z0-9_./+-]+$/.test(planName) ? planName : `'${planName.replaceAll("'", "'\\''")}'`;
    return `wld wr retry ${planName.startsWith("-") ? "-- " : ""}${argument}`;
}

function formatWorkRecordResult(result: WorkRecordRecordingResult): string {
    if (result.status === "disabled") return "Work Record auto-generation disabled by settings.";
    if (result.status === "skipped") {
        if (result.reason === "parent_not_terminal") {
            return "Work Record auto-generation skipped: parent Epic is not terminal yet.";
        }
        return `Work Record auto-generation skipped: ${result.reason || "not eligible"}.`;
    }
    if (result.status === "failed") {
        const diagnostic = /[.!?]$/.test(result.error) ? result.error : `${result.error}.`;
        return `Work Record generation failed for ${result.targetPlanName || result.planName}: ${diagnostic} Code delivery is unchanged. Retry this delivery with ${formatWorkRecordRetryCommand(result.planName)}. The wld wr backfill command regenerates missing or failed records across completed Plans.`;
    }
    const verb = result.status === "linked" ? "linked" : "generated";
    const warning = result.indexWarning ? ` Warning: ${result.indexWarning}` : "";
    const proposals = result.supersessionProposals?.length
        ? ` Pending supersession proposals: ${result.supersessionProposals
              .map((candidate) => `${candidate.recordId} (${candidate.reason})`)
              .join(", ")}. Run wld wr supersede ${result.recordId}.`
        : "";
    return `Work Record ${verb}: ${result.path || result.recordId || "record available"}.${proposals}${warning}`;
}

/** Bind a checkout and Recorder executor for completion, targeted retry or reviewed backfill. */
export function openWorkRecordRecording(
    checkout: string,
    { runRecorder, signal, localIndexProcess }: WorkRecordRecordingHost,
): WorkRecordRecording {
    async function record(planName: string, createIntent: () => WorkRecordRecordingIntent): Promise<WorkRecordResult> {
        const run = () => checkoutWorkRecords.record(checkout, createIntent(), { runRecorder, signal });
        let result: WorkRecordRecordingResult;
        try {
            result = await (localIndexProcess ? withLocalWorkRecordIndexProcess(localIndexProcess, run) : run());
        } catch (error) {
            if (
                error instanceof ValidationHostWait ||
                error instanceof ValidationHostRejected ||
                error instanceof ValidationHostShutdown
            )
                throw error;
            result = {
                status: "failed",
                planName,
                error: conciseError(error instanceof Error ? error : String(error)),
            };
        }
        return { ...result, message: formatWorkRecordResult(result) };
    }

    return {
        automatic: (planName, stage = "completion") =>
            record(planName, () => ({
                kind: "automatic",
                planName,
                stage,
                effectiveAutomatic: workflowExecutionPreferences.read(checkout).publication.autoGenerateRecords,
            })),
        retry: (planName) => record(planName, () => ({ kind: "retry", planName })),
        backfill: (reviewed) => record(reviewed.planName, () => ({ kind: "backfill", reviewed })),
    };
}
