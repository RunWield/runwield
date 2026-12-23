/** Literal process execution for development and packaging commands. */
import type { ChildProcess } from "node:child_process";
import process from "node:process";
import { constants } from "node:os";

export interface ScriptProcessOptions {
    args?: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    clearEnv?: boolean;
    stdin?: "null" | "inherit";
    stdout?: "null" | "inherit" | "piped";
    stderr?: "null" | "inherit" | "piped";
    signal?: AbortSignal;
    input?: string;
}
export interface ScriptProcessOutput {
    code: number;
    success: boolean;
    stdout: Uint8Array;
    stderr: Uint8Array;
}
export interface ScriptProcessTextOutput extends Pick<ScriptProcessOutput, "success" | "code"> {
    stdout: string;
    stderr: string;
}
function stdio(value: "null" | "inherit" | "piped") {
    return value === "null" ? "ignore" : value === "piped" ? "pipe" : "inherit";
}
function environment(options: ScriptProcessOptions) {
    return options.clearEnv ? (options.env ?? {}) : { ...process.env, ...options.env };
}
function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
    return code ?? (signal && constants.signals[signal] ? 128 + constants.signals[signal] : 1);
}
export async function captureScriptProcess(
    command: string,
    options: ScriptProcessOptions = {},
): Promise<ScriptProcessOutput> {
    const { signal } = options;
    if (signal?.aborted) {
        return {
            code: exitCode(null, "SIGTERM"),
            success: false,
            stdout: new Uint8Array(),
            stderr: new Uint8Array(),
        };
    }

    // On macOS Bun's Node compatibility layer can miss a fast child's exit under load.
    const child = Bun.spawn([command, ...(options.args ?? [])], {
        cwd: options.cwd,
        env: environment(options),
        stdin: options.input === undefined ? stdio(options.stdin ?? "null") : new TextEncoder().encode(options.input),
        stdout: stdio(options.stdout ?? "piped"),
        stderr: stdio(options.stderr ?? "piped"),
        signal,
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const forceAbortedExit = () => {
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
    };
    signal?.addEventListener("abort", forceAbortedExit, { once: true });
    try {
        const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).arrayBuffer(),
            new Response(child.stderr).arrayBuffer(),
        ]);
        return {
            code,
            success: code === 0 && !signal?.aborted,
            stdout: new Uint8Array(stdout),
            stderr: new Uint8Array(stderr),
        };
    } finally {
        clearTimeout(killTimer);
        signal?.removeEventListener("abort", forceAbortedExit);
    }
}
interface ScriptExit {
    code: number;
    success: boolean;
}
export function waitForScriptExit(child: ChildProcess): Promise<ScriptExit> {
    return new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code: exitCode(code, signal), success: code === 0 }));
    });
}
