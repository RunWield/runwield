import { workflowMetrics, type MetricsJournalRow } from "@runwield/workflow/metrics";
import { writeRuntimeExecutableFixture } from "../../../../testing/runtime-executable-fixture.ts";
import { writeFile as fsWriteFile, mkdir as fsMkdir, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../testing/assertions.ts";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { withProcessGlobalTestLock } from "../../../../testing/process-global-lock.ts";
import { defineGitFixture, git } from "../../../git-test-fixture.ts";
import { getNativeModelRegistry } from "@runwield/pi-ai/models";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession } from "@runwield/session-runtime/host";
import { createRootSessionManager } from "@runwield/session-runtime/persistence/host";
import { openClaudeCliExecutionSession } from "@runwield/session-runtime/host/claude-cli";
import { deliver } from "../../../../../packages/langfuse-exporter/exporter.ts";
import {
    attributes,
    metadata,
    native,
    span,
    withServer,
} from "../../../../../test-support/langfuse-exporter-fixture.ts";

const repository = defineGitFixture(async (root) => {
    await fsWriteFile(join(root, "README.md"), "usage fixture\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "fixture"]);
});

for (const { label, toolName, openBridge } of [
    {
        label: "Claude records a foreign MCP call and exports one aggregate generation",
        toolName: "mcp__other__web_search",
        openBridge: true,
    },
    {
        label: "Claude records a RunWield-prefixed status call when the bridge serves other tools",
        toolName: "mcp__runwield__status",
        openBridge: true,
    },
    {
        label: "Claude records a RunWield-prefixed status call without a turn bridge",
        toolName: "mcp__runwield__status",
        openBridge: false,
    },
]) {
    test(label, async () => {
        await withProcessGlobalTestLock(async () => {
            const root = await repository.checkout();
            const previousHome = process.env["HOME"];
            const previousPath = process.env["PATH"];
            try {
                const home = join(root, "home"),
                    bin = join(root, "bin");
                await fsMkdir(home);
                await fsMkdir(bin);
                const stream = join(root, "stream.jsonl");
                const captured = await fsReadFile(
                    new URL(
                        "../../../../../test-support/fixtures/claude-2.1.284-read-tool-stream.jsonl",
                        import.meta.url,
                    ),
                    "utf8",
                );
                await fsWriteFile(stream, captured.replaceAll('"Read"', JSON.stringify(toolName)));
                const script = join(bin, "fixture.js");
                await fsWriteFile(
                    script,
                    `
    const lines = (await import("node:readline")).createInterface({ input: (await import("node:process")).stdin });
    await new Promise((resolve) => lines.once("line", resolve));
    lines.close();
    console.log(await (await import("node:fs/promises")).readFile(${JSON.stringify(stream)}, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    `,
                );
                const executable = join(bin, "claude");
                await writeRuntimeExecutableFixture(executable, script);
                process.env["HOME"] = home;
                process.env["PATH"] = `${bin}:${previousPath || ""}`;
                await setCustomSetting("workflowMetrics", true, "project", root);
                const model = getNativeModelRegistry().find("claude-cli", "sonnet");
                assert(model);
                const manager = await createRootSessionManager("new", root);
                const hostedSession = new HostedSession({ id: "usage-fixture", cwd: root, sessionManager: manager });
                const session = await openClaudeCliExecutionSession({
                    cwd: root,
                    agentName: "Guide",
                    agentDisplayName: "Guide",
                    finalSystemPrompt: "Fixture system instructions",
                    model,
                    sessionManager: manager,
                    hostedSession,
                    bridgedTools: openBridge
                        ? [
                              defineTool({
                                  name: "web_search",
                                  label: "Web Search",
                                  description: "RunWield web search.",
                                  parameters: Type.Object({}),
                                  execute: () => Promise.resolve({ content: [], details: {} }),
                              }),
                          ]
                        : undefined,
                });
                try {
                    await session.runTurn({ userRequest: "hello" });
                } finally {
                    await session.dispose();
                }
                const rows: MetricsJournalRow[] = (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
                    .trim()
                    .split("\n")
                    .map((line) => JSON.parse(line));
                assertEquals(
                    rows
                        .filter(
                            (row) =>
                                (row.event === "tool_call_started" || row.event === "tool_call_finished") &&
                                row.callId === "call_fixture_1",
                        )
                        .map((row) => [row.event, row.toolName]),
                    [
                        ["tool_call_started", toolName],
                        ["tool_call_finished", toolName],
                    ],
                );
                const localUsage = rows.filter((row) => row.event === "model_usage");
                assertEquals(
                    localUsage
                        .filter((row) => row.aggregationBasis === "alternative")
                        .map((row) => [row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens]),
                    [
                        [2, 8, 1448, 2430],
                        [2, 2, 3878, 3604],
                        [null, null, null, null],
                    ],
                );
                const identity = { ownerRef: "owner", referenceKey: "ab".repeat(32) };
                await withServer(async ({ context, requests }) => {
                    for (const row of rows.filter(workflowMetrics.export.isExportable)) {
                        const observation = await workflowMetrics.export.buildObservation(row, root, identity);
                        assert(observation);
                        assertEquals((await deliver(observation, context)).outcome, "accepted");
                    }
                    const generations = requests
                        .map(span)
                        .filter((s) => attributes(s)["langfuse.observation.type"] === "generation");
                    assertEquals(generations.length, 1);
                    const generation = generations[0];
                    assertEquals(metadata(generation).aggregationBasis, "turn");
                    assertEquals(native(generation, "usage_details"), {
                        input: 4,
                        output: 507,
                        input_cache_read: 5326,
                        input_cache_creation: 6034,
                    });
                    assertEquals(native(generation, "cost_details"), { total: 0.0594932 });
                });
            } finally {
                if (previousHome === undefined) delete process.env["HOME"];
                else process.env["HOME"] = previousHome;
                if (previousPath === undefined) delete process.env["PATH"];
                else process.env["PATH"] = previousPath;
                await fsRm(root, { recursive: true });
            }
        });
    });
}
