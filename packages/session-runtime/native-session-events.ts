import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { lazyStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "@runwield/agents";
import { openAISpeedLabels, readOpenAISpeedFallback } from "@runwield/pi-ai/openai-speed";
import { formatProviderError, formatProviderRetryExhaustion, normalizeToolResult } from "@runwield/pi-ai/turn";
import { emitHostedSessionRuntimeEvent, emitSystemStatus } from "./event-publication.ts";
import { describeRuntimeTool, RuntimeEventTypes, type RuntimeEventDraft } from "./events.ts";
import { sessionExecutionRecording } from "./execution-recording.ts";
import type { HostedSession } from "./hosted-session.ts";
import { normalizeRuntimeUsage } from "./provider-usage.ts";
import { appendDebugLog } from "./session-debug-log.ts";

interface LegacyMessageId {
    id?: string;
}
interface LegacyUsageMessage {
    usage?: AssistantMessage["usage"];
}
interface LegacyAssistantDiagnostics {
    stopReason?: string;
    errorMessage?: string;
}
interface LegacyCallId {
    callId: string;
}
interface LegacyTurnId {
    turnId?: string;
}

function isAbortSignalMessage(msg: string | undefined): boolean {
    return (
        String(msg || "")
            .trim()
            .toLowerCase() === "the signal has been aborted"
    );
}

function formatDebugJson<Value>(value: Value): string {
    try {
        return JSON.stringify(value, null, 2);
    } catch {
        return String(value);
    }
}

/** Bind the native Pi observer to one real backend and, optionally, a live event destination. */
export interface AttachNativePiSessionEventsOptions {
    session: AgentSession;
    agent: Pick<AgentDefinition, "name" | "displayName">;
    debugLogPath?: string;
    hostedSession?: HostedSession;
}

/** Controls the observer across prompts and releases it when the backend is detached. */
export interface NativePiSessionEventSubscription {
    /** Reset the invoked tool list and associate the current prompt's cancellation signal. */
    resetTurn(signal?: AbortSignal): void;
    /** Return the invoked tool names since the last reset or drain, in call order. */
    drainInvokedToolNames(): string[];
    /** Close pending thinking and release the prompt's cancellation signal. */
    endTurn(): void;
    /** Detach from Pi and release remaining observer state. */
    unsubscribe(): void;
}

function attach({
    session,
    agent,
    debugLogPath,
    hostedSession,
}: AttachNativePiSessionEventsOptions): NativePiSessionEventSubscription {
    let invokedToolNames: string[] = [];
    let thinkingActive = false;
    let currentRuntimeTurnId: string = crypto.randomUUID();
    let assistantMessageSequence = 0;
    let thinkingMessageSequence = 0;
    let currentAssistantMessageId: string | null = null;
    let currentThinkingMessageId: string | null = null;
    const toolStartedAt: Map<string, number> = new Map();
    const runtimeToolArgs = new Map<string, Parameters<typeof describeRuntimeTool>[1]>();
    const runtimeAgentName = agent.displayName || agent.name;
    let cancellationSignal: AbortSignal | undefined;

    const nextAssistantMessageId = () => `${currentRuntimeTurnId}:assistant:${++assistantMessageSequence}`;
    const nextThinkingMessageId = () => `${currentRuntimeTurnId}:thinking:${++thinkingMessageSequence}`;

    const emitRuntimeEvent = (runtimeEvent: RuntimeEventDraft) => {
        const eventWithTurnId = runtimeEvent.turnId ? runtimeEvent : { turnId: currentRuntimeTurnId, ...runtimeEvent };
        return emitHostedSessionRuntimeEvent(hostedSession, eventWithTurnId);
    };

    const endThinking = () => {
        if (!thinkingActive || !currentThinkingMessageId) return;
        emitRuntimeEvent({
            type: RuntimeEventTypes.ASSISTANT_THINKING_END,
            messageId: currentThinkingMessageId,
            agentName: runtimeAgentName,
        });
        thinkingActive = false;
    };

    const unsubscribe = session.subscribe((event) => {
        switch (event.type) {
            case "message_start": {
                if (debugLogPath) {
                    appendDebugLog(
                        debugLogPath,
                        [
                            `Event: MESSAGE START`,
                            `Timestamp: ${new Date().toISOString()}`,
                            `Role: ${event.message.role}`,
                            "",
                        ].join("\n"),
                    );
                }
                if (event.message.role === "assistant") {
                    endThinking();
                    currentAssistantMessageId = (event.message as LegacyMessageId).id || nextAssistantMessageId();
                    currentThinkingMessageId = null;
                }
                break;
            }
            case "message_update": {
                if (event.assistantMessageEvent.type === "thinking_delta") {
                    currentThinkingMessageId = currentThinkingMessageId || nextThinkingMessageId();
                    thinkingActive = true;
                    emitRuntimeEvent({
                        type: RuntimeEventTypes.ASSISTANT_THINKING_DELTA,
                        messageId: currentThinkingMessageId,
                        delta: event.assistantMessageEvent.delta,
                        agentName: runtimeAgentName,
                    });
                    if (debugLogPath) {
                        appendDebugLog(
                            debugLogPath,
                            [
                                `Event: ASSISTANT THINKING DELTA`,
                                `Timestamp: ${new Date().toISOString()}`,
                                `Delta:`,
                                event.assistantMessageEvent.delta,
                                "",
                            ].join("\n"),
                        );
                    }
                    break;
                }

                if (event.assistantMessageEvent.type === "thinking_end") {
                    if (debugLogPath) {
                        appendDebugLog(
                            debugLogPath,
                            [`Event: ASSISTANT THINKING END`, `Timestamp: ${new Date().toISOString()}`, ""].join("\n"),
                        );
                    }
                    endThinking();
                    break;
                }

                if (event.assistantMessageEvent.type === "text_delta") {
                    currentAssistantMessageId = currentAssistantMessageId || nextAssistantMessageId();
                    endThinking();
                    emitRuntimeEvent({
                        type: RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
                        messageId: currentAssistantMessageId,
                        delta: event.assistantMessageEvent.delta,
                        agentName: runtimeAgentName,
                        messageKind: "assistant",
                    });
                    if (debugLogPath) {
                        appendDebugLog(
                            debugLogPath,
                            [
                                `Event: ASSISTANT TEXT DELTA`,
                                `Timestamp: ${new Date().toISOString()}`,
                                `Delta:`,
                                event.assistantMessageEvent.delta,
                                "",
                            ].join("\n"),
                        );
                    }
                }
                break;
            }
            case "message_end": {
                if (debugLogPath) {
                    const message = event.message as AgentMessage & LegacyAssistantDiagnostics;
                    appendDebugLog(
                        debugLogPath,
                        [
                            `Event: MESSAGE END`,
                            `Timestamp: ${new Date().toISOString()}`,
                            `Role: ${message.role}`,
                            message.stopReason ? `Stop Reason: ${message.stopReason}` : "",
                            message.errorMessage ? `Error: ${message.errorMessage}` : "",
                            "",
                        ]
                            .filter((line) => line !== "")
                            .join("\n"),
                    );
                }
                if (event.message.role === "assistant") {
                    endThinking();
                }

                const endedMessage = event.message as LegacyUsageMessage;
                if (endedMessage?.usage) {
                    const norm = normalizeRuntimeUsage(endedMessage.usage);
                    emitRuntimeEvent({
                        type: RuntimeEventTypes.USAGE,
                        usage: norm,
                    });
                }

                if (
                    event.message.role === "assistant" &&
                    event.message.stopReason === "error" &&
                    !cancellationSignal?.aborted &&
                    !isAbortSignalMessage(event.message.errorMessage)
                ) {
                    const message = formatProviderError(event.message.errorMessage);
                    emitRuntimeEvent({
                        type: RuntimeEventTypes.TERMINAL_ERROR,
                        message,
                        error: event.message.errorMessage,
                    });
                }

                break;
            }
            case "auto_retry_start": {
                if (cancellationSignal?.aborted) break;
                const seconds = event.delayMs / 1000;
                const message = `${formatProviderError(event.errorMessage)} Retrying in ${seconds} ${
                    seconds === 1 ? "second" : "seconds"
                } (${event.attempt} of ${event.maxAttempts}).`;
                emitRuntimeEvent({
                    type: RuntimeEventTypes.SYSTEM_STATUS,
                    level: "warning",
                    message,
                });
                break;
            }
            case "auto_retry_end": {
                if (!event.success && !cancellationSignal?.aborted && event.finalError !== "Retry cancelled") {
                    const message = formatProviderRetryExhaustion(event.finalError, event.attempt);
                    emitRuntimeEvent({
                        type: RuntimeEventTypes.SYSTEM_STATUS,
                        level: "error",
                        message,
                    });
                }
                break;
            }
            case "summarization_retry_scheduled": {
                if (cancellationSignal?.aborted) break;
                const seconds = event.delayMs / 1000;
                emitRuntimeEvent({
                    type: RuntimeEventTypes.SYSTEM_STATUS,
                    level: "warning",
                    message: `${formatProviderError(event.errorMessage)} Retrying summary in ${seconds} ${
                        seconds === 1 ? "second" : "seconds"
                    } (${event.attempt} of ${event.maxAttempts}).`,
                });
                break;
            }
            case "summarization_retry_attempt_start":
            case "summarization_retry_finished":
                // Pi reports summary progress without a success/failure outcome here.
                break;
            case "tool_execution_start": {
                const callId = event.toolCallId || (event as typeof event & LegacyCallId).callId;
                invokedToolNames.push(event.toolName);
                toolStartedAt.set(callId, Date.now());
                const runtimeTool = describeRuntimeTool(event.toolName, event.args);
                runtimeToolArgs.set(callId, event.args);
                if (hostedSession?.cwd) {
                    void sessionExecutionRecording.legacyTools.start(
                        event.toolCallId,
                        event.toolName,
                        event.args,
                        hostedSession.cwd,
                        runtimeAgentName,
                    );
                }

                const planReview = event.toolName === "write_plan" && event.args?.mode === "review";
                if (planReview) {
                    endThinking();
                }

                if (planReview || event.toolName === "user_interview") {
                    emitRuntimeEvent({
                        type: RuntimeEventTypes.ATTENTION_REQUESTED,
                        reason: planReview ? "planWritten" : "userInterview",
                        agentName: agent.displayName,
                    });
                }

                if (debugLogPath) {
                    appendDebugLog(
                        debugLogPath,
                        [
                            `Event: TOOL START`,
                            `Timestamp: ${new Date().toISOString()}`,
                            `Tool Call ID: ${event.toolCallId}`,
                            `Tool: ${event.toolName}`,
                            `Args:`,
                            formatDebugJson(event.args),
                            "",
                        ].join("\n"),
                    );
                }

                emitRuntimeEvent({
                    type: RuntimeEventTypes.TOOL_START,
                    toolCallId: event.toolCallId,
                    ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                    ...runtimeTool,
                    args: event.args,
                });

                break;
            }
            case "tool_execution_update": {
                if (debugLogPath) {
                    appendDebugLog(
                        debugLogPath,
                        [
                            `Event: TOOL UPDATE`,
                            `Timestamp: ${new Date().toISOString()}`,
                            `Tool Call ID: ${event.toolCallId}`,
                            `Tool: ${event.toolName}`,
                            `Partial Result:`,
                            formatDebugJson(event.partialResult),
                            "",
                        ].join("\n"),
                    );
                }
                const result = normalizeToolResult(event.partialResult);
                emitRuntimeEvent({
                    type: RuntimeEventTypes.TOOL_UPDATE,
                    toolCallId: event.toolCallId,
                    ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                    ...describeRuntimeTool(
                        event.toolName,
                        runtimeToolArgs.get(event.toolCallId) ?? event.args,
                        result.details,
                    ),
                    ...result,
                });
                break;
            }
            case "tool_execution_end": {
                const callId = event.toolCallId || (event as typeof event & LegacyCallId).callId;
                const durationMs = toolStartedAt.has(callId)
                    ? Date.now() - (toolStartedAt.get(callId) as number)
                    : null;
                if (hostedSession?.cwd) {
                    void sessionExecutionRecording.legacyTools.finish(
                        callId,
                        event.toolName,
                        Boolean(event.isError),
                        hostedSession.cwd,
                        runtimeAgentName,
                    );
                }
                if (debugLogPath) {
                    appendDebugLog(
                        debugLogPath,
                        [
                            `Event: TOOL END`,
                            `Timestamp: ${new Date().toISOString()}`,
                            `Tool Call ID: ${event.toolCallId}`,
                            `Tool: ${event.toolName}`,
                            `Status: ${event.isError ? "ERROR" : "OK"}`,
                            `Result:`,
                            formatDebugJson(event.result),
                            "",
                        ].join("\n"),
                    );
                }
                const result = normalizeToolResult(event.result);
                emitRuntimeEvent({
                    type: RuntimeEventTypes.TOOL_END,
                    toolCallId: event.toolCallId,
                    ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                    ...describeRuntimeTool(event.toolName, runtimeToolArgs.get(callId), result.details),
                    isError: Boolean(event.isError),
                    ...result,
                    durationMs,
                });
                toolStartedAt.delete(event.toolCallId);
                runtimeToolArgs.delete(callId);
                break;
            }
            case "turn_start": {
                currentRuntimeTurnId = (event as LegacyTurnId).turnId || crypto.randomUUID();
                assistantMessageSequence = 0;
                thinkingMessageSequence = 0;
                currentAssistantMessageId = null;
                currentThinkingMessageId = null;
                emitRuntimeEvent({ type: RuntimeEventTypes.TURN_START, turnId: currentRuntimeTurnId });
                break;
            }
            case "turn_end": {
                emitRuntimeEvent({ type: RuntimeEventTypes.TURN_END, turnId: currentRuntimeTurnId, ok: true });
                currentAssistantMessageId = null;
                currentThinkingMessageId = null;
                break;
            }
            case "compaction_start": {
                // Manual /compact has its own UI in cmd/compact/index.ts — avoid duplicate status.
                if (event.reason !== "manual") {
                    const label =
                        event.reason === "overflow"
                            ? "Context overflow detected, auto-compacting..."
                            : "Auto-compacting context...";
                    emitRuntimeEvent({
                        type: RuntimeEventTypes.SYSTEM_STATUS,
                        level: "info",
                        message: label,
                    });
                }
                break;
            }
            case "compaction_end": {
                // Manual /compact's success/failure is reported by the slash command itself
                // (which awaits session.compact()). Only emit a UI message for auto runs.
                if (event.reason !== "manual") {
                    if (event.aborted) {
                        emitRuntimeEvent({
                            type: RuntimeEventTypes.SYSTEM_STATUS,
                            level: "warning",
                            message: "Auto-compaction cancelled.",
                        });
                    } else if (event.result) {
                        const message = `Auto-compacted. Tokens before: ${event.result.tokensBefore.toLocaleString()}`;
                        emitRuntimeEvent({
                            type: RuntimeEventTypes.SYSTEM_STATUS,
                            level: "info",
                            message,
                        });
                    } else if (event.errorMessage) {
                        const message = `Auto-compaction failed: ${formatProviderError(event.errorMessage)}`;
                        emitRuntimeEvent({
                            type: RuntimeEventTypes.SYSTEM_STATUS,
                            level: "error",
                            message,
                        });
                    }
                }
                break;
            }
        }
    });

    return {
        resetTurn: (signal) => {
            invokedToolNames = [];
            cancellationSignal = signal;
        },
        drainInvokedToolNames: () => {
            const snapshot = invokedToolNames.slice();
            invokedToolNames = [];
            return snapshot;
        },
        endTurn() {
            try {
                endThinking();
            } finally {
                cancellationSignal = undefined;
            }
        },
        unsubscribe() {
            unsubscribe();
            cancellationSignal = undefined;
            invokedToolNames = [];
            toolStartedAt.clear();
            runtimeToolArgs.clear();
            thinkingActive = false;
            currentAssistantMessageId = null;
            currentThinkingMessageId = null;
        },
    };
}

const reportedSpeedFallbacks = new WeakMap<HostedSession, Set<string>>();

function observeOpenAISpeed(session: AgentSession, hostedSession: HostedSession): void {
    const reported = reportedSpeedFallbacks.get(hostedSession) ?? new Set<string>();
    reportedSpeedFallbacks.set(hostedSession, reported);
    const stream = session.agent.streamFunction;
    // Compaction consumes the same stream, but does not emit an assistant message_end event.
    session.agent.streamFunction = (model, context, options) =>
        lazyStream(
            model,
            async () => await stream(model, context, options),
            {
                onEvent(event) {
                    if (event.type !== "done" && event.type !== "error") return;
                    const fallback = readOpenAISpeedFallback(event.type === "done" ? event.message : event.error);
                    if (!fallback) return;
                    const { chosen, used } = fallback;
                    const key = JSON.stringify([model.provider, model.id, chosen, used]);
                    if (reported.has(key)) return;
                    const shown = emitSystemStatus(
                        hostedSession,
                        `${model.name} is not available at ${openAISpeedLabels[chosen]} on this account. Using ${openAISpeedLabels[used]}.`,
                        { level: "info" },
                    );
                    if (shown) reported.add(key);
                },
            },
            options?.signal,
        );
}

/** Translate native Pi Session events for root and isolated Agent invocations. */
export const nativePiSessionEvents = { attach, observeOpenAISpeed };
