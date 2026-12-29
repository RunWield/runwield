import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { getHomeDir } from "@runwield/resources/home";
import { symlink, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import { defineCommittedGitFixture } from "../git-test-fixture.ts";
import type { InterviewQuestion } from "@runwield/tools";
import { AcpWorkspaceSessionClient } from "../../apps/desktop/acp/workspace-session-client.ts";
import { WORKSPACE_EXTENSION, type WorkspaceJsonRecord } from "@runwield/acp/workspace-contract";
import type { SessionBinding, SessionClientView } from "../../apps/workspace/client/session-client.ts";

interface ProviderContent {
    type: string;
    text?: string;
}
export interface ProviderMessage {
    role: string;
    content: string | ProviderContent[] | null;
    tool_call_id?: string;
}
interface ProviderRequestBody {
    messages: ProviderMessage[];
}
export interface RecordedProviderRequest {
    raw: string;
    messages: ProviderMessage[];
    authorization: string | undefined;
}
export interface ProviderStep {
    text?: string;
    chunks?: string[];
    question?: InterviewQuestion;
    writePlan?: { id?: string; name?: string; body?: string; mode?: "review" };
    background?: string;
    bash?: string;
    inspectDiff?: string;
    taskCompleted?: string;
    approveReview?: boolean;
    workRecord?: { title: string; summary: string };
    hold?: boolean;
}

/** A real HTTP boundary. Held streams have already emitted their first chunk. */
export async function startSessionProvider() {
    const requests: RecordedProviderRequest[] = [];
    const steps: ProviderStep[] = [];
    const held = new Set<() => void>();
    const streams = new Set<ServerResponse>();
    const failures: string[] = [];
    const server = createServer(async (request, response) => {
        try {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = JSON.parse(raw) as ProviderRequestBody;
            requests.push({ raw, messages: body.messages, authorization: request.headers.authorization });
            if (request.headers.authorization !== "Bearer fixture-key") {
                response.writeHead(401).end();
                return;
            }
            const step = steps.shift();
            if (!step) {
                failures.push("Unexpected provider request");
                response.writeHead(500).end();
                return;
            }
            response.writeHead(200, { "content-type": "text/event-stream" });
            const write = (delta: ProviderDelta, finish: string | null = null) => writeChunk(response, delta, finish);
            const tool = step.writePlan ? { name: "write_plan", args: step.writePlan }
                : step.background ? { name: "background_task", args: { action: "start", command: step.background } }
                : step.bash ? { name: "bash", args: { command: step.bash } }
                : step.inspectDiff ? { name: "review_diff", args: { command: "show", path: step.inspectDiff } }
                : step.taskCompleted ? { name: "task_completed", args: { message: step.taskCompleted } }
                : step.workRecord ? { name: "work_record_completed", args: step.workRecord }
                : step.approveReview ? { name: "review_complete", args: { approved: true } }
                : step.question ? { name: "user_interview", args: { question: step.question } }
                : null;
            if (tool) {
                write({
                    role: "assistant",
                    tool_calls: [
                        {
                            index: 0,
                            id: `interview-${requests.length}`,
                            type: "function",
                            function: {
                                name: tool.name,
                                arguments: JSON.stringify(tool.args),
                            },
                        },
                    ],
                });
            } else {
                const chunks = step.chunks ?? [step.text ?? "Provider turn complete."];
                for (const content of chunks) write({ role: "assistant", content });
            }
            const finish = () => {
                held.delete(finish);
                if (!response.destroyed) {
                    write({}, tool ? "tool_calls" : "stop");
                    response.end("data: [DONE]\n\n");
                }
            };
            if (step.hold) {
                held.add(finish);
                streams.add(response);
                response.once("close", () => streams.delete(response));
                response.once("close", () => held.delete(finish));
            } else finish();
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
            response.destroy();
        }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Provider did not bind TCP.");
    return {
        server,
        requests,
        failures,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        enqueue: (...next: ProviderStep[]) => steps.push(...next),
        emit: (text: string) => {
            for (const response of streams) writeChunk(response, { role: "assistant", content: text }, null);
        },
        emitThinking: (text: string) => {
            for (const response of streams) writeChunk(response, { reasoning_content: text }, null);
        },
        release: () => {
            for (const finish of [...held]) finish();
        },
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}
interface ProviderToolCall {
    index: number;
    id: string;
    type: string;
    function: { name: string; arguments: string };
}
interface ProviderDelta {
    reasoning_content?: string;
    role?: string;
    content?: string;
    tool_calls?: ProviderToolCall[];
}
function writeChunk(response: ServerResponse, delta: ProviderDelta, finish_reason: string | null) {
    response.write(
        `data: ${JSON.stringify({ id: "fixture-response", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
}
const gitProject = defineCommittedGitFixture();
export const sourceCliPath = fileURLToPath(new URL("../../apps/cli/cli.ts", import.meta.url));

export async function waitForSession(
    predicate: () => boolean | Promise<boolean>,
    diagnostics: () => string = () => "",
    timeout = 20_000,
): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`Session wait timed out. ${diagnostics()}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

/** Private credentials and paths can also be passed to the real Electron host. */
export async function makeSessionProcessFixture() {
    const home = await mkdtemp(join(tmpdir(), "workspace-session-home-"));
    const project = await gitProject.checkout();
    const provider = await startSessionProvider();
    const state = join(home, ".wld");
    const temporary = join(home, "tmp");
    const database = join(home, "memory.db");
    await mkdir(state);
    // The isolated test and its subprocesses inspect the same saved Projects.
    const projects = join(getHomeDir(), ".wld", "projects");
    await mkdir(projects, { recursive: true });
    await symlink(projects, join(state, "projects"), "junction");
    await mkdir(temporary);
    // Use the supported user Agent override, not a substituted tool implementation.
    await mkdir(join(state, "agents"));
    await writeFile(
        join(state, "agents", "router.md"),
        "---\nname: Router\ndescription: Local provider interview fixture\nsharedPractice: [user-authority]\ntools: [user_interview, background_task, bash]\n---\nFollow the user's request. Ask structured questions when needed.\n",
    );
    await writeFile(
        join(state, "settings.json"),
        JSON.stringify({
            defaultProvider: "fixture",
            defaultModel: "fixture",
            notifications: { enabled: false },
            onboardingTutorialOfferHandled: true,
        }),
        { mode: 0o600 },
    );
    await writeFile(join(state, "auth.json"), JSON.stringify({ fixture: { type: "api_key", key: "fixture-key" } }), {
        mode: 0o600,
    });
    await writeFile(
        join(state, "models.json"),
        JSON.stringify({
            providers: {
                fixture: {
                    name: "Local fixture",
                    baseUrl: provider.baseUrl,
                    apiKey: "fixture-key",
                    api: "openai-completions",
                    models: [
                        {
                            id: "fixture",
                            name: "Fixture",
                            api: "openai-completions",
                            reasoning: false,
                            input: ["text", "image"],
                            contextWindow: 128000,
                            maxTokens: 4096,
                        },
                    ],
                },
            },
        }),
        { mode: 0o600 },
    );
    const env: NodeJS.ProcessEnv = {
        HOME: home,
        USERPROFILE: home,
        TMPDIR: temporary,
        TEMP: temporary,
        TMP: temporary,
        MNEMOTECA_DB_PATH: database,
        PATH: process.env.PATH || "/usr/bin:/bin",
        NO_COLOR: "1",
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    const runtimes: SessionProcess[] = [];
    return {
        home,
        project,
        temporary,
        database,
        env,
        provider,
        sourceCliPath,
        bunExecutable: process.execPath,
        launch: (workspaceAdmission = false, omitCodeReview = false) => {
            const runtime = launchSessionProcess(project, env, workspaceAdmission, omitCodeReview);
            runtimes.push(runtime);
            return runtime;
        },
        cleanup: async () => {
            try {
                for (const runtime of runtimes) await runtime.shutdown();
            } finally {
                await provider.close();
                await rm(home, { recursive: true, force: true });
                await rm(project, { recursive: true, force: true });
            }
        },
    };
}
interface WireMethod {
    method?: string;
    id?: string | number;
    params?: WorkspaceJsonRecord;
    result?: WorkspaceJsonRecord;
    error?: { code: number; message: string; data?: WorkspaceJsonRecord };
}
export interface DelayedWireResponse {
    received: Promise<void>;
    readonly result: WorkspaceJsonRecord | null;
    release(): void;
}
interface ResponseGate extends DelayedWireResponse {
    capture(deliver: () => void, result: WorkspaceJsonRecord | null): void;
}
export interface SessionProcess {
    /** Delay one genuine subprocess response, while later frames continue through the transport. */
    delayNextResponse(method: string): DelayedWireResponse;
    requestRaw(method: string, params: WorkspaceJsonRecord): Promise<WireMethod>;
    sentMethods: string[];
    child: ChildProcessWithoutNullStreams;
    client: AcpWorkspaceSessionClient;
    view: () => SessionClientView;
    binding: () => SessionBinding;
    stderr: () => string;
    wait: (predicate: (view: SessionClientView) => boolean) => Promise<void>;
    shutdown: () => Promise<void>;
}
function launchSessionProcess(project: string, env: NodeJS.ProcessEnv, workspaceAdmission = false, omitCodeReview = false): SessionProcess {
    const child = spawn(process.execPath, [sourceCliPath, "acp"], {
        cwd: project,
        env,
        stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-16000);
    });
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const sentMethods: string[] = [];
    let pendingWire = "";
    const wireDecoder = new TextDecoder();
    const requests = new Map<string | number, string>();
    const rawResponses = new Map<string | number, (frame: WireMethod) => void>();
    const responseGates = new Map<string, ResponseGate[]>();
    const allGates: ResponseGate[] = [];
    const output = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            pendingWire += wireDecoder.decode(chunk, { stream: true });
            let boundary: number;
            while ((boundary = pendingWire.indexOf("\n")) >= 0) {
                const line = pendingWire.slice(0, boundary + 1);
                const frame: WireMethod = JSON.parse(line);
                if (frame.method) {
                    sentMethods.push(frame.method);
                    if (frame.id !== undefined) requests.set(frame.id, frame.method);
                }
                if (omitCodeReview && frame.method === "initialize") {
                    const capabilities = frame.params?.clientCapabilities as WorkspaceJsonRecord | undefined;
                    const meta = capabilities?._meta as WorkspaceJsonRecord | undefined;
                    const workspace = meta?.[WORKSPACE_EXTENSION] as WorkspaceJsonRecord | undefined;
                    if (workspace) delete workspace.codeReview;
                    controller.enqueue(Buffer.from(`${JSON.stringify(frame)}\n`));
                } else controller.enqueue(Buffer.from(line));
                pendingWire = pendingWire.slice(boundary + 1);
            }
        },
    });
    void output.readable.pipeTo(Writable.toWeb(child.stdin)).catch(() => {});
    const runtimeExit = new AbortController();
    child.once("exit", (_code, signal) => {
        if (signal) runtimeExit.abort();
    });
    const client = new AcpWorkspaceSessionClient({
        runtimeExit: runtimeExit.signal,
        connectionId: `process-${child.pid}`,
        workspaceAdmission,
        project,
        input: new ReadableStream<Uint8Array>({
            start(controller) {
                let pending = "";
                const decoder = new TextDecoder();
                child.stdout.on("data", (chunk: Buffer) => {
                    pending += decoder.decode(chunk, { stream: true });
                    let boundary: number;
                    while ((boundary = pending.indexOf("\n")) >= 0) {
                        const line = pending.slice(0, boundary + 1);
                        pending = pending.slice(boundary + 1);
                        const frame: WireMethod = JSON.parse(line);
                        const raw = !frame.method && frame.id !== undefined ? rawResponses.get(frame.id) : undefined;
                        if (raw && frame.id !== undefined) {
                            rawResponses.delete(frame.id);
                            raw(frame);
                            continue;
                        }
                        const method = !frame.method && frame.id !== undefined ? requests.get(frame.id) : undefined;
                        const gate = method ? responseGates.get(method)?.shift() : undefined;
                        if (method && frame.id !== undefined) requests.delete(frame.id);
                        const deliver = () => controller.enqueue(Buffer.from(line));
                        if (gate) gate.capture(deliver, frame.result || null);
                        else deliver();
                    }
                });
                child.stdout.once("end", () => controller.close());
                child.stdout.once("error", (error) => controller.error(error));
            },
            cancel() {
                child.stdout.destroy();
            },
        }),
        output: output.writable,
    });
    let current: SessionClientView;
    client.observe((view) => {
        current = view;
    });
    return {
        async requestRaw(method, params) {
            const id = `test-${crypto.randomUUID()}`;
            const result = Promise.withResolvers<WireMethod>();
            rawResponses.set(id, result.resolve);
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
            const timer = setTimeout(() => result.reject(new Error(`No response for ${method}`)), 5000);
            try { return await result.promise; }
            finally { clearTimeout(timer); rawResponses.delete(id); }
        },
        delayNextResponse(method) {
            let captured: (() => void) | null = null;
            let released = false;
            let result: WorkspaceJsonRecord | null = null;
            let received: () => void = () => {};
            const gate: ResponseGate = {
                received: new Promise<void>((resolve) => {
                    received = resolve;
                }),
                get result() {
                    return result;
                },
                capture(deliver, value) {
                    result = value;
                    received();
                    if (released) deliver();
                    else captured = deliver;
                },
                release() {
                    released = true;
                    captured?.();
                    captured = null;
                },
            };
            responseGates.set(method, [...(responseGates.get(method) || []), gate]);
            allGates.push(gate);
            return gate;
        },
        sentMethods,
        child,
        client,
        view: () => current,
        binding: () => ({ connectionId: current.connectionId, project: current.project, sessionId: current.sessionId }),
        stderr: () => stderr,
        wait: (predicate) =>
            waitForSession(
                () => predicate(current),
                () => `${JSON.stringify(current)}\n${stderr}`,
            ),
        shutdown: async () => {
            for (const gate of allGates) gate.release();
            const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
            try {
                await client.dispose();
            } catch {
                child.kill("SIGKILL");
            } finally {
                child.stdin.end();
                await exited;
                clearTimeout(timer);
            }
        },
    };
}

interface ContinuationOwnerEnvironment {
    project: string;
    env: NodeJS.ProcessEnv;
    bunExecutable: string;
}
interface ContinuationOwnerReply {
    id: number;
    value: string;
}
/** A second real Core process, not an ACP or tool substitute. */
export function launchContinuationOwner(fixture: ContinuationOwnerEnvironment) {
    const pending = new Map<number, (reply: string) => void>();
    let sequence = 0;
    const child = spawn(
        fixture.bunExecutable,
        [fileURLToPath(new URL("../integration/session/testing/continuation-runtime-process.ts", import.meta.url))],
        {
            cwd: fixture.project,
            env: fixture.env,
            stdio: ["pipe", "pipe", "pipe"],
        },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let boundary: number;
        while ((boundary = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 1);
            if (!line.startsWith("RUNTIME:")) continue;
            const reply: ContinuationOwnerReply = JSON.parse(line.slice(8));
            pending.get(reply.id)?.(reply.value);
            pending.delete(reply.id);
        }
    });
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    return {
        command: (action: string, sessionId?: string, text?: string) =>
            new Promise<string>((resolve, reject) => {
                const id = ++sequence;
                const timer = setTimeout(() => reject(new Error(stderr || "Runtime command timed out")), 20000);
                pending.set(id, (reply) => {
                    clearTimeout(timer);
                    resolve(reply);
                });
                child.stdin.write(JSON.stringify({ id, action, sessionId, text }) + "\n");
            }),
        shutdown: async () => {
            child.stdin.end();
            const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
            await exited;
            clearTimeout(timer);
        },
    };
}
