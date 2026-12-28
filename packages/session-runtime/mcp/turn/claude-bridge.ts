import { codingAgent, type ToolCallModel } from "@runwield/pi-ai/coding-agent";
import { normalizeToolResult, type ToolContentBlock } from "@runwield/pi-ai/turn";
import type { JsonRecord as JsonObject, JsonValue } from "@runwield/parsing/jsonc";
import { serveHttp, type HttpServer } from "@runwield/resources/http-server";
import {
    type ExtensionToolContext,
    type ExtensionUIContext,
    type SessionManager,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Server } from "@modelcontextprotocol/sdk/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types";
import { emitHostedSessionRuntimeEvent } from "../../event-publication.ts";
import { describeRuntimeTool, RuntimeEventTypes } from "../../events.ts";
import type { HostedSession } from "../../hosted-session.ts";
import { advertisedMcpAlias, CLAUDE_MCP_TOOL_PREFIX, isLifecycleMcpTool } from "./tool-names.ts";

type ToolContent = ToolContentBlock[];

const CLAUDE_CLI_MCP_PROVENANCE = "claude-cli-mcp";

/** Human-paced workflow tools must survive long Plan Review and interview waits. */
export const CLAUDE_MCP_TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export type ClaudeMcpTurnMessage =
    ReturnType<typeof codingAgent.toolCallMessage> | ReturnType<typeof codingAgent.toolResultMessage>;

export interface ClaudeMcpTurnOptions {
    /** Existing tool definitions admitted for this external CLI turn. */
    tools: readonly ToolDefinition[];
    signal?: AbortSignal;
    sessionManager: SessionManager;
    cwd: string;
    /** Receives live Runtime events for tool blocks. */
    hostedSession?: HostedSession;
    /** Observes each canonical message after it is appended. */
    onMessage?: (message: ClaudeMcpTurnMessage) => void;
    assistantBase: ToolCallModel;
    /** Hold tool calls until the repair prompt and Plan dispatch are recorded. */
    dispatchReady?: Promise<boolean>;
    /** Flush assistant display deltas before emitting a tool event. */
    beforeRuntimeToolEvent?: () => void;
    onUnexpectedDisconnect?: () => void;
    /** Lifecycle calls wait for the backend to deliver pending user steering. */
    readPendingSteering?: () => readonly string[];
    /** Stop the external backend when a terminating lifecycle result is accepted. */
    onTerminalAccepted?: () => void;
}

interface ClaudeMcpServerConfig {
    readonly type: "http";
    readonly url: string;
    readonly headers: { readonly Authorization: string };
    readonly timeout: number;
}

export interface ClaudeMcpTurnConfig {
    readonly mcpServers: { readonly runwield: ClaudeMcpServerConfig };
}

export interface ClaudeMcpTurn {
    /** Write this launch configuration only to Claude's owner-only MCP config file. */
    readonly config: ClaudeMcpTurnConfig;
    /** Claude's bare and qualified tool names, in advertisement order. */
    readonly allowedToolNames: readonly string[];
    readonly acceptedTerminal: boolean;
    /** Stop the listener and close its protocol connections. Idempotent. */
    close(): Promise<void>;
}

interface BridgeToolEntry {
    alias: string;
    internalName: string;
    definition: ToolDefinition;
    kind: "lifecycle" | "capability";
}

interface McpToolInputSchema {
    type: "object";
    properties?: JsonObject;
    required?: string[];
}

interface DelegatedToolResult {
    content: ToolContent;
    structuredContent?: JsonObject;
    details?: JsonObject | null;
    isError?: boolean;
    terminate?: boolean;
}

type McpToolResult = {
    content: ToolContent;
    structuredContent?: JsonObject;
    isError?: boolean;
};

function generateBearerToken(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Minimal extension context: the bridged tools capture HostedSession state at factory time. */
function createToolContext(cwd: string, signal?: AbortSignal): ExtensionToolContext {
    return {
        tools: [],
        executeTool: () => Promise.reject(new Error("Nested tools are not available through the CLI bridge.")),
        ui: {} as ExtensionUIContext,
        mode: "print",
        hasUI: false,
        cwd,
        sessionManager: undefined as never,
        modelRegistry: undefined as never,
        model: undefined,
        scopedModels: [],
        isIdle: () => true,
        isProjectTrusted: () => true,
        signal,
        abort: () => {},
        hasPendingMessages: () => false,
        shutdown: () => {},
        getContextUsage: () => undefined,
        compact: () => {},
        getSystemPrompt: () => "",
    };
}

function stampDetails(details: JsonObject | null | undefined): JsonObject {
    return {
        ...(details !== null && typeof details === "object" ? details : {}),
        provenance: CLAUDE_CLI_MCP_PROVENANCE,
    };
}

function rejectionText(reason: string): string {
    return `runwield lifecycle call rejected: ${reason}`;
}

function formatPendingSteeringRejection(messages: readonly string[]): string {
    const formatted = messages.map((message) => `- ${message}`).join("\n");
    return `user steering is pending. Read this user message before calling the lifecycle tool again:\n${formatted}`;
}

function mergeAbortSignals(first?: AbortSignal, second?: AbortSignal): AbortSignal | undefined {
    const signals = [first, second].filter((signal): signal is AbortSignal => Boolean(signal));
    if (signals.length === 0) return undefined;
    if (signals.length === 1) return signals[0];
    return AbortSignal.any(signals);
}

/**
 * Inbound request hardening for the loopback MCP bridge.
 *
 * GHSA-46jr-4wx8-v453: any process that learns the loopback URL and the random
 * Bearer token (both in-process only) could otherwise stream an arbitrarily
 * large request body — exhausting memory while the SDK parses the JSON — or
 * pass oversized / deeply nested tool-call arguments, exhausting memory while
 * Pi builds its validation structures. We bound both inputs before they reach the SDK.
 */

/** Hard cap on the raw bytes of any inbound MCP request body. */
const MAX_MCP_REQUEST_BYTES = 1_048_576; // 1 MiB
/** Cap on the serialized size of a single tool call's arguments. */
const MAX_MCP_TOOL_CALL_ARG_BYTES = 262_144; // 256 KiB
/** Cap on the total number of scalar/container elements in the arguments. */
const MAX_MCP_TOOL_CALL_ARG_ELEMENTS = 4_096;
/** Cap on nesting depth of the arguments tree. */
const MAX_MCP_TOOL_CALL_ARG_DEPTH = 16;

class McpPayloadTooLargeError extends Error {
    constructor() {
        super("MCP request payload too large");
        this.name = "McpPayloadTooLargeError";
    }
}

/**
 * Read the request body with a hard byte cap. Throws {@link McpPayloadTooLargeError}
 * if the stream exceeds `maxBytes`, preventing unbounded buffering.
 */
async function readBodyBounded(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    const reader = request.body?.getReader();
    if (!reader) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                throw new McpPayloadTooLargeError();
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

interface ArgumentBudget {
    count: number;
}

/** Bound validation work before Pi receives the arguments. */
function enforceArgsBudget(value: JsonValue, depth: number, elements: ArgumentBudget): void {
    // Each non-root value is an array element or object member, including containers.
    if (depth > 0 && ++elements.count > MAX_MCP_TOOL_CALL_ARG_ELEMENTS) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `tool call arguments exceed ${MAX_MCP_TOOL_CALL_ARG_ELEMENTS} element limit`,
        );
    }
    if (value === null || typeof value !== "object") return;
    if (depth > MAX_MCP_TOOL_CALL_ARG_DEPTH) {
        throw new McpError(
            ErrorCode.InvalidParams,
            `tool call arguments exceed ${MAX_MCP_TOOL_CALL_ARG_DEPTH} nesting depth limit`,
        );
    }
    if (Array.isArray(value)) {
        for (const item of value) enforceArgsBudget(item, depth + 1, elements);
    } else {
        for (const key of Object.keys(value)) enforceArgsBudget(value[key], depth + 1, elements);
    }
}

/** Open an authenticated loopback MCP listener for the tools admitted to this Claude turn. */
export async function openClaudeMcpTurn(options: ClaudeMcpTurnOptions): Promise<ClaudeMcpTurn> {
    if (options.tools.length === 0) {
        throw new Error("Opening a Claude MCP turn requires at least one eligible Tool Definition");
    }
    const entries: BridgeToolEntry[] = options.tools.map((definition) => {
        const internalName = definition.name;
        const alias = advertisedMcpAlias(internalName);
        if (!alias.trim()) {
            throw new Error(`"${internalName}" resolved to an empty MCP alias`);
        }
        const kind = isLifecycleMcpTool(internalName) ? ("lifecycle" as const) : ("capability" as const);
        return { alias, internalName, definition, kind };
    });
    const byAlias = new Map<string, BridgeToolEntry>();
    for (const entry of entries) {
        if (byAlias.has(entry.alias)) {
            throw new Error(`Claude MCP turn has a duplicate MCP alias "${entry.alias}"`);
        }
        byAlias.set(entry.alias, entry);
    }

    const token = generateBearerToken();
    const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
    });
    const mcpServer = new Server({ name: "runwield", version: "1.0.0" }, { capabilities: { tools: {} } });

    let terminal = false;
    let callQueue: Promise<void> = Promise.resolve();
    const toolStartedAt = new Map<string, number>();
    const toolArgs = new Map<string, JsonObject>();

    function appendMessage(message: ClaudeMcpTurnMessage): void {
        options.sessionManager.appendMessage(message);
        options.onMessage?.(message);
    }

    function emitToolStart(internalName: string, callId: string, args: JsonObject): void {
        options.beforeRuntimeToolEvent?.();
        toolStartedAt.set(callId, Date.now());
        emitHostedSessionRuntimeEvent(options.hostedSession, {
            type: RuntimeEventTypes.TOOL_START,
            toolCallId: callId,
            ...describeRuntimeTool(internalName, args),
            args,
        });
    }

    function emitToolUpdate(
        internalName: string,
        callId: string,
        result: Pick<DelegatedToolResult, "content" | "details">,
    ): void {
        options.beforeRuntimeToolEvent?.();
        const toolResult = normalizeToolResult(result);
        emitHostedSessionRuntimeEvent(options.hostedSession, {
            type: RuntimeEventTypes.TOOL_UPDATE,
            toolCallId: callId,
            ...describeRuntimeTool(internalName, toolArgs.get(callId), toolResult.details),
            ...toolResult,
        });
    }

    function emitToolEnd(internalName: string, callId: string, result: DelegatedToolResult): void {
        options.beforeRuntimeToolEvent?.();
        const toolResult = normalizeToolResult(result);
        const startedAt = toolStartedAt.get(callId);
        const args = toolArgs.get(callId);
        toolStartedAt.delete(callId);
        toolArgs.delete(callId);
        emitHostedSessionRuntimeEvent(options.hostedSession, {
            type: RuntimeEventTypes.TOOL_END,
            toolCallId: callId,
            ...describeRuntimeTool(internalName, args, toolResult.details),
            ...toolResult,
            isError: result.isError === true,
            durationMs: startedAt === undefined ? null : Math.max(0, Date.now() - startedAt),
        });
    }

    function recordToolCall(internalName: string, callId: string, args: JsonObject): void {
        appendMessage(codingAgent.toolCallMessage(options.assistantBase, { id: callId, name: internalName, args }));
        toolArgs.set(callId, args);
        emitToolStart(internalName, callId, args);
    }

    function recordToolResult(internalName: string, callId: string, result: DelegatedToolResult): void {
        appendMessage(
            codingAgent.toolResultMessage({
                id: callId,
                name: internalName,
                content: result.content,
                details: stampDetails(result.details),
                isError: result.isError,
            }),
        );
        emitToolEnd(internalName, callId, result);
    }

    function rejectedResult(reason: string, entry: BridgeToolEntry, callId: string, args: JsonObject): McpToolResult {
        const text = rejectionText(reason);
        // No `outcome` key: plan outcome readers treat any truthy outcome as a
        // decision, so a rejection must stay invisible to them.
        const result: DelegatedToolResult = {
            content: [{ type: "text", text }],
            details: { reason },
            isError: true,
        };
        recordToolCall(entry.internalName, callId, args);
        recordToolResult(entry.internalName, callId, result);
        return { content: result.content, isError: true };
    }

    async function executeCall(
        alias: string,
        args: JsonObject | undefined,
        requestSignal?: AbortSignal,
    ): Promise<McpToolResult> {
        // Cancellation can arrive while this call is waiting behind another tool.
        // Check before validation, steering consumption, recording, or execution.
        const callSignal = mergeAbortSignals(options.signal, requestSignal);
        callSignal?.throwIfAborted();
        if (options.dispatchReady) {
            if (!(await options.dispatchReady)) throw new McpError(ErrorCode.InternalError, "Repair dispatch failed");
            callSignal?.throwIfAborted();
        }
        const callId = crypto.randomUUID();
        const entry = byAlias.get(alias);
        if (!entry) {
            throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${alias}`);
        }
        if (entry.kind === "lifecycle" && terminal) {
            return rejectedResult(
                "an accepted terminal lifecycle call already closed the gate for this turn",
                entry,
                callId,
                args ?? {},
            );
        }
        const pendingSteering = entry.kind === "lifecycle" ? options.readPendingSteering?.() || [] : [];
        if (pendingSteering.length > 0) {
            return rejectedResult(formatPendingSteeringRejection(pendingSteering), entry, callId, args ?? {});
        }

        let params: JsonObject;
        try {
            params = codingAgent.validateToolArguments(entry.definition, { id: callId, name: alias, args: args ?? {} });
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return rejectedResult(`invalid arguments for ${alias}: ${reason}`, entry, callId, args ?? {});
        }

        recordToolCall(entry.internalName, callId, args ?? {});
        if (entry.internalName === "write_plan" && args?.mode === "review") {
            emitHostedSessionRuntimeEvent(options.hostedSession, {
                type: RuntimeEventTypes.ATTENTION_REQUESTED,
                reason: "planWritten",
            });
        }

        let result: DelegatedToolResult;
        try {
            const executed = await entry.definition.execute(
                callId,
                params,
                callSignal,
                (update) => emitToolUpdate(entry.internalName, callId, update as DelegatedToolResult),
                createToolContext(options.cwd, callSignal),
            );
            result = {
                content: executed.content,
                structuredContent: executed.structuredContent as JsonObject | undefined,
                details: executed.details as JsonObject | null | undefined,
                terminate: executed.terminate === true,
                isError: (executed as { isError?: boolean }).isError === true,
            };
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            const isAborted = callSignal?.aborted === true;
            result = {
                content: [{ type: "text", text: `runwield ${entry.kind} call failed: ${reason}` }],
                details: { reason: isAborted ? "aborted" : "execution_error" },
                isError: true,
            };
        }

        if (entry.kind === "lifecycle" && result.terminate === true) {
            terminal = true;
            try {
                options.onTerminalAccepted?.();
            } catch {
                // The accepted result remains authoritative if the process already exited.
            }
        }
        recordToolResult(entry.internalName, callId, result);
        return {
            content: result.content,
            ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
            isError: result.isError === true,
        };
    }

    mcpServer.setRequestHandler(ListToolsRequestSchema, () => {
        return {
            tools: entries.map((entry) => ({
                name: entry.alias,
                description: entry.definition.description,
                inputSchema: entry.definition.parameters as McpToolInputSchema,
                ...(entry.definition.outputSchema
                    ? { outputSchema: entry.definition.outputSchema as McpToolInputSchema }
                    : {}),
            })),
        };
    });

    mcpServer.setRequestHandler(CallToolRequestSchema, (request, extra) => {
        const name = request.params.name;
        const args = request.params.arguments as JsonObject | undefined;
        // Reject before queuing, validation, lifecycle gates, or payload recording.
        enforceArgsBudget(args ?? {}, 0, { count: 0 });
        const argumentBytes = new TextEncoder().encode(JSON.stringify(args ?? {})).byteLength;
        if (argumentBytes > MAX_MCP_TOOL_CALL_ARG_BYTES) {
            throw new McpError(
                ErrorCode.InvalidParams,
                `arguments too large (${argumentBytes} bytes; limit ${MAX_MCP_TOOL_CALL_ARG_BYTES})`,
            );
        }
        const run = callQueue.then(() => executeCall(name, args, extra.signal));
        callQueue = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    });

    let url = "";
    async function handleRequest(request: Request): Promise<Response> {
        const origin = request.headers.get("origin");
        if (origin !== null && origin !== url) {
            return new Response(JSON.stringify({ error: "Forbidden Origin" }), {
                status: 403,
                headers: { "content-type": "application/json" },
            });
        }
        const auth = request.headers.get("authorization");
        if (auth !== `Bearer ${token}`) {
            return new Response(JSON.stringify({ error: "Unauthorized" }), {
                status: 401,
                headers: { "content-type": "application/json" },
            });
        }
        // Bound the inbound body before the SDK parses it, mitigating
        // GHSA-46jr-4wx8-v453 (request-parsing memory exhaustion).
        const contentLength = Number(request.headers.get("content-length") ?? 0);
        if (contentLength > MAX_MCP_REQUEST_BYTES) {
            return new Response(JSON.stringify({ error: "Payload Too Large" }), {
                status: 413,
                headers: { "content-type": "application/json" },
            });
        }
        if (request.body === null) return transport.handleRequest(request);
        let boundedBody: Uint8Array<ArrayBuffer>;
        try {
            boundedBody = await readBodyBounded(request, MAX_MCP_REQUEST_BYTES);
        } catch (error) {
            if (error instanceof McpPayloadTooLargeError) {
                return new Response(JSON.stringify({ error: "Payload Too Large" }), {
                    status: 413,
                    headers: { "content-type": "application/json" },
                });
            }
            throw error;
        }
        return transport.handleRequest(new Request(request, { body: boundedBody }));
    }

    const listenerAbort = new AbortController();
    let listener: HttpServer;
    try {
        await mcpServer.connect(transport);
        listener = serveHttp({ hostname: "127.0.0.1", port: 0, signal: listenerAbort.signal }, handleRequest);
    } catch (error) {
        await mcpServer.close().catch(() => {});
        throw error;
    }
    url = `http://127.0.0.1:${listener.addr.port}`;
    let closing: Promise<void> | undefined;
    function reportDisconnect(): void {
        if (!closing) options.onUnexpectedDisconnect?.();
    }
    void listener.finished.then(reportDisconnect, reportDisconnect);

    async function closeResources(): Promise<void> {
        await transport.close().catch(() => {});
        await mcpServer.close().catch(() => {});
        // End pending HTTP reads as well as established MCP streams.
        listenerAbort.abort();
        await listener.finished.catch(() => {});
    }

    return {
        config: {
            mcpServers: {
                runwield: {
                    type: "http",
                    url,
                    headers: { Authorization: `Bearer ${token}` },
                    timeout: CLAUDE_MCP_TOOL_TIMEOUT_MS,
                },
            },
        },
        allowedToolNames: entries.flatMap(({ alias }) => [alias, `${CLAUDE_MCP_TOOL_PREFIX}${alias}`]),
        get acceptedTerminal() {
            return terminal;
        },
        close() {
            return (closing ??= closeResources());
        },
    };
}
