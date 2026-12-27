/** Capture literal subprocess output without a shell, with an optional limit per stream. */
import { spawnForegroundProcess } from "./foreground-process.ts";

export interface CapturedProcessOptions {
    cwd: string;
    args: string[];
    env?: Record<string, string>;
    stdinText?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxOutputBytes?: number;
}
export interface CapturedProcessOutput {
    code: number;
    success: boolean;
    stdout: Uint8Array;
    stderr: Uint8Array;
}

export async function captureForegroundProcess(
    command: string,
    options: CapturedProcessOptions,
): Promise<CapturedProcessOutput> {
    options.signal?.throwIfAborted();
    const child = spawnForegroundProcess({ command, ...options });
    try {
        const [result, stdout, stderr] = await Promise.all([
            child.done,
            readOutput(child.stdout, options.maxOutputBytes),
            readOutput(child.stderr, options.maxOutputBytes),
        ]);
        options.signal?.throwIfAborted();
        if (result.exitCode === null) throw new Error(`Command was terminated before producing a result: ${command}`);
        return {
            code: result.exitCode,
            success: result.exitCode === 0,
            stdout: new Uint8Array(stdout),
            stderr: new Uint8Array(stderr),
        };
    } catch (error) {
        child.kill();
        throw error;
    }
}

async function readOutput(stream: ReadableStream<Uint8Array>, limit?: number) {
    if (limit === undefined) return await new Response(stream).arrayBuffer();
    let bytes = 0;
    return await new Response(
        stream.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                    bytes += chunk.byteLength;
                    if (bytes > limit) throw new Error("Command output exceeded its size limit.");
                    controller.enqueue(chunk);
                },
            }),
        ),
    ).arrayBuffer();
}
