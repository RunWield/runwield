import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { join } from "node:path";
import { getCustomSetting } from "@runwield/pi-ai/settings";
import type { ProjectId } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { isInitDone } from "./init-state.ts";

export const INIT_DOMAIN_LANGUAGE_PATH = "docs/domain-language.md";

export async function hasProjectInitArtifact(projectRoot = getCwd()): Promise<boolean> {
    try {
        const path = join(projectRoot, INIT_DOMAIN_LANGUAGE_PATH);
        const info = await fsStat(path);
        if (!info.isFile()) return false;
        return (await fsReadFile(path, "utf8")).trim().length > 0;
    } catch {
        return false;
    }
}

export async function isProjectInitComplete(projectId: ProjectId | undefined, primaryRoot: string): Promise<boolean> {
    return (
        (await isInitDone(projectId)) &&
        (await hasProjectInitArtifact(primaryRoot)) &&
        typeof getCustomSetting("worktree_setup_command", "project", primaryRoot) === "string"
    );
}

export async function requireProjectInitArtifact(projectRoot = getCwd()): Promise<void> {
    if (await hasProjectInitArtifact(projectRoot)) return;
    throw new Error(
        `Init agent finished without creating ${INIT_DOMAIN_LANGUAGE_PATH}. ` +
            "Initialization was not marked complete; run /init to retry.",
    );
}
