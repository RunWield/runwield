import { projects } from "@runwield/projects";
import { createHash } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { USE_PROJECT_MEMORY } from "./memory-service.ts";
import {
    listProjectsFromDisk,
    remoteProjectRoot,
    getRunWieldSessionsBaseDir,
} from "@runwield/session-runtime/persistence/host";

import type { ResolvedRemoteTarget } from "./target.ts";

export interface RemoteMemoryIdentity {
    key: string;
    folder: string;
}

/** Preserve a saved sharing choice across equivalent SSH connections and worktree aliases. */
export function remoteMemoryIdentity(target: ResolvedRemoteTarget): RemoteMemoryIdentity {
    const root = remoteProjectRoot(target);
    const hostname = target.host.hostname.toLowerCase();
    const key = JSON.stringify([hostname, target.host.user, target.host.port, root]);
    const folder = root.split("/").filter(Boolean).at(-1) || "default";
    return { key, folder };
}

/** Ask only about saved local project folders, not similarly named Memory collections. */
export async function bindRemoteMemory(
    target: ResolvedRemoteTarget,
    verifyProject?: () => Promise<string | undefined>,
): Promise<string> {
    const identity = remoteMemoryIdentity(target);
    const directory = join(getHomeDir(), ".wld", "remote-memory-bindings");
    const hash = createHash("sha256").update(identity.key).digest("hex");
    const path = join(directory, `${hash}.json`);
    const legacyDefault = `${identity.folder}@${target.host.hostname.toLowerCase()}-${hash.slice(0, 16)}`;
    const read = async () => {
        const binding: { key: string; collection: string } = JSON.parse(await readFile(path, "utf8"));
        if (binding.key !== identity.key || typeof binding.collection !== "string" || !binding.collection) {
            throw new Error("Invalid saved remote Memory binding");
        }
        return binding.collection === legacyDefault ? USE_PROJECT_MEMORY : binding.collection;
    };
    try {
        return await read();
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const matches = [
        ...new Set(
            listProjectsFromDisk(getRunWieldSessionsBaseDir())
                .filter((project) => !project.remote)
                .map((project) => projects.primaryRoot(project.currentRoot))
                .filter((root) => basename(root) === identity.folder),
        ),
    ].sort();
    let collection = USE_PROJECT_MEMORY;
    const verifiedId = matches.length ? await verifyProject?.() : undefined;
    if (matches.length && (!verifiedId || !projects.byIdSync(verifiedId))) {
        const question =
            `Is ${target.host.user}@${target.host.hostname}:${remoteProjectRoot(target)} the same project?\n` +
            matches.map((root, index) => `${index + 1}. Yes: ${root}`).join("\n") +
            `\n0. No: use the remote Project's collection\nChoose 0–${matches.length}:`;
        const answer = globalThis.prompt(question);
        if (answer === null || !/^\d+$/.test(answer.trim())) throw new Error("Remote Memory choice canceled");
        const choice = Number(answer.trim());
        if (choice < 0 || choice > matches.length) throw new Error("Invalid remote Memory choice");
        if (choice) collection = (await projects.open(matches[choice - 1])).id;
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `${crypto.randomUUID()}.tmp`);
    try {
        const file = await open(temporary, "wx", 0o600);
        try {
            await file.writeFile(JSON.stringify({ key: identity.key, collection }));
            await file.sync();
        } finally {
            await file.close();
        }
        // Publish once: concurrent connections reuse the first complete answer.
        try {
            await link(temporary, path);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }
        const folder = await open(directory, "r");
        try {
            await folder.sync();
        } finally {
            await folder.close();
        }
        return await read();
    } finally {
        await unlink(temporary);
    }
}
