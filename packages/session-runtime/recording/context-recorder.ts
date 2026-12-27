import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { workflowMetrics, type WorkflowMetricV2Input } from "@runwield/workflow/metrics";
import type { HostedSession } from "../hosted-session.ts";
import { ExecutionMetricsRecorder, type ContextSnapshotObservation } from "./execution-recorder.ts";

/** Session-local context operations use auxiliary measurement identities, not Agent turns. */
export class SessionContextMetricsRecorder {
    private readonly recorderId = `rec_${crypto.randomUUID()}`;
    private readonly startedAt = Date.now();
    private seq = 0;
    private readonly usageRecorder: ExecutionMetricsRecorder;

    /** Capture the auxiliary usage boundary for a Session and optional command. */
    constructor(
        private readonly projectRoot: string,
        private readonly sessionId: string | null,
        private readonly commandId: string | null,
        hostedSession?: HostedSession,
    ) {
        this.usageRecorder = new ExecutionMetricsRecorder({
            projectRoot,
            hostedSession,
            sessionId: sessionId ?? undefined,
            managedSessionId: hostedSession?.getManagedMetadata()?.runwieldSessionId,
            segmentId: hostedSession?.getManagedMetadata()?.currentSegmentId,
            commandId: commandId ?? undefined,
            dispatchKind: "auxiliary",
            userInitiated: false,
        });
    }

    private async record(event: WorkflowMetricV2Input["event"], fields: Partial<WorkflowMetricV2Input>): Promise<void> {
        await workflowMetrics.recording.record(
            {
                v: 2,
                category: event.startsWith("retry_") ? "execution" : "context",
                event,
                recorderId: this.recorderId,
                ...this.usageRecorder.measurementBoundary(),
                seq: this.seq++,
                sessionId: this.sessionId,
                commandId: this.commandId,
                ...fields,
            },
            this.projectRoot,
        );
    }

    /** Record auxiliary execution start and the context before manual compaction. */
    async start(snapshot: ContextSnapshotObservation): Promise<void> {
        await this.usageRecorder.recordExecutionStart();
        await this.record("context_snapshot", {
            samplingPoint: "before_compaction",
            capacity: snapshot.capacity ?? null,
            currentUsage: snapshot.currentUsage ?? null,
            staticCategoryCounts: snapshot.staticCategoryCounts ?? null,
            usageState: snapshot.usageState ?? "estimated",
        });
        await this.record("compaction_started", { reason: "manual", beforeTokens: snapshot.currentUsage ?? null });
    }

    /** Record the attempt number and delay before a summarization retry. */
    async retryStart(attempt: number, maxAttempts: number, delayMs: number): Promise<void> {
        await this.record("retry_started", { retrySource: "summarization_retry", attempt, maxAttempts, delayMs });
    }

    /** Record the observed summarization retry outcome and drain bounded writes. */
    async retryFinish(attempt: number, outcome: "succeeded" | "failed" | "canceled"): Promise<void> {
        await this.record("retry_finished", { retrySource: "summarization_retry", attempt, outcome });
        await workflowMetrics.recording.drain(100);
    }

    /** Reconcile new Pi usage entries and settle the compaction and auxiliary execution. */
    async finish(
        outcome: "success" | "error" | "canceled",
        before: number | null,
        after: number | null,
        capacity: number | null,
        entries: SessionEntry[],
        priorIds: Set<string>,
    ): Promise<void> {
        await this.usageRecorder.reconcilePiEntries(entries, priorIds);
        await this.record("context_snapshot", {
            samplingPoint: "after_compaction",
            capacity,
            currentUsage: null,
            usageState: "unknown_after_compaction",
        });
        await this.record("compaction_finished", {
            outcome,
            beforeTokens: before,
            afterTokens: after,
            durationMs: Math.max(0, Date.now() - this.startedAt),
        });
        await this.usageRecorder.settleExecution(
            outcome === "success" ? "succeeded" : outcome === "canceled" ? "canceled" : "failed",
            "manual_compaction_completed",
        );
        await workflowMetrics.recording.drain(100);
    }
}
