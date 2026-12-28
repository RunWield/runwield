import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { McpIntegration } from "@runwield/pi-ai/mcp";
import type { RunWieldModel } from "@runwield/pi-ai/models";
import type { TurnImage } from "@runwield/pi-ai/turn";
import type { HostedSession } from "../hosted-session.ts";

export { ClaudeCliBackendError } from "./failure.ts";

/** Native host inputs for an admitted Claude CLI model and the Session that owns its history. */
export interface ClaudeCliExecutionSessionOptions {
    cwd: string;
    agentName: string;
    agentDisplayName: string;
    finalSystemPrompt: string;
    model: RunWieldModel;
    sessionManager: SessionManager;
    hostedSession?: HostedSession;
    /** RunWield tool definitions admitted by the application host for this Agent. */
    bridgedTools?: readonly ToolDefinition[];
    /** Live MCP tool selection, refreshed before each turn. */
    mcpIntegration?: McpIntegration;
    /** False for temporary turns that must preserve the root model marker. */
    persistModelChange?: boolean;
}

/** Image input supplied by a host before the backend checks its attachment support. */
interface ClaudeCliTurnImage {
    base64: string;
    mimeType: string;
}

/** One Claude CLI turn with its input, cancellation, and native execution attribution. */
export interface ClaudeCliRunOptions {
    userRequest: string;
    /** Reject an oversized native turn before launching Claude CLI. */
    requireContextFit?: boolean;
    /** Check that the repair is still current before writing its prompt. */
    prepareDispatch?: () => Promise<void>;
    /** Record dispatch after the first prompt write succeeds. */
    recordDispatch?: () => Promise<void>;
    images?: readonly ClaudeCliTurnImage[];
    signal?: AbortSignal;
    requestId?: string;
    attemptId?: string;
    dispatchKind?: string;
    executionKind?: "root" | "isolated" | "delegated";
    mode?: "foreground" | "background";
    parentExecutionId?: string;
    parentToolCallId?: string;
    taskId?: string;
    sourceSurface?: string;
    userInitiated?: boolean;
}

/** The pending Claude input visible to native steering consumers. */
export interface ClaudeCliQueueUpdateEvent {
    type: "queue_update";
    steering: string[];
    followUp: string[];
}

/** Receives each change to the pending input queue. */
export type ClaudeCliQueueListener = (event: ClaudeCliQueueUpdateEvent) => void;

/** Claude backend state used by root and isolated native Session hosts. */
export interface ClaudeCliExecutionSession {
    readonly kind: "claude-cli";
    readonly id: string;
    readonly model: RunWieldModel;
    readonly sessionManager: SessionManager;
    readonly isStreaming: boolean;
    /** Return a snapshot of transcript messages known to the live Session. */
    getMessages(): AgentMessage[];
    /** Replay saved context and run one turn, committing its changes to the Session. */
    runTurn(options: ClaudeCliRunOptions): Promise<AgentMessage[]>;
    /** Request cancellation of the active turn. */
    abort(): void;
    /** Cancel any active turn when the native host releases the Session. */
    dispose(): void;
    /** Remove queued input before delivery, or fail if it can no longer be cleared as a group. */
    clearQueue(): void;
    /** Queue text for delivery to Claude, including input received during startup. */
    steer(text: string, images?: TurnImage[]): Promise<void>;
    /** Send a follow-up through Claude's live input queue. */
    followUp(text: string, images?: TurnImage[]): Promise<void>;
    /** Recall one pending input when it has not been acknowledged. */
    removeSteeringMessage(index: number): Promise<boolean>;
    /** Read pending steering in delivery order. */
    getSteeringMessages(): string[];
    /** Subscribe to queue updates and return a function to detach the listener. */
    subscribe(listener: ClaudeCliQueueListener): () => void;
}

/** Open a native Claude Session over the supplied history without starting a turn. */
export async function openClaudeCliExecutionSession(
    options: ClaudeCliExecutionSessionOptions,
): Promise<ClaudeCliExecutionSession> {
    const { NativeClaudeCliSession } = await import("./execution-session.ts");
    return new NativeClaudeCliSession(options);
}
