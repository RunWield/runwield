import { assertEquals } from "../../../src/testing/assertions.ts";
import { test } from "node:test";
import { Type } from "typebox";
import { defineTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp";
import { withWorkflowMetricsFixture } from "../../../src/testing/workflow-metrics-fixture.ts";
import { sessionExecutionRecording } from "@runwield/session-runtime/execution-recording";
import { sessionMcpTurn } from "@runwield/session-runtime/mcp/turn";

test("authenticated bridge records admitted results and known-tool rejections in its execution", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const recorder = sessionExecutionRecording.create({ projectRoot, backend: "claude-cli" });
        await recorder.recordExecutionStart();
        const observations: Promise<void>[] = [];
        const tool = defineTool({
            name: "read_fixture",
            label: "Read Fixture",
            description: "Read fixture data",
            parameters: Type.Object({ value: Type.String() }),
            execute: () =>
                Promise.resolve({ content: [{ type: "text" as const, text: "SECRET-RESULT" }], details: {} }),
        });
        const bridge = await sessionMcpTurn.openClaude({
            tools: [tool],
            cwd: projectRoot,
            sessionManager: SessionManager.inMemory(projectRoot),
            onMessage: (message) => {
                observations.push(recorder.recordBridgeMessage(message));
            },
            assistantBase: { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet" },
        });
        const connection = bridge.config.mcpServers.runwield;
        const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
            requestInit: { headers: connection.headers },
        });
        const client = new Client({ name: "metrics-test", version: "1.0.0" });
        try {
            await client.connect(transport);
            assertEquals(
                (await client.callTool({ name: "read_fixture", arguments: { value: "SECRET-ARG" } })).isError,
                false,
            );
            assertEquals((await client.callTool({ name: "read_fixture", arguments: {} })).isError, true);
            await Promise.all(observations);
            await recorder.settleExecution();
            // Recorder sequence, rather than asynchronous disk append order, defines execution order.
            const records = (await readMetrics())
                .filter((row) => row.recorderId === recorder.recorderId)
                .sort((a, b) => Number(a.seq) - Number(b.seq));
            assertEquals(records.filter((row) => row.event === "tool_call_started").length, 2);
            assertEquals(
                records.filter((row) => row.event === "tool_call_finished").map((row) => row.outcome),
                ["success", "rejected"],
            );
            assertEquals(records.find((row) => row.event === "execution_finished")?.callCount, 2);
            assertEquals(
                records.find((row) => row.event === "tool_call_finished" && row.outcome === "success")?.resultBytes,
                new TextEncoder().encode("SECRET-RESULT").byteLength,
            );
            assertEquals(JSON.stringify(records).includes("SECRET-"), false);
        } finally {
            await client.close();
            await bridge.close();
        }
    });
});
