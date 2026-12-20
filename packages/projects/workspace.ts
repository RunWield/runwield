import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertContainedPath } from "@runwield/resources/fs";
import type { Project } from "./index.ts";
import { isSameFilesystemPath } from "./git.ts";
import { openRegistry } from "./registry.ts";

export function planWorkspace(project: Project) {
    const registry = openRegistry(project);
    const git = async (cwd: string, ...args: string[]) =>
        (await promisify(execFile)("git", ["-C", cwd, ...args])).stdout.trim();
    const common = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    async function isLinkedCheckout(path: string) {
        try {
            return (
                (await isSameFilesystemPath(path, await git(path, "rev-parse", "--show-toplevel"))) &&
                (await isSameFilesystemPath(await common(project.root), await common(path))) &&
                !(await isSameFilesystemPath(path, project.root))
            );
        } catch {
            return false;
        }
    }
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
                    if (!publishedCommit) return true;
                    try {
                        if (!(await isLinkedCheckout(path))) return true;
                        if (await git(path, "status", "--porcelain", "--untracked-files=all")) return true;
                        await git(path, "merge-base", "--is-ancestor", "HEAD", publishedCommit);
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
            for (const path of paths) {
                if (await isLinkedCheckout(path)) {
                    await git(project.root, "worktree", "remove", "--force", "--", path);
                } else {
                    await rm(path, { recursive: true, force: true });
                }
            }
            await registry.remove(id);
        },
    };
}
