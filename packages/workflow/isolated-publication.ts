import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSameFilesystemPath, type Project } from "@runwield/projects";
import { assertContainedPath, openNativeFileLock } from "@runwield/resources/fs";
import { executionGit } from "./execution-git.ts";
import { executionGitWithSignal, fetchLandingRef, gitContains } from "./publication-receipt.ts";

export interface StagedPublicationInput {
    project: Project;
    planId: string;
    landingBranch: string;
    sourceCommit: string;
    remote?: { name: string; ref: string };
    signal?: AbortSignal;
    assertCurrent(): Promise<void>;
}

function stagingPath(project: Project, planId: string) {
    return join(project.path, "staging", planId);
}

async function stagingExists(project: Project, planId: string) {
    const path = stagingPath(project, planId);
    await assertContainedPath(project.path, path);
    try {
        await lstat(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
    const commonPath = (cwd: string) => executionGit(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (
        !(await isSameFilesystemPath(path, await executionGit(path, "rev-parse", "--show-toplevel"))) ||
        !(await isSameFilesystemPath(await commonPath(project.root), await commonPath(path)))
    )
        throw new Error(`The saved publication checkout is unavailable. Its files are preserved at ${path}.`);
    return true;
}

function targetCheckout(worktrees: string, ref: string) {
    for (const entry of worktrees.split("\0\0")) {
        const [folder, ...facts] = entry.split("\0");
        if (folder?.startsWith("worktree ") && facts.includes(`branch ${ref}`)) return folder.slice("worktree ".length);
    }
}

async function publishLocal(input: StagedPublicationInput, targetRef: string, targetHead: string, commit: string) {
    const { project, signal } = input;
    const checkouts = await executionGit(project.root, "worktree", "list", "--porcelain", "-z");
    const cwd = targetCheckout(checkouts, targetRef);
    await input.assertCurrent();
    if (cwd) {
        if (
            (await executionGit(cwd, "symbolic-ref", "HEAD")) !== targetRef ||
            (await executionGit(cwd, "rev-parse", "HEAD")) !== targetHead ||
            (await executionGit(cwd, "status", "--porcelain", "--untracked-files=no"))
        )
            throw new Error(
                `The landing checkout at ${cwd} changed or has local edits. Preserve or finish those changes before retrying publication.`,
            );
        await executionGitWithSignal(cwd, signal, "merge", "--ff-only", "--", commit);
    } else {
        await executionGitWithSignal(project.root, signal, "update-ref", targetRef, commit, targetHead);
    }
}

/** Stage the source in the Plan's own checkout, then confirm the landing branch contains the result. */
export async function publishExecutionWorktreeIsolated(input: StagedPublicationInput): Promise<string> {
    const { project, planId, landingBranch, sourceCommit, remote, signal } = input;
    const targetRef = remote ? await fetchLandingRef(project, planId, remote, signal) : `refs/heads/${landingBranch}`;
    await executionGit(project.root, "check-ref-format", targetRef);
    const commonDir = await executionGit(project.root, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const targetKey = createHash("sha256")
        .update(`${remote?.name ?? ""}:${remote?.ref ?? targetRef}`)
        .digest("hex")
        .slice(0, 24);
    const lock = openNativeFileLock(join(commonDir, `runwield-publish-${targetKey}.lock`));
    try {
        await lock.lock(true);
        signal?.throwIfAborted();
        await input.assertCurrent();
        const targetHead = await executionGit(
            project.root,
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${targetRef}^{commit}`,
        );
        const stage = stagingPath(project, planId);
        const exists = await stagingExists(project, planId);
        if (await gitContains(project.root, sourceCommit, targetHead)) {
            if (!exists) return sourceCommit;
            const head = await executionGit(stage, "rev-parse", "HEAD");
            return (await gitContains(stage, sourceCommit, head)) && (await gitContains(stage, head, targetHead))
                ? head
                : sourceCommit;
        }
        if (!exists) {
            await mkdir(dirname(stage), { recursive: true, mode: 0o700 });
            await executionGitWithSignal(project.root, signal, "worktree", "add", "--detach", "--", stage, targetHead);
        }
        if (await executionGit(stage, "status", "--porcelain", "--untracked-files=all"))
            throw new Error(
                `The publication checkout has unfinished changes at ${stage}. Resolve or preserve the changes before retrying.`,
            );
        let commit = await executionGit(stage, "rev-parse", "HEAD");
        if (commit === targetHead) {
            try {
                await executionGitWithSignal(stage, signal, "merge", "--no-edit", "--", sourceCommit);
            } catch (error) {
                if (signal?.aborted) throw error;
                throw new Error(`Could not integrate the Plan. The publication checkout is preserved at ${stage}.`, {
                    cause: error,
                });
            }
            commit = await executionGit(stage, "rev-parse", "HEAD");
        }
        const expectedParents = `${targetHead} ${sourceCommit}`;
        const candidateMatches =
            commit === sourceCommit
                ? await gitContains(stage, targetHead, commit)
                : (await executionGit(stage, "show", "-s", "--format=%P", commit)) === expectedParents;
        if (!candidateMatches)
            throw new Error(
                `The landing branch or reviewed source changed. The publication checkout is preserved at ${stage}.`,
            );
        if (remote) {
            await input.assertCurrent();
            await executionGitWithSignal(project.root, signal, "push", "--", remote.name, `${commit}:${remote.ref}`);
            await fetchLandingRef(project, planId, remote, signal);
        } else {
            await publishLocal(input, targetRef, targetHead, commit);
        }
        if (!(await gitContains(project.root, commit, targetRef)))
            throw new Error("The landing branch does not contain the published commit.");
        return commit;
    } finally {
        lock.close();
    }
}

export async function removeCleanPublicationStage(project: Project, planId: string, commit: string) {
    if (!(await stagingExists(project, planId))) return;
    const stage = stagingPath(project, planId);
    if ((await executionGit(stage, "rev-parse", "HEAD")) !== commit) return;
    await executionGit(project.root, "worktree", "remove", "--", stage);
}
