import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertContainedPath, atomicWriteTextFile, openNativeFileLock } from "@runwield/resources/fs";
import type { Project } from "./index.ts";

export interface Registration {
    worktree?: string;
    sessions: string[];
}

function validateId(id: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) throw new Error(`Invalid registry ID "${id}".`);
}

function worktreePath(path: string) {
    const [directory, leaf, ...rest] = path.split(/[\\/]/);
    if (directory !== "worktrees" || !leaf || rest.length)
        throw new Error("Expected a worktree directly inside the Project worktrees folder.");
    validateId(leaf);
    return `worktrees/${leaf}`;
}

async function readRegistry(file: string) {
    let entries: Record<string, Registration>;
    try {
        entries = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
            return new Map<string, Registration>();
        throw error;
    }

    if (!entries || typeof entries !== "object" || Array.isArray(entries))
        throw new Error(`Invalid Project registry in "${file}".`);
    const registry = new Map<string, Registration>();
    for (const [id, entry] of Object.entries(entries)) {
        validateId(id);
        if (
            !entry ||
            !Array.isArray(entry.sessions) ||
            !entry.sessions.every((session) => typeof session === "string") ||
            (entry.worktree !== undefined && typeof entry.worktree !== "string")
        )
            throw new Error(`Invalid registration for Plan "${id}".`);
        for (const sessionId of entry.sessions) validateId(sessionId);
        const worktree = entry.worktree === undefined ? undefined : worktreePath(entry.worktree);
        registry.set(id, { ...(worktree && { worktree }), sessions: entry.sessions });
    }
    return registry;
}

export function openRegistry(project: Project) {
    const file = join(project.path, "registry.json");
    const lockFile = join(project.path, "registry.lock");

    async function update(
        planId: string,
        change: (
            existing: Registration | undefined,
            registry: ReadonlyMap<string, Registration>,
        ) => Registration | undefined | Promise<Registration | undefined>,
    ) {
        validateId(planId);
        await mkdir(project.path, { recursive: true, mode: 0o700 });
        const lock = openNativeFileLock(lockFile);
        try {
            await lock.lock(true);
            const registry = await readRegistry(file);
            const previous = registry.get(planId);
            const entry = await change(previous, registry);
            if (entry === previous) return;
            if (entry) registry.set(planId, entry);
            else registry.delete(planId);
            await atomicWriteTextFile(file, `${JSON.stringify(Object.fromEntries(registry), null, 2)}\n`);
        } finally {
            lock.close();
        }
    }

    function validateWorktree(path: string) {
        return assertContainedPath(project.path, join(project.path, path));
    }

    return {
        async get(planId: string) {
            validateId(planId);
            const entry = (await readRegistry(file)).get(planId);
            if (entry?.worktree) await validateWorktree(entry.worktree);
            return entry;
        },
        setWorktree(planId: string, relativePath: string | undefined) {
            return update(planId, async (previous, registry) => {
                const worktree = relativePath === undefined ? undefined : worktreePath(relativePath);
                if (worktree) {
                    await validateWorktree(worktree);
                    for (const [id, entry] of registry) {
                        if (id !== planId && entry.worktree?.toLowerCase() === worktree.toLowerCase())
                            throw new Error(`Worktree "${worktree}" is already registered to Plan "${id}".`);
                    }
                }
                if (worktree === previous?.worktree) return previous;
                const sessions = previous?.sessions ?? [];
                if (!worktree && !sessions.length) return undefined;
                return { ...(worktree && { worktree }), sessions };
            });
        },
        async linkSession(planId: string, sessionId: string) {
            validateId(sessionId);
            await update(planId, (previous) => {
                const sessions = previous?.sessions ?? [];
                if (sessions.includes(sessionId)) return previous;
                return { ...previous, sessions: [...sessions, sessionId] };
            });
        },
        remove(planId: string) {
            return update(planId, () => undefined);
        },
    };
}
