import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { spawnNativeProcess, captureForegroundProcess } from "@runwield/resources/process";
import { runtimeSourceArgs } from "../../../../../test-support/runtime-source-args.ts";
import { processLines } from "./remote-runtime-lines.ts";
import type { RuntimeFixture } from "./remote-runtime-test-fixture.ts";
import { within } from "./remote-runtime-test-fixture.ts";
import { lockPath } from "@runwield/session-files";

interface InspectorLocation {
    scriptId: string;
    lineNumber: number;
    columnNumber?: number;
}
interface InspectorResult {
    breakpointId?: string;
    actualLocation?: InspectorLocation;
    scriptSource?: string;
}
interface InspectorParams {
    location?: InspectorLocation;
    expression?: string;
    scriptId?: string;
    active?: boolean;
    breakpointId?: string;
}
interface InspectorFrame {
    location: InspectorLocation;
}
interface InspectorEventParams {
    url?: string;
    scriptId?: string;
    callFrames?: InspectorFrame[];
}
interface InspectorMessage {
    id?: number;
    method?: string;
    result?: InspectorResult;
    params?: InspectorEventParams;
    error?: { message: string };
}

/** Stop exactly after the predecessor/successor manifest commit, before the transferred owner starts. */
export async function withPausedRollover(
    f: RuntimeFixture,
    id: string,
    run: (debug: RolloverDebugger) => Promise<void>,
) {
    const child = spawnNativeProcess(process.execPath, {
        args: [
            "--inspect=127.0.0.1:0",
            ...runtimeSourceArgs([
                "run",
                "-A",
                "--quiet",
                new URL("./remote-rollover-debug-owner.ts", import.meta.url).pathname,
            ]),
        ],
        cwd: f.projectRoot,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
    });
    const writer = child.stdin.getWriter();
    const stdout = processLines(child.stdout);
    const stderr = processLines(child.stderr);
    const controlSource = new URL(
        "./file-session-control.ts",
        import.meta.resolve("@runwield/session-runtime/persistence/host"),
    );
    const lockSource = new URL("./native-file-lock.ts", import.meta.resolve("@runwield/resources/fs"));
    let inspectorUrl = "";
    while (!inspectorUrl) {
        const next = await waitForDebugger("advertise its endpoint", stderr.read());
        if (next.done) throw new Error("Laptop debugger exited before admission");
        inspectorUrl = next.value.match(/ws:\/\/\S+/)?.[0] || "";
    }
    const drainErrors = (async () => {
        while (!(await stderr.read()).done) {
            /* Drain diagnostics. */
        }
    })();
    const socket = new WebSocket(inspectorUrl);
    await waitForDebugger(
        "connect",
        new Promise<void>((resolve, reject) => {
            socket.onopen = () => resolve();
            socket.onerror = () => reject(new Error("Inspector connection failed"));
        }),
    );
    let sequence = 0;
    const pending = new Map<number, (message: InspectorMessage) => void>();
    let paused = (_message: InspectorMessage) => {};
    const pause = new Promise<InspectorMessage>((resolve) => (paused = resolve));
    let controlScriptParsed = (_id: string) => {};
    const controlScript = new Promise<string>((resolve) => (controlScriptParsed = resolve));
    let lockScriptParsed = (_id: string) => {};
    const lockScript = new Promise<string>((resolve) => (lockScriptParsed = resolve));
    // Exercise the adverse ordering: stdout admission precedes inspector script notifications.
    // They are independent channels, so admission alone must never authorize breakpoint setup.
    let admitScriptEvents = () => {};
    const scriptEventAdmission = new Promise<void>((resolve) => (admitScriptEvents = resolve));
    socket.onmessage = async (event) => {
        const message: InspectorMessage = JSON.parse(String(event.data));
        if (message.method === "Debugger.scriptParsed" && message.params?.scriptId) {
            await scriptEventAdmission;
            const { url, scriptId } = message.params;
            if (matchesDebuggerSource(controlSource, url)) controlScriptParsed(scriptId);
            if (matchesDebuggerSource(lockSource, url)) lockScriptParsed(scriptId);
        }
        if (message.id) {
            pending.get(message.id)?.(message);
            pending.delete(message.id);
        }
        if (message.method === "Debugger.paused") paused(message);
    };
    async function command(method: string, params: InspectorParams = {}) {
        const id = ++sequence;
        const response = new Promise<InspectorMessage>((resolve) => pending.set(id, resolve));
        socket.send(JSON.stringify({ id, method, params }));
        const result = await waitForDebugger(method, response);
        if (result.error) throw new Error(result.error.message);
        return result.result;
    }
    async function breakpoint(scriptId: string, lineNumber: number) {
        const result = await command("Debugger.setBreakpoint", { location: { scriptId, lineNumber } });
        if (!result?.breakpointId || result.actualLocation?.scriptId !== scriptId)
            throw new Error(`Debugger could not attach to script ${scriptId} at line ${lineNumber + 1}`);
        if (result.actualLocation.lineNumber !== lineNumber)
            throw new Error(
                `Debugger moved the breakpoint from line ${lineNumber + 1} to ${result.actualLocation.lineNumber + 1}`,
            );
        return { id: result.breakpointId, location: result.actualLocation };
    }
    const target = {
        baseDir: f.store.path,
        targetLabel: `fixture:${f.remoteProject}`,
        target: {
            host: {
                hostname: "remote-runtime.example",
                user: "tester",
                port: 22,
                hostKeyFingerprint: "SHA256:runtime",
            },
            cwd: f.remoteProject,
            home: f.remoteHome,
            os: "Linux",
            arch: "x86_64",
            gitRoot: f.remoteProject,
            gitDir: join(f.remoteProject, ".git"),
            gitCommonDir: join(f.remoteProject, ".git"),
            primaryRoot: f.remoteProject,
            isWorktree: false,
        },
    };
    async function send(text: string) {
        await writer.write(new TextEncoder().encode(text + "\n"));
    }
    try {
        await command("Debugger.enable");
        await command("Debugger.setBreakpointsActive", { active: true });
        await send(JSON.stringify({ target, sessionId: id }));
        const admitted = await waitForDebugger("admit the laptop owner", stdout.read());
        if (admitted.done) throw new Error("Laptop owner exited before admission");
        admitScriptEvents();
        const [controlScriptId, lockScriptId] = await Promise.all([
            waitForDebugger("find the rollover source", controlScript),
            waitForDebugger("find the native lock source", lockScript),
        ]);
        const source = await command("Debugger.getScriptSource", { scriptId: controlScriptId });
        const lineNumber = source?.scriptSource
            ?.split("\n")
            .findIndex((line) => line.includes("locks.set(successorProof.operationId, held)"));
        if (lineNumber === undefined || lineNumber < 0)
            throw new Error("Rollover transfer barrier location is unavailable");
        const barrier = await breakpoint(controlScriptId, lineNumber);
        const lockScriptSource = await command("Debugger.getScriptSource", { scriptId: lockScriptId });
        const releaseBreakpoints: string[] = [];
        for (const statement of ["flock(8)", "const closing = fd"]) {
            const releaseLine = lockScriptSource?.scriptSource
                ?.split("\n")
                .findIndex((line) => line.includes(statement));
            if (releaseLine === undefined || releaseLine < 0) throw new Error("Native release monitor is unavailable");
            releaseBreakpoints.push((await breakpoint(lockScriptId, releaseLine)).id);
        }
        const segment = f.store.getCurrentSessionSegment(id)!;
        const path = lockPath(dirname(segment.transcriptPath), id);
        const before = await stat(path);
        const identity = await readFile(path, "utf8");
        await send("rollover");
        const settlement = stdout.read();
        const stopped = await waitForDebugger(
            "pause at the committed rollover barrier",
            Promise.race([
                pause,
                settlement.then((result) => {
                    throw new Error(`Rollover settled before the barrier: ${result.value}`);
                }),
            ]),
        );
        const stoppedAt = stopped.params?.callFrames?.[0]?.location;
        if (stoppedAt?.scriptId !== barrier.location.scriptId || stoppedAt.lineNumber !== barrier.location.lineNumber)
            throw new Error("The debugger stopped before reaching the committed rollover barrier");
        const releaseDuringAdmission = new Promise<InspectorMessage>((resolve) => (paused = resolve));
        await run({
            identity,
            async inspect() {
                const current = await stat(path);
                const output = await captureForegroundProcess(process.execPath, {
                    args: [
                        "-e",
                        `import {openNativeFileLock} from ${JSON.stringify(import.meta.resolve("@runwield/resources/fs"))}; const lock=openNativeFileLock(${JSON.stringify(path)}); console.log(JSON.stringify({entered:lock.tryLockSync(true), identity:lock.readSnapshotSync().text}));lock.close();`,
                    ],
                    cwd: f.projectRoot,
                });
                if (output.code !== 0) throw new Error(new TextDecoder().decode(output.stderr));
                const result: ContenderResult = JSON.parse(new TextDecoder().decode(output.stdout));
                return { ...result, sameFile: current.dev === before.dev && current.ino === before.ino };
            },
            async closeConnection() {
                // Cancellation must release the writer. Only normal successor admission forbids release.
                for (const breakpointId of releaseBreakpoints)
                    await command("Debugger.removeBreakpoint", { breakpointId });
                await command("Runtime.evaluate", { expression: "globalThis.rolloverControl.close()" });
            },
            async resume() {
                await command("Debugger.resume");
                const result = await waitForDebugger(
                    "settle the rollover",
                    Promise.race([
                        settlement,
                        releaseDuringAdmission.then(() => {
                            throw new Error("Native writer was released before the rollover receipt");
                        }),
                    ]),
                );
                if (result.done) throw new Error("Laptop owner exited before rollover settlement");
                const report: RolloverDebugReport = JSON.parse(result.value);
                return report;
            },
        });
    } finally {
        await command("Debugger.setBreakpointsActive", { active: false }).catch(() => {});
        await command("Debugger.resume").catch(() => {});
        socket.close();
        await send("close").catch(() => {});
        await writer.close().catch(() => {});
        writer.releaseLock();
        try {
            await waitForDebugger("stop the laptop owner", child.status, 5000);
        } finally {
            try {
                child.kill("SIGKILL");
            } catch {
                /* Already exited. */
            }
            await child.status;
            await stdout.cancel().catch(() => {});
            stdout.releaseLock();
            await drainErrors;
            stderr.releaseLock();
        }
    }
}
function matchesDebuggerSource(source: URL, reportedUrl: string | undefined): boolean {
    return reportedUrl === source.href || reportedUrl === fileURLToPath(source);
}

async function waitForDebugger<T>(stage: string, promise: Promise<T>, timeoutMs?: number): Promise<T> {
    try {
        return await within(promise, timeoutMs);
    } catch (error) {
        throw new Error(`Laptop rollover debugger could not ${stage}`, { cause: error });
    }
}

interface ContenderResult {
    entered: boolean;
    identity: string;
}
interface ContenderInspection extends ContenderResult {
    sameFile: boolean;
}
interface RolloverDebugReport {
    ok: boolean;
    error?: string;
}
export interface RolloverDebugger {
    identity: string;
    inspect(): Promise<ContenderInspection>;
    closeConnection(): Promise<void>;
    resume(): Promise<RolloverDebugReport>;
}
