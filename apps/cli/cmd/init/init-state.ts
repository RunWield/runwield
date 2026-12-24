import { readFile as fsReadFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectId } from "@runwield/projects";
import { writeJsonAtomically } from "@runwield/resources/fs";
import { getCwd, getHomeDir } from "@runwield/resources/home";

interface ProjectInitState {
    initOffered: boolean;
    initDone: boolean;
    offeredAt: string | null;
    doneAt: string | null;
}

interface DirectoryWarningState {
    path?: string;
    snipMissingWarningCount?: number;
    snipMissingWarningLastShownAt?: string;
}

// Keep the existing directory hashes for Snip. Only Project keys supply Init decisions.
interface InitState {
    [key: `project:${string}`]: ProjectInitState | undefined;
    [key: string]: (DirectoryWarningState & Partial<ProjectInitState>) | undefined;
}

export class InitStateReadError extends Error {}

function getStatePath(): string {
    return join(getHomeDir(), ".wld", "init-state.json");
}

async function readState(): Promise<InitState> {
    const path = getStatePath();
    try {
        const parsed: InitState = JSON.parse(await fsReadFile(path, "utf8"));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
        return {};
    } catch (error) {
        if (error instanceof SyntaxError) return {};
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
        throw new InitStateReadError(`Could not read Init state at ${path}`, { cause: error });
    }
}

async function getDirectoryKey(directory: string): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(directory));
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function getProjectInitState(projectId: ProjectId | undefined): Promise<ProjectInitState | undefined> {
    if (!projectId) return undefined;
    return (await readState())[`project:${projectId}`];
}

export async function recordInitOffered(projectId: ProjectId): Promise<void> {
    const state = await readState();
    const key = `project:${projectId}` as const;
    const entry = state[key];
    if (entry?.initOffered && entry.offeredAt) return;
    state[key] = {
        initOffered: true,
        offeredAt: entry?.offeredAt ?? new Date().toISOString(),
        initDone: entry?.initDone ?? false,
        doneAt: entry?.doneAt ?? null,
    };
    writeJsonAtomically(getStatePath(), state);
}

export async function recordInitDone(projectId: ProjectId): Promise<void> {
    const state = await readState();
    const key = `project:${projectId}` as const;
    const now = new Date().toISOString();
    state[key] = {
        initOffered: true,
        offeredAt: state[key]?.offeredAt ?? now,
        initDone: true,
        doneAt: now,
    };
    writeJsonAtomically(getStatePath(), state);
}

export async function isInitDone(projectId: ProjectId | undefined): Promise<boolean> {
    return (await getProjectInitState(projectId))?.initDone === true;
}

export async function isInitOffered(projectId: ProjectId | undefined): Promise<boolean> {
    const entry = await getProjectInitState(projectId);
    return entry?.initOffered === true || entry?.initDone === true;
}

export async function shouldShowSnipMissingWarning(limit = 3): Promise<boolean> {
    const key = await getDirectoryKey(getCwd());
    return ((await readState())[key]?.snipMissingWarningCount ?? 0) < limit;
}

export async function recordSnipMissingWarningShown(): Promise<void> {
    const directory = getCwd();
    const key = await getDirectoryKey(directory);
    const state = await readState();
    const entry = state[key];
    state[key] = {
        ...entry,
        path: directory,
        snipMissingWarningCount: (entry?.snipMissingWarningCount ?? 0) + 1,
        snipMissingWarningLastShownAt: new Date().toISOString(),
    };
    writeJsonAtomically(getStatePath(), state);
}
