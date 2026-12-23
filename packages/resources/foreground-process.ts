/**
 * @module @runwield/resources/process
 *
 * Runs one RunWield-owned foreground command as an independently terminable
 * process tree.
 *
 * A validation or `!` command normally starts descendants of its own, so
 * killing only the wrapper shell leaves the real work running and can hold the
 * inherited output pipes open. This module makes the command process a
 * process-group leader on Unix-like systems (via `detached`) so cancellation
 * can signal the whole group, and uses `taskkill /T` on Windows. It also owns
 * the two termination triggers — a caller-supplied `AbortSignal` and an
 * optional timeout — so every caller gets the same race-safe behavior instead
 * of re-implementing listener and timer handling.
 *
 * This is RunWield-owned process machinery, not a dependency-injection seam.
 */

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as inheritedEnv, kill, platform, versions } from "node:process";

interface NativeProcessStatus {
    code: number;
    success: boolean;
}
export interface NativeProcess {
    pid: number;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    stdin: WritableStream<Uint8Array>;
    status: Promise<NativeProcessStatus>;
    kill(signal?: "SIGKILL" | "SIGTERM" | "SIGINT"): void;
}
export interface NativeSpawnOptions {
    args: string[];
    cwd: string;
    env?: Record<string, string>;
    /** Replace the inherited environment instead of extending it. */
    clearEnv?: boolean;
    stdin: "null" | "piped" | "inherit";
    stdout: "piped" | "null" | "inherit";
    stderr: "piped" | "null" | "inherit";
    detached?: boolean;
    signal?: AbortSignal;
    windowsRawArguments?: boolean;
}
interface BunInputSink {
    write(chunk: Uint8Array): number | Promise<number>;
    flush(wait: true): Promise<number>;
    end(): number | Promise<number>;
}
interface BunProcess {
    pid: number;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    stdin: BunInputSink;
    exited: Promise<number>;
    kill(signal?: "SIGKILL" | "SIGTERM" | "SIGINT"): void;
}
interface BunSpawnOptions {
    cmd: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin: "ignore" | "pipe" | "inherit";
    stdout: "ignore" | "pipe" | "inherit";
    stderr: "ignore" | "pipe" | "inherit";
    detached: boolean;
    windowsVerbatimArguments?: boolean;
}
interface BunProcessRuntime {
    spawn(options: BunSpawnOptions): BunProcess;
}

export function spawnNativeProcess(command: string, options: NativeSpawnOptions): NativeProcess {
    if (!versions.bun) throw new Error("Foreground processes require Bun");
    options.signal?.throwIfAborted();
    const bun = Reflect.get(globalThis, "Bun") as BunProcessRuntime;
    const child = bun.spawn({
        cmd: [command, ...options.args],
        cwd: options.cwd,
        env: options.clearEnv ? { ...options.env } : { ...inheritedEnv, ...options.env },
        stdin: options.stdin === "piped" ? "pipe" : options.stdin === "inherit" ? "inherit" : "ignore",
        stdout: options.stdout === "piped" ? "pipe" : options.stdout === "inherit" ? "inherit" : "ignore",
        stderr: options.stderr === "piped" ? "pipe" : options.stderr === "inherit" ? "inherit" : "ignore",
        detached: options.detached === true,
        windowsVerbatimArguments: options.windowsRawArguments,
    });
    const abort = () => {
        try {
            child.kill("SIGTERM");
        } catch {
            /* Exit raced with cancellation. */
        }
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const status = child.exited
        .then((code) => ({ code, success: code === 0 }))
        .finally(() => options.signal?.removeEventListener("abort", abort));
    // FileSink owns buffering; waiting for flush preserves web-stream
    // backpressure for interactive protocol writers and large stdin payloads.
    const stdin = new WritableStream<Uint8Array>({
        async write(chunk) {
            await child.stdin.write(chunk);
            await child.stdin.flush(true);
        },
        async close() {
            await child.stdin.end();
        },
        async abort() {
            await child.stdin.end();
        },
    });
    return {
        pid: child.pid,
        stdout: child.stdout,
        stderr: child.stderr,
        stdin,
        status,
        kill: (signal) => child.kill(signal),
    };
}

/** Both runtimes report a missing executable synchronously during spawn. */
export function isMissingExecutableError(error: Error): boolean {
    return error.name === "NotFound" || ("code" in error && error.code === "ENOENT");
}

/** Inputs for one foreground direct command. */
export interface SpawnForegroundProcessOptions {
    /** Executable path or PATH-resolved command name. */
    command: string;
    /** Literal argument array. Arguments are never joined through a shell. */
    args?: string[];
    cwd: string;
    /** Extra environment merged over the inherited environment. */
    env?: Record<string, string>;
    /** Optional stdin text written to the child, then closed. */
    stdinText?: string;
    /** Interactive protocol input, owned and closed by the caller. Mutually exclusive with stdinText. */
    stdin?: "piped";
    /** On Linux and macOS, settle the owned group when a direct command exits. */
    settleGroupOnExit?: boolean;
    /** User cancellation trigger; aborting terminates the whole process tree. */
    signal?: AbortSignal;
    /** Optional timeout in milliseconds; expiry terminates the whole process tree. */
    timeoutMs?: number;
}

/** Inputs for one foreground shell command. */
export interface SpawnForegroundShellOptions {
    /** Command line passed to `sh -c` (Unix-like) or `cmd /c` (Windows). */
    command: string;
    cwd: string;
    /** Extra environment merged over the inherited environment. */
    env?: Record<string, string>;
    /** User cancellation trigger; aborting terminates the whole process tree. */
    signal?: AbortSignal;
    /** Optional timeout in milliseconds; expiry terminates the whole process tree. */
    timeoutMs?: number;
}

/** Which trigger ended the command early. */
export type ForegroundTermination = "abort" | "timeout";

/** How one foreground process finished. */
export interface ForegroundProcessOutcome {
    /** The process' real exit code, or `null` when its process tree was force-terminated. */
    exitCode: number | null;
    /** The trigger that terminated the tree, or `null` when the command exited on its own. */
    terminatedBy: ForegroundTermination | null;
}

/** How one foreground shell command finished. */
export type ForegroundShellOutcome = ForegroundProcessOutcome;

/** A running (or already-settled) foreground process. */
export interface ForegroundProcess {
    /** OS pid of the spawned process, or `null` when a pre-aborted signal prevented the spawn. */
    readonly pid: number | null;
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
    readonly stdin?: WritableStream<Uint8Array>;
    /** Check whether the command exited, even if its process group is still settling. */
    hasCommandExited(): Promise<boolean>;
    /** Force-terminate the process tree without changing a naturally settled outcome. */
    kill(): void;
    /**
     * Settles once the process has exited and the signal/timeout listeners are
     * detached. Callers must also drain `stdout`/`stderr` before publishing
     * final output or releasing Session interaction ownership.
     */
    readonly done: Promise<ForegroundProcessOutcome>;
}

/** A running (or already-settled) foreground shell command. */
export type ForegroundShell = ForegroundProcess;

function emptyClosedStream(): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start: (controller) => controller.close(),
    });
}

/**
 * Terminate the spawned process' entire process tree.
 *
 * The Unix group signal is only ever sent to a pid this module spawned with
 * `detached`, so the negative pid names exactly that command's group — never
 * RunWield's own. On Windows `taskkill /T` is the tree guarantee, so the
 * direct-child kill waits until taskkill has had a chance to find descendants.
 */
function terminateProcessTree(child: NativeProcess): void {
    if (platform === "win32") {
        const finish = () => {
            try {
                child.kill();
            } catch {
                // The process may have exited while taskkill was running.
            }
        };
        try {
            const killer = spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
            killer.once("error", () => {});
            killer.once("close", finish);
        } catch {
            finish();
        }
        return;
    }
    if (platform === "darwin") {
        stopAndKillMacProcessGroup(child);
    } else {
        killProcessGroup(child);
    }
}

function killProcessGroup(child: NativeProcess): void {
    try {
        kill(-child.pid, "SIGKILL");
    } catch {
        try {
            child.kill("SIGKILL");
        } catch {
            // The process may have exited between termination and the kill.
        }
    }
}

// macOS can point /bin/sh at a different shell. These scripts use Bash syntax
// and run with no inherited Bash startup settings.
const MAC_FOREGROUND_CLEANUP_SHELL = "/bin/bash";

// Stop forks before killing a macOS group. The pinned supervisor allows repeated
// stop checks so a fork finishing after the first snapshot is stopped too.
const MAC_GROUP_STOP_SWEEP = `
remaining_stops="$required_stops"
while kill -STOP -- "-$group" 2>/dev/null; do
    if /bin/ps -axo pgid=,state= | /usr/bin/awk -v group="$group" '
        $1 == group && $2 !~ /^[TZ]/ { running = 1 }
        END { exit running ? 1 : 0 }
    '; then
        remaining_stops=$((remaining_stops - 1))
        if [ "$remaining_stops" -eq 0 ]; then break; fi
    else
        remaining_stops="$required_stops"
    fi
    if [ "$stop_deadline" -gt 0 ] && [ "$SECONDS" -ge "$stop_deadline" ]; then break; fi
    if [ "$required_stops" -gt 1 ]; then /bin/sleep 0.02; fi
done
`;

/**
 * Ordinary foreground cancellation has its own watchdog so cleanup finishes even
 * when an external host force-kills Bun after it has requested a stop.
 */
function stopAndKillMacProcessGroup(child: NativeProcess): void {
    try {
        const cleaner = spawn(
            MAC_FOREGROUND_CLEANUP_SHELL,
            [
                "-c",
                `group="$1"
required_stops=1
stop_deadline=0
trap 'kill -KILL -- "-$group" 2>/dev/null; kill -KILL -- "-$$" 2>/dev/null' EXIT
trap 'exit 0' HUP INT TERM
(/bin/sleep 1; kill -KILL -- "-$group" 2>/dev/null; kill -KILL -- "-$$" 2>/dev/null) &
${MAC_GROUP_STOP_SWEEP}`,
                "runwield-process-cleanup",
                String(child.pid),
            ],
            { cwd: "/", env: {}, stdio: "ignore", detached: true },
        );
        cleaner.once("error", () => killProcessGroup(child));
        cleaner.unref();
    } catch {
        // Failure to launch cleanup must not leave the owned command running.
        killProcessGroup(child);
    }
}

// This owner is outside both Bun and Claude's process group. It waits for a
// natural exit, a stop from Bun, or EOF when Bun dies. No process polls while a
// turn is active. The private FIFO connects the supervisor and control relay.
const MAC_OWNED_FOREGROUND_CLEANUP = `
directory=$1
events="$directory/events"
exec 3<&0
(
    exec 4>"$events"
    while IFS= read -r event <&3; do printf '%s\n' "$event" >&4; done
    printf '%s\n' host-exit >&4
) <&3 &
exec 3<&-
exec 4<"$events"
IFS= read -r reason <&4 || reason=host-exit
# An immediate cancellation can reach the owner before the supervisor runs.
group=
for ((attempt=0; attempt<50; attempt++)); do
    if IFS= read -r group < "$directory/group" 2>/dev/null; then break; fi
    /bin/sleep 0.02
done
case "$group" in
    ''|*[!0-9]*) ;;
    *)
        owner=$(/bin/ps -ww -p "$group" -o command= 2>/dev/null)
        case "$owner" in
            *"runwield-foreground-group $directory/status darwin "*)
                required_stops=3
                stop_deadline=$((SECONDS + 1))
                ${MAC_GROUP_STOP_SWEEP}
                kill -KILL -- "-$group" 2>/dev/null
                ;;
        esac
        ;;
esac
# Bun reads the status after the leader exits. EOF acknowledges it, or tells us
# there is nobody left to read it. In both cases this detached owner cleans up.
while [ "$reason" != host-exit ] && IFS= read -r reason <&4; do :; done
/bin/rm -rf -- "$directory"
`;

// The shell stays the group leader after the direct command exits. On Darwin it
// hands off the status and remains alive for the existing fork-safe group cleanup.
const OWNED_FOREGROUND_GROUP = `
status_file=$1
host_platform=$2
shift 2
if [ "$host_platform" = darwin ]; then
    directory=\${status_file%/*}
    printf '%s\n' "$$" > "$directory/group" || exit 125
else
    trap '[ -n "$command_pid" ] && kill -KILL "$command_pid" 2>/dev/null && wait "$command_pid" 2>/dev/null; kill -KILL 0' HUP INT TERM
fi
exec 3<&0
"$@" <&3 3<&- &
command_pid=$!
exec 3<&- </dev/null >/dev/null 2>/dev/null
wait "$command_pid"
status=$?
if [ "$host_platform" = darwin ]; then
    printf '%s\n' "$status" > "$status_file"
    printf '%s\n' natural > "$directory/events"
    while :; do kill -STOP "$$"; done
else
    printf '%s\n' "$status" > "$status_file"
    kill -KILL 0
fi
`;

async function waitForLinuxProcessGroupExit(pgid: number): Promise<void> {
    if (platform !== "linux" || !Number.isSafeInteger(pgid) || pgid <= 1) return;
    const deadline = Date.now() + 500;
    for (;;) {
        try {
            kill(-pgid, 0);
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
            return;
        }
        if (Date.now() >= deadline) return;
        try {
            kill(-pgid, "SIGKILL");
        } catch {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

/** Preserve the literal executable arguments and collect its exit status before the leader cleans up. */
function prepareOwnedForegroundGroup(options: SpawnForegroundProcessOptions) {
    const executable = Bun.which(options.command, {
        PATH: options.env?.PATH ?? inheritedEnv.PATH,
        cwd: options.cwd,
    });
    if (!executable) {
        throw Object.assign(new Error(`Executable not found: ${options.command}`), { code: "ENOENT" });
    }
    const directory = mkdtempSync(join(tmpdir(), "runwield-foreground-group-"));
    const statusFile = join(directory, "status");
    let cleanup: ReturnType<typeof spawn> | undefined;
    let cleanupFinished: Promise<void> | undefined;
    return {
        command: "/bin/sh",
        args: [
            "-c",
            OWNED_FOREGROUND_GROUP,
            "runwield-foreground-group",
            statusFile,
            platform,
            executable,
            ...(options.args ?? []),
        ],
        /** Launch an independent Mac cleanup owner before the supervisor can start. */
        startDarwinCleanup(): void {
            const fifo = spawnSync("/usr/bin/mkfifo", ["-m", "600", join(directory, "events")], {
                stdio: "ignore",
            });
            if (fifo.status !== 0) throw fifo.error ?? new Error("Could not open the foreground cleanup channel");
            const owner = spawn(
                MAC_FOREGROUND_CLEANUP_SHELL,
                ["-c", MAC_OWNED_FOREGROUND_CLEANUP, "runwield-foreground-cleanup", directory],
                {
                    cwd: "/",
                    env: {},
                    stdio: ["pipe", "ignore", "ignore"],
                    detached: true,
                },
            );
            owner.stdin?.on("error", () => {});
            cleanupFinished = new Promise((resolve) => {
                owner.once("error", () => resolve());
                owner.once("exit", () => resolve());
            });
            if (!owner.pid) throw new Error("Could not start the foreground cleanup owner");
            cleanup = owner;
            owner.unref();
        },
        /** Send cancellation to the independent Mac owner that still holds the group identity. */
        stopDarwinGroup(): void {
            cleanup?.stdin?.write("stop\n");
        },
        async hasCommandExited(): Promise<boolean> {
            // The supervisor creates the status file only after waiting for the command.
            try {
                await stat(statusFile);
                return true;
            } catch (error) {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
                throw error;
            }
        },
        /** Read the real command's exit status after the supervisor has finished. */
        async exitCode(): Promise<number> {
            const status = (await readFile(statusFile, "utf8")).trim();
            if (!/^\d{1,3}$/.test(status) || Number(status) > 255) {
                throw new Error("Invalid foreground group exit status");
            }
            return Number(status);
        },
        /** Release the private handoff directory after spawn failure or settlement. */
        async dispose(groupPid?: number): Promise<void> {
            if (!cleanup?.stdin) {
                if (groupPid !== undefined) await waitForLinuxProcessGroupExit(groupPid);
                rmSync(directory, { recursive: true, force: true });
                return;
            }
            cleanup.stdin.end();
            await cleanupFinished;
        },
    };
}

function spawnOwnedProcess(options: SpawnForegroundProcessOptions, windowsRawArguments = false): ForegroundProcess {
    const { command, args = [], cwd, env, stdinText, signal, timeoutMs } = options;
    if (options.stdin && stdinText !== undefined) throw new Error("Choose interactive stdin or stdinText, not both.");

    if (signal?.aborted) {
        return {
            pid: null,
            stdout: emptyClosedStream(),
            stderr: emptyClosedStream(),
            hasCommandExited: () => Promise.resolve(false),
            kill() {},
            done: Promise.resolve({ exitCode: null, terminatedBy: "abort" }),
        };
    }

    const group =
        options.settleGroupOnExit && (platform === "darwin" || platform === "linux")
            ? prepareOwnedForegroundGroup(options)
            : undefined;
    let child: NativeProcess | null = null;
    let settled = false;
    let terminatedBy: ForegroundTermination | null = null;
    let killSent = false;
    const stopOwnedGroup = (): void => {
        if (!child || killSent) return;
        killSent = true;
        if (group && platform === "darwin") group.stopDarwinGroup();
        else if (group) child.kill("SIGTERM");
        else terminateProcessTree(child);
    };
    const terminate = (reason: ForegroundTermination): void => {
        if (group && settled) return;
        if (!terminatedBy) terminatedBy = reason;
        stopOwnedGroup();
    };
    const onAbort = (): void => terminate("abort");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timeoutId = timeoutMs === undefined ? undefined : setTimeout(() => terminate("timeout"), timeoutMs);

    let spawned: NativeProcess;
    try {
        if (platform === "darwin") group?.startDarwinCleanup();
        spawned = spawnNativeProcess(group?.command ?? command, {
            args: group?.args ?? args,
            cwd,
            env,
            windowsRawArguments,
            stdin: options.stdin || (stdinText === undefined ? "null" : "piped"),
            stdout: "piped",
            stderr: "piped",
            // Group leadership is what makes the whole tree terminable on
            // Unix-like systems; Windows uses taskkill /T instead.
            ...(platform === "win32" ? {} : { detached: true }),
        });
    } catch (error) {
        signal?.removeEventListener("abort", onAbort);
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        group?.dispose();
        throw error;
    }
    child = spawned;
    if (stdinText !== undefined) {
        const writer = spawned.stdin.getWriter();
        const stdin = new TextEncoder().encode(stdinText);
        writer
            .write(stdin)
            .then(() => writer.close())
            .catch(() => undefined);
    }
    // Close the pre-spawn race: if the abort fired while `child` was still null,
    // `terminatedBy` is already set and this call sends the kill exactly once.
    if (signal?.aborted) terminate("abort");

    const done: Promise<ForegroundProcessOutcome> = (async () => {
        try {
            const status = await spawned.status;
            settled = true;
            return {
                exitCode: terminatedBy ? null : group ? await group.exitCode() : status.code,
                terminatedBy,
            };
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            signal?.removeEventListener("abort", onAbort);
            if (group) await group.dispose(spawned.pid);
        }
    })();

    return {
        pid: spawned.pid,
        stdout: spawned.stdout,
        stderr: spawned.stderr,
        ...(options.stdin ? { stdin: spawned.stdin } : {}),
        async hasCommandExited() {
            if (settled || !group) return settled;
            // Cleanup might remove the status file while the check is in flight.
            return (await group.hasCommandExited()) || settled;
        },
        kill: () => terminate("abort"),
        done,
    };
}

/**
 * Spawn a foreground direct command in its own terminable process tree.
 *
 * Arguments stay literal. This is the API for external CLIs whose command line
 * is assembled by RunWield and must not pass through shell parsing.
 */
export function spawnForegroundProcess(options: SpawnForegroundProcessOptions): ForegroundProcess {
    return spawnOwnedProcess(options);
}

/**
 * Spawn a foreground shell command in its own terminable process tree.
 *
 * Cancellation ordering is closed at both ends: the abort listener is attached
 * before spawn, and the post-spawn aborted-state check catches an abort that
 * fired while the child handle was not yet assigned. A pre-aborted signal
 * skips the spawn entirely. Termination is forceful on purpose — a command
 * that traps graceful signals must not keep the Session busy — and every
 * ordering settles exactly once with listeners and timers detached.
 */
export function spawnForegroundShell(options: SpawnForegroundShellOptions): ForegroundShell {
    const { command, cwd, env, signal, timeoutMs } = options;
    const isWindows = platform === "win32";
    return spawnOwnedProcess(
        {
            command: isWindows ? "cmd" : "sh",
            // cmd parses its own quoting; CRT escaping would turn quotes into literal backslashes.
            args: isWindows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command],
            cwd,
            env,
            signal,
            timeoutMs,
        },
        isWindows,
    );
}
