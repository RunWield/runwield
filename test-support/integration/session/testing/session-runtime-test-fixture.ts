import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { getHomeDir } from "@runwield/resources/home";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";
import type { RunWieldModel } from "@runwield/pi-ai/models";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { SessionHost, type AgentHandler, type DisposableLike } from "@runwield/session-runtime/host";
import { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { mkdirSync as fsMkdirSync, statSync as fsStatSync, writeFileSync as fsWriteFileSync } from "node:fs";
import { mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import process from "node:process";
import { after, before } from "node:test";
import { withProcessGlobalTestLock } from "../../../process-global-lock.ts";
import { assertWorkflowBinaryCallsSupported, writeWorkflowBinaryFixtures } from "../../../workflow-binary-fixtures.ts";

export interface ConstructorOptions {
    key: string;
}

export interface QueueFixtureEvent {
    type: "queue_update";
    steering: string[];
    followUp: string[];
}

export interface DeferredVoidResult {
    promise: Promise<void>;
    resolve: () => void;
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

export interface RuntimeFixtureOptions {
    sessionHost?: SessionHost;
}

export function registerSessionRuntimeBinaryHooks(): void {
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
}

export const RUNTIME_TEST_PROVIDER = "session-runtime-test";
export const RUNTIME_TEST_MODEL = "fixture-model";
export const RUNTIME_TEST_API = "session-runtime-faux";
// A real PNG is required: invalid image bytes are omitted during prompt preparation.
export const RUNTIME_TEST_PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

let runtimeFauxProvider: ReturnType<typeof registerFauxProvider> | null = null;

export function runtimeProjectRoot(): string {
    const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
    const home = getHomeDir();
    if (!sandboxHome) {
        throw new Error("SessionRuntime tests must run through scripts/run-tests.ts with an isolated HOME");
    }
    const projectRoot = join(home, "runtime-project");
    fsMkdirSync(projectRoot, { recursive: true });
    return projectRoot;
}

export function ensureRuntimeModelFixture(): void {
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

export function setRuntimeModelMessages(messages: ReturnType<typeof fauxAssistantMessage>[]): void {
    ensureRuntimeModelFixture();
    runtimeFauxProvider?.setResponses([
        ...messages.map((message) => () => message),
        ...Array.from({ length: 100 }, () => () => fauxAssistantMessage(fauxText("SessionRuntime fixture response."))),
    ]);
}

export function setRuntimeModelResponseFactories(factories: FauxResponseFactory[]): void {
    ensureRuntimeModelFixture();
    runtimeFauxProvider?.setResponses([
        ...factories,
        ...Array.from({ length: 100 }, () => () => fauxAssistantMessage(fauxText("SessionRuntime fixture response."))),
    ]);
}

export function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True while the OS still has a process with this pid. */
export function processAlive(pid: number): boolean {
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
export async function waitForProcessDeath(pid: number, timeoutMs: number = 5000): Promise<boolean> {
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
export async function removeTempDir(path: string): Promise<void> {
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

export function deferredVoid(): DeferredVoidResult {
    let resolve: () => void = () => {};
    const promise = new Promise<void>((done) => {
        resolve = () => done(undefined);
    });
    return { promise, resolve };
}

export function makeRuntime(options: RuntimeFixtureOptions = {}): SessionRuntime {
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
export function attachExternalAgentSession(
    _runtime: SessionRuntime,
    sessionHost: SessionHost,
    agentSession: DisposableLike,
    handler: AgentHandler = () => Promise.resolve({ kind: "complete" }),
): Promise<string> {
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

type FixtureModel = Partial<Pick<RunWieldModel, "provider" | "input" | "executionBackend" | "contextWindow">>;
export type PersistedFixtureMessage = Parameters<SessionManager["appendMessage"]>[0];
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
export interface SteeringFixture extends DisposableLike {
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

export function makeSteeringAgentSession(): SteeringFixture {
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
