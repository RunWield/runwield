import { workflowMetrics } from "@runwield/workflow/metrics";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { collectProcessOutput } from "../../../../test-support/subprocess-output.ts";
import { bunRunArgs } from "../../../../test-support/runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { makeTempFile } from "../../../../test-support/temp-file.ts";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
/**
 * @module acp/server.test
 * ACP protocol coverage over the real RunWield Session Runtime.
 */

import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes, assertThrows } from "../../../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { __resetSettingsForTests, setCustomSetting } from "@runwield/pi-ai/settings";
import { VERSION } from "@runwield/resources/version";
import { assertAcpFrameSchema, assertAcpSchema } from "../../../../test-support/integration/acp/acp-schema.ts";
import {
    type AcpTestFrame,
    ACP_REGISTRY_INITIALIZE_REQUEST,
    chatPrompt,
    closeTestServer,
    configOptionCurrentValues,
    configOptionIds,
    configSelectValues,
    createSession,
    decoder,
    encoder,
    framesMatching,
    joinedAgentText,
    MCP_FIXTURE_SERVER,
    parseRuntimeFixtureModelConfiguration,
    readMessage,
    readThroughResponse,
    REPO_ROOT,
    request,
    requireSelectConfigOption,
    sendMessage,
    sessionUpdateFrames,
    startTestServer,
    TERMINAL_AUTH_METHOD,
} from "./testing/acp-server-fixture.ts";

test("ACP server handles the registry initialize request with one Terminal Auth method", async () => {
    const handle = startTestServer();
    try {
        assertEquals(handle.diagnostics, ["RunWield ACP stdio server started"]);
        const response = await request(handle, ACP_REGISTRY_INITIALIZE_REQUEST);
        assertEquals(response.id, "registry-initialize");
        assertEquals(response.result!.agentInfo!.name, "RunWield");
        assertEquals(response.result!.authMethods, [TERMINAL_AUTH_METHOD]);
        const capabilities = response.result!.agentCapabilities;
        assertEquals(capabilities!.promptCapabilities!.image, true);
        assertEquals(capabilities!.loadSession, true);
        assertEquals(capabilities!.sessionCapabilities!.close, {});
        assertEquals(capabilities!.sessionCapabilities!.delete, {});
        assertEquals(capabilities!.promptCapabilities!._meta!.runwield!.contentTypes, [
            "text",
            "image",
            "resource_link",
        ]);
    } finally {
        await closeTestServer(handle);
    }
});

test("ordinary ACP clients cannot invoke the worker-only Factory operation", async () => {
    const handle = startTestServer();
    try {
        const response = await request(handle, ACP_REGISTRY_INITIALIZE_REQUEST);
        const capabilities = response.result!.agentCapabilities!;
        assert(!capabilities._meta?.["dev.runwield/factory"]);
        const refused = await request(handle, {
            jsonrpc: "2.0",
            id: "unbound-factory",
            method: "_dev.runwield/factory/execute",
            params: {},
        });
        assertEquals(refused.error?.code, -32601);
    } finally {
        await closeTestServer(handle);
    }
});

test("ACP initialize negotiates Terminal Auth with supported client capabilities", async () => {
    const handle = startTestServer();
    try {
        for (const [clientCapabilities, supported] of [
            [{ auth: { terminal: true } }, true],
            [{ _meta: { "terminal-auth": true } }, true],
            [{}, false],
            [{ auth: { terminal: false } }, false],
            [{ terminal: true }, false],
        ]) {
            const response = await request(handle, {
                jsonrpc: "2.0",
                id: "auth-capability",
                method: "initialize",
                params: { protocolVersion: 1, clientCapabilities },
            });
            assertEquals(response.result!.authMethods, supported ? [TERMINAL_AUTH_METHOD] : []);
        }
    } finally {
        await closeTestServer(handle);
    }
});

test("ACP initialize answers with the version RunWield speaks, not the one requested", async () => {
    const handle = startTestServer();
    try {
        for (const requested of [1, 99]) {
            const response = await request(handle, {
                jsonrpc: "2.0",
                id: `initialize-${requested}`,
                method: "initialize",
                params: { protocolVersion: requested, clientCapabilities: {} },
            });
            assertEquals(response.result!.protocolVersion, 1, `requested ${requested}`);
        }
    } finally {
        await closeTestServer(handle);
    }
});

test("ACP agentInfo reports the same build version as wld --version", async () => {
    const runCli = async (args: string[], stdin: string) => {
        const child = spawnNativeProcess(process.execPath, {
            args: bunRunArgs("apps/cli/cli.ts", ...args),
            cwd: REPO_ROOT,
            stdin: "piped",
            stdout: "piped",
            stderr: "piped",
        });
        const writer = child.stdin.getWriter();
        if (stdin) await writer.write(encoder.encode(stdin));
        await writer.close();
        const { stdout } = await collectProcessOutput(child);
        return decoder.decode(stdout).trim();
    };

    const versionOutput = await runCli(["--version"], "");
    const acpOutput = await runCli(["--mode", "acp"], `${JSON.stringify(ACP_REGISTRY_INITIALIZE_REQUEST)}\n`);

    const cliVersion = versionOutput.match(/^runwield (\S+) \(/)?.[1];
    const acpVersion = (JSON.parse(acpOutput) as AcpTestFrame).result!.agentInfo!.version;

    assertEquals(cliVersion, VERSION, `--version printed ${versionOutput}`);
    assertEquals(acpVersion, VERSION);
    const oldMvpVersion = ["0.0.0", "acp", "mvp"].join("-");
    assert(VERSION && VERSION !== oldMvpVersion, `generated version should be real, got ${VERSION}`);
});

test("ACP initialize and prompt responses satisfy the published ACP schema", async () => {
    const handle = startTestServer();
    try {
        const response = await request(handle, ACP_REGISTRY_INITIALIZE_REQUEST);
        const initializeFrame = framesMatching(handle, (message) => message.id === "registry-initialize")[0];
        assert(initializeFrame, "initialize response frame should be captured");
        assertAcpFrameSchema("InitializeResponse", initializeFrame, (message) => message.result);
        const authFrame = JSON.stringify({
            jsonrpc: "2.0",
            id: "auth-method",
            result: (JSON.parse(initializeFrame) as AcpTestFrame).result!.authMethods![0],
        });
        assertAcpFrameSchema("AuthMethod", authFrame, (message) => message.result);
        assertAcpSchema("AuthMethod", response.result!.authMethods![0]);
        assertEquals(response.result!._meta!.steering!.supported, true);
        assert(
            response.result!.agentCapabilities!.sessionCapabilities!._meta!.runwield!.implementedMethods!.includes(
                "_session/steering",
            ),
        );
    } finally {
        await closeTestServer(handle);
    }

    assertAcpSchema("PromptResponse", { stopReason: "cancelled" });
    assertAcpSchema("PromptResponse", { stopReason: "end_turn" });
});

test("ACP schema checker rejects published numeric and map constraints", () => {
    assertThrows(() => assertAcpSchema("ProtocolVersion", 65_536), Error, "above maximum 65535");
    assertThrows(() => assertAcpSchema("RequestId", 1e100), Error, "format int64");
    assertThrows(
        () => assertAcpSchema("AuthMethodTerminal", { ...TERMINAL_AUTH_METHOD, env: { RUNWIELD_TOKEN: 1 } }),
        Error,
        "expected type string",
    );
});

test("ACP server returns structured errors for unimplemented session methods", async () => {
    const handle = startTestServer();
    try {
        for (const method of ["nes/start", "nes/suggest", "nes/close"]) {
            const response = await request(handle, {
                jsonrpc: "2.0",
                id: method,
                method,
                params: {},
            });
            assertEquals(response.error!.code, -32004);
            assertStringIncludes(response.error!.message, "not implemented yet");
            assertEquals(response.error!.data!.phase, "session-runtime-acp-mvp");
            assertEquals(response.error!.data!.method, method);
        }
    } finally {
        await closeTestServer(handle);
    }
});

test("CLI --mode acp routes to ACP stdio without stdout diagnostics", async () => {
    const child = spawnNativeProcess(process.execPath, {
        args: bunRunArgs("apps/cli/cli.ts", "--mode", "acp"),
        cwd: REPO_ROOT,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
    });
    const writer = child.stdin.getWriter();
    await writer.write(encoder.encode(`${JSON.stringify(ACP_REGISTRY_INITIALIZE_REQUEST)}\n`));
    await writer.close();

    const { code, stdout, stderr } = await collectProcessOutput(child);
    const stdoutText = decoder.decode(stdout).trim();
    const response: AcpTestFrame = JSON.parse(stdoutText);
    assertEquals(code, 0);
    assertEquals(response.result!.agentInfo!.name, "RunWield");
    assertEquals(response.result!.authMethods, [TERMINAL_AUTH_METHOD]);
    assert(
        response.result!.agentCapabilities!.sessionCapabilities!._meta!.runwield!.implementedMethods!.includes(
            "session/set_config_option",
        ),
    );
    assert(!stdoutText.includes("RunWield ACP"), "stdout should contain protocol JSON only");
    assertStringIncludes(decoder.decode(stderr), "RunWield ACP");
});

test("ACP session/new requires login and a usable default model", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-auth-required-",
        async (fixture) => {
            const handle = startTestServer();
            try {
                const response = await request(handle, {
                    jsonrpc: "2.0",
                    id: "new-without-model",
                    method: "session/new",
                    params: { cwd: fixture.projectRoot, mcpServers: [] },
                });
                assertEquals(response.error!.code, -32000);
                assertStringIncludes(response.error!.message, "login and default model setup");
            } finally {
                await closeTestServer(handle);
            }
        },
        { providerState: "none" },
    );
});

test("ACP session/new sends setup MCP warnings to the client", async () => {
    await withRuntimeCommandFixture("runwield-acp-mcp-warning-", async (fixture) => {
        const handle = startTestServer();
        try {
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "new-warning",
                method: "session/new",
                params: {
                    cwd: fixture.projectRoot,
                    mcpServers: [
                        {
                            name: "dead",
                            command: "/definitely/not/runwield-mcp",
                            args: [],
                            env: [],
                        },
                    ],
                },
            });
            const { response, messages } = await readThroughResponse(handle, "new-warning");
            assert(response.result, JSON.stringify(response));
            const warningText = joinedAgentText(messages);
            assertStringIncludes(warningText, "MCP warning (connection/dead)");
            assertStringIncludes(warningText, "MCP server failed");
            assertEquals(warningText.includes("/definitely/not"), false);
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP session/new and session/prompt exercise the real Runtime and stream canonical updates", async () => {
    await withRuntimeCommandFixture("runwield-acp-prompt-", async (fixture) => {
        fixture.setModelResponse("hello from the fixture model");
        const handle = startTestServer();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            assertEquals(created.sessionId, `acp-${created.persistedSessionId}`);

            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "prompt",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] },
            });
            const { response, messages } = await readThroughResponse(handle, "prompt");

            assert(messages.some((message) => message.params?.update?.sessionUpdate === "user_message_chunk"));
            assertStringIncludes(joinedAgentText(messages), "hello from the fixture model");
            assertEquals(response.result, { stopReason: "end_turn" });
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP image prompts reach vision models", async () => {
    await withRuntimeCommandFixture("runwield-acp-image-", async (fixture) => {
        let modelMessages = "";
        fixture.setModelResponseFactory((context) => {
            modelMessages = JSON.stringify(context.messages);
            return fauxAssistantMessage(fauxText("Image received."));
        });
        const handle = startTestServer();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            const imageData =
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "image-prompt",
                method: "session/prompt",
                params: {
                    sessionId: created.sessionId,
                    prompt: [
                        { type: "text", text: "Describe this image." },
                        { type: "image", data: imageData, mimeType: "image/png" },
                    ],
                },
            });
            const { response } = await readThroughResponse(handle, "image-prompt");

            assertEquals(response.result, { stopReason: "end_turn" });
            assertStringIncludes(modelMessages, imageData);
            assertStringIncludes(modelMessages, '"mimeType":"image/png"');
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP image prompts expose see_image to text-only models with a vision fallback", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-image-fallback-",
        async (fixture) => {
            const modelsPath = join(fixture.homeDir, ".wld", "models.json");
            const modelConfiguration = parseRuntimeFixtureModelConfiguration(await fsReadFile(modelsPath, "utf8"));
            const models = modelConfiguration.providers["runtime-command-fixture"].models;
            const textOnlyModel = models.find((model) => model.id === "text-only-model");
            assert(textOnlyModel);
            textOnlyModel.input = ["text"];
            await fsWriteFile(modelsPath, JSON.stringify(modelConfiguration));
            await fsWriteFile(
                fixture.settingsPath,
                JSON.stringify({
                    defaultProvider: "runtime-command-fixture",
                    defaultModel: "text-only-model",
                    visionFallback: { model: "runtime-command-fixture/fixture-model" },
                    notifications: { enabled: false },
                }),
            );
            __resetSettingsForTests();

            let modelContext = "";
            fixture.setModelResponseFactory((context) => {
                modelContext = JSON.stringify(context);
                return fauxAssistantMessage(fauxText("Fallback is available."));
            });
            const handle = startTestServer();
            try {
                const created = await createSession(handle, fixture.projectRoot);
                const imageData = btoa("discord-fallback-image");
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "fallback-image-prompt",
                    method: "session/prompt",
                    params: {
                        sessionId: created.sessionId,
                        prompt: [
                            { type: "text", text: "Inspect this screenshot." },
                            { type: "image", data: imageData, mimeType: "image/png" },
                        ],
                    },
                });
                const { response } = await readThroughResponse(handle, "fallback-image-prompt");

                assertEquals(response.result, { stopReason: "end_turn" });
                assertStringIncludes(modelContext, "[Image attached: attachment:");
                assertStringIncludes(modelContext, "see_image");
                assertEquals(modelContext.includes(imageData), false);
            } finally {
                await closeTestServer(handle);
                __resetSettingsForTests();
            }
        },
        { additionalModels: [{ id: "text-only-model", name: "Text Only" }] },
    );
});

test("ACP model config switches the next turn and survives session/load", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-model-config-",
        async (fixture) => {
            const models: string[] = [];
            fixture.setModelResponseFactory((_context, _options, _state, model) => {
                models.push(model.id);
                return fauxAssistantMessage(fauxText("Model selected."));
            });
            let handle = startTestServer();
            try {
                const created = await createSession(handle, fixture.projectRoot);
                const newResponse: AcpTestFrame = JSON.parse(
                    framesMatching(handle, (message) => message.id === "new")[0],
                );
                const configOptions: SessionConfigOption[] = newResponse.result!.configOptions || [];
                const option = configOptions.find((option) => option.category === "model");
                assert(option, "session/new must expose model options for OpenAB /models");
                assert(option.type === "select");
                assertEquals(option.currentValue, "runtime-command-fixture/fixture-model");
                assert(
                    option.options.some(
                        (option) => "value" in option && option.value === "runtime-command-fixture/alternate-model",
                    ),
                );

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "select-model",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: option.id,
                        value: "runtime-command-fixture/alternate-model",
                    },
                });
                const switched = await readThroughResponse(handle, "select-model");
                assert(switched.response.result, JSON.stringify(switched.response));
                assertAcpSchema("SetSessionConfigOptionResponse", switched.response.result);
                assertEquals(
                    switched.response.result.configOptions![0].currentValue,
                    "runtime-command-fixture/alternate-model",
                );
                assertEquals(models, [], "switching models must not invoke a model");
                const updates = sessionUpdateFrames(handle, "config_option_update");
                assert(updates.length > 0);
                for (const frame of updates) {
                    assertAcpFrameSchema("SessionNotification", frame, (message) => message.params);
                }

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "selected-prompt",
                    method: "session/prompt",
                    params: {
                        sessionId: created.sessionId,
                        prompt: [{ type: "text", text: "Use the selected model." }],
                    },
                });
                assertEquals((await readThroughResponse(handle, "selected-prompt")).response.result, {
                    stopReason: "end_turn",
                });
                assertEquals(models, ["alternate-model"]);

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "restore-model-with-context",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: option.id,
                        value: "runtime-command-fixture/fixture-model",
                    },
                });
                const restoredContext = await readThroughResponse(handle, "restore-model-with-context");
                assertEquals(
                    restoredContext.messages.some(
                        (message) => message.params?.update?.sessionUpdate === "usage_update",
                    ),
                    false,
                    "a model change must not combine new capacity with stale context tokens",
                );

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "reselect-model",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: option.id,
                        value: "runtime-command-fixture/alternate-model",
                    },
                });
                const reselected = await readThroughResponse(handle, "reselect-model");
                assertEquals(
                    reselected.messages.some((message) => message.params?.update?.sessionUpdate === "usage_update"),
                    false,
                    "a later model change must keep unknown context usage off the wire",
                );

                await closeTestServer(handle);
                handle = startTestServer();
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "load-selected",
                    method: "session/load",
                    params: { sessionId: created.sessionId, cwd: fixture.projectRoot, mcpServers: [] },
                });
                const loaded = await readThroughResponse(handle, "load-selected");
                assert(loaded.response.result, JSON.stringify(loaded.response));
                assertAcpSchema("LoadSessionResponse", loaded.response.result);
                assertEquals(
                    loaded.response.result.configOptions![0].currentValue,
                    "runtime-command-fixture/alternate-model",
                );
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "slash-model",
                    method: "session/prompt",
                    params: {
                        sessionId: created.sessionId,
                        prompt: [{ type: "text", text: "/model runtime-command-fixture/fixture-model" }],
                    },
                });
                const slash = await readThroughResponse(handle, "slash-model");
                assertEquals(slash.response.result, { stopReason: "end_turn" });
                assert(
                    slash.messages.some(
                        (message) =>
                            message.params?.update?.sessionUpdate === "config_option_update" &&
                            message.params.update.configOptions![0].currentValue ===
                                "runtime-command-fixture/fixture-model",
                    ),
                );
                assertEquals(models, ["alternate-model"], "the model command must not invoke a model");
            } finally {
                await closeTestServer(handle);
            }
        },
        { additionalModels: [{ id: "alternate-model", name: "Alternate Model", contextWindow: 64_000 }] },
    );
});

test("ACP reasoning config controls the next turn, rejects unsupported values, and survives reload", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-reasoning-config-",
        async (fixture) => {
            const reasoningLevels: string[] = [];
            fixture.setModelResponseFactory((_context, options) => {
                reasoningLevels.push(String(options?.reasoning || ""));
                return fauxAssistantMessage(fauxText("Reasoning selected."));
            });
            let handle = startTestServer();
            try {
                const created = await createSession(handle, fixture.projectRoot);
                const newResponse: AcpTestFrame = JSON.parse(
                    framesMatching(handle, (message) => message.id === "new")[0],
                );
                const configOptions = newResponse.result!.configOptions || [];
                assertEquals(configOptionIds(configOptions), ["model", "thought_level"]);
                const reasoning = requireSelectConfigOption(configOptions, "thought_level");
                assertEquals(reasoning.category, "thought_level");
                assertEquals(reasoning.currentValue, "medium");
                assertEquals(configSelectValues(reasoning), [
                    "off",
                    "minimal",
                    "low",
                    "medium",
                    "high",
                    "xhigh",
                    "max",
                ]);

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "select-reasoning",
                    method: "session/set_config_option",
                    params: { sessionId: created.sessionId, configId: "thought_level", value: "high" },
                });
                const selected = await readThroughResponse(handle, "select-reasoning");
                assertEquals(configOptionCurrentValues(selected.response.result?.configOptions || []), [
                    "runtime-command-fixture/fixture-model",
                    "high",
                ]);
                assertEquals(reasoningLevels, [], "changing reasoning must not invoke a model");
                assert(
                    selected.messages.some(
                        (message) =>
                            message.params?.update?.sessionUpdate === "config_option_update" &&
                            message.params.update.configOptions![1]?.currentValue === "high",
                    ),
                );

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "invalid-reasoning",
                    method: "session/set_config_option",
                    params: { sessionId: created.sessionId, configId: "thought_level", value: "extreme" },
                });
                assertEquals((await readThroughResponse(handle, "invalid-reasoning")).response.error?.code, -32602);
                assertEquals(reasoningLevels, []);

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "reasoning-prompt",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "Use high reasoning." }] },
                });
                assertEquals((await readThroughResponse(handle, "reasoning-prompt")).response.result, {
                    stopReason: "end_turn",
                });
                assertEquals(reasoningLevels, ["high"]);

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "select-nonreasoning-model",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: "model",
                        value: "runtime-command-fixture/plain-model",
                    },
                });
                const plainModel = await readThroughResponse(handle, "select-nonreasoning-model");
                assertEquals(configOptionIds(plainModel.response.result?.configOptions || []), ["model"]);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "unsupported-reasoning",
                    method: "session/set_config_option",
                    params: { sessionId: created.sessionId, configId: "thought_level", value: "low" },
                });
                assertEquals((await readThroughResponse(handle, "unsupported-reasoning")).response.error?.code, -32602);
                assertEquals(reasoningLevels, ["high"]);

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "restore-reasoning-model",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: "model",
                        value: "runtime-command-fixture/fixture-model",
                    },
                });
                const restored = await readThroughResponse(handle, "restore-reasoning-model");
                assertEquals(restored.response.result?.configOptions![1]?.currentValue, "high");

                await closeTestServer(handle);
                handle = startTestServer();
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "load-reasoning",
                    method: "session/load",
                    params: { sessionId: created.sessionId, cwd: fixture.projectRoot, mcpServers: [] },
                });
                const loaded = await readThroughResponse(handle, "load-reasoning");
                assertEquals(configOptionCurrentValues(loaded.response.result?.configOptions || []), [
                    "runtime-command-fixture/fixture-model",
                    "high",
                ]);
            } finally {
                await closeTestServer(handle);
            }
        },
        {
            reasoning: true,
            additionalModels: [{ id: "plain-model", name: "Plain Model", reasoning: false }],
        },
    );
});

test("ACP model config can recover after a failed turn and rejects invalid selections", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-model-recovery-",
        async (fixture) => {
            fixture.setModelResponseFactory(() => {
                throw new Error("You have hit your session limit");
            });
            const handle = startTestServer();
            try {
                const created = await createSession(handle, fixture.projectRoot);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "failed-turn",
                    method: "session/prompt",
                    params: {
                        sessionId: created.sessionId,
                        prompt: [{ type: "text", text: "Try the exhausted model." }],
                    },
                });
                const failed = await readThroughResponse(handle, "failed-turn");
                assertStringIncludes(
                    JSON.stringify(failed),
                    "The model service reports a usage or billing limit. Check your account.",
                );
                assertEquals(JSON.stringify(failed).includes("You have hit your session limit"), false);
                for (const { id, params, code } of [
                    {
                        id: "unknown-session",
                        params: {
                            sessionId: "missing",
                            configId: "model",
                            value: "runtime-command-fixture/alternate-model",
                        },
                        code: -32001,
                    },
                    {
                        id: "unknown-config",
                        params: {
                            sessionId: created.sessionId,
                            configId: "missing",
                            value: "runtime-command-fixture/alternate-model",
                        },
                        code: -32602,
                    },
                    {
                        id: "unknown-model",
                        params: {
                            sessionId: created.sessionId,
                            configId: "model",
                            value: "runtime-command-fixture/missing",
                        },
                        code: -32602,
                    },
                    {
                        id: "boolean-model",
                        params: { sessionId: created.sessionId, configId: "model", type: "boolean", value: true },
                        code: -32602,
                    },
                ]) {
                    await sendMessage(handle, { jsonrpc: "2.0", id, method: "session/set_config_option", params });
                    assertEquals((await readThroughResponse(handle, id)).response.error?.code, code);
                }
                const models: string[] = [];
                fixture.setModelResponseFactory((_context, _options, _state, model) => {
                    models.push(model.id);
                    return fauxAssistantMessage(fauxText("Recovered in the same conversation."));
                });
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "recover-model",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: "model",
                        value: "runtime-command-fixture/alternate-model",
                    },
                });
                const recovered = await readThroughResponse(handle, "recover-model");
                assertEquals(
                    recovered.response.result?.configOptions![0].currentValue,
                    "runtime-command-fixture/alternate-model",
                );
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "recovered-turn",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "Continue." }] },
                });
                assertEquals((await readThroughResponse(handle, "recovered-turn")).response.result, {
                    stopReason: "end_turn",
                });
                assertEquals(models, ["alternate-model"]);
            } finally {
                await closeTestServer(handle);
            }
        },
        { additionalModels: [{ id: "alternate-model", name: "Alternate Model" }] },
    );
});

test("ACP session/new and session/prompt can invoke a real MCP fixture tool", async () => {
    await withRuntimeCommandFixture("runwield-acp-mcp-call-", async (fixture) => {
        const logPath = await makeTempFile({ prefix: "runwield-acp-mcp-log-" });
        fixture.setModelResponseFactories([
            () => fauxAssistantMessage(fauxToolCall("mcp__fixture__fixture_echo", { marker: "acp-root" })),
            () => fauxAssistantMessage(fauxText("ACP MCP turn complete.")),
        ]);
        const handle = startTestServer();
        try {
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "new-mcp",
                method: "session/new",
                params: {
                    cwd: fixture.projectRoot,
                    mcpServers: [
                        {
                            name: "fixture",
                            command: process.execPath,
                            args: bunRunArgs(MCP_FIXTURE_SERVER),
                            env: [{ name: "RUNWIELD_MCP_FIXTURE_LOG", value: logPath }],
                        },
                    ],
                },
            });
            const created = await readThroughResponse(handle, "new-mcp");
            assert(created.response.result, JSON.stringify(created.response));
            const sessionId = created.response.result.sessionId;

            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "prompt-mcp",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "Use MCP." }] },
            });
            const { response, messages } = await readThroughResponse(handle, "prompt-mcp");
            assertEquals(response.result, { stopReason: "end_turn" });
            assertStringIncludes(joinedAgentText(messages), "ACP MCP turn complete.");
            const toolUpdates = messages
                .map((message) => message.params?.update)
                .filter((update) => update?._meta?.runwield?.toolName === "mcp__fixture__fixture_echo");
            assert(toolUpdates.some((update) => update!.rawInput?.marker === "acp-root"));
            assert(toolUpdates.some((update) => typeof update!._meta?.runwield?.durationMs === "number"));
            assertStringIncludes(await fsReadFile(logPath, "utf8"), '"marker":"acp-root"');
        } finally {
            await closeTestServer(handle);
            await fsRm(logPath).catch(() => {});
        }
    });
});

test("ACP /agent opens selection without a model turn and affects the next request", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-agent-command-",
        async (fixture) => {
            fixture.setModelResponseFactory(() => {
                throw new Error("/agent must not call the model");
            });
            const handle = startTestServer();
            try {
                await request(handle, {
                    jsonrpc: "2.0",
                    id: "init-form",
                    method: "initialize",
                    params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
                });
                const { sessionId } = await createSession(handle, fixture.projectRoot);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "agent-command",
                    method: "session/prompt",
                    params: { sessionId, prompt: [{ type: "text", text: "/agent" }] },
                });
                let elicitation = null;
                for (let index = 0; index < 40; index++) {
                    const message = await readMessage(handle);
                    if (message.method === "elicitation/create") {
                        elicitation = message;
                        break;
                    }
                }
                assert(elicitation, "ACP /agent should ask the client to choose an Agent");
                assertEquals(elicitation.params!.sessionId, sessionId);
                assertEquals(elicitation.params!._meta!.runwield!.interactionType, "select");
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: elicitation.id,
                    result: { action: "accept", content: { answer: "guide" } },
                });
                const result = await readThroughResponse(handle, "agent-command");
                assertEquals(result.response.result!.stopReason, "end_turn");
                assertStringIncludes(JSON.stringify(result.messages), "Active agent: guide");

                assertEquals(
                    result.messages.filter(
                        (message) => message.params?.update?._meta?.runwield?.type === "agent_changed",
                    ).length,
                    1,
                );
                assert(
                    result.messages.some(
                        (message) =>
                            message.params?.update?.sessionUpdate === "config_option_update" &&
                            configOptionIds(message.params.update.configOptions!).join(",") === "model,thought_level",
                    ),
                );
                for (const command of ["/version", "/session", "/agent guide"]) {
                    await sendMessage(handle, {
                        jsonrpc: "2.0",
                        id: "same-agent-command",
                        method: "session/prompt",
                        params: { sessionId, prompt: [{ type: "text", text: command }] },
                    });
                    const commandResult = await readThroughResponse(handle, "same-agent-command");
                    assertEquals(commandResult.response.result!.stopReason, "end_turn");
                    assert(!joinedAgentText(commandResult.messages).includes("Active agent:"), command);
                }

                fixture.setModelResponse("Guide handled this follow-up.");
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "follow-up",
                    method: "session/prompt",
                    params: { sessionId, prompt: [{ type: "text", text: "Now answer normally" }] },
                });
                const followUp = await readThroughResponse(handle, "follow-up");
                assertStringIncludes(joinedAgentText(followUp.messages), "Guide handled this follow-up.");
                assert(!joinedAgentText(followUp.messages).includes("Active agent:"));
                assertStringIncludes(JSON.stringify(followUp.messages), '"agentName":"Guide"');
            } finally {
                await closeTestServer(handle);
            }
        },
        { reasoning: true },
    );
});

for (const ending of ["cancel", "decline", "expired", "other", "choice", "empty-other"]) {
    const title =
        ending === "expired"
            ? "ACP can cancel a prompt after the client reports an expired form"
            : `ACP ${ending} form releases the Session for the next prompt`;
    test(title, async () => {
        await withRuntimeCommandFixture("runwield-acp-form-ending-", async (fixture) => {
            fixture.setModelResponseFactories([
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("user_interview", {
                            question: {
                                type: "multiple_choice",
                                prompt: "Which color do you prefer?",
                                choices: [
                                    { value: "blue", label: "Blue" },
                                    { value: "green", label: "Green" },
                                ],
                            },
                        }),
                    ),
                () => fauxAssistantMessage(fauxText("The interview has ended.")),
            ]);
            const handle = startTestServer();
            try {
                await request(handle, {
                    jsonrpc: "2.0",
                    id: "init-form",
                    method: "initialize",
                    params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
                });
                const { sessionId } = await createSession(handle, fixture.projectRoot);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "select-ideator",
                    method: "session/prompt",
                    params: { sessionId, prompt: [{ type: "text", text: "/agent ideator" }] },
                });
                const selected = await readThroughResponse(handle, "select-ideator");
                assertEquals(selected.response.result!.stopReason, "end_turn");
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "question",
                    method: "session/prompt",
                    params: { sessionId, prompt: [{ type: "text", text: "Ask me to choose a color" }] },
                });
                let elicitation = null;
                for (let index = 0; index < 40; index++) {
                    const message = await readMessage(handle);
                    if (message.method === "elicitation/create") {
                        elicitation = message;
                        break;
                    }
                }
                assert(elicitation, "Expected an ACP form");
                assertEquals(elicitation.params!.requestedSchema!.properties.answer.oneOf, [
                    { const: "blue", title: "Blue" },
                    { const: "green", title: "Green" },
                    { const: "other", title: "Other" },
                ]);
                assertEquals(elicitation.params!.requestedSchema!.properties.otherAnswer.type, "string");
                assertEquals(elicitation.params!.requestedSchema!.required, ["answer"]);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: elicitation.id,
                    ...(ending === "other" || ending === "choice" || ending === "empty-other"
                        ? {
                              result: {
                                  action: "accept",
                                  content: {
                                      answer: ending === "choice" ? "blue" : "other",
                                      otherAnswer: ending === "empty-other" ? "  " : "  purple  ",
                                  },
                              },
                          }
                        : { result: { action: ending } }),
                });
                if (ending === "expired") {
                    // The failed form leaves the prompt pending for reattachment or cancellation.
                    await sendMessage(handle, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
                    const stopped = await readThroughResponse(handle, "question");
                    assertEquals(stopped.response.result?.stopReason, "cancelled");
                    return;
                }
                const settled = await readThroughResponse(handle, "question");
                assertEquals(settled.response.result!.stopReason, "end_turn");
                assert(!settled.messages.some((message) => message.method === "elicitation/create"));
                const interview = settled.messages.find(
                    (message) =>
                        message.params?.update?._meta?.runwield?.toolName === "user_interview" &&
                        message.params?.update?.rawOutput?.details,
                )?.params!.update!.rawOutput!.details;
                assert(interview, "The Agent must receive the interview result");
                if (ending === "other") {
                    assertEquals(interview.status, "completed");
                    assertEquals(interview.answers[0].otherText, "purple");
                } else if (ending === "choice") {
                    assertEquals(interview.answers[0].value, "blue");
                    assertEquals(interview.answers[0].otherText, undefined);
                } else if (ending === "empty-other") {
                    assertEquals(interview.status, "validation_error");
                    assertEquals(interview.answeredCount, 0);
                    assertEquals(interview.errors![0].code, "EMPTY_ANSWER");
                }

                fixture.setModelResponse("The conversation is available again.");
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "follow-up",
                    method: "session/prompt",
                    params: { sessionId, prompt: [{ type: "text", text: "Continue normally" }] },
                });
                const followUp = await readThroughResponse(handle, "follow-up");
                assertEquals(followUp.response.result!.stopReason, "end_turn");
                assertStringIncludes(joinedAgentText(followUp.messages), "The conversation is available again.");
            } finally {
                await closeTestServer(handle);
            }
        });
    });
}

test("ACP /plan-review reports when this Session has no saved review", async () => {
    await withRuntimeCommandFixture("runwield-acp-plan-review-", async (fixture) => {
        await setCustomSetting("workflowMetrics", true, "project", fixture.projectRoot);
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "plan-review-command",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "/plan-review" }] },
            });
            const result = await readThroughResponse(handle, "plan-review-command");
            assertStringIncludes(joinedAgentText(result.messages), "no previous Plan review");
            assertEquals(result.response.result!.stopReason, "end_turn");
            await workflowMetrics.recording.drain();
            const rows = (await fsReadFile(workflowMetrics.projects.journalPath(fixture.projectRoot), "utf8"))
                .trim()
                .split("\n")
                .map((line): JsonRecord => JSON.parse(line))
                .filter((row) => row.category === "command" && row.command === "plan-review");
            assertEquals(
                rows.map((row) => [row.event, row.phase, row.outcome]),
                [
                    ["command_started", "start", undefined],
                    ["command_dispatched", "dispatched", undefined],
                    ["command_finished", "finish", "failed"],
                ],
            );
            assertEquals(new Set(rows.map((row) => row.commandId)).size, 1);
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP /plan-review returns the live Plan Review URL while the original prompt remains pending", async () => {
    await withRuntimeCommandFixture("runwield-acp-live-plan-review-", async (fixture) => {
        await setCustomSetting("workflowMetrics", true, "project", fixture.projectRoot);
        const plan = await openPlanStore(await projects.open(fixture.projectRoot)).plans.write({
            name: "acp-review",
            body: "# ACP review\n\nReview this Plan.\n",
        });
        let modelTurns = 0;
        fixture.setModelResponseFactory(() => {
            modelTurns++;
            if (modelTurns !== 1) throw new Error("/plan-review must not start another model turn");
            return fauxAssistantMessage(fauxToolCall("write_plan", { id: plan.id, mode: "review" }));
        });
        const handle = startTestServer();
        let reviewUrl: string | undefined;
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "select-planner",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "/agent planner" }] },
            });
            assertEquals((await readThroughResponse(handle, "select-planner")).response.result!.stopReason, "end_turn");

            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "original-review-turn",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "Present the saved Plan for review" }] },
            });
            for (let index = 0; index < 80; index++) {
                const message = await readMessage(handle);
                assert(message.id !== "original-review-turn", "Original prompt must wait for the review decision");
                const meta = message.params?.update?._meta?.runwield;
                if (meta?.interactionType === "plan_review" && typeof meta.reviewUrl === "string") {
                    reviewUrl = meta.reviewUrl;
                    break;
                }
            }
            assert(reviewUrl, "The real review must publish a URL in an ACP session/update");
            const page = await fetch(reviewUrl);
            assertEquals(page.status, 200, await page.text());

            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "live-review-command",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "/plan-review" }] },
            });
            const result = await readThroughResponse(handle, "live-review-command");
            assertEquals(result.response.result!.stopReason, "end_turn");
            assert(
                !result.messages.some((message) => message.id === "original-review-turn"),
                "Original prompt must still wait for review after /plan-review",
            );
            const link = result.messages.find(
                (message) => message.params?.update?._meta?.runwield?.command === "plan-review",
            )?.params!.update;
            assertEquals(link?._meta?.runwield?.reviewUrl, reviewUrl);
            assertStringIncludes(link?.content?.text || "", reviewUrl);
            assertEquals(
                result.messages.filter((message) => message.params?.update?._meta?.runwield?.interactionType).length,
                0,
                "/plan-review must not create another interaction",
            );
            assertEquals(modelTurns, 1);

            const url = new URL(reviewUrl);
            const token = url.searchParams.get("token");
            assert(token, "The review URL must include a decision token");
            const reviewHtml = await (await fetch(reviewUrl)).text();
            const embedded = reviewHtml.match(/<script[^>]*data-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1];
            assert(embedded, "Expected current review revision payload");
            const { reviewRevision, documentRevision } = JSON.parse(embedded);
            const decision = await fetch(
                new URL(`/api/review/decision?token=${encodeURIComponent(token)}`, url.origin),
                {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-runwield-review-token": token },
                    body: JSON.stringify({ canceled: true, reviewRevision, documentRevision }),
                },
            );
            assertEquals(decision.status, 200, await decision.text());
            const original = await readThroughResponse(handle, "original-review-turn");
            assertEquals(original.response.result!.stopReason, "end_turn");
            assertEquals(modelTurns, 1);
            await workflowMetrics.recording.drain();
            const commandRows = (await fsReadFile(workflowMetrics.projects.journalPath(fixture.projectRoot), "utf8"))
                .trim()
                .split("\n")
                .map((line): JsonRecord => JSON.parse(line))
                .filter((row) => row.category === "command" && row.command === "plan-review");
            assertEquals(
                commandRows.map((row) => [row.event, row.outcome]),
                [
                    ["command_started", undefined],
                    ["command_dispatched", undefined],
                    ["command_finished", "succeeded"],
                ],
            );
            assertEquals(new Set(commandRows.map((row) => row.commandId)).size, 1);
        } finally {
            if (reviewUrl) {
                const url = new URL(reviewUrl);
                const token = url.searchParams.get("token");
                if (token) {
                    await fetch(new URL(`/api/review/decision?token=${encodeURIComponent(token)}`, url.origin), {
                        method: "POST",
                        headers: { "content-type": "application/json", "x-runwield-review-token": token },
                        body: JSON.stringify({ canceled: true }),
                    }).catch(() => {});
                }
            }
            await closeTestServer(handle);
        }
    });
});

test("ACP no-form Artifact Review feedback rejects cross-origin submissions and cancels", async () => {
    await withRuntimeCommandFixture("acp-artifact-feedback-", async (fixture) => {
        const artifactPath = "docs/adr/artifact-review.md";
        await fsMkdir(join(fixture.projectRoot, "docs/adr"), { recursive: true });
        await fsWriteFile(join(fixture.projectRoot, artifactPath), "# Artifact Review\n");
        fixture.setModelResponseFactory(() =>
            fauxAssistantMessage(fauxToolCall("artifact_written", { path: artifactPath, kind: "adr" })),
        );

        const handle = startTestServer();
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "initialize-no-form",
                method: "initialize",
                params: { protocolVersion: 1, clientCapabilities: {} },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await chatPrompt(handle, sessionId, "/agent ideator");
            const choice = await chatPrompt(handle, sessionId, "Register the ADR for review");
            assertStringIncludes(joinedAgentText(choice.messages), "1. Review now");
            assert(!choice.messages.some((message) => message.method === "elicitation/create"));

            const promptId = "choose-artifact-review";
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: promptId,
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "1" }] },
            });

            let questionUrl: string | undefined;
            for (let index = 0; index < 80; index++) {
                const message = await readMessage(handle);
                assert(message.id !== promptId, "The prompt must wait for Artifact Review feedback");
                questionUrl = message.params?.update?._meta?.runwield?.questionUrl;
                if (questionUrl) break;
            }
            assert(questionUrl, "ACP must publish the live Artifact Review feedback page");
            const page = await fetch(questionUrl);
            assertEquals(page.status, 200, await page.text());

            const answerUrl = questionUrl.replace("/session-question", "/api/session-question/answer");
            for (const origin of [undefined, "https://other.example"]) {
                const rejected = await fetch(answerUrl, {
                    method: "POST",
                    headers: origin ? { origin } : undefined,
                    body: new URLSearchParams({ answer: "Ada" }),
                });
                assertEquals(rejected.status, 403, await rejected.text());
            }

            await sendMessage(handle, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
            const stopped = await readThroughResponse(handle, promptId);
            assertEquals(stopped.response.result?.stopReason, "cancelled");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP /plan-review does not replace a prompt whose response is still pending", async () => {
    await withRuntimeCommandFixture("runwield-acp-plan-review-busy-", async (fixture) => {
        await setCustomSetting("workflowMetrics", true, "project", fixture.projectRoot);
        fixture.setModelResponse("Original turn complete.");
        const handle = startTestServer({ holdResponseId: "original-turn" });
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "original-turn",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "Original prompt" }] },
            });
            await handle.heldResponseStarted;
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "review-while-busy",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "/plan-review" }] },
            });
            handle.releaseHeldResponse?.();
            const result = await readThroughResponse(handle, "review-while-busy");
            assertStringIncludes(joinedAgentText(result.messages), "busy with other work");
            assertEquals(result.response.result!.stopReason, "end_turn");
            assert(
                result.messages.some((message) => message.id === "original-turn"),
                "Original prompt must finish.",
            );
            await workflowMetrics.recording.drain();
            const commandRows = (await fsReadFile(workflowMetrics.projects.journalPath(fixture.projectRoot), "utf8"))
                .trim()
                .split("\n")
                .map((line): JsonRecord => JSON.parse(line))
                .filter((row) => row.category === "command" && row.command === "plan-review");
            assertEquals(
                commandRows.map((row) => [row.event, row.phase, row.outcome]),
                [
                    ["command_started", "start", undefined],
                    ["command_finished", "rejected", "rejected"],
                ],
            );
        } finally {
            handle.releaseHeldResponse?.();
            await closeTestServer(handle);
        }
    });
});
