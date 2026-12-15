import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertContainedPath } from "@runwield/resources/fs";
import type { Project } from "./index.ts";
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
        async hasFiles(id: string) {
            for (const path of await locations(id)) {
                try {
                    await lstat(path);
                    return true;
                } catch (error) {
                    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
                }
            }
            return false;
        },
        async discard(id: string) {
            const paths = await locations(id);
            for (const path of paths) await assertContainedPath(project.path, path);
            for (const path of paths) await rm(path, { recursive: true, force: true });
            await registry.remove(id);
        },
    };
}
