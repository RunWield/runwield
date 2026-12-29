import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";

export class WorktreeReviewComparisonError extends Error {}
export class WorktreeReviewTargetError extends WorktreeReviewComparisonError {}

async function git(cwd: string, args: string[], env?: Record<string, string>) {
    // Captured object IDs must retain the same content when replacement refs change.
    const result = await captureForegroundProcess("git", { cwd, args: ["--no-replace-objects", ...args], env });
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

// The live target must contain the fetched tip before it can replace that tip in the review comparison.
async function refreshedTarget(cwd: string, current: string, initial?: string) {
    if (!initial || initial === current) return current;
    const refreshed = await revision(cwd, `${initial}^{commit}`);
    const result = await captureForegroundProcess("git", {
        cwd,
        args: ["--no-replace-objects", "merge-base", current, refreshed],
    });
    if (result.success) {
        const ancestor = new TextDecoder().decode(result.stdout).trim();
        if (!ancestor)
            throw new WorktreeReviewComparisonError("Git did not return a merge base for the review target.");
        if (ancestor === current) return refreshed;
        if (ancestor === refreshed) return current;
    } else if (result.code !== 1) {
        throw new WorktreeReviewComparisonError(new TextDecoder().decode(result.stderr).trim());
    }
    throw new WorktreeReviewTargetError(
        "The review target has diverged from the upstream commit used to start execution. Reconcile the target, then retry review.",
    );
}

async function commonBase(cwd: string, base: string, head: string) {
    const result = await captureForegroundProcess("git", {
        cwd,
        args: ["--no-replace-objects", "merge-base", base, head],
    });
    if (result.code === 1)
        throw new WorktreeReviewTargetError("The review target and checkout have no common ancestor.");
    if (!result.success) throw new WorktreeReviewComparisonError(new TextDecoder().decode(result.stderr).trim());
    const ancestor = new TextDecoder().decode(result.stdout).trim();
    return ancestor;
}

export async function captureWorktreeTree(cwd: string) {
    const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    const directory = await mkdtemp(join(tmpdir(), "runwield-review-index-"));
    const index = join(directory, "index");
    const env = { GIT_INDEX_FILE: index };
    try {
        const realIndex = (await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
        try {
            await copyFile(realIndex, index);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        await git(root, ["add", "-A", "--", "."], env);
        // Re-read tracked bytes even when a change leaves the cached size and timestamps intact.
        await git(root, ["add", "--renormalize", "--", "."], env);
        return (await git(root, ["write-tree"], env)).trim();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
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

export function diffTrees(cwd: string, base: string, tree: string) {
    return git(cwd, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-relative",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        base,
        tree,
        "--",
    ]);
}

interface ReviewComparison {
    baseRef: string;
    initialTargetCommit?: string;
    head: { kind: "worktree" } | { kind: "ref"; ref: string };
}

export interface ReviewTrees {
    ancestor: string;
    tree: string;
}

export interface ReviewSnapshot extends ReviewTrees {
    diff: string;
    head: string;
}

export async function captureReviewCandidate(cwd: string, comparison: ReviewComparison): Promise<ReviewSnapshot> {
    const current = await revision(cwd, `${comparison.baseRef}^{commit}`).catch((cause) => {
        throw new WorktreeReviewTargetError(
            `Review target is unavailable: ${comparison.baseRef}. Restore the recorded target, then retry.`,
            { cause },
        );
    });
    const base = await refreshedTarget(cwd, current, comparison.initialTargetCommit);
    const ref = comparison.head.kind === "worktree" ? "HEAD" : comparison.head.ref;
    const head = await revision(cwd, `${ref}^{commit}`).catch((cause) => {
        throw new WorktreeReviewComparisonError(`The execution ${ref} is unavailable.`, { cause });
    });
    const ancestor = await commonBase(cwd, base, head);
    const tree = comparison.head.kind === "worktree" ? await captureWorktreeTree(cwd) : head;
    return { head, ancestor, tree, diff: await diffTrees(cwd, ancestor, tree) };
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
    try {
        return await captureReviewCandidate(cwd, { baseRef, initialTargetCommit, head: { kind: "worktree" } });
    } catch (cause) {
        if (cause instanceof WorktreeReviewComparisonError) throw cause;
        throw new WorktreeReviewComparisonError("Unable to capture the worktree comparison.", { cause });
    }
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
    const base = await refreshedTarget(cwd, current, initialTargetCommit);
    const tree = await commonBase(cwd, base, await revision(cwd, "HEAD^{commit}"));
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

export async function removeCleanReviewCheckout(projectRoot: string, path: string, expectedHead: string) {
    if (
        (await revision(path, "HEAD")) !== expectedHead ||
        (await git(path, ["status", "--porcelain", "--untracked-files=all", "--ignored"])).trim()
    ) {
        throw new Error(`Review checkout has local work. Preserved at ${path}.`);
    }
    await git(projectRoot, ["worktree", "remove", "--", path]);
}
