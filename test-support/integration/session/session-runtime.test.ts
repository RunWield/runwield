import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import {
    withMissingSequenceOperationRecords,
    withUnavailableSequenceApprovalAuthority,
} from "@runwield/plans/testing/retained-review";
import { projects } from "@runwield/projects";
import type {
    RuntimeBusyChangedEvent,
    RuntimeToolEndEvent,
    RuntimeToolStartEvent,
    RuntimeAssistantTextDeltaEvent,
    RuntimeAssistantThinkingDeltaEvent,
    RuntimeAssistantThinkingEndEvent,
    SessionRuntimeEvent,
    RuntimeCommandCatalogChangedEvent,
    RuntimeUserMessageEvent,
    RuntimeQueuedMessageEvent,
    RuntimeAttentionRequestedEvent,
} from "@runwield/session-runtime/events";
import type { RunWieldModel } from "@runwield/pi-ai/models";
import type { ExecutionSession } from "@runwield/session-runtime/host/native-agent-turns";
import { HostedSession, SessionHost, type AgentHandler, type DisposableLike } from "@runwield/session-runtime/host";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
interface QueueFixtureEvent {
    type: "queue_update";
    steering: string[];
    followUp: string[];
}
interface MutableTestSessionManager {
    _rewriteFile?: () => void;
    dispose?: () => void | Promise<void>;
}
import type { FauxResponseFactory, Context } from "@earendil-works/pi-ai";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { LastPlanReviewReference } from "@runwield/session-runtime/persistence";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { serializePlanReviewVersion } from "@runwield/plans/retained-plan-review";
import { delimiter } from "node:path";
import {
    writeWorkflowBinaryFixtures,
    assertWorkflowBinaryCallsSupported,
} from "../../../src/testing/workflow-binary-fixtures.ts";
import { serveHttp } from "@runwield/resources/http-server";
import { makeTempFile } from "../../../src/testing/temp-file.ts";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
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
import { mkdirSync as fsMkdirSync, statSync as fsStatSync, writeFileSync as fsWriteFileSync } from "node:fs";
import process from "node:process";
import { ok as assert, strictEqual as assertStrictEquals } from "node:assert/strict";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../../src/testing/assertions.ts";
import {
    fauxAssistantMessage,
    fauxText,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
} from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { ExtensionRunner, SessionManager } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { __resetSettingsForTests, setCustomSetting } from "@runwield/pi-ai/settings";
import { captureTranscriptEvidence } from "@runwield/session-runtime/transcript";
import { switchActiveAgent } from "@runwield/session-runtime/host/active-agent";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    InteractiveSessionRuntime as SessionRuntime,
} from "@runwield/session-runtime/services";
import {
    createSessionRuntime as createDefaultSessionRuntime,
    SessionTurnInProgressError,
} from "@runwield/session-runtime";
import {
    createRootSessionManager,
    getRunWieldSessionDir,
    resolveCreatedRootSessionPath,
    sessionDirForRoot,
} from "@runwield/session-runtime/persistence/host";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";

import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";
import { getPlanRevisionForText } from "@runwield/plans/format";

import { startMcpIntegration } from "@runwield/pi-ai/mcp";
import { mcpFixtureHost, mcpFixtureServer } from "../../../src/shared/mcp/integration-fixture.ts";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { WORKFLOW_TOOL_EVENT_CUSTOM_TYPE } from "@runwield/workflow/events";
import { agentRegistry } from "@runwield/agents";
import { getHomeDir } from "../../../src/constants.ts";
import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { addEntry } from "@runwield/project-runtime/test-fixtures";

interface DeferredVoidResult {
    promise: Promise<void>;
    resolve: () => void;
}

interface ConstructorOptions {
    key: string;
}

let helperRoot = "";
let priorHelperPath = "";
before(() =>
    withProcessGlobalTestLock(async () => {
        priorHelperPath = process.env.PATH || "";
        helperRoot = await fsMkdtemp(join(tmpdir(), "session-runtime-helpers-"));
        const bin = await writeWorkflowBinaryFixtures(helperRoot);
        process.env.PATH = `${bin}${delimiter}${priorHelperPath}`;
    }),
);
after(() =>
    withProcessGlobalTestLock(async () => {
        process.env.PATH = priorHelperPath;
        try {
            await assertWorkflowBinaryCallsSupported(helperRoot);
        } finally {
            await fsRm(helperRoot, { recursive: true });
        }
    }),
);

const RUNTIME_TEST_PROVIDER = "session-runtime-test";
const RUNTIME_TEST_MODEL = "fixture-model";
const RUNTIME_TEST_API = "session-runtime-faux";
// A real PNG is required: invalid image bytes are omitted during prompt preparation.
const RUNTIME_TEST_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const RUNTIME_REPAIR_GIT_FIXTURE = defineCommittedGitFixture({ "README.md": "# Runtime repair fixture\n" });

let runtimeFauxProvider: ReturnType<typeof registerFauxProvider> | null = null;

function runtimeProjectRoot() {
    const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
    const home = getHomeDir();
    if (!sandboxHome) {
        throw new Error("SessionRuntime tests must run through scripts/run-tests.ts with an isolated HOME");
    }
    const projectRoot = join(home, "runtime-project");
    fsMkdirSync(projectRoot, { recursive: true });
    return projectRoot;
}

function ensureRuntimeModelFixture() {
    const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
    const home = getHomeDir();
    if (!sandboxHome) {
        throw new Error("SessionRuntime tests must run through scripts/run-tests.ts with an isolated HOME");
    }
    const runwieldDir = join(home, ".wld");
    fsMkdirSync(runwieldDir, { recursive: true });
    const settingsPath = join(runwieldDir, "settings.json");
    try {
        fsStatSync(settingsPath);
        return;
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    fsWriteFileSync(
        join(runwieldDir, "models.json"),
        JSON.stringify({
            providers: {
                [RUNTIME_TEST_PROVIDER]: {
                    name: "SessionRuntime Test Provider",
                    baseUrl: "http://127.0.0.1:0",
                    apiKey: "fixture-key",
                    api: RUNTIME_TEST_API,
                    models: [
                        {
                            id: RUNTIME_TEST_MODEL,
                            name: "SessionRuntime Fixture Model",
                            api: RUNTIME_TEST_API,
                            input: ["text", "image"],
                            contextWindow: 128000,
                            maxTokens: 4096,
                        },
                    ],
                },
            },
        }),
    );
    fsWriteFileSync(
        join(runwieldDir, "auth.json"),
        JSON.stringify({ [RUNTIME_TEST_PROVIDER]: { type: "api_key", key: "fixture-key" } }),
    );
    fsWriteFileSync(
        settingsPath,
        JSON.stringify({
            defaultProvider: RUNTIME_TEST_PROVIDER,
            defaultModel: RUNTIME_TEST_MODEL,
            notifications: { enabled: false },
        }),
    );
    runtimeFauxProvider ??= registerFauxProvider({
        api: RUNTIME_TEST_API,
        provider: RUNTIME_TEST_PROVIDER,
        // Preserve every streamed delta without simulating network latency.
        tokensPerSecond: 0,
        models: [{ id: RUNTIME_TEST_MODEL, name: "SessionRuntime Fixture Model", input: ["text", "image"] }],
    });
    runtimeFauxProvider.setResponses(
        Array.from({ length: 100 }, () => () => fauxAssistantMessage(fauxText("SessionRuntime fixture response."))),
    );
    __resetSettingsForTests();
}

function setRuntimeModelMessages(messages: ReturnType<typeof fauxAssistantMessage>[]) {
    ensureRuntimeModelFixture();
    runtimeFauxProvider?.setResponses([
        ...messages.map((message) => () => message),
        ...Array.from({ length: 100 }, () => () => fauxAssistantMessage(fauxText("SessionRuntime fixture response."))),
    ]);
}

function setRuntimeModelResponseFactories(factories: FauxResponseFactory[]) {
    ensureRuntimeModelFixture();
    runtimeFauxProvider?.setResponses([
        ...factories,
        ...Array.from({ length: 100 }, () => () => fauxAssistantMessage(fauxText("SessionRuntime fixture response."))),
    ]);
}

function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True while the OS still has a process with this pid. */
function processAlive(pid: number) {
    try {
        process.kill(pid, "SIGCONT");
        return true;
    } catch {
        return false;
    }
}

/**
 * Poll until the OS no longer reports a process with this pid. The wrapper
 * shell's exit settles before its SIGKILLed descendants are reaped, so a
 * single immediate probe can still observe them — and under CI load the
 * window is wide enough to fail a one-shot check.
 */
async function waitForProcessDeath(pid: number, timeoutMs: number = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!processAlive(pid)) return true;
        await delay(20);
    }
    return !processAlive(pid);
}

/**
 * macOS can briefly report recursive temp cleanup as ENOTEMPTY/EBUSY while
 * filesystem metadata settles after a test's last writes. Retry boundedly so
 * cleanup flakiness does not fail an otherwise successful test.
 */
async function removeTempDir(path: string) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            await fsRm(path, { recursive: true });
            return;
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
            const isRetryable =
                error instanceof Error &&
                /Directory not empty|resource busy|os error 66|os error 16/i.test(error.message);
            if (!isRetryable || attempt === 4) throw error;
            await delay(25 * (attempt + 1));
        }
    }
}

export interface RuntimePreparationBusySample {
    message: string;
    busy: boolean | undefined;
}

export interface HandoffProviderRequest {
    agentName: string;
    messages: string;
    imageCount: number;
}

export type SteeringResult = Awaited<ReturnType<SessionRuntime["steerSession"]>>;

function deferredVoid(): DeferredVoidResult {
    let resolve: () => void = () => {};
    const promise = new Promise<void>((done) => {
        resolve = () => done(undefined);
    });
    return { promise, resolve };
}

export interface RuntimeFixtureOptions {
    sessionHost?: SessionHost;
}

function makeRuntime(options: RuntimeFixtureOptions = {}) {
    ensureRuntimeModelFixture();
    return new SessionRuntime({
        sessionHost: options.sessionHost ?? new SessionHost(),
        sessionStore: openOwnerCoordinationStore(),
        ownerProcessKind: "test",
        ownerInstanceId: crypto.randomUUID(),
    });
}

/**
 * Attach a Pi-facing AgentSession test double to a real Runtime-created persisted
 * session. These doubles stand in only for the external Pi session object; all
 * RunWield creation, queueing, cancellation, and event machinery stays real.
 */
function attachExternalAgentSession(
    _runtime: SessionRuntime,
    sessionHost: SessionHost,
    agentSession: DisposableLike,
    handler: AgentHandler = () => Promise.resolve({ kind: "complete" }),
) {
    const hostedSession = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    hostedSession.setRootAgentName("router");
    hostedSession.setRootAgentSession(agentSession);
    hostedSession.setActiveOnMessage(handler);
    return Promise.resolve(hostedSession.id);
}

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

type FixtureModel = Partial<Pick<RunWieldModel, "provider" | "input" | "executionBackend" | "contextWindow">>;
type PersistedFixtureMessage = Parameters<SessionManager["appendMessage"]>[0];
interface FixtureMessage {
    role: string;
}
interface FixtureAgentState {
    messages: FixtureMessage[];
}
interface FixtureAgent {
    state: FixtureAgentState;
}
interface FixtureCompactionResult {
    ok: boolean;
}
interface SteeringFixture extends DisposableLike {
    isStreaming: boolean;
    model: FixtureModel;
    subscribe(listener: (event: QueueFixtureEvent) => void): () => boolean;
    steer(text: string): Promise<void>;
    followUp(text: string): Promise<void>;
    clearQueue(): QueueFixtureContents;
    abort(): void;
    getSteeringMessages(): string[];
    emitQueueUpdate(): void;
    consumeNextSteering(): void;
    consumeNextSteeringSilently(): void;
    agent?: FixtureAgent;
    compact?: () => Promise<FixtureCompactionResult>;
    isCompacting?: boolean;
    abortCompaction?: () => void;
}
interface QueueFixtureContents {
    steering: string[];
    followUp: string[];
}

function makeSteeringAgentSession() {
    const listeners: Set<(event: QueueFixtureEvent) => void> = new Set();
    let steering: string[] = [];
    const session: SteeringFixture = {
        isStreaming: true,
        model: { input: ["text", "image"] },
        subscribe(listener: (event: QueueFixtureEvent) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        steer(text: string) {
            steering.push(text);
            session.emitQueueUpdate();
            return Promise.resolve();
        },
        followUp(text: string) {
            steering.push(text);
            session.emitQueueUpdate();
            return Promise.resolve();
        },
        clearQueue() {
            const cleared = { steering: [...steering], followUp: [] };
            steering = [];
            session.emitQueueUpdate();
            return cleared;
        },
        abort() {
            session.isStreaming = false;
        },
        getSteeringMessages: () => steering,
        emitQueueUpdate() {
            for (const listener of listeners) {
                listener({ type: "queue_update", steering: [...steering], followUp: [] });
            }
        },
        consumeNextSteering() {
            steering.shift();
            session.emitQueueUpdate();
        },
        consumeNextSteeringSilently() {
            steering.shift();
        },
        dispose() {},
    };
    return session;
}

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
            store.projects.register({ root: cwd, now: () => "2026-01-01T00:00:01.000Z" });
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

async function exerciseRepairCompactionFollowUp(disconnect: boolean) {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await fsMkdtemp(join(tmpdir(), "runwield-runtime-worktree-header-"));
        process.env["HOME"] = home;
        const projectRoot = await RUNTIME_REPAIR_GIT_FIXTURE.checkout({ prefix: "runwield-runtime-project-" });
        const worktreeRoot = `${home}/worktree`;
        await git(projectRoot, ["worktree", "add", "-b", "repair-worktree", worktreeRoot]);
        const store = openFileSessionStore();
        let manager;
        try {
            ensureRuntimeModelFixture();
            const planBody = "# Repair Follow Up\n\nApproved Plan body";
            const planId = "runtime-repair-follow-up-plan";
            await seedPlan(worktreeRoot, "repair-follow-up", planBody, {
                planId,
                status: "implemented",
                classification: "PLANNED_CHANGE",
                executionAgent: "engineer",
            });
            const attemptId = "29c0436d";
            await addEntry(projectRoot, {
                id: attemptId,
                planId,
                planName: "repair-follow-up",
                path: worktreeRoot,
                branch: "repair-worktree",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const actionEvidence = await loadPlanActionEvidence(worktreeRoot, planId);
            if (actionEvidence.kind !== "success") throw new Error(actionEvidence.message);
            const observedWorktree = actionEvidence.evidence.worktree;
            assertEquals(observedWorktree.kind === "attempt" && observedWorktree.id, attemptId);
            const approvedRevision = await getPlanRevisionForText(planBody);
            const activeWorkflow: ActiveExecutionWorkflow = {
                planName: "repair-follow-up",
                projectRoot: worktreeRoot,
                executionCwd: worktreeRoot,
                executionAgent: "engineer",
                worktreeId: attemptId,
                worktreeBranch: "repair-worktree",
                worktreeBaseBranch: "main",
                triageMeta: {
                    planId,
                    status: "validated_ci",
                    executionAgent: "engineer",
                },
            };
            const project = store.ensureRuntimeProject({ root: projectRoot });
            const projectSessionDir = sessionDirForRoot(store.path, projectRoot);
            manager = SessionManager.create(worktreeRoot, projectSessionDir, { id: "worktree-follow-up" });
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "Initial repair blocker context" }],
            });
            const transcriptPath = manager.getSessionFile?.();
            if (!transcriptPath) throw new Error("Expected a persisted transcript path");
            const writableManager = manager as unknown as MutableTestSessionManager;
            if (typeof writableManager._rewriteFile === "function") writableManager._rewriteFile();

            const acquired = await store.ensureSessionCatalogRecordAndAcquire({
                locator: {
                    projectId: project.projectId,
                    piSessionId: "worktree-follow-up",
                    transcriptPath,
                    transcriptCwd: worktreeRoot,
                    source: "created",
                },
                activation: {
                    ownerInstanceId: "runtime-test-owner",
                    ownerProcessKind: "test",
                    operationId: "fixture-create",
                },
            });
            const evidence = await captureTranscriptEvidence({
                transcriptPath,
                transcriptCwd: worktreeRoot,
            });
            const hydratedProof = store.changeSessionActivationPhase(acquired.proof, "hydrated");
            const checkpointProof = store.changeSessionActivationPhase(hydratedProof, "checkpointing");
            store.publishGenerationAndRelease(checkpointProof, { ...evidence, generation: 0 });
            const runtime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-test-owner",
            });
            const blockerNeedle =
                "R1-2 blocked: missing reviewer artifact must be restored before this repair can finish.";
            const blockerText = `${blockerNeedle}\n${"Repair blocker evidence. ".repeat(6000)}`;
            let promptText = "";
            let repairPromptText = "";
            let deliveries = 0;
            try {
                const adopted = runtime.adoptManagedSession({
                    session: acquired.session,
                    generation: 0,
                    activeAgent: "reviewer-feedback-engineer",
                });
                const imagePreflight = await runtime.preflightUserTurnImages(adopted.sessionId, {
                    initialRequest: "Describe this pasted image.",
                    initialImages: [{ base64: btoa("img"), mimeType: "image/png" }],
                });
                assertEquals(imagePreflight.ok, true, JSON.stringify(imagePreflight));
                const continuation = workflowSegmentHandoffs.prepareRepair({
                    runwieldSessionId: acquired.session.runwieldSessionId,
                    planId,
                    planName: "repair-follow-up",
                    approvedRevision,
                    approvedStatus: "implemented",
                    approvedMarkdown: planBody,
                    preparedEvidence: actionEvidence.evidence,
                    activeWorkflow,
                    executionOwner: "plan-engineer",
                    semanticRound: 2,
                    repairGeneration: "repair-generation-2",
                    reviewLedger: { sequence: 1, items: [{ id: "R1-2", title: "Missing blocked repair" }] },
                    executionState: { executionCwd: worktreeRoot },
                    ciState: { status: "validated_ci" },
                    diffText: "diff --git a/file.js b/file.js\n",
                    findingsSection: "R1-2 — The required blocked-repair regression is still incomplete.",
                });
                await runtime.rollManagedSessionSegment(adopted.sessionId, {
                    kind: "semantic_repair",
                    continuation,
                    expectedGeneration: 0,
                });
                const rolledImagePreflight = await runtime.preflightUserTurnImages(adopted.sessionId, {
                    initialRequest: "Describe this pasted image.",
                    initialImages: [{ base64: btoa("img"), mimeType: "image/png" }],
                });
                assertEquals(rolledImagePreflight.ok, true, JSON.stringify(rolledImagePreflight));
                if (disconnect) await setCustomSetting("retry", { enabled: false }, "project", worktreeRoot);
                setRuntimeModelResponseFactories([
                    (context) => {
                        repairPromptText = JSON.stringify(context.messages.at(-1));
                        return disconnect
                            ? fauxAssistantMessage(fauxText(blockerText.repeat(3)), {
                                  stopReason: "error",
                                  errorMessage: "Unexpected EOF",
                              })
                            : fauxAssistantMessage(fauxText(blockerText));
                    },
                    () => fauxAssistantMessage(fauxText(`Compacted repair context keeps: ${blockerNeedle}`)),
                ]);
                const repairUserMessages: string[] = [];
                const unsubscribeRepair = runtime.subscribeSessionEvents(adopted.sessionId, (event) => {
                    if (event.type === "user_message") repairUserMessages.push(event.text);
                });
                // Handoffs carry the original request as context, not as a new user turn.
                const repairOptions = {
                    planName: "repair-follow-up",
                    planContent: planBody,
                    triageMeta: activeWorkflow.triageMeta,
                    initialRequest: "Make a plan for this",
                };
                const repairResult = await runtime.executePlan(adopted.sessionId, repairOptions);
                unsubscribeRepair();
                assertEquals(repairUserMessages, []);
                assertEquals(repairResult.kind, "paused");
                assertStringIncludes(repairPromptText, `Repair checkout: \`${worktreeRoot}\``);
                assertStringIncludes(repairPromptText, "The workflow diff is 0 B across 0 file(s).");
                assertEquals(repairPromptText.includes("file.js"), false);
                const blockedSegment = store.getCurrentSessionSegment(acquired.session.runwieldSessionId);
                if (!blockedSegment) throw new Error("Expected a blocked repair segment");
                assertStringIncludes(await fsReadFile(blockedSegment.transcriptPath, "utf8"), blockerNeedle);
                assertEquals(
                    runtime.getRuntimeActiveExecutionWorkflow(adopted.sessionId)?.planName,
                    "repair-follow-up",
                );

                if (disconnect) {
                    const transcript = await captureTranscriptEvidence({
                        transcriptPath: blockedSegment.transcriptPath,
                        transcriptCwd: worktreeRoot,
                    });
                    assert(transcript.entries.some((entry) => entry.type === "compaction"));
                } else {
                    setRuntimeModelResponseFactories([
                        () => fauxAssistantMessage(fauxText(`Compacted repair context keeps: ${blockerNeedle}`)),
                    ]);
                    const compaction = await runtime.compactSession(adopted.sessionId);
                    assertEquals(compaction.error, undefined);
                }
                setRuntimeModelResponseFactories([
                    (context) => {
                        deliveries += 1;
                        promptText = JSON.stringify(context);
                        return fauxAssistantMessage(fauxText("Follow-up reached the repair Agent."));
                    },
                ]);
                const result = await runtime.promptUserTurn(adopted.sessionId, {
                    initialRequest: "Summarize remaining repair work.",
                });
                assertEquals(result.ok, true);
                assertEquals(deliveries, 1);
                assertStringIncludes(promptText, "Summarize remaining repair work.");
                assertStringIncludes(promptText, blockerNeedle);
                assertEquals(runtime.getSessionSnapshot(adopted.sessionId)?.activeAgent, "reviewer-feedback-engineer");
                assertEquals(runtime.getSessionSnapshot(adopted.sessionId)?.cwd, worktreeRoot);
                assert((runtime.getSessionSnapshot(adopted.sessionId)?.managed?.generation || 0) >= 2);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }

            const currentSegment = store.getCurrentSessionSegment(acquired.session.runwieldSessionId);
            if (!currentSegment) throw new Error("Expected a current repair segment after compaction");
            assertEquals(currentSegment.kind, "semantic_repair");
            const reloadedRuntime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-test-owner-reloaded",
            });
            setRuntimeModelResponseFactories([
                (context) => {
                    deliveries += 1;
                    promptText = JSON.stringify(context);
                    return fauxAssistantMessage(fauxText("Reloaded follow-up reached the repair Agent."));
                },
            ]);
            try {
                const loaded = reloadedRuntime.adoptManagedSession({
                    session: acquired.session,
                    generation: null,
                    activeAgent: "reviewer-feedback-engineer",
                });
                assertEquals(reloadedRuntime.getRuntimeActiveExecutionWorkflow(loaded.sessionId), null);
                const result = await reloadedRuntime.promptUserTurn(loaded.sessionId, {
                    initialRequest: "Continue after disposal.",
                });
                assertEquals(result.ok, true);
                assertEquals(deliveries, 2);
                assertEquals(
                    reloadedRuntime.getSessionSnapshot(loaded.sessionId)?.activeAgent,
                    "reviewer-feedback-engineer",
                );
                assertStringIncludes(promptText, "Continue after disposal.");
                assertStringIncludes(promptText, blockerNeedle);
                assertEquals(reloadedRuntime.getSessionSnapshot(loaded.sessionId)?.cwd, await fsRealpath(worktreeRoot));
            } finally {
                await reloadedRuntime.closeAllSessionsWhenIdle?.();
            }
        } finally {
            await Promise.resolve((manager as unknown as MutableTestSessionManager)?.dispose?.());
            store.close();
            process.env["HOME"] = previousHome;
            await removeTempDir(home);
            await removeTempDir(projectRoot);
        }
    });
}

test("SessionRuntime preserves a blocked semantic repair through compaction and follow-up", async () => {
    await exerciseRepairCompactionFollowUp(false);
});

test("SessionRuntime preserves repair follow-up after provider EOF and automatic compaction", async () => {
    await exerciseRepairCompactionFollowUp(true);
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
            const project = store.projects.register({ root: cwd, now: () => "2026-01-01T00:00:01.000Z" });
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
            const planId = crypto.randomUUID();
            const planName = "existing-plan";
            await seedPlan(cwd, planName, "# Existing Plan", { planId });
            const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
            try {
                store.projects.register({ root: cwd, now: () => "2026-01-01T00:00:01.000Z" });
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
    await fsWriteFile(cwd, "not a directory");
    const runtime = createSessionRuntime({ sessionStore: null, ownerProcessKind: "test" });
    const created = await runtime.createSession({
        cwd,
        deferPersistenceUntilFirstMessage: true,
    });
    try {
        runtime.markPromptReadyAgent(created.sessionId, { agentName: "router" });
        await assertRejects(
            () => runtime.promptUserTurn(created.sessionId, { initialRequest: "first try" }),
            Error,
            "Project root must be a directory",
        );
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
        const project = store.projects.register({ root: cwd, now: () => "2026-01-01T00:00:01.000Z" });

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

test("SessionRuntime uses one segmented user-turn submission path", async () => {
    setRuntimeModelMessages([fauxAssistantMessage(fauxText("Normalized request received."))]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const userMessages: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.USER_MESSAGE) userMessages.push(event.text);
    });

    const result = await runtime.promptUserTurn(sessionId, {
        initialRequest: "  hello from editor  ",
        initialImages: [],
    });

    assertEquals(userMessages, ["  hello from editor  "]);
    assertEquals(result, {
        ok: true,
        turns: 1,
        managed: true,
        submittedRequest: "  hello from editor  ",
        restoreDraft: false,
        historyText: "hello from editor",
    });
});

test("SessionRuntime routes execution continuation input to the resolved Plan owner", async () => {
    await seedPlan(runtimeProjectRoot(), "p", "# Execution continuation", {
        classification: "PLANNED_CHANGE",
        complexity: "LOW",
        summary: "Execution continuation",
        affectedPaths: ["src/example.ts"],
        status: "ready_for_work",
    });
    setRuntimeModelMessages([fauxAssistantMessage(fauxText("Engineer continuation received."))]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    await runtime.switchAgent(sessionId, { agentName: "planner" });
    await runtime.setActiveExecutionWorkflow(sessionId, {
        planName: "p",
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgent: "engineer",
        executionCwd: runtimeProjectRoot(),
        validationContinuation: true,
    });
    const changedAgents: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
    });

    const result = await runtime.promptUserTurn(sessionId, {
        initialRequest: "  continue  ",
        initialImages: [],
    });

    assertEquals(result.ok, true);
    // The workflow still records `engineer`; the user talks to Plan Engineer.
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "plan-engineer");
    // Restore activates the owner directly, without an intermediate stale Planner activation.
    assertEquals(changedAgents, ["plan-engineer"]);
});

test("SessionRuntime keeps the next Epic decomposition reply with Slicer", async () => {
    const projectRoot = join(runtimeProjectRoot(), `slicer-resume-${crypto.randomUUID()}`);
    await fsMkdir(projectRoot, { recursive: true });
    await seedPlan(projectRoot, "epic-a", "# Epic A", {
        classification: "PROJECT",
        complexity: "HIGH",
        summary: "Epic A",
        affectedPaths: ["src/epic.ts"],
        status: "ready_for_decomposition",
    });
    let resumedSystemPrompt = "";
    const resumedToolNames = new Set([""]);
    resumedToolNames.clear();
    setRuntimeModelResponseFactories([
        () => fauxAssistantMessage(fauxText("I recommend two child Plans. Should I finalize them?")),
        (context) => {
            resumedSystemPrompt = getCurrentSystemPrompt(context.messages);
            for (const tool of getCurrentTools(context.messages)) resumedToolNames.add(tool.name);
            return fauxAssistantMessage(fauxText("I will keep refining this Epic decomposition."));
        },
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "architect" });

    try {
        const slicerResult = await runtime.runSlicerAgent(sessionId, { planName: "epic-a" });
        assertEquals(slicerResult, { ok: true });
        assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "slicer");

        const replyResult = await runtime.promptUserTurn(sessionId, {
            initialRequest: "Yes; use epic-base as the shared branch and finalize the children.",
            initialImages: [],
        });

        assertEquals(replyResult.ok, true);
        assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "slicer");
        assertEquals(resumedSystemPrompt.includes("You are the Slicer"), true);
        assertEquals(resumedToolNames.has("slicer_finalize_decomposition"), true);
    } finally {
        await runtime.closeSession(sessionId);
    }
});

test("SessionRuntime owns managed submission blocking messages", () => {
    const sessionHost = new SessionHost();
    const session = sessionHost.createSession({
        id: "managed-submission-block",
        cwd: runtimeProjectRoot(),
        sessionManager: null,
        managed: {
            runwieldSessionId: "rw-managed-submission-block",
            projectId: "project-managed-submission-block",
            piSessionId: "pi-managed-submission-block",
            transcriptPath: `${runtimeProjectRoot()}/transcript.jsonl`,
            generation: 2,
            acknowledgedGeneration: 2,
            name: "Managed Submission Block",
            activeAgent: "router",
            workflowContext: null,
            syncState: {
                type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                status: "active_elsewhere",
                localGeneration: 2,
                latestGeneration: 2,
                owningSurfaceKind: "workspace",
            },
        },
    });
    const runtime = makeRuntime({ sessionHost });

    assertEquals(
        runtime.getUserTurnSubmissionBlockMessage(session.id),
        "This conversation is still running in RunWield Workspace. Continue there, or wait for its current turn to finish before sending here.",
    );

    session.setManagedMetadata({
        ...(session.getManagedMetadata() as NonNullable<ReturnType<typeof session.getManagedMetadata>>),
        syncState: {
            type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
            status: "degraded",
            localGeneration: 2,
            latestGeneration: 3,
            message: "Refresh failed.",
        },
    });

    assertEquals(runtime.getUserTurnSubmissionBlockMessage(session.id), "Refresh failed.");
});

test("SessionRuntime projects an empty context report before an Agent is selected", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    assertEquals((await runtime.getSessionContextReport(sessionId))?.usedTokens, 0);
});

test("SessionRuntime projects active Agent Session context without exposing internals", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "engineer" });

    const report = await runtime.getSessionContextReport(sessionId);
    assertEquals(report?.agentDisplayName, "Engineer");
    assertEquals(report?.provider, RUNTIME_TEST_PROVIDER);
    assertEquals(report?.model, RUNTIME_TEST_MODEL);
    assertEquals(report?.usageState, "estimated");
    assertEquals(report?.staticTokens, 0);
    assertEquals(report?.activeMessageTokens, 0);
    assertEquals(JSON.stringify(report).includes("systemPrompt"), false);
});

test("SessionRuntime snapshots skip the active root conversation rebuilt by context reports", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const cwd = runtimeProjectRoot();
    const sessionManager = SessionManager.inMemory(cwd);
    const session = sessionHost.createSession({ cwd, sessionManager });
    await switchActiveAgent(session, { agentName: "guide", sessionManager });

    let contextBuilds = 0;
    const buildSessionContext = sessionManager.buildSessionContext;
    sessionManager.buildSessionContext = (...args) => {
        contextBuilds++;
        return buildSessionContext.apply(sessionManager, args);
    };
    try {
        const snapshot = runtime.getSessionSnapshot(session.id);
        assert(snapshot?.systemContextTokens && snapshot.systemContextTokens > 0);
        assertEquals(contextBuilds, 0);
        const report = await runtime.getSessionContextReport(session.id);
        assert(report && "agentDisplayName" in report);
        assertEquals(report.agentDisplayName, "Guide");
        assertEquals(report.staticTokens, snapshot.systemContextTokens);
        assertEquals(contextBuilds, 1);
    } finally {
        sessionManager.buildSessionContext = buildSessionContext;
        await runtime.closeSession(session.id);
    }
});

test("SessionRuntime uses one activation transaction for initial readiness and later switches", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const hostedSession = sessionHost.requireSession(sessionId);
    assertEquals(hostedSession.getRootAgentName(), null);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "router");
    assertEquals(hostedSession.getRootSessionManager(), null);

    const changedAgents: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
    });
    await runtime.switchAgent(sessionId, { agentName: "operator" });

    assertEquals(hostedSession.getRootAgentName(), null);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "operator");
    assertEquals(hostedSession.getRootSessionManager(), null);
    assertEquals(changedAgents, ["operator"]);
});

test("SessionRuntime snapshots and events keep workflow footer context separate from execution state", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const hostedSession = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    const sessionId = hostedSession.id;
    const events: SessionRuntimeEvent[] = [];
    const captureEvent = (event: SessionRuntimeEvent) => events.push(event);
    hostedSession.setEventSink({ emit: captureEvent });

    hostedSession.setWorkflowTriageContext({ routingIntent: "PLANNED_CHANGE", complexity: "MEDIUM" });
    hostedSession.setWorkflowPlanName("docs/plans/footer-restoration.md");
    await runtime.setActiveExecutionWorkflow(sessionId, {
        planName: "execution-plan",
        triageMeta: { complexity: "HIGH" },
        executionAgent: "frontend-engineer",
        collaborationRecommendation: "pair",
        collaborationStyle: "pair",
        pairCheckpointCount: 2,
        executionCwd: runtimeProjectRoot(),
    });

    const snapshot = runtime.getSessionSnapshot(sessionId);
    assertEquals(snapshot?.workflowContext, {
        canReopenPlanReview: false,
        liveQuestion: false,
        livePlanReview: false,
        liveCodeReview: false,
        liveReviewUrl: undefined,
        routingIntent: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        planName: "footer-restoration",
    });
    assertEquals(snapshot?.activeExecutionWorkflow, {
        planName: "execution-plan",
        triageMeta: { complexity: "HIGH" },
        executionAgent: "frontend-engineer",
        collaborationRecommendation: "pair",
        collaborationStyle: "pair",
        pairCheckpointCount: 2,
        executionCwd: runtimeProjectRoot(),
    });
    assertEquals(snapshot?.activeExecutionWorkflow === hostedSession.getActiveExecutionWorkflow(), false);
    assertEquals("workflow" in (snapshot || {}), false);
    assertEquals(
        events
            .filter((event) => event.type === RuntimeEventTypes.WORKFLOW_CONTEXT_CHANGED)
            .map((event) => event.workflowContext),
        [
            { routingIntent: "PLANNED_CHANGE", complexity: "MEDIUM" },
            {
                routingIntent: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                planName: "footer-restoration",
            },
        ],
    );
});

test("SessionRuntime emits one keyboard-help event for the requested session", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    const result = runtime.requestSessionHelp(sessionId);
    const missing = runtime.requestSessionHelp("missing-session");

    assertEquals(result, { ok: true });
    assertEquals(missing, { ok: false, error: "not_found" });
    assertEquals(events.length, 1);
    assert(events[0].type === RuntimeEventTypes.KEYBOARD_HELP);
    assertEquals(events[0].sessionId, sessionId);
    assertEquals(typeof events[0].timestamp, "string");
    assertEquals(events[0].title, "Keyboard shortcuts");
    assertEquals(events[0].items[0], { key: "esc", description: "to interrupt" });

    // A consumer can edit its payload without changing help delivered on a later request.
    events[0].title = "consumer title";
    events[0].items[0].key = "consumer key";
    events[0].items.push({
        key: "consumer shortcut",
        description: "consumer description",
    });
    assertEquals(runtime.requestSessionHelp(sessionId), { ok: true });
    assertEquals(events.length, 2);
    assert(events[1].type === RuntimeEventTypes.KEYBOARD_HELP);
    assertEquals(events[1].title, "Keyboard shortcuts");
    assertEquals(events[1].items[0], { key: "esc", description: "to interrupt" });
    assertEquals(
        events[1].items.some((item: ConstructorOptions) => item.key === "consumer shortcut"),
        false,
    );
});

test("SessionRuntime emits one ordered lifecycle for one prompt", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    const result = await runtime.promptSession(sessionId, { initialRequest: "hello", initialImages: [] });

    assertEquals(result, { ok: true, turns: 1 });
    const eventTypes = events.map((event) => event.type);
    assertEquals(eventTypes.slice(0, 3), [
        RuntimeEventTypes.BUSY_CHANGED,
        RuntimeEventTypes.USER_MESSAGE,
        RuntimeEventTypes.TURN_START,
    ]);
    assertEquals(eventTypes.at(-1), RuntimeEventTypes.BUSY_CHANGED);
    assertEquals((events.at(-1) as RuntimeBusyChangedEvent | undefined)?.busy, false);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.TURN_START).length, 2);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.TURN_END).length, 2);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.USAGE).length, 1);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.ATTENTION_REQUESTED).length, 1);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA).length > 0, true);
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.USER_MESSAGE).length, 1);
    assertEquals(
        events.every((event) => event.sessionId === sessionId),
        true,
    );
});

test("SessionRuntime keeps executePlan workflow operations busy while preparation runs", async () => {
    await withRuntimeCommandFixture("runtime-execute-busy-", async ({ projectRoot: cwd, setModelResponseFactory }) => {
        const runtime = createSessionRuntime();
        let releaseEngineerTurn: () => void = () => {};
        const engineerTurnReleased = new Promise((resolve) => {
            releaseEngineerTurn = resolve as () => void;
        });
        setModelResponseFactory(async () => {
            await engineerTurnReleased;
            return fauxAssistantMessage(fauxText("Execution remains paused in the fixture."));
        });
        const planName = "execute-busy-plan";
        await seedPlan(cwd, planName, `# ${planName}`, {
            classification: "PLANNED_CHANGE",
            status: "draft",
            summary: planName,
            affectedPaths: [],
            planId: "execute-busy-plan-id",
        });
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        const { recordPlanEvent } = await import("../../../src/shared/testing/plan-state-fixture.ts");
        await checkoutPlanAccess.withWorkflow(cwd, planName, async () => {
            await recordPlanEvent({ cwd, planName, event: "review_approved", currentStatus: "draft" });
            await recordPlanEvent({ cwd, planName, event: "readiness_passed", currentStatus: "approved" });
        });
        // Exercise the real persisted-consent path against the fixture HOME. This keeps
        // the test on the non-Git execution branch without replacing workflow machinery
        // or opening an interactive prompt.
        workflowExecutionPreferences.rememberNonGitConsent(cwd, "featurePlan");
        const approvalEvidence = await loadPlanActionEvidence(cwd, "execute-busy-plan-id");
        if (approvalEvidence.kind !== "success") throw new Error(approvalEvidence.message);
        const { sessionId } = await runtime.createSession({ cwd, selectDefaultAgent: true });
        const busyStates: boolean[] = [];
        const preparationMessages: RuntimePreparationBusySample[] = [];
        let resolveLaunchSeen: () => void = () => {};
        const launchSeen = new Promise((resolve) => {
            resolveLaunchSeen = resolve as () => void;
        });
        runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type === RuntimeEventTypes.BUSY_CHANGED) busyStates.push(event.busy);
            if ("message" in event && typeof event.message === "string") {
                if (
                    event.message.includes("Preparing the implementation target") ||
                    event.message.includes("Preparing in-place work because Git is unavailable") ||
                    event.message.includes("Marking the Plan as in progress") ||
                    event.message.includes("Starting Plan Engineer")
                ) {
                    preparationMessages.push({
                        message: event.message,
                        busy: runtime.getSessionSnapshot(sessionId)?.busy,
                    });
                }
                if (event.message.includes("Starting Plan Engineer")) resolveLaunchSeen();
            }
        });

        const execution = runtime.executePlan(sessionId, {
            planName,
            triageMeta: {
                planId: "execute-busy-plan-id",
                classification: "PLANNED_CHANGE",
                revision: approvalEvidence.evidence.revision,
                status: approvalEvidence.evidence.status,
                worktree: approvalEvidence.evidence.worktree,
            },
        });

        const preparation = await Promise.race([
            launchSeen.then(() => ({ kind: "launched" })),
            execution.then((result) => ({ kind: "completed", result })),
        ]);
        if (preparation.kind === "completed" && "result" in preparation) {
            throw new Error(`Execution completed before Engineer launch: ${JSON.stringify(preparation.result)}`);
        }
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
        releaseEngineerTurn();
        await execution;

        assertEquals(busyStates, [true, false]);
        assertEquals(
            preparationMessages.map((entry) => entry.message),
            [
                "Preparing the implementation target...",
                "Preparing in-place work because Git is unavailable...",
                "Marking the Plan as in progress...",
                "Starting Plan Engineer...",
            ],
        );
        assertEquals(
            preparationMessages.map((entry) => entry.busy),
            [true, true, true, true],
        );
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
        runtime.closeAllSessions();
    });
});

test("SessionRuntime keeps direct model operations busy until the outermost operation settles", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const releases: Array<() => void> = [];
    agentSession.compact = () =>
        new Promise((resolve) => {
            releases.push(() => resolve({ ok: true }));
        });
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const busyStates: boolean[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.BUSY_CHANGED) busyStates.push(event.busy);
    });

    const first = runtime.compactSession(sessionId);
    const second = runtime.compactSession(sessionId);
    assertEquals(releases.length, 2);
    assertEquals(busyStates, [true]);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);

    releases[0]();
    await first;
    assertEquals(busyStates, [true]);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);

    releases[1]();
    await second;
    assertEquals(busyStates, [true, false]);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
});

test("SessionRuntime cycles through max thinking level", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    await runtime.setSessionThinkingLevel(sessionId, "xhigh");

    const result = await runtime.cycleSessionThinkingLevel(sessionId);

    assertEquals(result, { ok: true, thinkingLevel: "max" });
    assertEquals(runtime.getSessionSnapshot(sessionId)?.thinkingLevel, "max");
});

test("SessionRuntime event subscriptions unsubscribe deterministically", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    const events: SessionRuntimeEvent[] = [];
    const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    await runtime.setSessionThinkingLevel(sessionId, "low");
    unsubscribe();
    await runtime.setSessionThinkingLevel(sessionId, "medium");

    assertEquals(
        events
            .filter((event) => event.type === RuntimeEventTypes.THINKING_LEVEL_CHANGED)
            .map((event) => event.thinkingLevel),
        ["low"],
    );
});

test("SessionRuntime owns the complete local shell tool lifecycle", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    const result = await runtime.runLocalShellCommand(sessionId, {
        command: "printf runtime-shell",
        userRequest: "!printf runtime-shell",
        persist: true,
    });

    assertEquals(result.ok, true);
    assertEquals(result.output, "runtime-shell");
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.USER_MESSAGE)?.text, "!printf runtime-shell");
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.TOOL_START)?.title, "! printf runtime-shell");
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.TOOL_START).length, 1);
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.TOOL_END).length, 1);
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.TOOL_END)?.output, "runtime-shell");
});

test("SessionRuntime persists local shell commands as bash execution messages visible to LLM context", async () => {
    setRuntimeModelMessages([fauxAssistantMessage(fauxText("Initial fixture turn."))]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    await runtime.promptSession(sessionId, { initialRequest: "start", initialImages: [] });

    await runtime.runLocalShellCommand(sessionId, {
        command: "printf visible-shell",
        userRequest: "!printf visible-shell",
        persist: true,
    });
    let nextTurnContext = "";
    setRuntimeModelResponseFactories([
        (context) => {
            nextTurnContext = JSON.stringify(context.messages);
            return fauxAssistantMessage(fauxText("Observed the shell result."));
        },
    ]);
    await runtime.promptSession(sessionId, { initialRequest: "what happened?", initialImages: [] });

    assertEquals(nextTurnContext.includes("visible-shell"), true);
});

test("SessionRuntime cancellation terminates an active local shell command", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    let resolveStarted = () => {};
    const started = new Promise((resolve) => {
        resolveStarted = () => resolve(undefined);
    });
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.TOOL_START) resolveStarted();
    });

    const command = runtime.runLocalShellCommand(sessionId, { command: "sleep 5", persist: false });
    await started;
    runtime.cancelSession(sessionId);
    const result = await command;

    assertEquals(result.canceled, true);
    assertEquals(result.exitCode, 130);
});

test(
    "SessionRuntime cancellation kills the local shell command's descendant processes",
    {
        skip: process.platform === "win32",
    },
    async () => {
        const runtime = makeRuntime();
        const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
        const pidFile = await makeTempFile({ prefix: "runwield-local-shell-descendant-" });
        let resolveStarted = () => {};
        const started = new Promise((resolve) => {
            resolveStarted = () => resolve(undefined);
        });
        runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type === RuntimeEventTypes.TOOL_START) resolveStarted();
        });

        const command = runtime.runLocalShellCommand(sessionId, {
            command: `sleep 30 & echo $! > ${pidFile}; wait`,
            persist: false,
        });
        await started;
        let descendantPid = 0;
        while (!descendantPid) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            descendantPid = Number((await fsReadFile(pidFile, "utf8")).trim()) || 0;
        }
        runtime.cancelSession(sessionId);
        const result = await command;

        const descendantDead = await waitForProcessDeath(descendantPid);
        if (!descendantDead) process.kill(descendantPid, "SIGKILL");
        await fsRm(pidFile).catch(() => {});

        assertEquals(result.canceled, true);
        assertEquals(result.exitCode, 130);
        assertEquals(
            descendantDead,
            true,
            "cancellation must kill the wrapper shell's descendants, not only the wrapper",
        );
    },
);

test("SessionRuntime publishes handler errors and releases the turn", async () => {
    setRuntimeModelResponseFactories([
        () => {
            throw new Error("boom");
        },
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const types: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        types.push(event.type);
    });

    const result = await runtime.promptSession(sessionId, { initialRequest: "fail", initialImages: [] });

    assertEquals(result.ok, true);
    assertEquals(types.includes(RuntimeEventTypes.TERMINAL_ERROR), true);
    assertEquals(types.at(-1), RuntimeEventTypes.BUSY_CHANGED);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
});

test("SessionRuntime rejects overlapping turns for one id", async () => {
    let release: () => void = () => {};
    const released = new Promise((resolve) => {
        release = () => resolve(undefined);
    });
    let markStarted: () => void = () => {};
    const started = new Promise((resolve) => {
        markStarted = () => resolve(undefined);
    });
    setRuntimeModelResponseFactories([
        async () => {
            markStarted();
            await released;
            return fauxAssistantMessage(fauxText("Released."));
        },
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });

    const first = runtime.promptSession(sessionId, { initialRequest: "first", initialImages: [] });
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            started,
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error("The first model turn did not start")), 10000);
            }),
        ]);
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
        await assertRejects(
            () => runtime.promptSession(sessionId, { initialRequest: "second", initialImages: [] }),
            SessionTurnInProgressError,
            "already has an active turn",
        );
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        release();
        await first;
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
        await runtime.closeAllSessionsWhenIdle();
    }
});

test("SessionRuntime allows independent session ids to run concurrently", async () => {
    let releaseResponses: () => void = () => {};
    const released = new Promise((resolve) => {
        releaseResponses = () => resolve(undefined);
    });
    let markBothStarted: () => void = () => {};
    const bothStarted = new Promise((resolve) => {
        markBothStarted = () => resolve(undefined);
    });
    let startedCount = 0;
    setRuntimeModelResponseFactories(
        ["Alpha.", "Beta."].map((text) => async () => {
            startedCount++;
            if (startedCount === 2) markBothStarted();
            await released;
            return fauxAssistantMessage(fauxText(text));
        }),
    );
    const runtime = makeRuntime();
    const { sessionId: alpha } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const { sessionId: beta } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });

    const prompts = [
        runtime.promptSession(alpha, { initialRequest: "alpha", initialImages: [] }),
        runtime.promptSession(beta, { initialRequest: "beta", initialImages: [] }),
    ];
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            bothStarted,
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error("Both model turns did not start concurrently")), 10000);
            }),
        ]);
        assertEquals(runtime.getSessionSnapshot(alpha)?.busy, true);
        assertEquals(runtime.getSessionSnapshot(beta)?.busy, true);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        // A shared gate also releases a late-starting response on failure.
        releaseResponses();
        await Promise.all(prompts);
        await runtime.closeAllSessionsWhenIdle();
    }
    assertEquals(
        (await Promise.all(prompts)).map((result) => result.ok),
        [true, true],
    );
});

test("SessionRuntime /reload publishes replacement Prompt Template and Skill catalogs", async () => {
    await withRuntimeCommandFixture("runtime-reload-catalogs-", async ({ projectRoot, setModelResponseFactory }) => {
        const promptDir = join(projectRoot, ".wld", "prompts");
        const skillRoot = join(projectRoot, ".wld", "skills");
        const changedSkillDir = join(skillRoot, "reload-fixture");
        const removedSkillDir = join(skillRoot, "removed-fixture");
        await fsMkdir(promptDir, { recursive: true });
        await fsMkdir(changedSkillDir, { recursive: true });
        await fsMkdir(removedSkillDir, { recursive: true });
        await fsWriteFile(
            join(promptDir, "reload-prompt.md"),
            ["---", 'description: "before reload"', "---", "before body"].join("\n"),
        );
        await fsWriteFile(
            join(changedSkillDir, "SKILL.md"),
            ["---", 'name: "reload-fixture"', 'description: "before skill"', "---", "before skill body"].join("\n"),
        );
        await fsWriteFile(
            join(removedSkillDir, "SKILL.md"),
            ["---", 'name: "removed-fixture"', 'description: "remove me"', "---", "removed skill body"].join("\n"),
        );
        const modelRequests: string[] = [];
        setModelResponseFactory((context) => {
            modelRequests.push(JSON.stringify(context.messages));
            return fauxAssistantMessage(fauxText("Ready."));
        });
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({ cwd: projectRoot });
        const catalogEvents: Array<SessionRuntimeEvent> = [];
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            if (event.type === RuntimeEventTypes.COMMAND_CATALOG_CHANGED) catalogEvents.push(event);
        });

        await fsWriteFile(
            join(promptDir, "reload-prompt.md"),
            ["---", 'description: "after reload"', "---", "after body"].join("\n"),
        );
        await fsWriteFile(
            join(promptDir, "added-prompt.md"),
            ["---", 'description: "added prompt"', "---", "added body"].join("\n"),
        );
        await fsWriteFile(
            join(changedSkillDir, "SKILL.md"),
            ["---", 'name: "reload-fixture"', 'description: "after skill"', "---", "after skill body"].join("\n"),
        );
        await fsRm(removedSkillDir, { recursive: true });

        assertEquals(await runtime.reloadSession(created.sessionId), { ok: true });
        assertEquals(catalogEvents.length, 1);
        const catalogEvent = catalogEvents[0] as RuntimeCommandCatalogChangedEvent;
        assertEquals(
            catalogEvent.promptTemplates.find((template) => template.name === "reload-prompt")?.description,
            "after reload",
        );
        assertEquals(
            catalogEvent.promptTemplates.some((template) => template.name === "added-prompt"),
            true,
        );
        assertEquals(catalogEvent.skills.find((skill) => skill.name === "reload-fixture")?.description, "after skill");
        assertEquals(
            catalogEvent.skills.some((skill) => skill.name === "removed-fixture"),
            false,
        );
        assertEquals(await runtime.expandSessionPromptTemplate(join(promptDir, "reload-prompt.md")), "after body");
        await assertRejects(
            () => runtime.expandSessionSkillCommand(created.sessionId, "removed-fixture"),
            Error,
            "Unknown skill: removed-fixture",
        );

        await runtime.promptUserTurn(created.sessionId, {
            initialRequest: "/skill:reload-fixture use the changed body",
            initialImages: [],
        });
        assertStringIncludes(modelRequests[0] || "", "after skill body");
        assertStringIncludes(modelRequests[0] || "", "use the changed body");
        runtime.closeAllSessions();
    });
});

test("SessionRuntime ignores synthetic switch-requesting tool results", async () => {
    setRuntimeModelMessages([
        fauxAssistantMessage(fauxToolCall("synthetic_switch_request", {})),
        fauxAssistantMessage(fauxText("Still working as Engineer.")),
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "engineer" });
    const syntheticSwitchTool = {
        name: "synthetic_switch_request",
        label: "Synthetic Switch Request",
        description: "Return a synthetic tool result that asks the runtime to switch agents.",
        parameters: { type: "object", properties: {} },
        execute: () =>
            Promise.resolve({
                content: [{ type: "text" as const, text: "Switch to Router now." }],
                details: { outcome: "switch_agent", agentName: "router" },
            }),
    };
    await runtime.switchAgent(sessionId, {
        agentName: "engineer",
        customTools: [syntheticSwitchTool],
        toolNames: ["synthetic_switch_request"],
    });
    const submittedMessages: string[] = [];
    const changedAgents: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.USER_MESSAGE) submittedMessages.push(event.text);
        if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
    });
    const activeAgentBefore = runtime.getSessionSnapshot(sessionId)?.activeAgent;

    const result = await runtime.promptUserTurn(sessionId, { initialRequest: "fix this", initialImages: [] });

    assertEquals(result.ok, true);
    assertEquals(result.turns, 1);
    assertEquals(submittedMessages, ["fix this"]);
    assertEquals(
        changedAgents.filter((agentName) => agentName !== "engineer"),
        [],
    );
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, activeAgentBefore);
});

test("SessionRuntime delivers steering submitted from the Triage report to Planner once", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const providerRequests: HandoffProviderRequest[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const messages = JSON.stringify(context.messages);
        const imageCount = context.messages.reduce(
            (count, message) =>
                count +
                (Array.isArray(message.content) ? message.content.filter((block) => block.type === "image").length : 0),
            0,
        );
        const agentName = tools.includes("triage_report")
            ? "router"
            : tools.includes("plan_written")
              ? "planner"
              : "other";
        providerRequests.push({ agentName, messages, imageCount });
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Fix the steering handoff race.",
                    sessionName: "Fix steering handoff",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner received the handoff."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 6 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const runtimeEvents: SessionRuntimeEvent[] = [];
    let steeringSubmission: Promise<SteeringResult> | null = null;
    let plannerSteeringSubmission: Promise<SteeringResult> | null = null;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        runtimeEvents.push(event);
        if (!steeringSubmission && event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage") {
            steeringSubmission = runtime.steerSession(
                sessionId,
                "Keep the reproduction deterministic.",
                [{ base64: RUNTIME_TEST_PNG, mimeType: "image/png" }],
                "tui",
            );
        }
        if (
            !plannerSteeringSubmission &&
            event.type === RuntimeEventTypes.AGENT_CHANGED &&
            event.agentName === "planner"
        ) {
            plannerSteeringSubmission = runtime.steerSession(
                sessionId,
                "Include the switch-boundary case.",
                [],
                "workspace",
            );
        }
    });

    const result = await runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix steering across Agent handoffs.",
        initialImages: [],
    });
    assertExists(steeringSubmission);
    assertExists(plannerSteeringSubmission);
    const steered = await (steeringSubmission as Promise<SteeringResult>);
    const plannerSteered = await (plannerSteeringSubmission as Promise<SteeringResult>);

    assertEquals(result.ok, true);
    assertEquals(steered.queued, true);
    assertEquals(plannerSteered.queued, true);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "planner");
    assertEquals(
        providerRequests.filter((request) => request.agentName === "router").length,
        1,
        "Router must not continue after its accepted Triage report",
    );
    const plannerRequests = providerRequests.filter((request) => request.agentName === "planner");
    assertEquals(plannerRequests.length, 1);
    assertStringIncludes(plannerRequests[0].messages, "Keep the reproduction deterministic.");
    assertStringIncludes(plannerRequests[0].messages, "Include the switch-boundary case.");
    assertEquals(plannerRequests[0].imageCount, 1);
    assertEquals(
        runtimeEvents.filter((event) => event.type === RuntimeEventTypes.AGENT_CHANGED && event.agentName === "planner")
            .length,
        1,
    );
    assertEquals(
        runtimeEvents.filter((event) => event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage")
            .length,
        1,
    );
    const hostedSession = sessionHost.requireSession(sessionId);
    const transcriptPath = hostedSession.getManagedMetadata()?.transcriptPath;
    assertExists(transcriptPath);
    const transcriptEntries = (await fsReadFile(transcriptPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    assertEquals(
        transcriptEntries.filter(
            (entry) =>
                entry.type === "custom" &&
                entry.customType === WORKFLOW_TOOL_EVENT_CUSTOM_TYPE &&
                entry.data?.state === "accepted" &&
                entry.data?.kind === "triage_report",
        ).length,
        1,
    );
    const deliveredSteering = runtimeEvents.filter(
        (event) =>
            event.type === RuntimeEventTypes.USER_MESSAGE &&
            [steered.message?.id, plannerSteered.message?.id].includes(event.messageId),
    ) as RuntimeUserMessageEvent[];
    assertEquals(deliveredSteering.length, 2);
    const imageSteeringEvent = deliveredSteering.find((event) => event.messageId === steered.message?.id);
    assertExists(imageSteeringEvent);
    assertEquals((imageSteeringEvent as RuntimeUserMessageEvent).images.length, 1);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime transfers pending Router steering to Planner in submission order", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const routerResponseStarted = deferredVoid();
    const releaseRouterResponse = deferredVoid();
    const providerRequests: HandoffProviderRequest[] = [];
    const response = async (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const messages = JSON.stringify(context.messages);
        const imageCount = context.messages.reduce(
            (count, message) =>
                count +
                (Array.isArray(message.content) ? message.content.filter((block) => block.type === "image").length : 0),
            0,
        );
        const agentName = tools.includes("triage_report") ? "router" : "planner";
        providerRequests.push({ agentName, messages, imageCount });
        if (agentName === "router") {
            routerResponseStarted.resolve();
            await releaseRouterResponse.promise;
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Transfer pending steering in order.",
                    sessionName: "Ordered handoff steering",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner received the pending steering."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const prompt = runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix the handoff ordering.",
        initialImages: [],
    });

    await routerResponseStarted.promise;
    const firstSteering = await runtime.steerSession(sessionId, "First pending instruction.", []);
    const secondSteering = await runtime.steerSession(sessionId, "Second pending instruction with image.", [
        { base64: RUNTIME_TEST_PNG, mimeType: "image/png" },
    ]);
    releaseRouterResponse.resolve();

    const result = await prompt;
    assertEquals(result.ok, true);
    assertEquals(firstSteering.queued, true);
    assertEquals(secondSteering.queued, true);
    assertEquals(providerRequests.filter((request) => request.agentName === "router").length, 1);
    const plannerRequest = providerRequests.find((request) => request.agentName === "planner");
    assertExists(plannerRequest);
    const firstIndex = plannerRequest.messages.indexOf("First pending instruction.");
    const secondIndex = plannerRequest.messages.indexOf("Second pending instruction with image.");
    assertEquals(firstIndex >= 0, true);
    assertEquals(secondIndex > firstIndex, true);
    assertEquals(plannerRequest.imageCount, 1);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime waits for steering submitted during replacement prompt preparation", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const plannerActivated = deferredVoid();
    const providerRequests: HandoffProviderRequest[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const agentName = tools.includes("triage_report") ? "router" : "planner";
        providerRequests.push({
            agentName,
            messages: JSON.stringify(context.messages),
            imageCount: 0,
        });
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Hold replacement prompt preparation.",
                    sessionName: "Prepared replacement steering",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner received preparation-time steering."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let steeringSubmission: Promise<SteeringResult> | null = null;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type !== RuntimeEventTypes.AGENT_CHANGED || event.agentName !== "planner") return;
        const hostedSession = sessionHost.requireSession(sessionId);
        hostedSession.beginAgentSteeringPreparation("hold-replacement-prompt");
        steeringSubmission = runtime.steerSession(sessionId, "Steering during replacement prompt preparation.", []);
        plannerActivated.resolve();
    });
    const prompt = runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix the prompt preparation race.",
        initialImages: [],
    });

    await plannerActivated.promise;
    await Promise.resolve();
    assertEquals(
        providerRequests.map((request) => request.agentName),
        ["router"],
    );
    assertExists(steeringSubmission);
    const steered = await (steeringSubmission as Promise<SteeringResult>);
    assertEquals(steered.queued, true);
    sessionHost.requireSession(sessionId).completeAgentSteeringPreparation("hold-replacement-prompt");

    const result = await prompt;
    assertEquals(result.ok, true);
    const plannerRequest = providerRequests.find((request) => request.agentName === "planner");
    assertExists(plannerRequest);
    assertStringIncludes(plannerRequest.messages, "Steering during replacement prompt preparation.");
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime does not replay handoff steering after a replacement provider error", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const plannerRequests: string[] = [];
    let plannerAttempts = 0;
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        if (tools.includes("triage_report")) {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Do not replay handoff steering after an error.",
                    sessionName: "No steering replay",
                }),
            );
        }
        plannerRequests.push(JSON.stringify(context.messages));
        plannerAttempts += 1;
        if (plannerAttempts === 1) throw new Error("provider disconnected");
        return fauxAssistantMessage(fauxText("Planner retry completed."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 6 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let steeringSubmission: Promise<SteeringResult> | null = null;
    const statuses: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (!steeringSubmission && event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage") {
            steeringSubmission = runtime.steerSession(sessionId, "Keep this steering exactly once.", [], "tui");
        }
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) statuses.push(event.status);
    });

    const initial = await runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix the handoff provider error.",
        initialImages: [],
    });
    assertExists(steeringSubmission);
    const steered = await (steeringSubmission as Promise<SteeringResult>);

    assertEquals(initial.ok, true);
    assertEquals(steered.queued, true);
    assertEquals(runtime.getQueuedMessages(sessionId), []);

    const retried = await runtime.promptUserTurn(sessionId, {
        initialRequest: "Retry the planner request.",
        initialImages: [],
    });

    assertEquals(retried.ok, true);
    assertEquals(plannerRequests.length, 2);
    const deliveredSteering = "Keep this steering exactly once.";
    assertEquals(plannerRequests[1].split(deliveredSteering).length - 1, 1);
    assertEquals(statuses, ["queued", "consumed"]);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime cancellation after Triage acceptance does not start the replacement Agent", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const providerAgents: string[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const agentName = tools.includes("triage_report") ? "router" : "replacement";
        providerAgents.push(agentName);
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Cancel this handoff.",
                    sessionName: "Cancel handoff",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Replacement must not run."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let cancellation: ReturnType<typeof runtime.cancelSession> | undefined;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (!cancellation && event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage") {
            cancellation = runtime.cancelSession(sessionId);
        }
    });

    await runtime
        .promptUserTurn(sessionId, {
            initialRequest: "Cancel after triage.",
            initialImages: [],
        })
        .catch(() => undefined);

    assertEquals(cancellation, { ok: true, aborted: true });
    assertEquals(providerAgents, ["router"]);
    assertEquals(sessionHost.requireSession(sessionId).isAgentTransitioning(), false);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime cancellation during Planner activation prevents replacement provider work", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const providerAgents: string[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const agentName = tools.includes("triage_report") ? "router" : "planner";
        providerAgents.push(agentName);
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Cancel during Planner activation.",
                    sessionName: "Cancel Planner activation",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner must not run."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let cancellation: ReturnType<typeof runtime.cancelSession> | undefined;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (!cancellation && event.type === RuntimeEventTypes.AGENT_CHANGED && event.agentName === "planner") {
            cancellation = runtime.cancelSession(sessionId);
        }
    });

    await runtime
        .promptUserTurn(sessionId, {
            initialRequest: "Cancel when Planner activates.",
            initialImages: [],
        })
        .catch(() => undefined);

    assertEquals(cancellation, { ok: true, aborted: true });
    assertEquals(providerAgents, ["router"]);
    assertEquals(sessionHost.requireSession(sessionId).isAgentTransitioning(), false);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime lets dormant managed sessions consume deferred user follow-up messages", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    await runtime.promptUserTurn(sessionId, { initialRequest: "finish this session" });
    assertEquals(runtime.getSessionSnapshot(sessionId)?.managed?.dormant, true);

    const queued = runtime.queueNextTurnMessage(sessionId, "follow up anyway", []);
    const taken = runtime.takeNextTurnMessage(sessionId);

    assertEquals(taken.ok, true);
    assertEquals(taken.message?.id, queued.message?.id);
    assertEquals(taken.message?.text, "follow up anyway");
    assertEquals(runtime.getQueuedMessages(sessionId), []);
});

test("SessionRuntime steers active foreground sub-agent before streaming root and reconciles source queue", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.addSubAgentSession(foregroundSession);
    const targetId = hostedSession.pushSteeringTargetSession(foregroundSession);
    const queueEvents: Array<{ status: string; text: string }> = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) {
            queueEvents.push({ status: event.status, text: event.message.text });
        }
    });

    const steered = await runtime.steerSession(sessionId, "review this edge case", []);
    assertEquals(steered.queued, true);
    assertEquals(rootSession.getSteeringMessages(), []);
    assertEquals(foregroundSession.getSteeringMessages(), ["review this edge case"]);

    foregroundSession.consumeNextSteering();
    assertEquals(queueEvents, [
        { status: "queued", text: "review this edge case" },
        { status: "consumed", text: "review this edge case" },
    ]);
    assertEquals(runtime.getQueuedMessages(sessionId), []);

    hostedSession.popSteeringTargetSession(targetId);
    hostedSession.removeSubAgentSession(foregroundSession);
});

test("SessionRuntime buffers identifiable steering for the replacement Agent and supports recall", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const transitionId = hostedSession.beginAgentTransition();
    const events: RuntimeQueuedMessageEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) events.push(event);
    });

    const steered = await runtime.steerSession(sessionId, "send this to the new Agent", [
        { base64: btoa("transition-image"), mimeType: "image/png" },
    ]);

    assertEquals(steered.ok, true);
    assertEquals(steered.queued, true);
    assertExists(steered.message);
    assertEquals(rootSession.getSteeringMessages(), []);
    assertEquals(runtime.getQueuedMessages(sessionId), [steered.message]);
    assertEquals(hostedSession.consumeAgentTransitionSteering(), [
        {
            text: "send this to the new Agent",
            images: [{ base64: btoa("transition-image"), mimeType: "image/png" }],
            message: steered.message,
        },
    ]);
    hostedSession.restoreAgentTransitionSteering([
        {
            text: steered.message.text,
            images: steered.message.images,
            message: steered.message,
        },
    ]);
    const recalled = await runtime.dequeueLastQueuedMessage(sessionId);
    assertEquals(recalled.message?.id, steered.message.id);
    assertEquals(
        events.map((event) => event.status),
        ["queued", "dequeued"],
    );
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    hostedSession.completeAgentTransition(transitionId);
});

test("SessionRuntime transfers old Agent steering without claiming consumption", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const statuses: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) statuses.push(event.status);
    });
    const first = await runtime.steerSession(sessionId, "first pending", []);
    const second = await runtime.steerSession(sessionId, "second pending", [
        { base64: btoa("pending-image"), mimeType: "image/png" },
    ]);

    const transitionId = hostedSession.beginAgentTransition();
    rootSession.clearQueue();

    assertEquals(rootSession.getSteeringMessages(), []);
    assertEquals(statuses, ["queued", "queued"]);
    assertEquals(
        runtime.getQueuedMessages(sessionId).map((message) => message.id),
        [first.message?.id, second.message?.id],
    );
    const transferred = hostedSession.consumeAgentTransitionSteering();
    assertEquals(
        transferred.map((entry) => entry.message?.id),
        [first.message?.id, second.message?.id],
    );
    assertEquals(transferred[1].images, [{ base64: btoa("pending-image"), mimeType: "image/png" }]);
    hostedSession.restoreAgentTransitionSteering(transferred);
    hostedSession.completeAgentTransition(transitionId);
    const cleared = await runtime.clearQueuedMessages(sessionId, "session_cancel");
    if (!("cleared" in cleared)) throw new Error(cleared.error);
    assertEquals(cleared.cleared, 2);
    assertEquals(statuses, ["queued", "queued", "dequeued", "dequeued"]);
});

test("SessionRuntime keeps queue subscriptions for multiple steering source sessions", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const consumedTexts: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED && event.status === "consumed") {
            consumedTexts.push(event.message.text);
        }
    });

    await runtime.steerSession(sessionId, "root pending", []);
    const targetId = hostedSession.pushSteeringTargetSession(foregroundSession);
    await runtime.steerSession(sessionId, "foreground pending", []);

    rootSession.consumeNextSteering();
    foregroundSession.consumeNextSteering();

    assertEquals(consumedTexts, ["root pending", "foreground pending"]);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    hostedSession.popSteeringTargetSession(targetId);
});

test("SessionRuntime dequeue restores remaining steering onto original source when foreground changes", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    const otherForegroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const foregroundTargetId = hostedSession.pushSteeringTargetSession(foregroundSession);
    await runtime.steerSession(sessionId, "keep on child", []);
    await runtime.steerSession(sessionId, "recall from child", []);
    hostedSession.popSteeringTargetSession(foregroundTargetId);
    const otherTargetId = hostedSession.pushSteeringTargetSession(otherForegroundSession);

    const dequeued = await runtime.dequeueLastQueuedMessage(sessionId);

    assertEquals(dequeued.message?.text, "recall from child");
    assertEquals(foregroundSession.getSteeringMessages(), ["keep on child"]);
    assertEquals(otherForegroundSession.getSteeringMessages(), []);
    assertEquals(
        runtime.getQueuedMessages(sessionId).map((message) => message.text),
        ["keep on child"],
    );
    hostedSession.popSteeringTargetSession(otherTargetId);
});

test("SessionRuntime keeps pending steering ahead of newer transition steering", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);

    await runtime.steerSession(sessionId, "first pending before handoff", []);
    await runtime.steerSession(sessionId, "second pending before handoff", [
        { base64: btoa("pending-image"), mimeType: "image/png" },
    ]);
    hostedSession.beginAgentTransition();
    const duringHandoff = runtime.steerSession(sessionId, "newer transition steering", []);
    await Promise.resolve();
    agentSession.clearQueue();

    await duringHandoff;
    assertEquals(
        hostedSession.listAgentTransitionSteering().map((entry) => entry.text),
        ["first pending before handoff", "second pending before handoff", "newer transition steering"],
    );
    assertEquals(hostedSession.listAgentTransitionSteering()[1].images.length, 1);
});

test("SessionRuntime recalls steering while asynchronous preparation is pending", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const statuses: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) statuses.push(event.status);
    });

    const steering = runtime.steerSession(sessionId, "recall during preparation", []);
    const recalled = await runtime.dequeueLastQueuedMessage(sessionId);
    const result = await steering;

    assertEquals(recalled.message?.text, "recall during preparation");
    assertEquals(result, { ok: true, queued: false, reason: "dequeued" });
    assertEquals(agentSession.getSteeringMessages(), []);
    assertEquals(statuses, ["queued", "dequeued"]);
});

test("SessionRuntime cancellation removes steering still preparing", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);

    const steering = runtime.steerSession(sessionId, "cancel during preparation", []);
    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });

    assertEquals(await steering, { ok: true, queued: false, reason: "dequeued" });
    assertEquals(agentSession.getSteeringMessages(), []);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
});

test("SessionRuntime moves image steering into the handoff after asynchronous preparation", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    agentSession.model = { input: ["text"] };
    const runtime = makeRuntime({ sessionHost });
    const projectRoot = runtimeProjectRoot();
    const modelProvider = `session-runtime-steering-${crypto.randomUUID()}`;
    const modelId = "discovered-vision";
    const discoveryRequestStarted = deferredVoid();
    const releaseDiscoveryRequest = deferredVoid();
    let discoveryRequests = 0;
    const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
        assertEquals(new URL(request.url).pathname, "/v1/models");
        discoveryRequests += 1;
        discoveryRequestStarted.resolve();
        await releaseDiscoveryRequest.promise;
        return new Response(JSON.stringify({ data: [{ id: modelId }] }), {
            headers: { "content-type": "application/json" },
        });
    });
    const address = server.addr;
    if (address.transport !== "tcp") {
        await server.shutdown();
        throw new Error("Image discovery test server did not bind a TCP address.");
    }
    const modelsPath = join(getHomeDir(), ".wld", "models.json");
    const projectSettingsPath = join(projectRoot, ".wld", "settings.json");
    const originalModels = await fsReadFile(modelsPath, "utf8");
    const originalProjectSettings = await fsReadFile(projectSettingsPath, "utf8").catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    });
    const modelConfiguration = JSON.parse(originalModels);
    modelConfiguration.providers[modelProvider] = {
        baseUrl: `http://${address.hostname}:${address.port}/v1`,
        api: "openai-completions",
        apiKey: "test-key",
    };

    try {
        await fsWriteFile(modelsPath, JSON.stringify(modelConfiguration));
        await setCustomSetting(
            "visionFallback",
            {
                model: `${modelProvider}/${modelId}`,
            },
            "project",
            projectRoot,
        );
        const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
        const hostedSession = sessionHost.requireSession(sessionId);
        const steering = runtime.steerSession(sessionId, "Image instruction prepared while handoff starts.", [
            { base64: btoa("async-image"), mimeType: "image/png" },
        ]);
        void steering.catch(() => undefined);

        await Promise.race([
            discoveryRequestStarted.promise,
            delay(1_000).then(() => {
                throw new Error("Image preparation did not reach the configured provider.");
            }),
        ]);
        const transitionId = hostedSession.beginAgentTransition();
        releaseDiscoveryRequest.resolve();

        const result = await steering;
        assertEquals(discoveryRequests, 1);
        assertEquals(result.queued, true);
        assertEquals(agentSession.getSteeringMessages(), []);
        assertEquals(
            hostedSession.listAgentTransitionSteering().map((entry) => entry.text),
            ["Image instruction prepared while handoff starts."],
        );
        assertEquals(hostedSession.listAgentTransitionSteering()[0].images.length, 1);
        hostedSession.completeAgentTransition(transitionId);
        const cleared = await runtime.clearQueuedMessages(sessionId, "session_cancel");
        if (!("cleared" in cleared)) throw new Error(cleared.error);
        assertEquals(cleared.cleared, 1);
    } finally {
        releaseDiscoveryRequest.resolve();
        await server.shutdown();
        await fsWriteFile(modelsPath, originalModels);
        if (originalProjectSettings === null) {
            await fsRm(projectSettingsPath).catch((error) => {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            });
        } else {
            await fsWriteFile(projectSettingsPath, originalProjectSettings);
        }
        __resetSettingsForTests();
    }
});

test("SessionRuntime rechecks the foreground target after asynchronous steering preparation", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const firstForegroundSession = makeSteeringAgentSession();
    const replacementForegroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const firstTargetId = hostedSession.pushSteeringTargetSession(firstForegroundSession);

    const steering = runtime.steerSession(sessionId, "follow the current target", []);
    hostedSession.popSteeringTargetSession(firstTargetId);
    const replacementTargetId = hostedSession.pushSteeringTargetSession(replacementForegroundSession);

    assertEquals((await steering).queued, true);
    assertEquals(firstForegroundSession.getSteeringMessages(), []);
    assertEquals(replacementForegroundSession.getSteeringMessages(), ["follow the current target"]);
    hostedSession.popSteeringTargetSession(replacementTargetId);
});

test("SessionRuntime falls back to root when foreground steering target stopped streaming", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    foregroundSession.isStreaming = false;
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const targetId = hostedSession.pushSteeringTargetSession(foregroundSession);

    const steered = await runtime.steerSession(sessionId, "root instead", []);
    assertEquals(steered.queued, true);
    assertEquals(rootSession.getSteeringMessages(), ["root instead"]);
    assertEquals(foregroundSession.getSteeringMessages(), []);

    hostedSession.popSteeringTargetSession(targetId);
});

test("SessionRuntime cancellation emits cancellation and dequeues pending messages", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.beginAgentTransition();
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });
    await runtime.steerSession(sessionId, "cancel me", []);

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.CANCELLATION).length, 1);
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.CANCELLATION)?.message, "Agent run canceled.");
    assertEquals(
        events.filter((event) => event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED).map((event) => event.status),
        ["queued", "dequeued"],
    );
    assertEquals(hostedSession.isAgentTransitioning(), false);
    assertEquals(hostedSession.consumeAgentTransitionSteering(), []);
});

test("SessionRuntime marks aborted agent turns to suppress agent-stopped attention", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, makeSteeringAgentSession());
    const canceledSession = sessionHost.requireSession(sessionId);

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(canceledSession?.consumeSuppressedAgentStoppedAttention(), true);
    assertEquals(canceledSession?.consumeSuppressedAgentStoppedAttention(), false);
});

test("SessionRuntime Escape cancels active Plan review without aborting the recovery turn", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    runtime.setInteractionAdapter(sessionId, {
        requestInteraction: () => new Promise(() => {}),
    });

    const review = runtime.requestInteraction(sessionId, {
        type: RuntimeInteractionTypes.PLAN_REVIEW,
        prompt: "Review plan",
    });
    for (let attempt = 0; attempt < 20 && hostedSession.getActiveInteractions().size === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }

    assertEquals(hostedSession.getActiveInteractions().size, 1);
    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(agentSession.isStreaming, true);
    assertEquals((await review).outcome, "canceled");
});

test("SessionRuntime suppresses attention when Esc races with turn completion", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    agentSession.isStreaming = false;
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.beginTurn("racing-turn");

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: false });
    assertEquals(hostedSession.consumeSuppressedAgentStoppedAttention(), true);
});

test("SessionRuntime cancellation owns active compaction and publishes one operation event", async () => {
    const agentSession = makeSteeringAgentSession();
    agentSession.isStreaming = false;
    agentSession.isCompacting = true;
    let compactionAborts = 0;
    agentSession.abortCompaction = () => {
        compactionAborts++;
        agentSession.isCompacting = false;
    };
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(compactionAborts, 1);
    const cancellationEvents = events.filter((event) => event.type === RuntimeEventTypes.CANCELLATION);
    assertEquals(typeof cancellationEvents[0].messageId, "string");
    const { messageId: _messageId, ...cancellation } = cancellationEvents[0];
    assertEquals(cancellation, {
        type: RuntimeEventTypes.CANCELLATION,
        sessionId,
        timestamp: events.at(-1)!.timestamp,
        aborted: true,
        reason: "session_cancel",
        scope: "operation",
        message: "Operation canceled.",
    });
});

test("SessionRuntime interaction adapter resolves through semantic lifecycle events", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const session = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    const sessionId = session.id;
    const types: string[] = [];
    const captureEvent = (event: SessionRuntimeEvent) => types.push(event.type);
    session.setEventSink({ emit: captureEvent });
    runtime.setInteractionAdapter(sessionId, {
        requestInteraction: (request) => ({
            outcome: "selected",
            value: request.options?.[0]?.value,
            valueLabel: request.options?.[0]?.label,
        }),
    });

    const response = await runtime.requestInteraction(sessionId, {
        type: "select",
        prompt: "Pick",
        options: [{ value: "a", label: "First" }],
    });

    assertEquals(response, { outcome: "selected", value: "a", valueLabel: "First" });
    assertEquals(types, [RuntimeEventTypes.INTERACTION_REQUESTED, RuntimeEventTypes.INTERACTION_RESOLVED]);
});

test("SessionRuntime emits canceled lifecycle for an already-aborted interaction", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const session = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    const sessionId = session.id;
    const types: string[] = [];
    const captureEvent = (event: SessionRuntimeEvent) => types.push(event.type);
    session.setEventSink({ emit: captureEvent });
    runtime.setInteractionAdapter(sessionId, {
        requestInteraction: () => new Promise(() => {}),
    });
    const controller = new AbortController();
    controller.abort();

    const response = await runtime.requestInteraction(sessionId, { type: "text", prompt: "Name?" }, controller.signal);

    assertEquals(response.outcome, "canceled");
    assertEquals(types, [RuntimeEventTypes.INTERACTION_REQUESTED, RuntimeEventTypes.INTERACTION_CANCELED]);
});

test("SessionRuntime automatically catalogs and segments legacy transcripts when loaded", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await fsMkdtemp(join(tmpdir(), "runwield-runtime-load-cataloged-unmanaged-"));
        process.env["HOME"] = home;
        const cwd = `${home}/project`;
        await fsMkdir(cwd, { recursive: true });
        const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
        const piSessionId = "cataloged-normal-resume";
        try {
            ensureRuntimeModelFixture();
            const sessionDir = getRunWieldSessionDir(cwd);
            await fsMkdir(sessionDir, { recursive: true });
            const manager = SessionManager.create(cwd, sessionDir, { id: piSessionId });
            manager.appendCustomEntry("runwield.active_agent", { agentName: "planner" });
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "resume cataloged fixture" }],
            });
            manager.appendMessage({
                role: "assistant",
                timestamp: Date.now(),
                api: RUNTIME_TEST_API,
                provider: RUNTIME_TEST_PROVIDER,
                model: RUNTIME_TEST_MODEL,
                // @ts-expect-error Historical transcripts may omit usage counters.
                usage: {},
                cost: {},
                // @ts-expect-error Preserve the historical provider stop reason.
                stopReason: "end_turn",
                content: [{ type: "text", text: "cataloged fixture response" }],
            });
            const transcriptPath = manager.getSessionFile();
            if (!transcriptPath) throw new Error("fixture transcript was not persisted");
            const runtime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-test-owner",
            });
            try {
                await assertRejects(
                    () =>
                        runtime.resumeSession({ cwd, sessionId: "different-transcript", sessionPath: transcriptPath }),
                    Error,
                    "locator_conflict",
                );
                assertEquals(store.findSessionByLocator({ transcriptPath }), null);
                const loaded = await runtime.resumeSession({
                    cwd,
                    sessionId: piSessionId,
                    sessionPath: transcriptPath,
                });
                const managed = runtime.getSessionSnapshot(loaded.sessionId)?.managed;
                const cataloged = store.findSessionByLocator({ transcriptPath });
                assertEquals(cataloged?.piSessionId, piSessionId);
                assertEquals(managed?.runwieldSessionId, cataloged?.runwieldSessionId);
                assertEquals(managed?.generation, 0);
                assertEquals(store.projects.list(), []);
                assertEquals(store.listSessionTranscriptSegments(managed?.runwieldSessionId || "").length, 1);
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

test("SessionRuntime resume returns opaque metadata and preserves recorded tool results", async () => {
    ensureRuntimeModelFixture();
    const branch = [
        {
            type: "message",
            id: "u1",
            timestamp: "2026-07-08T00:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
        {
            type: "custom",
            id: "marker",
            customType: "runwield.active_agent",
            data: { agentName: "Planner" },
        },
        {
            type: "message",
            id: "a1",
            timestamp: "2026-07-08T00:00:01.000Z",
            message: {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "considering" },
                    { type: "text", text: "hi" },
                ],
            },
        },
        {
            type: "message",
            id: "t1",
            message: { role: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "bash" }] },
        },
        {
            type: "message",
            id: "tr1",
            message: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "tool-1", content: "password=secret" }],
            },
        },
        {
            type: "message",
            id: "tc2",
            timestamp: "2026-07-08T00:00:03.000Z",
            message: {
                role: "assistant",
                content: [
                    { type: "toolCall", id: "tool-2", name: "read", arguments: { path: "README.md" } },
                    { type: "unknown_metadata", payload: { internal: true } },
                ],
            },
        },
        {
            type: "message",
            id: "tr2",
            timestamp: "2026-07-08T00:00:05.000Z",
            message: {
                role: "toolResult",
                toolCallId: "tool-2",
                toolName: "read",
                isError: false,
                content: [{ type: "text", text: "actual tool output" }],
                details: { fullOutputPath: "/tmp/read-output" },
            },
        },
        { type: "model_change", id: "m1", provider: "test", modelId: "initial" },
        { type: "thinking_level_change", id: "th1", thinkingLevel: "off" },
        { type: "model_change", id: "m2", provider: "test", modelId: "later" },
        { type: "thinking_level_change", id: "th2", thinkingLevel: "medium" },
    ];
    const manager = SessionManager.create(runtimeProjectRoot(), getRunWieldSessionDir(runtimeProjectRoot()), {
        id: "persisted-1",
    });
    for (const entry of branch) {
        if (entry.type === "message") manager.appendMessage(entry.message as PersistedFixtureMessage);
        else if (entry.type === "custom") manager.appendCustomEntry(String(entry.customType), entry.data);
        else if (entry.type === "model_change") {
            manager.appendModelChange(String(entry.provider), String(entry.modelId));
        } else if (entry.type === "thinking_level_change") {
            manager.appendThinkingLevelChange(String(entry.thinkingLevel));
        }
    }
    const sessionPath = manager.getSessionFile();
    if (!sessionPath) throw new Error("fixture transcript was not persisted");
    const runtime = createSessionRuntime();

    const result = await runtime.resumeSession({
        cwd: runtimeProjectRoot(),
        sessionId: "persisted-1",
        sessionPath,
    });

    assertEquals("hostedSession" in result, false);
    assertEquals("sessionManager" in result, false);
    assertEquals(result.sessionManagerId, "persisted-1");
    assertEquals(
        result.replayEvents.map((event) => event.type),
        [
            RuntimeEventTypes.USER_MESSAGE,
            RuntimeEventTypes.ASSISTANT_THINKING_DELTA,
            RuntimeEventTypes.ASSISTANT_THINKING_END,
            RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
            RuntimeEventTypes.USAGE,
            RuntimeEventTypes.TOOL_START,
            RuntimeEventTypes.USAGE,
            RuntimeEventTypes.TOOL_END,
            RuntimeEventTypes.TOOL_START,
            RuntimeEventTypes.USAGE,
            RuntimeEventTypes.TOOL_END,
            RuntimeEventTypes.SYSTEM_STATUS,
            RuntimeEventTypes.SYSTEM_STATUS,
        ],
    );
    assertEquals(
        result.replayEvents.flatMap((event) => (event.type === RuntimeEventTypes.SYSTEM_STATUS ? [event.message] : [])),
        ["Model changed: test/later", "Thinking level changed: medium"],
    );
    const modernToolEnd = result.replayEvents.find(
        (event): event is RuntimeToolEndEvent =>
            event.type === RuntimeEventTypes.TOOL_END && event.toolCallId === "tool-2",
    );
    const modernToolStart = result.replayEvents.find(
        (event): event is RuntimeToolStartEvent =>
            event.type === RuntimeEventTypes.TOOL_START && event.toolCallId === "tool-2",
    );
    assertEquals(modernToolStart?.title, "read README.md");
    assertEquals(modernToolStart?.kind, "read");
    assertEquals(modernToolEnd?.output, "actual tool output");
    assertEquals(modernToolEnd?.content, [{ type: "text", text: "actual tool output" }]);
    assertEquals(modernToolEnd?.details, { fullOutputPath: "/tmp/read-output" });
    assertEquals(typeof modernToolEnd?.durationMs, "number");
    assertEquals(modernToolEnd?.durationMs! >= 0, true);
    const assistantMessage = result.replayEvents.find(
        (event): event is RuntimeAssistantTextDeltaEvent => event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
    );
    assertEquals(assistantMessage?.agentName, "Planner");
    const replayThinkingEvents = result.replayEvents.filter(
        (event): event is RuntimeAssistantThinkingDeltaEvent | RuntimeAssistantThinkingEndEvent =>
            event.type === RuntimeEventTypes.ASSISTANT_THINKING_DELTA ||
            event.type === RuntimeEventTypes.ASSISTANT_THINKING_END,
    );
    assertEquals(
        replayThinkingEvents.map((event) => event.agentName),
        ["Planner", "Planner"],
    );
    const legacyToolEnd = result.replayEvents.find(
        (event) => event.type === RuntimeEventTypes.TOOL_END && event.toolCallId === "tool-1",
    );
    assert(legacyToolEnd?.type === RuntimeEventTypes.TOOL_END);
    assertEquals(legacyToolEnd.output, "password=secret");
    assertEquals(legacyToolEnd.content, [{ type: "text", text: "password=secret" }]);
    assertEquals(JSON.stringify(result.replayEvents).includes("[object Object]"), false);
    assertEquals(JSON.stringify(result.replayEvents).includes("runwield.active_agent"), false);
});

test("SessionRuntime replays persisted task_completed summaries and manual QA checklists", async () => {
    ensureRuntimeModelFixture();
    const branch = [
        {
            type: "message",
            id: "tc-call",
            timestamp: "2026-07-08T00:00:01.000Z",
            message: {
                role: "assistant",
                content: [{ type: "toolCall", id: "task-tool", name: "task_completed", arguments: {} }],
            },
        },
        {
            type: "message",
            id: "tc-result",
            timestamp: "2026-07-08T00:00:02.000Z",
            message: {
                role: "toolResult",
                toolCallId: "task-tool",
                toolName: "task_completed",
                isError: false,
                content: [],
                details: { outcome: "task_completed", message: "- Implemented the fix." },
            },
        },
        {
            type: "custom",
            id: "qa-checklist",
            timestamp: "2026-07-08T00:00:03.000Z",
            customType: "runwield.manual_qa_checklist",
            data: {
                agentName: " Operator ",
                text: " Manual verification steps for fix\n- Check resume. ",
            },
        },
    ];
    const manager = SessionManager.create(runtimeProjectRoot(), getRunWieldSessionDir(runtimeProjectRoot()), {
        id: "persisted-workflow",
    });
    manager.appendCustomEntry("runwield.active_agent", { agentName: "engineer" });
    for (const entry of branch) {
        if (entry.type === "message") manager.appendMessage(entry.message as PersistedFixtureMessage);
        else manager.appendCustomEntry(String(entry.customType), entry.data);
    }
    const modernChecklistText = "Manual verification steps for fix\n- Check the original tool call ID.";
    const modernCall = fauxToolCall("manual_qa_completed", { checklistMarkdown: modernChecklistText });
    const hostedSession = new HostedSession({ id: "persisted-workflow", cwd: runtimeProjectRoot() });
    hostedSession.setRootSessionManager(manager);
    sessionValidationFeedback.presentManualQaChecklist(hostedSession, {
        text: modernChecklistText,
        toolCallId: modernCall.id,
    });
    await hostedSession.dispose();
    const sessionPath = manager.getSessionFile();
    if (!sessionPath) throw new Error("fixture transcript was not persisted");
    const runtime = createSessionRuntime();

    const result = await runtime.resumeSession({
        cwd: runtimeProjectRoot(),
        sessionId: "persisted-workflow",
        sessionPath,
    });
    const workflowMessages = result.replayEvents.filter(
        (event): event is RuntimeAssistantTextDeltaEvent =>
            event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA && event.messageKind === "workflow",
    );

    assertEquals(
        workflowMessages.map((event) => event.workflowMessage),
        ["task_completed", "manual_qa_checklist", "manual_qa_checklist"],
    );
    assertEquals(workflowMessages[0].delta, "**Task completed.**\n\n- Implemented the fix.");
    assertEquals(workflowMessages[1].delta, "Manual verification steps for fix\n- Check resume.");
    assertEquals(workflowMessages[1].agentName, "Operator");
    assertEquals("toolCallId" in workflowMessages[1], false);
    assertEquals(workflowMessages[2].delta, modernChecklistText);
    assertEquals(workflowMessages[2].agentName, "Operator");
    assertEquals(workflowMessages[2].toolCallId, modernCall.id);
});

test("SessionRuntime close operations dispose sessions by id", async () => {
    const runtime = makeRuntime();
    const first = await runtime.createSession({ cwd: runtimeProjectRoot() });
    const second = await runtime.createSession({ cwd: runtimeProjectRoot() });

    assertEquals(await runtime.closeSession(first.sessionId), { ok: true, closed: true });
    assertEquals(runtime.getSessionSnapshot(first.sessionId), null);
    assertEquals(await runtime.closeAllSessionsWhenIdle(), { ok: true, closed: 1 });
    assertEquals(runtime.getSessionSnapshot(second.sessionId), null);
    assertEquals(runtime.listSessions(), []);
});

test("SessionRuntime close settles cleanup when MCP pool close fails", async (t) => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const hostedSession = sessionHost.requireSession(sessionId);
    const events: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event.type);
    });
    const { integration: pool } = await startMcpIntegration({
        ...mcpFixtureHost(runtimeProjectRoot()),
        servers: [mcpFixtureServer()],
    });
    // Failure comes from the external Pi SDK; retain the real integration close path.
    const emit = ExtensionRunner.prototype.emit;
    let mcpShutdownFailed = false;
    t.mock.method(
        ExtensionRunner.prototype,
        "emit",
        async function (this: ExtensionRunner, event: Parameters<typeof emit>[0]) {
            const result = await emit.call(this, event);
            if (event.type === "session_shutdown" && this.getCommand("mcp")) {
                mcpShutdownFailed = true;
                throw new Error("fixture SDK shutdown failed");
            }
            return result;
        },
    );
    await hostedSession.setMcpIntegration(pool);

    assertEquals(await runtime.closeSession(sessionId), { ok: true, closed: true });
    assertEquals(mcpShutdownFailed, true);

    assertEquals(runtime.getSessionSnapshot(sessionId), null);
    assertEquals(runtime.listSessions(), []);
    assertEquals(events.includes(RuntimeEventTypes.SESSION_CLOSED), true);
});

test("SessionRuntime snapshot derives workflow context from active execution workflow fallback", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.setActiveExecutionWorkflow({
        planName: "footer-plan",
        triageMeta: { classification: "PLANNED_CHANGE", complexity: "MEDIUM" },
        executionAgent: "engineer",
    });

    assertEquals(runtime.getSessionSnapshot(sessionId)?.workflowContext, {
        canReopenPlanReview: false,
        liveQuestion: false,
        livePlanReview: false,
        liveCodeReview: false,
        liveReviewUrl: undefined,
        routingIntent: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        planName: "footer-plan",
    });
});

test("SessionRuntime snapshot prefers explicit workflow context over active execution fallback", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.setWorkflowExecutionContext({
        planName: "explicit-plan",
        triageMeta: { routingIntent: "PROJECT", complexity: "HIGH" },
    });
    hostedSession.setActiveExecutionWorkflow({
        planName: "fallback-plan",
        triageMeta: { classification: "PLANNED_CHANGE", complexity: "MEDIUM" },
        executionAgent: "engineer",
    });

    assertEquals(runtime.getSessionSnapshot(sessionId)?.workflowContext, {
        canReopenPlanReview: false,
        liveQuestion: false,
        livePlanReview: false,
        liveCodeReview: false,
        liveReviewUrl: undefined,
        routingIntent: "PROJECT",
        complexity: "HIGH",
        planName: "explicit-plan",
    });
});

test("user-authorized agent switch releases active workflows", async () => {
    ensureRuntimeModelFixture();
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "engineer" });
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.setWorkflowPlanName("release-plan");
    await runtime.setActiveExecutionWorkflow(sessionId, {
        planName: "release-plan",
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgent: "engineer",
        executionStarted: true,
        executionAttemptStartedAtMs: 123,
        projectRoot: runtimeProjectRoot(),
        executionCwd: runtimeProjectRoot(),
    });
    const notices: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.SYSTEM_STATUS) notices.push(event.message || "");
    });

    await runtime.switchAgent(sessionId, { agentName: "planner", releaseActiveWorkflow: true });

    const snapshot = runtime.getSessionSnapshot(sessionId);
    assertEquals(snapshot?.activeAgent, "planner");
    assertEquals(snapshot?.activeExecutionWorkflow, null);
    assertEquals(snapshot?.workflowContext?.planName, "release-plan");
    assertEquals(
        notices.some((message) => message.includes("/load-plan")),
        true,
    );
});

test("SessionRuntime rejects image user turns before submission events", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const events: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event.type);
    });

    await assertRejects(
        () =>
            runtime.promptUserTurn(sessionId, {
                initialRequest: "look before accepting",
                initialImages: [{ base64: btoa("img"), mimeType: "image/png" }],
                modelOverride: "agy-cli/gemini-3.8-flash",
            }),
        Error,
        "Antigravity (agy-cli) was removed",
    );

    assertEquals(events.includes(RuntimeEventTypes.USER_MESSAGE), false);
    assertEquals(events.includes(RuntimeEventTypes.TURN_START), false);
});

test("notification routing follows accepted input, not the observing surface", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hosted = sessionHost.getSession(sessionId);
    assertExists(hosted);
    assertEquals((await runtime.steerSession(sessionId, "From the phone", [], "workspace")).queued, true);
    assertEquals(hosted.notificationSurface, "workspace");
    runtime.getSessionSnapshot(sessionId);
    assertEquals(hosted.notificationSurface, "workspace");
    assertEquals((await runtime.steerSession(sessionId, "From the terminal", [], "tui")).queued, true);
    assertEquals(hosted.notificationSurface, "tui");
    agentSession.isStreaming = false;
    assertEquals((await runtime.steerSession(sessionId, "Too late", [], "workspace")).queued, false);
    assertEquals(hosted.notificationSurface, "tui");
    runtime.queueNextTurnMessage(sessionId, "Queued in ACP", [], { inputSurface: "acp" });
    assertEquals(hosted.notificationSurface, "acp");
    assertEquals(runtime.takeNextTurnMessage(sessionId).message?.inputSurface, "acp");
});

test("Workspace gets a stop alert even when the handler suppresses its normal attention event", async () => {
    await withRuntimeCommandFixture("runtime-stop-alert-", async ({ projectRoot, setModelResponseFactory }) => {
        const sessionHost = new SessionHost();
        const runtime = makeRuntime({ sessionHost });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "guide" });
            const hosted = sessionHost.getSession(sessionId);
            assertExists(hosted);
            setModelResponseFactory(() => {
                hosted.suppressNextAgentStoppedAttention();
                return fauxAssistantMessage(fauxText("Finished."));
            });
            const attention: RuntimeAttentionRequestedEvent[] = [];
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.ATTENTION_REQUESTED) attention.push(event);
            });
            await runtime.promptUserTurn(sessionId, { initialRequest: "Finish this turn", inputSurface: "workspace" });
            assertEquals(attention.filter((event) => event.reason === "agentStopped").length, 1);
            assertEquals(attention[0].notificationSurface, "workspace");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("managed Plan review requests persist the container before the adapter starts", async () => {
    await withRuntimeCommandFixture("runtime-review-bookmark-", async ({ homeDir, projectRoot }) => {
        await seedPlan(projectRoot, "first", "# First\n", { planId: "first-id", status: "draft" });
        await seedPlan(projectRoot, "sequence", "# Sequence\n", { planId: "sequence-id", status: "draft" });
        const ownerStore = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const fileStore = openFileSessionStore();
        const runtime = createSessionRuntime({
            sessionStore: ownerStore,
            ownerProcessKind: "test",
            ownerInstanceId: "review-bookmark-writer",
        });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            const managed = runtime.getSessionSnapshot(sessionId)?.managed;
            assert(managed);
            assertEquals(fileStore.getLastPlanReview(managed.runwieldSessionId, managed.projectId), null);
            const seenAtLaunch: Array<LastPlanReviewReference | null> = [];
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction: () => {
                    seenAtLaunch.push(fileStore.getLastPlanReview(managed.runwieldSessionId, managed.projectId));
                    return { outcome: "canceled" };
                },
            });
            const onSurfaceReady = () => {};
            const request = (planId: string, planName: string, extra: Record<string, string> = {}) =>
                runtime.requestInteraction(sessionId, {
                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                    prompt: `Review ${planName}`,
                    _meta: {
                        planId,
                        planName,
                        planningAgentName: "planner",
                        reviewUrl: "https://example.test/review",
                        onSurfaceReady,
                        ...extra,
                    },
                });
            assertEquals((await request("first-id", "first")).outcome, "canceled");
            assertEquals(seenAtLaunch[0]?.planId, "first-id");
            assertEquals(
                (
                    await request("child-id", "child", {
                        reviewContainerPlanId: "sequence-id",
                        reviewContainerPlanName: "sequence",
                        planningAgentName: "architect",
                    })
                ).outcome,
                "canceled",
            );
            assertEquals(seenAtLaunch[1]?.planId, "sequence-id");
            assertEquals(fileStore.getLastPlanReview(managed.runwieldSessionId, managed.projectId), seenAtLaunch[1]);
            assertEquals(Object.keys(seenAtLaunch[1] || {}).sort(), [
                "planId",
                "planName",
                "planningAgentName",
                "requestedAt",
            ]);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            fileStore.close();
            ownerStore.close();
        }
    });
});

test("a fresh managed Session retries the same Sequence approval after a transient authority read failure", async () => {
    await withRuntimeCommandFixture(
        "runtime-reopen-sequence-approval-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const { createPlanWrittenTool } = await import("@runwield/session-runtime/host/plan-submission");
            const { planReviewDocumentRevision } = await import("@runwield/plans/retained-plan-review");
            const { workflowEvents } = await import("@runwield/workflow/events");
            const planId = "runtime-review-sequence";
            await seedPlan(projectRoot, "sequence", "# Sequence", {
                planId,
                status: "draft",
                classification: "PROJECT",
                type: "sequence",
            });
            await seedPlan(projectRoot, "sequence/first", "# First", {
                parentPlan: "sequence",
                status: "draft",
                classification: "PLANNED_CHANGE",
                order: 1,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            });
            const original = new HostedSession({
                id: "original-sequence",
                cwd: projectRoot,
                sessionManager: SessionManager.inMemory(projectRoot),
            });
            original.setRootAgentSession({ dispose() {} });
            original.beginTurn("approve-sequence");
            let reviews = 0;
            original.setInteractionAdapter({
                requestInteraction(request) {
                    reviews++;
                    const documents = request._meta?.sequenceDocuments;
                    const version = request._meta?.displayedVersion;
                    assert(documents && version);
                    return {
                        outcome: "accepted",
                        _meta: {
                            documentRevision: planReviewDocumentRevision(version),
                            sequenceDecision: {
                                approved: true,
                                approvalAction: "run",
                                documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                            },
                        },
                    };
                },
            });
            const approved = await createPlanWrittenTool({ hostedSession: original }).execute(
                "approval-before-downtime",
                { planName: "sequence" },
                undefined,
                undefined,
                {} as import("@earendil-works/pi-coding-agent").ExtensionToolContext,
            );
            assertEquals(approved.details?.outcome, "approved_execute");
            const abandoned = workflowEvents(original).claim({ kinds: ["plan_written"], owningSession: null });
            assert(abandoned);
            workflowEvents(original).settle(abandoned);
            const store = openFileSessionStore();
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            try {
                setModelResponseFactory(() => fauxAssistantMessage(fauxText("Continuing the approved child.")));
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction() {
                        throw new Error("Reopening the accepted Sequence requested another review.");
                    },
                });
                const result = await runtime.runPlanningAgent(sessionId, {
                    intent: "resume",
                    planName: "sequence",
                    agentName: "architect",
                    initialRequest: "Continue the saved Sequence.",
                });
                assertEquals(result.outcome, "approved_execute");
                const approval = result.approval;
                assert(approval?.sequenceReview && result.planName);
                const operationId = approval.sequenceReview.operationId;
                const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                assert(managed);
                const savedReview = () => store.getLastPlanReview(managed.runwieldSessionId, managed.projectId);
                assertEquals(savedReview()?.submission?.operationId, operationId);
                const project = await projects.checkout.admit(projectRoot);
                assert(project.kind === "existing");
                for (const fault of ["directory", "missing"] as const) {
                    await withUnavailableSequenceApprovalAuthority(project.identity, planId, fault, async () => {
                        const error = fault === "missing" ? "approval authority is temporarily unavailable" : "EISDIR";
                        await assertRejects(() => runtime.recoverAcceptedPlanReview(sessionId), Error, error);
                        assertEquals(savedReview()?.submission?.operationId, operationId);
                        assertEquals(savedReview()?.handledOperationId, undefined);
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("sequence/first"))?.attrs.status,
                            "ready_for_work",
                        );
                        assertEquals(
                            await checkoutPlanAccess.readExecutionAttemptId(projectRoot, approval.planId),
                            undefined,
                        );
                    });
                }
                for (const record of ["operations", "sequence-review-results"] as const) {
                    await withMissingSequenceOperationRecords(project.identity, operationId, [record], async () => {
                        await assertRejects(
                            async () => {
                                if (record === "operations") await runtime.reopenPlanReview(sessionId);
                                else await runtime.recoverAcceptedPlanReview(sessionId);
                            },
                            Error,
                            "approval authority is temporarily unavailable",
                        );
                        assertEquals(savedReview()?.submission?.operationId, operationId);
                        assertEquals(savedReview()?.handledOperationId, undefined);
                        assertEquals(
                            await checkoutPlanAccess.readExecutionAttemptId(projectRoot, approval.planId),
                            undefined,
                        );
                    });
                }
                let consents = 0;
                runtime.setInteractionAdapter(sessionId, {
                    async requestInteraction(request) {
                        assertEquals(request.type, RuntimeInteractionTypes.SELECT);
                        assertStringIncludes(request.prompt, "Git is not available");
                        consents++;
                        const before = await checkoutPlanDocuments.open(projectRoot).load("sequence/first");
                        assertExists(before);
                        await checkoutPlanUpdates.saveDefinition(
                            projectRoot,
                            "sequence/first",
                            { summary: "Refreshed catalog summary." },
                            { expectedPlanId: before.attrs.planId, expectedRevision: before.revision },
                        );
                        const after = await checkoutPlanDocuments.open(projectRoot).load("sequence/first");
                        assertExists(after);
                        assert(after.revision !== before.revision);
                        return { outcome: "selected", value: "proceed" };
                    },
                });
                assertEquals(await runtime.recoverAcceptedPlanReview(sessionId), "handled");
                assertEquals(await runtime.recoverAcceptedPlanReview(sessionId), "absent");
                assertEquals(consents, 1);
                assertEquals(savedReview()?.handledOperationId, operationId);
                assertEquals(
                    await checkoutPlanAccess.readExecutionAttemptId(projectRoot, approval.planId),
                    operationId,
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("sequence/first"))?.attrs.status,
                    "in_progress",
                );
                assertEquals(reviews, 1);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

test("review conversation rearm carries the committed approval into Plan execution", async () => {
    await withRuntimeCommandFixture("runtime-rearmed-approval-", async ({ projectRoot, setModelResponseFactory }) => {
        const { checkoutPlanReview } = await import("@runwield/plans/checkout-plan-review");
        const { createPlanReviewSubmission } = await import("@runwield/plans/retained-plan-review");
        const { recordPlanEvent } = await import("../../../src/shared/testing/plan-state-fixture.ts");
        const planId = "rearmed-review";
        const planName = "rearmed";
        await seedPlan(projectRoot, planName, "# Reviewed Work\n", {
            planId,
            status: "draft",
            classification: "PLANNED_CHANGE",
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        await recordPlanEvent({ cwd: projectRoot, planName, event: "review_approved", currentStatus: "draft" });
        workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
        const store = openFileSessionStore();
        const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            const managed = runtime.getSessionSnapshot(sessionId)?.managed;
            assert(managed);
            let reviewRounds = 0;
            let acceptedOperationId = "";
            setModelResponseFactory(() => fauxAssistantMessage(fauxText("I'll follow the current Plan.")));
            runtime.setInteractionAdapter(sessionId, {
                async requestInteraction(request) {
                    if (request.type !== "plan_review") return { outcome: "canceled" };
                    reviewRounds += 1;
                    if (reviewRounds === 1)
                        return {
                            outcome: "accepted",
                            _meta: { approved: false, conversationTurn: true, feedback: "Clarify the Plan." },
                        };
                    const version = request._meta?.displayedVersion;
                    assert(version && request.id);
                    const decision = {
                        approved: true,
                        approvalAction: "run",
                        executionAgent: "engineer",
                        collaborationRecommendation: "autonomous",
                    } as const;
                    const submission = createPlanReviewSubmission(version, decision);
                    assert(submission);
                    assert(runtime.recordPlanReviewSubmission(sessionId, request.id, submission));
                    const accepted = await checkoutPlanReview.accept(projectRoot, version, decision, submission);
                    assertEquals(accepted.approved, true, accepted.feedback);
                    acceptedOperationId = submission.operationId;
                    return { outcome: "accepted", _meta: { approved: true, committedPlanReview: submission } };
                },
            });
            const result = await runtime.reviewSavedPlan(sessionId, planId);
            assertEquals(result.kind === "repair_required", false, JSON.stringify(result));
            assertEquals(reviewRounds, 2);
            assert(acceptedOperationId);
            assertEquals(
                store.getLastPlanReview(managed.runwieldSessionId, managed.projectId)?.handledOperationId,
                acceptedOperationId,
            );
            assert(
                store
                    .listSessionPlanAssociations(managed.runwieldSessionId, managed.projectId)
                    .some(
                        (entry) =>
                            entry.planId === planId &&
                            entry.purpose === "execution" &&
                            entry.reviewOperationId === acceptedOperationId,
                    ),
            );
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});

for (const { approvalAction, retained, edited, dispatched, partial, readinessOnly, name } of [
    {
        approvalAction: "run",
        retained: false,
        edited: false,
        dispatched: false,
        partial: false,
        readinessOnly: false,
        name: "Approve & Run after owner acceptance",
    },
    {
        approvalAction: "later",
        retained: false,
        edited: false,
        dispatched: false,
        partial: false,
        readinessOnly: false,
        name: "Approve Later after owner acceptance",
    },
    {
        approvalAction: "run",
        retained: true,
        edited: false,
        dispatched: false,
        partial: false,
        readinessOnly: false,
        name: "retained in-place preparation with unchanged markdown",
    },
    {
        approvalAction: "run",
        retained: true,
        edited: true,
        dispatched: false,
        partial: false,
        readinessOnly: false,
        name: "retained in-place preparation with changed markdown",
    },
    {
        approvalAction: "run",
        retained: false,
        edited: false,
        dispatched: true,
        partial: false,
        readinessOnly: false,
        name: "Engineer dispatch before Session acknowledgment",
    },
    {
        approvalAction: "run",
        retained: true,
        edited: false,
        dispatched: false,
        partial: true,
        readinessOnly: false,
        name: "interrupted retained execution write",
    },
    {
        approvalAction: "run",
        retained: true,
        edited: true,
        dispatched: false,
        partial: true,
        readinessOnly: false,
        name: "interrupted retained execution write with changed markdown",
    },
    {
        approvalAction: "later",
        retained: true,
        edited: false,
        dispatched: false,
        partial: false,
        readinessOnly: true,
        name: "retained Approve Later after owner acceptance and bookkeeping",
    },
    {
        approvalAction: "run",
        retained: true,
        edited: false,
        dispatched: false,
        partial: false,
        readinessOnly: true,
        name: "retained Approve & Run after readiness and bookkeeping",
    },
] as const) {
    test(`reattaching recovers ${name}`, async () => {
        await withRuntimeCommandFixture(
            "runtime-accepted-review-",
            async ({ projectRoot, setModelResponseFactory }) => {
                const { projects } = await import("@runwield/projects");
                const { create, driver, read } = await import("../../../src/shared/testing/plan-package-fixture.ts");
                const { preparePlanReviewVersion, createPlanReviewSubmission } =
                    await import("@runwield/plans/retained-plan-review");
                const admitted = await projects.checkout.admit(projectRoot);
                assert(admitted.kind === "existing");
                const identity = admitted.identity;
                const { withRetainedPlanFixture } =
                    await import("../../../src/shared/testing/retained-plan-fixture.ts");
                const run = async () => {
                    const definition = {
                        classification: "PLANNED_CHANGE",
                        status: "draft",
                        executionAgent: "engineer",
                        collaborationRecommendation: "autonomous",
                    } as const;
                    const planId = crypto.randomUUID();
                    if (retained)
                        await seedPlan(projectRoot, "one", "# Original approved requirements\n", {
                            ...definition,
                            planId,
                        });
                    else await create(identity, { planId, definition });
                    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
                    const fileStore = openFileSessionStore();
                    const openRuntime = () =>
                        createSessionRuntime({
                            sessionStore: fileStore,
                            ownerProcessKind: "test",
                            ownerInstanceId: crypto.randomUUID(),
                        });
                    const writerRuntime = openRuntime();
                    const recoveredRuntime = openRuntime();
                    const secondRuntime = openRuntime();
                    try {
                        const { sessionId } = await writerRuntime.createSession({
                            cwd: projectRoot,
                            selectDefaultAgent: true,
                        });
                        const managed = writerRuntime.getSessionSnapshot(sessionId)?.managed;
                        assert(managed);
                        const { runwieldSessionId, projectId } = managed;
                        await writerRuntime.closeAllSessionsWhenIdle();
                        const plan = await checkoutPlanDocuments.open(projectRoot).load("one");
                        assert(plan);
                        const { displayedVersion } = await preparePlanReviewVersion(projectRoot, "one", plan.path, {
                            runwieldSessionId,
                        });
                        const decision = {
                            approved: true,
                            approvalAction,
                            executionAgent: "engineer",
                            collaborationRecommendation: "autonomous",
                        } as const;
                        const submission = createPlanReviewSubmission(displayedVersion, decision);
                        const version = serializePlanReviewVersion(displayedVersion);
                        assert(submission && version);
                        const proof = fileStore.acquireSessionActivation({
                            runwieldSessionId,
                            projectId,
                            ownerInstanceId: "browser-owner",
                            ownerProcessKind: "test",
                            expectedGeneration:
                                fileStore.inspectSessionActivation(runwieldSessionId).generation?.generation,
                        });
                        const review = {
                            planId,
                            planName: "one",
                            planningAgentName: "planner",
                        };
                        fileStore.recordLastPlanReview(proof, review);
                        fileStore.recordLastPlanReview(proof, { ...review, submission });
                        fileStore.releaseUnchangedActivation(proof);
                        const acceptedIndividualReview = {
                            version,
                            decision,
                            submission,
                            sessionId: runwieldSessionId,
                            retained,
                        };
                        const killed = await driver({
                            identity,
                            command: "accept-individual-review",
                            planId,
                            acceptedIndividualReview,
                            boundary: "accepted-before-ack",
                        });
                        assertEquals(killed.code, 86, killed.output + killed.errors);
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("one"))?.attrs.status,
                            "approved",
                        );
                        const { seedPlanController } =
                            await import("../../../src/shared/testing/plan-state-fixture.ts");
                        const writeBookkeeping = (year: string) =>
                            seedPlanController(
                                projectRoot,
                                { planName: "one", planId },
                                {
                                    updatedAt: `${year}-01-01T00:00:00.000Z`,
                                    collaborationSyncedAt: `${year}-01-02T00:00:00.000Z`,
                                },
                            );
                        if (retained) await writeBookkeeping("2041");
                        if (readinessOnly && approvalAction === "run") {
                            const ready = await driver({
                                identity,
                                planId,
                                acceptedIndividualReview,
                                command: "finish-individual-readiness",
                            });
                            assertEquals(ready.code, 0, ready.output + ready.errors);
                            assertEquals(
                                (await checkoutPlanDocuments.open(projectRoot).load("one"))?.attrs.status,
                                "ready_for_work",
                            );
                            await writeBookkeeping("2042");
                        } else if (!readinessOnly) {
                            const interrupted = await driver({
                                identity,
                                planId,
                                command:
                                    retained || dispatched
                                        ? "recover-accepted-review-execution"
                                        : "finish-individual-readiness",
                                acceptedIndividualReview,
                                boundary: retained
                                    ? partial
                                        ? "retained-execution-document-written"
                                        : "execution-prepared-before-handoff"
                                    : dispatched
                                      ? "dispatched-before-review-settlement"
                                      : "metadata",
                            });
                            assertEquals(interrupted.code, 86, interrupted.output + interrupted.errors);
                            if (retained) {
                                const started = await checkoutPlanDocuments.open(projectRoot).load("one");
                                assert(started);
                                assertEquals(started.attrs.status, "in_progress");
                                if (!partial) {
                                    assertEquals(started.attrs.retainedReviewExecution?.revision, started.revision);
                                    assertEquals(
                                        started.attrs.retainedReviewExecution?.controllerRevision,
                                        started.controllerRevision,
                                    );
                                }
                                if (!readinessOnly) await writeBookkeeping("2042");
                                if (edited)
                                    await fsWriteFile(
                                        started.path,
                                        started.markdown + "\nChanged after interruption.\n",
                                    );
                            }
                        }
                        const previousAttempt = dispatched
                            ? (await read(identity, planId)).metadata.workflow?.attempt
                            : undefined;
                        const previousSegment = dispatched
                            ? fileStore.getCurrentSessionSegment(runwieldSessionId)
                            : undefined;
                        if (dispatched) {
                            assert(previousAttempt && previousSegment?.kind === "execution");
                            assertEquals(
                                fileStore.getLastPlanReview(runwieldSessionId, projectId)?.handledOperationId,
                                undefined,
                            );
                            const transcript = await fsReadFile(previousSegment.transcriptPath, "utf8");
                            assertEquals(transcript.split("Child dispatched implementation.").length - 1, 1);
                        }
                        const expectedLaunches = approvalAction === "run" && !edited && !dispatched ? 1 : 0;

                        let launches = 0;
                        setModelResponseFactory(() => {
                            launches += 1;
                            return fauxAssistantMessage(fauxText("Initial implementation turn."));
                        });
                        const resumed = await recoveredRuntime.resumeSession({
                            cwd: projectRoot,
                            sessionId: runwieldSessionId,
                        });
                        assert(resumed);
                        const settled = Promise.withResolvers<void>();
                        const unsubscribe = recoveredRuntime.subscribeSessionEvents(resumed.sessionId, (event) => {
                            if (event.type === RuntimeEventTypes.SYSTEM_STATUS && event.level === "error") {
                                settled.reject(new Error(event.message));
                            }
                            if (
                                event.type === RuntimeEventTypes.BUSY_CHANGED &&
                                !event.busy &&
                                fileStore.getLastPlanReview(runwieldSessionId, projectId)?.handledOperationId ===
                                    submission.operationId
                            ) {
                                settled.resolve();
                            }
                        });
                        const deadline = setTimeout(
                            () =>
                                settled.reject(new Error("Reattached Session did not settle the accepted Plan review")),
                            20_000,
                        );
                        try {
                            recoveredRuntime.setInteractionAdapter(resumed.sessionId, {
                                requestInteraction: () => ({ outcome: "canceled" }),
                            });
                            await settled.promise;
                        } finally {
                            clearTimeout(deadline);
                            unsubscribe();
                        }
                        assertEquals(
                            fileStore.getLastPlanReview(runwieldSessionId, projectId)?.handledOperationId,
                            submission.operationId,
                        );
                        const settledPlan = await checkoutPlanDocuments.open(projectRoot).load("one");
                        assertEquals(
                            settledPlan?.attrs.status,
                            approvalAction === "run" ? "in_progress" : "ready_for_work",
                        );
                        if (!retained)
                            assertEquals(
                                Boolean((await read(identity, planId)).metadata.workflow?.attempt),
                                approvalAction === "run",
                            );
                        if (dispatched) {
                            assertEquals(
                                (await read(identity, planId)).metadata.workflow?.attempt?.attemptId,
                                previousAttempt?.attemptId,
                            );
                            assertEquals(
                                fileStore.getCurrentSessionSegment(runwieldSessionId)?.segmentId,
                                previousSegment?.segmentId,
                            );
                        }
                        if (retained) {
                            const bookkeepingYear = readinessOnly && approvalAction === "later" ? "2041" : "2042";
                            assertEquals(
                                settledPlan?.attrs.collaborationSyncedAt,
                                `${bookkeepingYear}-01-02T00:00:00.000Z`,
                            );
                            assertEquals(settledPlan?.attrs.updatedAt, `${bookkeepingYear}-01-01T00:00:00.000Z`);
                        }
                        if (edited) assertStringIncludes(settledPlan?.markdown || "", "Changed after interruption.");
                        assertEquals(launches, expectedLaunches);
                        await recoveredRuntime.closeAllSessionsWhenIdle();

                        const resumedAgain = await secondRuntime.resumeSession({
                            cwd: projectRoot,
                            sessionId: runwieldSessionId,
                        });
                        assert(resumedAgain);
                        secondRuntime.setInteractionAdapter(resumedAgain.sessionId, {
                            requestInteraction: () => ({ outcome: "canceled" }),
                        });
                        await new Promise((resolve) => setTimeout(resolve, 30));
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("one"))?.revision,
                            settledPlan?.revision,
                        );
                        assertEquals(launches, expectedLaunches);
                    } finally {
                        await secondRuntime.closeAllSessionsWhenIdle();
                        await recoveredRuntime.closeAllSessionsWhenIdle();
                        await writerRuntime.closeAllSessionsWhenIdle();
                        fileStore.close();
                    }
                };
                if (retained) await withRetainedPlanFixture(projectRoot, run);
                else await run();
            },
        );
    });
}

for (const activationFails of [false, true]) {
    test(
        activationFails
            ? "reattaching retries the accepted Epic after failed Slicer activation"
            : "reattaching the original Epic review does not dispatch the Slicer handoff twice",
        async () => {
            await withRuntimeCommandFixture(
                "runtime-slicer-approval-",
                async ({ projectRoot, settingsPath, setModelResponseFactory }) => {
                    const { checkoutPlanReview } = await import("@runwield/plans/checkout-plan-review");
                    const { createPlanReviewSubmission } = await import("@runwield/plans/retained-plan-review");
                    const { recordPlanEvent } = await import("../../../src/shared/testing/plan-state-fixture.ts");
                    const { savePlanReviewImages } = await import("@runwield/session-runtime/persistence");
                    const { hasRecordedRequestDispatch } = await import("@runwield/session-runtime/request-attempts");
                    const planId = crypto.randomUUID();
                    const planName = "epic-a";
                    await seedPlan(projectRoot, planName, "# Epic approved requirements", {
                        planId,
                        classification: "PROJECT",
                        type: "epic",
                        status: "draft",
                    });
                    await recordPlanEvent({
                        cwd: projectRoot,
                        planName,
                        event: "review_approved",
                        currentStatus: "draft",
                    });

                    const store = openFileSessionStore();
                    const writer = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
                    const reopened = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
                    const final = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
                    const feedback = "Review annotation: Keep the existing workflow boundary.";
                    const settings = await fsReadFile(settingsPath, "utf8");
                    let launches = 0;
                    setModelResponseFactory((context) => {
                        launches += 1;
                        assertStringIncludes(JSON.stringify(context.messages), feedback);
                        assertStringIncludes(JSON.stringify(context.messages), "Epic approved requirements");
                        assertStringIncludes(JSON.stringify(context.messages), RUNTIME_TEST_PNG);
                        return fauxAssistantMessage(fauxText("Which child Plan should own the migration?"));
                    });

                    try {
                        const { sessionId } = await writer.createSession({ cwd: projectRoot });
                        const managed = writer.getSessionSnapshot(sessionId)?.managed;
                        assert(managed);
                        const { runwieldSessionId, projectId } = managed;
                        writer.setInteractionAdapter(sessionId, {
                            async requestInteraction(request) {
                                assertEquals(request.type, "plan_review");
                                const version = request._meta?.displayedVersion;
                                assert(version && request.id);
                                const decision = { approved: true, approvalAction: "decompose", feedback } as const;
                                const submission = createPlanReviewSubmission(version, decision);
                                assert(submission);
                                const segment = store.getCurrentSessionSegment(runwieldSessionId);
                                assert(segment);
                                const images = savePlanReviewImages(
                                    [{ base64: RUNTIME_TEST_PNG, mimeType: "image/png", name: "boundary.png" }],
                                    segment,
                                );
                                assert(images);
                                assert(
                                    writer.recordPlanReviewSubmission(
                                        sessionId,
                                        request.id,
                                        submission,
                                        "record",
                                        images,
                                    ),
                                );
                                const accepted = await checkoutPlanReview.accept(
                                    projectRoot,
                                    version,
                                    decision,
                                    submission,
                                );
                                assertEquals(accepted.approved, true, accepted.feedback);
                                if (activationFails) {
                                    await fsWriteFile(
                                        settingsPath,
                                        JSON.stringify({
                                            defaultProvider: "missing-provider",
                                            defaultModel: "missing",
                                        }),
                                    );
                                    __resetSettingsForTests();
                                }
                                return {
                                    outcome: "accepted",
                                    _meta: { approved: true, committedPlanReview: submission },
                                };
                            },
                        });

                        const result = await writer.reviewSavedPlan(sessionId, planId);
                        assert("ok" in result);
                        assertEquals(result.ok, !activationFails, JSON.stringify(result));
                        if (!result.ok) assertStringIncludes(result.error || "", "Unknown settings default model");
                        const review = store.getLastPlanReview(runwieldSessionId, projectId);
                        const submission = review?.submission;
                        assert(review && submission);
                        assertEquals(review.handledOperationId, activationFails ? undefined : submission.operationId);
                        const ready = await checkoutPlanDocuments.open(projectRoot).load(planName);
                        assertEquals(ready?.attrs.status, "ready_for_decomposition");
                        assertEquals(launches, activationFails ? 0 : 1);
                        await writer.closeAllSessionsWhenIdle();

                        if (!activationFails) {
                            // The transcript survived a crash before the Session acknowledged the review.
                            const { planId, planName, planningAgentName, approvalImages } = review;
                            const displayed = { planId, planName, planningAgentName };
                            const proof = store.acquireSessionActivation({
                                runwieldSessionId,
                                projectId,
                                ownerInstanceId: "crash-fixture",
                                ownerProcessKind: "test",
                                expectedGeneration:
                                    store.inspectSessionActivation(runwieldSessionId).generation?.generation,
                            });
                            store.recordLastPlanReview(proof, displayed);
                            store.recordLastPlanReview(proof, { ...displayed, submission, approvalImages });
                            store.releaseUnchangedActivation(proof);
                        }
                        const attached = await reopened.resumeSession({
                            cwd: projectRoot,
                            sessionId: runwieldSessionId,
                        });
                        if (!activationFails) {
                            assertEquals(reopened.getSessionSnapshot(attached.sessionId)?.activeAgent, "slicer");
                            const replayedQuestion = attached.replayEvents
                                .flatMap((event) =>
                                    event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA ? [event.delta] : [],
                                )
                                .join("");
                            assertStringIncludes(replayedQuestion, "Which child Plan should own the migration?");
                        }
                        let activationFailed = false;
                        reopened.subscribeSessionEvents(attached.sessionId, (event) => {
                            if (
                                event.type === RuntimeEventTypes.SYSTEM_STATUS &&
                                event.message.includes("Slicer failed: Unknown settings default model")
                            )
                                activationFailed = true;
                        });
                        const wasHandled = () =>
                            store.getLastPlanReview(runwieldSessionId, projectId)?.handledOperationId ===
                            submission.operationId;
                        reopened.setInteractionAdapter(attached.sessionId, {
                            requestInteraction() {
                                throw new Error("Slicer recovery must not require another review answer");
                            },
                        });
                        for (let attempt = 0; attempt < 100; attempt += 1) {
                            if (activationFails ? activationFailed : wasHandled()) break;
                            await new Promise((resolve) => setTimeout(resolve, 20));
                        }
                        await reopened.closeAllSessionsWhenIdle();
                        assertEquals(activationFailed, activationFails);
                        assertEquals(
                            store.getLastPlanReview(runwieldSessionId, projectId)?.handledOperationId,
                            activationFails ? undefined : submission.operationId,
                        );
                        assertEquals(launches, activationFails ? 0 : 1);
                        if (activationFails) {
                            await fsWriteFile(settingsPath, settings);
                            __resetSettingsForTests();
                        }

                        const attachedAgain = await final.resumeSession({
                            cwd: projectRoot,
                            sessionId: runwieldSessionId,
                        });
                        final.setInteractionAdapter(attachedAgain.sessionId, {
                            requestInteraction() {
                                throw new Error("Slicer recovery must not require another review answer");
                            },
                        });
                        for (let attempt = 0; !wasHandled() && attempt < 100; attempt += 1)
                            await new Promise((resolve) => setTimeout(resolve, 20));
                        await final.closeAllSessionsWhenIdle();
                        const segment = store.getCurrentSessionSegment(runwieldSessionId);
                        assert(segment);
                        const transcript = SessionManager.open(segment.transcriptPath);
                        assert(hasRecordedRequestDispatch(transcript, submission.operationId));
                        const question = transcript
                            .getEntries()
                            .filter(
                                (entry) =>
                                    entry.type === "message" &&
                                    entry.message.role === "assistant" &&
                                    JSON.stringify(entry.message.content).includes(
                                        "Which child Plan should own the migration?",
                                    ),
                            );
                        assertEquals(question.length, 1);
                        assertEquals(launches, 1);
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load(planName))?.revision,
                            ready?.revision,
                        );
                        assertEquals(
                            store.getLastPlanReview(runwieldSessionId, projectId)?.handledOperationId,
                            submission.operationId,
                        );
                    } finally {
                        await final.closeAllSessionsWhenIdle();
                        await reopened.closeAllSessionsWhenIdle();
                        await writer.closeAllSessionsWhenIdle();
                        store.close();
                    }
                },
            );
        },
    );
}

test("managed image paste acquires dormant ownership and pending prompt images survive submission", async () => {
    await withRuntimeCommandFixture("runtime-real-image-", async ({ projectRoot, setModelResponseFactory }) => {
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({ cwd: projectRoot });
        const image = { base64: RUNTIME_TEST_PNG, mimeType: "image/png" };
        const events: SessionRuntimeEvent[] = [];
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            events.push(event);
        });
        setModelResponseFactory(async () => {
            const persisted = await runtime.persistSessionImage(created.sessionId, image);
            if (!("base64" in persisted)) throw new Error(persisted.error);
            if (!persisted.path) throw new Error("Image was not persisted");
            assertEquals(persisted.ref?.startsWith("attachment:"), true);
            assertEquals(Buffer.from(await fsReadFile(persisted.path)).toString("base64"), RUNTIME_TEST_PNG);
            return fauxAssistantMessage(fauxText("Image received."));
        });
        try {
            const pasted = await runtime.persistSessionImage(created.sessionId, image);
            if (!("base64" in pasted)) throw new Error(pasted.error);
            if (!pasted.path) throw new Error("Pasted image was not persisted");
            assertEquals(Buffer.from(await fsReadFile(pasted.path)).toString("base64"), RUNTIME_TEST_PNG);
            assertEquals(runtime.getSessionSnapshot(created.sessionId)?.managed?.dormant, true);
            assertEquals(
                (
                    await runtime.promptUserTurn(created.sessionId, {
                        initialRequest: "Inspect.",
                        initialImages: [image],
                    })
                ).ok,
                true,
            );
            const message = events.find((event) => event.type === RuntimeEventTypes.USER_MESSAGE);
            assertEquals(message?.images?.[0]?.ref?.startsWith("attachment:"), true);
            if (!message?.images?.[0]?.path) throw new Error("Prompt image was not persisted");
            assertEquals(Buffer.from(await fsReadFile(message.images[0].path)).toString("base64"), RUNTIME_TEST_PNG);
            assertEquals(runtime.getSessionSnapshot(created.sessionId)?.managed?.dormant, true);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("managed turn reconciles steering when the external SDK omits queue notifications", async () => {
    await withRuntimeCommandFixture("runtime-silent-sdk-", async ({ projectRoot, setModelResponseFactories }) => {
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        const created = await runtime.createSession({ cwd: projectRoot });
        await runtime.switchAgent(created.sessionId, { agentName: "guide" });
        const events: SessionRuntimeEvent[] = [];
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            events.push(event);
        });
        let followup = "";
        setModelResponseFactories([
            async () => {
                const sdk = host.requireSession(created.sessionId).getRootAgentSession();
                // The fault belongs to the external Pi SDK; owned runtime, queue,
                // manager, activation, and handler all execute normally.
                if (!sdk) throw new Error("Active Pi SDK session is missing");
                Reflect.set(sdk, "_emitQueueUpdate", () => {});
                assertEquals((await runtime.steerSession(created.sessionId, "silent steering")).queued, true);
                return fauxAssistantMessage(fauxText("First reply."));
            },
            (context) => {
                followup = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Steering handled."));
            },
        ]);
        try {
            assertEquals((await runtime.promptUserTurn(created.sessionId, { initialRequest: "start" })).ok, true);
            assertStringIncludes(followup, "silent steering");
            assertEquals(
                events
                    .filter((event) => event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED)
                    .map((event) => event.status),
                ["queued", "consumed"],
            );
            assertEquals(
                events.filter(
                    (event) => event.type === RuntimeEventTypes.USER_MESSAGE && event.text === "silent steering",
                ).length,
                1,
            );
            assertEquals(runtime.getQueuedMessages(created.sessionId), []);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});
