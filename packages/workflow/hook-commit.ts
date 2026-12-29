import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookAdjustment, HookAdjustmentSite } from "@runwield/plan-lifecycle";
import { captureWorktreeTree } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";
import { executionGitWithSignal } from "./publication-receipt.ts";

export type { HookAdjustment, HookAdjustmentSite } from "@runwield/plan-lifecycle";

export class HookRejected extends Error {
    constructor(readonly output: string) {
        super(output ? `A Git hook rejected the commit.\n${output}` : "A Git hook rejected the commit.");
    }
}

interface TraceEvent {
    event: string;
    sid: string;
    child_id: number;
    child_class?: string;
    hook_name?: string;
    code?: number;
    argv?: string[];
}

function hookRejectedCommit(trace: string) {
    // A quiet hook rejection can have the same exit status and output as an ordinary Git failure.
    const events: TraceEvent[] = trace
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
    const sid = events[0]?.sid;
    const hooks = new Set(
        events
            .filter(
                (event) =>
                    event.sid === sid &&
                    event.event === "child_start" &&
                    event.child_class === "hook" &&
                    !event.hook_name?.startsWith("post-") &&
                    (event.hook_name !== "reference-transaction" || event.argv?.[1] === "prepared"),
            )
            .map(({ child_id }) => child_id),
    );
    return events.some(
        ({ event, sid: owner, child_id, code }) =>
            owner === sid && event === "child_exit" && hooks.has(child_id) && code !== undefined && code !== 0,
    );
}

const decoder = new TextDecoder();

async function runCommit(cwd: string, args: string[], signal?: AbortSignal) {
    const directory = await mkdtemp(join(tmpdir(), "runwield-hook-commit-"));
    const trace = join(directory, "trace.jsonl");
    try {
        const result = await captureForegroundProcess("git", {
            cwd,
            args,
            signal,
            env: { LC_ALL: "C", GIT_TRACE2_EVENT: trace },
        });
        if (result.success) return;
        const output = [decoder.decode(result.stdout).trimEnd(), decoder.decode(result.stderr).trimEnd()]
            .filter(Boolean)
            .join("\n");
        const failure = new Error(output || `git ${args[0]} failed (exit ${result.code}).`);
        let rejected;
        try {
            rejected = hookRejectedCommit(await readFile(trace, "utf8"));
        } catch (cause) {
            throw new Error(failure.message, { cause });
        }
        if (rejected) throw new HookRejected(output);
        throw failure;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function calculateMergeTree(cwd: string, args: string[], signal?: AbortSignal) {
    const result = await captureForegroundProcess("git", {
        cwd,
        signal,
        args: ["merge-tree", "--write-tree", "--no-messages", "-z", ...args],
    });
    signal?.throwIfAborted();
    const [tree, ...entries] = decoder.decode(result.stdout).split("\0").filter(Boolean);
    if (/^[0-9a-f]{40}$/.test(tree)) {
        if (result.success) return { tree, entries: [] };
        if (result.code === 1 && entries.length) return { tree, entries };
    }
    throw new Error(
        decoder.decode(result.stderr).trim() || `Git could not compute the merge tree for ${args.join(" ")}.`,
    );
}

export async function mergeTree(cwd: string, ours: string, theirs: string, signal?: AbortSignal) {
    const { tree, entries } = await calculateMergeTree(cwd, [ours, theirs], signal);
    return entries.length ? undefined : tree;
}

export async function mergeTreeWithBase(
    cwd: string,
    baseTree: string,
    oursTree: string,
    theirsTree: string,
    signal?: AbortSignal,
) {
    const { tree, entries } = await calculateMergeTree(cwd, [`--merge-base=${baseTree}`, oursTree, theirsTree], signal);
    return entries.length ? undefined : tree;
}

export async function diffTreeFiles(cwd: string, fromTree: string, toTree: string, signal?: AbortSignal) {
    return (
        await executionGitWithSignal(
            cwd,
            signal,
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "--no-renames",
            "-r",
            "-z",
            fromTree,
            toTree,
        )
    )
        .split("\0")
        .filter(Boolean)
        .sort();
}

export async function startMergeInStaging(
    cwd: string,
    theirs: string,
    signal?: AbortSignal,
    overlay?: { baseTree: string; theirsTree: string },
) {
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    const result = await captureForegroundProcess("git", {
        cwd,
        signal,
        args: ["merge", "--no-commit", "--no-ff", "--no-overwrite-ignore", "--", theirs],
    });
    signal?.throwIfAborted();
    if (!result.success && (result.code !== 1 || !(await git("ls-files", "-u"))))
        throw new Error(decoder.decode(result.stderr).trim() || `Could not start the merge at ${cwd}.`);
    if (overlay) await applyStagingMergeOverlay(cwd, overlay, signal);
}

export async function applyStagingMergeOverlay(
    cwd: string,
    overlay: { baseTree: string; theirsTree: string },
    signal?: AbortSignal,
) {
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    const ours = await captureWorktreeTree(cwd);
    const { tree, entries } = await calculateMergeTree(
        cwd,
        [`--merge-base=${overlay.baseTree}`, ours, overlay.theirsTree],
        signal,
    );
    // Keep Git's merge parents while installing the overlay's conflict stages and working files.
    const originalEntries = await git("ls-files", "-u", "-z");
    await git("read-tree", "--reset", "-u", tree);
    if (originalEntries || entries.length) {
        const staged = new Map<string, string[]>();
        for (const entry of [...originalEntries.split("\0").filter(Boolean), ...entries]) {
            const path = entry.slice(entry.indexOf("\t") + 1);
            const stage = entry.split("\t", 1)[0].at(-1);
            const prior = staged.get(path) ?? [];
            staged.set(path, [...prior.filter((value) => value.split("\t", 1)[0].at(-1) !== stage), entry]);
        }
        const stdinText =
            [...staged].flatMap(([path, records]) => [`0 ${"0".repeat(40)}\t${path}`, ...records]).join("\0") + "\0";
        const update = await captureForegroundProcess("git", {
            cwd,
            signal,
            args: ["update-index", "-z", "--index-info"],
            stdinText,
        });
        if (!update.success)
            throw new Error(
                decoder.decode(update.stderr).trim() || `Could not install merge conflict entries at ${cwd}.`,
            );
    }
}

export interface HookCommitFold {
    site: HookAdjustmentSite;
    commit: string;
    expectedTree: string;
    tree: string;
}

interface HookCommitOptions {
    signal?: AbortSignal;
    beforeFold?(fold: HookCommitFold): Promise<void>;
}

interface HookCommitResult {
    commit: string;
    adjustment?: HookAdjustment;
}

async function resultForTree(
    cwd: string,
    site: HookAdjustmentSite,
    commit: string,
    expectedTree: string,
    signal?: AbortSignal,
): Promise<HookCommitResult> {
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    const committedTree = await git("rev-parse", `${commit}^{tree}`);
    if (committedTree === expectedTree) return { commit };
    const files = await diffTreeFiles(cwd, expectedTree, committedTree, signal);
    return { commit, adjustment: { site, files, expectedTree, committedTree } };
}

/** Create a commit with the original parents and message, without changing HEAD or the index. */
export async function createCommitWithTree(cwd: string, commit: string, tree: string, signal?: AbortSignal) {
    const original = await captureForegroundProcess("git", { cwd, signal, args: ["cat-file", "commit", commit] });
    if (!original.success)
        throw new Error(decoder.decode(original.stderr).trim() || `Could not read commit ${commit}.`);
    const separator = original.stdout.findIndex((byte, index, bytes) => byte === 10 && bytes[index + 1] === 10);
    if (separator < 0) throw new Error(`Git returned a commit without a message separator: ${commit}.`);
    const parents = decoder
        .decode(original.stdout.subarray(0, separator))
        .split("\n")
        .filter((line) => line.startsWith("parent "))
        .flatMap((line) => ["-p", line.slice("parent ".length)]);
    const directory = await mkdtemp(join(tmpdir(), "runwield-hook-message-"));
    try {
        const message = join(directory, "message");
        await writeFile(message, original.stdout.subarray(separator + 2));
        return await executionGitWithSignal(cwd, signal, "commit-tree", tree, ...parents, "-F", message);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function foldCommit(cwd: string, commit: string, tree: string, signal?: AbortSignal) {
    const folded = await createCommitWithTree(cwd, commit, tree, signal);
    await executionGitWithSignal(cwd, signal, "update-ref", "HEAD", folded, commit);
    return folded;
}

interface ApplyTreeCheckpoint {
    site: HookAdjustmentSite;
    expectedTree: string;
    save(fold: HookCommitFold): Promise<void>;
}

export async function applyTreeToCommit(
    cwd: string,
    commit: string,
    targetTree: string,
    signal?: AbortSignal,
    checkpoint?: ApplyTreeCheckpoint,
) {
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    const currentTree = await git("rev-parse", `${commit}^{tree}`);
    if (targetTree === currentTree) return commit;
    await git("read-tree", "-m", "-u", currentTree, targetTree);
    if (checkpoint)
        await checkpoint.save({
            site: checkpoint.site,
            commit,
            expectedTree: checkpoint.expectedTree,
            tree: targetTree,
        });
    return await foldCommit(cwd, commit, targetTree, signal);
}

export async function commitThroughHooks(
    cwd: string,
    site: HookAdjustmentSite,
    expectedTree: string | undefined,
    gitArgs: string[],
    { signal, beforeFold }: HookCommitOptions = {},
): Promise<HookCommitResult> {
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    await runCommit(cwd, gitArgs, signal);
    let commit = await git("rev-parse", "HEAD^{commit}");
    expectedTree ??= await git("rev-parse", `${commit}^{tree}`);
    if (await git("status", "--porcelain", "--untracked-files=all")) {
        await git("add", "-A");
        const fold = { site, commit, expectedTree, tree: await git("write-tree") };
        await beforeFold?.(fold);
        commit = await foldCommit(cwd, fold.commit, fold.tree, signal);
    }
    return await resultForTree(cwd, site, commit, expectedTree, signal);
}

/** Run the clean-merge hook before Git runs the commit hooks. */
export async function commitCleanMerge(
    cwd: string,
    site: "staging_merge" | "repair_reintegration",
    expectedTree: string,
    options: HookCommitOptions,
): Promise<HookCommitResult> {
    await runCommit(cwd, ["hook", "run", "--ignore-missing", "pre-merge-commit"], options.signal);
    return await commitThroughHooks(cwd, site, expectedTree, ["commit", "--no-edit"], options);
}

export async function runPostMergeHook(cwd: string): Promise<void> {
    await executionGit(cwd, "hook", "run", "--ignore-missing", "post-merge", "--", "0");
}

export async function hookFoldMatchesHead(cwd: string, fold: HookCommitFold, head: string, signal?: AbortSignal) {
    if (head === fold.commit) return true;
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    // The ref update can succeed before the caller saves the result of the fold.
    return (
        (await git("rev-parse", `${head}^{tree}`)) === fold.tree &&
        (await git("show", "-s", "--format=%P", head)) === (await git("show", "-s", "--format=%P", fold.commit))
    );
}

/** Resume only the exact tree saved before replacing the hook-produced commit. */
export async function resumeHookCommitFold(
    cwd: string,
    fold: HookCommitFold,
    head: string,
    signal?: AbortSignal,
): Promise<HookCommitResult> {
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    if ((await git("write-tree")) !== fold.tree || (await captureWorktreeTree(cwd)) !== fold.tree)
        throw new Error(`The pending hook adjustment changed. Its files are preserved at ${cwd}.`);
    if (!(await hookFoldMatchesHead(cwd, fold, head, signal)))
        throw new Error(`The pending hook adjustment commit changed. Its files are preserved at ${cwd}.`);
    if (head === fold.commit) head = await foldCommit(cwd, fold.commit, fold.tree, signal);
    return await resultForTree(cwd, fold.site, head, fold.expectedTree, signal);
}
