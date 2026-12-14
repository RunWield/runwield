import { readFile as fsReadFile } from "node:fs/promises";
import { join } from "node:path";
import { fileExists } from "@runwield/resources/fs";
import { getHomeDir } from "@runwield/resources/home";
import {
    assertPersonalResourcePath,
    personalAgentsRoot,
    personalGlobalRoot,
    PersonalResourcePathError,
    remotePersonalResourcesActive,
} from "@runwield/resources/personal";
import { getCustomSetting } from "@runwield/pi-ai/settings";

type GlobalInstructionSource = "home" | "external";
export interface LoadedAgentInstruction {
    path: string;
    source: GlobalInstructionSource | "local";
}
interface AgentInstruction<Source extends LoadedAgentInstruction["source"]> {
    text: string;
    path: string;
    source: Source;
}

interface GlobalAgentMdOptions {
    includeExternal?: boolean;
}

export function getGlobalAgentMdPaths(homeDir: string, options: GlobalAgentMdOptions = {}): string[] {
    if (!homeDir) return [];
    const includeExternal =
        options.includeExternal ?? getCustomSetting("enableExternalGlobalAgentsMd", "global") ?? true;
    const globalRoot = remotePersonalResourcesActive() ? personalGlobalRoot() : join(homeDir, ".wld");
    const agentsRoot = remotePersonalResourcesActive() ? personalAgentsRoot() : join(homeDir, ".agents");
    return [
        join(globalRoot, "RUNWIELD.md"),
        join(globalRoot, "AGENTS.md"),
        ...(includeExternal && agentsRoot ? [join(agentsRoot, "AGENTS.md")] : []),
    ];
}

export async function readGlobalAgentMd(homeDir: string, options: GlobalAgentMdOptions = {}): Promise<string> {
    return (await readGlobalInstructionFile(homeDir, options))?.text ?? "";
}

/**
 * Report which instruction files exist in the locations
 * `assembleNativeSystemPrompt` reads from. Used by the boot banner to show
 * the user what context was actually injected into the system prompt.
 */
export async function listLoadedAgentMdFiles(cwd?: string): Promise<LoadedAgentInstruction[]> {
    const results: LoadedAgentInstruction[] = [];

    const homeDir = getHomeDir();
    for (const homePath of getGlobalAgentMdPaths(homeDir)) {
        await assertPersonalResourcePath(homePath, "global instruction");
        if (await fileExists(homePath)) {
            const source =
                homePath === join(personalAgentsRoot() ?? join(homeDir, ".agents"), "AGENTS.md") ? "external" : "home";
            results.push({ path: homePath, source });
            break;
        }
    }

    if (cwd) {
        for (const projectPath of [join(cwd, "RUNWIELD.md"), join(cwd, "AGENTS.md")]) {
            if (await fileExists(projectPath)) {
                results.push({ path: projectPath, source: "local" });
                break;
            }
        }
    }

    return results;
}

export async function readProjectInstructionFile(cwd: string): Promise<AgentInstruction<"local"> | null> {
    for (const path of [join(cwd, "RUNWIELD.md"), join(cwd, "AGENTS.md")]) {
        try {
            return { text: await fsReadFile(path, "utf8"), path, source: "local" };
        } catch {
            // Try next candidate.
        }
    }
    return null;
}

export async function readGlobalInstructionFile(
    homeDir: string,
    options: GlobalAgentMdOptions = {},
): Promise<AgentInstruction<GlobalInstructionSource> | null> {
    for (const path of getGlobalAgentMdPaths(homeDir, options)) {
        try {
            await assertPersonalResourcePath(path, "global instruction");
            const source =
                path === join(personalAgentsRoot() ?? join(homeDir, ".agents"), "AGENTS.md") ? "external" : "home";
            return { text: await fsReadFile(path, "utf8"), path, source };
        } catch (error) {
            if (error instanceof PersonalResourcePathError) throw error;
            // Try next candidate.
        }
    }
    return null;
}
