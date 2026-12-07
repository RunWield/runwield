import { crc32 } from "node:zlib";
import { Buffer } from "node:buffer";
import { runtimeSourceArgs } from "../../../../../test-support/runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import {
    chmod as fsChmod,
    mkdtemp as fsMkdtemp,
    mkdir as fsMkdir,
    copyFile as fsCopyFile,
    writeFile as fsWriteFile,
    rm as fsRm,
    stat as fsStat,
    readdir as fsReaddir,
    realpath as fsRealpath,
    readFile as fsReadFile,
} from "node:fs/promises";
import { delimiter, join } from "node:path";
import { serveHttp } from "@runwield/resources/http-server";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../../test-support/assertions.ts";
import { processLines } from "./remote-runtime-lines.ts";
import { projects } from "@runwield/projects";
import { USE_PROJECT_MEMORY } from "@runwield/project-runtime/memory-collection";
import { writeWorkflowBinaryFixtures } from "../../../../../test-support/workflow-binary-fixtures.ts";
import type { MemoryRequest } from "@runwield/session-runtime/remote/memory";
import {
    type RuntimeCommandFixture,
    type RuntimeCommandFixtureOptions,
    withRuntimeCommandFixture,
} from "../../testing/runtime-command-fixture.ts";
import { defineCommittedGitFixture } from "../../../../../test-support/git-test-fixture.ts";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { startRemoteControlService } from "../control.ts";
import { writeProjectIdentitySshFixture } from "./project-identity-test-fixture.ts";
import { RemoteSessionControl } from "@runwield/session-runtime/remote";
import {
    type RemoteSessionControlRequest,
    type RemoteSessionControlResponse,
    type RemoteSessionRequest,
} from "@runwield/session-runtime/remote";
import {
    type RuntimeClientCommand,
    type RuntimeClientInput,
    type RuntimeClientReport,
    type RuntimeReviewConfiguration,
} from "./remote-runtime-test-client.ts";
import type { ResolvedRemoteTarget } from "../target.ts";
import process from "node:process";

const repositories = defineCommittedGitFixture({ "sentinel.txt": "remote initial\n" });
/** A valid 1x1 PNG with an ancillary chunk larger than the ordinary Session append limit. */
export function largeReviewPng() {
    const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
    );
    const textLength = 17 * 1024 * 1024;
    const text = Buffer.alloc(textLength + 12, 57);
    text.writeUInt32BE(textLength);
    text.write("tEXt", 4, "ascii");
    text.write("review\0", 8, "ascii");
    text.writeUInt32BE(crc32(text.subarray(4, -4)), text.length - 4);
    return Buffer.concat([png.subarray(0, 33), text, png.subarray(33)]);
}

export function latch() {
    let release = () => {};
    const promise = new Promise<void>((resolve) => (release = resolve));
    return { promise, release };
}
export async function within<T>(promise: Promise<T>, ms = 20000): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>(
                (_, reject) => (timeout = setTimeout(() => reject(new Error("Remote runtime timeout")), ms)),
            ),
        ]);
    } finally {
        clearTimeout(timeout);
    }
}
export interface CapturedControl {
    request: RemoteSessionControlRequest;
    response: string;
}
export interface RuntimeProxyPolicy {
    memoryAfter?: (input: MemoryRequest, response: Response) => Promise<Response>;
    before?: (
        request: RemoteSessionRequest | RemoteSessionControlRequest,
        path: string,
    ) => Promise<Response | undefined>;
    handle?: (
        request: RemoteSessionRequest | RemoteSessionControlRequest,
        path: string,
        response: Response,
    ) => Promise<Response>;
}
export interface RuntimeModelRequestOptions {
    maxTokens?: number;
}
export interface RuntimeModelRequest {
    provider: string;
    model: string;
    simple: boolean;
    options: RuntimeModelRequestOptions;
}
export interface CapturedMcpTraffic {
    path: string;
    body?: string;
    response?: string;
}
export interface RuntimeFixture extends RuntimeCommandFixture {
    review: RuntimeReviewConfiguration;
    browserRequests: string[];
    remoteProject: string;
    remoteHome: string;
    remoteCommandLog: string;
    resources: string;
    connection: { port: number; credential: string };
    memoryCollection: string;
    memoryRequests: MemoryRequest[];
    store: ReturnType<typeof openFileSessionStore>;
    control: RemoteSessionControl;
    controls: CapturedControl[];
    saves: RemoteSessionRequest[];
    modelRequests: RuntimeModelRequest[];
    mcpTraffic: CapturedMcpTraffic[];
    policy: RuntimeProxyPolicy;
    start(cwd?: string): Promise<RuntimeProcess>;
    dropConnection(): Promise<void>;
}
export interface RuntimeProcess {
    send(command: RuntimeClientCommand): Promise<void>;
    read(): Promise<RuntimeClientReport>;
    close(): Promise<void>;
    terminate(): Promise<void>;
}
async function startProcess(
    input: RuntimeClientInput,
    remoteHome: string,
    remotePath: string,
): Promise<RuntimeProcess> {
    const child = spawnNativeProcess(process.execPath, {
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--quiet",
            "--config",
            new URL("../../../../../deno.json", import.meta.url).pathname,
            new URL("./remote-runtime-test-client.ts", import.meta.url).pathname,
        ]),
        cwd: input.cwd,
        env: {
            HOME: remoteHome,
            TMPDIR: join(remoteHome, "tmp"),
            WLD_TEST_SANDBOX_HOME: remoteHome,
            MNEMOTECA_DB_PATH: join(remoteHome, "memory.db"),
            PATH: remotePath,
        },
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
    });
    const writer = child.stdin.getWriter();
    const reader = processLines(child.stdout);
    const stderr = new Response(child.stderr).text();
    async function send(value: RuntimeClientInput | RuntimeClientCommand) {
        await writer.write(new TextEncoder().encode(JSON.stringify(value) + "\n"));
    }
    await send(input);
    let stopped = false;
    return {
        send,
        async read() {
            // Real validation includes Git repair, recording and publication, not only a model turn.
            const next = await within(reader.read(), 120_000);
            if (next.done) throw new Error(`Remote client exited: ${await stderr}`);
            return JSON.parse(next.value);
        },
        async terminate() {
            if (stopped) return;
            stopped = true;
            child.kill("SIGKILL");
            await child.status;
            await reader.cancel().catch(() => {});
            reader.releaseLock();
            await writer.close().catch(() => {});
            writer.releaseLock();
            await stderr;
        },
        async close() {
            if (stopped) return;
            stopped = true;
            await send({ kind: "close" }).catch(() => {});
            await writer.close().catch(() => {});
            writer.releaseLock();
            try {
                const status = await within(child.status, 5000);
                assertEquals(status.code, 0, await stderr);
            } finally {
                try {
                    child.kill("SIGKILL");
                } catch {
                    /* Already exited. */
                }
                await child.status;
                await reader.cancel().catch(() => {});
                reader.releaseLock();
                await stderr;
            }
        },
    };
}
interface SourceRuntimeFixture extends RuntimeFixture {
    target: ResolvedRemoteTarget;
}

interface RemoteRuntimeFixtureOptions extends RuntimeCommandFixtureOptions {
    planSource?: RuntimeClientInput["planSource"];
}

/** The laptop binds the Session to the same Project as the surviving execution checkout. */
export function withRetainedRemoteRuntimeFixture(
    run: (fixture: RuntimeFixture) => Promise<void>,
    options: RuntimeCommandFixtureOptions = {},
) {
    return withRemoteRuntimeFixture(run, { ...options, planSource: "retained-checkout" });
}

export async function withRemoteRuntimeFixture(
    run: (fixture: SourceRuntimeFixture) => Promise<void>,
    options: RemoteRuntimeFixtureOptions = {},
) {
    await withRuntimeCommandFixture(
        "remote-runtime-",
        async (local) => {
            const remoteProject = await fsRealpath(await repositories.checkout());
            const remoteHome = await fsRealpath(await fsMkdtemp(join(tmpdir(), "remote-runtime-home-")));
            await fsMkdir(join(remoteHome, "tmp"));
            const remoteBin = await writeWorkflowBinaryFixtures(remoteHome);
            const remoteCommandLog = join(remoteHome, "git-commands.log");
            await fsWriteFile(
                join(remoteBin, "git"),
                `#!/bin/sh\nprintf '%s\\n' "$*" >> '${remoteCommandLog}'\nexec /usr/bin/git "$@"\n`,
            );
            await fsChmod(join(remoteBin, "git"), 0o700);
            await fsRm(join(remoteBin, "mnemoteca"));
            const remotePath = `${remoteBin}:/usr/bin:/bin`;
            const resources =
                options.planSource === "mounted-store"
                    ? join(local.homeDir, ".wld")
                    : join(remoteHome, "mounted-personal-resources");
            await fsMkdir(join(resources, "agents"), { recursive: true });
            await fsMkdir(join(remoteHome, ".wld"), { recursive: true });
            const mountedSettings = join(resources, "settings.json");
            if (local.settingsPath !== mountedSettings) await fsCopyFile(local.settingsPath, mountedSettings);
            await fsWriteFile(
                join(resources, "agents", "remote-runtime.md"),
                `---\nname: Remote Runtime\ndescription: Test project conversation\ntools:\n    - read\n    - write\n    - see_image\n    - memory\n    - delegate_agent\n    - background_task\n---\nUse project tools when asked, then answer.\n`,
            );
            await fsWriteFile(join(remoteHome, ".wld", "settings.json"), "remote profile must not be read");
            await fsWriteFile(join(local.projectRoot, "sentinel.txt"), "laptop initial\n");
            const reviewDirectory = `/tmp/wld-remote-${randomBytes(16).toString("hex")}`;
            await fsMkdir(reviewDirectory, { mode: 0o700 });
            const reservation = createServer();
            await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
            const address = reservation.address();
            assert(address && typeof address !== "string");
            const review = {
                socketPath: join(reviewDirectory, "review.sock"),
                origin: `http://127.0.0.1:${address.port}`,
            };
            await new Promise<void>((resolve, reject) =>
                reservation.close((error) => (error ? reject(error) : resolve())),
            );
            const browserRequests: string[] = [];
            const store = openFileSessionStore({ baseDir: join(local.homeDir, "laptop-history") });
            const identity = { buildId: "a".repeat(64), protocol: 1 };
            const identityResult = await projects.checkout.admit(local.projectRoot);
            if (identityResult.kind !== "existing")
                throw new Error(`Unexpected Project identity: ${identityResult.kind}`);
            const memoryCollection = options.planSource ? USE_PROJECT_MEMORY : identityResult.identity.projectId;
            if (options.planSource) {
                const transportBin = join(local.homeDir, "ssh-fixture-bin");
                await fsMkdir(transportBin);
                await writeProjectIdentitySshFixture(transportBin, remoteHome);
                // The enclosing runtime fixture holds the process lock and restores PATH.
                process.env.PATH = [transportBin, process.env.PATH].join(delimiter);
            }
            const target: ResolvedRemoteTarget = {
                host: {
                    hostname: "remote-runtime.example",
                    user: "tester",
                    port: 22,
                    hostKeyFingerprint: "SHA256:runtime",
                },
                cwd: remoteProject,
                home: remoteHome,
                os: "Linux",
                arch: "x86_64",
                gitRoot: remoteProject,
                gitDir: join(remoteProject, ".git"),
                gitCommonDir: join(remoteProject, ".git"),
                primaryRoot: remoteProject,
                isWorktree: false,
            };
            const startService = () =>
                startRemoteControlService(
                    identity,
                    {
                        baseDir: store.path,
                        targetLabel: `fixture:${remoteProject}`,
                        target,
                    },
                    memoryCollection,
                    review.origin,
                    options.planSource
                        ? { host: "fixture-host", cwd: remoteProject, remoteHome, executable: join(remoteHome, "wld") }
                        : undefined,
                );
            let service = startService();
            const controls: CapturedControl[] = [];
            const saves: RemoteSessionRequest[] = [];
            const modelRequests: RuntimeModelRequest[] = [];
            const mcpTraffic: RuntimeFixture["mcpTraffic"] = [];
            const memoryRequests: MemoryRequest[] = [];
            const policy: RuntimeProxyPolicy = {};
            let baseUrl = `http://127.0.0.1:${service.port}`;
            const proxy = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
                const path = new URL(request.url).pathname;
                const body = request.method === "POST" ? await request.text() : undefined;
                // The laptop browser is an external boundary; do not launch it in automated tests.
                if (path === "/browser/open") {
                    assertEquals(request.headers.get("authorization"), `Bearer ${service.credential}`);
                    browserRequests.push(JSON.parse(body || "{}").url);
                    return Response.json({ opened: true });
                }
                if (path === "/models/stream" && body) modelRequests.push(JSON.parse(body));
                if (path === "/memory" && body) memoryRequests.push(JSON.parse(body));
                if (body && policy.before && (path === "/session/control" || path === "/session/request")) {
                    const input: RemoteSessionRequest | RemoteSessionControlRequest = JSON.parse(body);
                    const interrupted = await policy.before(input, path);
                    if (interrupted) return interrupted;
                }
                const response = await fetch(`${baseUrl}${path}`, {
                    method: request.method,
                    headers: request.headers,
                    body,
                });
                if (path.startsWith("/mcp/")) {
                    mcpTraffic.push({
                        path,
                        body,
                        ...(path === "/mcp/config" ? { response: await response.clone().text() } : {}),
                    });
                }
                if (path === "/memory" && body && policy.memoryAfter) {
                    return await policy.memoryAfter(JSON.parse(body), response);
                }
                if (path === "/session/control" || path === "/session/request") {
                    const input: RemoteSessionControlRequest | RemoteSessionRequest = JSON.parse(body || "{}");
                    if (path === "/session/control") {
                        controls.push({
                            request: input as RemoteSessionControlRequest,
                            response: await response.clone().text(),
                        });
                    } else saves.push(input as RemoteSessionRequest);
                    if (policy.handle) return await policy.handle(input, path, response);
                }
                return response;
            });
            assert(proxy.addr.transport === "tcp");
            const connection = { port: proxy.addr.port, credential: service.credential };
            const processes: RuntimeProcess[] = [];
            // A synthetic SSH connection still sends the production health heartbeat.
            const heartbeat = setInterval(() => {
                void fetch(`${baseUrl}/health`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${service.credential}` },
                })
                    .then((response) => response.text())
                    .catch(() => {});
            }, 1000);
            try {
                for (const [path, body] of [
                    ["handshake", JSON.stringify(identity)],
                    ["readiness", ""],
                ]) {
                    const response = await fetch(`${baseUrl}/${path}`, {
                        method: "POST",
                        headers: { Authorization: `Bearer ${service.credential}` },
                        body,
                    });
                    await response.text();
                    assertEquals(response.ok, true);
                }
                await run({
                    ...local,
                    target,
                    review,
                    browserRequests,
                    remoteProject,
                    remoteHome,
                    remoteCommandLog,
                    resources,
                    connection,
                    memoryCollection,
                    memoryRequests,
                    store,
                    control: new RemoteSessionControl(connection),
                    controls,
                    saves,
                    modelRequests,
                    mcpTraffic,
                    policy,
                    async dropConnection() {
                        await service.close();
                    },
                    async start(cwd = remoteProject) {
                        if (service.status().closed) {
                            service = startService();
                            baseUrl = `http://127.0.0.1:${service.port}`;
                            connection.credential = service.credential;
                            for (const [path, body] of [
                                ["handshake", JSON.stringify(identity)],
                                ["readiness", ""],
                            ]) {
                                const response = await fetch(`${baseUrl}/${path}`, {
                                    method: "POST",
                                    headers: { Authorization: `Bearer ${service.credential}` },
                                    body,
                                });
                                assertEquals(response.ok, true, await response.text());
                            }
                        }
                        const process = await startProcess(
                            {
                                connection,
                                resources,
                                laptopHome: local.homeDir,
                                memoryCollection,
                                cwd,
                                review,
                                planSource: options.planSource,
                            },
                            remoteHome,
                            remotePath,
                        );
                        processes.push(process);
                        return process;
                    },
                });
            } finally {
                clearInterval(heartbeat);
                for (const process of processes) await process.close();
                await proxy.shutdown();
                await service.close();
                store.close();
                await fsRm(remoteProject, { recursive: true });
                await fsRm(remoteHome, { recursive: true });
                await fsRm(reviewDirectory, { recursive: true, force: true });
            }
        },
        options,
    );
}
export function assertSmallControlBodies(f: RuntimeFixture) {
    for (const exchange of f.controls) {
        const allowed =
            exchange.request.kind === "create"
                ? ["kind", "name", "sessionId", "admissionId"]
                : exchange.request.kind === "begin"
                  ? ["kind", "sessionId", "admissionId", "expectedGeneration"]
                  : exchange.request.kind === "list"
                    ? ["kind", "sessionId"]
                    : exchange.request.kind === "markUncertain"
                      ? ["kind", "operation", "admissionId"]
                      : ["kind", "operation"];
        assert(
            Object.keys(exchange.request).every((key) => allowed.includes(key)),
            JSON.stringify(exchange),
        );
        const receipt: RemoteSessionControlResponse = JSON.parse(exchange.response);
        assert(
            Object.keys(receipt).every((key) => ["operation", "sessions", "refreshRequired"].includes(key)),
            exchange.response,
        );
        if (Array.isArray(receipt.sessions)) {
            for (const summary of receipt.sessions) {
                assert(
                    Object.keys(summary).every((key) =>
                        [
                            "id",
                            "name",
                            "firstMessage",
                            "messageCount",
                            "modified",
                            "generation",
                            "contents",
                            "active",
                        ].includes(key),
                    ),
                    exchange.response,
                );
                if ("active" in summary) {
                    assert(exchange.request.kind === "list" && exchange.request.sessionId === summary.id);
                    assertEquals(summary.active, true);
                }
            }
        }
        assertEquals(
            exchange.response.includes(f.store.path),
            false,
            "Laptop history paths must not cross Session control",
        );
    }
}

export async function assertRemoteStorageAbsent(f: RuntimeFixture) {
    for (const root of [f.remoteHome, f.remoteProject]) {
        for (const name of ["sessions", "session-store"]) {
            try {
                await fsStat(join(root, ".wld", name));
                throw new Error(`Remote Session storage exists: ${root}/${name}`);
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
        }
    }
    async function findTranscripts(root: string): Promise<string[]> {
        const found: string[] = [];
        for await (const entry of await fsReaddir(root, { withFileTypes: true })) {
            if (entry.name === ".git") continue;
            const path = join(root, entry.name);
            if (entry.isDirectory()) found.push(...(await findTranscripts(path)));
            else if (entry.name.endsWith(".jsonl")) found.push(path);
        }
        return found;
    }
    assertEquals(await findTranscripts(f.remoteHome), []);
    assertEquals(await findTranscripts(f.remoteProject), []);
    assertEquals(
        await fsReadFile(join(f.remoteHome, ".wld", "settings.json"), "utf8"),
        "remote profile must not be read",
    );
}
