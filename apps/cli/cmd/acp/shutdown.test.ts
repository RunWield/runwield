import { test } from "node:test";
import { deepEqual, equal, notEqual, ok, rejects } from "node:assert/strict";
import { spawn } from "node:child_process";
import { execPath, platform } from "node:process";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
    RequestError,
    type InitializeResponse,
    type ListSessionsResponse,
    type NewSessionResponse,
    type ResumeSessionResponse,
    type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { connectAcpClient } from "@runwield/acp";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { serveHttp } from "@runwield/resources/http-server";
import { liveSession } from "@runwield/session-runtime/live/host";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { bunRunArgs } from "../../../../test-support/runtime-source-args.ts";
import { readReviewPagePayload } from "../../../../test-support/browser-review/scripted-review-browser.ts";

for (const signal of ["SIGINT", "SIGTERM", "EOF"] as const) {
    test(
        signal === "EOF"
            ? "idle ACP exits when the client ends stdin"
            : `initialized ACP exits on ${signal} while client stdin remains open`,
        { skip: signal !== "EOF" && platform === "win32" },
        async () => {
            const entry = fileURLToPath(new URL("../../cli.ts", import.meta.url));
            const args = ["run", entry, "acp"];
            const child = spawn(execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
            let output = "";
            let diagnostics = "";
            let startupTimer: ReturnType<typeof setTimeout> | undefined;
            let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
            const exited = new Promise<number | null>((resolve, reject) => {
                child.once("error", reject);
                child.once("exit", resolve);
            });
            child.stderr.on("data", (chunk) => (diagnostics += String(chunk)));
            try {
                const initialized = new Promise<void>((resolve, reject) => {
                    startupTimer = setTimeout(
                        () => reject(new Error(`ACP initialization timed out: ${diagnostics}`)),
                        30_000,
                    );
                    child.stdout.on("data", (chunk) => {
                        output += String(chunk);
                        for (const line of output.split("\n").slice(0, -1)) {
                            try {
                                const response = JSON.parse(line);
                                if (response.id === 1 && response.result?.protocolVersion === 1) resolve();
                            } catch {
                                /* Wait for the complete protocol frame. */
                            }
                        }
                    });
                    exited.then(
                        (code) => reject(new Error(`ACP exited ${code} before initialization: ${diagnostics}`)),
                        reject,
                    );
                });
                child.stdin.write(
                    JSON.stringify({
                        jsonrpc: "2.0",
                        id: 1,
                        method: "initialize",
                        params: { protocolVersion: 1, clientCapabilities: {} },
                    }) + "\n",
                );
                await initialized;
                clearTimeout(startupTimer);
                equal(child.stdin.writableEnded, false);
                equal(child.exitCode, null);
                if (signal === "EOF") child.stdin.end();
                else child.kill(signal);
                const result = await Promise.race([
                    exited,
                    new Promise<never>((_, reject) => {
                        shutdownTimer = setTimeout(
                            () => reject(new Error(`ACP did not settle after ${signal}: ${diagnostics}`)),
                            5000,
                        );
                    }),
                ]);
                equal(result, 0, diagnostics);
                if (signal !== "EOF")
                    equal(child.stdin.writableEnded, false, "the client must not end stdin to enable shutdown");
            } finally {
                clearTimeout(startupTimer);
                clearTimeout(shutdownTimer);
                if (child.exitCode === null) child.kill("SIGKILL");
                child.stdin.destroy();
                await exited;
            }
        },
    );
}

interface ScriptedReply {
    tool?: {
        name: string;
        arguments: Record<string, string | number | boolean | { type: string; prompt: string }>;
    };
    text?: string;
    pauseBeforeFinish?: Promise<void>;
}

interface ScriptedAcpOptions extends Pick<AcpProcessOptions, "rejectForms" | "formAnswer"> {
    mcp?: boolean;
}

function fixtureMcpServer(projectRoot: string, name: string) {
    const entry = fileURLToPath(
        new URL("../../../../test-support/integration/pi-ai/mcp/fixture-server.ts", import.meta.url),
    );
    return {
        name,
        command: execPath,
        args: bunRunArgs(entry),
        env: [{ name: "RUNWIELD_MCP_FIXTURE_LOG", value: join(projectRoot, `${name}.log`) }],
    };
}

async function withAcpProcess(
    replies: ScriptedReply[],
    run: (fixture: RunningAcpFixture) => Promise<void>,
    { mcp, ...clientOptions }: ScriptedAcpOptions = {},
) {
    await withRuntimeCommandFixture("acp-detach-", async ({ homeDir, projectRoot, settingsPath }) => {
        const bodies: string[] = [];
        const providerId = "acp-http-fixture";
        const http = serveHttp({ hostname: "127.0.0.1", port: 0 }, async (request) => {
            const index = bodies.length;
            bodies.push(await request.text());
            const reply = replies[index];
            if (!reply) return new Response("No reply scripted", { status: 500 });
            const chunk = (delta: JsonRecord, finish: string | null) =>
                `data: ${JSON.stringify({
                    id: `chatcmpl-${index}`,
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "test",
                    choices: [{ index: 0, delta, finish_reason: finish }],
                })}\n\n`;
            const delta: JsonRecord = reply.tool
                ? {
                      role: "assistant",
                      tool_calls: [
                          {
                              index: 0,
                              id: `call-${index}`,
                              type: "function",
                              function: {
                                  name: reply.tool.name,
                                  arguments: JSON.stringify(reply.tool.arguments),
                              },
                          },
                      ],
                  }
                : { role: "assistant", content: reply.text ?? "" };
            const first = chunk(delta, null);
            const rest = `${chunk({}, reply.tool ? "tool_calls" : "stop")}data: [DONE]\n\n`;
            const body = reply.pauseBeforeFinish
                ? new ReadableStream<Uint8Array>({
                      async start(controller) {
                          const bytes = new TextEncoder();
                          controller.enqueue(bytes.encode(first));
                          await reply.pauseBeforeFinish;
                          controller.enqueue(bytes.encode(rest));
                          controller.close();
                      },
                  })
                : first + rest;
            return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
        });
        try {
            const configDir = join(homeDir, ".wld");
            await writeFile(
                join(configDir, "models.json"),
                JSON.stringify({
                    providers: {
                        [providerId]: {
                            api: "openai-completions",
                            baseUrl: `http://127.0.0.1:${http.addr.port}/v1`,
                            apiKey: "fixture-key",
                            models: [
                                {
                                    id: "test",
                                    name: "ACP HTTP Test",
                                    contextWindow: 128000,
                                    maxTokens: 1000,
                                },
                            ],
                        },
                    },
                }),
            );
            await writeFile(settingsPath, JSON.stringify({ defaultProvider: providerId, defaultModel: "test" }));
            await useAcpProcess(projectRoot, { forms: true, ...clientOptions }, async (origin) => {
                const opened = await origin.beforeExit(
                    origin.client.agent.request<NewSessionResponse>("session/new", {
                        cwd: projectRoot,
                        mcpServers: mcp ? [fixtureMcpServer(projectRoot, "owner-tools")] : [],
                    }),
                );
                await run({
                    ...origin,
                    sessionId: opened.sessionId,
                    prompt: (text = "Run the scripted task.") => sendPrompt(origin, opened.sessionId, text),
                    bodies,
                    projectRoot,
                    discover: () => liveSession.discover({ cwd: projectRoot }),
                    startClient: (run, options = {}) => useAcpProcess(projectRoot, options, run),
                });
            });
        } finally {
            await http.shutdown();
        }
    });
}

interface AcpProcessOptions {
    forms?: boolean;
    rejectForms?: boolean;
    formAnswer?: string;
}

interface AcpProcess {
    client: ReturnType<typeof connectAcpClient>;
    initialized: InitializeResponse;
    formId: Promise<string>;
    updates: SessionNotification[];
    disconnect(): void;
    detached: Promise<void>;
    stop(): void;
    kill(): void;
    exited: Promise<number | null>;
    settled(): Promise<void>;
    beforeExit<Result>(work: Promise<Result>): Promise<Result>;
}

async function useAcpProcess(cwd: string, options: AcpProcessOptions, run: (process: AcpProcess) => Promise<void>) {
    const entry = fileURLToPath(new URL("../../cli.ts", import.meta.url));
    const child = spawn(execPath, ["run", entry, "acp"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let diagnostics = "";
    const detached = Promise.withResolvers<void>();
    child.stderr.on("data", (chunk) => {
        diagnostics += String(chunk);
        if (diagnostics.includes("Client disconnected; waiting for active work to settle")) detached.resolve();
    });
    const exited = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
    });
    const stdout = child.stdout[Symbol.asyncIterator]();
    const readable = new ReadableStream<Uint8Array>({
        async pull(controller) {
            const chunk = await stdout.next();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
        },
        async cancel() {
            child.stdout.destroy();
            await stdout.return?.();
        },
    });
    const form = Promise.withResolvers<string>();
    const updates: SessionNotification[] = [];
    const client = connectAcpClient({
        transport: { readable, writable: Writable.toWeb(child.stdin) },
        configure(app) {
            app.onNotification("session/update", ({ params }) => {
                updates.push(params);
            });
            app.onRequest("elicitation/create", async ({ params, signal }) => {
                const details = params._meta?.runwield;
                ok(details && typeof details === "object" && "interactionId" in details);
                ok(typeof details.interactionId === "string");
                form.resolve(details.interactionId);
                if (options.rejectForms) throw new RequestError(-32603, "Form expired");
                if (options.formAnswer) return { action: "accept", content: { answer: options.formAnswer } };
                if (!signal.aborted)
                    await new Promise<void>((resolve) =>
                        signal.addEventListener("abort", () => resolve(), { once: true }),
                    );
                return { action: "cancel" };
            });
        },
    });
    async function beforeExit<Result>(work: Promise<Result>): Promise<Result> {
        const controller = new AbortController();
        try {
            return await Promise.race([
                work,
                exited.then((code) => {
                    throw new Error(`ACP exited early (${code}): ${diagnostics}`);
                }),
                delay(8_000, null, { signal: controller.signal }).then(() => {
                    throw new Error(`ACP timed out: ${diagnostics}`);
                }),
            ]);
        } finally {
            controller.abort();
        }
    }
    try {
        const initialized = await beforeExit(
            client.agent.request<InitializeResponse>("initialize", {
                protocolVersion: 1,
                clientCapabilities: options.forms ? { elicitation: { form: {} } } : {},
            }),
        );
        await run({
            client,
            initialized,
            updates,
            formId: form.promise,
            detached: detached.promise,
            exited,
            beforeExit,
            disconnect: () => child.stdin.end(),
            stop: () => child.kill("SIGTERM"),
            kill: () => child.kill("SIGKILL"),
            async settled() {
                const controller = new AbortController();
                try {
                    equal(
                        await Promise.race([
                            exited,
                            delay(8_000, null, { signal: controller.signal }).then(() => {
                                throw new Error(`ACP did not exit: ${diagnostics}`);
                            }),
                        ]),
                        0,
                        diagnostics,
                    );
                } finally {
                    controller.abort();
                }
            },
        });
    } finally {
        client.close();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        child.stdin.destroy();
        await exited;
    }
}

function sendPrompt(acp: AcpProcess, sessionId: string, text: string) {
    return acp.client.agent.request<{ stopReason: string }>("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
    });
}

interface RunningAcpFixture extends AcpProcess {
    sessionId: string;
    prompt(text?: string): Promise<{ stopReason: string }>;
    bodies: string[];
    projectRoot: string;
    discover(): ReturnType<typeof liveSession.discover>;
    startClient(run: (process: AcpProcess) => Promise<void>, options?: AcpProcessOptions): Promise<void>;
}

test("ACP keeps a pending form's ID after EOF and accepts its answer on the live Session", async () => {
    await withAcpProcess(
        [
            {
                tool: {
                    name: "user_interview",
                    arguments: { question: { type: "text", prompt: "Which name?" } },
                },
            },
            { text: "Interview complete." },
        ],
        async (fixture) => {
            await fixture.beforeExit(fixture.prompt("/agent ideator"));
            void fixture.prompt().catch(() => {});
            const interactionId = await fixture.beforeExit(fixture.formId);
            const [target] = await fixture.discover();
            ok(target);
            fixture.disconnect();
            // Give the host a chance to process EOF before sending the reply from another surface.
            await fixture.beforeExit(delay(150));
            const attachment = await liveSession.attach(target);
            try {
                equal(attachment.snapshot.interactions[0]?.request.id, interactionId);
                equal(fixture.bodies.length, 1, "EOF is not a form answer");
                const answer = await liveSession.command(target, {
                    action: "answer",
                    interactionId,
                    response: { outcome: "text", value: "A detached answer" },
                    inputSurface: "acp",
                });
                equal(answer.ok, true, answer.error ?? "The live Session rejected the form answer.");
                let outcome;
                for await (const update of attachment.updates) {
                    if (update.type === "terminal") outcome = update.outcome;
                }
                equal(outcome?.status, "completed");
            } finally {
                attachment.close();
            }
            await fixture.settled();
            ok(fixture.bodies[1]?.includes("A detached answer"));
        },
    );
});

test("ACP drains a Background Task and a result turn that asks a question after EOF", async () => {
    await withAcpProcess(
        [
            {
                tool: {
                    name: "background_task",
                    arguments: {
                        action: "start",
                        command:
                            "while [ ! -f release-task ]; do sleep 0.05; done; printf 'detached background result'",
                    },
                },
            },
            { text: "Original prompt complete." },
            {
                tool: {
                    name: "user_interview",
                    arguments: {
                        question: { type: "text", prompt: "Interpret the result?" },
                    },
                },
            },
            { text: "Background result received." },
        ],
        async (fixture) => {
            await fixture.beforeExit(fixture.prompt("/agent ideator"));
            equal((await fixture.beforeExit(fixture.prompt())).stopReason, "end_turn");
            fixture.disconnect();
            await fixture.beforeExit(delay(150));
            await writeFile(join(fixture.projectRoot, "release-task"), "");
            await fixture.beforeExit(answerBackgroundQuestion(fixture));
            await fixture.settled();
            ok(fixture.bodies[2]?.includes("detached background result"));
            ok(fixture.bodies[3]?.includes("Result answer"));
        },
    );
});

test("ACP input closure ends recurring schedules before pending work drains and keeps the one-shot result", async () => {
    const release = Promise.withResolvers<void>();
    await withAcpProcess(
        [
            { tool: { name: "background_task", arguments: { action: "timer", seconds: 1, repeat: true } } },
            { tool: { name: "background_task", arguments: { action: "timer", seconds: 3 } } },
            {
                tool: { name: "background_task", arguments: { action: "timer", seconds: 1, repeat: true } },
                pauseBeforeFinish: release.promise,
            },
            { text: "The original work finished during drain." },
            { text: "The one-shot wake arrived during drain." },
        ],
        async (fixture) => {
            try {
                await fixture.beforeExit(fixture.prompt("/agent engineer"));
                const original = fixture.prompt("Start the timers and finish the original work.");
                void original.catch(() => {});
                await fixture.beforeExit(
                    (async () => {
                        for (let attempt = 0; attempt < 500 && fixture.bodies.length < 3; attempt++) await delay(10);
                        equal(fixture.bodies.length, 3, "The Agent did not reach the held timer start");
                    })(),
                );
                // Let one recurring interval elapse while the third model reply is held.
                await fixture.beforeExit(delay(1150));
                fixture.disconnect();
                await fixture.beforeExit(fixture.detached);
                release.resolve();
                await fixture.settled();
                await rejects(original);
                equal(fixture.bodies.length, 5);
                ok(fixture.bodies[3]?.includes("Recurring timers are disabled while the host drains."));
                ok(fixture.bodies[4]?.includes("(one_shot, 3s) fired."));
                ok(!fixture.bodies.some((body) => body.includes("(recurring, 1s) fired.")));
            } finally {
                release.resolve();
            }
        },
    );
});

async function answerBackgroundQuestion(fixture: RunningAcpFixture) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        const [target] = await fixture.discover();
        if (target) {
            const attachment = await liveSession.attach(target);
            const pending = attachment.snapshot.interactions[0]?.request;
            attachment.close();
            if (pending) {
                equal(pending.prompt, "Interpret the result?");
                const result = await liveSession.command(target, {
                    action: "answer",
                    interactionId: pending.id,
                    response: { outcome: "text", value: "Result answer" },
                    inputSurface: "acp",
                });
                equal(result.ok, true, result.error ?? "The background result question was not answered.");
                return;
            }
        }
        await delay(20);
    }
    throw new Error("No question appeared in the background result turn.");
}

test("ACP leaves an expired form available for another presenter while the old connection is open", async () => {
    await withAcpProcess(
        [
            {
                tool: {
                    name: "user_interview",
                    arguments: { question: { type: "text", prompt: "Which name?" } },
                },
            },
            { text: "Interview complete." },
        ],
        async (fixture) => {
            await fixture.beforeExit(fixture.prompt("/agent ideator"));
            const prompt = fixture.prompt();
            void prompt.catch(() => {});
            const interactionId = await fixture.beforeExit(fixture.formId);
            // Let the rejected elicitation response reach the owner before another surface answers.
            await fixture.beforeExit(delay(150));
            const [target] = await fixture.discover();
            ok(target, "An expired form must not end the operation.");
            const attachment = await liveSession.attach(target);
            try {
                equal(attachment.snapshot.interactions[0]?.request.id, interactionId);
                ok(
                    (
                        await liveSession.command(target, {
                            action: "answer",
                            interactionId,
                            response: { outcome: "text", value: "Answer after an error" },
                            inputSurface: "acp",
                        })
                    ).ok,
                );
                equal((await fixture.beforeExit(prompt)).stopReason, "end_turn");
                ok(fixture.bodies[1]?.includes("Answer after an error"));
            } finally {
                attachment.close();
            }
            fixture.disconnect();
            await fixture.settled();
        },
        { rejectForms: true },
    );
});

test(
    "SIGTERM still stops an ACP operation waiting for an answer after EOF",
    { skip: platform === "win32" },
    async () => {
        await withAcpProcess(
            [
                {
                    tool: {
                        name: "user_interview",
                        arguments: { question: { type: "text", prompt: "Which name?" } },
                    },
                },
                { text: "Interview canceled." },
            ],
            async (fixture) => {
                await fixture.beforeExit(fixture.prompt("/agent ideator"));
                void fixture.prompt().catch(() => {});
                const interactionId = await fixture.beforeExit(fixture.formId);
                fixture.disconnect();
                await fixture.beforeExit(delay(150));
                const [target] = await fixture.discover();
                ok(target);
                const attachment = await liveSession.attach(target);
                equal(attachment.snapshot.interactions[0]?.request.id, interactionId);
                attachment.close();
                fixture.stop();
                await fixture.settled();
                equal((await fixture.discover()).length, 0);
            },
        );
    },
);

const askName: ScriptedReply = {
    tool: {
        name: "user_interview",
        arguments: { question: { type: "text", prompt: "Which name?" } },
    },
};

function textUpdates(acp: AcpProcess, sessionId: string) {
    return acp.updates
        .flatMap(({ sessionId: target, update }) =>
            target === sessionId && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
                ? [update.content.text]
                : [],
        )
        .join("");
}

async function waitForUpdate(acp: AcpProcess, sessionId: string, text: string) {
    const deadline = Date.now() + 5_000;
    while (!textUpdates(acp, sessionId).includes(text)) {
        if (Date.now() >= deadline)
            throw new Error(`Missing '${text}' in updates for ${sessionId}: ${textUpdates(acp, sessionId)}`);
        await delay(10);
    }
}

function listSessions(acp: AcpProcess, cwd: string) {
    return acp.client.agent.request<ListSessionsResponse>("session/list", { cwd });
}

function sessionMetadata(value: Pick<NewSessionResponse, "_meta">) {
    const metadata = value._meta?.runwield;
    ok(metadata && typeof metadata === "object");
    return metadata as JsonRecord;
}

test("a second ACP CLI answers the original question after real EOF and sees the outcome without replay", async () => {
    await withAcpProcess(
        [
            { text: "Saved opening response." },
            { tool: { name: "mcp__owner_tools__fixture_echo", arguments: { marker: "run-once-before-EOF" } } },
            askName,
            { text: "Interview complete." },
        ],
        async (origin) => {
            await origin.beforeExit(origin.prompt("/agent ideator"));
            await origin.beforeExit(origin.prompt("Opening message"));
            const oldPrompt = origin.prompt("Model request that must run once");
            void oldPrompt.catch(() => {});
            await origin.beforeExit(origin.formId);
            const toolLog = join(origin.projectRoot, "owner-tools.log");
            const effect = '"marker":"run-once-before-EOF"';
            const effects = async () => (await readFile(toolLog, "utf8")).split(effect).length - 1;
            equal(await effects(), 1, "the original execution must call the fixture tool");
            origin.disconnect();
            await origin.beforeExit(origin.detached);
            await origin.startClient(async (second) => {
                deepEqual(second.initialized.agentCapabilities?.sessionCapabilities?.list, {});
                deepEqual(second.initialized.agentCapabilities?.sessionCapabilities?.resume, {});
                const list = await listSessions(second, origin.projectRoot);
                const [live] = list.sessions.filter((row) => sessionMetadata(row).kind === "live");
                const [saved] = list.sessions.filter((row) => sessionMetadata(row).kind === "saved");
                ok(live && saved, JSON.stringify(list));
                notEqual(live.sessionId, saved.sessionId);
                equal(sessionMetadata(live).persistedSessionId, saved.sessionId);
                const params = { cwd: live.cwd, sessionId: live.sessionId };
                const attached = await second.client.agent.request<ResumeSessionResponse>("session/resume", params);
                equal(sessionMetadata(attached).operationId, sessionMetadata(live).operationId);
                equal(sessionMetadata(attached).runtimeSessionId, sessionMetadata(live).runtimeSessionId);
                equal(sessionMetadata(attached).activeAgent, "ideator");
                equal(sessionMetadata(attached).settingsReadOnly, true);
                ok(JSON.stringify(sessionMetadata(attached).mcpTools).includes("fixture_echo"));
                await rejects(
                    second.client.agent.request("session/resume", {
                        ...params,
                        mcpServers: [fixtureMcpServer(origin.projectRoot, "refused-tools")],
                    }),
                    (error) => error instanceof RequestError && error.code === -32602,
                );
                await rejects(readFile(join(origin.projectRoot, "refused-tools.log")), { code: "ENOENT" });
                equal(
                    attached.configOptions?.find((option) => option.id === "model")?.currentValue,
                    "acp-http-fixture/test",
                );
                await rejects(
                    second.client.agent.request("session/set_config_option", {
                        sessionId: live.sessionId,
                        configId: "model",
                        value: "acp-http-fixture/test",
                    }),
                    (error) => error instanceof RequestError && error.code === -32002,
                );
                await waitForUpdate(second, live.sessionId, "Which name?");
                await second.client.agent.request("session/resume", params);
                equal(
                    textUpdates(second, live.sessionId).split("Which name?").length,
                    2,
                    "the repeated ID must address the same attachment",
                );
                equal(textUpdates(second, live.sessionId).includes("Saved opening response."), false);
                equal(origin.bodies.length, 3, "reattachment must not start another model request");
                await origin.startClient(async (observer) => {
                    await observer.client.agent.request("session/resume", params);
                    await waitForUpdate(observer, live.sessionId, "Which name?");
                    observer.disconnect();
                    await observer.settled();
                });
                equal((await sendPrompt(second, live.sessionId, "Only through the new client")).stopReason, "end_turn");
                const text = textUpdates(second, live.sessionId);
                ok(text.includes("Interview complete."), text);
                ok(text.indexOf("Live operation completed.") > text.indexOf("Interview complete."), text);
                equal(origin.bodies.length, 4);
                equal(await effects(), 1, "reattachment must not rerun the fixture tool");
                ok(origin.bodies[3]?.includes("Only through the new client"));
                await origin.settled();
                await rejects(oldPrompt, "the disconnected original request must not receive a result");
                await rejects(
                    second.client.agent.request("session/resume", params),
                    (error) => error instanceof RequestError && error.code === -32001,
                );
            });
        },
        { mcp: true },
    );
});

test("ACP separates two live executions and independent saved bindings; archive only hides saved history", async () => {
    const questions = ["First execution question?", "Second execution question?"];
    const replies = questions.map((prompt): ScriptedReply => ({
        tool: { name: "user_interview", arguments: { question: { type: "text", prompt } } },
    }));
    await withAcpProcess([{ text: "Saved history marker." }, ...replies], async (origin) => {
        await origin.beforeExit(origin.prompt("/agent ideator"));
        await origin.beforeExit(origin.prompt("Saved opening"));
        const {
            sessions: [saved],
        } = await listSessions(origin, origin.projectRoot);
        ok(saved);
        const independent = (acp: AcpProcess, mcpName?: string) =>
            acp.client.agent.request<NewSessionResponse>("session/new", {
                cwd: origin.projectRoot,
                mcpServers: mcpName ? [fixtureMcpServer(origin.projectRoot, mcpName)] : [],
                _meta: { runwield: { persistedSessionId: saved.sessionId } },
            });
        const secondOwner = await independent(origin);
        notEqual(secondOwner.sessionId, origin.sessionId);
        void origin.prompt("First execution").catch(() => {});
        await origin.beforeExit(origin.formId);
        void sendPrompt(origin, secondOwner.sessionId, "Second execution").catch(() => {});
        const deadline = Date.now() + 5_000;
        while ((await origin.discover()).length !== 2 || origin.bodies.length < 3) {
            if (Date.now() >= deadline) throw new Error("The independent contexts did not start two operations.");
            await delay(10);
        }
        origin.disconnect();
        await origin.beforeExit(origin.detached);
        await origin.startClient(async (second) => {
            const rows = await listSessions(second, origin.projectRoot);
            const liveRows = rows.sessions.filter((row) => sessionMetadata(row).kind === "live");
            equal(liveRows.length, 2, JSON.stringify(rows));
            deepEqual(
                liveRows.map((row) => sessionMetadata(row).persistedSessionId),
                [saved.sessionId, saved.sessionId],
            );
            notEqual(sessionMetadata(liveRows[0]).runtimeSessionId, sessionMetadata(liveRows[1]).runtimeSessionId);
            // Each target must show only its own question, even though both share a saved Session ID.
            const secondOwnerRuntime = sessionMetadata(secondOwner).runtimeSessionId;
            for (const row of liveRows) {
                const questionIndex = sessionMetadata(row).runtimeSessionId === secondOwnerRuntime ? 1 : 0;
                await rejects(
                    second.client.agent.request("session/resume", {
                        sessionId: row.sessionId,
                        cwd: join(row.cwd, "wrong"),
                    }),
                    (error) => error instanceof RequestError && error.code === -32001,
                );
                await second.client.agent.request("session/load", {
                    sessionId: row.sessionId,
                    cwd: row.cwd,
                    mcpServers: [],
                });
                await waitForUpdate(second, row.sessionId, questions[questionIndex]);
                equal(textUpdates(second, row.sessionId).includes(questions[1 - questionIndex]), false);
                equal(textUpdates(second, row.sessionId).includes("Saved history marker."), false);
            }
            const savedParams = { sessionId: saved.sessionId, cwd: saved.cwd, mcpServers: [] };
            const resumed = await second.client.agent.request<ResumeSessionResponse>("session/resume", savedParams);
            equal(textUpdates(second, saved.sessionId), "");
            const loaded = await second.client.agent.request<ResumeSessionResponse>("session/load", savedParams);
            equal(sessionMetadata(loaded).runtimeSessionId, sessionMetadata(resumed).runtimeSessionId);
            ok(textUpdates(second, saved.sessionId).includes("Saved history marker."));
            const a = await independent(second, "independent-a");
            const b = await independent(second, "independent-b");
            for (const name of ["independent-a", "independent-b"]) {
                ok(
                    (await readFile(join(origin.projectRoot, `${name}.log`), "utf8")).includes(
                        '"event":"initializing"',
                    ),
                );
            }
            notEqual(a.sessionId, b.sessionId);
            notEqual(sessionMetadata(a).runtimeSessionId, sessionMetadata(b).runtimeSessionId);
            await second.client.agent.request("session/close", { sessionId: a.sessionId });
            await second.client.agent.request("session/resume", { ...savedParams, sessionId: b.sessionId });
            await second.client.agent.request("session/delete", { sessionId: b.sessionId });
            const afterArchive = await listSessions(second, origin.projectRoot);
            deepEqual(
                afterArchive.sessions.map(({ sessionId }) => sessionId).sort(),
                liveRows.map(({ sessionId }) => sessionId).sort(),
            );
            await second.client.agent.request("session/resume", { ...savedParams, sessionId: b.sessionId });
            // A saved ID or a stale live ID cannot stop either live execution.
            await second.client.agent.notify("session/cancel", { sessionId: saved.sessionId });
            await rejects(
                second.client.agent.request("session/close", { sessionId: `${liveRows[0].sessionId}-wrong` }),
                (error) => error instanceof RequestError && error.code === -32001,
            );
            equal((await origin.discover()).length, 2);
            await second.client.agent.notify("session/cancel", { sessionId: liveRows[0].sessionId });
            await waitForUpdate(second, liveRows[0].sessionId, "Live operation canceled.");
            const remaining = await listSessions(second, origin.projectRoot);
            deepEqual(
                remaining.sessions.map(({ sessionId }) => sessionId),
                [liveRows[1].sessionId],
            );
            await second.client.agent.request("session/close", { sessionId: liveRows[1].sessionId });
            ok(textUpdates(second, liveRows[1].sessionId).includes("Live operation canceled."));
            await origin.settled();
            equal(origin.bodies.length, 3, "opening, replaying, and archiving must not call the model");
        });
    });
});

test("an old live ID returns unavailable after the owner dies; saved history remains loadable", async () => {
    await withAcpProcess([{ text: "Earlier saved reply." }, askName], async (origin) => {
        await origin.beforeExit(origin.prompt("/agent ideator"));
        await origin.beforeExit(origin.prompt("Earlier saved prompt"));
        void origin.prompt("Interrupted").catch(() => {});
        await origin.beforeExit(origin.formId);
        await origin.startClient(async (second) => {
            const list = await listSessions(second, origin.projectRoot);
            const live = list.sessions.find((row) => sessionMetadata(row).kind === "live");
            const saved = list.sessions.find((row) => sessionMetadata(row).kind === "saved");
            ok(live && saved, JSON.stringify(list));
            origin.kill();
            await origin.exited;
            for (const method of ["session/resume", "session/load"]) {
                await rejects(
                    second.client.agent.request(method, { sessionId: live.sessionId, cwd: live.cwd, mcpServers: [] }),
                    (error) =>
                        error instanceof RequestError &&
                        error.code === -32001 &&
                        /no longer available/.test(error.message),
                );
            }
            await second.client.agent.request("session/load", {
                sessionId: saved.sessionId,
                cwd: saved.cwd,
                mcpServers: [],
            });
            ok(textUpdates(second, saved.sessionId).includes("Earlier saved reply."));
            equal(origin.bodies.length, 2);
        });
    });
});

test("prompting a live binding steers its existing model turn", async () => {
    const release = Promise.withResolvers<void>();
    try {
        await withAcpProcess(
            [{ text: "Model is working.", pauseBeforeFinish: release.promise }, { text: "Steered reply." }],
            async (origin) => {
                const original = origin.prompt("Original turn");
                void original.catch(() => {});
                await waitForUpdate(origin, origin.sessionId, "Model is working.");
                origin.disconnect();
                await origin.beforeExit(origin.detached);
                await origin.startClient(async (second) => {
                    const list = await listSessions(second, origin.projectRoot);
                    const live = list.sessions.find((row) => sessionMetadata(row).kind === "live");
                    ok(live);
                    await second.client.agent.request("session/resume", { sessionId: live.sessionId, cwd: live.cwd });
                    equal(
                        (await sendPrompt(second, live.sessionId, "Steer without starting a new turn")).stopReason,
                        "end_turn",
                    );
                    equal(origin.bodies.length, 1);
                    release.resolve();
                    await waitForUpdate(second, live.sessionId, "Live operation completed.");
                    ok(textUpdates(second, live.sessionId).includes("Steered reply."));
                    equal(origin.bodies.length, 2);
                    ok(origin.bodies[1]?.includes("Steer without starting a new turn"));
                    await origin.settled();
                    await rejects(original);
                });
            },
        );
    } finally {
        release.resolve();
    }
});

test("reattachment presents the pending interaction as a form when the new client supports forms", async () => {
    await withAcpProcess([askName, { text: "Form answer received." }], async (origin) => {
        await origin.beforeExit(origin.prompt("/agent ideator"));
        const original = origin.prompt("Ask a question");
        void original.catch(() => {});
        const originalQuestion = await origin.beforeExit(origin.formId);
        origin.disconnect();
        await origin.beforeExit(origin.detached);
        await origin.startClient(
            async (second) => {
                const list = await listSessions(second, origin.projectRoot);
                const live = list.sessions.find((row) => sessionMetadata(row).kind === "live");
                ok(live);
                await second.client.agent.request("session/resume", { sessionId: live.sessionId, cwd: live.cwd });
                equal(await second.beforeExit(second.formId), originalQuestion);
                await waitForUpdate(second, live.sessionId, "Live operation completed.");
                ok(textUpdates(second, live.sessionId).includes("Form answer received."));
                equal(textUpdates(second, live.sessionId).includes("Write your answer."), false);
                ok(origin.bodies[1]?.includes("A form answer after EOF"));
                await origin.settled();
                await rejects(original);
            },
            { forms: true, formAnswer: "A form answer after EOF" },
        );
    });
});

async function browserLink(acp: AcpProcess, sessionId: string, kind: "review" | "question") {
    const prefix = `Open this RunWield ${kind} to continue: `;
    await waitForUpdate(acp, sessionId, prefix);
    const update = acp.updates.find(
        ({ sessionId: target, update }) =>
            target === sessionId &&
            update.sessionUpdate === "agent_message_chunk" &&
            update.content.type === "text" &&
            update.content.text.startsWith(prefix),
    )?.update;
    const metadata = update?._meta?.runwield;
    ok(metadata && typeof metadata === "object" && "interactionId" in metadata);
    const { interactionId } = metadata;
    const record = metadata as JsonRecord;
    const url = kind === "review" ? record.reviewUrl : record.questionUrl;
    ok(typeof url === "string" && typeof interactionId === "string");
    return { url: new URL(url), interactionId };
}

test("an attached ACP CLI keeps its pending Plan review link after the owner client sends EOF", async () => {
    const planName = "acp-reattach-review";
    const history = "Saved planning reply that must not replay.";
    const argumentsForReview = { id: "", mode: "review" };
    await withAcpProcess(
        [{ text: history }, { tool: { name: "write_plan", arguments: argumentsForReview } }],
        async (origin) => {
            const { plans } = openPlanStore(await projects.open(origin.projectRoot));
            const plan = await plans.write({
                name: planName,
                body: "# ACP reattachment review\n\nReview this Plan.\n",
                settings: { summary: "Review the ACP reattachment Plan" },
            });
            argumentsForReview.id = plan.id;
            await origin.beforeExit(origin.prompt("/agent planner"));
            equal((await origin.beforeExit(origin.prompt("Start planning"))).stopReason, "end_turn");
            ok(textUpdates(origin, origin.sessionId).includes(history));
            const original = origin.prompt("Present the Plan for review");
            void original.catch(() => {});
            const old = await origin.beforeExit(browserLink(origin, origin.sessionId, "review"));
            const originalPage = await origin.beforeExit(readReviewPagePayload(old.url));
            await origin.startClient(async (second) => {
                const list = await listSessions(second, origin.projectRoot);
                const live = list.sessions.find((row) => sessionMetadata(row).kind === "live");
                ok(live);
                await second.client.agent.request("session/resume", { sessionId: live.sessionId, cwd: live.cwd });
                const review = await second.beforeExit(browserLink(second, live.sessionId, "review"));
                equal(review.interactionId, old.interactionId);
                origin.disconnect();
                await origin.beforeExit(origin.detached);
                const { plan, reviewRevision, documentRevision } = await second.beforeExit(
                    readReviewPagePayload(review.url),
                );
                notEqual(review.url.href, old.url.href);
                ok(plan.includes("Review this Plan."));
                ok(documentRevision);
                equal(documentRevision, originalPage.documentRevision);
                const before = textUpdates(second, live.sessionId).length;
                equal((await sendPrompt(second, live.sessionId, "/plan-review")).stopReason, "end_turn");
                ok(textUpdates(second, live.sessionId).slice(before).includes(review.url.href));
                equal(origin.bodies.length, 2, "reattachment must not call the model");

                const token = review.url.searchParams.get("token");
                ok(token);
                const response = await fetch(new URL(`/api/review/decision${review.url.search}`, review.url), {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-runwield-review-token": token },
                    body: JSON.stringify({
                        approved: true,
                        approvalAction: "later",
                        reviewRevision,
                        documentRevision,
                    }),
                    signal: AbortSignal.timeout(5_000),
                });
                equal(response.status, 200, await response.text());
                await second.beforeExit(waitForUpdate(second, live.sessionId, "Live operation completed."));
                const resolutions = second.updates.flatMap(({ sessionId, update }) => {
                    if (sessionId !== live.sessionId) return [];
                    const meta = update._meta?.runwield as JsonRecord | undefined;
                    return meta?.type === "interaction_resolved" ? [[meta.interactionId, meta.outcome]] : [];
                });
                deepEqual(resolutions, [[review.interactionId, "accepted"]]);
                equal((await plans.get(planName)).state.status, "approved");
                equal(textUpdates(second, live.sessionId).includes(history), false);
                await origin.settled();
                await rejects(original);
                equal(origin.bodies.length, 2, "approval for later must finish without replaying the Plan turn");
            });
        },
    );
});

test("a second ACP CLI accepts the same pending Artifact Review with an empty browser answer after EOF", async () => {
    const path = "docs/adr/acp-reattach-artifact.md";
    const artifactText = "Keep the artifact after a detached review.";
    const history = "Earlier discussion before Artifact Review.";
    await withAcpProcess(
        [
            { text: history },
            { tool: { name: "artifact_written", arguments: { path, kind: "adr" } } },
            { text: "Artifact registration finished." },
        ],
        async (origin) => {
            await mkdir(join(origin.projectRoot, "docs/adr"), { recursive: true });
            await writeFile(join(origin.projectRoot, path), `# ACP Artifact Review\n\n${artifactText}\n`);
            await origin.beforeExit(origin.prompt("/agent ideator"));
            equal((await origin.beforeExit(origin.prompt("Discuss the artifact"))).stopReason, "end_turn");
            ok(textUpdates(origin, origin.sessionId).includes(history));
            const original = origin.prompt("Register the Artifact and open review");
            void original.catch(() => {});
            const old = await origin.beforeExit(browserLink(origin, origin.sessionId, "question"));
            origin.disconnect();
            await origin.beforeExit(origin.detached);
            await origin.startClient(
                async (second) => {
                    const list = await listSessions(second, origin.projectRoot);
                    const live = list.sessions.find((row) => sessionMetadata(row).kind === "live");
                    ok(live);
                    await second.client.agent.request("session/resume", { sessionId: live.sessionId, cwd: live.cwd });
                    const review = await second.beforeExit(browserLink(second, live.sessionId, "review"));
                    const question = await second.beforeExit(browserLink(second, live.sessionId, "question"));
                    equal(review.interactionId, old.interactionId);
                    equal(question.interactionId, old.interactionId);
                    notEqual(question.url.href, old.url.href);
                    const page = await second.beforeExit(readReviewPagePayload(review.url));
                    ok(page.plan.includes(artifactText));
                    const form = await fetch(question.url, { signal: AbortSignal.timeout(5_000) });
                    const html = await form.text();
                    equal(form.status, 200, html);
                    ok(html.includes("Feedback (leave empty to accept)"));
                    equal(origin.bodies.length, 2, "reattachment must not call the model");

                    const answer = await fetch(
                        new URL(`/api/session-question/answer${question.url.search}`, question.url),
                        {
                            method: "POST",
                            headers: { origin: question.url.origin },
                            body: new URLSearchParams({ answer: "" }),
                            signal: AbortSignal.timeout(5_000),
                        },
                    );
                    equal(answer.status, 200, await answer.text());
                    await second.beforeExit(waitForUpdate(second, live.sessionId, "Live operation completed."));
                    const text = textUpdates(second, live.sessionId);
                    ok(text.includes("Artifact registration finished."), text);
                    equal(text.includes(history), false);
                    await origin.settled();
                    await rejects(original);
                    equal(origin.bodies.length, 3, "only the original tool result may resume the model");
                    ok(origin.bodies[2]?.includes(`Reviewed and kept adr artifact: ${path}`));
                },
                { forms: true },
            );
        },
        { formAnswer: "review_now" },
    );
});
