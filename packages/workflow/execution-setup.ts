import { access, readFile, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import { diffTreeFiles, type HookAdjustment } from "./hook-commit.ts";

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
    signal?: AbortSignal;
    targetCommit?: string;
    interaction?: ExecutionSetupInteraction;
    publication?: PublicationSetupContext;
    retryAfterRepair?: boolean;
    repairLocalCommandBaseline?: string | null;
}

interface SetupSnapshot {
    head: string;
    tree: string;
    index: string;
    headRef?: string;
    mergeHead?: string;
    unmerged?: string;
}

interface SetupReceipt {
    state: ExecutionSetupStatus;
    command: string;
    targetCommit?: string;
    snapshot: SetupSnapshot;
    adjustment?: HookAdjustment;
}

export interface SetupPrepareResult {
    adjustment?: HookAdjustment;
}

export class SetupNeedsCommand extends Error {
    constructor(
        readonly cwd: string,
        readonly command: string,
        readonly prompt: string,
    ) {
        super(`Worktree setup needs an approved command in Project settings for ${cwd}.`);
    }
}

export class SetupRejected extends Error {
    constructor(
        readonly cwd: string,
        readonly command: string,
        readonly exitCode: number,
        readonly output: string,
    ) {
        super(
            [`Worktree setup failed (exit ${exitCode}).`, `Files are preserved at ${cwd}.`, output]
                .filter(Boolean)
                .join("\n"),
        );
    }
}

export class SetupMovedHistory extends Error {
    constructor(
        readonly cwd: string,
        readonly command: string,
        readonly reason: string,
        readonly output: string,
        readonly localCommand: string | null,
    ) {
        super([reason, `Files are preserved at ${cwd}.`, output].filter(Boolean).join("\n"));
    }
}

export const STARTUP_SETUP_REPAIR_LIMIT = 2;

const commandKey = "worktree_setup_command";

function readLocalCommand(cwd: string) {
    const command = getExactProjectCustomSetting(commandKey, cwd);
    return typeof command === "string" ? command : null;
}

async function readGitFile(path: string) {
    try {
        return (await readFile(path, "utf8")).trim();
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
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

async function snapshotHistory(cwd: string, gitDir: string) {
    return {
        head: await executionGit(cwd, "rev-parse", "HEAD"),
        headRef: await readGitFile(join(gitDir, "HEAD")),
        mergeHead: await readGitFile(join(gitDir, "MERGE_HEAD")),
        unmerged: await executionGit(cwd, "ls-files", "--unmerged", "-z"),
    };
}

async function snapshotFiles(cwd: string) {
    return { tree: await captureWorktreeTree(cwd), index: await executionGit(cwd, "ls-files", "-s", "-z") };
}

function indexEntries(index: string) {
    const paths = new Map<string, string>();
    for (const entry of index.split("\0")) {
        if (!entry) continue;
        const path = entry.slice(entry.indexOf("\t") + 1);
        paths.set(path, `${paths.get(path) ?? ""}${entry}\0`);
    }
    return paths;
}

async function restoreSetupIndex(cwd: string, before: SetupSnapshot, index: string, signal: AbortSignal) {
    const saved = indexEntries(before.index);
    const current = indexEntries(index);
    const zero = "0".repeat(before.head.length);
    const stdinText = [...new Set([...saved.keys(), ...current.keys()])]
        .filter((path) => saved.get(path) !== current.get(path))
        .map((path) => `0 ${zero}\t${path}\0${saved.get(path) ?? ""}`)
        .join("");
    const result = await captureForegroundProcess("git", {
        cwd,
        signal,
        args: ["update-index", "-z", "--index-info"],
        stdinText,
    });
    signal.throwIfAborted();
    if (!result.success)
        throw new Error(
            new TextDecoder().decode(result.stderr).trim() || `Could not restore the setup index at ${cwd}.`,
        );
}

async function snapshot(cwd: string, gitDir: string) {
    const history = await snapshotHistory(cwd, gitDir);
    return { ...history, ...(await snapshotFiles(cwd)) };
}

function historyChange(before: SetupSnapshot, after: Awaited<ReturnType<typeof snapshotHistory>>) {
    if (before.head !== after.head || before.headRef !== after.headRef) return "Worktree setup moved Git HEAD.";
    if (before.mergeHead !== after.mergeHead) return "Worktree setup changed MERGE_HEAD.";
    if (before.unmerged !== after.unmerged) return "Worktree setup changed the unmerged index entries.";
}

async function retryPrompt(cwd: string, gitDir: string, previous: SetupReceipt) {
    // A failed setup or the user may have changed the worktree since. Keep those changes and retry from the current state.
    const after = await snapshot(cwd, gitDir);
    const before = previous.snapshot;
    const changed =
        !historyChange(before, after) && after.tree === before.tree && after.index === before.index
            ? ""
            : " The worktree changed after setup started. RunWield keeps those changes.";
    return `Worktree setup did not finish in ${cwd}.${changed} Confirm or correct the command. Leave it empty to skip setup.`;
}

async function prepare(
    cwd: string,
    {
        projectRoot = cwd,
        signal: stopSignal,
        interaction,
        targetCommit,
        publication,
        retryAfterRepair,
        repairLocalCommandBaseline,
    }: ExecutionSetupOptions = {},
): Promise<SetupPrepareResult> {
    stopSignal?.throwIfAborted();
    await publication?.assertCurrent();
    const file = await receiptPath(cwd);
    const previous = await readReceipt(file);
    const gitDir = dirname(file);
    // User edits do not invalidate completed setup. A refreshed execution target does.
    if (previous && previous.state !== "pending" && (!previous.targetCommit || previous.targetCommit === targetCommit))
        return { adjustment: previous.adjustment };
    const configuredProject = getExactProjectCustomSetting(commandKey, projectRoot);
    const controller = new AbortController();
    const signals = [controller.signal, stopSignal, publication?.signal].filter((signal) => signal !== undefined);
    const signal = AbortSignal.any(signals);
    const untrack = interaction?.trackCancellation(controller);
    let output = "";
    const setupError = (reason: string, cause?: Error) =>
        new Error([reason, `Files are preserved at ${cwd}.`, output].filter(Boolean).join("\n"), { cause });
    const assertNotCanceled = () => {
        if (signal.aborted) throw setupError("Worktree setup canceled.");
    };
    try {
        let command = typeof configuredProject === "string" ? configuredProject.trim() : undefined;
        if (retryAfterRepair && command && cwd !== projectRoot && repairLocalCommandBaseline !== undefined) {
            const configuredLocal = readLocalCommand(cwd);
            if (configuredLocal !== null && configuredLocal !== repairLocalCommandBaseline)
                command = configuredLocal.trim();
        }
        const hooks = ["pre-commit", "prepare-commit-msg", "commit-msg"];
        if (publication) hooks.push("pre-merge-commit");
        // A headless publication retry can use the saved choice, never just the pending receipt's command.
        const confirmRetry =
            previous?.state === "pending" &&
            !(retryAfterRepair && command !== undefined) &&
            (!publication || interaction !== undefined || command === undefined);
        if (confirmRetry || (command === undefined && (await hasCommitHooks(cwd, hooks)))) {
            const prompt =
                previous?.state === "pending"
                    ? await retryPrompt(cwd, gitDir, previous)
                    : `This worktree has commit hooks. Enter the Project's setup command for ${cwd}, or leave it empty to skip setup. Your choice will be saved in Project settings.`;
            if (!interaction) throw new SetupNeedsCommand(cwd, previous?.command ?? command ?? "", prompt);
            const answer = await interaction.requestCommand({ prompt, defaultValue: command ?? previous?.command });
            if (answer === null) throw setupError("Worktree setup canceled.");
            assertNotCanceled();
            await publication?.assertCurrent();
            assertNotCanceled();
            command = answer.trim();
            setExactProjectCustomSetting(commandKey, command, projectRoot);
        }
        assertNotCanceled();
        if (command === undefined) return {};
        const before = await snapshot(cwd, gitDir);
        assertNotCanceled();
        const receipt: SetupReceipt = { state: "pending", command, targetCommit, snapshot: before };
        await atomicWriteTextFile(file, JSON.stringify(receipt));
        let exitCode = 0;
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
            if (outcome.terminatedBy !== null || outcome.exitCode === null)
                throw setupError("Worktree setup canceled.");
            exitCode = outcome.exitCode;
        }
        const history = await snapshotHistory(cwd, gitDir);
        assertNotCanceled();
        const moved = historyChange(before, history);
        if (moved) throw new SetupMovedHistory(cwd, command, moved, output, readLocalCommand(cwd));
        const after = await snapshotFiles(cwd);
        assertNotCanceled();
        if (before.mergeHead && after.index !== before.index) await restoreSetupIndex(cwd, before, after.index, signal);
        if (exitCode !== 0) throw new SetupRejected(cwd, command, exitCode, output);
        const adjustment: HookAdjustment | undefined =
            after.tree === before.tree
                ? undefined
                : {
                      site: "setup",
                      files: await diffTreeFiles(cwd, before.tree, after.tree, signal),
                      expectedTree: before.tree,
                      committedTree: after.tree,
                  };
        await publication?.assertCurrent();
        assertNotCanceled();
        await atomicWriteTextFile(file, JSON.stringify({ ...receipt, state: "ready", adjustment }));
        return { adjustment };
    } finally {
        untrack?.();
    }
}

async function complete(cwd: string) {
    const file = await receiptPath(cwd);
    const receipt = await readReceipt(file);
    if (receipt?.state === "ready") await atomicWriteTextFile(file, JSON.stringify({ ...receipt, state: "prepared" }));
    return receipt?.state === "ready" || receipt?.state === "prepared" ? receipt.adjustment : undefined;
}

export const workflowExecutionSetup = {
    prepare,
    complete,
    readLocalCommand,
    saveApprovedCommand(projectRoot: string, command: string) {
        setExactProjectCustomSetting(commandKey, command.trim(), projectRoot);
    },
    async readReadyReceipt(cwd: string) {
        const receipt = await readReceipt(await receiptPath(cwd));
        return receipt?.state === "ready" ? receipt : undefined;
    },
    async recordReadyAdjustment(cwd: string, adjustment: HookAdjustment | undefined) {
        const file = await receiptPath(cwd);
        const receipt = await readReceipt(file);
        if (receipt?.state !== "ready") throw new Error(`Worktree setup is not ready at ${cwd}.`);
        await atomicWriteTextFile(file, JSON.stringify({ ...receipt, adjustment }));
    },
    async clearReceipt(cwd: string) {
        await rm(await receiptPath(cwd), { force: true });
    },
    async readStatus(cwd: string) {
        return (await readReceipt(await receiptPath(cwd)))?.state ?? null;
    },
};
