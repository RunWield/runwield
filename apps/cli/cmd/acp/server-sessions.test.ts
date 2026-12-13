import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import { makeTempFile } from "../../../../test-support/temp-file.ts";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";
import { assertAcpFrameSchema } from "../../../../test-support/integration/acp/acp-schema.ts";
import {
    type AcpTestFrame,
    closeTestServer,
    createIdleUngeneratedPersistedSession,
    createSession,
    estimateFauxPromptTokens,
    fauxMessageToText,
    framesMatching,
    joinedAgentText,
    MCP_FIXTURE_SERVER,
    parseRuntimeFixtureModelConfiguration,
    readMessage,
    readThroughResponse,
    request,
    sendMessage,
    sessionUpdateFrames,
    startTestServer,
} from "./testing/acp-server-fixture.ts";

test("ACP /reload refreshes Runtime resources and advertised commands", async () => {
    await withRuntimeCommandFixture("runwield-acp-reload-command-", async (fixture) => {
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            const promptDir = join(fixture.projectRoot, ".wld", "prompts");
            await fsMkdir(promptDir, { recursive: true });
            await fsWriteFile(
                join(promptDir, "after-reload.md"),
                ["---", "description: Loaded after reload", "---", "Template loaded after reload."].join("\n"),
            );

            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "reload-command",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "/reload" }] },
            });
            const result = await readThroughResponse(handle, "reload-command");
            assertStringIncludes(joinedAgentText(result.messages), "Successfully reloaded");
            const catalogUpdate = result.messages.findLast(
                (message) => message.params?.update?.sessionUpdate === "available_commands_update",
            );
            assert(catalogUpdate, JSON.stringify(result.messages));
            const availableCommands = catalogUpdate.params!.update!.availableCommands;
            assert(
                availableCommands!.some((command) => command.name === "after-reload"),
                JSON.stringify(availableCommands),
            );
            assertEquals(result.response.result!.stopReason, "end_turn");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP /agent remains a command when a Plan attachment is present", async () => {
    await withRuntimeCommandFixture("runwield-acp-agent-attachment-", async (fixture) => {
        fixture.setModelResponseFactory(() => {
            throw new Error("/agent with an attachment must not call the model");
        });
        const handle = startTestServer();
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "init-form-attachment",
                method: "initialize",
                params: { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "agent-attachment-command",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [
                        { type: "text", text: "/agent" },
                        { type: "resource_link", uri: "file://docs/plans/example.md", name: "example Plan" },
                    ],
                },
            });
            let elicitation = null;
            for (let index = 0; index < 40; index++) {
                const message = await readMessage(handle);
                if (message.method === "elicitation/create") {
                    elicitation = message;
                    break;
                }
            }
            assert(elicitation, "ACP /agent with an attachment should ask the client to choose an Agent");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: elicitation.id,
                result: { action: "accept", content: { answer: "guide" } },
            });
            const result = await readThroughResponse(handle, "agent-attachment-command");
            assertEquals(result.response.result!.stopReason, "end_turn");
            assertStringIncludes(JSON.stringify(result.messages), "Active agent: guide");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP rejects prompts with more than one slash command", async () => {
    await withRuntimeCommandFixture("runwield-acp-command-ambiguity-", async (fixture) => {
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            const response = await request(handle, {
                jsonrpc: "2.0",
                id: "ambiguous-command",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [
                        { type: "text", text: "/agent" },
                        { type: "text", text: "/model" },
                    ],
                },
            });
            assertEquals(response.error?.code, -32602);
            assertStringIncludes(response.error?.message || "", "only one slash command");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP ordinary multiline prompt does not execute slash text from a later line", async () => {
    await withRuntimeCommandFixture("runwield-acp-command-text-", async (fixture) => {
        fixture.setModelResponse("ordinary text kept its prompt behavior");
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "ordinary-multiline",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "Explain this command:\n/logout anthropic" }],
                },
            });
            const result = await readThroughResponse(handle, "ordinary-multiline");
            assertEquals(result.response.result, { stopReason: "end_turn" });
            assertStringIncludes(joinedAgentText(result.messages), "ordinary text kept its prompt behavior");
            assertEquals(JSON.stringify(result.messages).includes("Logged out"), false);
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP session/prompt resolves Prompt Template invocations through Core", async () => {
    await withRuntimeCommandFixture("runwield-acp-named-invocation-", async (fixture) => {
        const promptDir = join(fixture.projectRoot, ".wld", "prompts");
        await fsMkdir(promptDir, { recursive: true });
        await fsWriteFile(
            join(promptDir, "acp-template.md"),
            ["---", "agent: operator", "---", "ACP expanded request for {{input}}"].join("\n"),
        );
        const modelRequests: string[] = [];
        fixture.setModelResponseFactory((context) => {
            modelRequests.push(JSON.stringify(context.messages));
            return fauxAssistantMessage(fauxText("named ACP response"));
        });
        const handle = startTestServer();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "named-prompt",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "/acp-template evidence" }] },
            });
            const { response, messages } = await readThroughResponse(handle, "named-prompt");

            assertEquals(response.result, { stopReason: "end_turn" });
            assertStringIncludes(JSON.stringify(messages), "ACP expanded request for {{input}}\\n\\nevidence");
            assert(!JSON.stringify(messages).includes("/acp-template evidence"));
            assertStringIncludes(modelRequests[0] || "", "ACP expanded request for {{input}}\\n\\nevidence");
            assert(!modelRequests[0]?.includes("/acp-template evidence"));
            assertStringIncludes(joinedAgentText(messages), "named ACP response");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP session/load replays a real persisted Session and accepts another prompt", async () => {
    await withRuntimeCommandFixture("runwield-acp-load-", async (fixture) => {
        const logPath = await makeTempFile({ prefix: "runwield-acp-load-mcp-log-" });
        let sawLoadedMcpResultInTurn = false;
        fixture.setModelResponseFactories([
            () => fauxAssistantMessage(fauxText("first fixture response")),
            () => fauxAssistantMessage(fauxToolCall("mcp__fixture__fixture_echo", { marker: "acp-loaded" })),
            (context) => {
                sawLoadedMcpResultInTurn = JSON.stringify(context.messages).includes("fixture-result:acp-loaded");
                return fauxAssistantMessage(fauxText("continued fixture response"));
            },
        ]);

        const firstHandle = startTestServer();
        const created = await createSession(firstHandle, fixture.projectRoot);
        await sendMessage(firstHandle, {
            jsonrpc: "2.0",
            id: "first-prompt",
            method: "session/prompt",
            params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "persist me" }] },
        });
        await readThroughResponse(firstHandle, "first-prompt");
        await closeTestServer(firstHandle);

        const secondHandle = startTestServer();
        try {
            await sendMessage(secondHandle, {
                jsonrpc: "2.0",
                id: "load",
                method: "session/load",
                params: {
                    sessionId: created.sessionId,
                    cwd: fixture.projectRoot,
                    mcpServers: [
                        {
                            name: "fixture",
                            command: process.execPath,
                            args: runtimeSourceArgs(["run", "-A", MCP_FIXTURE_SERVER]),
                            env: [{ name: "RUNWIELD_MCP_FIXTURE_LOG", value: logPath }],
                        },
                    ],
                },
            });
            const loaded = await readThroughResponse(secondHandle, "load");
            const loadFrame = framesMatching(secondHandle, (message) => message.id === "load")[0];
            assert(loadFrame, "session/load response frame should be captured");
            assertAcpFrameSchema("LoadSessionResponse", loadFrame, (message) => message.result);
            assert(
                loaded.messages.some(
                    (message) =>
                        message.method === "session/update" &&
                        message.params?.update?.sessionUpdate === "user_message_chunk",
                ),
                JSON.stringify(loaded.messages),
            );
            assert(
                loaded.messages.some(
                    (message) =>
                        message.method === "session/update" &&
                        message.params?.update?.sessionUpdate === "agent_message_chunk",
                ),
            );
            const stablePersistedSessionId = loaded.response.result!._meta!.runwield!.persistedSessionId;
            assert(typeof stablePersistedSessionId === "string" && stablePersistedSessionId.length > 0);
            assertEquals(stablePersistedSessionId, created.persistedSessionId);

            await sendMessage(secondHandle, {
                jsonrpc: "2.0",
                id: "prompt-loaded",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "continue with MCP" }] },
            });
            const continued = await readThroughResponse(secondHandle, "prompt-loaded");
            assertEquals(continued.response.result!.stopReason, "end_turn");
            assertEquals(sawLoadedMcpResultInTurn, true);
            assertStringIncludes(joinedAgentText(continued.messages), "continued fixture response");
            assertStringIncludes(await fsReadFile(logPath, "utf8"), '"marker":"acp-loaded"');

            const closed = await request(secondHandle, {
                jsonrpc: "2.0",
                id: "close-loaded",
                method: "session/close",
                params: { sessionId: created.sessionId },
            });
            assertEquals(closed.error, undefined);

            await sendMessage(secondHandle, {
                jsonrpc: "2.0",
                id: "load-stable",
                method: "session/load",
                params: { sessionId: stablePersistedSessionId, cwd: fixture.projectRoot, mcpServers: [] },
            });
            const reloaded = await readThroughResponse(secondHandle, "load-stable");
            assertEquals(reloaded.response.result?._meta?.runwield?.persistedSessionId, stablePersistedSessionId);
            assertStringIncludes(joinedAgentText(reloaded.messages), "first fixture response");
            assertStringIncludes(joinedAgentText(reloaded.messages), "continued fixture response");

            await sendMessage(secondHandle, {
                jsonrpc: "2.0",
                id: "repeat-stable",
                method: "session/resume",
                params: { sessionId: stablePersistedSessionId, cwd: fixture.projectRoot },
            });
            const repeated = (await readThroughResponse(secondHandle, "repeat-stable")).response;
            const runtimeSessionId = reloaded.response.result?._meta?.runwield?.runtimeSessionId;
            assert(runtimeSessionId, JSON.stringify(reloaded.response));
            assertEquals(repeated.result?._meta?.runwield?.runtimeSessionId, runtimeSessionId);
        } finally {
            await closeTestServer(secondHandle);
            await fsRm(logPath).catch(() => {});
        }
    });
});

test("ACP steering reaches the running Agent once before the original prompt settles", async () => {
    await withRuntimeCommandFixture("runwield-acp-steering-", async (fixture) => {
        const started = Promise.withResolvers();
        const held = Promise.withResolvers();
        const direction = "Use the existing implementation.";
        let continuationInput = "";
        fixture.setModelResponseFactories([
            async () => {
                started.resolve();
                await held.promise;
                return fauxAssistantMessage(fauxText("Starting work."));
            },
            (context) => {
                continuationInput = context.messages.map(fauxMessageToText).join("\n");
                return fauxAssistantMessage(fauxText("Using the existing implementation."));
            },
        ]);
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "work",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "Start working." }] },
            });
            // Drain updates while waiting so the stdio output cannot block turn setup.
            const steering = readThroughResponse(handle, "steer");
            await started.promise;
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "steer",
                method: "_session/steering",
                params: { sessionId, prompt: [{ type: "text", text: direction }] },
            });
            const admitted = await steering;
            assertEquals(admitted.response.result, { outcome: "injected" });
            assert(!admitted.messages.some((message) => message.id === "work"));
            held.resolve();
            const completed = await readThroughResponse(handle, "work");
            assertEquals(completed.response.result!.stopReason, "end_turn");
            assertStringIncludes(continuationInput, direction);
            const updates = [...admitted.messages, ...completed.messages].map((message) => message.params?.update);
            assertEquals(
                updates.filter(
                    (update) => update?.sessionUpdate === "user_message_chunk" && update.content!.text === direction,
                ).length,
                1,
            );
            const firstReply = updates.find(
                (update) =>
                    update?.sessionUpdate === "agent_message_chunk" && update.content!.text!.includes("Starting"),
            );
            const secondReply = updates.find(
                (update) => update?.sessionUpdate === "agent_message_chunk" && update.content!.text!.includes("Using"),
            );
            assert(firstReply?.messageId);
            assert(secondReply?.messageId);
            assert(firstReply.messageId !== secondReply.messageId);
            assertStringIncludes(joinedAgentText(completed.messages), "Using the existing implementation.");
            assertEquals(completed.messages.at(-1)?.id, "work");
        } finally {
            held.resolve();
            await closeTestServer(handle);
        }
    });
});

test("ACP reports steering delivery failure without injecting rejected images", async () => {
    await withRuntimeCommandFixture("runwield-acp-steering-failure-", async (fixture) => {
        const modelsPath = join(fixture.homeDir, ".wld", "models.json");
        const configuration = parseRuntimeFixtureModelConfiguration(await fsReadFile(modelsPath, "utf8"));
        configuration.providers["runtime-command-fixture"].models[0].input = ["text"];
        await fsWriteFile(modelsPath, JSON.stringify(configuration));
        __resetSettingsForTests();
        const started = Promise.withResolvers();
        const held = Promise.withResolvers();
        let modelRequests = 0;
        fixture.setModelResponseFactory(async () => {
            modelRequests++;
            started.resolve();
            await held.promise;
            return fauxAssistantMessage(fauxText("Original work complete."));
        });
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "work",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "Start work." }] },
            });
            const failedSteering = readThroughResponse(handle, "image-steer");
            await started.promise;
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "image-steer",
                method: "_session/steering",
                params: {
                    sessionId,
                    prompt: [
                        { type: "text", text: "Rejected image direction." },
                        { type: "image", data: "aW1n", mimeType: "image/png" },
                    ],
                },
            });
            const failed = (await failedSteering).response;
            assert(failed.error, JSON.stringify(failed));
            assertEquals(failed.result, undefined);
            held.resolve();
            assertEquals((await readThroughResponse(handle, "work")).response.result!.stopReason, "end_turn");
            assertEquals(modelRequests, 1);
            assertEquals(
                sessionUpdateFrames(handle, "user_message_chunk").filter(
                    (frame) =>
                        (JSON.parse(frame) as AcpTestFrame).params!.update!.content!.text ===
                        "Rejected image direction.",
                ).length,
                0,
            );
        } finally {
            held.resolve();
            await closeTestServer(handle);
        }
    });
});

test("ACP idle steering requires a prompt without delivering or duplicating input", async () => {
    await withRuntimeCommandFixture("runwield-acp-idle-steering-", async (fixture) => {
        let modelRequests = 0;
        fixture.setModelResponseFactory(() => {
            modelRequests++;
            return fauxAssistantMessage(fauxText("One response."));
        });
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            const prompt = [{ type: "text", text: "Start this work." }];
            for (const meta of [undefined, { steering: { idleBehavior: "promptRequired" } }]) {
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "idle-steer",
                    method: "_session/steering",
                    params: { sessionId, prompt, _meta: meta },
                });
                const idleResponse = (await readThroughResponse(handle, "idle-steer")).response;
                assertEquals(
                    idleResponse.result,
                    {
                        outcome: "promptRequired",
                        reason: "noRunningTurn",
                    },
                    JSON.stringify(idleResponse),
                );
                assertEquals(modelRequests, 0);
            }
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "idle-prompt",
                method: "session/prompt",
                params: { sessionId, prompt },
            });
            const completed = await readThroughResponse(handle, "idle-prompt");
            assertEquals(completed.response.result!.stopReason, "end_turn");
            assertEquals(modelRequests, 1);
            assertEquals(
                sessionUpdateFrames(handle, "user_message_chunk").filter(
                    (frame) => (JSON.parse(frame) as AcpTestFrame).params!.update!.content!.text === prompt[0].text,
                ).length,
                1,
            );
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP steering rejects invalid input, unknown and closed Sessions, and slash commands", async () => {
    await withRuntimeCommandFixture("runwield-acp-invalid-steering-", async (fixture) => {
        let modelRequests = 0;
        fixture.setModelResponseFactory(() => {
            modelRequests++;
            return fauxAssistantMessage(fauxText("Should not run."));
        });
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            const prompt = [{ type: "text", text: "Do not deliver." }];
            for (const [params, code] of [
                [{ sessionId, prompt: [] }, -32602],
                [{ prompt }, -32602],
                [{ sessionId: "  ", prompt }, -32602],
                [{ sessionId, prompt, _meta: { steering: { idleBehavior: "startedNewTurn" } } }, -32602],
                [{ sessionId: "missing-session", prompt }, -32001],
                [{ sessionId, prompt: [{ type: "text", text: "/model" }] }, -32002],
                [{ sessionId, prompt: [{ type: "audio" }] }, -32602],
                [{ sessionId, prompt: [{ type: "text", text: 123 }] }, -32602],
                [{ sessionId, prompt: [{ type: "resource_link" }] }, -32602],
                [{ sessionId, prompt, _meta: [] }, -32602],
                [{ sessionId, prompt, _meta: { steering: "invalid" } }, -32602],
            ]) {
                await sendMessage(handle, { jsonrpc: "2.0", id: "invalid-steer", method: "_session/steering", params });
                assertEquals(
                    (await readThroughResponse(handle, "invalid-steer")).response.error?.code,
                    code,
                    JSON.stringify(params),
                );
            }
            await sendMessage(handle, { jsonrpc: "2.0", id: "close", method: "session/close", params: { sessionId } });
            await readThroughResponse(handle, "close");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "closed-steer",
                method: "_session/steering",
                params: { sessionId, prompt },
            });
            assertEquals((await readThroughResponse(handle, "closed-steer")).response.error?.code, -32001);
            assertEquals(modelRequests, 0);
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP rejects overlapping prompts and cancels the real in-flight Runtime turn", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-cancel-",
        async (fixture) => {
            fixture.setModelResponseFactories([
                () => fauxAssistantMessage(fauxText("working ".repeat(5_000))),
                () => fauxAssistantMessage(fauxText("turn after cancellation")),
            ]);
            const handle = startTestServer();
            try {
                const created = await createSession(handle, fixture.projectRoot);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "prompt-1",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "wait" }] },
                });

                // Wait for the agent to actually stream. A user_message_chunk arrives during turn
                // setup, before the agent session exists, and cancelling then has nothing to abort.
                let sawAgentStreaming = false;
                while (!sawAgentStreaming) {
                    const message = await readMessage(handle);
                    sawAgentStreaming =
                        message.params?.update?.sessionUpdate === "agent_message_chunk" &&
                        String(message.params?.update?.content?.text || "").includes("working");
                }

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "prompt-2",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "overlap" }] },
                });
                const overlap = await readThroughResponse(handle, "prompt-2");
                assertEquals(overlap.response.error!.code, -32002);

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "busy-model",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: "model",
                        value: "runtime-command-fixture/fixture-model",
                    },
                });
                assertEquals((await readThroughResponse(handle, "busy-model")).response.error?.code, -32002);

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    method: "session/cancel",
                    params: { sessionId: created.sessionId },
                });
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "prompt-3",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "while cancel settles" }] },
                });
                const settlingOverlap = await readThroughResponse(handle, "prompt-3");
                assertEquals(settlingOverlap.response.error!.code, -32002);
                assertEquals(
                    settlingOverlap.messages.some((message) => message.id === "prompt-1"),
                    false,
                );

                const cancelled = await readThroughResponse(handle, "prompt-1", 10_000);
                assertEquals(cancelled.response.result!.stopReason, "cancelled");
                const cancelledFrame = framesMatching(handle, (message) => message.id === "prompt-1")[0];
                assert(cancelledFrame, "cancelled prompt response frame should be captured");
                assertAcpFrameSchema("PromptResponse", cancelledFrame, (message) => message.result);

                // The Runtime's own cancellation message is mapped like any other update, so it
                // has to reach the Client before the response that ends the turn. The overlap
                // request can read some of those pending updates before it gets its own error.
                const cancelSequence = [...settlingOverlap.messages, ...cancelled.messages];
                const promptResponseIndex = cancelSequence.findIndex((message) => message.id === "prompt-1");
                const cancellationIndex = cancelSequence.findIndex(
                    (message) =>
                        message.method === "session/update" &&
                        String(message.params?.update?.content?.text || "").includes("Agent run canceled."),
                );
                assert(
                    cancellationIndex >= 0,
                    `the Runtime cancellation message should be streamed: ${JSON.stringify(
                        cancelSequence.slice(-8).map((m) => [m.method, m.id, m.params?.update]),
                    )}`,
                );
                assertEquals(cancellationIndex < promptResponseIndex, true);
                assertEquals(cancelled.messages.at(-1)?.id, "prompt-1");

                // After the Client receives the cancelled response, the next prompt is accepted,
                // and nothing from the cancelled turn trails behind it.
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "prompt-4",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "after cancel" }] },
                });
                const resumed = await readThroughResponse(handle, "prompt-4", 1_000);
                assertEquals(resumed.response.result!.stopReason, "end_turn");
                assertStringIncludes(joinedAgentText(resumed.messages), "turn after cancellation");
            } finally {
                await closeTestServer(handle);
            }
        },
        { tokensPerSecond: Number.MAX_SAFE_INTEGER },
    );
});

test("ACP rejects a prompt sent before the Client receives the cancelled response for request ID 0", async () => {
    await withRuntimeCommandFixture("runwield-acp-cancel-response-held-", async (fixture) => {
        fixture.setModelResponseFactories([
            () => fauxAssistantMessage(fauxText("working ".repeat(5_000))),
            () => fauxAssistantMessage(fauxText("should not run before cancelled response")),
        ]);
        const handle = startTestServer({ holdResponseId: 0 });
        assert(handle.heldResponseStarted);
        assert(handle.releaseHeldResponse);
        try {
            const created = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: 0,
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "wait" }] },
            });

            let sawAgentStreaming = false;
            while (!sawAgentStreaming) {
                const message = await readMessage(handle);
                sawAgentStreaming =
                    message.params?.update?.sessionUpdate === "agent_message_chunk" &&
                    String(message.params?.update?.content?.text || "").includes("working");
            }

            await sendMessage(handle, {
                jsonrpc: "2.0",
                method: "session/cancel",
                params: { sessionId: created.sessionId },
            });
            await handle.heldResponseStarted;

            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "prompt-2",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "too soon" }] },
            });
            handle.releaseHeldResponse?.();

            const overlap = await readThroughResponse(handle, "prompt-2", 10_000);
            const cancelled = overlap.messages.find((message) => message.id === 0);
            assertEquals(cancelled?.result?.stopReason, "cancelled");
            assertEquals(overlap.response.error!.code, -32002);
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP streams exact current context usage from a real Runtime turn", async () => {
    await withRuntimeCommandFixture("runwield-acp-usage-", async (fixture) => {
        let latestInputTokens = 0;
        fixture.setModelResponseFactory((context) => {
            latestInputTokens = estimateFauxPromptTokens(context);
            const outputTokens = 52_000 - latestInputTokens;
            assert(outputTokens > 0, "fixture prompt must leave room for a 52k exact context total");
            return fauxAssistantMessage(fauxText("x".repeat(outputTokens * 4)));
        });
        const handle = startTestServer();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "usage-prompt",
                method: "session/prompt",
                params: {
                    sessionId: created.sessionId,
                    prompt: [{ type: "text", text: "x".repeat(65_000) }],
                },
            });
            // This deliberately large response can exceed 80 streamed chunks.
            await readThroughResponse(handle, "usage-prompt", 10_000);

            const frames = sessionUpdateFrames(handle, "usage_update");
            assert(frames.length > 0, "a real turn should report usage");
            for (const frame of frames) {
                assertAcpFrameSchema("SessionNotification", frame, (message) => message.params);
                const update = (JSON.parse(frame) as AcpTestFrame).params!.update!;
                assertEquals(Object.hasOwn(update, "cost"), false);
            }
            const update = (JSON.parse(frames[frames.length - 1]) as AcpTestFrame).params!.update!;
            assertEquals(update.used, 52_000);
            assertEquals(update.size, 128_000);
            assert(update.used !== latestInputTokens, "current context must not use the latest message input count");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP live wire suppresses usage when Runtime context capacity is unavailable", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-unknown-capacity-",
        async (fixture) => {
            const handle = startTestServer();
            try {
                const created = await createSession(handle, fixture.projectRoot);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "unknown-capacity-command",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "/agent guide" }] },
                });
                const result = await readThroughResponse(handle, "unknown-capacity-command");
                assert(result.response.result, JSON.stringify(result.response));
                assertEquals(
                    result.messages.some((message) => message.params?.update?.sessionUpdate === "usage_update"),
                    false,
                    "unavailable Runtime capacity must suppress usage on the live wire",
                );
            } finally {
                await closeTestServer(handle);
            }
        },
        { contextWindow: 0 },
    );
});

test("ACP live wire suppresses unknown post-compaction context and restores exact usage", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-compacted-usage-",
        async (fixture) => {
            fixture.setModelResponseFactories([
                () => fauxAssistantMessage(fauxText("Context before compaction.")),
                () => fauxAssistantMessage(fauxText("Compacted context summary.")),
                () => fauxAssistantMessage(fauxText("Exact context restored.")),
            ]);
            const handle = startTestServer();
            try {
                const created = await createSession(handle, fixture.projectRoot);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "before-compaction",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "Establish context." }] },
                });
                const before = await readThroughResponse(handle, "before-compaction");
                assert(before.messages.some((message) => message.params?.update?.sessionUpdate === "usage_update"));

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "compact-context",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "/compact" }] },
                });
                assertEquals((await readThroughResponse(handle, "compact-context")).response.result, {
                    stopReason: "end_turn",
                });

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "model-after-compaction",
                    method: "session/set_config_option",
                    params: {
                        sessionId: created.sessionId,
                        configId: "model",
                        value: "runtime-command-fixture/alternate-model",
                    },
                });
                const changed = await readThroughResponse(handle, "model-after-compaction");
                assertEquals(
                    changed.messages.some((message) => message.params?.update?.sessionUpdate === "usage_update"),
                    false,
                    "unknown post-compaction tokens must stay off the live wire",
                );

                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "after-compaction",
                    method: "session/prompt",
                    params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "Continue." }] },
                });
                const after = await readThroughResponse(handle, "after-compaction");
                assert(
                    after.messages.some(
                        (message) =>
                            message.params?.update?.sessionUpdate === "usage_update" &&
                            message.params.update.size === 64_000,
                    ),
                    "the next exact Runtime snapshot must restore live usage",
                );
            } finally {
                await closeTestServer(handle);
            }
        },
        { additionalModels: [{ id: "alternate-model", name: "Alternate Model", contextWindow: 64_000 }] },
    );
});

test("ACP session/close disposes a real Runtime session and rejects later prompts", async () => {
    await withRuntimeCommandFixture("runwield-acp-close-", async (fixture) => {
        const handle = startTestServer();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            const closed = await request(handle, {
                jsonrpc: "2.0",
                id: "close",
                method: "session/close",
                params: { sessionId: created.sessionId },
            });
            assertEquals(closed.result!._meta!.runwield!.closed, true);

            const afterClose = await request(handle, {
                jsonrpc: "2.0",
                id: "after-close",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "nope" }] },
            });
            assertEquals(afterClose.error!.code, -32001);
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP validates new/load inputs and maps missing persisted Sessions", async () => {
    await withRuntimeCommandFixture("runwield-acp-invalid-", async (fixture) => {
        const handle = startTestServer();
        try {
            for (const params of [
                { cwd: "relative", mcpServers: [] },
                { cwd: fixture.projectRoot },
                { cwd: fixture.projectRoot, mcpServers: { local: { command: "secret" } } },
                {
                    cwd: fixture.projectRoot,
                    mcpServers: [{ type: "http", name: "web", url: "https://example.test", headers: [] }],
                },
                { cwd: fixture.projectRoot, mcpServers: [{ name: "stdio", command: "/bin/echo", args: ["ok"] }] },
            ]) {
                for (const method of ["session/new", "session/load"]) {
                    const rejected = await request(handle, {
                        jsonrpc: "2.0",
                        id: crypto.randomUUID(),
                        method,
                        params: { ...params, sessionId: "acp-missing" },
                    });
                    assertEquals(rejected.error?.code, -32602, JSON.stringify({ params, rejected }));
                }
            }
            const badCwd = await request(handle, {
                jsonrpc: "2.0",
                id: "bad-cwd",
                method: "session/load",
                params: { sessionId: "persisted-1", cwd: "relative", mcpServers: [] },
            });
            assertEquals(badCwd.error!.code, -32602);

            const missing = await request(handle, {
                jsonrpc: "2.0",
                id: "missing",
                method: "session/load",
                params: { sessionId: "acp-missing", cwd: fixture.projectRoot, mcpServers: [] },
            });
            assertEquals(missing.error!.code, -32001);
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP session/load maps a persisted Session with no configured model to authentication required", async () => {
    await withRuntimeCommandFixture(
        "runwield-acp-load-no-model-",
        async (fixture) => {
            const persisted = await createIdleUngeneratedPersistedSession(fixture.projectRoot);
            const handle = startTestServer();
            try {
                const response = await request(handle, {
                    jsonrpc: "2.0",
                    id: "load-auth-required",
                    method: "session/load",
                    params: {
                        sessionId: persisted.piSessionId,
                        cwd: fixture.projectRoot,
                        mcpServers: [],
                        _meta: { runwield: { sessionPath: persisted.transcriptPath } },
                    },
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
