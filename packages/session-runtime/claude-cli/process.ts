import { isMissingExecutableError, spawnForegroundProcess } from "@runwield/resources/process";
import type { PreparedClaudeCliCommand } from "./command.ts";
import { ClaudeCliBackendError } from "./failure.ts";

/** Exit outcome used to distinguish a successful Claude turn from launcher failure. */
export interface ClaudeCliProcessStatus {
    success: boolean;
    code: number | null;
}

/** Reply to a recall request, correlated by the protocol request ID. */
export interface ClaudeCliControlReply {
    requestId: string;
    cancelled: boolean;
    error?: string;
}

/** Waiter for an outstanding Claude steering recall. */
interface PendingRecall {
    resolve: (cancelled: boolean) => void;
    reject: (error: Error) => void;
}

/** Streams, exit status, and input controls for a launched Claude process. */
export interface ClaudeCliProcessResult {
    stdout: ReadableStream<Uint8Array>;
    stderrText: Promise<string>;
    completed: Promise<ClaudeCliProcessStatus>;
    /** Give a child that closed a protocol stream time to report its real exit status. */
    waitForExitAfterStreamClosed(): Promise<ClaudeCliProcessStatus | null>;
    /** Send a request or steering message to Claude’s JSONL input. */
    sendUserMessage(text: string, id?: string): Promise<void>;
    /** Finish the input stream once no more steering can be delivered. */
    closeInput(): Promise<void>;
    /** Ask Claude to remove a pending steering message by ID. */
    cancelUserMessage(id: string): Promise<boolean>;
    /** Settle the matching pending recall from a parsed control reply. */
    handleControlReply(reply: ClaudeCliControlReply): void;
    /** Terminate the child after cancellation or a terminal workflow result. */
    kill(): void;
}

// EOF and EPIPE can arrive before the command exits. Some commands close a
// pipe and stay alive, so bound the wait for an exit after a closed stream.
const CLAUDE_EXIT_AFTER_STREAM_GRACE_MS = 2_000;

/** Await a pending observation after a pipe closes without depending on a lingering child. */
export async function waitForClaudeStreamSettlement<T>(pending: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            pending,
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), CLAUDE_EXIT_AFTER_STREAM_GRACE_MS);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** Launch the user's Claude executable and own its streaming input and control replies. */
export function spawnClaudeCliProcess(
    command: PreparedClaudeCliCommand,
    cwd: string,
    signal?: AbortSignal,
): ClaudeCliProcessResult {
    let process: ReturnType<typeof spawnForegroundProcess>;
    try {
        process = spawnForegroundProcess({
            command: command.command,
            args: command.args,
            cwd,
            env: command.env,
            stdin: "piped",
            settleGroupOnExit: true,
            signal,
        });
    } catch (error) {
        if (error instanceof Error && isMissingExecutableError(error)) {
            throw new ClaudeCliBackendError("missing_executable");
        }
        throw error;
    }
    if (!process.stdin) throw new ClaudeCliBackendError("canceled");
    const writer = process.stdin.getWriter();
    const recalls = new Map<string, PendingRecall>();
    let exited = false;
    const completed = process.done
        .then((outcome) => ({
            success: outcome.terminatedBy === null && outcome.exitCode === 0,
            code: outcome.exitCode,
        }))
        .finally(() => {
            exited = true;
            for (const pending of recalls.values())
                pending.reject(new Error("Claude CLI exited during message recall"));
            recalls.clear();
        });
    return {
        sendUserMessage(text, id) {
            return writer.write(
                new TextEncoder().encode(
                    JSON.stringify({
                        type: "user",
                        message: { role: "user", content: text },
                        parent_tool_use_id: null,
                        ...(id ? { uuid: id } : {}),
                    }) + "\n",
                ),
            );
        },
        closeInput: () => writer.close(),
        async cancelUserMessage(id) {
            const requestId = crypto.randomUUID();
            let timer: ReturnType<typeof setTimeout>;
            const reply = new Promise<boolean>((resolve, reject) => {
                recalls.set(requestId, { resolve, reject });
                timer = setTimeout(() => reject(new Error("Claude CLI message recall timed out")), 10000);
            });
            try {
                void writer
                    .write(
                        new TextEncoder().encode(
                            JSON.stringify({
                                type: "control_request",
                                request_id: requestId,
                                request: { subtype: "cancel_async_message", message_uuid: id },
                            }) + "\n",
                        ),
                    )
                    .catch((error: Error) => recalls.get(requestId)?.reject(error));
                return await reply;
            } finally {
                clearTimeout(timer!);
                recalls.delete(requestId);
            }
        },
        handleControlReply(reply) {
            const pending = recalls.get(reply.requestId);
            if (reply.error) pending?.reject(new Error(reply.error));
            else pending?.resolve(reply.cancelled);
        },
        stdout: process.stdout,
        stderrText: new Response(process.stderr).text(),
        completed,
        async waitForExitAfterStreamClosed() {
            const status = await waitForClaudeStreamSettlement(completed);
            if (status) return status;
            // The stream deadline bounds the command, not cleanup after it exits.
            return (await process.hasCommandExited()) ? completed : null;
        },
        kill() {
            if (!exited) process.kill();
        },
    };
}
