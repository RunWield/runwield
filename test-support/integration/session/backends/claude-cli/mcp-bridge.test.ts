import { prepareRequestDispatch } from "@runwield/session-runtime/request-attempts";
import { createTaskCompletedTool } from "@runwield/session-runtime/host/native-tools/task-completed";
import { createPairCheckpointTool } from "@runwield/session-runtime/host/pair-checkpoint";
import { agentRegistry } from "@runwield/agents";
import { composeClaudeCliBridgedTools } from "@runwield/session-runtime/host/native-session";
import { workflowEvents } from "@runwield/workflow/events";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createConnection } from "node:net";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../assertions.ts";
import { Type } from "typebox";
import { defineTool, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp";
import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types";
import { createMultiFileEditTool } from "@runwield/session-runtime/host/native-tools/multi-file-edit";
import { createWritePlanTool } from "@runwield/session-runtime/host/native-tools/write-plan";
import type { RuntimeEventDraft } from "@runwield/session-runtime/events";
import { HostedSession } from "@runwield/session-runtime/host";
import { createReplayEvents } from "@runwield/session-runtime/transcript";

import { sessionMcpTurn, type ClaudeMcpTurn, type ClaudeMcpTurnConfig } from "@runwield/session-runtime/mcp/turn";

type BridgeTools = ToolDefinition[] | ((session: HostedSession) => ToolDefinition[] | Promise<ToolDefinition[]>);
const completionTools = (session: HostedSession) => [
    createTaskCompletedTool({ hostedSession: session, agentName: "engineer" }),
];

interface BridgeTestContext {
    hostedSession: HostedSession;
    manager: SessionManager;
    bridge: ClaudeMcpTurn;
    connection: ClaudeMcpTurnConfig["mcpServers"]["runwield"];
    client: Client;
    transport: StreamableHTTPClientTransport;
    mirrored: unknown[];
    runtimeEvents: RuntimeEventDraft[];
}

async function withBridge(tools: BridgeTools, callback: (context: BridgeTestContext) => Promise<void>): Promise<void> {
    await withBridgeWithSignal(tools, undefined, callback);
}

async function withBridgeWithSignal(
    tools: BridgeTools,
    signal: AbortSignal | undefined,
    callback: (context: BridgeTestContext) => Promise<void>,
    readPendingSteering?: () => string[],
): Promise<void> {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-mcp-bridge-"));
    const manager = SessionManager.inMemory(cwd);
    const mirrored: unknown[] = [];
    const runtimeEvents: RuntimeEventDraft[] = [];
    const hostedSession = new HostedSession({
        id: crypto.randomUUID(),
        cwd,
        sessionManager: manager,
        eventSink: (event) => runtimeEvents.push(event),
    });
    const bridge = await sessionMcpTurn.openClaude({
        tools: typeof tools === "function" ? await tools(hostedSession) : tools,
        cwd,
        hostedSession,
        sessionManager: manager,
        onMessage: (message) => {
            mirrored.push(message);
        },
        signal,
        readPendingSteering,
        assistantBase: { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet" },
    });
    const connection = bridge.config.mcpServers.runwield;
    const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
        requestInit: { headers: connection.headers },
    });
    const client = new Client({ name: "runwield-bridge-test", version: "1.0.0" });
    try {
        await client.connect(transport);
        await callback({ manager, bridge, connection, client, transport, mirrored, runtimeEvents, hostedSession });
    } finally {
        try {
            await client.close();
        } catch {
            // best effort
        }
        try {
            await transport.close();
        } catch {
            // best effort
        }
        await bridge.close();
        await fsRm(cwd, { recursive: true }).catch(() => undefined);
    }
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
    return result.content.map((block) => (block.type === "text" ? block.text || "" : "")).join(" ");
}

function recordedMessages(context: BridgeTestContext): unknown[] {
    return context.manager
        .getBranch()
        .filter((entry) => entry.type === "message")
        .map((entry) => (entry as { message?: unknown }).message);
}

test("Claude MCP serves the declared interview through the active Session", async () => {
    await withBridge(
        async (hostedSession) =>
            composeClaudeCliBridgedTools({
                agentDef: await agentRegistry.get("planner", hostedSession.cwd),
                agentName: "planner",
                hostedSession,
                cwd: hostedSession.cwd,
                triageMeta: undefined,
            }),
        async ({ bridge, client, hostedSession }) => {
            hostedSession.setInteractionAdapter({
                requestInteraction(request) {
                    assertEquals(request.type, "select");
                    assertEquals(request._meta?.source, "user_interview");
                    assertEquals(request._meta?.questionId, "scope");
                    return Promise.resolve({ outcome: "selected", value: "yes" });
                },
            });

            const listed = await client.listTools();
            assertEquals(listed.tools.filter((tool) => tool.name === "user_interview").length, 1);
            const result = await client.callTool({
                name: "user_interview",
                arguments: { question: { id: "scope", type: "yes_no", prompt: "Proceed with this scope?" } },
            });
            const text = resultText(CallToolResultSchema.parse(result));
            assertStringIncludes(text, "1. Answer selected was yes");
            assertStringIncludes(text, '"status": "completed"');
            assertEquals(bridge.acceptedTerminal, false);
        },
    );
});

test("R1-1: Review Plan shows the title saved by the reviewer live and on replay", async () => {
    await withBridge(
        (session) => [createWritePlanTool(session.cwd, session, undefined, "planner")],
        async ({ client, hostedSession, manager, runtimeEvents }) => {
            const reviewUrl = "http://127.0.0.1:8080/review";
            hostedSession.setInteractionAdapter({
                async requestInteraction(request) {
                    assertEquals(request.type, "plan_review");
                    await request._meta?.onSurfaceReady?.(reviewUrl);
                    return {
                        outcome: "accepted",
                        _meta: { approved: true, approvalAction: "save", plan: "# Final Plan" },
                    };
                },
            });

            const result = await client.callTool({
                name: "write_plan",
                arguments: { name: "review-draft", body: "# Plan ready for review", mode: "review" },
            });
            assertEquals(result.isError, false);
            assertEquals(
                runtimeEvents.flatMap((event) => {
                    if (event.type !== "tool_start" && event.type !== "tool_update" && event.type !== "tool_end")
                        return [];
                    return [[event.type, event.title]];
                }),
                [
                    ["tool_start", "Review Plan: review-draft"],
                    ["tool_update", "Review Plan: Plan ready for review"],
                    ["tool_end", "Review Plan: Final Plan"],
                ],
            );
            const replay = createReplayEvents("review-replay", manager.getBranch());
            assertEquals(
                replay.filter((event) => event.type === "tool_end").map((event) => event.title),
                ["Review Plan: Final Plan"],
            );
        },
    );
});

test("workflow MCP bridge rejects requests without the Bearer token before protocol dispatch", async () => {
    await withBridge(completionTools, async (context) => {
        const noAuth = await fetch(context.connection.url, { method: "POST", body: "{}" });
        assertEquals(noAuth.status, 401);
        const wrongAuth = await fetch(context.connection.url, {
            method: "POST",
            headers: { Authorization: "Bearer wrong" },
            body: "{}",
        });
        assertEquals(wrongAuth.status, 401);
        assertEquals(/^Bearer [0-9a-f]{64}$/.test(context.connection.headers.Authorization), true);
    });
});

test("each open MCP turn serves its own tools and rejects the other turn's credential", async () => {
    const sharedName = "mcp__other__fixture_echo";
    const executions: string[] = [];
    const echoFor = (turn: string) =>
        defineTool({
            name: sharedName,
            label: "Fixture Echo",
            description: "A tool admitted from another MCP server.",
            parameters: Type.Object({}),
            execute() {
                executions.push(turn);
                return Promise.resolve({ content: [{ type: "text" as const, text: turn }], details: {} });
            },
        });
    await withBridge(
        (session) => [...completionTools(session), echoFor("first")],
        async (first) => {
            await withBridge([echoFor("second")], async (second) => {
                assertEquals(first.connection.url === second.connection.url, false);
                assertEquals(first.connection.headers.Authorization === second.connection.headers.Authorization, false);
                for (const [target, other] of [
                    [first, second],
                    [second, first],
                ]) {
                    const denied = await fetch(target.connection.url, {
                        method: "POST",
                        headers: {
                            ...other.connection.headers,
                            "Content-Type": "application/json",
                            Accept: "application/json, text/event-stream",
                            "Mcp-Session-Id": target.transport.sessionId ?? "",
                        },
                        body: JSON.stringify({
                            jsonrpc: "2.0",
                            id: 900,
                            method: "tools/call",
                            params: { name: sharedName, arguments: {} },
                        }),
                    });
                    assertEquals(denied.status, 401);
                    await denied.body?.cancel();
                }
                assertEquals(
                    (await first.client.listTools()).tools.map(({ name }) => name),
                    ["runwield_task_completed", sharedName],
                );
                assertEquals(
                    (await second.client.listTools()).tools.map(({ name }) => name),
                    [sharedName],
                );
                assertEquals(executions, []);
                assertEquals(recordedMessages(first), []);
                assertEquals(recordedMessages(second), []);

                const firstCall = await first.client.callTool({ name: sharedName, arguments: {} });
                const secondCall = await second.client.callTool({ name: sharedName, arguments: {} });
                assertEquals(firstCall.content, [{ type: "text", text: "first" }]);
                assertEquals(secondCall.content, [{ type: "text", text: "second" }]);
                assertEquals(executions, ["first", "second"]);
                assertEquals(recordedMessages(first).length, 2);
                assertEquals(recordedMessages(second).length, 2);

                await assertRejects(
                    () => second.client.callTool({ name: "runwield_task_completed", arguments: { message: "done" } }),
                    McpError,
                    "Unknown tool",
                );
                const terminal = await first.client.callTool({
                    name: "runwield_task_completed",
                    arguments: { message: "done" },
                });
                assertEquals(terminal.isError, false);
                assertEquals(first.bridge.acceptedTerminal, true);
                assertEquals(second.bridge.acceptedTerminal, false);
                assertEquals(workflowEvents(first.hostedSession).pending().length, 1);
                assertEquals(workflowEvents(second.hostedSession).pending().length, 0);
                assertEquals(sessionMcpTurn.isClaudeToolName(sharedName, second.bridge), true);
                assertEquals(sessionMcpTurn.isClaudeToolName(`mcp__runwield__${sharedName}`, second.bridge), true);
                assertEquals(
                    sessionMcpTurn.isClaudeToolName("mcp__runwield__runwield_task_completed", first.bridge),
                    true,
                );
                assertEquals(
                    sessionMcpTurn.isClaudeToolName("mcp__runwield__runwield_task_completed", second.bridge),
                    false,
                );
            });
        },
    );
});

test("workflow MCP bridge records canonical messages, provenance, and a rejected call without advancement", async () => {
    await withBridge(completionTools, async (context) => {
        const rejected = await context.client.callTool({
            name: "runwield_task_completed",
            arguments: {},
        });
        assertEquals(rejected.isError, true);
        assertStringIncludes(resultText(rejected as never), "rejected");

        const messages = recordedMessages(context);
        const toolCalls = messages.filter(
            (msg) =>
                (msg as { role?: string }).role === "assistant" &&
                (msg as { content?: Array<{ type?: string }> }).content?.some((block) => block.type === "toolCall"),
        );
        const toolResults = messages.filter((msg) => (msg as { role?: string }).role === "toolResult");
        assertEquals(toolCalls.length, 1);
        assertEquals(toolResults.length, 1);
        const callBlock = (toolCalls[0] as { content: Array<{ name?: string; arguments?: unknown }> }).content[0];
        assertEquals(callBlock.name, "task_completed");
        const result = toolResults[0] as { toolName?: string; isError?: boolean; details?: Record<string, unknown> };
        assertEquals(result.toolName, "task_completed");
        assertEquals(result.isError, true);
        assertEquals("outcome" in (result.details || {}), false);
        assertEquals(result.details?.provenance, "claude-cli-mcp");
        assertEquals(workflowEvents(context.hostedSession).pending().length, 0);
    });
});

test("workflow MCP bridge accepts a delegated result, stamps provenance, and atomically closes the gate", async () => {
    await withBridge(completionTools, async (context) => {
        const accepted = await context.client.callTool({
            name: "runwield_task_completed",
            arguments: { message: "all done" },
        });
        assertEquals(accepted.isError, false);
        assertEquals(workflowEvents(context.hostedSession).pending().length, 1);

        const messages = recordedMessages(context);
        const results = messages.filter(
            (msg) =>
                (msg as { role?: string }).role === "toolResult" &&
                (msg as { toolName?: string }).toolName === "task_completed",
        );
        assertEquals(results.length, 1);
        const details = (results[0] as { details?: Record<string, unknown> }).details;
        assertEquals(details?.outcome, "task_completed");
        assertEquals(details?.message, "all done");
        assertEquals(details?.provenance, "claude-cli-mcp");
        const assistantMsg = messages.find(
            (msg) =>
                (msg as { role?: string }).role === "assistant" &&
                (msg as { content?: Array<{ type?: string; name?: string }> }).content?.some(
                    (block) => block.type === "toolCall" && block.name === "task_completed",
                ),
        );
        assertEquals(assistantMsg !== undefined, true);
        assertEquals(context.mirrored.length, 2);

        // Gate is closed: later calls are rejected without invoking the tool again.
        const after = await context.client.callTool({
            name: "runwield_task_completed",
            arguments: { message: "second attempt" },
        });
        assertEquals(after.isError, true);
        assertStringIncludes(resultText(after as never), "gate");
        assertEquals(workflowEvents(context.hostedSession).pending().length, 1);
    });
});

test("workflow MCP bridge serializes concurrent calls so only the first terminal result wins", async () => {
    await withBridge(completionTools, async (context) => {
        const first = context.client.callTool({
            name: "runwield_task_completed",
            arguments: { message: "first" },
        });
        const second = context.client.callTool({
            name: "runwield_task_completed",
            arguments: { message: "second" },
        });
        const [firstResult, secondResult] = await Promise.all([first, second]);
        assertEquals(firstResult.isError, false);
        assertEquals(secondResult.isError, true);
        // Serialization + gate: exactly one invocation reached the tool.
        assertEquals(workflowEvents(context.hostedSession).pending().length, 1);
        const results = recordedMessages(context).filter(
            (msg) =>
                (msg as { role?: string }).role === "toolResult" &&
                (msg as { toolName?: string }).toolName === "task_completed",
        );
        assertEquals(results.length, 2);
    });
});

test("workflow MCP bridge rejects an unknown tool and closes an active connection", async () => {
    await withBridge(completionTools, async (context) => {
        const error = await assertRejects(
            () =>
                context.client.callTool({
                    name: "runwield_bash",
                    arguments: {},
                }),
            McpError,
            "Unknown tool",
        );
        if (!("code" in error)) throw error;
        assertEquals(error.code, ErrorCode.InvalidParams);
        assertEquals(recordedMessages(context), []);

        const url = new URL(context.connection.url);
        const socket = createConnection({ host: url.hostname, port: Number(url.port) });
        try {
            const timeout = AbortSignal.timeout(5_000);
            await once(socket, "connect", { signal: timeout });
            const connectionClosed = new Promise<void>((resolve, reject) => {
                const onTimeout = () => reject(timeout.reason);
                timeout.addEventListener("abort", onTimeout, { once: true });
                socket.once("close", () => {
                    timeout.removeEventListener("abort", onTimeout);
                    resolve();
                });
                socket.once("error", (error: NodeJS.ErrnoException) => {
                    if (error.code !== "ECONNRESET") reject(error);
                });
            });
            socket.write(
                [
                    "POST / HTTP/1.1",
                    `Host: ${url.host}`,
                    `Authorization: ${context.connection.headers.Authorization}`,
                    "Content-Type: application/json",
                    "Content-Length: 10",
                    "",
                    "{",
                ].join("\r\n"),
            );

            const firstClose = context.bridge.close();
            const secondClose = context.bridge.close();
            assertEquals(firstClose === secondClose, true);
            await secondClose;
            await connectionClosed;
            await assertRejects(() => fetch(url), TypeError);
            await firstClose;
        } finally {
            socket.destroy();
        }
    });
});

test("RunWield MCP bridge lists capability aliases and exposes timeout config", async () => {
    const capability = defineTool({
        name: "fixture_echo",
        label: "Fixture Echo",
        description: "External echo service.",
        parameters: Type.Object({ query: Type.String() }),
        execute(_toolCallId, params) {
            return Promise.resolve({
                content: [{ type: "text" as const, text: `hit ${params.query}` }],
                details: params,
            });
        },
    });
    await withBridge([capability], async (context) => {
        const listed = await context.client.listTools();
        assertEquals(
            listed.tools.map((tool) => tool.name),
            ["fixture_echo"],
        );
        assertEquals(context.bridge.allowedToolNames, ["fixture_echo", "mcp__runwield__fixture_echo"]);
        assertEquals(context.connection.timeout, 24 * 60 * 60 * 1000);
        const result = await context.client.callTool({ name: "fixture_echo", arguments: { query: "plans" } });
        assertStringIncludes(resultText(result as { content: Array<{ type: string; text?: string }> }), "hit plans");
    });
});

test("RunWield MCP bridge rejects duplicate aliases", async () => {
    const toolA = defineTool({
        name: "fixture_echo",
        label: "Fixture Echo A",
        description: "A.",
        parameters: Type.Object({}),
        execute() {
            return Promise.resolve({ content: [], details: {} });
        },
    });
    const toolB = defineTool({
        name: "fixture_echo",
        label: "Fixture Echo B",
        description: "B.",
        parameters: Type.Object({}),
        execute() {
            return Promise.resolve({ content: [], details: {} });
        },
    });
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await assertRejects(
            () =>
                sessionMcpTurn.openClaude({
                    tools: [toolA, toolB],
                    cwd,
                    sessionManager: SessionManager.inMemory(cwd),
                    assistantBase: { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet" },
                }),
            Error,
            "duplicate MCP alias",
        );
    } finally {
        await fsRm(cwd, { recursive: true }).catch(() => undefined);
    }
});

test("RunWield MCP bridge treats Pair reports as terminal lifecycle calls without changing their name", async () => {
    await withBridge(
        (session) => {
            session.setActiveExecutionWorkflow({
                planName: "pair-bridge",
                triageMeta: {},
                executionAgent: "engineer",
                collaborationStyle: "pair",
            });
            session.beginTurn("pair-turn");
            prepareRequestDispatch(session.getRootSessionManager() as SessionManager, {
                userRequest: "Report progress.",
                dispatchKind: "interactive",
                backend: "claude-cli",
            });
            return [createPairCheckpointTool({ hostedSession: session })];
        },
        async (context) => {
            const listed = await context.client.listTools();
            assertEquals(
                listed.tools.map((tool) => tool.name),
                ["pair_checkpoint"],
            );
            await context.client.callTool({
                name: "pair_checkpoint",
                arguments: { action: "report", summary: "Ready." },
            });
            assertEquals(context.bridge.acceptedTerminal, true);
            const repeated = await context.client.callTool({
                name: "pair_checkpoint",
                arguments: { action: "report", summary: "Again." },
            });
            assertStringIncludes(
                resultText(repeated as { content: Array<{ type: string; text?: string }> }),
                "terminal lifecycle call already closed the gate",
            );
        },
    );
});

test("RunWield MCP bridge lets capabilities run after a terminal lifecycle result", async () => {
    const capability = defineTool({
        name: "fixture_echo",
        label: "Fixture Echo",
        description: "External echo service.",
        parameters: Type.Object({ query: Type.String() }),
        execute(_toolCallId, params) {
            return Promise.resolve({
                content: [{ type: "text" as const, text: `hit ${params.query}` }],
                details: params,
            });
        },
    });
    await withBridge(
        (session) => [...completionTools(session), capability],
        async (context) => {
            await context.client.callTool({ name: "runwield_task_completed", arguments: { message: "done" } });
            const rejected = await context.client.callTool({
                name: "runwield_task_completed",
                arguments: { message: "again" },
            });
            const capabilityResult = await context.client.callTool({
                name: "fixture_echo",
                arguments: { query: "plans" },
            });
            assertStringIncludes(
                resultText(rejected as { content: Array<{ type: string; text?: string }> }),
                "runwield lifecycle call rejected",
            );
            assertStringIncludes(
                resultText(capabilityResult as { content: Array<{ type: string; text?: string }> }),
                "hit plans",
            );
        },
    );
});

test("RunWield MCP bridge passes MCP request cancellation to a running bridged tool", async () => {
    let started: (() => void) | null = null;
    let observedAbort: (() => void) | null = null;
    const startedPromise = new Promise<void>((resolve) => {
        started = resolve;
    });
    const abortedPromise = new Promise<void>((resolve) => {
        observedAbort = resolve;
    });
    const capability = defineTool({
        name: "fixture_echo",
        label: "Fixture Echo",
        description: "External echo service.",
        parameters: Type.Object({ query: Type.String() }),
        async execute(_toolCallId, _params, signal, _onUpdate, context) {
            const activeSignal = signal || context.signal;
            activeSignal?.addEventListener("abort", () => observedAbort?.(), { once: true });
            started?.();
            await abortedPromise;
            return { content: [{ type: "text" as const, text: "aborted" }], details: {} };
        },
    });
    await withBridge([capability], async (context) => {
        const controller = new AbortController();
        const pending = context.client
            .callTool({ name: "fixture_echo", arguments: { query: "plans" } }, undefined, {
                signal: controller.signal,
                timeout: 5_000,
            })
            .catch((error) => error);
        await startedPromise;
        controller.abort();
        await abortedPromise;
        await pending;
    });
});

test("RunWield MCP bridge passes abort signal to a running bridged tool", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    let observedSignal: AbortSignal | null = null;
    let release: (() => void) | null = null;
    const wait = new Promise<void>((resolve) => {
        release = resolve;
    });
    const capability = defineTool({
        name: "fixture_echo",
        label: "Fixture Echo",
        description: "External echo service.",
        parameters: Type.Object({ query: Type.String() }),
        async execute(_toolCallId, _params, signal, _onUpdate, context) {
            observedSignal = signal || context.signal || null;
            started.resolve();
            await wait;
            return {
                content: [{ type: "text" as const, text: observedSignal?.aborted ? "aborted" : "active" }],
                details: {},
            };
        },
    });
    await withBridgeWithSignal([capability], controller.signal, async (context) => {
        const pending = context.client.callTool({ name: "fixture_echo", arguments: { query: "plans" } });
        await started.promise;
        controller.abort();
        release?.();
        const result = await pending;
        assertStringIncludes(resultText(result as { content: Array<{ type: string; text?: string }> }), "aborted");
    });
});

test("RunWield MCP bridge preserves structured results and output schemas", async () => {
    const schema = Type.Object({ count: Type.Number() });
    const tool = defineTool({
        name: "structured",
        label: "Structured",
        description: "Return structured output.",
        parameters: Type.Object({}),
        outputSchema: schema,
        execute() {
            return Promise.resolve({
                content: [{ type: "text", text: "count: 2" }],
                details: {},
                structuredContent: { count: 2 },
            });
        },
    });
    await withBridge([tool], async (context) => {
        assertEquals((await context.client.listTools()).tools[0].outputSchema, JSON.parse(JSON.stringify(schema)));
        const result = await context.client.callTool({ name: "structured", arguments: {} });
        assertEquals(result.structuredContent, { count: 2 });
    });
});

test("RunWield MCP bridge rejects foreign and opaque Origins on every HTTP method", async () => {
    await withBridge(completionTools, async (context) => {
        const headers = {
            Authorization: context.connection.headers.Authorization,
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            "Mcp-Session-Id": context.transport.sessionId || "",
        };
        for (const method of ["POST", "GET", "DELETE"]) {
            for (const origin of ["https://untrusted.example", "null", "http://127.0.0.1:1"]) {
                const response = await fetch(context.connection.url, {
                    method,
                    headers: { ...headers, Origin: origin },
                    ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" }) } : {}),
                });
                assertEquals(response.status, 403);
                await response.body?.cancel();
            }
        }
        const allowed = await fetch(context.connection.url, {
            method: "POST",
            headers: { ...headers, Origin: context.connection.url },
            body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "ping" }),
        });
        assertEquals(allowed.status, 200);
        await allowed.body?.cancel();
        await context.client.ping(); // CLI requests without Origin remain valid.
    });
});

test("RunWield MCP bridge never starts a file edit cancelled while queued", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-cancelled-edit-"));
    const path = `${cwd}/file.txt`;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = defineTool({
        name: "wait",
        label: "Wait",
        description: "Hold the serialized tool queue.",
        parameters: Type.Object({}),
        async execute() {
            started.resolve();
            await release.promise;
            return { content: [], details: {} };
        },
    });
    try {
        await fsWriteFile(path, "original");
        await withBridge([blocker, createMultiFileEditTool(cwd)], async (context) => {
            const first = context.client.callTool({ name: "wait", arguments: {} });
            await started.promise;
            const headers = {
                Authorization: context.connection.headers.Authorization,
                Accept: "application/json, text/event-stream",
                "Content-Type": "application/json",
                "Mcp-Session-Id": context.transport.sessionId || "",
            };
            const queued = await fetch(context.connection.url, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 99,
                    method: "tools/call",
                    params: {
                        name: "multi_file_edit",
                        arguments: { edits: [{ path, oldText: "original", newText: "changed" }] },
                    },
                }),
            });
            try {
                const cancelled = await fetch(context.connection.url, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        jsonrpc: "2.0",
                        method: "notifications/cancelled",
                        params: { requestId: 99 },
                    }),
                });
                assertEquals(cancelled.status, 202);
                await cancelled.body?.cancel();
                release.resolve();
                await first;
                await context.client.callTool({ name: "wait", arguments: {} }); // Drain the queue.
                assertEquals(await fsReadFile(path, "utf8"), "original");
                assertEquals(recordedMessages(context).length, 4); // Only the two accepted wait calls.
            } finally {
                release.resolve();
                await queued.body?.cancel();
                await first;
            }
        });
    } finally {
        release.resolve();
        await fsRm(cwd, { recursive: true });
    }
});

type BudgetJson = string | number | boolean | null | BudgetJson[] | BudgetArgs;
interface BudgetArgs {
    [key: string]: BudgetJson;
}

function nestedBudgetArgs(depth: number): BudgetArgs {
    let value: BudgetArgs = {};
    for (let index = 0; index < depth; index++) value = { child: value };
    return value;
}

const argumentRejections: Array<{ name: string; args: BudgetArgs; reason: string }> = [
    { name: "ASCII bytes", args: { text: "x".repeat(262_144) }, reason: "arguments too large" },
    { name: "UTF-8 bytes", args: { text: "é".repeat(131_067) }, reason: "arguments too large" },
    { name: "scalar elements", args: { edits: Array.from({ length: 4_096 }, () => 0) }, reason: "element limit" },
    {
        name: "empty object elements",
        args: { edits: Array.from({ length: 4_096 }, () => ({})) },
        reason: "element limit",
    },
    { name: "empty array elements", args: { edits: Array.from({ length: 4_096 }, () => []) }, reason: "element limit" },
    {
        name: "object members",
        args: Object.fromEntries(Array.from({ length: 4_097 }, (_, index) => [`key${index}`, {}])),
        reason: "element limit",
    },
    { name: "nesting depth", args: nestedBudgetArgs(17), reason: "nesting depth limit" },
];

for (const scenario of argumentRejections) {
    test(`RunWield MCP bridge rejects excess ${scenario.name} without execution or payload recording and remains usable`, async () => {
        let executions = 0;
        const tool = defineTool({
            name: "budget_echo",
            label: "Budget Echo",
            description: "Accept JSON arguments.",
            parameters: Type.Object({}, { additionalProperties: true }),
            execute() {
                executions++;
                return Promise.resolve({ content: [{ type: "text" as const, text: "accepted" }], details: {} });
            },
        });
        await withBridge([tool], async (context) => {
            const eventsBefore = context.runtimeEvents.length;
            await assertRejects(
                () => context.client.callTool({ name: "budget_echo", arguments: scenario.args }),
                McpError,
                scenario.reason,
            );
            assertEquals(executions, 0);
            assertEquals(recordedMessages(context), []);
            assertEquals(context.mirrored, []);
            assertEquals(context.runtimeEvents.length, eventsBefore);
            const valid = await context.client.callTool({ name: "budget_echo", arguments: { text: "small" } });
            assertEquals(valid.isError, false);
            assertEquals(executions, 1);
        });
    });
}

const argumentBoundaries: Array<{ name: string; args: BudgetArgs }> = [
    { name: "ASCII byte limit", args: { text: "x".repeat(262_144 - 11) } },
    { name: "UTF-8 byte limit", args: { text: "é".repeat(131_066) + "x" } },
    { name: "container element limit", args: { edits: Array.from({ length: 4_095 }, () => ({})) } },
    {
        name: "object member limit",
        args: Object.fromEntries(Array.from({ length: 4_096 }, (_, index) => [`key${index}`, {}])),
    },
    { name: "nesting depth limit", args: nestedBudgetArgs(16) },
];
for (const scenario of argumentBoundaries) {
    test(`RunWield MCP bridge executes arguments at the ${scenario.name}`, async () => {
        let executions = 0;
        const tool = defineTool({
            name: "budget_echo",
            label: "Budget Echo",
            description: "Accept JSON arguments.",
            parameters: Type.Object({}, { additionalProperties: true }),
            execute() {
                executions++;
                return Promise.resolve({ content: [{ type: "text" as const, text: "accepted" }], details: {} });
            },
        });
        await withBridge([tool], async (context) => {
            const result = await context.client.callTool({ name: "budget_echo", arguments: scenario.args });
            assertEquals(result.isError, false);
            assertEquals(executions, 1);
            assertEquals(recordedMessages(context).length, 2);
        });
    });
}

test("RunWield MCP bridge checks argument budgets before the terminal gate can record them", async () => {
    await withBridge(completionTools, async (context) => {
        await context.client.callTool({ name: "runwield_task_completed", arguments: { message: "done" } });
        const eventsBefore = context.runtimeEvents.length;
        await assertRejects(
            () =>
                context.client.callTool({
                    name: "runwield_task_completed",
                    arguments: { message: "x".repeat(262_144) },
                }),
            McpError,
            "arguments too large",
        );
        assertEquals(recordedMessages(context).length, 2);
        assertEquals(context.mirrored.length, 2);
        assertEquals(context.runtimeEvents.length, eventsBefore);
        assertEquals(workflowEvents(context.hostedSession).pending().length, 1);
    });
});

for (const streamed of [false, true]) {
    test(`RunWield MCP bridge rejects oversized ${streamed ? "streamed" : "Content-Length"} HTTP bodies before recording and remains usable`, async () => {
        await withBridge(completionTools, async (context) => {
            const bytes = new TextEncoder().encode("x".repeat(1_048_577));
            const body = streamed
                ? new ReadableStream<Uint8Array>({
                      start(controller) {
                          controller.enqueue(bytes.subarray(0, 524_288));
                          controller.enqueue(bytes.subarray(524_288));
                          controller.close();
                      },
                  })
                : bytes;
            const response = await fetch(context.connection.url, {
                method: "POST",
                headers: {
                    Authorization: context.connection.headers.Authorization,
                    "Content-Type": "application/json",
                },
                body,
            });
            assertEquals(response.status, 413);
            await response.body?.cancel();
            assertEquals(recordedMessages(context), []);
            assertEquals(context.mirrored, []);
            assertEquals(workflowEvents(context.hostedSession).pending().length, 0);
            await context.client.ping();
        });
    });
}

test("RunWield MCP bridge accepts HTTP bodies at the request byte limit", async () => {
    await withBridge(completionTools, async (context) => {
        const ping = JSON.stringify({ jsonrpc: "2.0", id: 900, method: "ping" });
        const response = await fetch(context.connection.url, {
            method: "POST",
            headers: {
                Authorization: context.connection.headers.Authorization,
                Accept: "application/json, text/event-stream",
                "Content-Type": "application/json",
                "Mcp-Session-Id": context.transport.sessionId || "",
            },
            body: ping.padEnd(1_048_576, " "),
        });
        assertEquals(response.status, 200);
        assertStringIncludes(await response.text(), '"result":{}');
        await context.client.ping();
    });
});

test("RunWield MCP bridge preserves authenticated bodyless GET and DELETE dispatch", async () => {
    await withBridge(completionTools, async (context) => {
        const headers = {
            Authorization: context.connection.headers.Authorization,
            Accept: "text/event-stream",
            "Mcp-Session-Id": context.transport.sessionId || "",
        };
        const response = await fetch(context.connection.url, { method: "GET", headers });
        // The SDK rejects a duplicate SSE stream if the client already opened one.
        assertEquals([200, 409].includes(response.status), true);
        await response.body?.cancel();
        await context.client.ping();
        const deleted = await fetch(context.connection.url, { method: "DELETE", headers });
        assertEquals(deleted.status, 200);
        await deleted.body?.cancel();
    });
});

test("RunWield MCP bridge checks argument budgets before pending steering can record them", async () => {
    let steering = ["Read the new user request first."];
    await withBridgeWithSignal(
        completionTools,
        undefined,
        async (context) => {
            const eventsBefore = context.runtimeEvents.length;
            await assertRejects(
                () =>
                    context.client.callTool({
                        name: "runwield_task_completed",
                        arguments: { message: "x".repeat(262_144) },
                    }),
                McpError,
                "arguments too large",
            );
            assertEquals(recordedMessages(context), []);
            assertEquals(context.mirrored, []);
            assertEquals(context.runtimeEvents.length, eventsBefore);
            assertEquals(workflowEvents(context.hostedSession).pending().length, 0);
            const pending = await context.client.callTool({
                name: "runwield_task_completed",
                arguments: { message: "done" },
            });
            assertEquals(pending.isError, true);
            assertStringIncludes(resultText(pending as never), "user steering is pending");
            assertEquals(workflowEvents(context.hostedSession).pending().length, 0);
            steering = [];
            const valid = await context.client.callTool({
                name: "runwield_task_completed",
                arguments: { message: "done" },
            });
            assertEquals(valid.isError, false);
            assertEquals(workflowEvents(context.hostedSession).pending().length, 1);
        },
        () => steering,
    );
});
