import {
    checkoutWorkRecords,
    type WorkRecordBackfillEligible,
    type WorkRecordRecorder,
} from "@runwield/plans/checkout-work-records";
import type { GeneratedWorkRecordSections } from "@runwield/plans/work-records";
import {
    openWorkRecordRecording,
    type WorkRecordRecordingHost,
    type WorkRecordResult,
} from "@runwield/workflow/work-record-recording";

/** Simulate an external Recorder turn with the exact prompt it received. */
export function recorderSubmitting(
    sectionsForPrompt: (prompt: string) => Promise<GeneratedWorkRecordSections> | GeneratedWorkRecordSections,
): WorkRecordRecorder {
    return async ({ prompt }) => {
        try {
            return { kind: "submitted", sections: await sectionsForPrompt(prompt) };
        } catch (error) {
            return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
        }
    };
}

/** Process a preview as the CLI does to qualify complete, multi-Plan backfills. */
export async function backfillRecordingFixture(
    checkout: string,
    host: WorkRecordRecordingHost,
    reviewed?: readonly WorkRecordBackfillEligible[],
) {
    const preview = await checkoutWorkRecords.previewBackfill(checkout);
    const recording = openWorkRecordRecording(checkout, host);
    const outcomes: WorkRecordResult[] = [];
    for (const row of reviewed ?? preview.eligible) outcomes.push(await recording.backfill(row));
    return { ...preview, outcomes };
}
