import type { McpIntegration } from "@runwield/pi-ai/mcp";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RunWieldModel } from "@runwield/pi-ai/models";
import type { JsonValue } from "@runwield/parsing/jsonc";
import { emitHostedSessionRuntimeEvent, emitSystemStatus } from "../event-publication.ts";
import type { HostedSession } from "../hosted-session.ts";
import { normalizeRuntimeUsage } from "../provider-usage.ts";
import { RuntimeEventTypes } from "../events.ts";
import type { TurnImage } from "@runwield/pi-ai/turn";
import { WorkflowStepCompleted } from "@runwield/workflow/events";
import { prepareClaudeCliCommand, type PreparedClaudeCliCommand, removeClaudeCliFiles } from "./command.ts";
import {
    backendStatusLevel,
    buildBackendStatusEntry,
    ClaudeCliBackendError,
    type ClaudeCliBackendErrorKind,
    sanitizeStderrForDisplay,
} from "./failure.ts";
import {
    type ClaudeCliProcessResult,
    type ClaudeCliProcessStatus,
    spawnClaudeCliProcess,
    waitForClaudeStreamSettlement,
} from "./process.ts";
import { ClaudeCliMissingResultError, type ClaudeCliUsage, parseClaudeCliStream } from "./stream-parser.ts";
import { sessionMcpTurn, type ClaudeMcpTurn } from "../mcp/turn/host.ts";
import { buildClaudeCliInput } from "./conversation.ts";
import { sessionExecutionRecording } from "../execution-recording.ts";
import { requireContextCapacity } from "../native-prompt-compaction.ts";
import { estimateContextTextTokens } from "../session-context-report.ts";
import type {
    ClaudeCliExecutionSession,
    ClaudeCliExecutionSessionOptions,
    ClaudeCliQueueListener,
    ClaudeCliQueueUpdateEvent,
    ClaudeCliRunOptions,
} from "./host.ts";

type SessionAppendMessage = Parameters<SessionManager["appendMessage"]>[0];
type ParsedClaudeOutput = Awaited<ReturnType<typeof parseClaudeCliStream>>;

/** Classified provider evidence before it is published to the status transcript. */
interface ClaudeProcessFailure {
    kind: ClaudeCliBackendErrorKind;
    exitCode: number | null;
    detail: string;
}

/** A settled stdout reader, including an error emitted before input can finish. */
type ClaudeOutputOutcome = { parsed: ParsedClaudeOutput } | { error: Error };

/** Coalesce runtime deltas before broadcasting them to Session clients. */
class RuntimeDeltaBuffer {
    private buffered = "";
    private flushTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(private readonly emit: (delta: string) => void) {}

    /** Add a nonempty delta and schedule its delivery. */
    push(delta: string): void {
        if (!delta) return;
        this.buffered += delta;
        if (this.flushTimer !== null) return;
        this.flushTimer = setTimeout(() => this.flush(), 16);
    }

    /** Deliver buffered content before a tool event or turn settlement. */
    flush(): void {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        if (!this.buffered) return;
        const delta = this.buffered;
        this.buffered = "";
        this.emit(delta);
    }
}

/** Pending user input tracked until Claude replays or recalls its ID. */
interface PendingSteeringMessage {
    id: string;
    text: string;
}

/** Live Claude CLI state and native turn orchestration. */
export class NativeClaudeCliSession implements ClaudeCliExecutionSession {
    readonly kind = "claude-cli";
    readonly id: string;
    readonly model: RunWieldModel;
    private readonly agentName: string;
    private readonly agentDisplayName: string;
    readonly sessionManager: SessionManager;
    private readonly finalSystemPrompt: string;
    private readonly cwd: string;
    private readonly hostedSession?: HostedSession;
    private readonly bridgedTools: ToolDefinition[];
    private readonly mcpIntegration?: McpIntegration;
    private readonly mcpToolNames: Set<string>;
    private readonly persistModelChange: boolean;
    private readonly messages: AgentMessage[] = [];
    private readonly steeringMessages: PendingSteeringMessage[] = [];
    private activeProcess: ClaudeCliProcessResult | null = null;
    private resultAwaitingSteering = false;
    private readonly queueListeners = new Set<ClaudeCliQueueListener>();
    private turnAbortController: AbortController | null = null;
    isStreaming = false;

    /** Bind native turn dependencies and hydrate the current transcript messages. */
    constructor(options: ClaudeCliExecutionSessionOptions) {
        this.id = `claude-cli:${crypto.randomUUID()}`;
        this.cwd = options.cwd;
        this.agentName = options.agentName;
        this.agentDisplayName = options.agentDisplayName;
        this.finalSystemPrompt = options.finalSystemPrompt;
        this.model = options.model;
        this.sessionManager = options.sessionManager;
        this.hostedSession = options.hostedSession;
        this.bridgedTools = [...(options.bridgedTools || [])];
        this.mcpIntegration = options.mcpIntegration;
        this.mcpToolNames = new Set(options.mcpIntegration?.getTools().map((tool) => tool.name));
        this.persistModelChange = options.persistModelChange !== false;
        this.messages = this.readMessages();
    }

    /** @inheritdoc */
    getMessages(): AgentMessage[] {
        return [...this.messages];
    }

    /** @inheritdoc */
    dispose(): void {
        this.abort();
    }

    /** @inheritdoc */
    abort(): void {
        this.turnAbortController?.abort();
    }

    /** @inheritdoc */
    clearQueue(): void {
        if (this.steeringMessages.length === 0) return;
        if (this.activeProcess) {
            throw new Error("Claude CLI steering is already sent and cannot be recalled before acknowledgment");
        }
        this.steeringMessages.splice(0, this.steeringMessages.length);
        this.emitQueueUpdate();
    }

    /** @inheritdoc */
    steer(text: string, images?: TurnImage[]): Promise<void> {
        if (images && images.length > 0) {
            throw new Error("Claude CLI execution backend does not support image attachments in live steering");
        }
        const message = { id: crypto.randomUUID(), text };
        this.steeringMessages.push(message);
        this.emitQueueUpdate();
        return this.activeProcess?.sendUserMessage(text, message.id) || Promise.resolve();
    }

    /** @inheritdoc */
    async removeSteeringMessage(index: number): Promise<boolean> {
        const message = this.steeringMessages[index];
        if (!message) return false;
        if (this.activeProcess && !(await this.activeProcess.cancelUserMessage(message.id))) return false;
        const currentIndex = this.steeringMessages.indexOf(message);
        if (currentIndex < 0) return false;
        this.steeringMessages.splice(currentIndex, 1);
        this.emitQueueUpdate();
        await this.closeInputAfterResult();
        return true;
    }

    /** @inheritdoc */
    async followUp(text: string, images?: TurnImage[]): Promise<void> {
        await this.steer(text, images);
    }

    /** @inheritdoc */
    getSteeringMessages(): string[] {
        return this.steeringMessages.map((message) => message.text);
    }

    /** @inheritdoc */
    subscribe(listener: ClaudeCliQueueListener): () => void {
        this.queueListeners.add(listener);
        return () => this.queueListeners.delete(listener);
    }

    /** Close the child input once a result has arrived and pending steering has settled. */
    private async closeInputAfterResult(): Promise<void> {
        if (!this.resultAwaitingSteering || this.steeringMessages.length > 0 || !this.activeProcess) return;
        await this.closeActiveInput();
    }

    /** Stop delivering steering to this child while retaining all pending input. */
    private async closeActiveInput(): Promise<void> {
        const process = this.activeProcess;
        this.activeProcess = null;
        await process?.closeInput();
    }

    /** Notify the host when the pending steering list changes. */
    private emitQueueUpdate(): void {
        const event: ClaudeCliQueueUpdateEvent = {
            type: "queue_update",
            steering: this.getSteeringMessages(),
            followUp: [],
        };
        for (const listener of this.queueListeners) listener(event);
    }

    /** @inheritdoc */
    async runTurn(options: ClaudeCliRunOptions): Promise<AgentMessage[]> {
        const bridgedTools = this.mcpIntegration
            ? [
                  ...this.bridgedTools.filter((tool) => !this.mcpToolNames.has(tool.name)),
                  ...this.mcpIntegration.getTools(),
              ]
            : this.bridgedTools;

        const preparedTurn = options.signal?.aborted ? null : this.prepareTurnInput(options, bridgedTools);
        const selector = this.model.id;
        let bridge: ClaudeMcpTurn | null = null;
        let command: PreparedClaudeCliCommand | null = null;
        let process: ClaudeCliProcessResult | null = null;
        let statusEmitted = false;
        const dispatchReady = options.recordDispatch && Promise.withResolvers<boolean>();
        let awaitingDispatch = Boolean(dispatchReady);
        let assistantAuthenticationFailed = false;
        this.turnAbortController = new AbortController();
        const combinedSignal = options.signal
            ? AbortSignal.any([options.signal, this.turnAbortController.signal])
            : this.turnAbortController.signal;
        this.isStreaming = true;
        this.resultAwaitingSteering = false;

        const emitFailure = (
            kind: ConstructorParameters<typeof ClaudeCliBackendError>[0],
            exitCode: number | null,
            message?: string,
        ) => {
            if (options.signal?.reason instanceof WorkflowStepCompleted) return;
            if (statusEmitted || awaitingDispatch) return;
            statusEmitted = true;
            const entry = buildBackendStatusEntry(kind, {
                exitCode,
                ...(message ? { message } : {}),
                requestId: options.requestId,
                attemptId: options.attemptId,
            });
            this.sessionManager.appendCustomEntry("runwield.backend_status", entry);
            emitSystemStatus(this.hostedSession, entry.message, { level: backendStatusLevel(entry.kind) });
        };

        const noteAssistantAuthenticationFailure = () => {
            assistantAuthenticationFailed = true;
        };

        const readProcessFailure = async (
            child: ClaudeCliProcessResult,
            status: ClaudeCliProcessStatus | null,
            parsed: ParsedClaudeOutput | null,
        ): Promise<ClaudeProcessFailure> => {
            const stderr = status ? await child.stderrText : "";
            combinedSignal.throwIfAborted();
            const diagnostic = parsed?.metadata.isError ? parsed.metadata.errorDetails || parsed.text : "";
            const authenticationFailed =
                assistantAuthenticationFailed || isAuthFailure(diagnostic) || isAuthFailure(stderr);
            const kind =
                status && authenticationFailed
                    ? "auth_failed"
                    : status && (parsed?.metadata.isError || !status.success)
                      ? "non_zero_exit"
                      : "malformed_stream";
            return {
                kind,
                exitCode: status?.code ?? null,
                detail:
                    kind === "malformed_stream"
                        ? ""
                        : sanitizeStderrForDisplay(diagnostic) || sanitizeStderrForDisplay(stderr),
            };
        };

        const reportProcessFailure = ({ kind, exitCode, detail }: ClaudeProcessFailure, streamClosedEarly: boolean) => {
            const base = buildBackendStatusEntry(kind, { exitCode }).message;
            const message = streamClosedEarly && detail ? `${base}\n${detail}` : detail || base;
            emitFailure(kind, exitCode, streamClosedEarly ? undefined : message);
            return new ClaudeCliBackendError(kind, { exitCode, message });
        };

        const recorder = sessionExecutionRecording.create({
            projectRoot: this.cwd,
            hostedSession: this.hostedSession ?? undefined,
            commandId: this.hostedSession?.activeCommandInvocationId || undefined,
            sessionId: this.sessionManager.getSessionId(),
            managedSessionId: this.hostedSession?.getManagedMetadata()?.runwieldSessionId,
            segmentId:
                options.executionKind === "root"
                    ? this.hostedSession?.getManagedMetadata()?.currentSegmentId
                    : undefined,
            agent: this.agentName,
            provider: this.model.provider,
            model: this.model.id,
            backend: "claude-cli",
            requestId: options.requestId,
            attemptId: options.attemptId,
            dispatchKind: options.dispatchKind,
            executionKind: options.executionKind || "root",
            mode: options.mode || "foreground",
            parentExecutionId: options.parentExecutionId,
            parentToolCallId: options.parentToolCallId,
            taskId: options.taskId,
            sourceSurface: options.sourceSurface || "cli",
            userInitiated: options.userInitiated,
        });
        const pendingObservations = new Set<Promise<void>>();
        const observe = (pending: Promise<void>) => {
            pendingObservations.add(pending);
            void pending.then(
                () => pendingObservations.delete(pending),
                () => pendingObservations.delete(pending),
            );
        };
        let executionOutcome: import("../execution-recording.ts").ExecutionOutcome = "succeeded";
        let failureKind: string | undefined;

        let flushRuntimeDeltas = () => {};
        const nativeCallIds = new Set<string>();
        let firstTextDeltaRecorded = false;
        const stdoutAbort = new AbortController();
        let stdout: Promise<ClaudeOutputOutcome> | undefined;
        try {
            await recorder.recordExecutionStart();
            observe(recorder.recordResponseLatency("turn_start"));
            if (!preparedTurn) throw new ClaudeCliBackendError("canceled");
            combinedSignal.throwIfAborted();
            await recorder.recordToolExposure(bridgedTools, "partial");
            combinedSignal.throwIfAborted();
            if (bridgedTools.length > 0) {
                try {
                    bridge = await sessionMcpTurn.openClaude({
                        tools: bridgedTools,
                        cwd: this.cwd,
                        hostedSession: this.hostedSession,
                        sessionManager: this.sessionManager,
                        onMessage: (message) => {
                            this.messages.push(message);
                            if (message.role === "assistant") {
                                for (const part of message.content) {
                                    if (part.type === "toolCall") {
                                        this.hostedSession?.recordToolExecution(part.id, recorder.executionId);
                                    }
                                }
                            } else if (message.role === "toolResult") {
                                this.hostedSession?.forgetToolExecution(message.toolCallId);
                            }
                            observe(recorder.recordBridgeMessage(message));
                        },
                        signal: combinedSignal,
                        assistantBase: {
                            api: this.model.api,
                            provider: this.model.provider,
                            model: this.model.id,
                        },
                        onUnexpectedDisconnect: () => {
                            if (!combinedSignal.aborted) emitFailure("bridge_disconnected", null);
                        },
                        dispatchReady: dispatchReady?.promise,
                        beforeRuntimeToolEvent: () => flushRuntimeDeltas(),
                        readPendingSteering: () => this.getSteeringMessages(),
                        onTerminalAccepted: () => process?.kill(),
                    });
                } catch (error) {
                    if (combinedSignal.aborted) throw error;
                    executionOutcome = "failed";
                    failureKind = "bridge_startup_failed";
                    emitFailure("bridge_startup_failed", null);
                    throw new ClaudeCliBackendError("bridge_startup_failed");
                }
            }
            combinedSignal.throwIfAborted();
            command = await prepareClaudeCliCommand({
                selector,
                systemPrompt: preparedTurn.systemPrompt,
                ...(bridge ? { mcpConfig: bridge.config } : {}),
                allowedToolNames: bridge?.allowedToolNames,
            });
            combinedSignal.throwIfAborted();
            try {
                process = spawnClaudeCliProcess(command, this.cwd, combinedSignal);
            } catch (error) {
                if (combinedSignal.aborted) throw error;
                if (error instanceof ClaudeCliBackendError) emitFailure(error.kind, error.exitCode);
                throw error;
            }

            if (options.prepareDispatch) await options.prepareDispatch();
            combinedSignal.throwIfAborted();

            let inputAccepted = false;
            let inputPublished = false;
            const pendingOutputEffects: (() => void)[] = [];
            const publishOutput = (effect: () => void) => {
                if (inputPublished) effect();
                else pendingOutputEffects.push(effect);
            };
            const earlySteering = [...this.steeringMessages];
            const initialInput = process.sendUserMessage(preparedTurn.stdinText);
            this.activeProcess = process;
            const earlyInputs = earlySteering.map((message) => process!.sendUserMessage(message.text, message.id));
            // A later steering write cannot undo acceptance of the repair prompt.
            const allInputs = Promise.all([initialInput, ...earlyInputs]);
            if (dispatchReady) void allInputs.catch(() => {});
            const input = (dispatchReady ? initialInput : allInputs).then(
                () => {
                    inputAccepted = true;
                },
                () => {},
            );

            const messageId = `claude-cli-assistant:${crypto.randomUUID()}`;
            const thinkingMessageId = `claude-cli-thinking:${crypto.randomUUID()}`;
            const textDeltas = new RuntimeDeltaBuffer((delta) => {
                emitHostedSessionRuntimeEvent(this.hostedSession, {
                    type: RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
                    messageId,
                    delta,
                    agentName: this.agentDisplayName,
                    messageKind: "assistant",
                });
            });
            const thinkingDeltas = new RuntimeDeltaBuffer((delta) => {
                emitHostedSessionRuntimeEvent(this.hostedSession, {
                    type: RuntimeEventTypes.ASSISTANT_THINKING_DELTA,
                    messageId: thinkingMessageId,
                    delta,
                    agentName: this.agentDisplayName,
                });
            });
            flushRuntimeDeltas = () => {
                thinkingDeltas.flush();
                textDeltas.flush();
            };
            stdout = parseClaudeCliStream(
                process.stdout.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
                    signal: stdoutAbort.signal,
                }),
                {
                    onControlReply: (reply) => process!.handleControlReply(reply),
                    onAssistantAuthenticationFailure: noteAssistantAuthenticationFailure,
                    onUserReplay: (id) =>
                        publishOutput(() => {
                            const index = this.steeringMessages.findIndex((message) => message.id === id);
                            if (index < 0) return;
                            this.resultAwaitingSteering = false;
                            const [pending] = this.steeringMessages.splice(index, 1);
                            const message = makeUserMessage(pending.text);
                            this.sessionManager.appendMessage(message);
                            this.messages.push(message as AgentMessage);
                            this.emitQueueUpdate();
                        }),
                    onResult: () =>
                        publishOutput(() => {
                            this.resultAwaitingSteering = true;
                            observe(this.closeInputAfterResult().catch(() => this.abort()));
                        }),
                    onDelta: (delta) =>
                        publishOutput(() => {
                            if (!firstTextDeltaRecorded && delta.text) {
                                firstTextDeltaRecorded = true;
                                observe(recorder.recordResponseLatency("first_text"));
                            }
                            textDeltas.push(delta.text);
                        }),
                    onThinkingObserved: () =>
                        publishOutput(() => observe(recorder.recordResponseLatency("first_response"))),
                    onThinkingDelta: (delta) =>
                        publishOutput(() => {
                            observe(recorder.recordResponseLatency("first_response"));
                            thinkingDeltas.push(delta.text);
                        }),
                    onThinkingEnd: () =>
                        publishOutput(() => {
                            thinkingDeltas.flush();
                            emitHostedSessionRuntimeEvent(this.hostedSession, {
                                type: RuntimeEventTypes.ASSISTANT_THINKING_END,
                                messageId: thinkingMessageId,
                                agentName: this.agentDisplayName,
                            });
                        }),
                    onUsage: (observation) =>
                        publishOutput(() => {
                            observe(
                                recorder.recordModelUsage({
                                    sourceId: observation.sourceId,
                                    inputTokens: observation.usage.inputTokens,
                                    outputTokens: observation.usage.outputTokens,
                                    cacheReadTokens: observation.usage.cacheReadTokens,
                                    cacheWriteTokens: observation.usage.cacheWriteTokens,
                                    costUsd: observation.usage.costUsd,
                                    costSource: observation.usage.costUsd === null ? "unavailable" : "reported",
                                    costAvailability: observation.usage.costUsd === null ? "unavailable" : "complete",
                                    inputCacheBasis: "excludes_cache",
                                    startedAt:
                                        observation.aggregationBasis === "alternative"
                                            ? null
                                            : recorder.getObservedTurnStartedAt(),
                                    endedAt:
                                        observation.aggregationBasis === "alternative"
                                            ? null
                                            : new Date().toISOString(),
                                    aggregationBasis: observation.aggregationBasis,
                                    usageKind: observation.aggregationBasis === "alternative" ? "request" : "turn",
                                    model: observation.model || this.model.id,
                                }),
                            );
                        }),
                    onNativeToolStart: (call) =>
                        publishOutput(() => {
                            observe(recorder.recordResponseLatency("first_response"));
                            if (!sessionMcpTurn.isClaudeToolName(call.toolName, bridge)) {
                                nativeCallIds.add(call.callId);
                                observe(recorder.recordToolStart(call.callId, call.toolName, call.args));
                            }
                        }),
                    onNativeToolResult: (res) =>
                        publishOutput(() => {
                            if (nativeCallIds.has(res.callId)) {
                                nativeCallIds.delete(res.callId);
                                observe(
                                    recorder.recordToolFinish(res.callId, "", {
                                        isError: res.isError,
                                        result: res.resultText,
                                    }),
                                );
                            }
                        }),
                    isTerminalAccepted: () => bridge?.acceptedTerminal === true,
                },
            ).then(
                (parsed) => ({ parsed }),
                (reason) => ({ error: reason instanceof Error ? reason : new Error(String(reason)) }),
            );

            // Read stdout alongside stdin. Defer transcript effects until input is accepted,
            // but allow EOF or a parser failure to end startup.
            await Promise.race([input, stdout]);
            if (!inputAccepted) {
                const [status, output] = await Promise.all([
                    process.waitForExitAfterStreamClosed(),
                    waitForClaudeStreamSettlement(stdout),
                ]);
                if (!inputAccepted) {
                    if (output && "error" in output && !(output.error instanceof ClaudeCliMissingResultError)) {
                        combinedSignal.throwIfAborted();
                        emitFailure("malformed_stream", null);
                        throw new ClaudeCliBackendError("malformed_stream");
                    }
                    throw reportProcessFailure(
                        await readProcessFailure(process, status, output && "parsed" in output ? output.parsed : null),
                        true,
                    );
                }
            }
            if (!dispatchReady) combinedSignal.throwIfAborted();
            const { userMessage } = preparedTurn;
            try {
                this.sessionManager.appendMessage(userMessage);
                this.messages.push(userMessage as AgentMessage);
            } finally {
                // The prompt write succeeded even if saving the Session message fails.
                if (options.recordDispatch) await options.recordDispatch();
            }
            awaitingDispatch = false;
            dispatchReady?.resolve(true);
            combinedSignal.throwIfAborted();
            this.sessionManager.appendCustomEntry("runwield.execution_backend", {
                version: 1,
                backend: "claude-cli",
                provider: this.model.provider,
                model: selector,
                outputFormat: "stream-json",
                ...(options.requestId ? { requestId: options.requestId } : {}),
                ...(options.attemptId ? { attemptId: options.attemptId } : {}),
            });

            inputPublished = true;
            for (const effect of pendingOutputEffects.splice(0)) effect();
            const output = await stdout;
            if ("error" in output) {
                combinedSignal.throwIfAborted();
                if (output.error instanceof ClaudeCliMissingResultError) {
                    throw reportProcessFailure(
                        await readProcessFailure(process, await process.waitForExitAfterStreamClosed(), null),
                        true,
                    );
                }
                emitFailure("malformed_stream", null);
                throw output.error instanceof ClaudeCliBackendError
                    ? output.error
                    : new ClaudeCliBackendError("malformed_stream");
            }
            const parsed = output.parsed;
            flushRuntimeDeltas();

            const acceptedTerminal = bridge?.acceptedTerminal === true;
            const outputClosedBeforeInput =
                parsed.sawResult && parsed.stdoutClosed && !acceptedTerminal && this.activeProcess !== null;
            if (outputClosedBeforeInput) {
                // Closed stdout cannot acknowledge steering. Preserve the queue and send EOF
                // so Claude can finish, including when it waits for stdin before exiting.
                observe(this.closeActiveInput().catch(() => {}));
            }

            let status: ClaudeCliProcessStatus | null;
            try {
                status =
                    acceptedTerminal && !parsed.stdoutClosed
                        ? await process.completed
                        : await process.waitForExitAfterStreamClosed();
            } catch (error) {
                if (combinedSignal.aborted) throw error;
                executionOutcome = "failed";
                failureKind = "non_zero_exit";
                emitFailure("non_zero_exit", null);
                throw new ClaudeCliBackendError("non_zero_exit");
            }
            if (combinedSignal.aborted) throw new ClaudeCliBackendError("canceled", { exitCode: status?.code });
            if (!status) {
                throw reportProcessFailure(await readProcessFailure(process, status, parsed), true);
            }
            if (
                parsed.metadata.isError ||
                (bridge?.acceptedTerminal !== true && (!status.success || !parsed.sawResult))
            ) {
                const failure = await readProcessFailure(process, status, parsed);
                if (failure.kind !== "malformed_stream") throw reportProcessFailure(failure, false);
            }
            if (this.persistModelChange) this.sessionManager.appendModelChange(this.model.provider, this.model.id);
            const assistantMessage = makeAssistantMessage(parsed.text, this.model, parsed.metadata.usage);
            this.sessionManager.appendMessage(assistantMessage);
            this.sessionManager.appendCustomEntry("runwield.execution_backend", {
                version: 1,
                backend: "claude-cli",
                provider: this.model.provider,
                model: selector,
                outputFormat: "stream-json",
                ...(options.requestId ? { requestId: options.requestId } : {}),
                ...(options.attemptId ? { attemptId: options.attemptId } : {}),
                ...(parsed.metadata.externalSessionId ? { externalSessionId: parsed.metadata.externalSessionId } : {}),
            });
            this.messages.push(assistantMessage as AgentMessage);
            emitHostedSessionRuntimeEvent(this.hostedSession, {
                type: RuntimeEventTypes.USAGE,
                usage: toRuntimeUsage(parsed.metadata.usage),
            });
            return this.getMessages();
        } catch (error) {
            if (!combinedSignal.aborted) {
                executionOutcome = "failed";
                if (error instanceof ClaudeCliBackendError) failureKind = error.kind;
                throw error;
            }
            executionOutcome = "canceled";
            failureKind = "canceled";
            const cancellation =
                error instanceof ClaudeCliBackendError && error.kind === "canceled"
                    ? error
                    : new ClaudeCliBackendError("canceled");
            emitFailure("canceled", cancellation.exitCode);
            throw cancellation;
        } finally {
            dispatchReady?.resolve(false);
            this.activeProcess = null;
            try {
                try {
                    flushRuntimeDeltas();
                } finally {
                    if (process) {
                        process.kill();
                        await process.completed.catch(() => {});
                        stdoutAbort.abort();
                        await stdout;
                    }
                    if (command) await removeClaudeCliFiles(command);
                }
            } finally {
                try {
                    if (bridge) await bridge.close();
                    observe(recorder.recordResponseLatency("turn_finish"));
                    await Promise.allSettled([...pendingObservations]);
                    await recorder.settleExecution(executionOutcome, failureKind);
                    this.hostedSession?.forgetExecutionToolCalls(recorder.executionId);
                } finally {
                    this.turnAbortController = null;
                    this.isStreaming = false;
                }
            }
        }
    }

    /** Prepare draft input without starting a turn, an execution record, or a subprocess. */
    private prepareTurnInput(options: ClaudeCliRunOptions, bridgedTools: ToolDefinition[]) {
        if (options.images && options.images.length > 0) {
            throw new Error("Claude CLI execution backend does not support image attachments in this slice");
        }
        const userMessage = makeUserMessage(options.userRequest);
        const stdinText = buildClaudeCliInput(this.sessionManager, options.userRequest);
        const systemPrompt =
            this.finalSystemPrompt + sessionMcpTurn.promptAppendix({ host: "Claude Code", bridgedTools });
        if (options.requireContextFit) {
            requireContextCapacity({
                model: this.model,
                estimatedInputTokens: estimateContextTextTokens(systemPrompt) + estimateContextTextTokens(stdinText),
            });
        }
        return { stdinText, systemPrompt, userMessage };
    }

    /** Read the active transcript branch for the host’s message snapshot. */
    private readMessages(): AgentMessage[] {
        return this.sessionManager.getBranch().flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
    }
}

/** Create the ordinary Session message for the current request. */
function makeUserMessage(text: string): SessionAppendMessage {
    return {
        role: "user",
        timestamp: Date.now(),
        content: [{ type: "text", text }],
    };
}

// Pi requires usage on assistant messages; CLI transcripts omit it when no measurement was reported.
/** Create the final Session message from parsed text and provider usage. */
function makeAssistantMessage(text: string, model: RunWieldModel, usage: ClaudeCliUsage): SessionAppendMessage {
    return {
        role: "assistant",
        timestamp: Date.now(),
        content: [{ type: "text", text }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        ...(Object.values(usage).some((value) => value !== null) ? { usage: toPiUsage(usage) } : {}),
        stopReason: "stop",
    } as SessionAppendMessage;
}

/** Convert Claude usage to the runtime event format. */
function toRuntimeUsage(usage: ClaudeCliUsage) {
    return normalizeRuntimeUsage({ ...usage, costUsd: usage.costUsd });
}

/** Convert Claude usage to the transcript message format. */
function toPiUsage(usage: ClaudeCliUsage): Usage {
    const normalized = toRuntimeUsage(usage);
    const tokens = [
        normalized.inputTokens,
        normalized.outputTokens,
        normalized.cacheReadTokens,
        normalized.cacheWriteTokens,
    ];
    // Pi requires numeric Usage fields. Persist the honest partial shape instead:
    // absent measurements and unreported cost components must not become measured zeros.
    // A total is available only when all token categories are known.
    return {
        ...(normalized.inputTokens !== null ? { input: normalized.inputTokens } : {}),
        ...(normalized.outputTokens !== null ? { output: normalized.outputTokens } : {}),
        ...(normalized.cacheReadTokens !== null ? { cacheRead: normalized.cacheReadTokens } : {}),
        ...(normalized.cacheWriteTokens !== null ? { cacheWrite: normalized.cacheWriteTokens } : {}),
        ...(tokens.every((value) => value !== null)
            ? { totalTokens: tokens.reduce<number>((total, value) => total + (value ?? 0), 0) }
            : {}),
        ...(normalized.costUsd !== null ? { cost: { total: normalized.costUsd } } : {}),
    } as Usage;
}

/** Recognize Claude’s API error envelope on a diagnostic channel. */
function readAnthropicErrorType(diagnostic: string): string | undefined {
    const match = /^(?:API Error:\s*)?(?:\d{3}\s*(?:[-:]\s*)?)?(\{[\s\S]*\})$/i.exec(diagnostic.trim());
    if (!match) return;
    try {
        const envelope = JSON.parse(match[1]) as JsonValue;
        if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) || envelope.type !== "error") return;
        const detail = envelope.error;
        if (!detail || typeof detail !== "object" || Array.isArray(detail)) return;
        return typeof detail.type === "string" ? detail.type : undefined;
    } catch {
        return;
    }
}

/** Prefer the provider's error type and retain known human-readable CLI credential diagnostics. */
function isAuthFailure(diagnostic: string): boolean {
    const errorType = readAnthropicErrorType(diagnostic);
    if (errorType) return errorType === "authentication_error";

    return diagnostic.split(/\r?\n/).some((line) => {
        const lineErrorType = readAnthropicErrorType(line);
        if (lineErrorType) return lineErrorType === "authentication_error";
        return (
            /\b(?:authentication (?:failed|required)|(?:failed|unable) to authenticate|not (?:signed|logged) in|sign[ -]in required)\b/i.test(
                line,
            ) ||
            /\b(?:please run|run) \/login\b/i.test(line) ||
            /\banthropic profile login (?:has )?expired\b/i.test(line) ||
            /\b(?:(?:invalid|expired|missing|revoked) (?:api key|oauth token|access token|credentials?)|(?:api key|oauth token|access token|credentials?) (?:(?:has|is|are) )?(?:invalid|expired|missing|revoked))\b/i.test(
                line,
            )
        );
    });
}
