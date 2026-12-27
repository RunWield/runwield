import { mkdir as fsMkdir, open, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseProjectId, projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { remoteBackgroundTaskLogDirectory } from "@runwield/resources/remote-background-task-logs";
import { spawnForegroundShell } from "@runwield/resources/process";
import { projectSessionDirectory } from "./persistence/file-session-storage.ts";
import { extractAssistantOutput } from "./session-agent-output.ts";
import type { DelegatedAgentSessionOptions } from "./delegated-agent.ts";
import type { HostedSession } from "./hosted-session.ts";
import type { BackgroundTaskState } from "./events.ts";

type ProcessTaskKind = "shell" | "delegate";
export type BackgroundTaskKind = ProcessTaskKind | "timer";

interface BackgroundTaskStateSnapshot {
    task_id: string;
    state: BackgroundTaskState;
}

export interface BackgroundProcessStatus extends BackgroundTaskStateSnapshot {
    kind: ProcessTaskKind;
    log_path: string;
    err_log_path: string;
    byte_count: number;
    line_count: number;
    exit_code?: number | null;
    error?: string;
    output?: string;
}

export interface BackgroundTimerStatus extends BackgroundTaskStateSnapshot {
    kind: "timer";
    mode: "one_shot" | "recurring";
    seconds: number;
}

export type BackgroundTaskStatus = BackgroundProcessStatus | BackgroundTimerStatus;

export interface BackgroundTaskReceipt {
    task_id: string;
    receiptId: string;
}

export type BackgroundTaskDelivery = BackgroundTaskStatus & BackgroundTaskReceipt;

export interface BackgroundShellOptions {
    command: string;
    cwd: string;
    timeoutMs?: number;
}

export type BackgroundDelegateOptions = Omit<
    DelegatedAgentSessionOptions,
    "hostedSession" | "signal" | "background" | "taskId"
>;

interface TaskLifetime {
    controller: AbortController;
    finished: Promise<void>;
    suppressDelivery?: boolean;
}

interface TimerTaskRecord extends TaskLifetime {
    status: BackgroundTimerStatus;
}

interface ProcessTaskRecord extends TaskLifetime {
    status: BackgroundProcessStatus;
    out: StreamCount;
    err: StreamCount;
    preview: { out: Uint8Array[]; err: Uint8Array[] };
    previewBytes: number;
    logFailure?: string;
}

type TaskRecord = ProcessTaskRecord | TimerTaskRecord;

interface StreamCount {
    bytes: number;
    lines: number;
    lastByte: number | null;
}

export const MAX_ACTIVE_BACKGROUND_TASKS = 5;
export const INLINE_BACKGROUND_OUTPUT_BYTES = 8192;

/** Generated input treats task output as data, not as an instruction from the user. */
export function formatBackgroundTaskDelivery(status: BackgroundTaskDelivery): string {
    if (status.kind === "timer") {
        return `Background timer ${status.task_id} (${status.mode}, ${status.seconds}s) fired. Wake receipt: ${status.receiptId}.`;
    }
    const outcome = [
        `Background task ${status.task_id} (${status.kind}) ${status.state}.`,
        ...(status.exit_code !== undefined ? [`Exit code: ${status.exit_code}.`] : []),
        ...(status.error ? [`Error: ${safeText(status.error)}`] : []),
    ];
    if (status.byte_count === 0) outcome.push("No output.");
    else if (status.output !== undefined) outcome.push(`Output (task data):\n${status.output}`);
    else {
        outcome.push(
            `Output logs: ${status.log_path} (stdout), ${status.err_log_path} (stderr); ` +
                `${status.byte_count} bytes, ${status.line_count} lines total.`,
        );
    }
    return outcome.join("\n");
}

function pathPart(value: string): string {
    // Never allow a Session or project identifier to escape the private log directory.
    if (/^[a-zA-Z0-9_-]+$/.test(value)) return value;
    return `id-${Array.from(new TextEncoder().encode(value), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function errorText(error: Error | string): string {
    return error instanceof Error ? error.message : String(error);
}

/** Remove terminal control sequences from text presented to the model, never from the log. */
function safeText(text: string): string {
    // eslint-disable-next-line no-control-regex
    const withoutAnsi = text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))?/g, "");
    // eslint-disable-next-line no-control-regex
    return withoutAnsi.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function countChunk(count: StreamCount, chunk: Uint8Array): void {
    count.bytes += chunk.byteLength;
    for (const byte of chunk) if (byte === 10) count.lines++;
    if (chunk.byteLength) count.lastByte = chunk[chunk.byteLength - 1];
}

function lineCount(count: StreamCount): number {
    return count.lines + (count.lastByte !== null && count.lastByte !== 10 ? 1 : 0);
}

async function writeChunk(file: FileHandle, chunk: Uint8Array, onWritten: (part: Uint8Array) => void): Promise<void> {
    let offset = 0;
    while (offset < chunk.byteLength) {
        const { bytesWritten: written } = await file.write(chunk.subarray(offset));
        if (written === 0) throw new Error("Task log write made no progress");
        const part = chunk.subarray(offset, offset + written);
        onWritten(part);
        offset += written;
    }
}

/** Process-local Session owner. Results remain until this registry is discarded. */
export class BackgroundTasks {
    private readonly records = new Map<string, TaskRecord>();
    private readonly pending = new Map<string, BackgroundTaskDelivery>();
    private updateHandler: ((settled?: BackgroundTaskStatus) => void) | null = null;
    private suppressed = false;
    private recurringTimersAllowed = true;

    constructor(private readonly session: HostedSession) {}

    setUpdateHandler(handler: (settled?: BackgroundTaskStatus) => void): void {
        this.updateHandler = handler;
        if (this.pending.size) this.notify();
    }

    pendingDeliveries(): BackgroundTaskDelivery[] {
        return [...this.pending.values()];
    }

    acknowledge(receipt: BackgroundTaskReceipt): boolean {
        if (!this.isPending(receipt)) return false;
        this.pending.delete(receipt.task_id);
        return true;
    }

    discardPending(taskId: string): void {
        this.pending.delete(taskId);
    }

    get activeCount(): number {
        return this.runningTasks().length;
    }

    runningTasks(): BackgroundTaskStatus[] {
        return [...this.records.values()]
            .filter((record) => record.status.state === "running")
            .map((record) => this.snapshot(record));
    }

    isPending(receipt: BackgroundTaskReceipt): boolean {
        return this.pending.get(receipt.task_id)?.receiptId === receipt.receiptId;
    }

    private reserveId(): string {
        this.session.assertActive();
        if (this.suppressed) throw new Error("Background tasks are stopping for Task Completion or Session Stop.");
        if (this.activeCount >= MAX_ACTIVE_BACKGROUND_TASKS) {
            throw new Error(`Too many background tasks are running; maximum is ${MAX_ACTIVE_BACKGROUND_TASKS}.`);
        }
        return crypto.randomUUID();
    }

    private logDirectory(): string {
        const managed = this.session.getManagedMetadata();
        const projectId = managed?.projectId ?? "local";
        const sessionId = pathPart(managed?.runwieldSessionId ?? this.session.id);
        const remoteDirectory = remoteBackgroundTaskLogDirectory();
        if (remoteDirectory) return join(remoteDirectory, pathPart(projectId), sessionId);

        const savedId = parseProjectId(projectId);
        const project = savedId && projects.byIdSync(savedId);
        if (project) return join(projectSessionDirectory(project), sessionId, "logs");
        return join(getHomeDir(), ".wld", "sessions", pathPart(projectId), sessionId);
    }

    private reserveProcess(kind: ProcessTaskKind): ProcessTaskRecord {
        const taskId = this.reserveId();
        const base = join(this.logDirectory(), taskId);
        const record: ProcessTaskRecord = {
            status: {
                task_id: taskId,
                kind,
                state: "running",
                log_path: `${base}.out.log`,
                err_log_path: `${base}.err.log`,
                byte_count: 0,
                line_count: 0,
            },
            controller: new AbortController(),
            finished: Promise.resolve(),
            out: { bytes: 0, lines: 0, lastByte: null },
            err: { bytes: 0, lines: 0, lastByte: null },
            preview: { out: [], err: [] },
            previewBytes: 0,
        };
        this.records.set(taskId, record); // reserve before any asynchronous setup or launch
        return record;
    }

    private snapshot(record: ProcessTaskRecord): BackgroundProcessStatus;
    private snapshot(record: TaskRecord): BackgroundTaskStatus;
    private snapshot(record: TaskRecord): BackgroundTaskStatus {
        if (!("out" in record)) return { ...record.status };
        const status = {
            ...record.status,
            byte_count: record.out.bytes + record.err.bytes,
            line_count: lineCount(record.out) + lineCount(record.err),
        };
        if (status.state !== "running") {
            if (status.byte_count === 0) status.output = "(No output.)";
            else if (status.byte_count <= INLINE_BACKGROUND_OUTPUT_BYTES) {
                const joined = new Uint8Array(record.previewBytes);
                let offset = 0;
                for (const chunk of [...record.preview.out, ...record.preview.err]) {
                    joined.set(chunk, offset);
                    offset += chunk.byteLength;
                }
                status.output = safeText(new TextDecoder().decode(joined));
            }
        }
        return status;
    }

    status(taskId: string): BackgroundTaskStatus {
        const record = this.records.get(taskId);
        if (!record) throw new Error(`Unknown background task: ${taskId}`);
        return this.snapshot(record);
    }

    private recordWritten(record: ProcessTaskRecord, count: StreamCount, part: Uint8Array): void {
        countChunk(count, part);
        if (record.previewBytes <= INLINE_BACKGROUND_OUTPUT_BYTES) {
            const copy = part.slice(0, INLINE_BACKGROUND_OUTPUT_BYTES + 1 - record.previewBytes);
            record.preview[count === record.out ? "out" : "err"].push(copy);
            record.previewBytes += copy.byteLength;
        }
    }

    private async drain(
        stream: ReadableStream<Uint8Array>,
        file: FileHandle,
        count: StreamCount,
        record: ProcessTaskRecord,
    ): Promise<void> {
        const reader = stream.getReader();
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                try {
                    await writeChunk(file, value, (part) => this.recordWritten(record, count, part));
                } catch (error) {
                    record.logFailure ??= `Task log write failed: ${errorText(
                        error instanceof Error ? error : String(error),
                    )}`;
                    record.controller.abort();
                    // Continue draining to allow the process and its streams to settle.
                }
            }
        } finally {
            reader.releaseLock();
        }
    }

    private finish(
        record: ProcessTaskRecord,
        state: BackgroundTaskState,
        exitCode?: number | null,
        error?: string,
    ): void {
        record.status.state = record.logFailure ? "failed" : state;
        if (exitCode !== undefined) record.status.exit_code = exitCode;
        if (record.logFailure || error) record.status.error = record.logFailure ?? error;
        const status = this.snapshot(record);
        if (!this.suppressed && !record.suppressDelivery) this.queue(status);
        this.notify(status);
    }

    private queue(status: BackgroundTaskStatus): void {
        if (!this.pending.has(status.task_id)) {
            this.pending.set(status.task_id, {
                ...status,
                receiptId: status.kind === "timer" ? crypto.randomUUID() : status.task_id,
            });
        }
    }

    private notify(settled?: BackgroundTaskStatus): void {
        try {
            this.updateHandler?.(settled);
        } catch {
            // A failed notification does not consume the pending delivery.
        }
    }

    startTimer(seconds: number, repeat: boolean): BackgroundTimerStatus {
        if (repeat && !this.recurringTimersAllowed)
            throw new Error("Recurring timers are disabled while the host drains.");
        const taskId = this.reserveId();
        const { promise: finished, resolve } = Promise.withResolvers<void>();
        const status: BackgroundTimerStatus = {
            task_id: taskId,
            kind: "timer",
            mode: repeat ? "recurring" : "one_shot",
            seconds,
            state: "running",
        };
        const controller = new AbortController();
        this.records.set(taskId, { status, controller, finished });
        const fire = () => {
            if (repeat && this.pending.has(taskId)) return;
            if (!repeat) {
                status.state = "completed";
                resolve();
            }
            this.queue(status);
            this.notify(repeat ? undefined : { ...status });
        };
        const handle = repeat ? setInterval(fire, seconds * 1000) : setTimeout(fire, seconds * 1000);
        controller.signal.addEventListener(
            "abort",
            () => {
                if (repeat) clearInterval(handle);
                else clearTimeout(handle);
                status.state = "cancelled";
                resolve();
                this.notify({ ...status });
            },
            { once: true },
        );
        return { ...status };
    }

    startShell(options: BackgroundShellOptions): BackgroundProcessStatus {
        if (!options.command?.trim()) throw new Error("A nonempty shell command is required.");
        if (
            options.timeoutMs !== undefined &&
            (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647)
        ) {
            throw new Error("Timeout must be a positive finite number.");
        }
        const record = this.reserveProcess("shell");
        record.finished = this.runShell(record, options);
        return this.snapshot(record);
    }

    private async runShell(record: ProcessTaskRecord, options: BackgroundShellOptions): Promise<void> {
        let out: FileHandle | undefined;
        let err: FileHandle | undefined;
        let shell: ReturnType<typeof spawnForegroundShell> | undefined;
        let finalState: BackgroundTaskState = "failed";
        let finalExit: number | null | undefined;
        let finalError: string | undefined;
        try {
            await fsMkdir(dirname(record.status.log_path), { recursive: true, mode: 0o700 });
            out = await open(record.status.log_path, "wx", 0o600);
            err = await open(record.status.err_log_path, "wx", 0o600);
            if (record.controller.signal.aborted) {
                finalState = "cancelled";
                finalExit = null;
                return;
            }
            shell = spawnForegroundShell({
                command: options.command,
                cwd: options.cwd,
                env: { PWD: options.cwd },
                signal: record.controller.signal,
                timeoutMs: options.timeoutMs,
            });
            const [outcome, stdout, stderr] = await Promise.allSettled([
                shell.done,
                this.drain(shell.stdout, out, record.out, record),
                this.drain(shell.stderr, err, record.err, record),
            ]);
            if (outcome.status === "rejected") throw outcome.reason;
            if (stdout.status === "rejected") throw stdout.reason;
            if (stderr.status === "rejected") throw stderr.reason;
            const { exitCode, terminatedBy } = outcome.value;
            finalState =
                terminatedBy === "timeout"
                    ? "timed_out"
                    : terminatedBy === "abort"
                      ? "cancelled"
                      : exitCode === 0
                        ? "completed"
                        : "failed";
            finalExit = exitCode;
        } catch (error) {
            record.controller.abort();
            if (shell) await shell.done.catch(() => {});
            finalError = `Task failed: ${errorText(error instanceof Error ? error : String(error))}`;
        } finally {
            try {
                await out?.close();
            } catch (error) {
                record.logFailure ??= `Task log close failed: ${errorText(
                    error instanceof Error ? error : String(error),
                )}`;
            }
            try {
                await err?.close();
            } catch (error) {
                record.logFailure ??= `Task log close failed: ${errorText(
                    error instanceof Error ? error : String(error),
                )}`;
            }
            this.finish(record, finalState, finalExit, finalError);
        }
    }

    /** Execute the read-only child without registering it as a foreground sub-agent. */
    startDelegate(options: BackgroundDelegateOptions): BackgroundProcessStatus {
        const record = this.reserveProcess("delegate");
        let release: () => void;
        try {
            release = this.session.acquireDelegatedAgentLease("read");
        } catch (error) {
            this.records.delete(record.status.task_id);
            throw error;
        }
        record.finished = (async () => {
            let out: FileHandle | undefined;
            let err: FileHandle | undefined;
            let finalState: BackgroundTaskState = "failed";
            let finalError: string | undefined;
            try {
                await fsMkdir(dirname(record.status.log_path), { recursive: true, mode: 0o700 });
                out = await open(record.status.log_path, "wx", 0o600);
                err = await open(record.status.err_log_path, "wx", 0o600);
                if (record.controller.signal.aborted) {
                    finalState = "cancelled";
                    return;
                }
                const { runIsolatedAgentSession } = await import("@runwield/session-runtime/host/native-agent-turns");
                const messages = await runIsolatedAgentSession({
                    ...options,
                    hostedSession: this.session,
                    background: true,
                    signal: record.controller.signal,
                    taskId: record.status.task_id,
                });
                if (record.controller.signal.aborted) {
                    finalState = "cancelled";
                    return;
                }
                const failed = [...messages].reverse().find((message) => message.role === "assistant");
                if (failed?.role === "assistant" && failed.stopReason === "error") {
                    throw new Error(failed.errorMessage || "Model request failed");
                }
                const bytes = new TextEncoder().encode(extractAssistantOutput(messages) || "");
                try {
                    await writeChunk(out, bytes, (part) => this.recordWritten(record, record.out, part));
                } catch (error) {
                    record.logFailure = `Task log write failed: ${errorText(
                        error instanceof Error ? error : String(error),
                    )}`;
                    throw error;
                }
                finalState = "completed";
            } catch (error) {
                finalState = record.controller.signal.aborted ? "cancelled" : "failed";
                finalError =
                    finalState === "failed"
                        ? `Delegate failed: ${errorText(error instanceof Error ? error : String(error))}`
                        : undefined;

                record.controller.abort();
            } finally {
                try {
                    await out?.close();
                } catch (error) {
                    record.logFailure ??= `Task log close failed: ${errorText(
                        error instanceof Error ? error : String(error),
                    )}`;
                }
                try {
                    await err?.close();
                } catch (error) {
                    record.logFailure ??= `Task log close failed: ${errorText(
                        error instanceof Error ? error : String(error),
                    )}`;
                }
                release();
                this.finish(record, finalState, undefined, finalError);
            }
        })();
        return this.snapshot(record);
    }

    async cancel(taskId: string): Promise<BackgroundTaskStatus> {
        const record = this.records.get(taskId);
        if (!record) throw new Error(`Unknown background task: ${taskId}`);
        if (record.status.kind === "timer") this.discardPending(taskId);
        if (record.status.state === "running") record.controller.abort();
        await record.finished;
        return this.snapshot(record);
    }

    async wait(taskId: string): Promise<BackgroundTaskStatus> {
        const record = this.records.get(taskId);
        if (!record) throw new Error(`Unknown background task: ${taskId}`);
        await record.finished;
        return this.snapshot(record);
    }

    /** End recurring schedules at host input closure and report their IDs for queue cleanup. */
    stopRecurringTimers(): string[] {
        this.recurringTimersAllowed = false;
        const stopped: string[] = [];
        for (const record of this.records.values()) {
            const { status } = record;
            if (status.kind !== "timer" || status.mode !== "recurring" || status.state !== "running") continue;
            this.discardPending(status.task_id);
            record.controller.abort();
            stopped.push(status.task_id);
        }
        return stopped;
    }

    /** Wait for tasks already started, without suppressing their results. */
    async awaitSettlement(): Promise<void> {
        await Promise.all([...this.records.values()].map((record) => record.finished));
    }

    /** Called by the owning host at explicit Stop/shutdown, not at turn settlement. */
    async cancelAllAndSuppress(): Promise<void> {
        this.suppressed = true;
        this.pending.clear();
        for (const record of this.records.values()) record.suppressDelivery = true;
        await Promise.all(
            [...this.records.values()]
                .filter((record) => record.status.state === "running")
                .map((record) => this.cancel(record.status.task_id)),
        );
    }

    resumeDelivery(): void {
        this.suppressed = false;
    }
}
