import { approvalHash, openPlanStore, PlanInUse, planRevision } from "@runwield/plan-store";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { projectGit, projects } from "@runwield/projects";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";
import type { ExecutionSession } from "@runwield/session-runtime/host/native-agent-turns";
import { SessionHost, type AgentHandler } from "@runwield/session-runtime/host";
import { reviewLoadedPlanDirectly } from "@runwield/session-runtime/saved-plan-review";
import { requestSessionPlanReview } from "@runwield/session-runtime/plan-review";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";
import { getHomeDir } from "@runwield/resources/home";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    stat as fsStat,
    utimes as fsUtimes,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
import { equal, match, ok as assert, rejects, strictEqual as assertStrictEquals } from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { runLoadPlanCommand } from "../../../apps/cli/cmd/load-plan/index.ts";
import { switchActiveAgent } from "@runwield/session-runtime/host/active-agent";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    InteractiveSessionRuntime as SessionRuntime,
} from "@runwield/session-runtime/services";
import { createSessionRuntime as createDefaultSessionRuntime } from "@runwield/session-runtime";
import {
    createRootSessionManager,
    getRunWieldSessionDir,
    resolveCreatedRootSessionPath,
} from "@runwield/session-runtime/persistence/host";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { agentRegistry } from "@runwield/agents";
import {
    ensureRuntimeModelFixture,
    makeRuntime,
    makeSteeringAgentSession,
    registerSessionRuntimeBinaryHooks,
    removeTempDir,
    runtimeProjectRoot,
    setRuntimeModelResponseFactories,
} from "./testing/session-runtime-test-fixture.ts";

registerSessionRuntimeBinaryHooks();
test("SessionRuntime commits a Claude CLI model reconfiguration only after root rebuild succeeds", async () => {
    const sessionHost = new SessionHost();
    const session = sessionHost.createSession({ id: "claude-model-commit", cwd: runtimeProjectRoot() });
    const previousHandler: AgentHandler = () => Promise.resolve({ kind: "complete" });
    const previousAgentSession = { dispose() {} };
    session.setRootAgentName("engineer");
    session.setRootAgentSession(previousAgentSession);
    session.setActiveOnMessage(previousHandler);
    const runtime = makeRuntime({ sessionHost });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents("claude-model-commit", (event) => {
        events.push(event);
    });

    await runtime.reconfigureSessionModel("claude-model-commit", "sonnet", "claude-cli");

    assertEquals(session.getActiveModelState(), { model: "sonnet", provider: "claude-cli" });
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.MODEL_CHANGED).length, 1);
    const rebuiltRoot = session.getRootAgentSession() as ExecutionSession | null;
    assertEquals(rebuiltRoot?.kind, "claude-cli");
    rebuiltRoot?.session?.dispose?.();
});

test("SessionRuntime restores the previous user model override when active root rebuild fails", async () => {
    const sessionHost = new SessionHost();
    const session = sessionHost.createSession({ id: "model-rollback", cwd: runtimeProjectRoot() });
    const previousHandler: AgentHandler = () => Promise.resolve({ kind: "complete" });
    const previousAgentSession = { dispose() {} };
    session.setRootAgentName("engineer");
    session.setRootAgentSession(previousAgentSession);
    session.setActiveOnMessage(previousHandler);
    session.setActiveModelState("sonnet", "anthropic", true);
    const runtime = makeRuntime({ sessionHost });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents("model-rollback", (event) => {
        events.push(event);
    });

    await assertRejects(
        () => runtime.reconfigureSessionModel("model-rollback", "opus", "unknown-provider"),
        Error,
        "Unknown manual /model override",
    );

    assertEquals(session.getActiveModelState(), { model: "sonnet", provider: "anthropic" });
    assertStrictEquals(session.getRootAgentSession(), previousAgentSession);
    assertStrictEquals(session.getActiveOnMessage(), previousHandler);
    assertEquals(
        events.filter((event) => event.type === RuntimeEventTypes.MODEL_CHANGED),
        [],
    );
});

test("SessionRuntime exposes opaque ids and snapshots, never HostedSession objects", async () => {
    const runtime = makeRuntime();
    const created = await runtime.createSession({ cwd: runtimeProjectRoot() });

    assertEquals(typeof created.sessionId, "string");
    assertEquals(await fsRealpath(created.cwd), await fsRealpath(runtimeProjectRoot()));
    assertEquals("hostedSession" in created, false);
    assertEquals("sessionManager" in created, false);
    assertEquals(Object.hasOwn(runtime, "sessionHost"), false);
    assertEquals(runtime.getSessionSnapshot(created.sessionId)?.sessionStats, null);
    assertEquals(runtime.listSessions(), [runtime.getSessionSnapshot(created.sessionId)]);
    assertEquals("getActiveOnMessage" in runtime.listSessions()[0], false);
});

test("SessionRuntime snapshots keep Session names current with transcript changes", () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const cwd = runtimeProjectRoot();
    const sessionManager = SessionManager.create(cwd, getRunWieldSessionDir(cwd));
    sessionManager.appendMessage({ role: "user", timestamp: Date.now(), content: "First question" });
    sessionManager.appendMessage(fauxAssistantMessage(fauxText("First answer")));
    const session = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd,
        sessionManager,
    });

    assertEquals(runtime.getSessionSnapshot(session.id)?.sessionStats, {
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 0,
        compactionCount: 0,
    });
    sessionManager.appendMessage(fauxAssistantMessage(fauxToolCall("read", { path: "README.md" })));
    assertEquals(runtime.getSessionSnapshot(session.id)?.sessionStats, {
        userMessages: 1,
        assistantMessages: 2,
        toolCalls: 1,
        compactionCount: 0,
    });
    sessionManager.appendSessionInfo("Renamed Session");
    assertEquals(runtime.getSessionSnapshot(session.id)?.name, "Renamed Session");
});

test("SessionRuntime snapshot exposes active context capacity without exposing AgentSession", () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    agentSession.getContextUsage = () => ({ tokens: 48_000, contextWindow: 128_000, percent: 37.5 });
    agentSession.settingsManager = {
        getCompactionSettings: () => ({ enabled: true }),
    };
    const runtime = makeRuntime({ sessionHost });
    const hostedSession = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    hostedSession.setRootAgentName("router");
    hostedSession.setRootAgentSession(agentSession);
    const sessionId = hostedSession.id;

    assertEquals(runtime.getSessionSnapshot(sessionId)?.contextUsage, {
        tokens: 48_000,
        contextWindow: 128_000,
        percent: 37.5,
    });
    assertEquals(runtime.getSessionSnapshot(sessionId)?.autoCompactionEnabled, true);

    const transientSession = {
        getContextUsage: () => ({ tokens: 4_000, contextWindow: 64_000, percent: 6.25 }),
        settingsManager: { getCompactionSettings: () => ({ enabled: false }) },
    };
    hostedSession.addSubAgentSession(transientSession);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.contextUsage, {
        tokens: 4_000,
        contextWindow: 64_000,
        percent: 6.25,
    });
    assertEquals(runtime.getSessionSnapshot(sessionId)?.autoCompactionEnabled, false);

    const snapshot = runtime.getSessionSnapshot(sessionId);
    assertEquals("agentSession" in (snapshot || {}), false);
});

test("SessionRuntime snapshots tolerate a streaming assistant message without usage", () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    agentSession.agent = { state: { messages: [{ role: "assistant" }] } };
    agentSession.getContextUsage = () => ({ tokens: 4_000, contextWindow: 64_000, percent: 6.25 });
    const runtime = makeRuntime({ sessionHost });
    const hostedSession = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    hostedSession.setRootAgentSession(agentSession);

    assertEquals(runtime.getSessionSnapshot(hostedSession.id)?.contextUsage, {
        tokens: 4_000,
        contextWindow: 64_000,
        percent: 6.25,
    });
});

test("SessionRuntime rejects non-absolute session roots", async () => {
    const runtime = makeRuntime();
    await assertRejects(() => runtime.createSession({ cwd: "relative/project" }), Error, "requires an absolute cwd");
    await assertRejects(
        () => runtime.resumeSession({ cwd: "relative/project", sessionId: "persisted" }),
        Error,
        "requires an absolute cwd",
    );
});

test("SessionRuntime blocks Pi-backed create and load when owner coordination is absent", async () => {
    ensureRuntimeModelFixture();
    const runtime = new SessionRuntime({
        sessionHost: new SessionHost(),
        sessionStore: null,
        ownerProcessKind: "test",
        ownerInstanceId: crypto.randomUUID(),
    });
    await assertRejects(() => runtime.createSession({ cwd: runtimeProjectRoot() }), Error, "session_store_unavailable");
    await assertRejects(
        () => runtime.resumeSession({ cwd: runtimeProjectRoot(), sessionId: "persisted" }),
        Error,
        "session_store_unavailable",
    );
});

test("SessionRuntime uses the model selected by image preflight for submission", async () => {
    await withRuntimeCommandFixture(
        "runtime-image-model-agreement-",
        async ({ projectRoot, settingsPath, setModelResponseFactory }) => {
            const requestedModels: string[] = [];
            setModelResponseFactory((_context, _options, _state, model) => {
                requestedModels.push(model.id);
                return fauxAssistantMessage(fauxText("SessionRuntime fixture response."));
            });
            const runtime = createSessionRuntime();
            const created = await runtime.createSession({
                cwd: projectRoot,
                deferPersistenceUntilFirstMessage: true,
            });
            try {
                const image = { base64: btoa("img"), mimeType: "image/png" };
                const preflight = await runtime.preflightUserTurnImages(created.sessionId, {
                    initialRequest: "describe this",
                    initialImages: [image],
                });
                assertEquals(preflight.ok, true);
                const preparedModelOverride =
                    "preparedModelOverride" in preflight ? preflight.preparedModelOverride : undefined;
                assertEquals(preparedModelOverride, "runtime-command-fixture/fixture-model");
                await fsWriteFile(
                    settingsPath,
                    JSON.stringify({
                        defaultProvider: "runtime-command-fixture",
                        defaultModel: "alternate-model",
                        notifications: { enabled: false },
                    }),
                );
                __resetSettingsForTests();

                const result = await runtime.promptUserTurn(created.sessionId, {
                    initialRequest: "describe this",
                    initialImages: [image],
                    preparedModelOverride,
                });

                assertEquals(result.ok, true);
                assertEquals(runtime.getSessionSnapshot(created.sessionId)?.activeModel, {
                    provider: "runtime-command-fixture",
                    model: "fixture-model",
                });
                assertEquals(requestedModels, ["fixture-model"]);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }
        },
        { additionalModels: [{ id: "alternate-model", name: "Alternate" }] },
    );
});

test("SessionRuntime keeps a prepared image model through Prompt Template preflight and provider submission", async () => {
    await withRuntimeCommandFixture(
        "runtime-template-image-model-agreement-",
        async ({ homeDir, projectRoot, settingsPath, setModelResponseFactory }) => {
            const promptDir = join(projectRoot, ".wld", "prompts");
            await fsMkdir(promptDir, { recursive: true });
            await fsWriteFile(
                join(promptDir, "vision-note.md"),
                ["---", "agent: operator", "---", "Describe this image: {{input}}"].join("\n"),
            );
            const requestedModels: string[] = [];
            setModelResponseFactory((_context, _options, _state, model) => {
                requestedModels.push(model.id);
                return fauxAssistantMessage(fauxText("Template image response."));
            });
            const runtime = createSessionRuntime();
            const created = await runtime.createSession({
                cwd: projectRoot,
                deferPersistenceUntilFirstMessage: true,
            });
            try {
                const image = { base64: btoa("img"), mimeType: "image/png" };
                const preflight = await runtime.preflightUserTurnImages(created.sessionId, {
                    initialRequest: "/vision-note carefully",
                    initialImages: [image],
                });
                assertEquals(preflight.ok, true);
                const preparedModelOverride =
                    "preparedModelOverride" in preflight ? preflight.preparedModelOverride : undefined;
                assertEquals(preparedModelOverride, "runtime-command-fixture/fixture-model");
                await fsWriteFile(
                    join(homeDir, ".wld", "models.json"),
                    JSON.stringify({
                        providers: {
                            "runtime-command-fixture": {
                                name: "Runtime Command Fixture Provider",
                                baseUrl: "http://127.0.0.1:0",
                                apiKey: "fixture-key",
                                api: "runtime-command-faux",
                                models: [
                                    {
                                        id: "fixture-model",
                                        name: "Runtime Command Fixture Model",
                                        api: "runtime-command-faux",
                                        input: ["text", "image"],
                                        contextWindow: 128000,
                                        maxTokens: 4096,
                                    },
                                    {
                                        id: "text-only-model",
                                        name: "Text Only",
                                        api: "runtime-command-faux",
                                        input: ["text"],
                                        contextWindow: 128000,
                                        maxTokens: 4096,
                                    },
                                ],
                            },
                        },
                    }),
                );
                await fsWriteFile(
                    settingsPath,
                    JSON.stringify({
                        defaultProvider: "runtime-command-fixture",
                        defaultModel: "text-only-model",
                        notifications: { enabled: false },
                    }),
                );
                __resetSettingsForTests();

                const result = await runtime.promptUserTurn(created.sessionId, {
                    initialRequest: "/vision-note carefully",
                    initialImages: [image],
                    preparedModelOverride,
                });

                assertEquals(result.ok, true);
                assertEquals(requestedModels, ["fixture-model"]);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }
        },
        { additionalModels: [{ id: "text-only-model", name: "Text Only" }] },
    );
});

test("SessionRuntime rejects a persisted image before hydrating a deferred Session", async () => {
    await withRuntimeCommandFixture(
        "runtime-persisted-image-preflight-",
        async ({ homeDir, projectRoot, settingsPath }) => {
            const modelsPath = `${homeDir}/.wld/models.json`;
            const modelConfiguration = JSON.parse(await fsReadFile(modelsPath, "utf8"));
            modelConfiguration.providers["runtime-command-fixture"].models[0].input = ["text"];
            await fsWriteFile(modelsPath, JSON.stringify(modelConfiguration));
            await fsWriteFile(
                settingsPath,
                JSON.stringify({
                    defaultProvider: "runtime-command-fixture",
                    defaultModel: "fixture-model",
                    notifications: { enabled: false },
                }),
            );
            __resetSettingsForTests();
            const runtime = createSessionRuntime();
            const created = await runtime.createSession({
                cwd: projectRoot,
                deferPersistenceUntilFirstMessage: true,
            });
            const imagePath = join(projectRoot, "image.png");
            await fsWriteFile(imagePath, new TextEncoder().encode("img"));
            try {
                const result = await runtime.preflightUserTurnImages(created.sessionId, {
                    initialRequest: "describe this",
                    initialImages: [{ path: imagePath, mimeType: "image/png", base64: "" }],
                });

                assertEquals(result.ok, false);
                const message = "message" in result ? result.message || "" : "";
                assertStringIncludes(message, "image");
                assertEquals(runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, null);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }
        },
    );
});

test("SessionRuntime persists a newly managed Pi transcript before cataloging it", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await fsMkdtemp(join(tmpdir(), "runwield-runtime-managed-lazy-transcript-"));
        process.env["HOME"] = home;
        const cwd = `${home}/project`;
        await fsMkdir(cwd, { recursive: true });
        const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
        try {
            ensureRuntimeModelFixture();
            store.projects.register({ root: cwd });
            const runtime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-test-owner",
            });
            try {
                const created = await runtime.createSession({
                    cwd,
                });
                assertEquals(typeof created.sessionManagerId, "string");
                const managed = runtime.getSessionSnapshot(created.sessionId)?.managed;
                const segment = store.getCurrentSessionSegment(managed?.runwieldSessionId || "");
                assertExists(segment?.transcriptPath);
                assertEquals((await fsStat(segment.transcriptPath)).isFile(), true);
                const resumable = await runtime.listResumableSessions(cwd);
                assertEquals(
                    resumable.some((session) => session.id === created.sessionManagerId),
                    false,
                );
                await runtime.renameSession(created.sessionId, "Named empty Session");
                const named = await runtime.listResumableSessions(cwd);
                assertEquals(
                    named.some((session) => session.id === created.sessionManagerId),
                    true,
                );

                await runtime.switchAgent(created.sessionId, { agentName: "Ideator" });
                const snapshot = runtime.getSessionSnapshot(created.sessionId);
                assertEquals(snapshot?.managed?.generation, 2);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }
        } finally {
            store.close();
            process.env["HOME"] = previousHome;
            await removeTempDir(home);
        }
    });
});

test("SessionRuntime automatically segments new Sessions in unregistered local projects", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await fsMkdtemp(join(tmpdir(), "runwield-runtime-unmanaged-registered-project-"));
        process.env["HOME"] = home;
        const cwd = `${home}/project`;
        await fsMkdir(cwd, { recursive: true });
        const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
        try {
            ensureRuntimeModelFixture();
            const runtime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-test-owner",
            });
            try {
                const created = await runtime.createSession({ cwd });
                const managed = runtime.getSessionSnapshot(created.sessionId)?.managed;
                assertEquals(typeof managed?.runwieldSessionId, "string");
                assertEquals(typeof managed?.currentSegmentId, "string");
                assertEquals(store.projects.list(), []);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }
        } finally {
            store.close();
            process.env["HOME"] = previousHome;
            await removeTempDir(home);
        }
    });
});

test("SessionRuntime publishes generation zero before dehydrating newly managed Sessions", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await fsMkdtemp(join(tmpdir(), "runwield-runtime-managed-create-"));
        process.env["HOME"] = home;
        const cwd = `${home}/project`;
        await fsMkdir(cwd, { recursive: true });
        const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
        try {
            ensureRuntimeModelFixture();
            const project = store.projects.register({ root: cwd });
            const runtime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-test-owner",
            });
            try {
                const created = await runtime.createSession({
                    cwd,
                });
                assertEquals(typeof created.sessionManagerId, "string");
                const active = store.inspectSessionActivation(
                    runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId || "",
                );
                assertEquals(active.activation?.state, "idle");

                await runtime.switchAgent(created.sessionId, { agentName: "Ideator" });
                const snapshot = runtime.getSessionSnapshot(created.sessionId);
                const managed = snapshot?.managed;
                assertEquals(snapshot?.activeAgent, "ideator");
                assertEquals(managed?.projectId, store.ensureRuntimeProject({ root: cwd }).projectId);
                assertEquals(managed?.projectId, project.projectId);
                assertEquals(managed?.generation, 1);
                assertEquals(managed?.acknowledgedGeneration, 1);
                assertEquals(managed?.syncState?.status, "current");
                const inspected = store.inspectSessionActivation(managed?.runwieldSessionId || "");
                assertEquals(inspected.activation?.state, "idle");
                assertEquals(inspected.generation?.generation, 1);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }
        } finally {
            store.close();
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDir(home);
        }
    });
});

test("SessionRuntime automatically recovers append-only output written before generation zero", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await fsMkdtemp(join(tmpdir(), "runwield-runtime-initial-recovery-"));
        process.env["HOME"] = home;
        const cwd = join(home, "project");
        await fsMkdir(cwd, { recursive: true });
        const interruptedStore = openFileSessionStore();
        try {
            const project = interruptedStore.ensureRuntimeProject({ root: cwd });
            const manager = await createRootSessionManager("new", cwd);
            const piSessionId = manager.getSessionId();
            const transcriptPath = await resolveCreatedRootSessionPath(cwd, manager);
            const session = await interruptedStore.ensureSessionCatalogRecord({
                projectId: project.projectId,
                piSessionId,
                transcriptPath,
                transcriptCwd: cwd,
                source: "created",
            });
            const segment = interruptedStore.getCurrentSessionSegment(session.runwieldSessionId);
            if (!segment) throw new Error("fixture segment missing");
            interruptedStore.acquireSessionActivation({
                runwieldSessionId: session.runwieldSessionId,
                projectId: project.projectId,
                ownerInstanceId: "interrupted-owner",
                ownerProcessKind: "test",
                expectedGeneration: null,
                expectedCurrentSegmentId: segment.segmentId,
            });
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "preserved output" }],
            });
            await Promise.resolve((manager as { dispose?: () => void | Promise<void> }).dispose?.());
            interruptedStore.close();

            const resumedStore = openFileSessionStore();
            const runtime = createSessionRuntime({
                sessionStore: resumedStore,
                ownerProcessKind: "test",
                ownerInstanceId: "resuming-owner",
            });
            try {
                const loaded = await runtime.resumeSession({ cwd, sessionId: session.runwieldSessionId });
                assertEquals(loaded.sessionManagerId, piSessionId);
                assertEquals(
                    runtime.getSessionSnapshot(loaded.sessionId)?.managed?.runwieldSessionId,
                    session.runwieldSessionId,
                );
                const recovered = resumedStore.inspectSessionActivation(session.runwieldSessionId);
                assertEquals(recovered.activation?.state, "idle");
                assertEquals(recovered.generation?.generation, 0);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
                resumedStore.close();
            }
        } finally {
            interruptedStore.close();
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            await removeTempDir(home);
        }
    });
});

test("SessionRuntime synchronization recovers safe append-only output after a later interrupted turn", async () => {
    await withRuntimeCommandFixture("runtime-managed-later-recovery-", async ({ homeDir: home, projectRoot: cwd }) => {
        const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
        const runtime = createSessionRuntime({
            sessionStore: store,
            ownerProcessKind: "test",
            ownerInstanceId: "runtime-recovery-owner",
        });
        try {
            const { sessionId } = await runtime.createSession({ cwd, agentName: "guide" });
            const managed = runtime.getSessionSnapshot(sessionId)?.managed;
            if (!managed) throw new Error("Fixture Session was not managed");
            const segment = store.getCurrentSessionSegment(managed.runwieldSessionId);
            if (!segment) throw new Error("Fixture Session segment was unavailable");
            const state = store.inspectSessionActivation(managed.runwieldSessionId);
            const proof = store.acquireSessionActivation({
                runwieldSessionId: managed.runwieldSessionId,
                projectId: managed.projectId,
                ownerInstanceId: "interrupted-claude-turn",
                ownerProcessKind: "test",
                expectedGeneration: state.generation?.generation ?? null,
                expectedCurrentSegmentId: managed.currentSegmentId,
                phase: "turning",
            });
            await fsWriteFile(
                segment.transcriptPath,
                `${JSON.stringify({
                    type: "custom",
                    id: crypto.randomUUID(),
                    customType: "runwield.backend_status",
                    data: {
                        version: 1,
                        backend: "claude-cli",
                        kind: "non_zero_exit",
                        exitCode: 1,
                        message: "Claude Code exited before completing the turn.",
                    },
                })}\n`,
                { flag: "a" },
            );
            store.markSessionUncertain(proof, { reason: "Claude Code exited before completing the turn." });

            const synchronized = await runtime.synchronizeManagedSession(sessionId);

            assertEquals(synchronized.ok, true);
            assertEquals(
                store.inspectSessionActivation(managed.runwieldSessionId).generation?.generation,
                (state.generation?.generation ?? 0) + 1,
            );
            assertEquals(store.inspectSessionActivation(managed.runwieldSessionId).activation?.state, "idle");
            assertEquals(runtime.getSessionSnapshot(sessionId)?.managed?.syncState?.status, "current");
            assertEquals(runtime.getUserTurnSubmissionBlockMessage(sessionId), null);
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
            store.close();
        }
    });
});

test("SessionRuntime does not emit unchanged current managed sync state on idle polls", async () => {
    await withRuntimeCommandFixture("runtime-managed-idle-sync-", async ({ homeDir, projectRoot }) => {
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        try {
            const writerRuntime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-idle-sync-writer",
            });
            let runwieldSessionId = "";
            try {
                const created = await writerRuntime.createSession({ cwd: projectRoot });
                await writerRuntime.switchAgent(created.sessionId, { agentName: "Ideator" });
                runwieldSessionId =
                    writerRuntime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId || "";
                assert(runwieldSessionId);
            } finally {
                await writerRuntime.closeAllSessionsWhenIdle?.();
            }

            const observerRuntime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-idle-sync-observer",
            });
            try {
                const resumed = await observerRuntime.resumeSession({
                    cwd: projectRoot,
                    sessionId: runwieldSessionId,
                });
                await observerRuntime.synchronizeManagedSession(resumed.sessionId);
                const events: string[] = [];
                observerRuntime.subscribeSessionEvents(resumed.sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED) events.push(event.status);
                });

                await observerRuntime.synchronizeManagedSession(resumed.sessionId);
                await observerRuntime.synchronizeManagedSession(resumed.sessionId);

                assertEquals(events, []);
            } finally {
                await observerRuntime.closeAllSessionsWhenIdle?.();
            }
        } finally {
            store.close();
        }
    });
});

test("SessionRuntime hydrates dormant managed Sessions for direct Plan workflow operations", async () => {
    await withRuntimeCommandFixture(
        "runtime-managed-plan-workflow-",
        async ({ homeDir: home, projectRoot: cwd, setModelMessages }) => {
            setModelMessages([fauxAssistantMessage(fauxText("Planning remains active after hydration."))]);
            const planName = "existing-plan";
            const { plans } = openPlanStore(await projects.open(cwd));
            const { id: planId } = await plans.write({ name: planName, body: "# Existing Plan" });
            const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
            try {
                store.projects.register({ root: cwd });
                const runtime = createSessionRuntime({
                    sessionStore: store,
                    ownerProcessKind: "test",
                    ownerInstanceId: "runtime-test-owner",
                });
                try {
                    const created = await runtime.createSession({
                        cwd,
                        deferPersistenceUntilFirstMessage: true,
                    });
                    await runtime.switchAgent(created.sessionId, { agentName: "planner" });
                    assertEquals(runtime.getSessionSnapshot(created.sessionId)?.managed?.generation, 0);
                    assertEquals(typeof runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, "string");

                    const result = await runtime.runPlanningAgent(created.sessionId, {
                        agentName: "planner",
                        initialRequest: "Resume planning",
                        planName,
                        triageMeta: { planId, classification: "PLANNED_CHANGE", status: "legacy-unrecognized" },
                    });

                    assertEquals(result, { outcome: "no_call" });
                    const snapshot = runtime.getSessionSnapshot(created.sessionId);
                    assertEquals(snapshot?.managed?.generation, 1);
                    assert(snapshot?.managed);
                    const associations = store.listSessionPlanAssociations(
                        snapshot.managed.runwieldSessionId,
                        snapshot.managed.projectId,
                    );
                    assert(associations.some((entry) => entry.planId === planId && entry.planName === planName));
                    assertEquals(typeof runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, "string");
                } finally {
                    await runtime.closeAllSessionsWhenIdle?.();
                }
            } finally {
                store.close();
            }
        },
    );
});

test("resuming a draft owns its writer before the Agent runs and reuses it for editing and review", async () => {
    await withRuntimeCommandFixture("resume-plan-writer-", async ({ projectRoot, setModelResponseFactories }) => {
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "parent", body: "Parent Epic", type: "epic" });
        await plans.approve(epic.id, approvalHash(epic.body));
        const plan = await plans.write({ name: "existing", body: "Draft to resume", parentId: epic.id });
        const editedBody = "Draft edited in the terminal.";
        const other = await plans.lock(plan.id, "Another Session");
        const runtime = new SessionRuntime({
            sessionHost: new SessionHost(),
            sessionStore: openFileSessionStore(),
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, selectDefaultAgent: true });
            let providerCalls = 0;
            let reviewCalls = 0;
            let takeoverPrompts = 0;
            let confirmTakeover = false;
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: () => true,
                async requestInteraction(request) {
                    equal(request.type, "plan_review");
                    if (request._meta?.planId === epic.id) {
                        equal(reviewCalls, 0, "The child submission must never reopen the previous Epic.");
                        return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
                    }
                    reviewCalls++;
                    equal(request._meta?.planId, plan.id);
                    equal(request._meta?.triageMeta?.classification, "PLANNED_CHANGE");
                    equal(request._meta?.planContent, "Updated draft");
                    await rejects(plans.lock(plan.id, "Concurrent Session"), PlanInUse);
                    return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
                },
            });
            equal((await runtime.reviewSavedPlan(sessionId, epic.id)).kind, "saved");
            equal(runtime.getSessionSnapshot(sessionId)?.workflowContext?.planId, epic.id);
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxText("Should I update this draft?")),
                async () => {
                    providerCalls++;
                    await rejects(plans.lock(plan.id, "Concurrent Session"), PlanInUse);
                    return fauxAssistantMessage(
                        fauxToolCall("write_plan", {
                            id: plan.id,
                            body: "Updated draft",
                            expectedHash: createHash("sha256").update(editedBody).digest("hex"),
                        }),
                    );
                },
                () => {
                    providerCalls++;
                    return fauxAssistantMessage(fauxToolCall("plan_written", { planName: plan.name }));
                },
            ]);
            const resume = (selected = plan) =>
                reviewLoadedPlanDirectly({
                    intent: "resume",
                    projectRoot,
                    plan: selected,
                    agentName: "planner",
                    uiAPI: {
                        appendSystemMessage() {},
                        promptSelect(prompt) {
                            takeoverPrompts++;
                            match(prompt, /Another Session/);
                            return Promise.resolve(confirmTakeover ? "confirm" : "cancel");
                        },
                    },
                    session: {
                        async switchAgent(agentName) {
                            await runtime.switchAgent(sessionId, { agentName });
                        },
                        executePlan: (options) => runtime.executePlan(sessionId, options),
                        runPlanningAgent: (options) => runtime.runPlanningAgent(sessionId, options),
                        runSlicerAgent: (options) => runtime.runSlicerAgent(sessionId, options),
                        reviewPlan: (request) => requestSessionPlanReview(runtime, sessionId, projectRoot, request),
                    },
                });
            await resume();
            equal(providerCalls, 0);
            await plans.checkWriter(other);
            confirmTakeover = true;
            equal((await resume()).keepPlanAgentActive, true);
            await rejects(plans.lock(plan.id, "Concurrent Session between turns"), PlanInUse);
            const selectAction = async (action: "edit" | "hold", answer: string | null, selected = plan) => {
                let prompts = 0;
                await runLoadPlanCommand([selected.id], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: {
                        appendSystemMessage(message, isError) {
                            assert(!isError, message);
                        },
                        appendAgentMessageStart() {
                            throw new Error("Only the menu should be active.");
                        },
                        requestRender() {},
                        promptSelect() {
                            equal(++prompts, 1, "This Session should reuse its own draft writer.");
                            return Promise.resolve(action);
                        },
                        async promptText() {
                            await rejects(plans.lock(selected.id, "Concurrent Session during the prompt"), PlanInUse);
                            return answer;
                        },
                        showModelSelector() {},
                        abortActivePrompt() {},
                    },
                });
                equal(prompts, 1);
                if (action === "edit" || answer === null)
                    await rejects(plans.lock(selected.id, "Concurrent Session after the menu"), PlanInUse);
            };
            await selectAction("edit", null);
            equal((await plans.get(plan.id)).body, plan.body);
            await selectAction("hold", null);
            equal((await plans.get(plan.id)).state.status, "draft");
            await selectAction("edit", editedBody);
            equal((await plans.get(plan.id)).body, editedBody);
            const next = await runtime.promptUserTurn(sessionId, {
                initialRequest: "Update the draft and request review.",
            });
            equal(next.ok, true);
            equal(takeoverPrompts, 2);
            equal(providerCalls, 2);
            equal(reviewCalls, 1);
            const saved = await plans.get(plan.id);
            equal(saved.state.approvedHash, approvalHash("Updated draft"));
            await plans.unlock(await plans.lock(plan.id, "New Session"));

            const draftToHold = await plans.write({ name: "hold-this", body: "Draft to hold", parentId: epic.id });
            setModelResponseFactories([() => fauxAssistantMessage(fauxText("What would you like to change?"))]);
            equal((await resume(draftToHold)).keepPlanAgentActive, true);
            await rejects(plans.lock(draftToHold.id, "Concurrent Session before Hold"), PlanInUse);
            await selectAction("hold", "Waiting for feedback.", draftToHold);
            const held = await plans.get(draftToHold.id);
            equal(held.state.status, "on_hold");
            equal(held.state.holdReason, "Waiting for feedback.");
            await plans.unlock(await plans.lock(draftToHold.id, "New Session after Hold"));
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

for (const entry of ["CLI feedback", "saved chat", "Workspace feedback", "Workspace chat"]) {
    test(`saved Plan review keeps its writer through real Planner work after ${entry}`, async () => {
        const conversationTurn = entry.endsWith("chat");
        let rounds = 0;
        await withRuntimeCommandFixture(
            "review-feedback-writer-",
            async ({ projectRoot, setModelResponseFactories }) => {
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const plan = await plans.write({ name: "proposal", body: "Draft" });
                const body = "Clarified draft";
                const runtime = createSessionRuntime({ sessionStore: openFileSessionStore() });
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, selectDefaultAgent: true });
                try {
                    runtime.setInteractionAdapter(sessionId, {
                        supportsInteraction: () => true,
                        async requestInteraction(request) {
                            equal(request.type, "plan_review");
                            equal(request._meta?.planId, plan.id);
                            await rejects(plans.lock(plan.id, "Another Session during review"), PlanInUse);
                            if (++rounds === 2 && entry === "Workspace chat")
                                return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
                            equal(rounds, 1);
                            return {
                                outcome: "accepted",
                                _meta: { approved: false, feedback: "Clarify this draft.", conversationTurn },
                            };
                        },
                    });
                    setModelResponseFactories([
                        async () => {
                            await rejects(plans.lock(plan.id, "Another Session during Planner turn"), PlanInUse);
                            return fauxAssistantMessage(
                                fauxToolCall("write_plan", {
                                    id: plan.id,
                                    body,
                                    expectedHash: createHash("sha256").update(plan.body).digest("hex"),
                                }),
                            );
                        },
                        () => fauxAssistantMessage(fauxText("I clarified the draft.")),
                    ]);
                    if (entry.startsWith("Workspace")) {
                        await plans.approve(plan.id, approvalHash(plan.body));
                        await runtime.reviewSavedPlan(sessionId, plan.id);
                    } else if (conversationTurn) {
                        const result = await runtime.continuePlanReviewConversation(sessionId, plan.name, "planner");
                        equal(result.outcome, "saved");
                    } else {
                        await runLoadPlanCommand([plan.id], {
                            sessionRuntime: runtime,
                            sessionId,
                            uiAPI: {
                                appendSystemMessage(message, isError) {
                                    assert(!isError, message);
                                },
                                appendAgentMessageStart() {
                                    throw new Error("Planner messages belong to the Session.");
                                },
                                requestRender() {},
                                promptSelect(prompt) {
                                    equal(prompt, `Work on ${plan.name}`);
                                    return Promise.resolve("review");
                                },
                                promptText: () => Promise.resolve(null),
                                showModelSelector() {},
                                abortActivePrompt() {},
                            },
                        });
                    }
                    equal((await plans.get(plan.id)).body, body);
                    if (entry === "Workspace chat") {
                        equal(rounds, 2);
                        equal((await plans.get(plan.id)).state.approvedHash, approvalHash(body));
                        await plans.unlock(await plans.lock(plan.id, "Another Session after approval"));
                    } else {
                        await rejects(plans.lock(plan.id, "Another Session after Planner turn"), PlanInUse);
                    }
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                }
                await plans.unlock(await plans.lock(plan.id, "Another Session after exit"));
            },
        );
    });
}

test("Engineer follow-up holds the Plan writer through the next turn after confirmed takeover", async () => {
    await withRuntimeCommandFixture("execution-follow-up-writer-", async ({ projectRoot, setModelResponseFactory }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await configureFixtureIdentity(projectRoot);
        await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const draft = await plans.write({ name: "example", body: "Follow up on the implementation." });
        const worktree = await projectGit.prepareWorktree(project, draft.id, "main");
        const baseCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const baselineTree = await git(worktree.path, ["rev-parse", "HEAD^{tree}"]);
        await plans.approve(draft.id, approvalHash(draft.body));
        const previous = await plans.lock(draft.id, "Another Session");
        await plans.start(previous, undefined, { mode: "worktree", baseBranch: "main", baseCommit, baselineTree });
        const plan = await plans.advance(previous, { type: "implement", commit: baseCommit });
        const workflow = await openCheckoutWorkflow({ cwd: projectRoot, planName: plan.name, planId: plan.id });
        const attempt = await workflow.resumeAttempt({ attemptId: plan.state.executionId });
        const runtime = createSessionRuntime({ sessionStore: openFileSessionStore() });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, selectDefaultAgent: true });
            const followUp = (
                confirm: boolean,
                expectedRevision = planRevision(plan),
                beforeTakeover?: () => Promise<void>,
            ) =>
                runtime.replaceSessionForExecutionFollowUp(
                    sessionId,
                    { ...attempt.state, executionStarted: true },
                    {
                        expectedRevision,
                        confirmTakeover: async (owner) => {
                            equal(owner, "Another Session");
                            await beforeTakeover?.();
                            return confirm;
                        },
                    },
                );
            await rejects(followUp(false), PlanInUse);
            equal(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            await plans.checkWriter(previous);

            await rejects(
                followUp(true, planRevision(plan), async () => {
                    await plans.advance(previous, { type: "validation", outcome: { status: "passed" } });
                }),
                /The saved Plan changed/,
            );
            equal(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            await rejects(plans.checkWriter(previous), /Plan lock lost/);
            const refreshedWriter = await plans.lock(plan.id, "Another Session");
            const refreshed = await plans.checkWriter(refreshedWriter);
            assert(planRevision(refreshed) !== planRevision(plan));
            equal(await followUp(true, planRevision(refreshed)), sessionId);
            await rejects(plans.checkWriter(refreshedWriter), /Plan lock lost/);
            await rejects(plans.lock(plan.id, "Concurrent Session between turns"), PlanInUse);
            let enteredEngineer = false;
            setModelResponseFactory(async () => {
                await rejects(plans.lock(plan.id, "Concurrent Session during the Engineer turn"), PlanInUse);
                enteredEngineer = true;
                return fauxAssistantMessage(fauxText("Ready to continue."));
            });
            equal((await runtime.promptUserTurn(sessionId, { initialRequest: "What is left to do?" })).ok, true);
            equal(enteredEngineer, true);
            await runtime.closeAllSessionsWhenIdle();
            await plans.unlock(await plans.lock(plan.id, "Later Session"));
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("SessionRuntime lazy materialization creates missing Project roots", async () => {
    ensureRuntimeModelFixture();
    const cwd = join(runtimeProjectRoot(), `lazy-missing-root-${crypto.randomUUID()}`);
    const runtime = createSessionRuntime({ sessionStore: null, ownerProcessKind: "test" });
    const created = await runtime.createSession({
        cwd,
        deferPersistenceUntilFirstMessage: true,
    });
    try {
        runtime.markPromptReadyAgent(created.sessionId, { agentName: "router" });
        const result = await runtime.promptUserTurn(created.sessionId, { initialRequest: "hello" });
        assertEquals(result.ok, true);
        assertEquals((await fsStat(cwd)).isDirectory(), true);
        assertEquals(typeof runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, "string");
    } finally {
        await runtime.closeAllSessionsWhenIdle?.();
    }
});

test("SessionRuntime keeps first-turn materialization failures retryable", async () => {
    ensureRuntimeModelFixture();
    const cwd = join(runtimeProjectRoot(), `lazy-file-root-${crypto.randomUUID()}`);
    await fsMkdir(cwd, { recursive: true });
    const runtime = createSessionRuntime({ sessionStore: null, ownerProcessKind: "test" });
    const created = await runtime.createSession({
        cwd,
        deferPersistenceUntilFirstMessage: true,
    });
    try {
        runtime.markPromptReadyAgent(created.sessionId, { agentName: "router" });
        await fsRm(cwd, { recursive: true });
        await fsWriteFile(cwd, "not a directory");
        await assertRejects(() => runtime.promptUserTurn(created.sessionId, { initialRequest: "first try" }), Error);
        assertEquals(runtime.getSessionSnapshot(created.sessionId)?.busy, false);
        assertEquals(runtime.getSessionSnapshot(created.sessionId)?.managed, null);
        await fsRm(cwd);
        await fsMkdir(cwd, { recursive: true });
        const result = await runtime.promptUserTurn(created.sessionId, { initialRequest: "retry" });
        assertEquals(result.ok, true);
        assertEquals(typeof runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, "string");
    } finally {
        await runtime.closeAllSessionsWhenIdle?.();
    }
});

test("SessionRuntime creates persisted Sessions outside Git without project runtime state", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-non-git-session-"));
    const runtime = createSessionRuntime({ ownerProcessKind: "test" });
    try {
        const created = await runtime.createSession({ cwd });
        assert(typeof created.sessionManagerId === "string");
        await assertRejects(() => fsStat(join(cwd, ".wld", "internal")), Error, "ENOENT");
    } finally {
        await runtime.closeAllSessionsWhenIdle();
        await fsRm(cwd, { recursive: true }).catch(() => {});
    }
});

test("SessionRuntime can defer managed creation cataloging until Agent readiness", async () => {
    const cwd = join(runtimeProjectRoot(), `deferred-${crypto.randomUUID()}`);
    await fsMkdir(cwd, { recursive: true });
    const home = getHomeDir();
    const store = openOwnerCoordinationStore({ dbPath: join(home, "owner-defer.sqlite3") });
    try {
        const project = store.projects.register({ root: cwd });

        const runtime = createSessionRuntime({
            sessionStore: store,
            ownerProcessKind: "test",
            ownerInstanceId: "runtime-test-owner",
        });
        const created = await runtime.createSession({
            cwd,
            deferPersistenceUntilFirstMessage: true,
        });
        try {
            assertEquals(created.sessionManagerId, null);
            assertEquals(runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, null);
            assertEquals(runtime.getSessionSnapshot(created.sessionId)?.managed, null);
            assertEquals(
                (await store.listProjectSessions(project.projectId)).sessions.some(
                    (session) => session.transcriptCwd === cwd,
                ),
                false,
            );
        } finally {
            runtime.closeSession(created.sessionId);
        }
    } finally {
        store.close();
    }
});

test("SessionRuntime creates a bare shell or initializes the requested Agent", async () => {
    ensureRuntimeModelFixture();
    const cwd = join(runtimeProjectRoot(), `create-session-${crypto.randomUUID()}`);
    await fsMkdir(cwd, { recursive: true });
    const runtime = createDefaultSessionRuntime({ ownerProcessKind: "test" });
    try {
        const shell = await runtime.createSession({ cwd });
        assert(shell.sessionManagerId);
        assertEquals(runtime.getSessionSnapshot(shell.sessionId)?.activeAgent, null);

        const ready = await runtime.createSession({ cwd, agentName: "guide" });
        assert(ready.sessionManagerId);
        assertEquals(runtime.getSessionSnapshot(ready.sessionId)?.activeAgent, "guide");

        const deferred = await runtime.createSession({
            cwd,
            agentName: "router",
            deferPersistenceUntilFirstMessage: true,
        });
        assertEquals(deferred.sessionManagerId, null);
        assertEquals(runtime.getSessionSnapshot(deferred.sessionId)?.activeAgent, "router");
        assertEquals(runtime.getSessionSnapshot(deferred.sessionId)?.managed, null);

        assertEquals((await runtime.promptUserTurn(deferred.sessionId, { initialRequest: "Hello." })).ok, true);
        assert(runtime.getSessionSnapshot(deferred.sessionId)?.sessionManagerId);
    } finally {
        await runtime.closeAllSessionsWhenIdle();
    }
});

test("SessionRuntime resumes the latest saved Session or the explicitly requested stable or Pi ID", async () => {
    ensureRuntimeModelFixture();
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-resume-session-"));
    const runtime = createDefaultSessionRuntime({ ownerProcessKind: "test" });
    try {
        assertEquals(await runtime.resumeSession({ cwd }), null);

        const saved: { piSessionId: string; runwieldSessionId: string; modified: Date }[] = [];
        for (const modified of [new Date("2026-07-02T00:00:00Z"), new Date("2026-07-01T00:00:00Z")]) {
            const created = await runtime.createSession({ cwd });
            const snapshot = runtime.getSessionSnapshot(created.sessionId);
            assert(snapshot?.sessionManagerId);
            assert(snapshot.managed?.runwieldSessionId);
            saved.push({
                piSessionId: snapshot.sessionManagerId,
                runwieldSessionId: snapshot.managed.runwieldSessionId,
                modified,
            });
            await runtime.closeSession(created.sessionId);
        }
        assertEquals(new Set(saved.map((session) => session.piSessionId)).size, 2);
        assertEquals(new Set(saved.map((session) => session.runwieldSessionId)).size, 2);

        for (const { piSessionId, runwieldSessionId, modified } of saved) {
            for (const sessionId of [runwieldSessionId, piSessionId]) {
                const resumed = await runtime.resumeSession({ cwd, sessionId });
                assertEquals(resumed.sessionManagerId, piSessionId);
                assertEquals(
                    runtime.getSessionSnapshot(resumed.sessionId)?.managed?.runwieldSessionId,
                    runwieldSessionId,
                );
                await runtime.closeSession(resumed.sessionId);
                assert(resumed.sessionPath);
                await fsUtimes(resumed.sessionPath, modified, modified);
            }
        }

        const first = saved[0]!;
        const second = saved[1]!;
        const expectLatest = async (piSessionId: string) => {
            const latest = await runtime.resumeSession({ cwd });
            assert(latest);
            assertEquals(latest.sessionManagerId, piSessionId);
            await runtime.closeSession(latest.sessionId);
        };

        await expectLatest(first.piSessionId);
        const store = openFileSessionStore();
        try {
            const secondRecord = store.getSessionById(second.runwieldSessionId);
            assert(secondRecord);
            const newest = new Date("2099-07-03T00:00:00Z");
            await fsUtimes(secondRecord.transcriptPath, newest, newest);
            await expectLatest(second.piSessionId);

            store.archiveSession(second.runwieldSessionId);
            await expectLatest(first.piSessionId);
            store.archiveSession(first.runwieldSessionId);
            assertEquals(await runtime.resumeSession({ cwd }), null);
            const archived = await runtime.resumeSession({ cwd, sessionId: second.runwieldSessionId });
            assertEquals(archived.sessionManagerId, second.piSessionId);
            await runtime.closeSession(archived.sessionId);
        } finally {
            store.close();
        }

        await assertRejects(
            () => runtime.resumeSession({ cwd, sessionId: "missing-session" }),
            Error,
            "No saved Session was found",
        );
    } finally {
        await runtime.closeAllSessionsWhenIdle();
        await removeTempDir(cwd);
    }
});

test("SessionRuntime does not apply dormant local mutations when Session evidence is absent", async () => {
    const sessionHost = new SessionHost();
    const session = sessionHost.createSession({
        id: "managed-pending-agent",
        cwd: runtimeProjectRoot(),
        sessionManager: null,
        managed: {
            runwieldSessionId: "rw-pending-agent",
            projectId: "project-pending-agent",
            piSessionId: "pi-pending-agent",
            transcriptPath: `${runtimeProjectRoot()}/transcript.jsonl`,
            generation: 3,
            acknowledgedGeneration: 3,
            name: "Pending Agent",
            activeAgent: "router",
            workflowContext: null,
        },
    });
    const home = getHomeDir();
    const store = openOwnerCoordinationStore({
        dbPath: join(home, `owner-no-authority-${crypto.randomUUID()}.sqlite3`),
    });
    const runtime = new SessionRuntime({
        sessionHost,
        sessionStore: store,
        ownerProcessKind: "test",
        ownerInstanceId: crypto.randomUUID(),
    });
    const changedAgents: string[] = [];
    runtime.subscribeSessionEvents(session.id, (event) => {
        if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
    });

    assertEquals((await runtime.switchAgent(session.id, { agentName: "engineer" })).error, "refresh_required");
    assertEquals(
        (await runtime.reconfigureSessionModel(session.id, "gpt-next", "test-provider")).error,
        "refresh_required",
    );
    assertEquals((await runtime.setSessionThinkingLevel(session.id, "high")).error, "refresh_required");

    const snapshot = runtime.getSessionSnapshot(session.id);

    assertEquals(changedAgents, []);
    assertEquals(session.getPendingManagedTurnIntent(), {});
    assertEquals(snapshot?.activeAgent, "router");
    assertEquals(snapshot?.activeModel, { model: "", provider: "" });
    assertEquals(snapshot?.thinkingLevel, "off");
    store.close();
});

test("SessionRuntime keeps dormant managed projection separate from runtime authority", () => {
    const sessionHost = new SessionHost();
    const session = sessionHost.createSession({
        id: "managed-authority-separation",
        cwd: runtimeProjectRoot(),
        sessionManager: null,
        managed: {
            runwieldSessionId: "rw-authority-separation",
            projectId: "project-authority-separation",
            piSessionId: "pi-authority-separation",
            transcriptPath: `${runtimeProjectRoot()}/transcript.jsonl`,
            generation: 9,
            acknowledgedGeneration: 9,
            name: "Managed Authority Separation",
            activeAgent: "router",
            model: "cached-model",
            provider: "cached-provider",
            thinkingLevel: "medium",
            workflowContext: { routingIntent: "PLANNED_CHANGE", complexity: "LOW" },
        },
    });
    const runtime = makeRuntime({ sessionHost });

    assertEquals(runtime.isManagedSessionDormant(session.id), true);
    assertEquals(runtime.getRuntimeActiveAgentName(session.id), null);
    assertEquals(runtime.getEffectiveAgentName(session.id), "router");
    assertEquals(runtime.getRuntimeActiveExecutionWorkflow(session.id), null);
    assertEquals(runtime.getSessionSnapshot(session.id)?.activeAgent, "router");
    assertEquals(runtime.getSessionSnapshot(session.id)?.activeModel, {
        model: "cached-model",
        provider: "cached-provider",
    });
    assertEquals(runtime.getSessionSnapshot(session.id)?.thinkingLevel, "medium");
    assertEquals(runtime.getSessionSnapshot(session.id)?.workflowContext, {
        canReopenPlanReview: false,
        liveQuestion: false,
        livePlanReview: false,
        liveCodeReview: false,
        liveReviewUrl: undefined,
        routingIntent: "PLANNED_CHANGE",
        complexity: "LOW",
    });

    assertEquals(session.getRootSessionManager?.(), null);

    assertEquals(runtime.getRuntimeActiveAgentName(session.id), null);
    assertEquals(runtime.getSessionSnapshot(session.id)?.activeAgent, "router");
});

test("SessionRuntime blocks dormant reload and compaction when Session evidence is absent", async () => {
    const sessionHost = new SessionHost();
    const session = sessionHost.createSession({
        id: "managed-reload-compact",
        cwd: runtimeProjectRoot(),
        sessionManager: null,
        managed: {
            runwieldSessionId: "rw-reload-compact",
            projectId: "project-reload-compact",
            piSessionId: "pi-reload-compact",
            transcriptPath: `${runtimeProjectRoot()}/transcript.jsonl`,
            generation: 3,
            acknowledgedGeneration: 3,
            name: "Managed Reload Compact",
            activeAgent: "router",
            workflowContext: null,
        },
    });
    const home = getHomeDir();
    const store = openOwnerCoordinationStore({ dbPath: join(home, `owner-no-reload-${crypto.randomUUID()}.sqlite3`) });
    const runtime = new SessionRuntime({
        sessionHost,
        sessionStore: store,
        ownerProcessKind: "test",
        ownerInstanceId: crypto.randomUUID(),
    });

    assertEquals((await runtime.reloadSession(session.id)).error, "refresh_required");
    assertEquals((await runtime.compactSession(session.id)).error, "refresh_required");
    store.close();
});

test("SessionRuntime reload preserves the canonical hidden-agent selection", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const cwd = runtimeProjectRoot();
    const sessionManager = SessionManager.create(cwd, getRunWieldSessionDir(cwd));
    const session = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd,
        sessionManager,
    });
    const customTool = {
        name: "slicer_finalize",
        label: "Finalize fixture",
        description: "Finalize child plans",
        parameters: { type: "object", properties: {} },
        execute: () =>
            Promise.resolve({
                content: [{ type: "text" as const, text: "ok" }],
                details: null,
            }),
    };
    await switchActiveAgent(session, {
        agentName: "slicer",
        subAgentDefinition: { id: agentRegistry.ids.isolated.SLICER },
        customTools: [customTool],
        toolNames: ["slicer_finalize"],
        sessionManager: session.getRootSessionManager() as SessionManager,
    });

    assertEquals(await runtime.reloadSession(session.id), { ok: true });
    const rebuilt = session.rootAgentState.readRebuildOptions();
    assertEquals(rebuilt?.subAgentDefinition, { id: agentRegistry.ids.isolated.SLICER });
    assertStrictEquals(rebuilt?.customTools?.[0], customTool);
    assertEquals(rebuilt?.toolNames?.includes("slicer_finalize"), true);
    assertEquals(session.getRootAgentName(), "slicer");
});

test("SessionRuntime emits the first user message before busy and persistence", async () => {
    ensureRuntimeModelFixture();
    const cwd = join(runtimeProjectRoot(), `first-message-order-${crypto.randomUUID()}`);
    await fsMkdir(cwd, { recursive: true });
    const runtime = createSessionRuntime({ sessionStore: null, ownerProcessKind: "test" });
    const created = await runtime.createSession({
        cwd,
        deferPersistenceUntilFirstMessage: true,
    });
    const events: string[] = [];
    let userEventCount = 0;
    let presentationTurnRanBeforePersistence = false;
    let resolvePresentationTurn = () => {};
    const presentationTurn = new Promise((resolve) => {
        resolvePresentationTurn = () => resolve(undefined);
    });
    runtime.subscribeSessionEvents(created.sessionId, (event) => {
        if (event.type === RuntimeEventTypes.USER_MESSAGE) {
            userEventCount += 1;
            events.push(`user:${runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId || "none"}`);
        }
        if (event.type === RuntimeEventTypes.BUSY_CHANGED && event.busy) {
            events.push(`busy:${runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId || "none"}`);
            setTimeout(() => {
                presentationTurnRanBeforePersistence =
                    runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId === null;
                resolvePresentationTurn();
            }, 0);
        }
        if (event.type === RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED) {
            events.push(`sync:${runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId || "none"}`);
        }
    });
    try {
        runtime.markPromptReadyAgent(created.sessionId, { agentName: "router" });
        const result = await runtime.promptUserTurn(created.sessionId, {
            initialRequest: "hello",
        });
        assertEquals(result.ok, true);
        await presentationTurn;
        assertEquals(userEventCount, 1);
        assertEquals(events.slice(0, 2), ["user:none", "busy:none"]);
        assertEquals(presentationTurnRanBeforePersistence, true);
        assert(events.some((event) => event.startsWith("sync:")));
    } finally {
        await runtime.closeAllSessionsWhenIdle?.();
    }
});

test("SessionRuntime clean agent starts and switches resolve each agent preset model", async () => {
    await withRuntimeCommandFixture(
        "runtime-router-engineer-preset-",
        async ({ homeDir, projectRoot, settingsPath }) => {
            await fsWriteFile(
                settingsPath,
                JSON.stringify({
                    activeModelPreset: "split-agents",
                    modelPresets: {
                        "split-agents": {
                            agents: {
                                router: { model: "runtime-command-fixture/router-model" },
                                engineer: { model: "runtime-command-fixture/engineer-model" },
                                guide: { model: "runtime-command-fixture/guide-model" },
                            },
                        },
                    },
                    notifications: { enabled: false },
                }),
            );
            await fsWriteFile(
                `${homeDir}/.wld/models.json`,
                JSON.stringify({
                    providers: {
                        "runtime-command-fixture": {
                            name: "Runtime Command Fixture Provider",
                            baseUrl: "http://127.0.0.1:0",
                            apiKey: "fixture-key",
                            api: "runtime-command-faux",
                            models: [
                                {
                                    id: "router-model",
                                    name: "Router Model",
                                    api: "runtime-command-faux",
                                    input: ["text", "image"],
                                    contextWindow: 128000,
                                    maxTokens: 4096,
                                },
                                {
                                    id: "engineer-model",
                                    name: "Engineer Model",
                                    api: "runtime-command-faux",
                                    input: ["text", "image"],
                                    contextWindow: 128000,
                                    maxTokens: 4096,
                                },
                                {
                                    id: "guide-model",
                                    name: "Guide Model",
                                    api: "runtime-command-faux",
                                    input: ["text", "image"],
                                    contextWindow: 128000,
                                    maxTokens: 4096,
                                },
                            ],
                        },
                    },
                }),
            );
            const sessionHost = new SessionHost();
            const runtime = makeRuntime({ sessionHost });
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, selectDefaultAgent: true });
            const hostedSession = sessionHost.getSession(sessionId);
            assert(hostedSession);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeModel, {
                provider: "runtime-command-fixture",
                model: "router-model",
            });

            const switched = await runtime.switchAgent(sessionId, { agentName: "engineer" });
            assertEquals(switched.ok, true);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeModel, {
                provider: "runtime-command-fixture",
                model: "engineer-model",
            });

            const guideSwitched = await runtime.switchAgent(sessionId, { agentName: "guide" });
            assertEquals(guideSwitched.ok, true);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeModel, {
                provider: "runtime-command-fixture",
                model: "guide-model",
            });
            await runtime.closeSession(sessionId);

            const { sessionId: directGuideSessionId } = await runtime.createSession({
                cwd: projectRoot,
                agentName: "guide",
            });
            assertEquals(runtime.getSessionSnapshot(directGuideSessionId)?.activeAgent, "guide");
            assertEquals(runtime.getSessionSnapshot(directGuideSessionId)?.activeModel, {
                provider: "runtime-command-fixture",
                model: "guide-model",
            });
            await runtime.closeSession(directGuideSessionId);
        },
    );
});

test("SessionRuntime prompt-ready metadata is limited to unpersisted new-session shells", async () => {
    ensureRuntimeModelFixture();
    const cwd = join(runtimeProjectRoot(), `prompt-ready-shell-${crypto.randomUUID()}`);
    await fsMkdir(cwd, { recursive: true });
    const runtime = createSessionRuntime({ sessionStore: null, ownerProcessKind: "test" });
    const created = await runtime.createSession({
        cwd,
        deferPersistenceUntilFirstMessage: true,
    });
    try {
        assertEquals(runtime.markPromptReadyAgent(created.sessionId, { agentName: "router" }).ok, true);
        assertEquals(runtime.getSessionSnapshot(created.sessionId)?.activeAgent, "router");
        const result = await runtime.promptUserTurn(created.sessionId, { initialRequest: "hello" });
        assertEquals(result.ok, true);
        assertEquals(typeof runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, "string");
        assertEquals(runtime.markPromptReadyAgent(created.sessionId, { agentName: "guide" }), {
            ok: false,
            error: "not_unpersisted_new_session",
        });
    } finally {
        await runtime.closeAllSessionsWhenIdle?.();
    }
});

export interface ManagedModelTurnSample {
    agent: string | null | undefined;
    prompt: string;
    model: string;
}

test("SessionRuntime releases managed activation after a completed TUI turn", async () => {
    await withRuntimeCommandFixture(
        "runtime-managed-turn-release-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const sessionHost = new SessionHost();
            const store = openFileSessionStore();
            const runtime = new SessionRuntime({
                sessionHost,
                sessionStore: store,
                ownsSessionStore: false,
                ownerProcessKind: "tui",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "guide" });
                const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                assert(managed);
                const before = store.inspectSessionActivation(managed.runwieldSessionId);
                setModelResponseFactory(() => fauxAssistantMessage(fauxText("The TUI turn finished.")));

                const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Continue from TUI." });

                assertEquals(result.ok, true);
                const inspected = store.inspectSessionActivation(managed.runwieldSessionId);
                assertEquals(inspected.activation?.state, "idle");
                assertEquals(inspected.generation?.generation, (before.generation?.generation ?? 0) + 1);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("SessionRuntime managed operation prefers persisted active agent over stale catalog summary", async () => {
    await withRuntimeCommandFixture(
        "runtime-stale-agent-summary-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const sessionHost = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "guide" });
                const hosted = sessionHost.getSession(sessionId);
                assert(hosted);
                const managed = hosted.getManagedMetadata();
                assert(managed);
                hosted.setManagedMetadata({ ...managed, activeAgent: "router", model: "stale-router-model" });
                const turns: ManagedModelTurnSample[] = [];
                setModelResponseFactory((context, _options, _state, model) => {
                    turns.push({
                        agent: runtime.getSessionSnapshot(sessionId)?.activeAgent,
                        prompt: getCurrentSystemPrompt(context.messages),
                        model: model.id,
                    });
                    return fauxAssistantMessage(fauxText("The saved Guide handled this turn."));
                });
                const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Continue explaining." });
                assertEquals(result.ok, true);
                assertEquals(turns.length, 1);
                assertEquals(turns[0].agent, "guide");
                assertEquals(turns[0].model, "fixture-model");
                assert(turns[0].prompt.includes("You are the Guide"));
                assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "guide");
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

export interface ManagedActivationSample {
    state: string | undefined;
    phase: string | null | undefined;
    writable: boolean;
}

test("SessionRuntime managed workflow operations hold activation during model execution and publish afterward", async () => {
    await withRuntimeCommandFixture(
        "runtime-operation-publication-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const store = openFileSessionStore();
            const sessionHost = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost,
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "guide" });
                const managed = sessionHost.getSession(sessionId)?.getManagedMetadata();
                assert(managed);
                const samples: ManagedActivationSample[] = [];
                setModelResponseFactory(() => {
                    const activation = store.inspectSessionActivation(managed.runwieldSessionId).activation;
                    samples.push({
                        state: activation?.state,
                        phase: activation?.phase,
                        writable: Boolean(sessionHost.getSession(sessionId)?.getRootSessionManager()),
                    });
                    return fauxAssistantMessage(fauxText("The isolated operation completed."));
                });
                await runtime.runIsolatedAgent(sessionId, { agentName: "guide", userRequest: "Inspect this project." });
                assertEquals(samples, [{ state: "active", phase: "turning", writable: true }]);
                const published = store.inspectSessionActivation(managed.runwieldSessionId);
                assertEquals(published.activation?.state, "idle");
                assertEquals(published.generation?.generation, (managed.generation ?? 0) + 1);
                assertEquals(published.generation?.byteLength, (await fsStat(managed.transcriptPath)).size);
                assertEquals(sessionHost.getSession(sessionId)?.getRootSessionManager(), null);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("SessionRuntime persists tutorial context before the first model turn and restores it dormant", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const cwd = runtimeProjectRoot();
    let contextSeenByModel = null;
    setRuntimeModelResponseFactories([
        () => {
            const active = runtime.listSessions()[0];
            contextSeenByModel = active?.tutorialContext || null;
            return fauxAssistantMessage(fauxText("Tutorial context observed."));
        },
    ]);
    const { sessionId } = await runtime.createSession({ cwd, agentName: "guide" });
    const initialTutorialContext = {
        version: 1,
        guidanceEnabled: true,
        shownExplanationIds: ["welcome", "welcome"],
        recapShown: false,
        planId: null,
    };
    try {
        const first = await runtime.promptUserTurn(sessionId, {
            initialRequest: "Start the tutorial.",
            initialTutorialContext,
        });
        assertEquals(first.ok, true);
        assertEquals(contextSeenByModel, { ...initialTutorialContext, shownExplanationIds: ["welcome"] });
        assertEquals(runtime.getSessionSnapshot(sessionId)?.managed?.dormant, true);

        const rejected = await runtime.updateTutorialContext(sessionId, { planId: "plan-1" });
        assertEquals(rejected, { ok: false, error: "tutorial_context_plan_association_required" });
        const association = await runtime.recordPlanAssociation(sessionId, {
            planId: "plan-1",
            planName: "example-plan",
            purpose: "planning",
        });
        assertEquals(association.ok, true);
        const updated = await runtime.updateTutorialContext(sessionId, {
            guidanceEnabled: false,
            shownExplanationIds: ["welcome", "plans", "plans"],
            recapShown: true,
            planId: "plan-1",
        });
        assertEquals(updated.ok, true);
        assertEquals(updated.tutorialContext, {
            version: 1,
            guidanceEnabled: false,
            shownExplanationIds: ["welcome", "plans"],
            recapShown: true,
            planId: "plan-1",
        });
        const runwieldSessionId = runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId;
        assert(runwieldSessionId);
        await runtime.closeAllSessions();

        const reloaded = makeRuntime();
        try {
            const loaded = await reloaded.resumeSession({
                cwd,
                sessionId: runwieldSessionId,
            });
            assertEquals(reloaded.getSessionSnapshot(loaded.sessionId)?.managed?.dormant, true);
            assertEquals(reloaded.getSessionSnapshot(loaded.sessionId)?.tutorialContext, updated.tutorialContext);
            assertEquals(
                reloaded.getSessionSnapshot(loaded.sessionId)?.planAssociations?.map((entry) => entry.planId),
                ["plan-1"],
            );
        } finally {
            await reloaded.closeAllSessions();
        }
    } finally {
        await runtime.closeAllSessions();
    }
});
