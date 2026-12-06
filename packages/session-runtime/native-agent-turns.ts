import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { SessionManager, type AgentSession, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BashAllowedCommands } from "@runwield/parsing/bash-command-policy";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import type { McpIntegration } from "@runwield/pi-ai/mcp";
import type { TriageMeta } from "@runwield/workflow/state";
import {
    disposeExecutionSession,
    getExecutionSteeringTarget,
    getRootExecutionMessages,
    isExecutionSession,
    type BuildExecutionSessionResult,
    type SessionImageInput,
} from "./execution-backend.ts";
import { sessionExecutionRecording, type ExecutionOutcome } from "./execution-recording.ts";
import type { HostedSession, ManagedOperationCapability, RootAgentRebuildOptions } from "./host.ts";
import { runPrompt } from "./native-pi-prompt.ts";
import { RunawayLoopGuardStoppedError } from "./native-request-guards.ts";
import { nativePiSessionEvents, type NativePiSessionEventSubscription } from "./native-session-events.ts";
import { normalizeRuntimeUsage } from "./provider-usage.ts";
import {
    completeRequestDispatch,
    failRequestDispatch,
    prepareRequestDispatch,
    type RequestDispatchKind,
} from "./request-attempts.ts";

export {
    createClaudeExecutionSession,
    createPiExecutionSession,
    disposeExecutionSession,
    getExecutionSteeringTarget,
    getRootExecutionMessages,
    isExecutionSession,
    type BuildAgentSessionResult,
    type BuildExecutionSessionResult,
    type ExecutionSession,
    type SessionImageInput,
    type SessionPromptState,
} from "./execution-backend.ts";
export {
    buildAgentTransitionPrompt,
    publishTransitionSteeringConsumption,
    runPrompt,
    type AgentTransitionSteeringEntry,
    type SessionModelContext,
} from "./native-pi-prompt.ts";

// Native construction still admits the backend and binds application tools.
function loadNativeAgentComposition() {
    return import("../../src/shared/session/session.ts");
}

export interface RunIsolatedAgentSessionOptions {
    hostedSession: HostedSession;
    agentName: string;
    /** Optional explicit tool override; defaults to agent frontmatter tools. */
    toolNames?: string[];
    inheritedBashAllowedCommands?: BashAllowedCommands;
    customTools?: ToolDefinition[];
    mcpRootTools?: ToolDefinition[];
    mcpIntegration?: McpIntegration;
    /** Optional explicit model override in provider/id format. */
    modelOverride?: string;
    thinkingLevelOverride?: ThinkingLevel;
    temperatureOverride?: number;
    /** The user-facing request/instruction to send to the agent */
    userRequest: string;
    images?: SessionImageInput[];
    /** Optional triage metadata threaded into auto-wired plan_written. */
    triageMeta?: TriageMeta;
    /** Select a definition from RunWield's canonical hidden-subagent registry. */
    subAgentDefinition?: RootAgentRebuildOptions["subAgentDefinition"];
    /** Optional manager to carry
context across successive isolated invocations (e.g. nudging a Reviewer that omitted its terminal tool call).
Defaults to a fresh in-memory manager, which keeps the invocation isolated from the workflow transcript. */
    sessionManager?: SessionManager;
    /** Execution cwd for file tools and agent operations. */
    cwd?: string;
    /** Optional DEBUG log destination for this invocation. */
    debugLogPath?: string;
    /** Optional session-scoped project state note for the system prompt. */
    projectStateContext?: string;
    /** Legacy option name: whether to register the single-replacement edit tool. */
    includeEditFallback?: boolean;
    /** True when invocation policy must not borrow root /model state. */
    ignoreManualModelOverride?: boolean;
    /** False when thinking is temporary and must not update root footer state. */
    updateHostedThinkingLevel?: boolean;
    /** False for temporary Claude CLI turns that must not append a root model marker. */
    persistModelChange?: boolean;
    /** True when a temporary turn must fail instead of compacting root context. */
    disableAutoCompaction?: boolean;
    /** Optional cancellation signal for transient delegated sessions. */
    signal?: AbortSignal;
    /** Independent read-only child without foreground ownership. */
    background?: boolean;
    dispatchKind?: RequestDispatchKind;
    /** Explicitly continue this isolated request's prior failed attempt. */
    resumePreviousRequest?: boolean;
    /** Request identity owned by a controller that runs several attempts as one unfinished unit of work. */
    controllerRequestId?: string;
    managedOperationCapability?: ManagedOperationCapability;
    onExecutionSessionBuilt?: (built: BuildExecutionSessionResult) => void;
    parentExecutionId?: string;
    parentToolCallId?: string;
    taskId?: string;
}

export function requireHostedSession(
    hostedSession: HostedSession | string | null | undefined,
    caller: string,
): HostedSession {
    if (!hostedSession || typeof hostedSession !== "object") {
        throw new Error(`${caller}: hostedSession is required`);
    }
    const candidate = hostedSession;
    if (
        typeof candidate.getRootAgentSession !== "function" ||
        typeof candidate.setRootAgentSession !== "function" ||
        typeof candidate.getRootAgentName !== "function" ||
        typeof candidate.setRootAgentName !== "function"
    ) {
        throw new Error(`${caller}: hostedSession must be a HostedSession`);
    }
    return candidate;
}

/** Run a disposable isolated Agent invocation with the application's native backend and tool composition. */
export async function runIsolatedAgentSession(opts: RunIsolatedAgentSessionOptions): Promise<AgentMessage[]> {
    const { workflowEvents, WorkflowStepCompleted } = await import("@runwield/workflow/events");
    const hostedSession = requireHostedSession(opts.hostedSession, "runIsolatedAgentSession");
    const managedOperationCapability = opts.background
        ? null
        : opts.managedOperationCapability || hostedSession.getManagedOperationCapability?.() || null;
    const projectStateContext = opts.projectStateContext ?? hostedSession.getProjectStateContext();

    const { buildExecutionSession } = await loadNativeAgentComposition();
    const built = await buildExecutionSession({
        ...opts,
        hostedSession,
        cwd: opts.cwd || hostedSession.cwd,
        projectStateContext,
        mcpRootTools: [],
        mcpIntegration: undefined,
    });
    const {
        session,
        agentDef,
        promptState,
        tools,
        effectiveToolDefinitions,
        contextProjection,
        resolvedModel,
        resolvedThinkingLevel,
    } = built;
    const executionSession = built.executionSession || null;
    const executionRoot = executionSession || session;
    const steeringTarget = executionSession ? getExecutionSteeringTarget(executionSession) : session;
    let nativeEvents: NativePiSessionEventSubscription | undefined;
    let unsubscribeMetrics = () => {};
    let agentInfoId = "";
    let steeringTargetId = "";
    let registeredSubAgent = false;
    const abortChild = () => {
        try {
            steeringTarget.abort();
        } catch (_e) {
            /* ignore */
        }
    };

    try {
        opts.signal?.throwIfAborted();
        unsubscribeMetrics =
            executionSession && executionSession.kind !== "pi"
                ? () => {}
                : sessionExecutionRecording.pi.attach(session as AgentSession, hostedSession, contextProjection);
        nativeEvents =
            executionSession && executionSession.kind !== "pi"
                ? undefined
                : nativePiSessionEvents.attach({
                      session: session as AgentSession,
                      agent: agentDef,
                      debugLogPath: opts.debugLogPath,
                      hostedSession: opts.background ? undefined : hostedSession,
                  });
        if (!opts.background) {
            hostedSession.addSubAgentSession(steeringTarget, managedOperationCapability);
            registeredSubAgent = true;
            const finalModel = resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : undefined;
            agentInfoId = hostedSession.pushAgentInfo(
                agentDef.displayName,
                finalModel,
                resolvedModel?.provider || "",
                opts.agentName,
            );
            steeringTargetId = hostedSession.pushSteeringTargetSession(steeringTarget);
        }
        opts.onExecutionSessionBuilt?.(built);
        opts.signal?.addEventListener("abort", abortChild, { once: true });
        opts.signal?.throwIfAborted();
        const dispatch = prepareRequestDispatch(session.sessionManager, {
            userRequest: opts.userRequest,
            dispatchKind: opts.dispatchKind || "interactive",
            resumePreviousRequest: opts.resumePreviousRequest === true,
            ...(opts.controllerRequestId ? { controllerRequestId: opts.controllerRequestId } : {}),
            ...(opts.taskId ? { taskId: opts.taskId } : {}),
            backend: executionSession?.kind || "pi",
        });
        const beforeCount = getRootExecutionMessages(executionRoot).length;
        const executionKind = opts.parentToolCallId || opts.taskId ? "delegated" : "isolated";
        const mode = opts.background ? "background" : "foreground";
        try {
            let messages;
            if (executionSession?.kind === "claude-cli") {
                messages = await workflowEvents(hostedSession).withSource(steeringTarget, () =>
                    executionSession.session.runTurn({
                        userRequest: dispatch.userRequest,
                        images: opts.images,
                        requireContextFit: opts.disableAutoCompaction === true,
                        signal: opts.signal,
                        requestId: dispatch.requestId,
                        attemptId: dispatch.attemptId,
                        dispatchKind: opts.dispatchKind || "interactive",
                        executionKind,
                        mode,
                        parentExecutionId: opts.parentExecutionId,
                        parentToolCallId: opts.parentToolCallId,
                        taskId: opts.taskId,
                        sourceSurface: hostedSession.localInputSurface || hostedSession.notificationSurface || "cli",
                    }),
                );
            } else {
                if (!nativeEvents)
                    throw new Error("runIsolatedAgent: native Pi Session is missing its event subscription");
                const turnEvents = nativeEvents;
                const recorder = sessionExecutionRecording.create({
                    projectRoot: opts.cwd || hostedSession.cwd,
                    sessionId: session.sessionManager?.getSessionId?.(),
                    managedSessionId: hostedSession.getManagedMetadata()?.runwieldSessionId,
                    requestId: dispatch.requestId,
                    attemptId: dispatch.attemptId,
                    commandId: hostedSession.activeCommandInvocationId || undefined,
                    parentExecutionId: opts.parentExecutionId,
                    parentToolCallId: opts.parentToolCallId,
                    taskId: opts.taskId,
                    agent: opts.agentName,
                    provider: resolvedModel?.provider || session.model?.provider,
                    model: resolvedModel?.id || session.model?.id,
                    backend: "pi",
                    dispatchKind: opts.dispatchKind || "interactive",
                    executionKind,
                    mode,
                    sourceSurface: hostedSession.localInputSurface || hostedSession.notificationSurface || "cli",
                });
                const recording = await sessionExecutionRecording.pi.begin(
                    session as AgentSession,
                    recorder,
                    tools,
                    effectiveToolDefinitions,
                    contextProjection,
                );
                let piOutcome: ExecutionOutcome = "succeeded";
                let piReason = "completed";
                try {
                    messages = await workflowEvents(hostedSession).withSource(steeringTarget, () =>
                        runPrompt({
                            session: session as AgentSession,
                            agentDef,
                            agentName: opts.agentName,
                            userRequest: dispatch.userRequest,
                            finalSystemPrompt: promptState.text,
                            images: opts.images,
                            nativeEvents: turnEvents,
                            resolvedModel,
                            resolvedThinkingLevel,
                            cwd: opts.cwd || hostedSession.cwd,
                            debugLogPath: opts.debugLogPath,
                            signal: opts.signal,
                            disableAutoCompaction: opts.disableAutoCompaction === true,
                            requestId: dispatch.requestId,
                        }),
                    );
                } catch (err) {
                    piOutcome =
                        opts.signal?.reason instanceof WorkflowStepCompleted
                            ? "succeeded"
                            : opts.signal?.aborted
                              ? "canceled"
                              : "failed";
                    piReason =
                        err instanceof RunawayLoopGuardStoppedError
                            ? "runaway_loop_guard"
                            : piOutcome === "succeeded"
                              ? "completed"
                              : piOutcome;
                    throw err;
                } finally {
                    await recording.finish(piOutcome, piReason);
                    hostedSession?.forgetExecutionToolCalls(recorder.executionId);
                }
            }
            completeRequestDispatch(session.sessionManager, dispatch);
            return messages;
        } catch (error) {
            if (opts.signal?.reason instanceof WorkflowStepCompleted) {
                completeRequestDispatch(session.sessionManager, dispatch);
                return getRootExecutionMessages(executionRoot);
            }
            failRequestDispatch(
                session.sessionManager,
                dispatch,
                getRootExecutionMessages(executionRoot).length > beforeCount,
            );
            throw error;
        }
    } finally {
        opts.signal?.removeEventListener("abort", abortChild);
        if (steeringTargetId) {
            try {
                hostedSession.popSteeringTargetSession(steeringTargetId);
            } catch (_e) {
                /* ignore */
            }
        }
        if (agentInfoId) {
            try {
                hostedSession.popAgentInfo(agentInfoId);
            } catch (_e) {
                /* ignore */
            }
        }
        if (registeredSubAgent) {
            try {
                hostedSession.removeSubAgentSession(steeringTarget);
            } catch (_e) {
                /* ignore */
            }
        }
        try {
            nativeEvents?.unsubscribe();
            unsubscribeMetrics();
        } catch (_e) {
            /* ignore */
        }
        try {
            if (isExecutionSession(executionRoot)) await disposeExecutionSession(executionRoot);
            else session.dispose();
        } catch (_e) {
            /* ignore */
        }
    }
}

interface InMemoryGuideOptions {
    cwd: string;
    signal?: AbortSignal;
    onUsage?: (usage: import("./events.ts").RuntimeUsage) => void | Promise<void>;
}

interface InMemoryGuideResult {
    stdout: string;
    provider: string;
    model: string;
    thinkingLevel?: string;
}

/** Run the project’s Guide in memory and return its text and model details. Reports measured usage when requested. */
export async function generateInMemoryGuide(
    prompt: string,
    options: InMemoryGuideOptions,
): Promise<InMemoryGuideResult> {
    const { buildAgentSession } = await loadNativeAgentComposition();
    const { session, resolvedModel, resolvedThinkingLevel } = await buildAgentSession({
        agentName: "guide",
        cwd: options.cwd,
        sessionManager: SessionManager.inMemory(options.cwd),
    });
    const pendingUsageWrites: Promise<void>[] = [];
    const unsubscribe = session.subscribe((event) => {
        if (event.type !== "message_end" || event.message.role !== "assistant") return;
        const usage = event.message.usage;
        pendingUsageWrites.push(Promise.resolve().then(() => options.onUsage?.(normalizeRuntimeUsage(usage))));
    });
    const abort = () => {
        void session.abort();
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
        options.signal?.throwIfAborted();
        await codingAgent.prompt(session, { text: prompt });
        await Promise.all(pendingUsageWrites);
        options.signal?.throwIfAborted();
        const message = session.messages.findLast((entry) => entry.role === "assistant");
        if (message?.role === "assistant" && message.stopReason === "error") {
            throw new Error(message.errorMessage || "Guided Review generation failed.");
        }
        const output =
            message?.role === "assistant"
                ? message.content
                      .filter((block) => block.type === "text")
                      .map((block) => block.text)
                      .join("\n")
                : "";
        if (!output) throw new Error("RunWield Guided Review returned no assistant output.");
        return {
            stdout: output,
            provider: resolvedModel.provider,
            model: resolvedModel.id,
            thinkingLevel: resolvedThinkingLevel,
        };
    } finally {
        options.signal?.removeEventListener("abort", abort);
        unsubscribe();
        session.dispose();
    }
}
