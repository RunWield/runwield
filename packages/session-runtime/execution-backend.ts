import type { AgentDefinition } from "@runwield/agents";
import type { withModelExecutionCompatibility } from "@runwield/pi-ai/coding-agent";
import type { RunWieldModel } from "@runwield/pi-ai/models";
import type { ImageAttachment } from "./events.ts";
import type { PromptToolDefinition } from "./native-system-prompt.ts";
import type { SessionContextProjection } from "./transcript.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ClaudeCliExecutionSession } from "./claude-cli/host.ts";

export interface PiExecutionSession {
    kind: "pi";
    session: AgentSession;
    dispose(): void;
}

export interface ClaudeExecutionSession {
    kind: "claude-cli";
    session: ClaudeCliExecutionSession;
    dispose(): void | Promise<void>;
}

export type ExecutionSession = PiExecutionSession | ClaudeExecutionSession;

export interface ExecutionRunOptions {
    userRequest: string;
    images?: { base64: string; mimeType: string }[];
    signal?: AbortSignal;
}

export function createPiExecutionSession(session: AgentSession): PiExecutionSession {
    return { kind: "pi", session, dispose: () => session.dispose() };
}

export function createClaudeExecutionSession(session: ClaudeCliExecutionSession): ClaudeExecutionSession {
    return { kind: "claude-cli", session, dispose: () => session.dispose() };
}

export function getRootExecutionMessages(rootSession: ExecutionSession | AgentSession | null): AgentMessage[] {
    if (!rootSession) return [];
    if (isExecutionSession(rootSession)) {
        return rootSession.kind === "pi" ? rootSession.session.agent.state.messages : rootSession.session.getMessages();
    }
    return rootSession.agent.state.messages;
}

export function getExecutionSteeringTarget(rootSession: ExecutionSession): AgentSession | ClaudeCliExecutionSession {
    return rootSession.session;
}

export function disposeExecutionSession(rootSession: ExecutionSession): void | Promise<void> {
    return rootSession.dispose();
}

export function isExecutionSession(rootSession: ExecutionSession | AgentSession): rootSession is ExecutionSession {
    return "kind" in rootSession && (rootSession.kind === "pi" || rootSession.kind === "claude-cli");
}

export interface SessionPromptState {
    text: string;
}
export type SessionImageInput = Pick<ImageAttachment, "base64" | "mimeType">;

export interface BuildAgentSessionResult {
    session: AgentSession;
    agentDef: AgentDefinition;
    promptState: SessionPromptState;
    tools: string[];
    finalCustomTools: ToolDefinition[];
    effectiveToolDefinitions: PromptToolDefinition[];
    resolvedModel: ReturnType<typeof withModelExecutionCompatibility<RunWieldModel>>;
    resolvedThinkingLevel: string | undefined;
    resolvedTemperature: number | undefined;
    contextProjection: SessionContextProjection;
    imageMode?: string;
    visionFallbackModelRef?: string;
}

export interface BuildExecutionSessionResult extends Omit<BuildAgentSessionResult, "session"> {
    executionSession: ExecutionSession;
    session: ExecutionSession["session"];
}
