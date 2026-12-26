import { access } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { captureForegroundProcess, spawnForegroundProcess } from "@runwield/resources/process";
import type { GitOperationKind } from "@runwield/tools";
import { toolRegistry } from "@runwield/tools";

const GIT_TIMEOUT_MS = toolRegistry.get("git_status").subprocessTimeoutMs;
const READ_ONLY_GIT_FLAGS = ["--no-pager", "--no-optional-locks"] as const;
const READ_ONLY_GIT_ENV: Record<string, string> = {
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export interface GitCommandOptions {
    cwd: string;
    args: string[];
    signal?: AbortSignal;
    timeoutMs?: number;
    maxOutputBytes?: number;
}

export interface GitCommandResult {
    code: number;
    success: boolean;
    stdout: string;
    stderr: string;
}

export interface GitPrefixCommandResult {
    code: number;
    success: boolean;
    stdout: string;
    stderr: string;
    truncated: boolean;
}

export async function runReadOnlyGit(options: GitCommandOptions): Promise<GitCommandResult> {
    const result = await captureForegroundProcess("git", {
        cwd: options.cwd,
        args: [...READ_ONLY_GIT_FLAGS, ...options.args],
        env: READ_ONLY_GIT_ENV,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxOutputBytes: options.maxOutputBytes,
    });
    return {
        code: result.code,
        success: result.success,
        stdout: utf8Decoder.decode(result.stdout),
        stderr: utf8Decoder.decode(result.stderr),
    };
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return combined;
}

function trimIncompleteTrailingUtf8(bytes: Uint8Array): Uint8Array {
    if (bytes.byteLength === 0) return bytes;
    let index = bytes.byteLength - 1;
    let continuations = 0;
    while (index >= 0 && (bytes[index] & 0xc0) === 0x80) {
        continuations += 1;
        index -= 1;
    }
    if (index < 0) return bytes;
    const lead = bytes[index];
    let expectedLength = 1;
    if ((lead & 0xe0) === 0xc0) expectedLength = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLength = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLength = 4;
    if (continuations + 1 < expectedLength) {
        return bytes.subarray(0, index);
    }
    return bytes;
}

async function readStreamPrefix(
    stream: ReadableStream<Uint8Array>,
    limitBytes: number,
    onLimitReached?: () => void,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (total + value.byteLength > limitBytes) {
                const remaining = limitBytes - total;
                if (remaining > 0) {
                    chunks.push(value.subarray(0, remaining));
                    total += remaining;
                }
                truncated = true;
                onLimitReached?.();
                await reader.cancel().catch(() => undefined);
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        reader.releaseLock();
    }
    const raw = concatUint8Arrays(chunks, total);
    return { bytes: truncated ? trimIncompleteTrailingUtf8(raw) : raw, truncated };
}

export async function runReadOnlyGitPrefix(
    options: GitCommandOptions & { maxOutputBytes: number },
): Promise<GitPrefixCommandResult> {
    options.signal?.throwIfAborted();
    const child = spawnForegroundProcess({
        command: "git",
        cwd: options.cwd,
        args: [...READ_ONLY_GIT_FLAGS, ...options.args],
        env: READ_ONLY_GIT_ENV,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    });
    let truncatedStdout = false;
    const stdoutPromise = readStreamPrefix(child.stdout, options.maxOutputBytes, () => {
        truncatedStdout = true;
        child.kill();
    });
    const stderrPromise = readStreamPrefix(child.stderr, 64 * 1024);
    try {
        const [outcome, stdout, stderr] = await Promise.all([child.done, stdoutPromise, stderrPromise]);
        options.signal?.throwIfAborted();
        if (truncatedStdout) {
            return {
                code: 0,
                success: true,
                stdout: utf8Decoder.decode(stdout.bytes),
                stderr: utf8Decoder.decode(stderr.bytes),
                truncated: true,
            };
        }
        if (outcome.exitCode === null) {
            const reason = outcome.terminatedBy === "timeout" ? "timed out" : "was terminated";
            throw new Error(`git ${options.args[0] ?? ""} ${reason} before completing.`.trim());
        }
        return {
            code: outcome.exitCode,
            success: outcome.exitCode === 0,
            stdout: utf8Decoder.decode(stdout.bytes),
            stderr: utf8Decoder.decode(stderr.bytes),
            truncated: false,
        };
    } catch (error) {
        child.kill();
        throw error;
    }
}

export function formatGitFailure(result: { code: number; stderr: string }, fallback: string): string {
    const detail = result.stderr.trim();
    if (detail) return detail;
    return `${fallback} (exit code ${result.code}).`;
}

async function exists(filePath: string): Promise<boolean> {
    try {
        await access(filePath);
        return true;
    } catch {
        return false;
    }
}

const OPERATION_MARKERS: readonly { marker: string; operation: GitOperationKind }[] = [
    { marker: "MERGE_HEAD", operation: "merge" },
    { marker: "rebase-merge", operation: "rebase" },
    { marker: "rebase-apply", operation: "rebase" },
    { marker: "CHERRY_PICK_HEAD", operation: "cherry-pick" },
    { marker: "REVERT_HEAD", operation: "revert" },
    { marker: "BISECT_LOG", operation: "bisect" },
];

export async function detectGitOperation(cwd: string, signal?: AbortSignal): Promise<GitOperationKind | null> {
    const gitDirResult = await runReadOnlyGit({ cwd, args: ["rev-parse", "--git-dir"], signal });
    if (!gitDirResult.success) {
        throw new Error(formatGitFailure(gitDirResult, "Failed to resolve Git directory"));
    }
    const rawDir = gitDirResult.stdout.trim();
    if (!rawDir) return null;
    const gitDir = isAbsolute(rawDir) ? rawDir : resolve(cwd, rawDir);
    for (const { marker, operation } of OPERATION_MARKERS) {
        if (await exists(join(gitDir, marker))) return operation;
    }
    return null;
}

export async function isUnbornHead(cwd: string, signal?: AbortSignal): Promise<boolean> {
    const result = await runReadOnlyGit({
        cwd,
        args: ["rev-parse", "--verify", "--end-of-options", "HEAD"],
        signal,
    });
    if (result.success) return false;
    if (/needed a single revision|unknown revision|not a valid object name/i.test(result.stderr)) {
        return true;
    }
    throw new Error(formatGitFailure(result, "Failed to inspect HEAD"));
}

export async function verifyGitRevision(cwd: string, ref: string, signal?: AbortSignal): Promise<string> {
    const result = await runReadOnlyGit({
        cwd,
        args: ["rev-parse", "--verify", "--end-of-options", ref],
        signal,
    });
    if (!result.success) {
        throw new Error(formatGitFailure(result, `Unable to resolve Git revision '${ref}'`));
    }
    return result.stdout.trim();
}
