import { workflowMetrics } from "@runwield/workflow/metrics";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import type { ProviderStreams } from "@earendil-works/pi-ai";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { dirname, join } from "node:path";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { captureTranscriptEvidence } from "@runwield/session-runtime/transcript";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { assertAcpFrameSchema } from "../../../../test-support/integration/acp/acp-schema.ts";
import {
    chatPrompt,
    closeTestServer,
    createIdleUngeneratedPersistedSession,
    createSession,
    framesMatching,
    joinedAgentText,
    readMessage,
    readThroughResponse,
    request,
    sendMessage,
    sessionUpdateFrames,
    startTestServer,
} from "./testing/acp-server-fixture.ts";

for (const [reply, expectedValue, expectedOther] of [
    ["1", "blue", undefined],
    [" green ", "green", undefined],
    ["1, but include tests\nand preserve the notes.", "other", "1, but include tests\nand preserve the notes."],
]) {
    test(`ACP no-form interview returns the original tool result for ${JSON.stringify(reply)}`, async () => {
        await withRuntimeCommandFixture("runwield-acp-interview-chat-", async (fixture) => {
            fixture.setModelResponseFactories([
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("user_interview", {
                            question: {
                                type: "multiple_choice",
                                prompt: "Pick a color",
                                choices: [
                                    { value: "blue", label: "Blue" },
                                    { value: "green", label: "Green" },
                                ],
                            },
                        }),
                    ),
                () => fauxAssistantMessage(fauxText("Interview complete.")),
            ]);
            const handle = startTestServer();
            try {
                await request(handle, {
                    jsonrpc: "2.0",
                    id: "init-chat",
                    method: "initialize",
                    params: {
                        protocolVersion: 1,
                        clientCapabilities: {},
                    },
                });
                const { sessionId } = await createSession(handle, fixture.projectRoot);
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "select-agent",
                    method: "session/prompt",
                    params: {
                        sessionId,
                        prompt: [{ type: "text", text: "/agent ideator" }],
                    },
                });
                await readThroughResponse(handle, "select-agent");
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: 0,
                    method: "session/prompt",
                    params: {
                        sessionId,
                        prompt: [{ type: "text", text: "Interview me" }],
                    },
                });
                const question = await readThroughResponse(handle, 0);
                assertEquals(question.response.result!.stopReason, "end_turn");
                assertStringIncludes(joinedAgentText(question.messages), "Pick a color");
                assertStringIncludes(joinedAgentText(question.messages), "1. Blue");
                assert(!JSON.stringify(question.messages).includes("questionUrl"));
                assert(!question.messages.some((message) => message.method === "elicitation/create"));
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "answer",
                    method: "session/prompt",
                    params: {
                        sessionId,
                        prompt: [{ type: "text", text: reply }],
                    },
                });
                const completion = await readThroughResponse(handle, "answer");
                assertEquals(completion.response.result!.stopReason, "end_turn");
                const result = completion.messages.find(
                    (message) =>
                        message.params?.update?._meta?.runwield?.toolName === "user_interview" &&
                        message.params?.update?.rawOutput?.details,
                )?.params!.update!.rawOutput!.details;
                assertEquals(result?.status, "completed");
                assertEquals(result!.answers[0].value, expectedValue);
                assertEquals(result!.answers[0].otherText, expectedOther);
                assertStringIncludes(joinedAgentText(completion.messages), "Interview complete.");
            } finally {
                await closeTestServer(handle);
            }
        });
    });
}

test("ACP chat interview keeps one tool open across three answer requests and an Other follow-up", async () => {
    await withRuntimeCommandFixture("runwield-acp-batch-chat-", async (fixture) => {
        fixture.setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        questions: [
                            { type: "yes_no", prompt: "Include tests?", default: true },
                            {
                                type: "multiple_choice",
                                prompt: "Choose scope",
                                choices: [
                                    { value: "small", label: "Small" },
                                    { value: "large", label: "Large" },
                                ],
                            },
                            { type: "text", prompt: "Any notes?" },
                        ],
                    }),
                ),
            () => fauxAssistantMessage(fauxText("Finished three questions.")),
        ]);
        const handle = startTestServer();
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "init",
                method: "initialize",
                params: {
                    protocolVersion: 1,
                    clientCapabilities: {},
                },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "agent",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "/agent ideator" }],
                },
            });
            await readThroughResponse(handle, "agent");
            const turn = async (id: string, text: string) => {
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id,
                    method: "session/prompt",
                    params: {
                        sessionId,
                        prompt: [{ type: "text", text }],
                    },
                });
                return await readThroughResponse(handle, id);
            };
            const first = await turn("start", "Ask three questions");
            assertStringIncludes(joinedAgentText(first.messages), "Include tests?");
            const blank = await turn("blank", "  ");
            assertStringIncludes(joinedAgentText(blank.messages), "An answer is required");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "attachment",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "image", data: "AQ==", mimeType: "image/png" }],
                },
            });
            const attachment = await readThroughResponse(handle, "attachment");
            assertStringIncludes(joinedAgentText(attachment.messages), "Attachments were not submitted");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "model-during-interview",
                method: "session/set_config_option",
                params: { sessionId, configId: "model", value: "runtime-command-fixture/fixture-model" },
            });
            const model = await readThroughResponse(handle, "model-during-interview");
            assertEquals(model.response.error!.code, -32002);
            const second = await turn("yes", "1");
            assertStringIncludes(joinedAgentText(second.messages), "Choose scope");
            const followUp = await turn("other", "Other");
            assertStringIncludes(joinedAgentText(followUp.messages), "Please specify your answer");
            const third = await turn("other-text", "  Only APIs\nwith compatibility tests.  ");
            assertStringIncludes(joinedAgentText(third.messages), "Any notes?");
            const final = await turn("notes", "  Keep the order.\nAnd preserve punctuation!  ");
            const details = final.messages.find(
                (message) =>
                    message.params?.update?._meta?.runwield?.toolName === "user_interview" &&
                    message.params?.update?.rawOutput?.details,
            )?.params!.update!.rawOutput!.details;
            assertEquals(details?.status, "completed");
            assertEquals(
                details!.answers.map((answer) => answer.value),
                [true, "other", "Keep the order.\nAnd preserve punctuation!"],
            );
            assertEquals(details!.answers[1].otherText, "Only APIs\nwith compatibility tests.");
            assertStringIncludes(joinedAgentText(final.messages), "Finished three questions.");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP interview reply cannot overtake a held question response", async () => {
    await withRuntimeCommandFixture("runwield-acp-held-chat-", async (fixture) => {
        fixture.setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        question: { type: "yes_no", prompt: "Proceed?" },
                    }),
                ),
            () => fauxAssistantMessage(fauxText("Completed after the reply.")),
        ]);
        const handle = startTestServer({ holdResponseId: 0 });
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "init",
                method: "initialize",
                params: {
                    protocolVersion: 1,
                    clientCapabilities: {},
                },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "agent",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "/agent ideator" }],
                },
            });
            await readThroughResponse(handle, "agent");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: 0,
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "Ask now" }],
                },
            });
            await handle.heldResponseStarted;
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "too-early",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "1" }],
                },
            });
            handle.releaseHeldResponse?.();
            const response = await readThroughResponse(handle, 0);
            assertStringIncludes(joinedAgentText(response.messages), "Proceed?");
            const rejected = await readThroughResponse(handle, "too-early");
            assertEquals(rejected.response.error!.code, -32002);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "answer",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "1" }],
                },
            });
            const final = await readThroughResponse(handle, "answer");
            assertStringIncludes(joinedAgentText(final.messages), "Completed after the reply.");
        } finally {
            handle.releaseHeldResponse?.();
            await closeTestServer(handle);
        }
    });
});

test("ACP cancellation between interview requests settles the original turn", async () => {
    await withRuntimeCommandFixture("runwield-acp-cancel-chat-", async (fixture) => {
        fixture.setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        question: { type: "text", prompt: "What changed?" },
                    }),
                ),
            () => fauxAssistantMessage(fauxText("Next turn is usable.")),
        ]);
        const handle = startTestServer();
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "init",
                method: "initialize",
                params: {
                    protocolVersion: 1,
                    clientCapabilities: {},
                },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "agent",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "/agent ideator" }],
                },
            });
            await readThroughResponse(handle, "agent");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "question",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "Ask" }],
                },
            });
            const asked = await readThroughResponse(handle, "question");
            assertStringIncludes(joinedAgentText(asked.messages), "What changed?");
            await sendMessage(handle, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
            // The next prompt can follow once the Runtime has settled; it must not answer the canceled tool.
            let next;
            for (let index = 0; index < 20; index++) {
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: `next-${index}`,
                    method: "session/prompt",
                    params: {
                        sessionId,
                        prompt: [{ type: "text", text: "Continue" }],
                    },
                });
                next = await readThroughResponse(handle, `next-${index}`);
                if (next.response.result) break;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assertEquals(next?.response.result?.stopReason, "end_turn");
            assert(next);
            assertStringIncludes(joinedAgentText(next.messages), "Next turn is usable.");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP duplicate load rejects an already mapped Session before it opens another Runtime Session", async () => {
    await withRuntimeCommandFixture("runwield-acp-duplicate-load-", async (fixture) => {
        fixture.setModelResponse("Original Session remains usable.");
        const handle = startTestServer();
        try {
            const { sessionId, persistedSessionId } = await createSession(handle, fixture.projectRoot);
            const duplicate = await request(handle, {
                jsonrpc: "2.0",
                id: "duplicate",
                method: "session/load",
                params: {
                    sessionId: persistedSessionId,
                    cwd: fixture.projectRoot,
                    mcpServers: [],
                },
            });
            assertEquals(duplicate.error!.code, -32002);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "original",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "Continue" }],
                },
            });
            const original = await readThroughResponse(handle, "original");
            assertStringIncludes(joinedAgentText(original.messages), "Original Session remains usable.");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP chat interview returns two ordered answers to one waiting model turn", async () => {
    await withRuntimeCommandFixture("runwield-acp-two-chat-", async (fixture) => {
        fixture.setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        questions: [
                            { type: "yes_no", prompt: "Proceed?" },
                            { type: "text", prompt: "Reason?" },
                        ],
                    }),
                ),
            () => fauxAssistantMessage(fauxText("Both received.")),
        ]);
        const handle = startTestServer();
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "init",
                method: "initialize",
                params: {
                    protocolVersion: 1,
                    clientCapabilities: {},
                },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "agent",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "/agent ideator" }],
                },
            });
            await readThroughResponse(handle, "agent");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "ask",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "Ask two" }],
                },
            });
            assertStringIncludes(joinedAgentText((await readThroughResponse(handle, "ask")).messages), "Proceed?");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "first",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "No" }],
                },
            });
            assertStringIncludes(joinedAgentText((await readThroughResponse(handle, "first")).messages), "Reason?");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "second",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "  Needs more time.  " }],
                },
            });
            const final = await readThroughResponse(handle, "second");
            const details = final.messages.find(
                (message) =>
                    message.params?.update?._meta?.runwield?.toolName === "user_interview" &&
                    message.params?.update?.rawOutput?.details,
            )?.params!.update!.rawOutput!.details;
            assertEquals(
                details?.answers.map((answer) => answer.value),
                [false, "Needs more time."],
            );
            assertStringIncludes(joinedAgentText(final.messages), "Both received.");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP interview cancellation during a blocked question write precedes its response", async () => {
    await withRuntimeCommandFixture("runwield-acp-question-cancel-", async (fixture) => {
        fixture.setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        question: { type: "text", prompt: "Question while writing?" },
                    }),
                ),
        ]);
        const handle = startTestServer({ holdOutputText: "Question while writing?" });
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "agent",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "/agent ideator" }] },
            });
            await readThroughResponse(handle, "agent");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "ask",
                method: "session/prompt",
                params: { sessionId, prompt: [{ type: "text", text: "Ask" }] },
            });
            await handle.heldResponseStarted;
            await sendMessage(handle, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
            await new Promise((resolve) => setTimeout(resolve, 50));
            handle.releaseHeldResponse?.();
            const { messages, response } = await readThroughResponse(handle, "ask", 1000);
            assertEquals(response.result!.stopReason, "cancelled");
            assert(
                messages.some((message) =>
                    String(message.params?.update?.content?.text || "").includes("Operation canceled."),
                ),
                "Runtime cancellation update must precede the response",
            );
        } finally {
            handle.releaseHeldResponse?.();
            await closeTestServer(handle);
        }
    });
});

test("ACP session/delete archives a mapped Session and succeeds for repeated and missing IDs", async () => {
    await withRuntimeCommandFixture("runwield-acp-delete-", async (fixture) => {
        fixture.setModelResponseFactories([() => fauxAssistantMessage(fauxText("saved conversation"))]);
        const handle = startTestServer();
        const store = openFileSessionStore();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "persist-delete",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "save" }] },
            });
            await readThroughResponse(handle, "persist-delete", 1000);
            const session =
                store.getSessionById(created.persistedSessionId) ||
                store.findSessionByLocator({ piSessionId: created.persistedSessionId });
            assert(session);
            const segments = store.listSessionTranscriptSegments(session.runwieldSessionId);
            for (const [index, sessionId] of [created.sessionId, created.sessionId, "acp-missing"].entries()) {
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: `delete-${index}`,
                    method: "session/delete",
                    params: { sessionId },
                });
                assertEquals((await readThroughResponse(handle, `delete-${index}`)).response.result, {});
            }
            assert(store.getSessionById(session.runwieldSessionId)?.archivedAt);
            assertEquals(store.listSessionTranscriptSegments(session.runwieldSessionId), segments);
            const after = await request(handle, {
                jsonrpc: "2.0",
                id: "deleted-prompt",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "no" }] },
            });
            assertEquals(after.error!.code, -32001);
            const frame = framesMatching(handle, (message) => message.id === "delete-0")[0];
            assertAcpFrameSchema("DeleteSessionResponse", frame, (message) => message.result);
        } finally {
            store.close();
            await closeTestServer(handle);
        }
    });
});

test("ACP session/delete resolves an unmapped Pi segment ID to its multi-segment Session", async () => {
    await withRuntimeCommandFixture("runwield-acp-delete-pi-", async (fixture) => {
        const store = openFileSessionStore();
        const handle = startTestServer();
        try {
            const first = await createIdleUngeneratedPersistedSession(fixture.projectRoot);
            const neighbor = await createIdleUngeneratedPersistedSession(fixture.projectRoot);
            const session = store.findSessionByLocator({ piSessionId: first.piSessionId });
            const other = store.findSessionByLocator({ piSessionId: neighbor.piSessionId });
            assert(session);
            assert(other);
            // Use a fresh uncataloged transcript for the successor segment.
            const piSessionId = "delete-pi-successor";
            const transcriptPath = join(dirname(first.transcriptPath), `2026-01-02T00-00-00-000Z_${piSessionId}.jsonl`);
            await fsWriteFile(
                transcriptPath,
                `${JSON.stringify({
                    type: "session",
                    version: 3,
                    id: piSessionId,
                    timestamp: "2026-01-02T00:00:00.000Z",
                    cwd: fixture.projectRoot,
                })}\n`,
            );
            const current = store.getCurrentSessionSegment(session.runwieldSessionId);
            assert(current);
            store.sealSessionTranscriptSegment({
                runwieldSessionId: session.runwieldSessionId,
                segmentId: current.segmentId,
                evidence: await captureTranscriptEvidence({
                    transcriptPath: first.transcriptPath,
                    transcriptCwd: fixture.projectRoot,
                }),
            });
            await store.appendSessionTranscriptSegment({
                runwieldSessionId: session.runwieldSessionId,
                projectId: session.projectId,
                piSessionId,
                transcriptPath,
                transcriptCwd: fixture.projectRoot,
                kind: "execution",
            });
            const segments = store.listSessionTranscriptSegments(session.runwieldSessionId);
            assertEquals(segments.length, 2);
            const deleted = await request(handle, {
                jsonrpc: "2.0",
                id: "delete-pi",
                method: "session/delete",
                params: { sessionId: `acp-${first.piSessionId}` },
            });
            assertEquals(deleted.result, {});
            assert(store.getSessionById(session.runwieldSessionId)?.archivedAt);
            assertEquals(store.getSessionById(other.runwieldSessionId)?.archivedAt, null);
            assertEquals(store.listSessionTranscriptSegments(session.runwieldSessionId), segments);
        } finally {
            store.close();
            await closeTestServer(handle);
        }
    });
});

test("ACP session/delete cancels busy work and archives only after writer settlement", async () => {
    await withRuntimeCommandFixture("runwield-acp-delete-busy-", async (fixture) => {
        fixture.setModelResponseFactories([() => fauxAssistantMessage(fauxText("working ".repeat(5_000)))]);
        const handle = startTestServer();
        const store = openFileSessionStore();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "busy-delete-prompt",
                method: "session/prompt",
                params: { sessionId: created.sessionId, prompt: [{ type: "text", text: "work" }] },
            });
            for (;;) {
                const message = await readMessage(handle);
                if (
                    message.params?.update?.sessionUpdate === "agent_message_chunk" &&
                    String(message.params.update.content?.text || "").includes("working")
                )
                    break;
            }
            const session =
                store.getSessionById(created.persistedSessionId) ||
                store.findSessionByLocator({ piSessionId: created.persistedSessionId });
            assert(session);
            assertEquals(store.inspectSessionActivation(session.runwieldSessionId).activation?.state, "active");
            assertEquals(session.archivedAt, null);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "busy-delete",
                method: "session/delete",
                params: { sessionId: created.sessionId },
            });
            const result = await readThroughResponse(handle, "busy-delete", 10_000);
            assertEquals(result.response.result, {});
            const prompt = result.messages.find((message) => message.id === "busy-delete-prompt");
            assertEquals(prompt?.result!.stopReason, "cancelled");
            assertEquals(store.inspectSessionActivation(session.runwieldSessionId).activation?.state, "idle");
            assert(store.getSessionById(session.runwieldSessionId)?.archivedAt);
        } finally {
            store.close();
            await closeTestServer(handle);
        }
    });
});

for (const mapped of [false, true]) {
    for (const cancellationFails of [false, true]) {
        test(`ACP session/delete ${mapped ? "mapped" : "unmapped"} remote owner ${cancellationFails ? "failed cancellation keeps archive unchanged" : "waits for cancellation settlement"}`, async () => {
            if (process.platform === "win32") return;
            const { createServer } = await import("node:http");
            const { createHash } = await import("node:crypto");
            const { getHomeDir } = await import("@runwield/resources/home");
            await withRuntimeCommandFixture("runwield-acp-delete-remote-", async (fixture) => {
                const handle = startTestServer();
                const store = openFileSessionStore();
                let socket: ReturnType<typeof createServer> | undefined;
                let proof;
                let socketPath = "";
                let stopped = () => {};
                const cancellation = new Promise((resolve) => {
                    stopped = () => resolve(undefined);
                });
                try {
                    const created = mapped
                        ? await createSession(handle, fixture.projectRoot)
                        : await createIdleUngeneratedPersistedSession(fixture.projectRoot);
                    const persistedId =
                        "persistedSessionId" in created ? created.persistedSessionId : created.piSessionId;
                    const sessionId = "sessionId" in created ? created.sessionId : `acp-${created.piSessionId}`;
                    const session =
                        store.getSessionById(persistedId) || store.findSessionByLocator({ piSessionId: persistedId });
                    assert(session);
                    proof = store.acquireSessionActivation({
                        runwieldSessionId: session.runwieldSessionId,
                        projectId: session.projectId,
                        ownerInstanceId: "remote-workspace",
                        ownerProcessKind: "workspace",
                        operationId: "remote-delete-op",
                    });
                    const key = createHash("sha256")
                        .update(`${getHomeDir()}:${session.runwieldSessionId}:remote-delete-op`)
                        .digest("hex")
                        .slice(0, 40);
                    socketPath = `/tmp/runwield-${key}.sock`;
                    socket = createServer(async (incoming, response) => {
                        let body = "";
                        for await (const chunk of incoming) body += chunk.toString();
                        assertEquals((JSON.parse(body) as JsonRecord).action, "cancel");
                        response.setHeader("content-type", "application/json");
                        response.end(
                            JSON.stringify(
                                cancellationFails ? { ok: false, error: "Remote cancellation failed" } : { ok: true },
                            ),
                        );
                        stopped();
                    });
                    const listeningSocket = socket;
                    await new Promise((resolve) => listeningSocket.listen(socketPath, () => resolve(undefined)));
                    await sendMessage(handle, {
                        jsonrpc: "2.0",
                        id: "remote-delete",
                        method: "session/delete",
                        params: { sessionId },
                    });
                    let deleteSettled = false;
                    const deletion = readThroughResponse(handle, "remote-delete", 10_000).then((result) => {
                        deleteSettled = true;
                        return result.response;
                    });
                    await cancellation;
                    assertEquals(store.getSessionById(session.runwieldSessionId)?.archivedAt, null);
                    assertEquals(store.inspectSessionActivation(session.runwieldSessionId).activation?.state, "active");
                    if (!cancellationFails) {
                        // Cancellation acknowledgment is not writer settlement.
                        await new Promise((resolve) => setTimeout(resolve, 100));
                        assertEquals(deleteSettled, false);
                        assertEquals(store.getSessionById(session.runwieldSessionId)?.archivedAt, null);
                        store.releaseUnchangedActivation(proof);
                        proof = null;
                    }
                    const result = await deletion;
                    if (cancellationFails) {
                        assert(result.error);
                        assertEquals(store.getSessionById(session.runwieldSessionId)?.archivedAt, null);
                        assertEquals(
                            store.inspectSessionActivation(session.runwieldSessionId).activation?.state,
                            "active",
                        );
                    } else {
                        assertEquals(result.result, {});
                        assert(store.getSessionById(session.runwieldSessionId)?.archivedAt);
                        assertEquals(
                            store.inspectSessionActivation(session.runwieldSessionId).activation?.state,
                            mapped ? "idle" : "uninitialized",
                        );
                    }
                } finally {
                    if (proof) store.releaseUnchangedActivation(proof);
                    const closingSocket = socket;
                    if (closingSocket) await new Promise((resolve) => closingSocket.close(resolve));
                    if (socketPath) await fsRm(socketPath).catch(() => {});
                    store.close();
                    await closeTestServer(handle);
                }
            });
        });
    }
}

async function saveChatMenuPlans(projectRoot: string) {
    for (const name of ["alpha", "beta"]) {
        await openPlanStore(await projects.open(projectRoot)).plans.write({
            name,
            body: `# ${name}\n\n## Objective\n\nTest ${name}.\n`,
        });
    }
}

test("ACP no-form load-plan rejects invalid replies and continues through sequential menus", async () => {
    await withRuntimeCommandFixture("acp-load-plan-chat-", async (fixture) => {
        await saveChatMenuPlans(fixture.projectRoot);
        const { plans } = openPlanStore(await projects.open(fixture.projectRoot));
        const beta = await plans.get("beta");
        assert(beta);
        const before = (await plans.get(beta.id)).body;
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            const opened = await chatPrompt(handle, sessionId, "/load-plan");
            const text = joinedAgentText(opened.messages);
            assertStringIncludes(text, "Load Plan");
            assertStringIncludes(text, "1.");
            assertStringIncludes(text, "alpha");
            assertStringIncludes(text, "2.");
            assertStringIncludes(text, "beta");
            assert(!text.includes("127.0.0.1"));
            assert(!opened.messages.some((message) => message.method === "elicitation/create"));
            for (const reply of ["9", "banana", "/agent", "/agent\nextra", "/"]) {
                const invalid = await chatPrompt(handle, sessionId, reply);
                assertStringIncludes(joinedAgentText(invalid.messages), "did not match");
                assertStringIncludes(joinedAgentText(invalid.messages), "Load Plan");
                assertEquals(
                    invalid.messages.filter(
                        (message) => message.params?.update?.sessionUpdate === "agent_message_chunk",
                    ).length,
                    1,
                );
            }
            const loaded = await chatPrompt(handle, sessionId, "2");
            assertStringIncludes(joinedAgentText(loaded.messages), "Work on beta");
            assertStringIncludes(joinedAgentText(loaded.messages), "Review Plan");
            const details = await chatPrompt(handle, sessionId, "View Plan");
            assertStringIncludes(joinedAgentText(details.messages), "Test beta");

            assertEquals((await plans.get(beta.id)).body, before);
            fixture.setModelResponse("Normal follow-up works.");
            assertStringIncludes(
                joinedAgentText((await chatPrompt(handle, sessionId, "Hello")).messages),
                "Normal follow-up works.",
            );
            assertStringIncludes(
                joinedAgentText((await chatPrompt(handle, sessionId, "/plan-review")).messages),
                "no previous Plan review",
            );
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP load-plans accepts numeric replies with OpenAB sender context", async () => {
    await withRuntimeCommandFixture("acp-load-plan-openab-", async (fixture) => {
        await saveChatMenuPlans(fixture.projectRoot);
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            const opened = await chatPrompt(handle, sessionId, "/load-plans");
            const senderContext = '<sender_context>\n{"schema":"openab.sender.v1"}\n</sender_context>';
            const rejected = [];
            for (const prompt of [
                [{ type: "text", text: senderContext }],
                [
                    { type: "text", text: "<sender_context>not JSON</sender_context>" },
                    { type: "text", text: "2" },
                ],
                [
                    { type: "text", text: '<sender_context>{"schema":"different"}</sender_context>' },
                    { type: "text", text: "2" },
                ],
                [
                    { type: "text", text: senderContext },
                    { type: "text", text: "1" },
                    { type: "text", text: senderContext },
                    { type: "text", text: "2" },
                ],
                [
                    { type: "text", text: senderContext },
                    { type: "text", text: "2" },
                    { type: "resource_link", uri: "file:///attachment", name: "attachment" },
                ],
            ]) {
                const id = crypto.randomUUID();
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id,
                    method: "session/prompt",
                    params: { sessionId, prompt },
                });
                rejected.push(await readThroughResponse(handle, id));
            }
            const id = crypto.randomUUID();
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id,
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [
                        { type: "text", text: senderContext },
                        { type: "text", text: "2" },
                    ],
                },
            });
            const result = await readThroughResponse(handle, id);
            await chatPrompt(handle, sessionId, "Cancel");
            assertStringIncludes(joinedAgentText(opened.messages), "Load Plan");
            for (const invalid of rejected) {
                assertStringIncludes(joinedAgentText(invalid.messages), "did not match");
            }
            assertStringIncludes(joinedAgentText(result.messages), "Work on beta");
        } finally {
            await closeTestServer(handle);
        }
    });
});

for (const cancellation of ["cancel", "session/cancel", "Cancel option"]) {
    test(`ACP load-plan ${cancellation} settles and records canceled metrics`, async () => {
        await withRuntimeCommandFixture("acp-load-plan-cancel-", async (fixture) => {
            await saveChatMenuPlans(fixture.projectRoot);
            await setCustomSetting("workflowMetrics", true, "project", fixture.projectRoot);
            const handle = startTestServer();
            try {
                const { sessionId } = await createSession(handle, fixture.projectRoot);
                await chatPrompt(handle, sessionId, "/load-plan");
                await workflowMetrics.recording.drain();
                const metricsPath = workflowMetrics.projects.journalPath(fixture.projectRoot);
                const openedMetrics = await fsReadFile(metricsPath, "utf8");
                assert(!openedMetrics.includes('"command_finished"'));
                if (cancellation === "Cancel option") {
                    await chatPrompt(handle, sessionId, "1");
                    await chatPrompt(handle, sessionId, "Cancel");
                } else if (cancellation === "cancel") await chatPrompt(handle, sessionId, "cancel");
                else {
                    await sendMessage(handle, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
                    // Wait until the cancellation settles before sending a fresh turn.
                    fixture.setModelResponse("Cancellation settled.");
                    let next;
                    for (let i = 0; i < 20; i++) {
                        const id = `after-cancel-${i}`;
                        await sendMessage(handle, {
                            jsonrpc: "2.0",
                            id,
                            method: "session/prompt",
                            params: {
                                sessionId,
                                prompt: [{ type: "text", text: "Hello" }],
                            },
                        });
                        next = await readThroughResponse(handle, id);
                        if (next.response.result) break;
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    assertEquals(next?.response.result?.stopReason, "end_turn");
                    assertStringIncludes(joinedAgentText(next?.messages || []), "Cancellation settled.");
                }
                fixture.setModelResponse("Available after cancel.");
                assertStringIncludes(
                    joinedAgentText((await chatPrompt(handle, sessionId, "Hello again")).messages),
                    "Available after cancel.",
                );
                await workflowMetrics.recording.drain();
                const rows = (await fsReadFile(metricsPath, "utf8"))
                    .trim()
                    .split("\n")
                    .map((line): JsonRecord => JSON.parse(line))
                    .filter((row) => row.command === "load-plan" && row.event === "command_finished");
                assertEquals(
                    rows.map((row) => row.outcome),
                    ["canceled"],
                );
            } finally {
                await closeTestServer(handle);
            }
        });
    });
}

test("ACP no-form agent menu accepts an exact value and updates the next model turn", async () => {
    await withRuntimeCommandFixture("acp-agent-chat-", async (fixture) => {
        const handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            assertStringIncludes(joinedAgentText((await chatPrompt(handle, sessionId, "/agent")).messages), "guide");
            const selected = await chatPrompt(handle, sessionId, "guide");
            assertStringIncludes(joinedAgentText(selected.messages), "Active agent: guide");
            assertEquals(
                selected.messages.filter((message) => message.params?.update?._meta?.runwield?.type === "agent_changed")
                    .length,
                1,
            );
            assert(
                selected.messages.some((message) => message.params?.update?.sessionUpdate === "config_option_update"),
            );
            fixture.setModelResponse("Guide is ready.");
            const next = await chatPrompt(handle, sessionId, "Hello");
            assertStringIncludes(joinedAgentText(next.messages), "Guide is ready.");
            assertStringIncludes(JSON.stringify(next.messages), '"agentName":"Guide"');
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP forms take priority over chat for load-plan", async () => {
    await withRuntimeCommandFixture("acp-load-plan-form-", async (fixture) => {
        await saveChatMenuPlans(fixture.projectRoot);
        const handle = startTestServer();
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "init",
                method: "initialize",
                params: {
                    protocolVersion: 1,
                    clientCapabilities: { elicitation: { form: {} } },
                },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "load",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "/load-plan" }],
                },
            });
            let form;
            for (let i = 0; i < 40; i++) {
                const message = await readMessage(handle);
                assert(!joinedAgentText([message]).includes("Reply with a number"));
                if (message.method === "elicitation/create") {
                    form = message;
                    break;
                }
            }
            assert(form);
            assertEquals(form.params!.message, "Load Plan");
            await sendMessage(handle, { jsonrpc: "2.0", id: form.id, result: { action: "cancel" } });
            assertEquals((await readThroughResponse(handle, "load")).response.result?.stopReason, "end_turn");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP load-plan started Planner interview uses the same chat operation", async () => {
    await withRuntimeCommandFixture("acp-planner-chat-", async (fixture) => {
        await saveChatMenuPlans(fixture.projectRoot);
        fixture.setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        question: {
                            type: "multiple_choice",
                            prompt: "Which direction?",
                            choices: [
                                { value: "blue", label: "Blue" },
                                { value: "green", label: "Green" },
                            ],
                        },
                    }),
                ),
            () => fauxAssistantMessage(fauxText("Planning answer received.")),
        ]);
        let handle = startTestServer();
        try {
            const { sessionId } = await createSession(handle, fixture.projectRoot);

            await chatPrompt(handle, sessionId, "/load-plan");

            await chatPrompt(handle, sessionId, "1");

            const question = await chatPrompt(handle, sessionId, "Resume planning");
            assertStringIncludes(joinedAgentText(question.messages), "Which direction?");
            assert(!joinedAgentText(question.messages).includes("127.0.0.1"));

            const answer = await chatPrompt(handle, sessionId, "1");
            assertStringIncludes(joinedAgentText(answer.messages), "Planning answer received.");
            assertStringIncludes(JSON.stringify(answer.messages), '"blue"');

            const sessionInfo = joinedAgentText((await chatPrompt(handle, sessionId, "/session")).messages);
            const originalId = sessionInfo.match(/ID:.*?([0-9a-f]{8}-[0-9a-f-]{27,})/)?.[1];
            assert(originalId, sessionInfo);
            await closeTestServer(handle);
            handle = startTestServer();
            const newSession = await createSession(handle, fixture.projectRoot);
            fixture.setModelResponseFactories([
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("user_interview", {
                            question: {
                                type: "multiple_choice",
                                prompt: "Adopted Session question?",
                                choices: [
                                    { value: "blue", label: "Blue" },
                                    { value: "green", label: "Green" },
                                ],
                            },
                        }),
                    ),
                () => fauxAssistantMessage(fauxText("Adopted answer received.")),
            ]);

            await chatPrompt(handle, newSession.sessionId, "/load-plan");

            const chosen = await chatPrompt(handle, newSession.sessionId, "1");
            assertStringIncludes(joinedAgentText(chosen.messages), "Work on alpha");

            const adopted = await chatPrompt(handle, newSession.sessionId, "Resume planning");
            assertStringIncludes(joinedAgentText(adopted.messages), "Continue alpha in its planning Session?");

            const adoptedQuestion = await chatPrompt(handle, newSession.sessionId, "switch");
            assertStringIncludes(joinedAgentText(adoptedQuestion.messages), "Adopted Session question?");

            const adoptedAnswer = await chatPrompt(handle, newSession.sessionId, "1");
            assertStringIncludes(joinedAgentText(adoptedAnswer.messages), "Adopted answer received.");
            assertStringIncludes(
                joinedAgentText((await chatPrompt(handle, newSession.sessionId, "/session")).messages),
                originalId,
            );
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP no-form model selection records opened and dispatched and changes the next turn", async () => {
    await withRuntimeCommandFixture(
        "acp-model-chat-",
        async (fixture) => {
            await setCustomSetting("workflowMetrics", true, "project", fixture.projectRoot);
            const handle = startTestServer();
            try {
                const { sessionId } = await createSession(handle, fixture.projectRoot);
                const opened = await chatPrompt(handle, sessionId, "/model");
                assertStringIncludes(joinedAgentText(opened.messages), "alternate-model");
                const selected = await chatPrompt(handle, sessionId, "runtime-command-fixture/alternate-model");
                assert(
                    selected.messages.some(
                        (message) =>
                            message.params?.update?.sessionUpdate === "config_option_update" &&
                            message.params.update.configOptions![0].currentValue ===
                                "runtime-command-fixture/alternate-model",
                    ),
                );
                fixture.setModelResponseFactory((_context, _options, _state, model) => {
                    assertEquals(model.id, "alternate-model");
                    return fauxAssistantMessage(fauxText("The selected model answered."));
                });
                assertStringIncludes(
                    joinedAgentText((await chatPrompt(handle, sessionId, "Hello")).messages),
                    "The selected model answered.",
                );
                await workflowMetrics.recording.drain();
                const rows = (await fsReadFile(workflowMetrics.projects.journalPath(fixture.projectRoot), "utf8"))
                    .trim()
                    .split("\n")
                    .map((line): JsonRecord => JSON.parse(line))
                    .filter((row) => row.command === "model");
                assertEquals(
                    rows.map((row) => [row.event, row.phase, row.outcome]),
                    [
                        ["command_started", "opened", undefined],
                        ["command_dispatched", "dispatched", undefined],
                        ["command_finished", "finish", "succeeded"],
                    ],
                );
            } finally {
                await closeTestServer(handle);
            }
        },
        { additionalModels: [{ id: "alternate-model", name: "Alternate" }] },
    );
});

test("ACP steering preserves the waiting chat question for the next prompt", async () => {
    const reply = "1";
    const expectedValue = "blue";
    const expectedOther = undefined;
    await withRuntimeCommandFixture("runwield-acp-interview-chat-", async (fixture) => {
        fixture.setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        question: {
                            type: "multiple_choice",
                            prompt: "Pick a color",
                            choices: [
                                { value: "blue", label: "Blue" },
                                { value: "green", label: "Green" },
                            ],
                        },
                    }),
                ),
            () => fauxAssistantMessage(fauxText("Interview complete.")),
        ]);
        const handle = startTestServer();
        try {
            await request(handle, {
                jsonrpc: "2.0",
                id: "init-chat",
                method: "initialize",
                params: {
                    protocolVersion: 1,
                    clientCapabilities: {},
                },
            });
            const { sessionId } = await createSession(handle, fixture.projectRoot);
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "select-agent",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "/agent ideator" }],
                },
            });
            await readThroughResponse(handle, "select-agent");
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: 0,
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: "Interview me" }],
                },
            });
            const question = await readThroughResponse(handle, 0);
            assertEquals(question.response.result!.stopReason, "end_turn");
            assertStringIncludes(joinedAgentText(question.messages), "Pick a color");
            assertStringIncludes(joinedAgentText(question.messages), "1. Blue");
            assert(!JSON.stringify(question.messages).includes("questionUrl"));
            assert(!question.messages.some((message) => message.method === "elicitation/create"));
            for (const prompt of [[null], [{ type: "audio" }], [{ type: "resource_link" }]]) {
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "invalid-question-steer",
                    method: "_session/steering",
                    params: { sessionId, prompt },
                });
                assertEquals(
                    (await readThroughResponse(handle, "invalid-question-steer")).response.error?.code,
                    -32602,
                );
            }
            for (const text of [reply, "/model"]) {
                await sendMessage(handle, {
                    jsonrpc: "2.0",
                    id: "steer-answer",
                    method: "_session/steering",
                    params: { sessionId, prompt: [{ type: "text", text }] },
                });
                assertEquals((await readThroughResponse(handle, "steer-answer")).response.result, {
                    outcome: "promptRequired",
                    reason: "questionPending",
                });
            }
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "answer",
                method: "session/prompt",
                params: {
                    sessionId,
                    prompt: [{ type: "text", text: reply }],
                },
            });
            const completion = await readThroughResponse(handle, "answer");
            assertEquals(completion.response.result!.stopReason, "end_turn");
            const result = completion.messages.find(
                (message) =>
                    message.params?.update?._meta?.runwield?.toolName === "user_interview" &&
                    message.params?.update?.rawOutput?.details,
            )?.params!.update!.rawOutput!.details;
            assertEquals(result?.status, "completed");
            assertEquals(result!.answers[0].value, expectedValue);
            assertEquals(result!.answers[0].otherText, expectedOther);
            assertStringIncludes(joinedAgentText(completion.messages), "Interview complete.");
        } finally {
            await closeTestServer(handle);
        }
    });
});

test("ACP accumulates priced turns across transcript replay and a continued conversation", async () => {
    await withRuntimeCommandFixture("acp-cost-replay-", async (fixture) => {
        const stream: ProviderStreams["streamSimple"] = (model) => {
            const output = createAssistantMessageEventStream();
            const message = {
                ...fauxAssistantMessage(fauxText("A priced answer.")),
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 10,
                    output: 5,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 15,
                    cost: { input: 0.2, output: 0.05, cacheRead: 0, cacheWrite: 0, total: 0.25 },
                },
            };
            queueMicrotask(() => {
                output.push({ type: "done", reason: "stop", message });
                output.end();
            });
            return output;
        };
        registerApiProvider({ api: "runtime-command-faux", stream, streamSimple: stream }, "acp-priced-model");
        let handle = startTestServer();
        try {
            const created = await createSession(handle, fixture.projectRoot);
            for (const { text, total } of [
                { text: "First question", total: 0.25 },
                { text: "Another question", total: 0.5 },
            ]) {
                const result = await chatPrompt(handle, created.sessionId, text);
                const usage = result.messages
                    .filter((message) => message.params?.update?.sessionUpdate === "usage_update")
                    .at(-1);
                assertEquals(usage?.params!.update!.cost, { amount: total, currency: "USD" });
            }
            await closeTestServer(handle);
            handle = startTestServer();
            await sendMessage(handle, {
                jsonrpc: "2.0",
                id: "priced-load",
                method: "session/load",
                params: { sessionId: created.sessionId, cwd: fixture.projectRoot, mcpServers: [] },
            });
            const loaded = await readThroughResponse(handle, "priced-load", 1000);
            assert(loaded.response.result, JSON.stringify(loaded.response));
            const next = await chatPrompt(handle, created.sessionId, "Continue after restart");
            const usage = next.messages
                .filter((message) => message.params?.update?.sessionUpdate === "usage_update")
                .at(-1);
            assertEquals(usage?.params!.update!.cost, { amount: 0.75, currency: "USD" });
            for (const frame of sessionUpdateFrames(handle, "usage_update")) {
                assertAcpFrameSchema("SessionNotification", frame, (message) => message.params);
            }
        } finally {
            await closeTestServer(handle);
            unregisterApiProviders("acp-priced-model");
        }
    });
});
