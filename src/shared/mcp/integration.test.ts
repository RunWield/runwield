import { runtimeSourceArgs } from "../../testing/runtime-source-args.ts";
import { makeTempFile } from "../../testing/temp-file.ts";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../testing/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
    createAgentSession,
    DefaultResourceLoader,
    SessionManager,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { fileURLToPath as fromFileUrl } from "node:url";
import { getCwd } from "../../constants.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { SessionHost, HostedSession } from "@runwield/session-runtime/host";
import { buildAgentSession } from "@runwield/session-runtime/host/native-session";
import { runIsolatedAgentSession } from "@runwield/session-runtime/host/native-agent-turns";
import {
    InteractiveSessionRuntime as SessionRuntime,
    createInteractiveSessionRuntime as createSessionRuntime,
} from "@runwield/session-runtime/services";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";
import { startMcpIntegration } from "@runwield/pi-ai/mcp";
import { mcpFixtureHost } from "./integration-fixture.ts";
import { getModelRuntime } from "@runwield/pi-ai/models";
import { getSettingsDir, getSettingsManager } from "@runwield/pi-ai/settings";

interface McpResultDetails {
    server: string;
    tool: string;
    fullOutputPath?: string;
}

const fixtureServer = join(dirname(fromFileUrl(import.meta.url)), "fixture-server.ts");

function callFixtureTool(tool: ToolDefinition, marker: string, onUpdate?: Parameters<ToolDefinition["execute"]>[3]) {
    const context = {} as Parameters<ToolDefinition["execute"]>[4];
    return tool.execute(`call-${marker}`, { marker }, undefined, onUpdate, context);
}

async function readLog(path: string): Promise<string[]> {
    try {
        return (await fsReadFile(path, "utf8")).trim().split("\n").filter(Boolean);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
}

async function startFixtureIntegration(env: Record<string, string> = {}) {
    const logPath = await makeTempFile({ prefix: "runwield-mcp-log-" });
    const integrationResult = await startMcpIntegration({
        ...mcpFixtureHost(getCwd()),
        servers: [
            {
                name: "fixture",
                command: process.execPath,
                args: runtimeSourceArgs(["run", "-A", fixtureServer]),
                env: { RUNWIELD_MCP_FIXTURE_LOG: logPath, ...env },
                source: "request",
            },
        ],
    });
    return { ...integrationResult, logPath };
}

test("root Pi turns can call a real MCP fixture tool", async () => {
    await withRuntimeCommandFixture("runwield-root-mcp-call-", async (fixture) => {
        const logPath = await makeTempFile({ prefix: "runwield-root-mcp-log-" });
        const runtime = createSessionRuntime();
        let sawToolResultInTurn = false;
        let sawErrorResultInTurn = false;
        fixture.setModelResponseFactories([
            () => {
                return fauxAssistantMessage([
                    fauxToolCall("mcp__fixture__fixture_echo", { marker: "root-pi" }),
                    fauxToolCall("mcp__fixture__fixture_echo", { marker: "error" }),
                ]);
            },
            (context) => {
                sawToolResultInTurn = JSON.stringify(context.messages).includes("fixture-result:root-pi");
                sawErrorResultInTurn = context.messages.some(
                    (message) =>
                        message.role === "toolResult" &&
                        message.toolName === "mcp__fixture__fixture_echo" &&
                        message.isError === true,
                );
                return fauxAssistantMessage(fauxText("Root MCP turn complete."));
            },
        ]);
        try {
            const { sessionId } = await runtime.createSession({
                selectDefaultAgent: true,
                cwd: fixture.projectRoot,
                mcpServers: [
                    {
                        name: "fixture",
                        command: process.execPath,
                        args: runtimeSourceArgs(["run", "-A", fixtureServer]),
                        env: { RUNWIELD_MCP_FIXTURE_LOG: logPath },
                    },
                ],
            });
            const result = await runtime.promptSession(sessionId, { initialRequest: "Call the MCP fixture." });
            assertEquals(result.ok, true);
            assertEquals(sawToolResultInTurn, true);
            assertEquals(sawErrorResultInTurn, true);
            const logLines = await readLog(logPath);
            assertStringIncludes(logLines.join("\n"), '"marker":"root-pi"');
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
            await fsRm(logPath).catch(() => {});
        }
    });
});

test("Pi MCP client follows paginated tool lists and retains tool annotations", async () => {
    const integrationResult = await startFixtureIntegration({
        RUNWIELD_MCP_FIXTURE_PAGINATED: "1",
        RUNWIELD_MCP_FIXTURE_TOOLS: "first,second",
    });
    try {
        const tools = integrationResult.integration.getTools();
        assertEquals(
            tools.map((tool) => tool.name),
            ["mcp__fixture__first", "mcp__fixture__second"],
        );
        assertEquals(
            tools.map((tool) => tool.annotations),
            [{ readOnlyHint: true }, { readOnlyHint: true }],
        );
        assertStringIncludes((await readLog(integrationResult.logPath)).join("\n"), '"cursor":"second-page"');
        const result = await callFixtureTool(tools[1], "paginated");
        assertEquals(result.content, [{ type: "text", text: "fixture-result:paginated" }]);
    } finally {
        await integrationResult.integration.close();
        await fsRm(integrationResult.logPath).catch(() => {});
    }
});

test("Pi MCP content conversion preserves structured results, errors, and embedded images", async () => {
    const integrationResult = await startFixtureIntegration();
    try {
        const [tool] = integrationResult.integration.getTools();
        const structured = await callFixtureTool(tool, "structured");
        assertEquals(structured.content, [
            {
                type: "text",
                text: JSON.stringify({ marker: "structured", count: 2 }, null, 2),
            },
        ]);
        assertEquals(structured.details, {
            server: "fixture",
            tool: "fixture_echo",
        });
        const failed = await callFixtureTool(tool, "error");
        assertEquals(failed.isError, true);
        assertEquals(failed.details, { server: "fixture", tool: "fixture_echo" });
        assertEquals(structured.structuredContent, {
            content: [],
            structuredContent: { marker: "structured", count: 2 },
        });
        assertEquals(failed.content, [{ type: "text", text: "fixture-error" }]);
        const image = await callFixtureTool(tool, "image-resource");
        assertEquals(image.content, [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }]);
    } finally {
        await integrationResult.integration.close();
        await fsRm(integrationResult.logPath).catch(() => {});
    }
});

test("Pi MCP progress reaches the RunWield tool update callback", async () => {
    const integrationResult = await startFixtureIntegration();
    try {
        const [tool] = integrationResult.integration.getTools();
        const updates: string[] = [];
        const result = await callFixtureTool(tool, "progress", (update) => {
            for (const block of update.content) if (block.type === "text") updates.push(block.text);
        });
        assertEquals(updates, ["Fixture halfway done."]);
        assertEquals(result.content, [{ type: "text", text: "fixture-result:progress" }]);
    } finally {
        await integrationResult.integration.close();
        await fsRm(integrationResult.logPath).catch(() => {});
    }
});

test("Pi MCP transport inherits only RunWield's minimal environment and configured credentials", async () => {
    await withProcessGlobalTestLock(async () => {
        const prior = process.env["RUNWIELD_MCP_UNCONFIGURED_SECRET"];
        process.env["RUNWIELD_MCP_UNCONFIGURED_SECRET"] = "host-secret";
        try {
            const integrationResult = await startFixtureIntegration({
                RUNWIELD_MCP_CONFIGURED_SECRET: "configured-secret",
            });
            try {
                const [tool] = integrationResult.integration.getTools();
                const result = await callFixtureTool(tool, "environment");
                assertEquals(result.content, [
                    {
                        type: "text",
                        text: JSON.stringify({ inherited: null, configured: "configured-secret" }),
                    },
                ]);
            } finally {
                await integrationResult.integration.close();
                await fsRm(integrationResult.logPath).catch(() => {});
            }
        } finally {
            if (prior === undefined) delete process.env["RUNWIELD_MCP_UNCONFIGURED_SECRET"];
            else process.env["RUNWIELD_MCP_UNCONFIGURED_SECRET"] = prior;
        }
    });
});

test("root Agent handoff keeps the MCP fixture tool available", async () => {
    await withRuntimeCommandFixture("runwield-root-mcp-handoff-", async (fixture) => {
        const logPath = await makeTempFile({ prefix: "runwield-root-mcp-handoff-log-" });
        const runtime = createSessionRuntime();
        let sawToolResultAfterHandoff = false;
        fixture.setModelResponseFactories([
            () => fauxAssistantMessage(fauxToolCall("mcp__fixture__fixture_echo", { marker: "handoff" })),
            (context) => {
                sawToolResultAfterHandoff = JSON.stringify(context.messages).includes("fixture-result:handoff");
                return fauxAssistantMessage(fauxText("Planner MCP turn complete."));
            },
        ]);
        try {
            const { sessionId } = await runtime.createSession({
                selectDefaultAgent: true,
                cwd: fixture.projectRoot,
                mcpServers: [
                    {
                        name: "fixture",
                        command: process.execPath,
                        args: runtimeSourceArgs(["run", "-A", fixtureServer]),
                        env: { RUNWIELD_MCP_FIXTURE_LOG: logPath },
                    },
                ],
            });
            const switched = await runtime.switchAgent(sessionId, { agentName: "planner" });
            assertEquals(switched.ok, true);

            const result = await runtime.promptSession(sessionId, { initialRequest: "Use MCP after Agent handoff." });

            assertEquals(result.ok, true);
            assertEquals(sawToolResultAfterHandoff, true);
            assertStringIncludes((await readLog(logPath)).join("\n"), '"marker":"handoff"');
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
            await fsRm(logPath).catch(() => {});
        }
    });
});

test("two Runtime Sessions own and close their MCP integrations independently", async () => {
    await withRuntimeCommandFixture("runwield-mcp-two-session-", async (fixture) => {
        const firstLog = await makeTempFile({ prefix: "runwield-mcp-first-log-" });
        const secondLog = await makeTempFile({ prefix: "runwield-mcp-second-log-" });
        const runtime = createSessionRuntime();
        const serverFor = (logPath: string) => ({
            name: "fixture",
            command: process.execPath,
            args: runtimeSourceArgs(["run", "-A", fixtureServer]),
            env: { RUNWIELD_MCP_FIXTURE_LOG: logPath },
            source: "request" as const,
        });
        try {
            const { sessionId: firstId } = await runtime.createSession({
                selectDefaultAgent: true,
                cwd: fixture.projectRoot,
                mcpServers: [serverFor(firstLog)],
            });
            const { sessionId: secondId } = await runtime.createSession({
                selectDefaultAgent: true,
                cwd: fixture.projectRoot,
                mcpServers: [serverFor(secondLog)],
            });
            await runtime.closeSession(firstId);
            fixture.setModelMessages([
                fauxAssistantMessage(fauxToolCall("mcp__fixture__fixture_echo", { marker: "second-live" })),
                fauxAssistantMessage(fauxText("Second Session MCP turn complete.")),
            ]);

            const result = await runtime.promptSession(secondId, { initialRequest: "Use the second MCP pool." });

            assertEquals(result.ok, true);
            assertStringIncludes((await readLog(firstLog)).join("\n"), '"event":"shutdown"');
            assertStringIncludes((await readLog(secondLog)).join("\n"), '"marker":"second-live"');
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
            await fsRm(firstLog).catch(() => {});
            await fsRm(secondLog).catch(() => {});
        }
    });
});

test("managed Runtime dehydration retains MCP ownership until disposal without closing its sibling", async () => {
    await withRuntimeCommandFixture("mcp-dehydration-", async (fixture) => {
        const host = new SessionHost();
        const store = openFileSessionStore();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: store,
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        const first = await startFixtureIntegration();
        const second = await startFixtureIntegration();
        try {
            const { sessionId: firstId } = await runtime.createSession({
                cwd: fixture.projectRoot,
                selectDefaultAgent: true,
            });
            const { sessionId: secondId } = await runtime.createSession({
                cwd: fixture.projectRoot,
                selectDefaultAgent: true,
            });
            const firstSession = host.requireSession(firstId);
            const secondSession = host.requireSession(secondId);
            assert(firstSession.getManagedMetadata()?.transcriptPath);
            await firstSession.setMcpIntegration(first.integration);
            await secondSession.setMcpIntegration(second.integration);
            fixture.setModelMessages([fauxAssistantMessage(fauxText("Settled managed turn."))]);
            assertEquals((await runtime.promptSession(firstId, { initialRequest: "Finish this turn." })).ok, true);
            assertEquals(
                firstSession.getRootSessionManager(),
                null,
                "settled managed turn releases its hydrated manager",
            );
            assertEquals((await callFixtureTool(firstSession.getMcpRootTools()[0], "dehydrated-owner")).content, [
                { type: "text", text: "fixture-result:dehydrated-owner" },
            ]);
            await runtime.closeSession(firstId);
            assertStringIncludes((await readLog(first.logPath)).join("\n"), '"event":"shutdown"');
            assertEquals((await readLog(second.logPath)).join("\n").includes('"event":"shutdown"'), false);
            assertEquals((await callFixtureTool(secondSession.getMcpRootTools()[0], "second-owned")).content, [
                { type: "text", text: "fixture-result:second-owned" },
            ]);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            await first.integration.close();
            await second.integration.close();
            await fsRm(first.logPath).catch(() => {});
            await fsRm(second.logPath).catch(() => {});
        }
    });
});

test("Runtime replacement carries MCP ownership to the new Session", async () => {
    await withRuntimeCommandFixture("runwield-mcp-replacement-", async (fixture) => {
        const logPath = await makeTempFile({ prefix: "runwield-mcp-replacement-log-" });
        const runtime = createSessionRuntime();
        fixture.setModelMessages([
            fauxAssistantMessage(fauxToolCall("mcp__fixture__fixture_echo", { marker: "replacement" })),
            fauxAssistantMessage(fauxText("Replacement MCP turn complete.")),
        ]);
        try {
            const { sessionId } = await runtime.createSession({
                selectDefaultAgent: true,
                cwd: fixture.projectRoot,
                mcpServers: [
                    {
                        name: "fixture",
                        command: process.execPath,
                        args: runtimeSourceArgs(["run", "-A", fixtureServer]),
                        env: { RUNWIELD_MCP_FIXTURE_LOG: logPath },
                    },
                ],
            });
            const replacementId = await runtime.replaceSessionForExecutionFollowUp(sessionId, {
                planName: "mcp-replacement",
                triageMeta: { classification: "PLANNED_CHANGE", complexity: "LOW" },
                executionAgent: "engineer",
                executionCwd: fixture.projectRoot,
            });

            const result = await runtime.promptSession(replacementId, { initialRequest: "Use the carried MCP tool." });
            assertEquals(result.ok, true);
            assertStringIncludes((await readLog(logPath)).join("\n"), '"marker":"replacement"');
            await runtime.closeAllSessionsWhenIdle?.();
            assertStringIncludes((await readLog(logPath)).join("\n"), '"event":"shutdown"');
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
            await fsRm(logPath).catch(() => {});
        }
    });
});

test("MCP integration warnings identify connection failures without exposing raw server text", async () => {
    const spawnFailure = await startMcpIntegration({
        ...mcpFixtureHost(getCwd()),
        servers: [{ name: "dead", command: "/definitely/not/runwield-mcp", args: [], env: {}, source: "request" }],
    });
    try {
        assertEquals(spawnFailure.integration.getTools(), []);
        assertEquals(spawnFailure.warnings[0].serverName, "dead");
        assertEquals(spawnFailure.warnings[0].stage, "connection");
        assertEquals(spawnFailure.warnings[0].message.includes("/definitely/not"), false);
    } finally {
        await spawnFailure.integration.close();
    }

    const initFailure = await startFixtureIntegration({ RUNWIELD_MCP_FIXTURE_INIT_ERROR: "1" });
    try {
        assertEquals(initFailure.integration.getTools(), []);
        assertEquals(initFailure.warnings[0].stage, "connection");
        assertEquals(initFailure.warnings[0].message.includes("TOKEN=abc"), false);
        assertEquals(initFailure.warnings[0].message.includes("--secret"), false);
    } finally {
        await initFailure.integration.close();
        await fsRm(initFailure.logPath).catch(() => {});
    }

    const listFailure = await startFixtureIntegration({ RUNWIELD_MCP_FIXTURE_LIST_ERROR: "1" });
    try {
        assertEquals(listFailure.integration.getTools(), []);
        assertEquals(listFailure.warnings[0].stage, "connection");
        assertEquals(listFailure.warnings[0].message.includes("TOKEN=abc"), false);
        assertEquals(listFailure.warnings[0].message.includes("--flag"), false);
    } finally {
        await listFailure.integration.close();
        await fsRm(listFailure.logPath).catch(() => {});
    }
});

test("MCP integration uses stable aliases for normalized-name collisions", async () => {
    const first = await startFixtureIntegration({ RUNWIELD_MCP_FIXTURE_TOOLS: "same-name,same_name" });
    const second = await startFixtureIntegration({ RUNWIELD_MCP_FIXTURE_TOOLS: "same_name,same-name" });
    try {
        const firstAliases = new Map(first.integration.getTools().map((tool) => [tool.label, tool.name]));
        const secondAliases = new Map(second.integration.getTools().map((tool) => [tool.label, tool.name]));
        assertEquals(firstAliases, secondAliases);
        assert([...firstAliases.values()].every((name) => /^mcp__fixture__same_name_[a-f0-9]{8}$/.test(name)));
    } finally {
        await first.integration.close();
        await second.integration.close();
        await fsRm(first.logPath).catch(() => {});
        await fsRm(second.logPath).catch(() => {});
    }
});

test("Pi MCP preserves embedded text and saves full oversized output", async () => {
    const integrationResult = await startFixtureIntegration();
    try {
        const [tool] = integrationResult.integration.getTools();
        const context = {} as Parameters<(typeof tool)["execute"]>[4];
        const resource = await tool.execute("call-resource", { marker: "resource" }, undefined, undefined, context);
        assertEquals(resource.content[0].type, "text");
        assert((resource.content[0] as { type: "text"; text: string }).text.length === 20_000);
        const resourceLink = await tool.execute(
            "call-resource-link",
            { marker: "resource-link" },
            undefined,
            undefined,
            context,
        );
        assert((resourceLink.content[0] as { type: "text"; text: string }).text.length < 22_000);
        const path = (resourceLink.details as McpResultDetails).fullOutputPath;
        assert(path);
        const fullOutput = await fsReadFile(path, "utf8");
        assertStringIncludes(fullOutput, "t".repeat(20_000));
        assertStringIncludes(fullOutput, "u".repeat(20_000));
        await fsRm(path);
    } finally {
        await integrationResult.integration.close();
        await fsRm(integrationResult.logPath).catch(() => {});
    }
});

test("Pi MCP updates root declarations and withdraws tools without reconnecting", async () => {
    const { integration, logPath } = await startFixtureIntegration();
    const cwd = getCwd();
    const binding = integration.bindRoot();
    assert(binding);
    const loader = new DefaultResourceLoader({
        cwd,
        agentDir: getSettingsDir("global"),
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        extensionFactories: [binding.extensionFactory],
    });
    await loader.reload();
    const { session } = await createAgentSession({
        cwd,
        agentDir: getSettingsDir("global"),
        modelRuntime: await getModelRuntime(),
        settingsManager: getSettingsManager(cwd),
        sessionManager: SessionManager.inMemory(cwd),
        noTools: "builtin",
        resourceLoader: loader,
    });
    try {
        await session.bindExtensions({});
        assertEquals(session.getActiveToolNames(), ["mcp__fixture__fixture_echo"]);
        assertEquals(
            session.getAllTools().some((tool) => tool.name === "codemode"),
            false,
        );
        const [tool] = integration.getTools();
        await callFixtureTool(tool, "change-tools");
        const deadline = Date.now() + 5_000;
        while (!session.getActiveToolNames().includes("mcp__fixture__replacement") && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assertEquals(session.getActiveToolNames(), ["mcp__fixture__replacement"]);
        assertEquals(
            integration.getTools().map((tool) => tool.name),
            ["mcp__fixture__replacement"],
        );
        binding.dispose();
        session.dispose();
        await callFixtureTool(integration.getTools()[0], "after-dispose");
        assertEquals((await readLog(logPath)).filter((line) => line.includes('"event":"started"')).length, 1);
    } finally {
        binding.dispose();
        session.dispose();
        await integration.close();
        await fsRm(logPath).catch(() => {});
    }
});

test("Pi MCP exposes and reads native resource tools", async () => {
    const { integration, logPath } = await startFixtureIntegration({ RUNWIELD_MCP_FIXTURE_RESOURCES: "1" });
    try {
        const tools = integration.getTools();
        const read = tools.find((tool) => tool.name === "read_mcp_resource");
        assert(read);
        assert(tools.some((tool) => tool.name === "list_mcp_resources"));
        assert(tools.some((tool) => tool.name === "list_mcp_resource_templates"));
        const result = await read.execute(
            "read-fixture",
            { server: "fixture", uri: "fixture://document" },
            undefined,
            undefined,
            {} as Parameters<ToolDefinition["execute"]>[4],
        );
        assertStringIncludes(JSON.stringify(result.content), "fixture-resource");
    } finally {
        await integration.close();
        await fsRm(logPath).catch(() => {});
    }
});

test("RunWield root MCP updates preserve a narrowed Agent's other tool restrictions", async () => {
    await withRuntimeCommandFixture("runwield-mcp-live-policy-", async (fixture) => {
        const { integration, logPath } = await startFixtureIntegration();
        const hosted = new HostedSession({ id: "mcp-policy", cwd: fixture.projectRoot });
        await hosted.setMcpIntegration(integration);
        const { session } = await buildAgentSession({ hostedSession: hosted, agentName: "guide", toolNames: ["read"] });
        try {
            const otherTools = session.getActiveToolNames().filter((name) => !name.startsWith("mcp__"));
            assertEquals(otherTools.includes("write"), false);
            assertEquals(otherTools.includes("bash"), false);
            assertEquals(
                session.getAllTools().some((tool) => tool.name === "codemode"),
                false,
            );
            const blocked = await session.extensionRunner?.emitToolCall({
                type: "tool_call",
                toolName: "mcp__unconfigured__write",
                toolCallId: "blocked-late-tool",
                input: {},
            });
            assertEquals(blocked?.block, true);
            await callFixtureTool(integration.getTools()[0], "change-tools");
            const deadline = Date.now() + 5_000;
            while (!session.getActiveToolNames().includes("mcp__fixture__replacement") && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert(session.getActiveToolNames().includes("mcp__fixture__replacement"));
            assertEquals(session.getActiveToolNames().includes("mcp__fixture__fixture_echo"), false);
            assertEquals(
                session.getActiveToolNames().filter((name) => !name.startsWith("mcp__")),
                otherTools,
            );
        } finally {
            session.dispose();
            await hosted.dispose();
            await fsRm(logPath).catch(() => {});
        }
    });
});

test("an initially empty MCP inventory updates its root while isolated calls stay restricted", async () => {
    await withRuntimeCommandFixture("runwield-empty-mcp-", async (fixture) => {
        const toolsPath = join(fixture.projectRoot, "mcp-tools.txt");
        await fsWriteFile(toolsPath, "");
        const { integration } = await startMcpIntegration({
            ...mcpFixtureHost(fixture.projectRoot),
            servers: [
                {
                    name: "fixture",
                    command: process.execPath,
                    args: runtimeSourceArgs(["run", "-A", fixtureServer]),
                    env: { RUNWIELD_MCP_FIXTURE_TOOLS_PATH: toolsPath },
                    source: "request",
                },
            ],
        });
        const hosted = new HostedSession({ id: crypto.randomUUID(), cwd: fixture.projectRoot });
        await hosted.setMcpIntegration(integration);
        assertEquals(integration.getTools(), []);
        const { session } = await buildAgentSession({
            hostedSession: hosted,
            agentName: "guide",
            mcpRootTools: integration.getTools(),
            mcpIntegration: integration,
        });
        try {
            await fsWriteFile(toolsPath, "replacement");
            const deadline = Date.now() + 5_000;
            while (!session.getActiveToolNames().includes("mcp__fixture__replacement") && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert(session.getActiveToolNames().includes("mcp__fixture__replacement"));
            const result = await callFixtureTool(integration.getTools()[0], "discovered-later");
            assertEquals(result.content, [{ type: "text", text: "fixture-result:discovered-later" }]);
            fixture.setModelResponseFactories([() => fauxAssistantMessage(fauxText("Isolated complete."))]);
            let inspected = false;
            await runIsolatedAgentSession({
                hostedSession: hosted,
                agentName: "guide",
                userRequest: "Run an isolated check.",
                mcpRootTools: integration.getTools(),
                mcpIntegration: integration,
                onExecutionSessionBuilt: (built) => {
                    inspected = true;
                    assertEquals(
                        built.tools.some((name) => name.startsWith("mcp__")),
                        false,
                    );
                    assert("getAllTools" in built.session);
                    assertEquals(
                        built.session?.getAllTools().some((tool) => tool.name.startsWith("mcp__")),
                        false,
                    );
                },
            });
            assert(inspected);
        } finally {
            session.dispose();
            await hosted.dispose();
        }
    });
});

test("a root with failed initial discovery receives tools after official MCP reconnect", async () => {
    await withRuntimeCommandFixture("runwield-recovered-mcp-", async (fixture) => {
        const failurePath = join(fixture.projectRoot, "init-error.txt");
        await fsWriteFile(failurePath, "1");
        const { integration, warnings } = await startMcpIntegration({
            ...mcpFixtureHost(fixture.projectRoot),
            servers: [
                {
                    name: "fixture",
                    command: process.execPath,
                    args: runtimeSourceArgs(["run", "-A", fixtureServer]),
                    env: { RUNWIELD_MCP_FIXTURE_INIT_ERROR_PATH: failurePath },
                    source: "request",
                },
            ],
        });
        const hosted = new HostedSession({ id: crypto.randomUUID(), cwd: fixture.projectRoot });
        await hosted.setMcpIntegration(integration);
        assert(warnings.length > 0);
        assertEquals(integration.getTools(), []);
        const { session } = await buildAgentSession({
            hostedSession: hosted,
            agentName: "guide",
            mcpRootTools: integration.getTools(),
            mcpIntegration: integration,
        });
        try {
            await fsWriteFile(failurePath, "0");
            await integration.runCommand("reconnect fixture");
            assert(session.getActiveToolNames().includes("mcp__fixture__fixture_echo"));
            assertEquals((await callFixtureTool(integration.getTools()[0], "recovered")).content, [
                {
                    type: "text",
                    text: "fixture-result:recovered",
                },
            ]);
        } finally {
            session.dispose();
            await hosted.dispose();
        }
    });
});

test("Pi MCP status and reconnect commands work without a model turn", async () => {
    const { integration, logPath } = await startFixtureIntegration();
    try {
        const status = await integration.runCommand("");
        assertStringIncludes(JSON.stringify(status), "fixture");
        assertStringIncludes(JSON.stringify(status), "connected");
        await integration.runCommand("reconnect fixture");
        assertEquals((await readLog(logPath)).filter((line) => line.includes('"event":"started"')).length, 2);
        const result = await callFixtureTool(integration.getTools()[0], "reconnected");
        assertEquals(result.content, [{ type: "text", text: "fixture-result:reconnected" }]);
    } finally {
        await integration.close();
        await fsRm(logPath).catch(() => {});
    }
});

test("MCP tool calls honor cancellation signals and shut down cleanly", async () => {
    const integrationResult = await startFixtureIntegration();
    try {
        const [tool] = integrationResult.integration.getTools();
        const context = {} as Parameters<(typeof tool)["execute"]>[4];
        const controller = new AbortController();
        const pending = tool.execute("call-slow", { marker: "slow" }, controller.signal, undefined, context);
        controller.abort();
        await assertRejects(() => pending);
        await integrationResult.integration.close();
        assertStringIncludes((await readLog(integrationResult.logPath)).join("\n"), '"event":"shutdown"');
    } finally {
        await integrationResult.integration.close();
        await fsRm(integrationResult.logPath).catch(() => {});
    }
});
