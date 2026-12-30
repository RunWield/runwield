import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolCall } from "@earendil-works/pi-ai";
import { estimateTokens, type AgentSession } from "@earendil-works/pi-coding-agent";
import type { DisposableLike, HostedSession } from "../hosted-session.ts";
import type { SessionContextProjection } from "../session-context-report.ts";
import type { ToolExposureObservation } from "./tool-measurements.ts";
import { SessionContextMetricsRecorder } from "./context-recorder.ts";
import type { ContextSnapshotObservation, ExecutionMetricsRecorder, ExecutionOutcome } from "./execution-recorder.ts";

const executionMetricsForSession = new WeakMap<AgentSession, ExecutionMetricsRecorder>();

/** Read the recorder currently bound to the Pi Session. */
export function activePiRecording(session: AgentSession): ExecutionMetricsRecorder | undefined {
    return executionMetricsForSession.get(session);
}

/** Record start and tool exposure, then bind the recorder until the returned finish call. */
export async function beginPiRecording(
    session: AgentSession,
    recorder: ExecutionMetricsRecorder,
    definitions: readonly ToolExposureObservation[],
    projection: SessionContextProjection | undefined,
) {
    await recorder.recordExecutionStart();
    await recorder.recordToolExposure(
        assembleToolExposureDefinitions(session.getActiveToolNames(), definitions, projection),
    );
    await recordPiExecutionContext(recorder, session, projection, "execution_start");
    const priorIds = new Set(session.sessionManager.getEntries().map((entry) => entry.id));
    executionMetricsForSession.set(session, recorder);
    return {
        /** Unbind the recorder, reconcile new entries, and settle after the final context sample. */
        async finish(outcome: ExecutionOutcome, reason: string) {
            executionMetricsForSession.delete(session);
            await recorder.reconcilePiEntries(session.sessionManager.getEntries(), priorIds);
            await recordPiExecutionContext(recorder, session, projection, "execution_end");
            await recorder.settleExecution(outcome, reason);
        },
    };
}

interface LegacyCompactionOutcome {
    outcome?: string;
}

// Execution observation belongs to the Agent Session, not its foreground display subscriber.
const pendingManualCompactionMetrics: WeakMap<DisposableLike, Promise<void>> = new WeakMap();

/** Wait for the Session’s pending standalone compaction observations. */
export async function drainSessionCompactionMetrics(session: DisposableLike) {
    await pendingManualCompactionMetrics.get(session);
    pendingManualCompactionMetrics.delete(session);
}

/** Subscribe to Pi observations and return cleanup for the subscription and compaction hook. */
export function attachPiRecording(
    session: AgentSession,
    hostedSession: HostedSession,
    projection: SessionContextProjection | undefined,
) {
    const toolStartedAt = new Map<string, number>();
    const toolArgs = new Map<string, ToolCall["arguments"]>();
    let turnPriorEntryIds: Set<string> = new Set();
    interface ManualCompactionMeasurement {
        recorder: SessionContextMetricsRecorder;
        priorIds: Set<string>;
        retryAttempt: number | null;
        completion: Promise<void> | null;
    }
    const manualCompactions: AsyncLocalStorage<ManualCompactionMeasurement> = new AsyncLocalStorage();
    let branchSummaryRetries: SessionContextMetricsRecorder | null = null;
    let summarizationRetryAttempt: number | null = null;
    const snapshot = (recorder: ExecutionMetricsRecorder, point: "turn_start" | "turn_end" | "before_compaction") =>
        recordPiExecutionContext(recorder, session, projection, point);
    // Pi subscriptions are synchronous: returning a promise does not delay model work.
    // Await the measurement start at the public manual-compaction boundary instead.
    const originalCompact = session.compact;
    function finishManualCompaction(
        measurement: ManualCompactionMeasurement,
        outcome: "success" | "error" | "canceled",
        before: number | null = null,
        after: number | null = null,
    ) {
        if (measurement.completion) return measurement.completion;
        if (measurement.retryAttempt !== null) {
            void measurement.recorder.retryFinish(
                measurement.retryAttempt,
                outcome === "success" ? "succeeded" : outcome === "error" ? "failed" : "canceled",
            );
            measurement.retryAttempt = null;
        }
        measurement.completion = measurement.recorder.finish(
            outcome,
            before,
            after,
            session.model?.contextWindow ?? null,
            session.sessionManager.getEntries(),
            measurement.priorIds,
        );
        const previous = pendingManualCompactionMetrics.get(session);
        pendingManualCompactionMetrics.set(
            session,
            Promise.all([previous, measurement.completion]).then(() => {}),
        );
        return measurement.completion;
    }
    session.compact = async function (customInstructions) {
        if (executionMetricsForSession.get(session)) return await originalCompact.call(session, customInstructions);
        const measurement = {
            recorder: new SessionContextMetricsRecorder(
                hostedSession.cwd,
                session.sessionManager.getSessionId(),
                hostedSession.activeCommandInvocationId,
                hostedSession,
            ),
            priorIds: new Set(session.sessionManager.getEntries().map((entry) => entry.id)),
            retryAttempt: null,
            completion: null,
        };
        return await manualCompactions.run(measurement, async () => {
            await measurement.recorder.start(piContextSnapshot(session, projection, "before_compaction"));
            try {
                return await originalCompact.call(session, customInstructions);
            } finally {
                // SDK abort/error can precede compaction_end. Every started call settles its own recorder.
                await finishManualCompaction(measurement, "error");
            }
        });
    };
    const unsubscribe = session.subscribe((event) => {
        const recorder = executionMetricsForSession.get(session);
        const manual = manualCompactions.getStore();
        if (manual && event.type === "compaction_start" && event.reason === "manual") {
            // The SDK has now waited for any earlier call to end. Exclude its saved entries.
            manual.priorIds = new Set(session.sessionManager.getEntries().map((entry) => entry.id));
        }
        if (!recorder && event.type === "compaction_end" && event.reason === "manual") {
            if (manual) {
                void finishManualCompaction(
                    manual,
                    event.aborted ? "canceled" : event.errorMessage ? "error" : "success",
                    event.result?.tokensBefore ?? null,
                    event.result?.estimatedTokensAfter ?? null,
                );
            }
            return;
        }
        if (!recorder && manual && event.type === "summarization_retry_scheduled") {
            if (manual.retryAttempt !== null) {
                void manual.recorder.retryFinish(manual.retryAttempt, "failed");
            }
            manual.retryAttempt = event.attempt;
            void manual.recorder.retryStart(event.attempt, event.maxAttempts, event.delayMs);
            return;
        }
        if (!recorder && event.type === "summarization_retry_scheduled") {
            branchSummaryRetries ??= new SessionContextMetricsRecorder(
                hostedSession.cwd,
                session.sessionManager.getSessionId(),
                hostedSession.activeCommandInvocationId,
                hostedSession,
            );
            if (summarizationRetryAttempt !== null) {
                void branchSummaryRetries.retryFinish(summarizationRetryAttempt, "failed");
            }
            summarizationRetryAttempt = event.attempt;
            void branchSummaryRetries.retryStart(event.attempt, event.maxAttempts, event.delayMs);
            return;
        }
        if (
            !recorder &&
            event.type === "entry_appended" &&
            event.entry.type === "branch_summary" &&
            branchSummaryRetries &&
            summarizationRetryAttempt !== null
        ) {
            void branchSummaryRetries.retryFinish(summarizationRetryAttempt, "succeeded");
            summarizationRetryAttempt = null;
            branchSummaryRetries = null;
        }
        if (!recorder) return;
        switch (event.type) {
            case "entry_appended":
                if (event.entry.type === "branch_summary" && summarizationRetryAttempt !== null) {
                    void recorder.recordRetryFinish({
                        retrySource: "summarization_retry",
                        attempt: summarizationRetryAttempt,
                        outcome: "succeeded",
                    });
                    summarizationRetryAttempt = null;
                }
                break;
            case "message_end":
                if (event.message.role === "assistant") recorder.recordPiAssistantMessageEnd(event.message);
                break;
            case "message_update":
                void recorder.recordResponseLatency("first_response");
                if (event.assistantMessageEvent.type === "text_delta") {
                    void recorder.recordResponseLatency("first_text");
                }
                break;
            case "summarization_retry_scheduled":
                if (summarizationRetryAttempt !== null) {
                    void recorder.recordRetryFinish({
                        retrySource: "summarization_retry",
                        attempt: summarizationRetryAttempt,
                        outcome: "failed",
                    });
                }
                summarizationRetryAttempt = event.attempt;
                void recorder.recordRetryStart({
                    retrySource: "summarization_retry",
                    attempt: event.attempt,
                    maxAttempts: event.maxAttempts,
                    delayMs: event.delayMs,
                });
                break;
            case "summarization_retry_finished":
                // Pi emits no outcome here. The compaction end event carries the result.
                break;
            case "auto_retry_start":
                void recorder.recordRetry({
                    retrySource: "model",
                    attempt: event.attempt,
                    maxAttempts: event.maxAttempts,
                    delayMs: event.delayMs,
                    reason: "failed",
                });
                break;
            case "auto_retry_end":
                void recorder.recordRetry({
                    retrySource: "model",
                    attempt: event.attempt,
                    outcome:
                        event.success ||
                        (event as LegacyCompactionOutcome).outcome === "success" ||
                        (event as LegacyCompactionOutcome).outcome === "succeeded"
                            ? "success"
                            : event.finalError === "Retry cancelled"
                              ? "canceled"
                              : "failed",
                    finalError: event.finalError ? "failed" : null,
                });
                break;
            case "tool_execution_start": {
                const callId = event.toolCallId;
                toolStartedAt.set(callId, Date.now());
                toolArgs.set(callId, event.args);
                hostedSession.recordToolExecution(callId, recorder.executionId);
                void recorder.recordToolStart(callId, event.toolName, event.args);
                break;
            }
            case "tool_execution_end": {
                const callId = event.toolCallId;
                void recorder.recordToolFinish(callId, event.toolName, {
                    outcome: event.isError ? "error" : "success",
                    isError: Boolean(event.isError),
                    result: event.result,
                    args: toolArgs.get(callId),
                    durationMs: toolStartedAt.has(callId) ? Date.now() - toolStartedAt.get(callId)! : null,
                });
                toolStartedAt.delete(callId);
                toolArgs.delete(callId);
                hostedSession.forgetToolExecution(callId);
                break;
            }
            case "turn_start":
            case "turn_end": {
                const point = event.type === "turn_start" ? "turn_start" : "turn_end";
                if (event.type === "turn_start") {
                    turnPriorEntryIds = new Set(session.sessionManager.getEntries().map((entry) => entry.id));
                } else {
                    recorder.associatePiTurnEntries(session.sessionManager.getEntries(), turnPriorEntryIds);
                }
                void recorder.recordResponseLatency(event.type === "turn_start" ? "turn_start" : "turn_finish");
                void snapshot(recorder, point);
                break;
            }
            case "compaction_start":
                void snapshot(recorder, "before_compaction");
                void recorder.recordCompaction({ reason: event.reason, phase: "start" });
                break;
            case "compaction_end":
                if (summarizationRetryAttempt !== null) {
                    void recorder.recordRetryFinish({
                        retrySource: "summarization_retry",
                        attempt: summarizationRetryAttempt,
                        outcome: event.aborted ? "canceled" : event.errorMessage ? "failed" : "succeeded",
                    });
                    summarizationRetryAttempt = null;
                }
                void recorder.recordContextSnapshot("after_compaction", {
                    capacityTokens: session.model?.contextWindow ?? null,
                    currentTokens: null,
                    usageState: "unknown_after_compaction",
                });
                void recorder.recordCompaction({
                    reason: event.reason,
                    phase: "end",
                    outcome: event.aborted ? "canceled" : event.errorMessage ? "error" : "success",
                    tokensBefore: event.result?.tokensBefore,
                    tokensAfter: event.result?.estimatedTokensAfter,
                });
                break;
        }
    });
    return () => {
        unsubscribe();
        session.compact = originalCompact;
    };
}

/** Record actual projection and current-context state without retaining prompt text. */
function piContextSnapshot(
    session: AgentSession,
    projection: SessionContextProjection | undefined,
    samplingPoint: ContextSnapshotObservation["samplingPoint"],
): ContextSnapshotObservation {
    const categories = projection?.categories || [];
    const toolTokens = categories.find((category) => category.id === "tools")?.tokens ?? 0;
    const staticTokens = projection?.staticTokens ?? 0;
    const messages = session.sessionManager?.buildSessionContext?.().messages || [];
    const messageTokens = messages.reduce((total, message) => total + estimateTokens(message), 0);
    const contextUsage = session.getContextUsage?.();
    const unknown = contextUsage?.tokens === null;
    const estimate = staticTokens + messageTokens;
    const reported = typeof contextUsage?.tokens === "number" && contextUsage.tokens >= estimate;
    return {
        samplingPoint,
        capacity: session.model?.contextWindow ?? null,
        currentUsage: unknown ? null : reported ? contextUsage.tokens : estimate,
        staticCategoryCounts: {
            systemTokens: Math.max(0, staticTokens - toolTokens),
            toolsTokens: toolTokens,
            messagesTokens: messageTokens,
        },
        usageState: unknown ? "unknown_after_compaction" : reported ? "reported" : "estimated",
    };
}

function recordPiExecutionContext(
    recorder: ExecutionMetricsRecorder,
    session: AgentSession,
    projection: SessionContextProjection | undefined,
    samplingPoint: ContextSnapshotObservation["samplingPoint"],
) {
    return recorder.recordContextSnapshot(piContextSnapshot(session, projection, samplingPoint));
}

function assembleToolExposureDefinitions(
    activeToolNames: string[],
    definitions: readonly ToolExposureObservation[],
    projection: SessionContextProjection | undefined,
): ToolExposureObservation[] {
    const byName = new Map(definitions.map((tool) => [tool.name, tool]));
    const projectedTools = projection?.categories.find((category) => category.id === "tools")?.items;
    const projected = new Map(projectedTools?.map((item) => [item.name, item.tokens]));
    const toolNames = projectedTools ? activeToolNames.filter((name) => projected.has(name)) : activeToolNames;
    return toolNames.map((name) => {
        const definition = byName.get(name);
        return {
            name,
            ...(definition?.description ? { description: definition.description } : {}),
            ...(definition?.parameters ? { parameters: definition.parameters } : {}),
            ...(projected.has(name) ? { residentTokens: projected.get(name) } : {}),
        };
    });
}
