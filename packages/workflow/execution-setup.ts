import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { platform } from "node:process";
import { getExactProjectCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { captureWorktreeTree } from "@runwield/projects";
import { atomicWriteTextFile } from "@runwield/resources/fs";
import {
    captureForegroundProcess,
    processOutput,
    PROCESS_STREAM_OUTPUT_LIMIT_BYTES,
    spawnForegroundShell,
} from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";

export type ExecutionSetupStatus = "pending" | "ready" | "prepared";

export interface ExecutionSetupCommandRequest {
    prompt: string;
    defaultValue?: string;
}

export interface ExecutionSetupInteraction {
    requestCommand(request: ExecutionSetupCommandRequest): Promise<string | null>;
    emitStatus(message: string): void;
    trackCancellation(controller: AbortController): () => void;
}

interface PublicationSetupContext {
    signal?: AbortSignal;
    assertCurrent(): Promise<void>;
}

interface ExecutionSetupOptions {
    projectRoot?: string;
    targetCommit?: string;
    interaction?: ExecutionSetupInteraction;
    publication?: PublicationSetupContext;
}

interface SetupSnapshot {
    head: string;
    tree: string;
    index: string;
    entries?: string;
}

interface SetupReceipt {
    state: ExecutionSetupStatus;
    command: string;
    targetCommit?: string;
    snapshot: SetupSnapshot;
}

async function receiptPath(cwd: string) {
    return join(await executionGit(cwd, "rev-parse", "--absolute-git-dir"), "runwield-setup.json");
}

async function readReceipt(path: string): Promise<SetupReceipt | undefined> {
    try {
        const receipt: SetupReceipt = JSON.parse(await readFile(path, "utf8"));
        if (
            !receipt.snapshot ||
            typeof receipt.command !== "string" ||
            !["pending", "ready", "prepared"].includes(receipt.state)
        )
            throw new Error(`Invalid worktree setup receipt at ${path}.`);
        return receipt;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
}

async function hasCommitHooks(cwd: string, hooks: string[]) {
    const configured = await captureForegroundProcess("git", { cwd, args: ["config", "--get", "core.hooksPath"] });
    if (configured.code === 0 && new TextDecoder().decode(configured.stdout).trim()) return true;
    if (configured.code !== 1 && configured.code !== 0) throw new Error(new TextDecoder().decode(configured.stderr));
    for (const hook of hooks) {
        const path = await executionGit(cwd, "rev-parse", "--git-path", `hooks/${hook}`);
        try {
            await access(resolve(cwd, path), platform === "win32" ? constants.F_OK : constants.X_OK);
            return true;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && ["ENOENT", "EACCES"].includes(String(error.code))))
                throw error;
        }
    }
    return false;
}

async function snapshot(cwd: string): Promise<SetupSnapshot> {
    return {
        head: await executionGit(cwd, "rev-parse", "HEAD"),
        tree: await captureWorktreeTree(cwd),
        index: await executionGit(cwd, "diff", "--cached", "--binary", "--no-ext-diff"),
        // The cached diff alone cannot distinguish changes to unmerged index entries.
        entries: await executionGit(cwd, "ls-files", "-v", "--stage", "-z"),
    };
}

async function isUnchanged(cwd: string, before: SetupSnapshot) {
    const after = await snapshot(cwd);
    return (
        after.head === before.head &&
        after.tree === before.tree &&
        after.index === before.index &&
        (before.entries === undefined || after.entries === before.entries)
    );
}

async function retryPrompt(cwd: string, previous: SetupReceipt) {
    // A failed setup or the user may have changed the worktree since. Keep those changes and retry from the current state.
    const changed = (await isUnchanged(cwd, previous.snapshot))
        ? ""
        : " The worktree changed after setup started. RunWield keeps those changes.";
    return `Worktree setup did not finish in ${cwd}.${changed} Confirm or correct the command. Leave it empty to skip setup.`;
}

async function prepare(
    cwd: string,
    { projectRoot = cwd, interaction, targetCommit, publication }: ExecutionSetupOptions = {},
) {
    await publication?.assertCurrent();
    const file = await receiptPath(cwd);
    const previous = await readReceipt(file);
    // User edits do not invalidate completed setup. A refreshed execution target does.
    if (previous && previous.state !== "pending" && (!previous.targetCommit || previous.targetCommit === targetCommit))
        return;
    const configured = getExactProjectCustomSetting("worktree_setup_command", projectRoot);
    const controller = new AbortController();
    const signal = publication?.signal ? AbortSignal.any([controller.signal, publication.signal]) : controller.signal;
    const untrack = interaction?.trackCancellation(controller);
    let output = "";
    const setupError = (reason: string, cause?: Error) =>
        new Error([reason, `Files are preserved at ${cwd}.`, output].filter(Boolean).join("\n"), { cause });
    const assertNotCanceled = () => {
        if (signal.aborted) throw setupError("Worktree setup canceled.");
    };
    try {
        let command = typeof configured === "string" ? configured.trim() : undefined;
        const hooks = ["pre-commit", "prepare-commit-msg", "commit-msg"];
        if (publication) hooks.push("pre-merge-commit");
        // A headless publication retry can use the saved choice, never just the pending receipt's command.
        const confirmRetry =
            previous?.state === "pending" && (!publication || interaction !== undefined || command === undefined);
        if (confirmRetry || (command === undefined && (await hasCommitHooks(cwd, hooks)))) {
            if (!interaction)
                throw new Error(`Worktree setup needs an approved command in Project settings for ${cwd}.`);
            const answer = await interaction.requestCommand({
                prompt:
                    previous?.state === "pending"
                        ? await retryPrompt(cwd, previous)
                        : `This worktree has commit hooks. Enter the Project's setup command for ${cwd}, or leave it empty to skip setup. Your choice will be saved in Project settings.`,
                defaultValue: command ?? previous?.command,
            });
            if (answer === null) throw setupError("Worktree setup canceled.");
            assertNotCanceled();
            await publication?.assertCurrent();
            assertNotCanceled();
            command = answer.trim();
            setExactProjectCustomSetting("worktree_setup_command", command, projectRoot);
        }
        assertNotCanceled();
        if (command === undefined) return;
        const before = await snapshot(cwd);
        assertNotCanceled();
        const receipt: SetupReceipt = { state: "pending", command, targetCommit, snapshot: before };
        await atomicWriteTextFile(file, JSON.stringify(receipt));
        if (command) {
            interaction?.emitStatus(`Preparing worktree dependencies: ${command}`);
            const process = spawnForegroundShell({ command, cwd, signal });
            const [outcome, stdout, stderr] = await Promise.all([
                process.done,
                processOutput.captureTail(process.stdout, PROCESS_STREAM_OUTPUT_LIMIT_BYTES),
                processOutput.captureTail(process.stderr, PROCESS_STREAM_OUTPUT_LIMIT_BYTES),
            ]);
            output = processOutput.formatTails(stdout, stderr).trim();
            if (output) interaction?.emitStatus(output);
            assertNotCanceled();
            if (outcome.terminatedBy !== null) throw setupError("Worktree setup canceled.");
            if (outcome.exitCode !== 0) throw setupError(`Worktree setup failed (exit ${outcome.exitCode}).`);
        }
        let unchanged;
        try {
            unchanged = await isUnchanged(cwd, before);
        } catch (error) {
            if (!(error instanceof Error)) throw error;
            throw setupError(`Could not verify worktree setup: ${error.message}`, error);
        }
        assertNotCanceled();
        if (!unchanged)
            throw setupError(
                "Worktree setup changed project files, staging, or HEAD. Review those changes before retrying.",
            );
        await publication?.assertCurrent();
        assertNotCanceled();
        await atomicWriteTextFile(file, JSON.stringify({ ...receipt, state: "ready" }));
        assertNotCanceled();
    } finally {
        untrack?.();
    }
}

async function complete(cwd: string) {
    const file = await receiptPath(cwd);
    const receipt = await readReceipt(file);
    if (receipt?.state === "ready") await atomicWriteTextFile(file, JSON.stringify({ ...receipt, state: "prepared" }));
}

export const workflowExecutionSetup = {
    prepare,
    complete,
    async readStatus(cwd: string) {
        return (await readReceipt(await receiptPath(cwd)))?.state ?? null;
    },
};
