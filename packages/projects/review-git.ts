import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";
import { reviewPatchEntries } from "./review-patch.ts";

export class WorktreeReviewComparisonError extends Error {}
export class WorktreeReviewTargetError extends WorktreeReviewComparisonError {}

// Captured object IDs must retain the same content when replacement refs change.
function reviewGitProcess(cwd: string, args: string[], env?: Record<string, string>, signal?: AbortSignal) {
    return captureForegroundProcess("git", { cwd, args: ["--no-replace-objects", ...args], env, signal });
}

async function git(cwd: string, args: string[], env?: Record<string, string>, signal?: AbortSignal) {
    const result = await reviewGitProcess(cwd, args, env, signal);
    const decoder = new TextDecoder();
    if (!result.success) throw new WorktreeReviewComparisonError(decoder.decode(result.stderr).trim());
    return decoder.decode(result.stdout);
}

const revision = (cwd: string, ref: string) =>
    git(cwd, ["rev-parse", "--verify", "--end-of-options", ref]).then((value) => value.trim());

async function reviewBase(cwd: string, target: string, explicitRef?: string) {
    try {
        if (explicitRef) return await revision(cwd, `${explicitRef}^{commit}`);
        if (!target.trim()) throw new Error("Target branch is required.");
        if (target.startsWith("refs/")) return await revision(cwd, `${target}^{commit}`);
        return await revision(cwd, `refs/remotes/origin/${target}^{commit}`).catch(() =>
            revision(cwd, `refs/heads/${target}^{commit}`),
        );
    } catch (error) {
        throw new WorktreeReviewTargetError(`Review target is unavailable: ${explicitRef ?? target}`, { cause: error });
    }
}

async function mergeBase(cwd: string, left: string, right: string): Promise<string | undefined> {
    const result = await reviewGitProcess(cwd, ["merge-base", left, right]);
    if (result.code === 1) return undefined;
    if (!result.success) throw new WorktreeReviewComparisonError(new TextDecoder().decode(result.stderr).trim());
    const ancestor = new TextDecoder().decode(result.stdout).trim();
    if (!ancestor) throw new WorktreeReviewComparisonError("Git did not return a merge base for the review target.");
    return ancestor;
}

async function commonBase(cwd: string, base: string, head: string) {
    const ancestor = await mergeBase(cwd, base, head);
    if (!ancestor) throw new WorktreeReviewTargetError("The review target and checkout have no common ancestor.");
    return ancestor;
}

async function reviewAncestor(cwd: string, current: string, head: string, initial?: string) {
    if (!initial || initial === current) return await commonBase(cwd, current, head);
    const refreshed = await revision(cwd, `${initial}^{commit}`);
    const targetBase = await mergeBase(cwd, current, refreshed);
    if (!targetBase) throw new WorktreeReviewTargetError("The review target and checkout have no common ancestor.");
    if (targetBase === current) return await commonBase(cwd, refreshed, head);
    if (targetBase === refreshed) return await commonBase(cwd, current, head);

    // Shared history, diverged local target and recorded upstream tip: use the common ancestor closer to execution HEAD.
    const fromRefreshed = await commonBase(cwd, refreshed, head);
    const fromCurrent = await commonBase(cwd, current, head);
    if (fromCurrent === fromRefreshed) return fromRefreshed;
    const closer = await mergeBase(cwd, fromCurrent, fromRefreshed);
    if (closer === fromCurrent) return fromRefreshed;
    if (closer === fromRefreshed) return fromCurrent;
    throw new WorktreeReviewTargetError(
        "The review target has diverged from the upstream commit used to start execution and both histories are in this checkout. Reconcile the target, then retry review.",
    );
}

/** Give a Git reader a snapshot of the checkout without touching its index. */
export async function withWorktreeIndex<T>(
    cwd: string,
    read: (root: string, env: Record<string, string>) => Promise<T>,
    signal?: AbortSignal,
    options?: { isolateObjects: true },
): Promise<T> {
    const root = (await git(cwd, ["rev-parse", "--show-toplevel"], undefined, signal)).replace(/\r?\n$/, "");
    const directory = await mkdtemp(join(tmpdir(), "runwield-review-index-"));
    const index = join(directory, "index");
    const env: Record<string, string> = { GIT_INDEX_FILE: index };
    try {
        if (options?.isolateObjects) {
            env.GIT_NO_LAZY_FETCH = "1";
            env.GIT_OPTIONAL_LOCKS = "0";
            const objects = await git(
                root,
                ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
                env,
                signal,
            );
            env.GIT_OBJECT_DIRECTORY = join(directory, "objects");
            await mkdir(join(env.GIT_OBJECT_DIRECTORY, "info"), { recursive: true });
            await writeFile(join(env.GIT_OBJECT_DIRECTORY, "info", "alternates"), objects);
        }
        const realIndex = (
            await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"], undefined, signal)
        ).replace(/\r?\n$/, "");
        try {
            await copyFile(realIndex, index);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        const add = options?.isolateObjects ? ["-c", "core.splitIndex=false", "add"] : ["add"];
        await git(root, [...add, "-A", "--", "."], env, signal);
        // Re-read tracked bytes even when a change leaves the cached size and timestamps intact.
        await git(root, [...add, "--renormalize", "--", "."], env, signal);
        return await read(root, env);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

export async function captureWorktreeTree(cwd: string) {
    return await withWorktreeIndex(cwd, async (root, env) => (await git(root, ["write-tree"], env)).trim());
}

export interface CodeReviewStatus {
    stagedFiles: string[];
    unstagedFiles: string[];
    untrackedFiles: string[];
}

export async function readReviewWorktreeStatus(cwd: string, tree: string): Promise<CodeReviewStatus | undefined> {
    try {
        const output = await captureForegroundProcess("git", {
            args: ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            cwd,
        });
        if (!output.success || (await captureWorktreeTree(cwd)) !== tree) return undefined;
        return parseGitPorcelainStatus(new TextDecoder().decode(output.stdout));
    } catch {
        return undefined;
    }
}

function parseGitPorcelainStatus(text: string): CodeReviewStatus {
    const stagedFiles = new Set<string>();
    const unstagedFiles = new Set<string>();
    const untrackedFiles = new Set<string>();
    const parts = text.split("\0").filter(Boolean);
    for (let index = 0; index < parts.length; index += 1) {
        const entry = parts[index];
        if (entry.length < 4) continue;
        const x = entry[0];
        const y = entry[1];
        const path = entry.slice(3);
        if (x === "?" && y === "?") {
            untrackedFiles.add(path);
            continue;
        }
        if (x === "R" || x === "C") index += 1;
        if (x !== " " && x !== "?") stagedFiles.add(path);
        if (y !== " " && y !== "?") unstagedFiles.add(path);
    }
    return {
        stagedFiles: [...stagedFiles],
        unstagedFiles: [...unstagedFiles],
        untrackedFiles: [...untrackedFiles],
    };
}

function treeDiff(cwd: string, base: string, tree: string, options: string[]) {
    return git(cwd, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-relative",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        ...options,
        base,
        tree,
        "--",
    ]);
}

export function diffTrees(cwd: string, base: string, tree: string) {
    return treeDiff(cwd, base, tree, []);
}

interface ReviewComparison {
    baseRef: string;
    initialTargetCommit?: string;
    landedRef?: string;
    head: { kind: "worktree" } | { kind: "ref"; ref: string };
}

export interface ReviewTrees {
    ancestor: string;
    tree: string;
}

export interface InheritedReviewChange {
    path: string;
    sourcePath: string;
    parent: string;
}

export interface ReviewSnapshot extends ReviewTrees {
    diff: string;
    head: string;
    inherited: InheritedReviewChange[];
}

async function rawChanges(cwd: string, base: string, tree: string) {
    // Keep the patch's submodule visibility when checking which paths need headers.
    const raw = await treeDiff(cwd, base, tree, ["--raw", "-z", "--no-abbrev", "--no-renames"]);
    const changes = new Map<string, string>();
    if (!raw) return changes;
    const fields = raw.split("\0");
    if (fields.pop() !== "" || fields.length % 2 !== 0 || raw.includes("\uFFFD"))
        throw new Error("Unreadable Git raw diff.");
    for (let i = 0; i < fields.length; i += 2) {
        const header = /^:(\d{6} \d{6} [\da-f]+ [\da-f]+) [A-Z]\d*$/.exec(fields[i]);
        const path = fields[i + 1];
        if (!header || !path) throw new Error("Unreadable Git raw diff entry.");
        changes.set(path, header[1]);
    }
    return changes;
}

async function classifyInherited(
    cwd: string,
    snapshot: ReviewTrees & { head: string; diff: string },
    landedRef?: string,
): Promise<InheritedReviewChange[]> {
    if (!landedRef) return [];
    const { ancestor, head, tree, diff } = snapshot;
    try {
        const landed = await revision(cwd, `${landedRef}^{commit}`);
        const merges = await git(cwd, ["rev-list", "--merges", "--parents", `${ancestor}..${head}`]);
        const parents = new Set(
            merges
                .trim()
                .split("\n")
                .flatMap((line) => line.split(" ").slice(2)),
        );
        if (!parents.size || (await git(cwd, ["rev-parse", "--is-shallow-repository"])).trim() !== "false") return [];
        const candidateChanges = await rawChanges(cwd, ancestor, tree);
        const inheritedPaths = new Map<string, string>();
        for (const parent of parents) {
            const contains = await reviewGitProcess(cwd, ["merge-base", "--is-ancestor", parent, landed]);
            if (contains.code === 1 && !contains.stderr.byteLength) continue;
            if (!contains.success) return [];
            const base = await mergeBase(cwd, ancestor, parent);
            if (!base) continue;
            for (const [path, identity] of await rawChanges(cwd, base, parent)) {
                if (candidateChanges.get(path) === identity && !inheritedPaths.has(path))
                    inheritedPaths.set(path, parent);
            }
        }
        if (!inheritedPaths.size) return [];
        const entries = reviewPatchEntries(diff);
        // A missing header can leave an unproven change inside a preceding entry.
        const unaccounted = new Set(candidateChanges.keys());
        for (const { path, sourcePath, move } of entries) {
            unaccounted.delete(path);
            if (move === "rename") unaccounted.delete(sourcePath);
        }
        if (unaccounted.size) return [];
        return entries.flatMap(({ path, sourcePath }) => {
            const parent = inheritedPaths.get(path);
            return parent && inheritedPaths.has(sourcePath) ? [{ path, sourcePath, parent }] : [];
        });
    } catch {
        // Missing objects or unreadable Git output must leave all changes required.
        return [];
    }
}

export async function captureReviewCandidate(cwd: string, comparison: ReviewComparison): Promise<ReviewSnapshot> {
    const current = await revision(cwd, `${comparison.baseRef}^{commit}`).catch((cause) => {
        throw new WorktreeReviewTargetError(
            `Review target is unavailable: ${comparison.baseRef}. Restore the recorded target, then retry.`,
            { cause },
        );
    });
    const ref = comparison.head.kind === "worktree" ? "HEAD" : comparison.head.ref;
    const head = await revision(cwd, `${ref}^{commit}`).catch((cause) => {
        throw new WorktreeReviewComparisonError(`The execution ${ref} is unavailable.`, { cause });
    });
    const ancestor = await reviewAncestor(cwd, current, head, comparison.initialTargetCommit);
    const tree = comparison.head.kind === "worktree" ? await captureWorktreeTree(cwd) : head;
    const snapshot = { head, ancestor, tree, diff: await diffTrees(cwd, ancestor, tree) };
    return { ...snapshot, inherited: await classifyInherited(cwd, snapshot, comparison.landedRef) };
}

export async function getReviewDiff(cwd: string, comparison: ReviewComparison): Promise<string> {
    return (await captureReviewCandidate(cwd, comparison)).diff;
}

export async function captureWorktreeReview(
    cwd: string,
    target: string,
    explicitRef?: string,
    initialTargetCommit?: string,
) {
    const baseRef = await reviewBase(cwd, target, explicitRef);
    return await captureReviewCandidate(cwd, { baseRef, initialTargetCommit, head: { kind: "worktree" } });
}

export async function getWorktreeReviewDiff(
    cwd: string,
    target: string,
    explicitRef?: string,
    initialTargetCommit?: string,
) {
    return (await captureWorktreeReview(cwd, target, explicitRef, initialTargetCommit)).diff;
}

export function isReviewTreePath(path: string): boolean {
    return (
        !path.includes("\0") &&
        !path.includes("\\") &&
        !/^[a-z][a-z\d+.-]*:/i.test(path) &&
        path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
    );
}

export type ReviewBlob =
    { kind: "missing" } | { kind: "too-large"; size: number } | { kind: "blob"; bytes: Uint8Array };

/** A literal path in a captured tree. Do not follow symlinks, gitlinks or replace refs. */
export async function readReviewBlob(
    cwd: string,
    tree: string,
    path: string,
    maxBytes: number,
    signal?: AbortSignal,
): Promise<ReviewBlob> {
    if (!isReviewTreePath(path) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) {
        throw new WorktreeReviewComparisonError("Invalid review object or path.");
    }
    const run = async (args: string[]) => {
        const result = await captureForegroundProcess("git", {
            cwd,
            args: ["--no-replace-objects", "--literal-pathspecs", ...args],
            env: { GIT_NO_LAZY_FETCH: "1" },
            signal,
        });
        if (!result.success) throw new WorktreeReviewComparisonError("Unable to read the captured review object.");
        return result.stdout;
    };
    const entries = new TextDecoder().decode(await run(["ls-tree", "--full-tree", "-l", "-z", tree, "--", path]));
    if (!entries) return { kind: "missing" };
    const entry = /^(100644|100755) blob ([a-f0-9]+) +([0-9]+)\t/.exec(entries);
    if (!entry) {
        if (/^(040000|120000|160000) /.test(entries)) return { kind: "missing" };
        throw new WorktreeReviewComparisonError("Unable to determine the size of the captured review object.");
    }
    const size = Number(entry[3]);
    if (size > maxBytes) return { kind: "too-large", size };
    const bytes = await run(["cat-file", "blob", entry[2]]);
    if (bytes.byteLength !== size) throw new WorktreeReviewComparisonError("The captured review object is incomplete.");
    return { kind: "blob", bytes };
}

export async function readWorktreeReviewBaseFile(
    cwd: string,
    target: string,
    path: string,
    explicitRef?: string,
    initialTargetCommit?: string,
) {
    const current = await reviewBase(cwd, target, explicitRef);
    const head = await revision(cwd, "HEAD^{commit}");
    const tree = await reviewAncestor(cwd, current, head, initialTargetCommit);
    const entry = `${tree}:${path}`;
    try {
        if ((await git(cwd, ["cat-file", "-t", entry])).trim() !== "blob") return null;
    } catch (error) {
        if (!(error instanceof WorktreeReviewComparisonError)) throw error;
        return null;
    }
    return await git(cwd, ["cat-file", "blob", entry]);
}

export function reviewCheckoutParent(projectRoot: string) {
    const id = createHash("sha256").update(resolve(projectRoot)).digest("hex");
    return join(tmpdir(), "runwield-review-checkouts", id);
}

export async function assertCleanWorktree(path: string, expectedHead: string) {
    if (
        (await revision(path, "HEAD")) !== expectedHead ||
        (await git(path, ["status", "--porcelain", "--untracked-files=all", "--ignored"])).trim()
    ) {
        throw new Error(`The worktree has local work. Preserved at ${path}.`);
    }
}

export async function removeCleanWorktree(projectRoot: string, path: string, expectedHead: string) {
    await assertCleanWorktree(path, expectedHead);
    await git(projectRoot, ["worktree", "remove", "--", path]);
}
