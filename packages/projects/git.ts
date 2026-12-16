import { assertContainedPath } from "@runwield/resources/fs";
import { execFile } from "node:child_process";
import { mkdir, realpath, lstat } from "node:fs/promises";
import { join, basename } from "node:path";
import { promisify } from "node:util";
import type { Project } from "./index.ts";
import { openRegistry } from "./registry.ts";

async function git(folder: string, ...args: string[]) {
    const result = await promisify(execFile)("git", ["-C", folder, ...args], { windowsHide: true });
    return result.stdout.trim();
}

export async function isSameFilesystemPath(left: string, right: string) {
    try {
        return (await realpath(left)) === (await realpath(right));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

function branchHead(root: string, branch: string) {
    return git(root, "rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}^{commit}`);
}

async function worktree(project: Project, planId: string) {
    const registered = await openRegistry(project).get(planId);
    if (!registered?.worktree) return;
    const path = join(project.path, registered.worktree);
    const folder = await lstat(path).catch((error: Error & { code?: string }) => {
        if (error.code === "ENOENT") return undefined;
        throw new Error("The saved worktree folder could not be read.");
    });
    if (!folder) return;
    if (!folder.isDirectory()) throw new Error("The saved worktree is not a directory.");
    try {
        return await inspectWorktree(project, planId, path);
    } catch {
        throw new Error("The saved worktree and its branch could not be verified.");
    }
}

async function inspectWorktree(project: Project, planId: string, path: string) {
    const common = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (
        !(await isSameFilesystemPath(path, await git(path, "rev-parse", "--show-toplevel"))) ||
        !(await isSameFilesystemPath(await common(project.root), await common(path)))
    )
        throw new Error("The saved worktree does not belong to this checkout.");
    const branch = await git(path, "symbolic-ref", "--short", "HEAD");
    return { id: basename(path), path, branch, planId };
}

/** Call while holding the Plan writer. Never overwrite files from a moved Project. */
async function prepareWorktree(project: Project, planId: string, baseBranch: string) {
    const existing = await worktree(project, planId);
    if (existing) return existing;
    const start = await branchHead(project.root, baseBranch);
    const path = join(project.path, "worktrees", planId);
    await assertContainedPath(project.path, path);
    const branch = `wld/${planId}`;
    await mkdir(join(project.path, "worktrees"), { recursive: true, mode: 0o700 });
    const present = await lstat(path).catch((error: Error & { code?: string }) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
    });
    if (present) {
        // A crash can leave a Git worktree in place before the registry update.
        if (!present.isDirectory() || (await inspectWorktree(project, planId, path)).branch !== branch)
            throw new Error("The Plan worktree folder contains unrelated files. Inspect the folder before retrying.");
    } else {
        await git(project.root, "worktree", "add", "-b", branch, "--", path, start);
    }
    await openRegistry(project).setWorktree(planId, `worktrees/${planId}`);
    return { id: planId, planId, branch, path };
}

export const projectGit = { branchHead, worktree, prepareWorktree };
