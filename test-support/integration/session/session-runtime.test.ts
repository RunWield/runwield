import { appendFile as fsAppendFile } from "node:fs/promises";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import { projectAggregateTranscript } from "@runwield/session-runtime/transcript";
import { approvalHash, openPlanStore, PlanInUse, planRevision } from "@runwield/plan-store";
import { cleanDeliveredPlan } from "@runwield/workflow/delivered-cleanup";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import { captureWorktreeTree, openRegistry, projectGit, projects } from "@runwield/projects";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";
import type { ExecutionSession } from "@runwield/session-runtime/host/native-agent-turns";
import { SessionHost, type AgentHandler } from "@runwield/session-runtime/host";
import { reviewLoadedPlanDirectly } from "@runwield/session-runtime/saved-plan-review";
import { requestSessionPlanReview } from "@runwield/session-runtime/plan-review";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { __resetSettingsForTests, setCustomSetting } from "@runwield/pi-ai/settings";
import { getHomeDir } from "@runwield/resources/home";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rename as fsRename,
    rm as fsRm,
    rmdir as fsRmdir,
    stat as fsStat,
    symlink as fsSymlink,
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
import {
    createRuntimeCommandLinkedWorktree,
    withRuntimeCommandFixture,
} from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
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
    assertEquals(runtime.getSessionSnapshot(created.sessionId)?.sessionStats, {
        assistantMessages: 0,
        userMessages: 0,
        toolCalls: 0,
        compactionCount: 0,
    });
    assertEquals(runtime.listSessions(), [runtime.getSessionSnapshot(created.sessionId)]);
    assertEquals("getActiveOnMessage" in runtime.listSessions()[0], false);
});

test("SessionRuntime snapshots use the hosted Session Name rather than the Pi segment name", () => {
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
    session.setSessionName("Renamed Session");
    sessionManager.appendSessionInfo("Older segment name");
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

test("SessionRuntime reopens append-only output saved before the first turn settles", async () => {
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
                assert(
                    loaded.replayEvents.some(
                        (event) => event.type === RuntimeEventTypes.USER_MESSAGE && event.text === "preserved output",
                    ),
                );
                assertEquals(runtime.getRuntimeActiveAgentName(loaded.sessionId), null);
                const report = await runtime.getSessionContextReport(loaded.sessionId);
                assert(report && report.ok !== false);
                assertEquals(report.categories.find(({ label }) => label === "Saved conversation")?.tokens, 4);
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

test("SessionRuntime replays saved backend failure after an interrupted turn", async () => {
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
            await runtime.closeSession(sessionId);
            const reopened = await runtime.resumeSession({ cwd, sessionId: managed.runwieldSessionId });
            assert(
                reopened.replayEvents.some(
                    (event) =>
                        event.type === RuntimeEventTypes.SYSTEM_STATUS &&
                        event.message === "Claude Code exited before completing the turn.",
                ),
            );
            assertEquals(reopened.sessionPath, segment.transcriptPath);
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
            store.close();
        }
    });
});

test("a native draft save links the managed Session by stable Plan ID across a rename", async () => {
    await withRuntimeCommandFixture("runtime-draft-link-", async ({ homeDir, projectRoot, setModelMessages }) => {
        const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "draft-link.sqlite3") });
        const runtime = createSessionRuntime({ sessionStore: store });
        const { plans } = openPlanStore(await projects.open(projectRoot));
        let reviews = 0;
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "planner" });
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction(request) {
                    if (request.type === "plan_review") reviews++;
                    throw new Error("Draft save should not request interaction.");
                },
            });
            setModelMessages([
                fauxAssistantMessage(fauxToolCall("write_plan", { name: "before-rename", body: "# Saved draft" })),
                fauxAssistantMessage(fauxText("Draft saved.")),
            ]);
            const result = await runtime.promptUserTurn(sessionId, {
                agentName: "planner",
                initialRequest: "Save as a draft only",
            });
            assert(result.ok, result.error ?? "Draft save failed");
            const snapshot = runtime.getSessionSnapshot(sessionId);
            const managed = snapshot?.managed;
            assert(managed);
            const draft = await plans.get("before-rename");
            equal(snapshot.workflowContext?.planId, draft.id);
            equal(snapshot.workflowContext?.planName, draft.name);
            const [link] = store.listSessionPlanAssociations(managed.runwieldSessionId);
            assert(link);
            equal(link.planId, draft.id);
            equal(link.purpose, "planning");
            equal(reviews, 0);
            equal(store.getLastPlanReview(managed.runwieldSessionId), null);
            await plans.write({ id: draft.id, name: "after-rename" });
            const associated = await runtime.listPlanAssociatedSessions(projectRoot, draft.id);
            assert(associated.some((candidate) => candidate.runwieldSessionId === managed.runwieldSessionId));
            equal((await plans.getById(link.planId)).name, "after-rename");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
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
                    assertEquals(typeof runtime.getSessionSnapshot(created.sessionId)?.sessionManagerId, "string");

                    const result = await runtime.runPlanningAgent(created.sessionId, {
                        agentName: "planner",
                        initialRequest: "Resume planning",
                        planName,
                        triageMeta: { planId, classification: "PLANNED_CHANGE", status: "legacy-unrecognized" },
                    });

                    assertEquals(result, { outcome: "no_call" });
                    const snapshot = runtime.getSessionSnapshot(created.sessionId);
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

for (const agentName of ["planner", "router"] as const) {
    test(`CORE-PLAN-10: ${agentName} starts planning from committed linked-checkout files and saves their target`, async () => {
        await withRuntimeCommandFixture(
            "planning-source-",
            async ({ projectRoot, alternateRoot, setModelResponseFactories }) => {
                await git(projectRoot, ["init", "-b", "main"]);
                await configureFixtureIdentity(projectRoot);
                await fsWriteFile(join(projectRoot, "login.txt"), "main-source\n");
                await git(projectRoot, ["add", "login.txt"]);
                await git(projectRoot, ["commit", "-m", "main source"]);
                const linked = join(alternateRoot, "linked");
                await git(projectRoot, ["worktree", "add", "-b", "feature/login", linked]);
                await fsWriteFile(join(linked, "login.txt"), "committed-login-source\n");
                await git(linked, ["commit", "-am", "login source"]);
                await fsWriteFile(join(linked, "staged.txt"), "pending staged\n");
                await git(linked, ["add", "staged.txt"]);
                await fsWriteFile(join(linked, "login.txt"), "pending unstaged\n");
                await fsWriteFile(join(linked, "untracked.txt"), "pending untracked\n");
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const store = openFileSessionStore();
                let runtime = createSessionRuntime({ sessionStore: store });
                try {
                    const { sessionId } = await runtime.createSession({ cwd: linked, agentName });
                    setModelResponseFactories([
                        ...(agentName === "router"
                            ? [
                                  () =>
                                      fauxAssistantMessage(
                                          fauxToolCall("triage_report", {
                                              routingIntent: "PLANNED_CHANGE",
                                              complexity: "MEDIUM",
                                              summary: "Plan login",
                                              sessionName: "Plan login",
                                          }),
                                      ),
                              ]
                            : []),
                        () => fauxAssistantMessage(fauxToolCall("read", { path: "login.txt" })),
                        ({ messages }) => {
                            const last = messages.at(-1);
                            assert(last?.role === "toolResult" && !last.isError);
                            match(JSON.stringify(last.content), /committed-login-source/);
                            return fauxAssistantMessage(
                                fauxToolCall("bash", {
                                    command:
                                        "git status --porcelain -- staged.txt login.txt untracked.txt; printf 'end-of-status'",
                                }),
                            );
                        },
                        ({ messages }) => {
                            const last = messages.at(-1);
                            assert(last?.role === "toolResult" && !last.isError);
                            assertStringIncludes(JSON.stringify(last.content), '"text":"end-of-status');
                            return fauxAssistantMessage(
                                fauxToolCall("write", { path: "planning-note.txt", content: "Keep this note." }),
                            );
                        },
                        () => fauxAssistantMessage(fauxText("I checked the login code.")),
                    ]);
                    const turn = await runtime.promptUserTurn(sessionId, {
                        initialRequest: "Plan an improvement to login.",
                    });
                    assertEquals(turn.ok, true);
                    assertEquals(await runtime.getLastAssistantText(sessionId), "I checked the login code.");
                    const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                    assert(managed);
                    assertEquals(await plans.list(), []);
                    await runtime.closeAllSessionsWhenIdle();

                    await git(linked, ["switch", "-c", "other-task"]);
                    await fsWriteFile(join(linked, "login.txt"), "other branch edits\n");
                    runtime = createSessionRuntime({ sessionStore: store });
                    if (agentName === "planner") {
                        const independent = await runtime.resumeSession({
                            cwd: linked,
                            sessionId: managed.runwieldSessionId,
                            independentOperation: true,
                        });
                        assert(independent);
                        setModelResponseFactories([
                            () => fauxAssistantMessage(fauxToolCall("read", { path: "login.txt" })),
                            ({ messages }) => {
                                const last = messages.at(-1);
                                assert(last?.role === "toolResult" && !last.isError);
                                match(JSON.stringify(last.content), /other branch edits/);
                                return fauxAssistantMessage(fauxText("Independent read completed."));
                            },
                        ]);
                        await runtime.promptUserTurn(independent.sessionId, {
                            initialRequest: "Read the file in this operation.",
                        });
                        assertEquals(
                            await runtime.getLastAssistantText(independent.sessionId),
                            "Independent read completed.",
                        );
                        await runtime.closeSession(independent.sessionId);
                    }
                    const resumed = await runtime.resumeSession({ cwd: linked, sessionId: managed.runwieldSessionId });
                    assert(resumed);
                    if (agentName === "router") {
                        runtime.setInteractionAdapter(resumed.sessionId, {
                            supportsInteraction: () => true,
                            requestInteraction(request) {
                                equal(request.type, "plan_review");
                                assertEquals(request._meta?.triageMeta?.delivery, {
                                    kind: "git",
                                    target: "feature/login",
                                    merge: "user",
                                });
                                return Promise.resolve({
                                    outcome: "accepted",
                                    _meta: { approved: true, approvalAction: "save" },
                                });
                            },
                        });
                    }
                    setModelResponseFactories([
                        () => fauxAssistantMessage(fauxToolCall("read", { path: "planning-note.txt" })),
                        ({ messages }) => {
                            const last = messages.at(-1);
                            assert(last?.role === "toolResult" && !last.isError);
                            match(JSON.stringify(last.content), /Keep this note/);
                            return fauxAssistantMessage(
                                fauxToolCall("grep", { path: "login.txt", pattern: "committed-login-source" }),
                            );
                        },
                        ({ messages }) => {
                            const last = messages.at(-1);
                            assert(last?.role === "toolResult" && !last.isError);
                            match(JSON.stringify(last.content), /login.txt:1: committed-login-source/);
                            return agentName === "planner"
                                ? fauxAssistantMessage(
                                      fauxToolCall("write_plan", { name: "login-plan", body: "# Login plan" }),
                                  )
                                : fauxAssistantMessage(
                                      fauxToolCall("write_plan", {
                                          mode: "review",
                                          name: "login-plan",
                                          body: "# Login plan",
                                      }),
                                  );
                        },
                        () => fauxAssistantMessage(fauxText("I saved the draft.")),
                    ]);
                    assertEquals(
                        (await runtime.promptUserTurn(resumed.sessionId, { initialRequest: "Save the draft." })).ok,
                        true,
                    );
                    const plan = await plans.get("login-plan");
                    assertEquals(plan.settings.targetBranch, "feature/login");
                    if (agentName === "router") assertEquals(plan.state.approvedHash, approvalHash(plan.body));
                    const checkout = await projectGit.worktree(project, plan.id);
                    assert(checkout && checkout.id !== plan.id);
                    assertEquals(checkout.branch, checkout.ownedBranch);
                    assertEquals(await fsReadFile(join(checkout.path, "planning-note.txt"), "utf8"), "Keep this note.");
                    assertEquals(await fsReadFile(join(linked, "login.txt"), "utf8"), "other branch edits\n");
                    await rejects(fsReadFile(join(linked, "planning-note.txt")), { code: "ENOENT" });
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                }
            },
        );
    });
}

for (const { agentName, type, branch, autoMerge } of [
    { agentName: "architect", type: "epic", branch: "epic/reviewed", autoMerge: false },
    { agentName: "planner", type: "change", branch: "plan/reviewed", autoMerge: false },
    { agentName: "planner", type: "change", branch: "plan/reviewed", autoMerge: true },
] as const) {
    test(`CORE-PLAN-11: ${agentName} keeps its worktree at review (automatic merge: ${autoMerge})`, async () => {
        await withRuntimeCommandFixture(
            "review-branch-",
            async ({ projectRoot, alternateRoot, setModelResponseFactories }) => {
                await git(projectRoot, ["init", "-b", "main"]);
                await configureFixtureIdentity(projectRoot);
                await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
                const base = await git(projectRoot, ["rev-parse", "HEAD"]);
                const launch = type === "epic" ? join(alternateRoot, "epic-author") : projectRoot;
                if (type === "epic") {
                    await git(projectRoot, ["worktree", "add", "-b", "feature/epic-author", launch]);
                    await git(launch, ["commit", "--allow-empty", "-m", "Feature work"]);
                }
                const launchHead = await git(launch, ["rev-parse", "HEAD"]);
                await workflowExecutionPreferences.update(projectRoot, "project", {
                    key: "autoMergePlansIntoTargetBranch",
                    enabled: autoMerge,
                });
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const store = openFileSessionStore();
                const runtime = createSessionRuntime({ sessionStore: store });
                try {
                    const { sessionId } = await runtime.createSession({ cwd: launch, agentName });
                    let planningPath = "";
                    let planningHead = "";
                    let reviewOpened = false;
                    runtime.setInteractionAdapter(sessionId, {
                        supportsInteraction: () => true,
                        async requestInteraction(request) {
                            equal(request.type, "plan_review");
                            const plan = await plans.get("reviewed");
                            const tree = await projectGit.worktree(project, plan.id);
                            equal(tree?.path, planningPath);
                            equal(tree?.branch, branch);
                            equal(await git(planningPath, ["rev-parse", "HEAD"]), planningHead);
                            equal(await git(planningPath, ["show", ":notes.txt"]), "staged notes");
                            equal(await fsReadFile(join(planningPath, "notes.txt"), "utf8"), "unstaged notes");
                            equal(await git(projectRoot, ["symbolic-ref", "--short", "HEAD"]), "main");
                            equal(await git(projectRoot, ["rev-parse", "HEAD"]), base);
                            equal(await git(launch, ["rev-parse", "HEAD"]), launchHead);
                            equal(await git(projectRoot, ["branch", "--list", "wld/*"]), "");
                            reviewOpened = true;
                            return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
                        },
                    });
                    setModelResponseFactories([
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("write_plan", { name: "reviewed", body: "# Plan", type }),
                            ),
                        async () => {
                            const plan = await plans.get("reviewed");
                            const tree = await projectGit.worktree(project, plan.id);
                            assert(tree);
                            planningPath = tree.path;
                            match(tree.branch, /^wld\//);
                            equal(await git(planningPath, ["rev-parse", "HEAD"]), base);
                            await git(planningPath, ["commit", "--allow-empty", "-m", "Planning checkpoint"]);
                            planningHead = await git(planningPath, ["rev-parse", "HEAD"]);
                            await fsWriteFile(join(planningPath, "notes.txt"), "staged notes");
                            await git(planningPath, ["add", "notes.txt"]);
                            await fsWriteFile(join(planningPath, "notes.txt"), "unstaged notes");
                            return fauxAssistantMessage(fauxToolCall("write_plan", { id: plan.id, mode: "review" }));
                        },
                    ]);
                    equal(
                        (await runtime.promptUserTurn(sessionId, { initialRequest: "Write and submit the Plan." })).ok,
                        true,
                    );
                    assert(reviewOpened);
                    await runtime.closeSession(sessionId);
                    if (type === "epic") return;

                    const plan = await plans.get("reviewed");
                    const attempt = await (
                        await openCheckoutWorkflow({ cwd: projectRoot, planId: plan.id, planName: plan.name })
                    ).startOrResume();
                    try {
                        const { executionCwd, worktreeBranch, writer, executionId } = attempt.state;
                        assert(executionCwd && writer && executionId);
                        equal(executionCwd, planningPath);
                        equal(worktreeBranch, branch);
                        await attempt.acceptCompletion({});
                        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                        await plans.advance(writer, { type: "set_status", status: "reviewed" });
                        const approvedHash = approvalHash(plan.body);
                        await publishValidatedPlan(project, writer, executionId, approvedHash, {
                            expectedTree: await captureWorktreeTree(executionCwd),
                        });
                        const finished = await finishPlanPublication(project, writer, executionId, approvedHash);
                        const publication = finished.state.publication;
                        assert(publication.status === "published");
                        equal(publication.landingBranch, autoMerge ? "main" : branch);
                        equal(
                            await git(projectRoot, ["show", `${publication.landingBranch}:notes.txt`]),
                            "unstaged notes",
                        );
                        if (!autoMerge) equal(await git(projectRoot, ["rev-parse", "refs/heads/main"]), base);
                    } finally {
                        await attempt.release();
                    }
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                }
            },
        );
    });
}

test("validation retries a repaired Planner worktree whose branch registration is missing", async () => {
    await withRuntimeCommandFixture(
        "retry-legacy-planner-",
        async ({ projectRoot, setModelMessages, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const draft = await plans.write({ name: "retry", body: "# Plan" });
            const tree = await projectGit.createPlanningCheckout(project, {
                sessionId: "planning-session",
                targetBranch: "main",
                startCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                planId: draft.id,
            });
            const plan = await plans.approve(draft.id, approvalHash(draft.body));
            const checkout = await openCheckoutWorkflow({ cwd: projectRoot, planId: plan.id, planName: plan.name });
            const attempt = await checkout.startOrResume();
            await fsWriteFile(join(tree.path, "repair.txt"), "broken");
            await git(tree.path, ["add", "repair.txt"]);
            await git(tree.path, ["commit", "-m", "Implement Plan"]);
            await attempt.acceptCompletion({});
            await attempt.release();
            const head = await git(tree.path, ["rev-parse", "HEAD"]);
            await setCustomSetting("codereview", "none", "project", projectRoot);
            await workflowExecutionPreferences.update(projectRoot, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            await setCustomSetting(
                "verification_command",
                [
                    `test "$(pwd -P)" = ${JSON.stringify(await fsRealpath(tree.path))}`,
                    `test "$(git branch --show-current)" = ${tree.branch}`,
                    `test "$(git rev-parse HEAD)" = ${head}`,
                    'test "$(cat repair.txt)" = repaired',
                ].join(" && "),
                "project",
                projectRoot,
            );
            const store = openFileSessionStore();
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                const validate = (id: string) =>
                    runtime.runValidation(id, { planName: plan.name, triageMeta: { planId: plan.id } });
                setModelMessages([fauxAssistantMessage(fauxText("CI needs a repair."))]);
                await validate(sessionId);
                const failed = await plans.get(plan.id);
                equal(failed.state.validation.status, "failed");
                await runtime.closeSession(sessionId);

                await fsWriteFile(join(tree.path, "repair.txt"), "repaired");
                const registry = openRegistry(project);
                const entry = await registry.get(plan.id);
                await fsWriteFile(
                    join(project.path, "registry.json"),
                    JSON.stringify({ [plan.id]: { ...entry, branch: undefined } }),
                );
                const retry = await runtime.createSession({ cwd: projectRoot });
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("task_completed", { message: "- The checkout contains the repair." }),
                        ),
                    async () => {
                        equal((await registry.get(plan.id))?.branch, tree.branch);
                        return fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "repair.txt" }),
                        );
                    },
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                ]);
                const result = await validate(retry.sessionId);
                equal(result?.kind, "verified", JSON.stringify(result));
                const verified = await plans.get(plan.id);
                equal(verified.state.executionId, failed.state.executionId);
                assertEquals(verified.state.execution, failed.state.execution);
                equal(verified.state.validation.status, "passed");
                equal(verified.validationCounts?.ciRuns, (failed.validationCounts?.ciRuns ?? 0) + 1);
                const publication = verified.state.publication;
                assert(publication.status === "published");
                equal(await git(projectRoot, ["show", `${publication.commit}:repair.txt`]), "repaired");
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("CORE-TUI-11: routed Quick Fix writes and validates in the linked launch checkout", async () => {
    await withRuntimeCommandFixture("quick-fix-launch-checkout-", async (fixture) => {
        const { projectRoot, alternateRoot, setModelMessages, setModelResponseFactories } = fixture;
        const linked = join(alternateRoot, "launch");
        await createRuntimeCommandLinkedWorktree(projectRoot, linked);
        await fsWriteFile(join(linked, "README.md"), "Linked launch edits\n");
        await setCustomSetting("verification_command", "pwd > validation-cwd.txt", "project", linked);
        const store = openFileSessionStore();
        const runtime = createSessionRuntime({ sessionStore: store });
        try {
            const { sessionId } = await runtime.createSession({ cwd: linked, agentName: "planner" });
            setModelMessages([
                fauxAssistantMessage(fauxToolCall("write", { path: "plan-note.txt", content: "Planning only" })),
                fauxAssistantMessage(fauxText("Planning note saved.")),
            ]);
            assertEquals(
                (await runtime.promptUserTurn(sessionId, { initialRequest: "Make a planning note." })).ok,
                true,
            );
            const planning = runtime.getSessionSnapshot(sessionId)?.cwd;
            assert(planning && planning !== projectRoot && planning !== linked);
            await runtime.switchAgent(sessionId, { agentName: "router", releaseActiveWorkflow: true });
            const changes: Extract<SessionRuntimeEvent, { type: "agent_changed" }>[] = [];
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.AGENT_CHANGED && event.checkoutChange) changes.push(event);
            });
            setModelResponseFactories([
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("triage_report", {
                            routingIntent: "QUICK_FIX",
                            complexity: "LOW",
                            summary: "Fix the file",
                        }),
                    ),
                () => {
                    equal(changes.length, 1);
                    assertEquals(changes[0].checkoutChange, { from: planning, to: linked });
                    equal(changes[0].agentName, "engineer");
                    return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }));
                },
                ({ messages }) => {
                    match(JSON.stringify(messages.at(-1)), /Linked launch edits/);
                    return fauxAssistantMessage(fauxToolCall("write", { path: "fix.txt", content: "Quick Fix edits" }));
                },
                () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Fixed the file." })),
            ]);
            assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Make the small fix." })).ok, true);
            await rejects(fsReadFile(join(planning, "fix.txt")), { code: "ENOENT" });
            assertEquals(await fsReadFile(join(linked, "fix.txt"), "utf8"), "Quick Fix edits");
            assertEquals((await fsReadFile(join(linked, "validation-cwd.txt"), "utf8")).trim(), linked);
            assertEquals(await fsReadFile(join(planning, "plan-note.txt"), "utf8"), "Planning only");
            await rejects(fsReadFile(join(projectRoot, "fix.txt")), { code: "ENOENT" });
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("read", { path: "fix.txt" })),
                ({ messages }) => {
                    match(JSON.stringify(messages.at(-1)), /Quick Fix edits/);
                    return fauxAssistantMessage(fauxText("The fix is still here."));
                },
            ]);
            equal((await runtime.promptUserTurn(sessionId, { initialRequest: "Check the fix." })).ok, true);
            equal(await runtime.getLastAssistantText(sessionId), "The fix is still here.");
            equal(changes.length, 1);
            equal(
                (await runtime.switchAgent(sessionId, { agentName: "architect", releaseActiveWorkflow: true })).ok,
                true,
            );
            equal(changes.length, 2);
            equal(changes[1].checkoutChange?.to, planning);
            assertStringIncludes(changes[1].checkoutChange?.releaseMessage ?? "", "There is no resumable Plan");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});

for (const entrance of ["selection", "direct", "router"] as const) {
    test(`CORE-EPIC-8: Architect uses the default branch from a linked checkout (${entrance})`, async () => {
        await withRuntimeCommandFixture(
            "select-architect-",
            async ({ projectRoot, alternateRoot, setModelResponse, setModelResponseFactories }) => {
                const linked = join(alternateRoot, "launch");
                await createRuntimeCommandLinkedWorktree(projectRoot, linked);
                await fsWriteFile(join(linked, "README.md"), "Committed linked source\n");
                await git(linked, ["commit", "-am", "Linked source"]);
                await fsWriteFile(join(linked, "README.md"), "Unstaged launch edit\n");
                await fsWriteFile(join(linked, "staged.txt"), "Staged launch edit\n");
                await git(linked, ["add", "staged.txt"]);
                await fsWriteFile(join(linked, "untracked.txt"), "Untracked launch edit\n");
                const defaultHead = await git(projectRoot, ["rev-parse", "refs/heads/main"]);
                const linkedHead = await git(linked, ["rev-parse", "HEAD"]);
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const runtime = createSessionRuntime();
                try {
                    const { sessionId } = await runtime.createSession({
                        cwd: linked,
                        agentName: entrance === "direct" ? "architect" : "router",
                        deferPersistenceUntilFirstMessage: entrance === "selection",
                    });
                    if (entrance === "selection") {
                        setModelResponse("We discussed the design constraints.");
                        await runtime.promptUserTurn(sessionId, {
                            initialRequest: "Keep the design constraints in mind.",
                        });
                        equal(
                            (
                                await runtime.switchAgent(sessionId, {
                                    agentName: "architect",
                                    releaseActiveWorkflow: true,
                                })
                            ).ok,
                            true,
                        );
                    }
                    let reviewed = false;
                    runtime.setInteractionAdapter(sessionId, {
                        supportsInteraction: () => true,
                        requestInteraction(request) {
                            equal(request.type, "plan_review");
                            reviewed = true;
                            return Promise.resolve({
                                outcome: "accepted",
                                _meta: { approved: true, approvalAction: "save" },
                            });
                        },
                    });
                    setModelResponseFactories([
                        ...(entrance === "router"
                            ? [
                                  () =>
                                      fauxAssistantMessage(
                                          fauxToolCall("triage_report", {
                                              routingIntent: "PROJECT",
                                              complexity: "HIGH",
                                              summary: "Design an Epic",
                                              sessionName: "Design an Epic",
                                          }),
                                      ),
                              ]
                            : []),
                        ({ messages }) => {
                            if (entrance === "selection")
                                match(JSON.stringify(messages), /We discussed the design constraints/);
                            return fauxAssistantMessage(fauxToolCall("read", { path: "README.md" }));
                        },
                        ({ messages }) => {
                            match(JSON.stringify(messages.at(-1)), /# Fixture/);
                            return fauxAssistantMessage(
                                fauxToolCall("bash", {
                                    command:
                                        "git status --porcelain -- README.md staged.txt untracked.txt; printf 'end'; printf 'Architect notes' > architect-notes.txt",
                                }),
                            );
                        },
                        ({ messages }) => {
                            assertStringIncludes(JSON.stringify(messages.at(-1)), '"text":"end');
                            return fauxAssistantMessage(
                                fauxToolCall("write_plan", {
                                    mode: "review",
                                    name: "isolated-epic",
                                    type: "epic",
                                    body: "# Isolated Epic",
                                }),
                            );
                        },
                    ]);
                    const turn = await runtime.promptUserTurn(sessionId, {
                        initialRequest: "Read the code before designing.",
                    });
                    assert(turn.ok, turn.error ?? "Architect turn failed");
                    assert(reviewed, "Architect did not open Epic review");
                    const epic = await plans.get("isolated-epic");
                    const tree = await projectGit.worktree(project, epic.id);
                    assert(tree, "Epic review must keep the managed planning worktree");
                    const path = await fsRealpath(tree.path);
                    assert(path !== (await fsRealpath(projectRoot)) && path !== (await fsRealpath(linked)));
                    equal(await git(path, ["rev-parse", "HEAD"]), defaultHead);
                    equal(tree.branch, "epic/isolated-epic");
                    equal(await fsReadFile(join(path, "architect-notes.txt"), "utf8"), "Architect notes");
                    equal(await git(projectRoot, ["branch", "--list", "wld/*"]), "");
                    await rejects(fsReadFile(join(projectRoot, "architect-notes.txt")), { code: "ENOENT" });
                    await rejects(fsReadFile(join(linked, "architect-notes.txt")), { code: "ENOENT" });
                    equal(await git(projectRoot, ["branch", "--show-current"]), "main");
                    equal(await git(projectRoot, ["rev-parse", "HEAD"]), defaultHead);
                    equal(await git(linked, ["branch", "--show-current"]), "fixture-linked");
                    equal(await git(linked, ["rev-parse", "HEAD"]), linkedHead);
                    equal(await fsReadFile(join(linked, "README.md"), "utf8"), "Unstaged launch edit\n");
                    equal(await git(linked, ["show", ":staged.txt"]), "Staged launch edit");
                    equal(await fsReadFile(join(linked, "untracked.txt"), "utf8"), "Untracked launch edit\n");
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                }
            },
        );
    });
}

test("CORE-TUI-12: planning roles reuse their files across Engineer selection and cold resume", async () => {
    await withRuntimeCommandFixture(
        "agent-checkout-round-trip-",
        async ({ projectRoot, alternateRoot, setModelMessages, setModelResponseFactories }) => {
            const linked = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, linked);
            await fsWriteFile(join(linked, "README.md"), "Linked launch edit\n");
            const store = openFileSessionStore();
            let runtime = createSessionRuntime({ sessionStore: store });
            const read = async (sessionId: string, path: string, expected: RegExp) => {
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("read", { path })),
                    ({ messages }) => {
                        match(JSON.stringify(messages.at(-1)), expected);
                        return fauxAssistantMessage(fauxText("Read the expected files."));
                    },
                ]);
                await runtime.promptUserTurn(sessionId, { initialRequest: `Read ${path}.` });
                equal(await runtime.getLastAssistantText(sessionId), "Read the expected files.");
            };
            try {
                const { sessionId } = await runtime.createSession({ cwd: linked, agentName: "planner" });
                setModelMessages([
                    fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "Planning-only notes" })),
                    fauxAssistantMessage(fauxText("Planning notes saved.")),
                ]);
                await runtime.promptUserTurn(sessionId, { initialRequest: "Save notes for planning." });
                const saved = runtime.getSessionSnapshot(sessionId);
                assert(saved?.managed && saved.cwd !== linked);
                const planning = saved.cwd;
                const savedId = saved.managed.runwieldSessionId;
                const resume = async () => {
                    await runtime.closeAllSessionsWhenIdle();
                    runtime = createSessionRuntime({ sessionStore: store });
                    const resumed = await runtime.resumeSession({
                        cwd: projectRoot,
                        sessionId: savedId,
                    });
                    assert(resumed);
                    return resumed;
                };
                const changes: Extract<SessionRuntimeEvent, { type: "agent_changed" }>[] = [];
                runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.AGENT_CHANGED && event.checkoutChange) changes.push(event);
                });
                const select = (id: string, agentName: string) =>
                    runtime.switchAgent(id, { agentName, releaseActiveWorkflow: true });
                equal((await select(sessionId, "architect")).ok, true);
                await read(sessionId, "notes.txt", /Planning-only notes/);
                equal(changes.length, 0);
                equal((await select(sessionId, "engineer")).ok, true);
                assertEquals(
                    changes.map(({ checkoutChange }) => checkoutChange),
                    [{ from: planning, to: linked }],
                );
                equal(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
                await read(sessionId, "README.md", /Linked launch edit/);
                setModelMessages([
                    fauxAssistantMessage(
                        fauxToolCall("write", { path: "implementation.txt", content: "Engineer-only edits" }),
                    ),
                    fauxAssistantMessage(fauxText("Saved the implementation.")),
                ]);
                await runtime.promptUserTurn(sessionId, { initialRequest: "Save the implementation." });
                equal(await fsReadFile(join(linked, "implementation.txt"), "utf8"), "Engineer-only edits");
                await rejects(fsReadFile(join(planning, "implementation.txt")), { code: "ENOENT" });
                equal(await git(linked, ["branch", "--show-current"]), "fixture-linked");
                const engineer = await resume();
                equal(engineer.cwd, linked);
                equal(runtime.getSessionSnapshot(engineer.sessionId)?.activeAgent, "engineer");
                await read(engineer.sessionId, "implementation.txt", /Engineer-only edits/);
                equal((await select(engineer.sessionId, "planner")).ok, true);
                await read(engineer.sessionId, "notes.txt", /Planning-only notes/);
                const planner = await resume();
                equal(planner.cwd, planning);
                equal(runtime.getSessionSnapshot(planner.sessionId)?.activeAgent, "planner");
                await read(planner.sessionId, "notes.txt", /Planning-only notes/);
                assert(
                    planner.replayEvents.some(
                        (event) =>
                            event.type === RuntimeEventTypes.USER_MESSAGE && event.text === "Save notes for planning.",
                    ),
                );

                equal((await select(planner.sessionId, "engineer")).ok, true);
                let notices = 0;
                runtime.subscribeSessionEvents(planner.sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.AGENT_CHANGED && event.checkoutChange) notices++;
                });
                await fsRename(planning, join(alternateRoot, "unavailable-planning"));
                await rejects(select(planner.sessionId, "planner"), (error: Error) => error.message.includes(planning));
                equal(notices, 0);
                equal(runtime.getSessionSnapshot(planner.sessionId)?.cwd, linked);
                equal(runtime.getEffectiveAgentName(planner.sessionId), "engineer");
                await read(planner.sessionId, "implementation.txt", /Engineer-only edits/);
                await rejects(fsStat(planning), { code: "ENOENT" });
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("CORE-TUI-11: Engineer uses the launch checkout after releasing an execution segment", async () => {
    await withRuntimeCommandFixture(
        "released-execution-checkout-",
        async ({ projectRoot, alternateRoot, setModelMessages }) => {
            const launch = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const plan = await plans.write({
                name: "delivery",
                body: "Deliver the change.",
            });
            await plans.approve(plan.id, approvalHash(plan.body));
            const workflow = await openCheckoutWorkflow({
                cwd: projectRoot,
                planId: plan.id,
                planName: plan.name,
            });
            const attempt = await workflow.startOrResume();
            const execution = attempt.state.executionCwd;
            assert(execution);
            const runtime = createSessionRuntime();
            try {
                const { sessionId } = await runtime.createSession({
                    cwd: launch,
                    agentName: "engineer",
                });
                const saved = runtime.getSessionSnapshot(sessionId)?.managed;
                assert(saved);
                await runtime.rollManagedSessionSegment(sessionId, {
                    kind: "execution",
                    transcriptCwd: execution,
                    continuation: null,
                });
                await runtime.setActiveExecutionWorkflow(sessionId, {
                    ...attempt.state,
                    writer: undefined,
                });
                equal(
                    (
                        await runtime.switchAgent(sessionId, {
                            agentName: "engineer",
                            releaseActiveWorkflow: true,
                        })
                    ).ok,
                    true,
                );
                equal(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
                await runtime.closeSession(sessionId);
                const resumed = await runtime.resumeSession({
                    cwd: projectRoot,
                    sessionId: saved.runwieldSessionId,
                });
                assert(resumed);
                equal(resumed.cwd, launch);
                equal(
                    (
                        await runtime.runLocalShellCommand(resumed.sessionId, {
                            command: "printf launch > command.txt",
                        })
                    ).ok,
                    true,
                );
                setModelMessages([
                    fauxAssistantMessage(
                        fauxToolCall("write", {
                            path: "direct.txt",
                            content: "Direct Engineer edit",
                        }),
                    ),
                    fauxAssistantMessage(fauxText("Saved.")),
                ]);
                equal(
                    (
                        await runtime.promptUserTurn(resumed.sessionId, {
                            initialRequest: "Save the direct edit.",
                        })
                    ).ok,
                    true,
                );
                equal(await fsReadFile(join(launch, "direct.txt"), "utf8"), "Direct Engineer edit");
                equal(await fsReadFile(join(launch, "command.txt"), "utf8"), "launch");
                await rejects(fsStat(join(execution, "direct.txt")), {
                    code: "ENOENT",
                });
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                await attempt.release();
            }
        },
    );
});

test("a saved Planner Session reopens in the primary checkout after another Session delivers its Plan", async () => {
    await withRuntimeCommandFixture(
        "delivered-planning-checkout-",
        async ({ projectRoot, alternateRoot, setModelMessages }) => {
            const launch = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const runtime = createSessionRuntime();
            try {
                const { sessionId } = await runtime.createSession({ cwd: launch, agentName: "planner" });
                setModelMessages([
                    fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft." })),
                    fauxAssistantMessage(fauxText("Draft saved.")),
                ]);
                equal((await runtime.promptUserTurn(sessionId, { initialRequest: "Save a draft." })).ok, true);
                const snapshot = runtime.getSessionSnapshot(sessionId);
                assert(snapshot?.managed);
                const plan = await plans.get("original");
                const worktree = await projectGit.worktree(project, plan.id);
                assert(worktree);
                await runtime.closeSession(sessionId);

                const writer = await plans.lock(plan.id, "Another Session");
                try {
                    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
                    const baseCommit = await git(project.root, ["rev-parse", "main"]);
                    await plans.start(writer, planRevision(approved), {
                        mode: "worktree",
                        baseBranch: "main",
                        baseCommit,
                        baselineTree: await git(project.root, ["rev-parse", "main^{tree}"]),
                    });
                    await fsWriteFile(join(worktree.path, "delivered.txt"), "Delivered.\n");
                    await git(worktree.path, ["add", "delivered.txt"]);
                    await git(worktree.path, ["commit", "-m", "Deliver change"]);
                    const commit = await git(worktree.path, ["rev-parse", "HEAD"]);
                    await plans.advance(writer, { type: "implement", commit });
                    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                    await plans.advance(writer, { type: "set_status", status: "reviewed" });
                    await git(project.root, ["merge", "--ff-only", worktree.branch]);
                    await plans.advance(writer, {
                        type: "publication",
                        outcome: { status: "published", commit, landingBranch: "main" },
                    });
                    await plans.advance(writer, { type: "verify", at: new Date().toISOString() });
                    const cleanup = await cleanDeliveredPlan(project, writer);
                    equal(cleanup.kind, "removed", JSON.stringify(cleanup));
                    await rejects(fsStat(worktree.path), { code: "ENOENT" });
                } finally {
                    await plans.unlock(writer);
                }
                const resumed = await runtime.resumeSession({
                    cwd: launch,
                    sessionId: snapshot.managed.runwieldSessionId,
                });
                assert(resumed);
                equal(resumed.cwd, project.root);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

for (const failure of ["registry loss", "foreign checkout"] as const) {
    test(`CORE-TUI-12: planning refuses to replace its recorded checkout after ${failure}`, async () => {
        await withRuntimeCommandFixture(
            "unavailable-planning-checkout-",
            async ({ projectRoot, alternateRoot, setModelResponse, setModelResponseFactory }) => {
                const launch = join(alternateRoot, "launch");
                await createRuntimeCommandLinkedWorktree(projectRoot, launch);
                const project = await projects.open(projectRoot);
                const runtime = createSessionRuntime();
                try {
                    const { sessionId } = await runtime.createSession({
                        cwd: launch,
                        agentName: "planner",
                    });
                    setModelResponse("Planning started.");
                    equal(
                        (
                            await runtime.promptUserTurn(sessionId, {
                                initialRequest: "Inspect the project.",
                            })
                        ).ok,
                        true,
                    );
                    const snapshot = runtime.getSessionSnapshot(sessionId);
                    assert(snapshot?.managed && snapshot.cwd !== launch);
                    const planning = snapshot.cwd;
                    if (failure === "registry loss") {
                        await fsWriteFile(join(planning, "notes.txt"), "Preserve these notes");
                        await fsRename(
                            join(project.path, "checkouts.json"),
                            join(project.path, "known-checkouts.json"),
                        );
                        await rejects(
                            runtime.resumeSession({
                                cwd: projectRoot,
                                sessionId: snapshot.managed.runwieldSessionId,
                            }),
                            (error: Error) => error.message.includes(planning),
                        );
                        await runtime.switchAgent(sessionId, {
                            agentName: "engineer",
                            releaseActiveWorkflow: true,
                        });
                    } else {
                        await fsRename(planning, join(alternateRoot, "former-planning"));
                        await fsMkdir(planning);
                        await git(planning, ["init", "-b", "main"]);
                        await projects.open(planning);
                    }
                    await rejects(
                        runtime.switchAgent(sessionId, {
                            agentName: "architect",
                            releaseActiveWorkflow: true,
                        }),
                        (error: Error) => error.message.includes(planning),
                    );
                    equal(
                        runtime.getEffectiveAgentName(sessionId),
                        failure === "registry loss" ? "engineer" : "planner",
                    );
                    equal(runtime.getSessionSnapshot(sessionId)?.cwd, failure === "registry loss" ? launch : planning);
                    if (failure === "registry loss") {
                        equal(await fsReadFile(join(planning, "notes.txt"), "utf8"), "Preserve these notes");
                        await rejects(fsStat(join(project.path, "checkouts.json")), {
                            code: "ENOENT",
                        });
                    } else {
                        let modelCalls = 0;
                        setModelResponseFactory(() => {
                            modelCalls++;
                            return fauxAssistantMessage(fauxText("Opened the wrong repository."));
                        });
                        await rejects(
                            runtime.promptUserTurn(sessionId, { initialRequest: "Continue planning." }),
                            (error: Error) => error.message.includes(planning),
                        );
                        equal(modelCalls, 0);
                    }
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                }
            },
        );
    });
}

test("CORE-PLAN-10: a deferred Engineer Session runs the selected Planner on its first turn", async () => {
    await withRuntimeCommandFixture(
        "deferred-planner-selection-",
        async ({ projectRoot, alternateRoot, setModelMessages }) => {
            const launch = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            const project = await projects.open(projectRoot);
            const runtime = createSessionRuntime();
            try {
                const { sessionId } = await runtime.createSession({
                    cwd: launch,
                    agentName: "engineer",
                    deferPersistenceUntilFirstMessage: true,
                });
                equal(
                    (
                        await runtime.switchAgent(sessionId, {
                            agentName: "planner",
                            releaseActiveWorkflow: true,
                        })
                    ).ok,
                    true,
                );
                const planning = runtime.getSessionSnapshot(sessionId)?.cwd;
                assert(planning && planning !== launch);
                setModelMessages([
                    fauxAssistantMessage(
                        fauxToolCall("write_plan", {
                            name: "first-draft",
                            body: "Draft from Planner.",
                        }),
                    ),
                    fauxAssistantMessage(fauxText("Draft saved.")),
                ]);
                equal(
                    (
                        await runtime.promptUserTurn(sessionId, {
                            initialRequest: "Save a draft.",
                        })
                    ).ok,
                    true,
                );
                equal(runtime.getEffectiveAgentName(sessionId), "planner");
                equal((await openPlanStore(project).plans.get("first-draft")).body, "Draft from Planner.");
                equal(runtime.getSessionSnapshot(sessionId)?.cwd, planning);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("CORE-TUI-12: a failed Planner activation leaves the draft available to another Session", async () => {
    await withRuntimeCommandFixture(
        "failed-planner-activation-",
        async ({ projectRoot, alternateRoot, setModelMessages }) => {
            const launch = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const runtime = createSessionRuntime();
            try {
                const { sessionId } = await runtime.createSession({
                    cwd: launch,
                    agentName: "planner",
                });
                setModelMessages([
                    fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft." })),
                    fauxAssistantMessage(fauxText("Draft saved.")),
                ]);
                equal(
                    (
                        await runtime.promptUserTurn(sessionId, {
                            initialRequest: "Save a draft.",
                        })
                    ).ok,
                    true,
                );
                const plan = await plans.get("original");
                equal(
                    (
                        await runtime.switchAgent(sessionId, {
                            agentName: "engineer",
                            releaseActiveWorkflow: true,
                        })
                    ).ok,
                    true,
                );
                await rejects(
                    runtime.switchAgent(sessionId, {
                        agentName: "planner",
                        model: "missing-provider/missing-model",
                        releaseActiveWorkflow: true,
                    }),
                    /Unknown invocation model override/,
                );
                equal(runtime.getEffectiveAgentName(sessionId), "engineer");
                equal(runtime.getSessionSnapshot(sessionId)?.cwd, launch);
                await plans.unlock(await plans.lock(plan.id, "Another Session"));
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("a failed routed Planner activation leaves the draft available to another Session", async () => {
    await withRuntimeCommandFixture(
        "failed-routed-planner-activation-",
        async ({ projectRoot, alternateRoot, setModelMessages }) => {
            const launch = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const runtime = createSessionRuntime();
            try {
                const { sessionId } = await runtime.createSession({
                    cwd: launch,
                    agentName: "planner",
                });
                setModelMessages([
                    fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft." })),
                    fauxAssistantMessage(fauxText("Draft saved.")),
                ]);
                equal(
                    (
                        await runtime.promptUserTurn(sessionId, {
                            initialRequest: "Save a draft.",
                        })
                    ).ok,
                    true,
                );
                const plan = await plans.get("original");
                const planning = runtime.getSessionSnapshot(sessionId)?.cwd;
                assert(planning);
                equal(
                    (
                        await runtime.switchAgent(sessionId, {
                            agentName: "router",
                            releaseActiveWorkflow: true,
                        })
                    ).ok,
                    true,
                );
                await setCustomSetting(
                    "agents",
                    { planner: { model: "missing-provider/missing-model" } },
                    "project",
                    planning,
                );
                setModelMessages([
                    fauxAssistantMessage(
                        fauxToolCall("triage_report", {
                            routingIntent: "PLANNED_CHANGE",
                            workKind: "BUG_FIX",
                            complexity: "MEDIUM",
                            summary: "Fix the next issue",
                        }),
                    ),
                ]);
                await rejects(
                    runtime.promptUserTurn(sessionId, { initialRequest: "Fix the next issue." }),
                    /missing-provider|missing-model/,
                );
                equal(runtime.getEffectiveAgentName(sessionId), "router");
                equal(runtime.getSessionSnapshot(sessionId)?.cwd, planning);
                await plans.unlock(await plans.lock(plan.id, "Another Session"));
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("manual Planner selection cannot write in a draft held by another Session", async () => {
    await withRuntimeCommandFixture(
        "planner-selection-writer-",
        async ({ projectRoot, alternateRoot, setModelMessages }) => {
            const launch = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const runtime = createSessionRuntime();
            try {
                const { sessionId } = await runtime.createSession({
                    cwd: launch,
                    agentName: "planner",
                });
                setModelMessages([
                    fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft." })),
                    fauxAssistantMessage(fauxText("Draft saved.")),
                ]);
                equal(
                    (
                        await runtime.promptUserTurn(sessionId, {
                            initialRequest: "Save a draft.",
                        })
                    ).ok,
                    true,
                );
                const plan = await plans.get("original");
                equal(
                    (
                        await runtime.switchAgent(sessionId, {
                            agentName: "engineer",
                            releaseActiveWorkflow: true,
                        })
                    ).ok,
                    true,
                );
                const checkout = await projectGit.worktree(project, plan.id);
                assert(checkout);
                const writer = await plans.lock(plan.id, "Another Session");
                try {
                    await rejects(
                        runtime.switchAgent(sessionId, { agentName: "planner", releaseActiveWorkflow: true }),
                        PlanInUse,
                    );
                    equal(runtime.getEffectiveAgentName(sessionId), "engineer");
                    equal(runtime.getSessionSnapshot(sessionId)?.cwd, launch);
                    equal(
                        (await runtime.runLocalShellCommand(sessionId, { command: "printf launch > shell.txt" })).ok,
                        true,
                    );
                    await rejects(fsStat(join(checkout.path, "shell.txt")), { code: "ENOENT" });
                    await plans.checkWriter(writer);
                } finally {
                    await plans.unlock(writer);
                }
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("R2-11: a saved Session cannot write to its former checkout after Plan writer takeover", async () => {
    await withRuntimeCommandFixture("planning-takeover-", async ({ projectRoot, setModelResponseFactories }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await configureFixtureIdentity(projectRoot);
        await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const store = openFileSessionStore();
        const runtime = createSessionRuntime({ sessionStore: store });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "planner" });
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft" })),
                () => fauxAssistantMessage(fauxText("Draft saved.")),
            ]);
            equal((await runtime.promptUserTurn(sessionId, { initialRequest: "Save the original draft." })).ok, true);
            const managed = runtime.getSessionSnapshot(sessionId)?.managed;
            assert(managed);
            const plan = await plans.get("original");
            const original = await projectGit.worktree(project, plan.id);
            assert(original);
            const writer = await plans.lock(plan.id, "New planning Session", () => Promise.resolve(true));
            await runtime.closeSession(sessionId);
            const resumed = await runtime.resumeSession({ cwd: projectRoot, sessionId: managed.runwieldSessionId });
            assert(resumed);
            equal(resumed.cwd, original.path);
            const command = "printf lost > shell.txt";
            equal((await runtime.runLocalShellCommand(resumed.sessionId, { command })).ok, false);
            const checkouts = join(project.path, "checkouts.json");
            const savedCheckouts = `${checkouts}.saved`;
            await fsRename(checkouts, savedCheckouts);
            try {
                equal((await runtime.runLocalShellCommand(resumed.sessionId, { command })).ok, false);
                await rejects(fsStat(join(original.path, "shell.txt")), { code: "ENOENT" });
                const moved = join(projectRoot, "moved-draft");
                await git(projectRoot, ["worktree", "move", original.path, moved]);
                await fsSymlink(moved, original.path, process.platform === "win32" ? "junction" : "dir");
                try {
                    const result = await runtime.runLocalShellCommand(resumed.sessionId, { command });
                    await rejects(fsStat(join(moved, "shell.txt")), { code: "ENOENT" });
                    equal(result.error, "planning_checkout_writer_required");
                    await plans.checkWriter(writer);
                } finally {
                    await fsRm(original.path);
                    await git(projectRoot, ["worktree", "move", moved, original.path]);
                }
            } finally {
                await fsRename(savedCheckouts, checkouts);
            }
            let wroteNotes = false;
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("bash", { command: "printf preserved > new-task.txt" })),
                ({ messages }) => {
                    const result = messages.at(-1);
                    wroteNotes = result?.role === "toolResult" && result.isError !== true;
                    return fauxAssistantMessage(fauxText("New task notes saved."));
                },
            ]);
            equal(
                (await runtime.promptUserTurn(resumed.sessionId, { initialRequest: "Start a different task." })).ok,
                true,
            );
            assert(wroteNotes);
            const independent = (await openRegistry(project).checkouts()).find(
                ({ id, sessionId }) => id !== original.id && sessionId === managed.runwieldSessionId,
            );
            assert(independent);
            const tree = await projectGit.openPlanningCheckout(project, independent);
            equal(await fsReadFile(join(tree.path, "new-task.txt"), "utf8"), "preserved");
            await rejects(fsReadFile(join(original.path, "new-task.txt")), { code: "ENOENT" });
            await rejects(fsReadFile(join(projectRoot, "new-task.txt")), { code: "ENOENT" });
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("write_plan", { name: "second", body: "Another draft" })),
                () => fauxAssistantMessage(fauxText("Draft saved.")),
            ]);
            equal(
                (await runtime.promptUserTurn(resumed.sessionId, { initialRequest: "Save the second draft." })).ok,
                true,
            );
            const second = await plans.get("second");
            equal((await projectGit.worktree(project, second.id))?.path, tree.path);
            await runtime.closeSession(resumed.sessionId);
            await plans.archive(second.id);
            const fallback = await runtime.resumeSession({ cwd: projectRoot, sessionId: managed.runwieldSessionId });
            assert(fallback);
            equal(fallback.cwd, original.path);
            await fsRename(checkouts, savedCheckouts);
            try {
                equal((await runtime.runLocalShellCommand(fallback.sessionId, { command })).ok, false);
                await rejects(fsStat(join(original.path, "shell.txt")), { code: "ENOENT" });
                await plans.checkWriter(writer);
            } finally {
                await fsRename(savedCheckouts, checkouts);
            }
            await plans.unlock(writer);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});

test("a resumed planning Session stops when its Plan is registered to a different checkout", async () => {
    await withRuntimeCommandFixture(
        "planning-registration-conflict-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const store = openFileSessionStore();
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "planner" });
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft" })),
                    () => fauxAssistantMessage(fauxText("Draft saved.")),
                ]);
                equal(
                    (await runtime.promptUserTurn(sessionId, { initialRequest: "Save the original draft." })).ok,
                    true,
                );
                const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                assert(managed);
                const plan = await plans.get("original");
                const original = await projectGit.worktree(project, plan.id);
                assert(original);
                await runtime.closeSession(sessionId);
                const registry = openRegistry(project);
                await registry.setWorktree(plan.id, "worktrees/different-checkout");
                await rejects(
                    runtime.resumeSession({ cwd: projectRoot, sessionId: managed.runwieldSessionId }),
                    /worktree registration conflicts with its planning checkout/,
                );
                equal((await registry.get(plan.id))?.worktree, "worktrees/different-checkout");
                equal(await git(original.path, ["branch", "--show-current"]), original.branch);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("a Planner loses file and shell write access when another Session takes over mid-turn", async () => {
    await withRuntimeCommandFixture(
        "planning-mid-turn-takeover-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const store = openFileSessionStore();
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "planner" });
                const denied: string[] = [];
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft" })),
                    async () => {
                        const plan = await plans.get("original");
                        await plans.lock(plan.id, "New planning Session", () => Promise.resolve(true));
                        return fauxAssistantMessage(
                            fauxToolCall("write", { path: "late-write.txt", content: "stale" }),
                        );
                    },
                    ({ messages }) => {
                        const result = messages.at(-1);
                        if (result?.role === "toolResult" && result.isError)
                            denied.push(JSON.stringify(result.content));
                        return fauxAssistantMessage(fauxToolCall("bash", { command: "printf stale > late-shell.txt" }));
                    },
                    ({ messages }) => {
                        const result = messages.at(-1);
                        if (result?.role === "toolResult" && result.isError)
                            denied.push(JSON.stringify(result.content));
                        return fauxAssistantMessage(fauxText("Finished trying to edit the checkout."));
                    },
                ]);
                equal(
                    (await runtime.promptUserTurn(sessionId, { initialRequest: "Save and edit the notes." })).ok,
                    true,
                );
                const plan = await plans.get("original");
                const checkout = await projectGit.worktree(project, plan.id);
                assert(checkout);
                await rejects(fsReadFile(join(checkout.path, "late-write.txt")), { code: "ENOENT" });
                await rejects(fsReadFile(join(checkout.path, "late-shell.txt")), { code: "ENOENT" });
                equal(denied.length, 2);
                for (const denial of denied) match(denial, /Plan lock lost/);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("loading a saved Plan after interrupted first binding recovers its original planning files", async () => {
    await withRuntimeCommandFixture("planning-bind-retry-", async ({ projectRoot, setModelResponseFactories }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await configureFixtureIdentity(projectRoot);
        await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const registry = join(project.path, "registry.json");
        const store = openFileSessionStore();
        const runtime = createSessionRuntime({ sessionStore: store });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "planner" });
            setModelResponseFactories([
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("write", { path: "original.txt", content: "Original planning file" }),
                    ),
                async () => {
                    await fsMkdir(registry);
                    return fauxAssistantMessage(fauxToolCall("write_plan", { name: "original", body: "Draft" }));
                },
                async ({ messages }) => {
                    match(JSON.stringify(messages.at(-1)), /checkout link failed/);
                    await fsRmdir(registry);
                    return fauxAssistantMessage(fauxText("Draft saved."));
                },
            ]);
            equal(
                (await runtime.promptUserTurn(sessionId, { initialRequest: "Save a draft and its notes." })).ok,
                true,
            );
            const plan = await plans.get("original");
            const [original] = await openRegistry(project).checkouts();
            equal(await projectGit.worktree(project, plan.id), undefined);
            await runtime.closeSession(sessionId);
            const next = await runtime.createSession({ cwd: projectRoot, agentName: "planner" });
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("read", { path: "original.txt" })),
                ({ messages }) => {
                    match(JSON.stringify(messages.at(-1)), /Original planning file/);
                    return fauxAssistantMessage(fauxText("Recovered the notes."));
                },
            ]);
            await runtime.runPlanningAgent(next.sessionId, {
                agentName: "planner",
                planName: plan.name,
                triageMeta: { planId: plan.id },
                intent: "resume",
                initialRequest: "Read the saved planning notes.",
            });
            equal(await runtime.getLastAssistantText(next.sessionId), "Recovered the notes.");
            equal((await projectGit.worktree(project, plan.id))?.id, original.id);
            equal((await openRegistry(project).checkouts()).length, 1);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});

test("resuming a draft owns its writer before the Agent runs and reuses it for Agent edits and review", async () => {
    await withRuntimeCommandFixture("resume-plan-writer-", async ({ projectRoot, setModelResponseFactories }) => {
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "parent", body: "Parent Epic", type: "epic" });
        await plans.approve(epic.id, approvalHash(epic.body));
        const plan = await plans.write({ name: "existing", body: "Draft to resume", parentId: epic.id });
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
                            expectedHash: createHash("sha256").update(plan.body).digest("hex"),
                        }),
                    );
                },
                () => {
                    providerCalls++;
                    return fauxAssistantMessage(fauxToolCall("write_plan", { id: plan.id, mode: "review" }));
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
            const selectHold = async (answer: string | null, selected = plan) => {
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
                        promptSelect(title, options) {
                            equal(title, `Work on ${selected.name}`, "This Session should reuse its own draft writer.");
                            // Canceling the reason opens the menu again. Leave it there.
                            if (++prompts === 2) return Promise.resolve(null);
                            assert(options.some(({ value }) => value === "hold"));
                            return Promise.resolve("hold");
                        },
                        async promptText() {
                            await rejects(plans.lock(selected.id, "Concurrent Session during the prompt"), PlanInUse);
                            return answer;
                        },
                        showModelSelector() {},
                        abortActivePrompt() {},
                    },
                });
                equal(prompts, answer === null ? 2 : 1);
                if (answer === null)
                    await rejects(plans.lock(selected.id, "Concurrent Session after the menu"), PlanInUse);
            };
            await selectHold(null);
            equal((await plans.get(plan.id)).state.status, "draft");
            const next = await runtime.promptUserTurn(sessionId, {
                initialRequest: "Update the draft and request review.",
            });
            equal(next.ok, true);
            equal(takeoverPrompts, 2);
            equal(providerCalls, 2);
            equal(reviewCalls, 1);
            const saved = await plans.get(plan.id);
            equal(saved.body, "Updated draft");
            equal(saved.state.approvedHash, approvalHash("Updated draft"));
            await plans.unlock(await plans.lock(plan.id, "New Session"));

            const draftToHold = await plans.write({ name: "hold-this", body: "Draft to hold", parentId: epic.id });
            setModelResponseFactories([() => fauxAssistantMessage(fauxText("What would you like to change?"))]);
            equal((await resume(draftToHold)).keepPlanAgentActive, true);
            await rejects(plans.lock(draftToHold.id, "Concurrent Session before Hold"), PlanInUse);
            await selectHold("Waiting for feedback.", draftToHold);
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
                await git(projectRoot, ["init", "-b", "main"]);
                await configureFixtureIdentity(projectRoot);
                await fsWriteFile(join(projectRoot, "source.txt"), "Committed target code\n");
                await git(projectRoot, ["add", "source.txt"]);
                await git(projectRoot, ["commit", "-m", "Target code"]);
                await fsWriteFile(join(projectRoot, "source.txt"), "Unrelated caller edits\n");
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
                            if (rounds === 0) assertEquals(await openRegistry(project).checkouts(), []);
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
                        ({ messages }) => {
                            if (!conversationTurn) {
                                const request = messages.findLast(({ role }) => role === "user");
                                assert(request?.role === "user");
                                const prompt = JSON.stringify(request.content);
                                assertStringIncludes(prompt, "Clarify this draft.");
                                assertStringIncludes(prompt, "read_plan");
                                assertStringIncludes(prompt, plan.id);
                            }
                            return fauxAssistantMessage(fauxToolCall("read", { path: "source.txt" }));
                        },
                        async ({ messages }) => {
                            match(JSON.stringify(messages.at(-1)), /Committed target code/);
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
                    assert(await projectGit.worktree(project, plan.id));
                    equal(await fsReadFile(join(projectRoot, "source.txt"), "utf8"), "Unrelated caller edits\n");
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

for (const entry of ["resumed planning", "direct Session"]) {
    test(`CORE-PRODUCT-HANDOFF-1: Architect starts after Product Review chat revises the agreement (${entry})`, async () => {
        await withRuntimeCommandFixture(
            "product-review-chat-handoff-",
            async ({ projectRoot, setModelResponseFactories }) => {
                await git(projectRoot, ["init", "-b", "main"]);
                await configureFixtureIdentity(projectRoot);
                await git(projectRoot, ["commit", "--allow-empty", "-m", "Initial commit"]);
                const { plans } = openPlanStore(await projects.open(projectRoot));
                const draft = await plans.beginProductDraft({
                    name: "personal-chat",
                    body: "# Personal chat\n\n## Product Agreement\n\nShow recent messages.",
                });
                const revisedBody = `${draft.body.trimEnd()}\n\nKeep drafts after reconnecting.`;
                const runtime = createSessionRuntime({ sessionStore: openFileSessionStore() });
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "product-planner" });
                let reviews = 0;
                try {
                    runtime.setInteractionAdapter(sessionId, {
                        supportsInteraction: () => true,
                        async requestInteraction(request) {
                            equal(request.type, "plan_review");
                            equal(request._meta?.planId, draft.id);
                            if (++reviews === 1) {
                                return {
                                    outcome: "accepted",
                                    _meta: {
                                        approved: false,
                                        conversationTurn: true,
                                        feedback: "Keep drafts after reconnecting.",
                                    },
                                };
                            }
                            equal(reviews, 2);
                            equal((await plans.get(draft.id)).body, revisedBody);
                            return {
                                outcome: "accepted",
                                _meta: {
                                    approved: true,
                                    approvalAction: "product_continue",
                                    productDestination: "architect",
                                },
                            };
                        },
                    });
                    setModelResponseFactories([
                        () => fauxAssistantMessage(fauxToolCall("write_plan", { id: draft.id, mode: "review" })),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("write_plan", {
                                    id: draft.id,
                                    body: revisedBody,
                                    expectedHash: createHash("sha256").update(draft.body).digest("hex"),
                                    mode: "review",
                                }),
                            ),
                        async ({ messages }) => {
                            equal(runtime.getRuntimeActiveAgentName(sessionId), "architect");
                            const accepted = await plans.get(draft.id);
                            equal(accepted.state.status, "draft");
                            const revision = accepted.product?.currentAcceptedRevisionId;
                            assert(revision);
                            const handoff = JSON.stringify(messages.findLast(({ role }) => role === "user"));
                            assertStringIncludes(handoff, revision);
                            assertStringIncludes(handoff, "Keep drafts after reconnecting.");
                            await rejects(plans.lock(draft.id, "Another Session during Architect turn"), PlanInUse);
                            return fauxAssistantMessage(fauxText("I will plan the technical work."));
                        },
                    ]);
                    const initialRequest = "Review the Product Agreement.";
                    if (entry === "resumed planning") {
                        const result = await runtime.runPlanningAgent(sessionId, {
                            agentName: "product-planner",
                            initialRequest,
                            planName: draft.name,
                            triageMeta: { planId: draft.id },
                        });
                        equal(result.outcome, "no_call");
                    } else {
                        const result = await runtime.promptUserTurn(sessionId, { initialRequest });
                        equal(result.ok, true);
                    }
                    equal(reviews, 2);
                    equal(runtime.getRuntimeActiveAgentName(sessionId), "architect");
                    equal(await runtime.getLastAssistantText(sessionId), "I will plan the technical work.");
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                }
            },
        );
    });
}

for (const origin of ["planning", "execution"]) {
    test(`load-plan reopens an implemented Epic child with Planner in its ${origin} worktree`, async () => {
        await withRuntimeCommandFixture("replan-child-", async ({ projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await git(projectRoot, ["commit", "--allow-empty", "-m", "Base"]);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const epic = await plans.write({ name: "feature", type: "epic", body: "# Feature" });
            const child = await plans.write({
                name: "part",
                parentId: epic.id,
                body: "# Part",
                settings: { order: 1 },
            });
            if (origin === "planning")
                await projectGit.createPlanningCheckout(project, {
                    sessionId: "earlier-session",
                    targetBranch: "main",
                    startCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                    planId: child.id,
                });
            const { path, branch } = await projectGit.prepareWorktree(project, child.id, "main");
            const baseCommit = await git(path, ["rev-parse", "HEAD"]);
            const baselineTree = await git(path, ["rev-parse", "HEAD^{tree}"]);
            await plans.approve(child.id, approvalHash(child.body));
            const writer = await plans.lock(child.id, "Engineer");
            await plans.start(writer, undefined, { mode: "worktree", baseBranch: "main", baseCommit, baselineTree });
            await fsWriteFile(join(path, "code.txt"), "implemented");
            await git(path, ["add", "code.txt"]);
            await git(path, ["commit", "-m", "Implementation"]);
            const commit = await git(path, ["rev-parse", "HEAD"]);
            const implemented = await plans.advance(writer, { type: "implement", commit });
            await plans.unlock(writer);
            await fsWriteFile(join(path, "code.txt"), "staged");
            await git(path, ["add", "code.txt"]);
            await fsWriteFile(join(path, "code.txt"), "unstaged");
            await fsWriteFile(join(path, "notes.txt"), "Only in the child worktree");
            const sessionStore = openFileSessionStore();
            let runtime = createSessionRuntime({ sessionStore });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, selectDefaultAgent: true });
                let sawNotes = false;
                let handoff = "";
                setModelResponseFactories([
                    ({ messages }) => {
                        handoff = JSON.stringify(messages);
                        return fauxAssistantMessage(fauxToolCall("bash", { command: "cat notes.txt" }));
                    },
                    (context) => {
                        sawNotes = JSON.stringify(context.messages).includes("Only in the child worktree");
                        return fauxAssistantMessage(fauxText("What would you like to change?"));
                    },
                ]);
                const load = async () => {
                    const selections = ["children", "next_child", "return_to_planning", "confirm"];
                    const errors: string[] = [];
                    await runLoadPlanCommand([epic.id], {
                        sessionId,
                        sessionRuntime: runtime,
                        uiAPI: {
                            appendSystemMessage(message, isError) {
                                if (isError) errors.push(message);
                            },
                            appendAgentMessageStart() {
                                throw new Error("Planner messages belong to the Session.");
                            },
                            requestRender() {},
                            showModelSelector() {},
                            abortActivePrompt() {},
                            promptText: () => Promise.resolve(null),
                            promptSelect(_prompt, options) {
                                const choice = selections.shift();
                                assert(choice && options.some(({ value }) => value === choice));
                                return Promise.resolve(choice);
                            },
                        },
                    });
                    return errors;
                };
                await git(path, ["switch", "-c", "unrelated"]);
                match((await load()).join(" "), /Restore wld/);
                equal((await plans.get(child.id)).state.status, "implemented");
                await git(path, ["switch", branch]);
                await fsRename(path, `${path}-moved`);
                match((await load()).join(" "), /unavailable/);
                equal((await plans.get(child.id)).state.status, "implemented");
                await fsRename(`${path}-moved`, path);
                assertEquals(await load(), []);
                equal(runtime.getEffectiveAgentName(sessionId), "planner");
                equal(sawNotes, true);
                assert(
                    handoff.includes(
                        `(ID ${child.id}). The execution worktree holds its implementation commit ${commit}.`,
                    ),
                );
                assert(handoff.includes(child.body));
                await rejects(plans.lock(child.id, "Other Session"), PlanInUse);
                const draft = await plans.get(child.id);
                equal(draft.state.status, "draft");
                equal(draft.state.approvedHash, null);
                equal(draft.state.executionId, implemented.state.executionId);
                assertEquals(draft.state.execution, implemented.state.execution);
                equal(await git(path, ["rev-parse", "HEAD"]), commit);
                equal(await git(path, ["show", ":code.txt"]), "staged");
                equal(await fsReadFile(join(path, "code.txt"), "utf8"), "unstaged");
                equal(await fsReadFile(join(path, "notes.txt"), "utf8"), "Only in the child worktree");

                const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                assertExists(managed);
                await runtime.closeAllSessionsWhenIdle();
                runtime = createSessionRuntime({ sessionStore });
                const resumed = await runtime.resumeSession({ cwd: projectRoot, sessionId: managed.runwieldSessionId });
                let directory = "";
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("bash", { command: "pwd; cat notes.txt" })),
                    (context) => {
                        directory = JSON.stringify(context.messages.at(-1));
                        return fauxAssistantMessage(fauxText("Still here."));
                    },
                ]);
                equal((await runtime.promptUserTurn(resumed.sessionId, { initialRequest: "Continue." })).ok, true);
                assertStringIncludes(directory, path);
                assertStringIncludes(directory, "Only in the child worktree");

                // A finished Plan's worktree must not get in the way of a new topic.
                await runtime.leaveDraft(resumed.sessionId);
                const closing = await plans.lock(child.id, "User");
                await plans.advance(closing, { type: "user_verify", at: new Date().toISOString(), note: "Checked" });
                await plans.unlock(closing);
                await git(path, ["switch", "--discard-changes", "unrelated"]);
                setModelResponseFactories([() => fauxAssistantMessage(fauxText("A new topic."))]);
                equal(
                    (await runtime.promptUserTurn(resumed.sessionId, { initialRequest: "Something else." })).ok,
                    true,
                );
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        });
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

test("SessionRuntime does not apply dormant local mutations when the saved transcript is missing", async () => {
    await withRuntimeCommandFixture("missing-saved-transcript-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const handle = fixture.openRuntime("test", "missing-transcript");
        try {
            const id = handle.adoptedSessionId;
            await fsRm(fixture.transcriptPath);
            const changedAgents: string[] = [];
            handle.runtime.subscribeSessionEvents(id, (event) => {
                if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
            });
            await assertRejects(() => handle.runtime.switchAgent(id, { agentName: "engineer" }), Error);
            await assertRejects(() => handle.runtime.reconfigureSessionModel(id, "gpt-next", "test-provider"), Error);
            await assertRejects(async () => await handle.runtime.setSessionThinkingLevel(id, "high"), Error);
            assertEquals(changedAgents, []);
            assertEquals(handle.runtime.getSessionSnapshot(id)?.managed?.dormant, true);
            assertEquals(handle.runtime.getSessionSnapshot(id)?.activeModel, { model: "", provider: "" });
            assertEquals(handle.runtime.getSessionSnapshot(id)?.thinkingLevel, "off");
            await assertRejects(() => fsStat(fixture.transcriptPath), Error);
        } finally {
            await handle.close();
            await fixture.cleanup();
        }
    });
});

test("SessionRuntime displays saved settings without activating their Agent or workflow", async () => {
    await withRuntimeCommandFixture("saved-settings-", async ({ homeDir, projectRoot }) => {
        const workflowContext = { routingIntent: "PLANNED_CHANGE", complexity: "LOW" } as const;
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot, workflowContext });
        const handle = fixture.openRuntime("test", "saved-settings");
        try {
            const entries = [
                {
                    type: "model_change",
                    id: "saved-model",
                    parentId: "entry-workflow",
                    provider: "test",
                    modelId: "saved-model",
                },
                {
                    type: "thinking_level_change",
                    id: "saved-thinking",
                    parentId: "saved-model",
                    thinkingLevel: "medium",
                },
            ];
            await fsAppendFile(
                fixture.transcriptPath,
                entries
                    .map((entry) => JSON.stringify({ ...entry, timestamp: "2026-01-01T00:00:02.000Z" }) + "\n")
                    .join(""),
            );
            const { runtime, store } = handle;
            const manifest = store.readSessionManifest(fixture.session.runwieldSessionId, fixture.session.projectId);
            assert(manifest);
            const projection = await projectAggregateTranscript({ ...manifest, cwd: projectRoot });
            assert(projection.ok);
            const { activeAgent, model, provider, thinkingLevel, name } = projection.snapshot;
            const { sessionId } = runtime.adoptManagedSession({
                session: fixture.session,
                activeAgent,
                model,
                provider,
                thinkingLevel,
                name,
                workflowContext: projection.snapshot.workflowContext,
            });

            const snapshot = runtime.getSessionSnapshot(sessionId);
            assertEquals(snapshot?.managed?.dormant, true);
            assertEquals(runtime.getRuntimeActiveAgentName(sessionId), null);
            assertEquals(runtime.getEffectiveAgentName(sessionId), agentRegistry.ids.primary.IDEATOR);
            assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            assertEquals(snapshot?.activeAgent, agentRegistry.ids.primary.IDEATOR);
            assertEquals(snapshot?.activeModel, { model: "saved-model", provider: "test" });
            assertEquals(snapshot?.thinkingLevel, "medium");
            assertEquals(snapshot?.workflowContext?.routingIntent, "PLANNED_CHANGE");
            assertEquals(snapshot?.workflowContext?.complexity, "LOW");

            const resumed = await runtime.resumeSession({
                cwd: projectRoot,
                sessionId: fixture.session.runwieldSessionId,
            });
            assert(resumed);
            const resumedSnapshot = runtime.getSessionSnapshot(resumed.sessionId);
            assertEquals(resumedSnapshot?.activeAgent, agentRegistry.ids.primary.IDEATOR);
            assertEquals(resumedSnapshot?.activeModel, { model: "saved-model", provider: "test" });
        } finally {
            await handle.close();
            await fixture.cleanup();
        }
    });
});

test("SessionRuntime blocks dormant reload and compaction when the saved transcript is missing", async () => {
    await withRuntimeCommandFixture("missing-saved-transcript-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const handle = fixture.openRuntime("test", "missing-transcript");
        try {
            const id = handle.adoptedSessionId;
            await fsRm(fixture.transcriptPath);
            await assertRejects(() => handle.runtime.reloadSession(id), Error);
            await assertRejects(() => handle.runtime.compactSession(id), Error);
            assertEquals(handle.runtime.getSessionSnapshot(id)?.managed?.dormant, true);
            await assertRejects(() => fsStat(fixture.transcriptPath), Error);
        } finally {
            await handle.close();
            await fixture.cleanup();
        }
    });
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

test("SessionRuntime retains its manager and saves a completed TUI turn", async () => {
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
                const manager = sessionHost.requireSession(sessionId).getRootSessionManager();
                assert(manager);
                setModelResponseFactory(() => fauxAssistantMessage(fauxText("The TUI turn finished.")));

                const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Continue from TUI." });

                assertEquals(result.ok, true);
                assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
                assertStrictEquals(sessionHost.requireSession(sessionId).getRootSessionManager(), manager);
                const saved = store.getCurrentSessionSegment(managed.runwieldSessionId);
                assert(saved);
                assertStringIncludes(await fsReadFile(saved.transcriptPath, "utf8"), "The TUI turn finished.");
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

test("SessionRuntime isolated workflow operations stay busy while their model runs without replacing the root manager", async () => {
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
                const manager = sessionHost.requireSession(sessionId).getRootSessionManager();
                assert(manager);
                const samples: boolean[] = [];
                setModelResponseFactory(() => {
                    samples.push(runtime.getSessionSnapshot(sessionId)?.busy === true);
                    return fauxAssistantMessage(fauxText("The isolated operation completed."));
                });
                await runtime.runIsolatedAgent(sessionId, { agentName: "guide", userRequest: "Inspect this project." });
                assertEquals(samples, [true]);
                assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
                assertStrictEquals(sessionHost.requireSession(sessionId).getRootSessionManager(), manager);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("SessionRuntime persists tutorial context before the first model turn and restores it on a fresh open", async () => {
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
        assertEquals(runtime.getSessionSnapshot(sessionId)?.managed?.dormant, false);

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
            assertEquals(reloaded.getSessionSnapshot(loaded.sessionId)?.managed?.dormant, false);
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
