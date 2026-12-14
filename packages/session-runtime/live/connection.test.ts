import { deepStrictEqual as assertEquals, rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { Agent, request } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, platform } from "node:process";
import { mock, test } from "node:test";
import { getHomeDir } from "@runwield/resources/home";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { defineCommittedGitFixture } from "../../../test-support/git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../../test-support/process-global-lock.ts";
import type { RuntimeAttentionRequestedEvent, RuntimeQueuedMessage } from "../events.ts";
import { openLocalFileSessionStore } from "../persistence.ts";
import { createInteractiveSessionRuntime } from "../services.ts";
import { liveSession } from "./host.ts";

const repository = defineCommittedGitFixture();

async function withLiveTurn(run: (live: LiveTurn) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const previousHome = env.HOME;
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
                try {
                    const created = await runtime.createSession({ cwd: root, deferPersistenceUntilFirstMessage: true });
                    const turn = runtime.promptUserTurn(created.sessionId, {
                        initialRequest: "Start a live turn",
                        agentName: "ideator",
                        inputSurface: "workspace",
                    });
                    try {
                        await Promise.race([
                            modelStarted.promise,
                            turn.then((result) => {
                                throw new Error(
                                    "Managed turn settled before starting the model: " + JSON.stringify(result),
                                );
                            }),
                        ]);
                        const sessionId = runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId;
                        if (!sessionId) throw new Error("Expected a managed Session");
                        const operationId = store.inspectSessionActivation(sessionId).activation?.operationId;
                        if (!operationId) throw new Error("Expected a real active operation");
                        await run({
                            sessionId,
                            operationId,
                            queued: () => runtime.getQueuedMessages(created.sessionId),
                            finish: async () => {
                                responseReady.resolve();
                                await turn;
                            },
                        });
                    } finally {
                        responseReady.resolve();
                        await turn;
                    }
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
    sessionId: string;
    operationId: string;
    queued: () => RuntimeQueuedMessage[];
    finish: () => Promise<void>;
};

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
            const first = await liveSession.read(live.sessionId, live.operationId, command);
            mock.timers.tick(5 * 60 * 1000 + 1);
            const second = await liveSession.read(live.sessionId, live.operationId, command);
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
                await rejects(
                    liveSession.read(live.sessionId, live.operationId, changed),
                    /This message ID was already used/,
                );
                assertEquals(live.queued(), queued);
            }
            assertEquals(await liveSession.read(live.sessionId, live.operationId, command), first);
            assertEquals(live.queued(), queued);
        } finally {
            mock.timers.reset();
        }
    });
});

function nativeAddress(sessionId: string, operationId: string): string {
    const key = createHash("sha256").update(`${getHomeDir()}:${sessionId}:${operationId}`).digest("hex").slice(0, 40);
    return platform === "win32" ? `\\\\.\\pipe\\runwield-${key}` : `/tmp/runwield-${key}.sock`;
}

test("settling a live turn releases an idle HTTP keep-alive client", async () => {
    await withLiveTurn(async (live) => {
        const agent = new Agent({ keepAlive: true });
        const path = nativeAddress(live.sessionId, live.operationId);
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
            const socket = await stat(nativeAddress(live.sessionId, live.operationId));
            assertEquals(socket.isSocket(), true);
            assertEquals(socket.mode & 0o777, 0o600);
        }
        const snapshot = await liveSession.read(live.sessionId, live.operationId);
        assertEquals(snapshot.operationId, live.operationId);
        assertEquals(snapshot.interaction, null);
        assertEquals(snapshot.sessionInfo?.activeAgent, "ideator");
        assertEquals(snapshot.queuedMessages, []);
        await rejects(liveSession.read("different-session", live.operationId));

        const events: RuntimeAttentionRequestedEvent[] = [];
        const unsubscribe = await liveSession.subscribeAttention(live.sessionId, live.operationId, (event) => {
            events.push(event);
        });
        try {
            await live.finish();
            assertEquals(
                events.map(({ reason }) => reason),
                ["agentStopped"],
            );
            await rejects(liveSession.read(live.sessionId, live.operationId));
        } finally {
            unsubscribe();
        }
    });
});
