import { readPreparedPackageRecord, reservePreparedPackageRecord } from "../prepared-work-record.ts";
import type { WorkRecordSource } from "../work-records.ts";
import { conciseRecordingError, generateWorkRecordForSource, type WorkRecordGenerationOutcome } from "./generation.ts";
import { assertRecordingSourceCurrent } from "./recording-authority.ts";
import { withRecordingSourceMutation } from "./recording-backlink.ts";
import type { WorkRecordRecordingOptions } from "./recording.ts";
import { recordingCheckpoint } from "./sources.ts";

/** Bind candidate or proven delivery to the personal owner's durable recording attempt. */
export async function generatePreparedPackageRecord(
    cwd: string,
    source: WorkRecordSource,
    attemptId: string,
    options: WorkRecordRecordingOptions,
    executionCwd = cwd,
): Promise<WorkRecordGenerationOutcome> {
    try {
        source = await withRecordingSourceMutation(cwd, source, async () => {
            options.signal?.throwIfAborted();
            const existing = await readPreparedPackageRecord(attemptId);
            const documentRevision = await assertRecordingSourceCurrent(cwd, source, existing?.recordId);
            const prepared = source.preparation
                ? existing
                : await reservePreparedPackageRecord(attemptId, recordingCheckpoint(source)?.hostRecorder);
            if (
                !prepared ||
                (source.preparation &&
                    (source.preparation.attemptId !== attemptId || source.preparation.recordId !== prepared.recordId))
            )
                throw new Error("Retained Work Record preparation does not match this recording attempt.");
            const checkpointId = recordingCheckpoint(source)?.hostRecorder?.recordId;
            if (checkpointId && prepared.recordId.toLowerCase() !== checkpointId.toLowerCase())
                throw new Error("The Recorder checkpoint belongs to a different Work Record identity.");
            return {
                ...source,
                documentRevision,
                preparation: { attemptId: prepared.attemptId, recordId: prepared.recordId },
            };
        });
    } catch (error) {
        return { source, status: "failed", error: conciseRecordingError(error) };
    }
    return await generateWorkRecordForSource(cwd, source, options, executionCwd);
}
