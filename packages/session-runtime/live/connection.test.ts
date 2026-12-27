import { deepStrictEqual as assertEquals, ok, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, readFile, readdir, writeFile } from "node:fs/promises";
import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import { Agent, request } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, execPath, platform } from "node:process";
import { mock, test } from "node:test";
import { getHomeDir } from "@runwield/resources/home";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { defineCommittedGitFixture } from "../../../test-support/git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../../test-support/process-global-lock.ts";
import type { RuntimeAttentionRequestedEvent, RuntimeQueuedMessage } from "../events.ts";
import { openLocalFileSessionStore } from "../persistence.ts";
import { createInteractiveSessionRuntime } from "../services.ts";
import { liveSession, LiveSessionUnavailableError, type LiveSessionTarget, type LiveSessionUpdate } from "./host.ts";
import { liveSocketPath } from "./descriptor.ts";

const repository = defineCommittedGitFixture();

type RuntimeFixture = {
    runtime: ReturnType<typeof createInteractiveSessionRuntime>;
    fauxProvider: ReturnType<typeof registerFauxProvider>;
    store: ReturnType<typeof openLocalFileSessionStore>;
    root: string;
};

async function withLiveRuntime(run: (fixture: RuntimeFixture) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await mkdtemp(join(tmpdir(), "live-session-contract-"));
        env.HOME = home;
        const api = "live-test-faux";
        const provider = "live-test-provider";
        const model = { id: "live-test-model", name: "Live Session Test Model", input: ["text", "image"] as const };
        const fauxProvider = registerFauxProvider({
            api,
            provider,
            tokensPerSecond: 0,
            models: [{ ...model, input: [...model.input] }],
        });
        try {
            const settings = join(home, ".wld");
            await mkdir(settings, { recursive: true });
            await Promise.all([
                writeFile(
                    join(settings, "settings.json"),
                    JSON.stringify({ defaultProvider: provider, defaultModel: model.id }),
                ),
                writeFile(
                    join(settings, "auth.json"),
                    JSON.stringify({ [provider]: { type: "api_key", key: "fixture" } }),
                ),
                writeFile(
                    join(settings, "models.json"),
                    JSON.stringify({
                        providers: {
                            [provider]: {
                                name: "Live Session Test Provider",
                                baseUrl: "http://127.0.0.1:0",
                                apiKey: "fixture",
                                api,
                                models: [{ ...model, api, reasoning: false, contextWindow: 128000, maxTokens: 4096 }],
                            },
                        },
                    }),
                ),
            ]);
            const root = await repository.checkout();
            try {
                const store = openLocalFileSessionStore();
                const runtime = createInteractiveSessionRuntime({
                    sessionStore: store,
                    ownerProcessKind: "test",
                    ownerInstanceId: "live-contract-owner",
                });
                try {
                    await run({ runtime, fauxProvider, root, store });
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                }
            } finally {
                await rm(root, { recursive: true, force: true });
            }
        } finally {
            fauxProvider.unregister?.();
            if (previousHome === undefined) delete env.HOME;
            else env.HOME = previousHome;
            await rm(home, { recursive: true, force: true });
        }
    });
}

type LiveTurn = {
    target: LiveSessionTarget;
    queued: () => RuntimeQueuedMessage[];
    finish: () => Promise<void>;
    transcript: () => Promise<string>;
    reopen: () => Promise<{ ok: boolean }>;
    shell: (command: string) => Promise<{ ok: boolean }>;
    onTurnEnd: (observe: (transcriptPath: string) => void) => () => void;
};

async function withLiveTurn(run: (live: LiveTurn) => Promise<void>) {
    await withLiveRuntime(async ({ runtime, fauxProvider, root, store }) => {
        const responseReady = Promise.withResolvers<void>();
        const modelStarted = Promise.withResolvers<void>();
        const response = () => fauxAssistantMessage(fauxText("The live turn completed."));
        fauxProvider.setResponses([
            async () => {
                modelStarted.resolve();
                await responseReady.promise;
                return response();
            },
            response,
        ]);
        const created = await runtime.createSession({ cwd: root, deferPersistenceUntilFirstMessage: true });
        const turn = runtime.promptUserTurn(created.sessionId, {
            initialRequest: "Start a live turn",
            agentName: "ideator",
            inputSurface: "workspace",
        });
        const finish = async () => {
            responseReady.resolve();
            await turn;
        };
        try {
            await whileTurnRuns(modelStarted.promise, turn);
            const managed = runtime.getSessionSnapshot(created.sessionId)?.managed;
            ok(managed);
            const found = await liveSession.discover({ runwieldSessionId: managed.runwieldSessionId });
            assertEquals(found.length, 1);
            const [target] = found;
            assertEquals(target.projectId, managed.projectId);
            assertEquals(target.runtimeSessionId, created.sessionId);
            assertEquals(target.cwd, root);
            assertEquals(target.wireVersion, 1);
            const segment = store.getCurrentSessionSegment(managed.runwieldSessionId);
            ok(segment);
            await run({
                target,
                queued: () => runtime.getQueuedMessages(created.sessionId),
                finish,
                transcript: () => readFile(segment.transcriptPath, "utf8"),
                shell: (command) => runtime.runLocalShellCommand(created.sessionId, { command, persist: false }),
                onTurnEnd: (observe) =>
                    runtime.subscribeSessionEvents(created.sessionId, (event) => {
                        if (event.type === "turn_end") observe(segment.transcriptPath);
                    }),
                reopen: async () => {
                    const opened = await runtime.resumeSession({ cwd: root, sessionId: managed.runwieldSessionId });
                    return await runtime.promptUserTurn(opened.sessionId, {
                        initialRequest: "Start independent work",
                        agentName: "ideator",
                    });
                },
            });
        } finally {
            responseReady.resolve();
            await Promise.allSettled([turn]);
        }
    });
}

async function whileTurnRuns<T>(ready: Promise<T>, turn: Promise<{ ok: boolean }>): Promise<T> {
    return await Promise.race([
        ready,
        turn.then((result) => {
            throw new Error(`Turn settled before the fixture was ready: ${JSON.stringify(result)}`);
        }),
    ]);
}

async function collectUpdates(updates: AsyncIterable<LiveSessionUpdate>) {
    const collected: LiveSessionUpdate[] = [];
    for await (const update of updates) collected.push(update);
    return collected;
}

test("a retry after five elapsed minutes queues text and its attachment only once in the real runtime", async () => {
    await withLiveTurn(async (live) => {
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
        try {
            const images = [
                {
                    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                    mimeType: "image/png",
                },
            ];
            const command = {
                action: "steer" as const,
                requestId: "retry-1",
                text: "change direction",
                images,
                inputSurface: "workspace" as const,
            };
            const first = await liveSession.command(live.target, command);
            mock.timers.tick(5 * 60 * 1000 + 1);
            const second = await liveSession.command(live.target, command);
            assertEquals(first.ok, true);
            assertEquals(first.queued, true);
            assertEquals(second, first);
            const queued = live.queued();
            assertEquals(
                queued.map(({ text, images, inputSurface }) => ({ text, images, inputSurface })),
                [{ text: "change direction", images, inputSurface: "workspace" }],
            );
            const changedImages = [{ ...images[0], mimeType: "image/jpeg" }];
            for (const changed of [
                { ...command, text: "different message" },
                { ...command, images: changedImages },
                { ...command, inputSurface: "tui" as const },
            ]) {
                await rejects(liveSession.command(live.target, changed), /This message ID was already used/);
                assertEquals(live.queued(), queued);
            }
            assertEquals(await liveSession.command(live.target, command), first);
            assertEquals(live.queued(), queued);
        } finally {
            mock.timers.reset();
        }
    });
});

test("settling a live turn releases an idle HTTP keep-alive client", async () => {
    await withLiveTurn(async (live) => {
        const agent = new Agent({ keepAlive: true });
        const path = liveSocketPath(live.target.runwieldSessionId, live.target.operationId);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const closed = Promise.withResolvers<void>();
            const socket = await new Promise<Socket>((resolve, reject) => {
                const req = request({ socketPath: path, path: "/", agent }, (response) => {
                    const client = response.socket;
                    if (!client) return reject(new Error("The live response has no client socket"));
                    client.once("close", () => closed.resolve());
                    response.once("end", () => resolve(client));
                    response.once("error", reject);
                    response.resume();
                });
                req.once("error", reject);
                req.end();
            });
            assertEquals(socket.destroyed, false);
            await Promise.race([
                Promise.all([live.finish(), closed.promise]),
                new Promise<void>((_resolve, reject) => {
                    timer = setTimeout(
                        () => reject(new Error("The idle client socket stayed open after settlement")),
                        1000,
                    );
                }),
            ]);
            assertEquals(socket.destroyed, true);
        } finally {
            clearTimeout(timer);
            agent.destroy();
        }
    });
});

test("native transport snapshots the active turn and streams attention through settlement", async () => {
    await withLiveTurn(async (live) => {
        if (platform !== "win32") {
            const socket = await stat(liveSocketPath(live.target.runwieldSessionId, live.target.operationId));
            assertEquals(socket.isSocket(), true);
            assertEquals(socket.mode & 0o777, 0o600);
        }
        const snapshot = await liveSession.read(live.target.runwieldSessionId, live.target.operationId);
        assertEquals(snapshot.operationId, live.target.operationId);
        assertEquals(snapshot.interaction, null);
        assertEquals(snapshot.sessionInfo?.activeAgent, "ideator");
        assertEquals(snapshot.queuedMessages, []);
        await rejects(liveSession.read("different-session", live.target.operationId));

        const events: RuntimeAttentionRequestedEvent[] = [];
        const eventReceived = Promise.withResolvers<void>();
        const unsubscribe = await liveSession.subscribeAttention(
            live.target.runwieldSessionId,
            live.target.operationId,
            (event) => {
                events.push(event);
                eventReceived.resolve();
            },
        );
        try {
            await live.finish();
            await eventReceived.promise;
            assertEquals(
                events.map(({ reason }) => reason),
                ["agentStopped"],
            );
            await rejects(liveSession.read(live.target.runwieldSessionId, live.target.operationId));
        } finally {
            unsubscribe();
        }
    });
});

test("attach sends current state and future events to each subscriber and reports the outcome after saving", async () => {
    await withLiveTurn(async (live) => {
        const first = await liveSession.attach(live.target);
        const second = await liveSession.attach(live.target);
        const detached = await liveSession.attach(live.target);
        detached.close();
        try {
            assertEquals(first.snapshot, second.snapshot);
            assertEquals(first.snapshot.target, live.target);
            assertEquals(first.snapshot.busy, true);
            assertEquals(first.snapshot.queuedMessages, []);
            ok(first.snapshot.activeTurnId);
            const wrongTarget = { ...live.target, projectId: "other-project" };
            await rejects(liveSession.attach(wrongTarget), LiveSessionUnavailableError);
            await rejects(liveSession.command(wrongTarget, { action: "stop" }), LiveSessionUnavailableError);
            const verify = async (updates: AsyncIterable<LiveSessionUpdate>) => {
                const seen = await collectUpdates(updates);
                const events = seen.flatMap((item) => (item.type === "event" ? [item.event] : []));
                // The initial request was already sent when the subscriber joined.
                assertEquals(
                    events.some((event) => event.type === "user_message" || event.type === "turn_start"),
                    false,
                );
                ok(events.some((event) => event.type === "assistant_text_delta"));
                ok(events.some((event) => event.type === "turn_end"));
                assertEquals(seen.at(-1), { type: "terminal", outcome: { status: "completed" } });
                ok((await live.transcript()).includes("The live turn completed."));
                return seen;
            };
            const [left, right] = await Promise.all([verify(first.updates), verify(second.updates), live.finish()]);
            assertEquals(left, right);
            assertEquals(await liveSession.discover({ runwieldSessionId: live.target.runwieldSessionId }), []);
            await rejects(liveSession.command(live.target, { action: "stop" }), LiveSessionUnavailableError);
        } finally {
            first.close();
            second.close();
        }
    });
});

test("overlapping executions on one saved Session keep separate questions and Stop targets only its operation", async () => {
    await withLiveRuntime(async ({ runtime, fauxProvider, root }) => {
        const ask = (prompt: string) =>
            fauxAssistantMessage(
                fauxToolCall("user_interview", {
                    question: { type: "text", prompt },
                }),
            );
        const secondMayAsk = Promise.withResolvers<void>();
        fauxProvider.setResponses([
            () =>
                fauxAssistantMessage([
                    fauxText("Text before attachment."),
                    fauxToolCall("user_interview", {
                        question: { type: "text", prompt: "Question for the first execution" },
                    }),
                ]),
            async () => {
                await secondMayAsk.promise;
                return ask("Question for the second execution");
            },
            () => fauxAssistantMessage(fauxText("Thanks for the second answer.")),
        ]);
        const present = (sessionId: string) => {
            const asked = Promise.withResolvers<string>();
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: () => true,
                requestInteraction(request) {
                    ok(request.id);
                    asked.resolve(request.id);
                    return new Promise(() => {});
                },
            });
            return asked.promise;
        };
        const first = await runtime.createSession({ cwd: root });
        const firstAsked = present(first.sessionId);
        const firstTurn = runtime.promptUserTurn(first.sessionId, {
            initialRequest: "First run",
            agentName: "ideator",
        });
        const firstQuestion = await whileTurnRuns(firstAsked, firstTurn);
        const saved = runtime.getSessionSnapshot(first.sessionId)?.managed;
        ok(saved);
        const firstTarget = (await liveSession.discover({ runtimeSessionId: first.sessionId }))[0];
        const second = await runtime.resumeSession({ cwd: root, sessionId: saved.runwieldSessionId });
        const secondAsked = present(second.sessionId);
        const secondStarted = Promise.withResolvers<void>();
        const secondEvents = runtime.subscribeSessionEvents(second.sessionId, (event) => {
            if (event.type === "turn_start") secondStarted.resolve();
        });
        const secondTurn = runtime.promptUserTurn(second.sessionId, {
            initialRequest: "Second run",
            agentName: "ideator",
        });
        try {
            await whileTurnRuns(secondStarted.promise, secondTurn);
            const targets = await liveSession.discover({
                runwieldSessionId: saved.runwieldSessionId,
                projectId: saved.projectId,
            });
            assertEquals(
                targets.map((target) => target.runtimeSessionId).sort(),
                [first.sessionId, second.sessionId].sort(),
            );
            const target = targets.find((item) => item.runtimeSessionId === second.sessionId);
            ok(target);
            const firstAttachment = await liveSession.attach(firstTarget);
            const firstUpdates = collectUpdates(firstAttachment.updates);
            assertEquals(
                firstAttachment.snapshot.interactions.map(({ request }) => request.id),
                [firstQuestion],
            );
            const subscriber = await liveSession.attach(target);
            const question = Promise.withResolvers<string>();
            const seen = (async () => {
                const updates: LiveSessionUpdate[] = [];
                for await (const update of subscriber.updates) {
                    updates.push(update);
                    if (update.type === "event" && update.interaction) {
                        assertEquals(update.interaction.request.prompt, "Question for the second execution");
                        question.resolve(update.interaction.request.id);
                    }
                }
                return updates;
            })();
            try {
                secondMayAsk.resolve();
                const secondQuestion = await whileTurnRuns(question.promise, secondTurn);
                assertEquals(await secondAsked, secondQuestion);
                await rejects(
                    liveSession.command(target, {
                        action: "answer",
                        interactionId: firstQuestion,
                        response: { outcome: "text", value: "Wrong target" },
                    }),
                    /already been answered or interrupted/,
                );
                assertEquals((await liveSession.command(firstTarget, { action: "stop" })).aborted, true);
                const firstSeen = await firstUpdates;
                assertEquals(
                    firstSeen.some((item) => item.type === "event" && item.event.type === "assistant_text_delta"),
                    false,
                );
                assertEquals(firstSeen.at(-1), { type: "terminal", outcome: { status: "canceled" } });
                await firstTurn.catch(() => {});
                assertEquals(await liveSession.discover({ runwieldSessionId: saved.runwieldSessionId }), [target]);
                assertEquals(
                    await liveSession.command(target, {
                        action: "answer",
                        interactionId: secondQuestion,
                        response: { outcome: "text", value: "Second answer" },
                        inputSurface: "acp",
                    }),
                    { ok: true },
                );
                const updates = await seen;
                ok(
                    updates.some(
                        (item) =>
                            item.type === "event" &&
                            item.event.type === "attention_requested" &&
                            item.event.notificationSurface === "acp",
                    ),
                );
                assertEquals(updates.at(-1), { type: "terminal", outcome: { status: "completed" } });
                assertEquals((await secondTurn).ok, true);
            } finally {
                firstAttachment.close();
                subscriber.close();
                await Promise.allSettled([seen, firstUpdates]);
            }
        } finally {
            secondMayAsk.resolve();
            secondEvents();
            runtime.cancelSession(first.sessionId);
            runtime.cancelSession(second.sessionId);
            await Promise.allSettled([firstTurn, secondTurn]);
        }
    });
});

test("a stale hint with a silent endpoint cannot delay independent work and discovery omits it", async () => {
    await withLiveTurn(async (live) => {
        const directory = join(getHomeDir(), ".wld", "live-operations");
        const [name, ...others] = await readdir(directory);
        assertEquals(others, []);
        const path = join(directory, name);
        const contents = await readFile(path, "utf8");
        await live.finish();
        assertEquals(await readdir(directory), []);
        await writeFile(path, contents, { mode: 0o600 });
        const sockets: Socket[] = [];
        const endpoint = createServer((socket) => sockets.push(socket));
        const address = liveSocketPath(live.target.runwieldSessionId, live.target.operationId);
        await new Promise<void>((resolve, reject) => {
            endpoint.once("error", reject);
            endpoint.listen(address, resolve);
        });
        try {
            assertEquals((await live.reopen()).ok, true);
            assertEquals(sockets.length, 0);
            assertEquals(await liveSession.discover(), []);
            assertEquals(sockets.length, 1);
        } finally {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => endpoint.close(() => resolve()));
        }
        await rejects(liveSession.attach(live.target), LiveSessionUnavailableError);
    });
});

test("a save failure after the turn ends produces a failed terminal outcome", async () => {
    await withLiveTurn(async (live) => {
        let blockedPath: string | undefined;
        const unsubscribe = live.onTurnEnd((path) => {
            renameSync(path, `${path}.saved`);
            mkdirSync(path);
            blockedPath = path;
        });
        const subscriber = await liveSession.attach(live.target);
        try {
            const received = collectUpdates(subscriber.updates);
            await rejects(live.finish(), /EISDIR|EACCES|EPERM/);
            const outcome = (await received).at(-1);
            ok(outcome?.type === "terminal" && outcome.outcome.status === "failed");
            ok(blockedPath);
        } finally {
            subscriber.close();
            unsubscribe();
            if (blockedPath) {
                rmdirSync(blockedPath);
                renameSync(`${blockedPath}.saved`, blockedPath);
            }
        }
    });
});

test(
    "a subscriber that stops reading detaches without stalling another subscriber or the operation",
    { skip: platform === "win32" },
    async () => {
        await withLiveTurn(async (live) => {
            const slow = await liveSession.attach(live.target);
            const fast = await liveSession.attach(live.target);
            let deadline: ReturnType<typeof setTimeout> | undefined;
            try {
                const updates = fast.updates[Symbol.asyncIterator]();
                const nextToolEnd = async () => {
                    for (;;) {
                        const next = await updates.next();
                        ok(!next.done && next.value.type === "event", "Reader detached before the shell finished");
                        if (next.value.event.type === "tool_end") return next.value.event.toolCallId;
                    }
                };
                const output = "process.stdout.write('x'.repeat(48 * 1024));";
                for (let batch = 0; batch < 16; batch++) {
                    // Wait for the reader to receive each batch before adding more to the stalled stream.
                    const [run, toolCallId] = await Promise.all([
                        live.shell(`${JSON.stringify(execPath)} -e ${JSON.stringify(output)}`),
                        nextToolEnd(),
                    ]);
                    assertEquals(run.ok, true);
                    ok("toolCallId" in run);
                    assertEquals(toolCallId, run.toolCallId);
                }
                await rejects(
                    Promise.race([
                        collectUpdates(slow.updates),
                        new Promise<never>((_, reject) => {
                            deadline = setTimeout(
                                () => reject(new Error("The stalled subscriber stayed attached")),
                                5_000,
                            );
                        }),
                    ]),
                    LiveSessionUnavailableError,
                );
                await live.finish();
                for (;;) {
                    const next = await updates.next();
                    ok(!next.done, "Reader did not receive the terminal outcome");
                    if (next.value.type === "event") continue;
                    assertEquals(next.value, { type: "terminal", outcome: { status: "completed" } });
                    break;
                }
            } finally {
                clearTimeout(deadline);
                fast.close();
                slow.close();
            }
        });
    },
);
