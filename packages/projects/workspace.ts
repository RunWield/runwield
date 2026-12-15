import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertContainedPath } from "@runwield/resources/fs";
import type { Project } from "./index.ts";
import { projectGit } from "./git.ts";
import { openRegistry } from "./registry.ts";

export function planWorkspace(project: Project) {
    const registry = openRegistry(project);
    async function locations(id: string) {
        const registration = await registry.get(id);
        const relative = registration?.worktree;
        if (!relative) return [join(project.path, "staging", id)];
        if (!relative.startsWith("worktrees/") || relative.split("/").length !== 2) {
            throw new Error("Expected a worktree directly inside the Project worktrees folder.");
        }
        return [join(project.path, relative), join(project.path, "staging", id)];
    }
    return {
        async hasUnpublishedWork(id: string, publishedCommit?: string) {
            for (const path of await locations(id)) {
                try {
                    await lstat(path);
                    if (!publishedCommit || path === join(project.path, "staging", id)) return true;
                    const git = async (...args: string[]) =>
                        (await promisify(execFile)("git", ["-C", path, ...args])).stdout.trim();
                    try {
                        if (
                            (await git("rev-parse", "HEAD")) !== publishedCommit ||
                            (await git("status", "--porcelain", "--untracked-files=all"))
                        )
                            return true;
                    } catch {
                        return true;
                    }
                } catch (error) {
                    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
                }
            }
            return false;
        },
        async discard(id: string) {
            const paths = await locations(id);
            for (const path of paths) await assertContainedPath(project.path, path);
            // A copied worktree can have a stale Git link to the previous machine.
            const tree = await projectGit.worktree(project, id).catch(() => undefined);
            for (const path of paths) {
                if (tree?.path === path) {
                    await promisify(execFile)("git", ["-C", project.root, "worktree", "remove", "--force", "--", path]);
                } else {
                    await rm(path, { recursive: true, force: true });
                }
            }
            await registry.remove(id);
        },
    };
}
