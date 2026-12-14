import { SessionContextMetricsRecorder } from "./recording/context-recorder.ts";
import { ExecutionMetricsRecorder, type ExecutionRecorderOptions } from "./recording/execution-recorder.ts";
import { recordToolCallFinished, recordToolCallStarted } from "./recording/legacy-tool-calls.ts";
import {
    activePiRecording,
    attachPiRecording,
    beginPiRecording,
    drainSessionCompactionMetrics,
} from "./recording/pi.ts";

export type { ContextSnapshotUsageState } from "@runwield/workflow/metrics";

export type {
    ContextSnapshotObservation,
    ExecutionMetricsRecorder,
    ExecutionOutcome,
    ExecutionRecorderOptions,
    MeasurementAvailability,
    ModelUsageObservation,
} from "./recording/execution-recorder.ts";

/** Records native Session execution and context observations through the Workflow journal. */
export const sessionExecutionRecording = {
    /** Create a recorder with an identity and measurement boundary for one execution. */
    create: (options: ExecutionRecorderOptions) => new ExecutionMetricsRecorder(options),
    /** Bind observation and compaction tracking to live Pi Agent Sessions. */
    pi: {
        /** Attach the Pi observer and return the cleanup function. */
        attach: attachPiRecording,
        /** Begin the Pi execution scope and return its finish operation. */
        begin: beginPiRecording,
        /** Read the recorder for the current Pi execution. */
        current: activePiRecording,
        /** Wait for pending standalone compaction measurements. */
        drainCompaction: drainSessionCompactionMetrics,
    },
    /** Record standalone Session context operations. */
    context: {
        /** Create a context recorder with auxiliary usage tracking. */
        create: (...args: ConstructorParameters<typeof SessionContextMetricsRecorder>) =>
            new SessionContextMetricsRecorder(...args),
    },
    /** Record v1 tool observations from the native Pi event subscriber. */
    legacyTools: {
        /** Record a v1 tool start. */
        start: recordToolCallStarted,
        /** Record a v1 tool completion. */
        finish: recordToolCallFinished,
    },
};
