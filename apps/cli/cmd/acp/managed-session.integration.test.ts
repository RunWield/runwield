import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import {
    createScriptedReviewBrowser,
    readReviewPagePayload,
} from "../../../../test-support/browser-review/scripted-review-browser.ts";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import {
    appendTranscriptEntry,
    makeManagedSessionFixture,
} from "../../../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { startRunWieldAcpServer } from "./server.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function startTestServer() {
    const input = new TransformStream();
    const output = new TransformStream();
    const diagnostics: string[] = [];
    const connection = startRunWieldAcpServer(
        { readable: input.readable, writable: output.writable },
        {
            diagnostic: (message: string) => {
                diagnostics.push(message);
            },
        },
    );
    return {
        inputWriter: input.writable.getWriter(),
        outputReader: output.readable.getReader(),
        connection,
        diagnostics,
    };
}

async function sendMessage(handle: ReturnType<typeof startTestServer>, message: JsonRecord) {
    await handle.inputWriter.write(encoder.encode(`${JSON.stringify(message)}\n`));
}

async function readMessage(handle: ReturnType<typeof startTestServer>) {
    const chunk = await handle.outputReader.read();
    assert(!chunk.done, "server should write a message");
    return JSON.parse(decoder.decode(chunk.value).trim().split("\n")[0]) as JsonRecord;
}

async function readThroughResponse(handle: ReturnType<typeof startTestServer>, requestId: string) {
    const messages: JsonRecord[] = [];
    for (let index = 0; index < 80; index++) {
        const message = await readMessage(handle);
        messages.push(message);
        if (message.id === requestId) return { response: message, messages };
    }
    throw new Error(`ACP response ${requestId} was not received`);
}

async function closeTestServer(handle: ReturnType<typeof startTestServer>) {
    await handle.inputWriter.close();
    handle.connection.close();
    await handle.connection.closed;
    handle.outputReader.releaseLock();
}

async function writeAcpSuccessorTranscript(
    projectRoot: string,
    piSessionId: string,
    sessionDir: string,
): Promise<string> {
    const timestamp = "2026-01-01T00:03:00.000Z";
    const path = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${piSessionId}.jsonl`);
    const header = { type: "session", id: piSessionId, timestamp, cwd: projectRoot, name: "ACP successor" };
    await fsWriteFile(path, `${JSON.stringify(header)}\n`);
    return path;
}

test("ACP keeps an open segment while a new load reads the saved successor from an older Pi ID", async () => {
    await withRuntimeCommandFixture(
        "acp-managed-session-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const store = fixture.openStore();
            const earlier = startTestServer();
            const reopened = startTestServer();
            const { runwieldSessionId, piSessionId } = fixture.session;
            async function initialize(server: ReturnType<typeof startTestServer>) {
                await sendMessage(server, {
                    jsonrpc: "2.0",
                    id: "initialize",
                    method: "initialize",
                    params: { protocolVersion: 1, clientCapabilities: {} },
                });
                const initialized = await readThroughResponse(server, "initialize");
                assert(initialized.response.result, JSON.stringify(initialized.response));
            }
            async function load(server: ReturnType<typeof startTestServer>, sessionPath?: string) {
                await sendMessage(server, {
                    jsonrpc: "2.0",
                    id: "load",
                    method: "session/load",
                    params: {
                        sessionId: piSessionId,
                        cwd: projectRoot,
                        mcpServers: [],
                        ...(sessionPath ? { _meta: { runwield: { sessionPath } } } : {}),
                    },
                });
                const loaded = await readThroughResponse(server, "load");
                assert(loaded.response.result, JSON.stringify(loaded.response));
                const result = loaded.response.result as {
                    _meta?: { runwield?: { persistedSessionId?: string; runtimeSessionId?: string } };
                };
                assertEquals(result._meta?.runwield?.persistedSessionId, runwieldSessionId);
                const runtimeSessionId = result._meta?.runwield?.runtimeSessionId;
                assert(runtimeSessionId);
                const replies = loaded.messages.flatMap(({ params }) => {
                    const update = (params as { update?: { sessionUpdate?: string; content?: { text?: string } } })
                        ?.update;
                    return update?.sessionUpdate === "agent_message_chunk" && update.content?.text
                        ? [update.content.text]
                        : [];
                });
                return { runtimeSessionId, replies };
            }
            async function continueSession(server: ReturnType<typeof startTestServer>, text: string) {
                await sendMessage(server, {
                    jsonrpc: "2.0",
                    id: "continue",
                    method: "session/prompt",
                    params: { sessionId: piSessionId, prompt: [{ type: "text", text }] },
                });
                const continued = await readThroughResponse(server, "continue");
                assertEquals(continued.response.result, { stopReason: "end_turn" }, JSON.stringify(continued.response));
            }
            try {
                await initialize(earlier);
                await initialize(reopened);
                assertEquals((await load(earlier, fixture.transcriptPath)).replies, ["Committed hello."]);
                const predecessor = store.getCurrentSessionSegment(runwieldSessionId);
                assert(predecessor);
                const successorPiId = "pi-acp-successor";
                const successorPath = await writeAcpSuccessorTranscript(projectRoot, successorPiId, fixture.sessionDir);
                await appendTranscriptEntry(successorPath, "successor-reply", "Saved successor response.");
                const successor = await store.appendSessionTranscriptSegment({
                    runwieldSessionId,
                    projectId: fixture.project.projectId,
                    piSessionId: successorPiId,
                    transcriptPath: successorPath,
                    transcriptCwd: projectRoot,
                    lineageParentSegmentId: predecessor.segmentId,
                    lineageParentPiSessionId: predecessor.piSessionId,
                    kind: "planning",
                });
                setModelResponseFactories([
                    fixture.recordedModelResponse("ACP continued the original segment."),
                    fixture.recordedModelResponse("ACP continued the saved successor."),
                ]);
                const firstLoad = await load(reopened, fixture.transcriptPath);
                assertEquals(firstLoad.replies, ["Committed hello.", "Saved successor response."]);
                assertEquals(await load(reopened), firstLoad);
                assertEquals(fixture.modelRequests.length, 0, "Loading history must not call the model");

                await continueSession(earlier, "Continue in the original binding.");
                await continueSession(reopened, "Continue in the reopened binding.");
                assertEquals(fixture.modelRequests.length, 2);
                assert(fixture.modelRequests[0]?.messages.includes("Committed hello."));
                assert(!fixture.modelRequests[0]?.messages.includes("Saved successor response."));
                assert(fixture.modelRequests[1]?.messages.includes("Saved successor response."));
                assert(!fixture.modelRequests[1]?.messages.includes("ACP continued the original segment."));
                assertEquals(store.getCurrentSessionSegment(runwieldSessionId)?.segmentId, successor.segmentId);
                assert(
                    [...earlier.diagnostics, ...reopened.diagnostics].every(
                        (message) => !message.trim().startsWith("{"),
                    ),
                );
            } finally {
                await Promise.allSettled([closeTestServer(earlier), closeTestServer(reopened)]);
                store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("ACP protocol load-plan reads the same admitted home Plan after a document revision", async () => {
    await withRuntimeCommandFixture("acp-home-plan-", async ({ projectRoot }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const initial = await plans.write({ name: "one", body: "Canonical ACP Plan" });
        const revised = await plans.write({
            id: initial.id,
            expectedHash: planBodyHash((await plans.get(initial.id)).body),
            body: "# Canonical ACP Plan\n\n## Objective\n\nEdited shared home revision.\n",
        });
        for (let connection = 0; connection < 2; connection++) {
            const server = startTestServer();
            try {
                await sendMessage(server, {
                    jsonrpc: "2.0",
                    id: "package-initialize",
                    method: "initialize",
                    params: {
                        protocolVersion: 1,
                        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
                    },
                });
                const initialized = await readThroughResponse(server, "package-initialize");
                assert(initialized.response.result, JSON.stringify(initialized));
                await sendMessage(server, {
                    jsonrpc: "2.0",
                    id: "package-new",
                    method: "session/new",
                    params: { cwd: projectRoot, mcpServers: [] },
                });
                const created = await readThroughResponse(server, "package-new");
                const result = created.response.result as { sessionId: string };
                assert(result?.sessionId, JSON.stringify(created));
                const sendPrompt = (id: string, text: string) =>
                    sendMessage(server, {
                        jsonrpc: "2.0",
                        id,
                        method: "session/prompt",
                        params: { sessionId: result.sessionId, prompt: [{ type: "text", text }] },
                    });
                await sendPrompt("load-plan", "/load-plan one");
                const loaded = await readThroughResponse(server, "load-plan");
                assert(JSON.stringify(loaded.messages).includes("Work on one"), JSON.stringify(loaded));
                await sendPrompt("review-plan", "Review Plan");
                const reviewMessages: JsonRecord[] = [];
                let reviewUrl: string | undefined;
                for (let index = 0; index < 80 && !reviewUrl; index++) {
                    const message = await readMessage(server);
                    assert(message.id !== "review-plan", "Review must serve the saved Plan before completing");
                    reviewMessages.push(message);
                    reviewUrl = JSON.stringify(message).match(/"reviewUrl":"([^"]+)"/)?.[1];
                }
                assert(reviewUrl, "ACP must send a browser URL for Plan Review");
                const page = await readReviewPagePayload(reviewUrl);
                await createScriptedReviewBrowser("exit", {}).browser.open(reviewUrl);
                const reviewed = await readThroughResponse(server, "review-plan");
                assertEquals(page.plan, revised.body);
                assert(
                    ![...loaded.messages, ...reviewMessages, ...reviewed.messages].some(
                        (message) =>
                            typeof message.method === "string" &&
                            (message.method.startsWith("fs/") || message.method === "session/request_permission"),
                    ),
                    "Core document delivery must not ask the client to read home or grant roots",
                );
                await sendMessage(server, {
                    jsonrpc: "2.0",
                    id: "denied-session",
                    method: "session/prompt",
                    params: { sessionId: "not-authorized", prompt: [{ type: "text", text: "/load-plan one" }] },
                });
                const denied = await readThroughResponse(server, "denied-session");
                assert(denied.response.error, JSON.stringify(denied));
                assert(!JSON.stringify(denied).includes("Edited shared home revision"));
                assertEquals((await plans.get(initial.id)).body, revised.body);
            } finally {
                await closeTestServer(server);
            }
        }
    });
});
