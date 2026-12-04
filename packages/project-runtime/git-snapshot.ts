import { createHash } from "node:crypto";
import { resolvePublicationUpstream } from "./git-upstream.ts";
import { isMissingExecutableError, captureForegroundProcess } from "@runwield/resources/process";
import { open } from "node:fs/promises";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
/**
 * @module shared/workflow/git-snapshot
 * Git tree snapshots for workflow-scoped validation diffs.
 */

import { dirname, isAbsolute, join } from "node:path";
import { assertGitRepository, GitRepositoryRequiredError } from "./git-probe.ts";
import { isRunWieldOwnedGitPath, isRunWieldGitignoreReconciliation } from "./owned-paths.ts";

/** Stable headers and paths for every locally produced review patch. */
export const REVIEW_DIFF_FORMAT_ARGS = [
    "--no-color",
    "--no-ext-diff",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
] as const;

class GitCommandError extends Error {
    code: number;
    output: string;

    constructor(args: string[], code: number, output: string) {
        super(`git ${args.join(" ")} failed: ${output}`.trim());
        this.name = "GitCommandError";
        this.code = code;
        this.output = output;
    }
}

export class WorktreeReviewComparisonError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorktreeReviewComparisonError";
    }
}

export class WorktreeReviewTargetError extends WorktreeReviewComparisonError {
    constructor(targetRef: string) {
        super(`Cannot compute the worktree review diff because target ref ${targetRef || "(missing)"} is unavailable.`);
        this.name = "WorktreeReviewTargetError";
    }
}

async function runGit(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
    let output;
    try {
        output = await captureForegroundProcess("git", {
            args,
            cwd,
            env,
        });
    } catch (error) {
        if (error instanceof Error && isMissingExecutableError(error)) {
            throw new GitRepositoryRequiredError(
                `Git operation requires a Git repository: git ${args.join(" ")}. The git executable was not found.`,
                { cwd, operation: `git ${args.join(" ")}`, state: "git_missing" },
            );
        }
        throw error;
    }
    const decoder = new TextDecoder();
    const stdoutText = decoder.decode(output.stdout);
    const stderrText = decoder.decode(output.stderr);

    if (output.code !== 0) {
        const text = stderrText || stdoutText;
        if (text.includes("not a git repository")) {
            throw new GitRepositoryRequiredError(
                `Git operation requires a Git repository: git ${args.join(" ")}. ${text}`.trim(),
                { cwd, operation: `git ${args.join(" ")}`, state: "not_git" },
            );
        }
        throw new GitCommandError(args, output.code, text);
    }

    return stdoutText;
}

function isMissingRevisionError(error: Error): boolean {
    return error instanceof GitCommandError && error.output.includes("Needed a single revision");
}

export interface GitCommitSummary {
    hash: string;
    date: string;
    subject: string;
}

/**
 * List commits on HEAD since a timestamp that touched any of the provided
 * paths.
 */
export async function listCommitsTouchingPathsSince(
    cwd: string,
    since: string | undefined,
    paths: string[],
): Promise<GitCommitSummary[]> {
    const pathspecs = (Array.isArray(paths) ? paths : []).map((path) => String(path || "").trim()).filter(Boolean);
    if (!since || pathspecs.length === 0) return [];
    await assertGitRepository(cwd, "Checking affected path commit history");

    const output = await runGit(cwd, [
        "log",
        "HEAD",
        `--since=${since}`,
        "--date=iso-strict",
        "--format=%h%x1f%cd%x1f%s",
        "--",
        ...pathspecs,
    ]);

    return output
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
            const [hash = "", date = "", ...subjectParts] = line.split("\x1f");
            return { hash, date, subject: subjectParts.join("\x1f") };
        });
}

/** Find explicitly selected untracked files that Git would skip during staging. */
export async function listIgnoredUntrackedPaths(cwd: string, paths: string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    const selected = new Set(paths);
    const ignored = await runGit(cwd, [
        "--literal-pathspecs",
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "-z",
        "--",
        ...selected,
    ]);
    return ignored.split("\0").filter((path) => selected.has(path));
}

/**
 * Capture the current working tree into a git tree object without mutating the
 * repository's real index.
 */
export async function captureWorktreeTree(cwd: string, forcePaths: string[] = []): Promise<string> {
    await assertGitRepository(cwd, "Capturing an execution baseline tree");
    const realIndex = (await runGit(cwd, ["rev-parse", "--git-path", "index"])).trim();
    const realIndexPath = isAbsolute(realIndex) ? realIndex : join(cwd, realIndex);
    const indexPath = join(dirname(realIndexPath), `runwield-index-${crypto.randomUUID()}`);
    await (await open(indexPath, "wx", 0o600)).close();
    const env = { GIT_INDEX_FILE: indexPath };

    try {
        try {
            await fsWriteFile(indexPath, await fsReadFile(realIndexPath));
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            await fsRm(indexPath);
        }
        await runGit(cwd, ["add", "-A", "--", "."], env);
        // A copied index has a new timestamp. Its cached stat data can otherwise
        // hide same-size edits whose file times match the old index. Re-read the
        // tracked contents in this temporary index; never change the real index.
        await runGit(cwd, ["add", "--renormalize", "-u", "--", "."], env);
        const ignoredPaths = await listIgnoredUntrackedPaths(cwd, forcePaths);
        if (ignoredPaths.length > 0)
            await runGit(cwd, ["--literal-pathspecs", "add", "-f", "--", ...ignoredPaths], env);
        return (await runGit(cwd, ["write-tree"], env)).trim();
    } finally {
        await fsRm(indexPath).catch(() => {});
    }
}

/**
 * A Plan document, as opposed to implementation work.
 *
 * Any path under `docs/plans/` counts, not just this Plan's own file: a Plan that only
 * edits sibling Plan documents has still implemented nothing.
 */
export function isPlanDocumentPath(path: string, planName: string): boolean {
    return path === `docs/plans/${planName}.md` || /^docs\/plans\/.+\.md$/.test(path);
}

/** Identify reviewed implementation files without validation's own Plan and runtime writes. */
export function candidateIdentity(diffText: string, planName: string): string {
    const implementation = diffText
        .split(/(?=^diff --git )/m)
        .filter((section) => {
            const paths = extractDiffPaths(section);
            return (
                paths.length === 0 ||
                paths.some((path) => !isPlanDocumentPath(path, planName) && !isRunWieldOwnedGitPath(path))
            );
        })
        .join("");
    return createHash("sha256").update(implementation).digest("hex");
}

export function extractDiffPaths(diffText: string): string[] {
    const paths: string[] = [];
    const diffHeaderPattern = /^diff --git ("a\/(?:\\.|[^"])*"|a\/.*?) ("b\/(?:\\.|[^"])*"|b\/.*)$/gm;
    let match: RegExpExecArray | null;
    while ((match = diffHeaderPattern.exec(diffText)) !== null) {
        paths.push(...match.slice(1).map((path) => (path.startsWith('"') ? path.slice(3, -1) : path.slice(2))));
    }
    return paths;
}

export async function diffTrees(cwd: string, baseTree: string, currentTree: string): Promise<string> {
    await assertGitRepository(cwd, "Computing a workflow diff");
    return await runGit(cwd, ["diff", ...REVIEW_DIFF_FORMAT_ARGS, `${baseTree}..${currentTree}`]);
}

async function gitignoreEntry(cwd: string, tree: string) {
    const entry = await runGit(cwd, ["ls-tree", "-z", tree, "--", ".gitignore"]);
    if (!entry) return { mode: undefined, content: "" };
    const [mode, type, blob] = entry.slice(0, entry.indexOf("\t")).split(" ");
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !blob) return undefined;
    const result = await captureForegroundProcess("git", { cwd, args: ["cat-file", "blob", blob] });
    if (!result.success) throw new Error("Could not read the Git ignore file from the candidate tree.");
    return { mode, content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout) };
}

/** Allow exact Git ignore bookkeeping and exclusion of untracked runtime files. */
export async function isReviewedWorktreeTree(
    cwd: string,
    reviewedTree: string,
    sealedTree: string,
    priorHead: string,
): Promise<boolean> {
    if (reviewedTree === sealedTree) return true;
    const diff = await runGit(cwd, [
        "diff-tree",
        "--no-renames",
        "-r",
        "--name-status",
        "-z",
        reviewedTree,
        sealedTree,
        "--",
    ]);
    const changes = diff.split("\0");
    const runtimePaths: string[] = [];
    let changedIgnore = false;
    for (let i = 0; i < changes.length - 1; i += 2) {
        const [status, path] = [changes[i], changes[i + 1]];
        if (path === ".gitignore") changedIgnore = true;
        else if (path && status === "D" && isRunWieldOwnedGitPath(path)) runtimePaths.push(path);
        else return false;
    }
    if (runtimePaths.length) {
        const tracked = await runGit(cwd, [
            "--literal-pathspecs",
            "ls-tree",
            "-r",
            "-z",
            "--name-only",
            priorHead,
            "--",
            ...runtimePaths,
        ]);
        if (tracked) return false;
    }
    if (!changedIgnore) return true;
    const [before, after] = await Promise.all([gitignoreEntry(cwd, reviewedTree), gitignoreEntry(cwd, sealedTree)]);
    return Boolean(
        before &&
        after?.mode === (before.mode ?? "100644") &&
        isRunWieldGitignoreReconciliation(before.content, after.content),
    );
}

export async function getWorkflowDiff(cwd: string, baselineTree: string | undefined): Promise<string> {
    await assertGitRepository(cwd, "Computing a workflow diff");
    if (!baselineTree) {
        return await runGit(cwd, ["diff", ...REVIEW_DIFF_FORMAT_ARGS]);
    }

    const currentTree = await captureWorktreeTree(cwd);
    return await diffTrees(cwd, baselineTree, currentTree);
}

/**
 * Resolve the tree of the recorded target branch's common ancestor with
 * execution HEAD. Both the proposed patch and its before-file text use this
 * shared comparison base.
 */
export async function resolveWorktreeReviewBaseTree(
    cwd: string,
    targetBranch: string,
    recordedBaseRef?: string,
    executionRef = "HEAD",
): Promise<string> {
    await assertGitRepository(cwd, "Computing a worktree review diff");
    const branch = String(targetBranch || "").trim();
    if (!branch) throw new WorktreeReviewTargetError(branch);

    let targetRef;
    try {
        const upstream = await resolvePublicationUpstream(cwd, branch);
        // A recorded remote execution target cannot become local proof merely
        // because its remote configuration disappeared. Snapshot hashes and local
        // base refs are recovery facts, not a boundary that hides proposed work.
        if (!upstream && recordedBaseRef?.startsWith("refs/remotes/")) {
            throw new WorktreeReviewTargetError(recordedBaseRef);
        }
        targetRef = upstream ? `refs/remotes/${upstream.remote}/${upstream.branch}` : `refs/heads/${branch}`;
    } catch (error) {
        if (error instanceof WorktreeReviewComparisonError) throw error;
        throw new WorktreeReviewComparisonError(
            `Cannot determine the worktree review target: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    const targetRefs = [targetRef];
    // A new target may not have been published yet. Only an execution recorded
    // against this exact local branch permits local proof when the remote ref
    // is missing; a recorded remote target must still fail closed.
    const localRef = `refs/heads/${branch}`;
    if (recordedBaseRef === localRef && targetRef !== localRef) targetRefs.push(localRef);
    let targetCommit = "";
    for (const ref of targetRefs) {
        targetRef = ref;
        try {
            targetCommit = (await runGit(cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
            break;
        } catch (error) {
            if (!(error instanceof Error && isMissingRevisionError(error))) throw error;
        }
    }
    if (!targetCommit) throw new WorktreeReviewTargetError(targetRef);
    let executionCommit;
    try {
        executionCommit = (
            await runGit(cwd, ["rev-parse", "--verify", "--end-of-options", `${executionRef}^{commit}`])
        ).trim();
    } catch (error) {
        if (error instanceof Error && isMissingRevisionError(error)) {
            throw new WorktreeReviewComparisonError(
                "Cannot compute the worktree review diff because execution HEAD is unavailable.",
            );
        }
        throw error;
    }
    let commonAncestor;
    try {
        commonAncestor = (await runGit(cwd, ["merge-base", targetCommit, executionCommit])).trim();
    } catch (error) {
        if (error instanceof GitCommandError && error.code === 1) {
            throw new WorktreeReviewComparisonError(
                `Cannot compute the worktree review diff because ${targetRef} and execution HEAD have no common ancestor.`,
            );
        }
        throw error;
    }
    return (await runGit(cwd, ["rev-parse", "--verify", `${commonAncestor}^{tree}`])).trim();
}

export type ReviewHead = { kind: "ref"; ref: string } | { kind: "worktree" };

export interface ReviewDiffOptions {
    baseRef: string;
    head: ReviewHead;
}

/** Compare the common ancestor with a commit or the complete working tree. */
export async function getReviewDiff(cwd: string, { baseRef, head }: ReviewDiffOptions): Promise<string> {
    await assertGitRepository(cwd, "Computing a review diff");
    const targetCommit = (await runGit(cwd, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
    const headRef = head.kind === "ref" ? head.ref : "HEAD";
    let executionCommit;
    try {
        executionCommit = (await runGit(cwd, ["rev-parse", "--verify", `${headRef}^{commit}`])).trim();
    } catch (error) {
        if (error instanceof Error && isMissingRevisionError(error)) {
            throw new WorktreeReviewComparisonError(
                `Cannot compute the worktree review diff because ${
                    head.kind === "worktree" ? "execution HEAD" : headRef
                } is unavailable.`,
            );
        }
        throw error;
    }

    let commonAncestor;
    try {
        commonAncestor = (await runGit(cwd, ["merge-base", targetCommit, executionCommit])).trim();
    } catch (error) {
        if (error instanceof GitCommandError && error.code === 1) {
            throw new WorktreeReviewComparisonError(
                `Cannot compute the worktree review diff because ${baseRef} and ${
                    head.kind === "worktree" ? "execution HEAD" : headRef
                } have no common ancestor.`,
            );
        }
        throw error;
    }
    const baseTree = (await runGit(cwd, ["rev-parse", "--verify", `${commonAncestor}^{tree}`])).trim();
    const currentTree =
        head.kind === "worktree"
            ? await captureWorktreeTree(cwd)
            : (await runGit(cwd, ["rev-parse", "--verify", `${executionCommit}^{tree}`])).trim();
    return await diffTrees(cwd, baseTree, currentTree);
}

/** Read a file from the same common-ancestor tree used by the proposed patch. */
export async function readWorktreeReviewBaseFile(
    cwd: string,
    targetBranch: string,
    path: string,
    recordedBaseRef?: string,
): Promise<string | null> {
    const baseTree = await resolveWorktreeReviewBaseTree(cwd, targetBranch, recordedBaseRef);
    let blob;
    try {
        blob = (await runGit(cwd, ["rev-parse", "--verify", `${baseTree}:${path}`])).trim();
    } catch (error) {
        if (error instanceof Error && isMissingRevisionError(error)) return null;
        throw error;
    }
    return await runGit(cwd, ["cat-file", "blob", blob]);
}

/** Return the complete proposed patch using the shared review comparison base. */
export async function getWorktreeReviewDiff(
    cwd: string,
    targetBranch: string,
    recordedBaseRef?: string,
): Promise<string> {
    const baseTree = await resolveWorktreeReviewBaseTree(cwd, targetBranch, recordedBaseRef);
    const currentTree = await captureWorktreeTree(cwd);
    return await diffTrees(cwd, baseTree, currentTree);
}

/**
 * Restore the repository's real index and worktree to a previously captured
 * git tree only when the current tree already matches the target tree. This
 * fail-closed guard prevents stale baseline restores from deleting newer work.
 */
export async function restoreWorktreeTree(cwd: string, targetTree: string): Promise<void> {
    await assertGitRepository(cwd, "Restoring an execution baseline tree");
    const targetType = (await runGit(cwd, ["cat-file", "-t", targetTree])).trim();
    if (targetType !== "tree") {
        throw new Error(`Target ${targetTree} is a ${targetType}, not a git tree.`);
    }

    const currentTree = await captureWorktreeTree(cwd);
    if (currentTree !== targetTree) {
        throw new Error(
            `Refusing to restore execution baseline tree ${targetTree} because the checkout has changed. ` +
                "Resolve or save the current checkout changes before retrying.",
        );
    }

    await runGit(cwd, ["read-tree", targetTree]);
    await runGit(cwd, ["checkout-index", "-a", "-f"]);
}
