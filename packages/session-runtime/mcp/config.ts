import { projects } from "@runwield/projects";
import { platform } from "node:process";
import { captureForegroundProcess } from "@runwield/resources/process";
import { type Stats } from "node:fs";
import { lstat as fsLstat, readFile as fsReadFile } from "node:fs/promises";
import { type JsonRecord, type JsonValue, parse as parseJsonc } from "@runwield/parsing/jsonc";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";

/** The preference layer that supplied a server or warning. */
export type McpSourceKind = "global" | "project" | "request";

/** A host-validated stdio definition supplied for the lifetime of one Session. */
export interface McpRequestServer {
    /** Case-sensitive name used for merging and passed to Pi for discovery. */
    name: string;
    /** Executable to launch on the owning machine. */
    command: string;
    /** Arguments in process order. */
    args: string[];
    /** Environment overrides for the child process. */
    env: Record<string, string>;
}

/** A server with its host-selected origin and optional SSH placement. */
export interface AdmittedMcpServer extends McpRequestServer {
    /** Preference layer that supplied this complete definition. */
    source: McpSourceKind;
    /** For managed SSH, which machine starts the process. */
    location?: "laptop" | "remote";
}

/** A redacted problem with a rejected config layer or definition. */
export interface McpWarning {
    /** Layer that was being read or merged. */
    source: McpSourceKind;
    /** The configuration file for local warnings, when applicable. */
    filePath?: string;
    /** Name of a request server skipped during merge, when applicable. */
    serverName?: string;
    /** The policy check or merge step that produced this warning. */
    stage: "file" | "permissions" | "parse" | "git" | "merge";
    /** Safe diagnostic text for the Session surface. */
    message: string;
}

interface ParsedServerEntry {
    disabled: boolean;
    definition?: McpRequestServer;
}

interface PersonalMcpConfig {
    servers: AdmittedMcpServer[];
    warnings: McpWarning[];
}

const MCP_FILE_NAME = "mcp.json";
const PROJECT_RELATIVE_MCP_PATH = ".wld/mcp.json";

function isJsonMap(value: JsonValue | undefined): value is JsonRecord {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOwnerOnlyMode(mode: number | null): boolean {
    // Windows node:fs exposes synthetic mode bits, unlike Deno's null mode.
    // The POSIX permission gate cannot infer Windows ACL access from those bits.
    if (platform === "win32" || mode === null) return true;
    return (mode & 0o077) === 0;
}

function warning(
    source: McpSourceKind,
    stage: McpWarning["stage"],
    message: string,
    filePath?: string,
    serverName?: string,
): McpWarning {
    return { source, stage, message, ...(filePath ? { filePath } : {}), ...(serverName ? { serverName } : {}) };
}

async function safeFileInfo(path: string): Promise<Stats | null> {
    try {
        const info = await fsLstat(path);
        return info;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

async function isSafeProjectMcpFile(
    projectRoot: string,
    filePath: string,
): Promise<{ ok: boolean; warning?: McpWarning }> {
    const info = await safeFileInfo(filePath);
    if (!info) return { ok: false };
    if (!info.isFile() || info.isSymbolicLink()) {
        return {
            ok: false,
            warning: warning("project", "file", "Project MCP configuration is not a regular file.", filePath),
        };
    }
    if (!isOwnerOnlyMode(info.mode)) {
        return {
            ok: false,
            warning: warning("project", "permissions", "Project MCP configuration must use mode 0600.", filePath),
        };
    }
    try {
        const index = await captureForegroundProcess("git", {
            cwd: projectRoot,
            args: ["ls-files", "--cached", "-z", "--", PROJECT_RELATIVE_MCP_PATH],
        });
        if (index.code !== 0) throw new Error("Git index unavailable");
        if (index.stdout.length) {
            return {
                ok: false,
                warning: warning(
                    "project",
                    "git",
                    "Project MCP configuration is tracked or staged; it was skipped.",
                    filePath,
                ),
            };
        }
        const ignored = await captureForegroundProcess("git", {
            cwd: projectRoot,
            args: ["check-ignore", "--no-index", "--", PROJECT_RELATIVE_MCP_PATH],
        });
        if (ignored.code === 0) return { ok: true };
        if (ignored.code === 1) {
            return {
                ok: false,
                warning: warning("project", "git", "Project MCP configuration must be ignored by Git.", filePath),
            };
        }
    } catch {
        // A failed Git query cannot prove the file is safe to load.
    }
    return {
        ok: false,
        warning: warning("project", "git", "Project MCP configuration could not be checked by Git.", filePath),
    };
}

function readStringArray(value: JsonValue | undefined, filePath: string, serverName: string, field: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw new Error(`${filePath} server ${serverName} field ${field} must be an array of strings`);
    }
    return value as string[];
}

function readEnv(value: JsonValue | undefined, filePath: string, serverName: string): Record<string, string> {
    if (value === undefined) return {};
    if (!isJsonMap(value)) throw new Error(`${filePath} server ${serverName} field env must be an object of strings`);
    const result: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (typeof entry !== "string") {
            throw new Error(`${filePath} server ${serverName} field env.${key} must be a string`);
        }
        result[key] = entry;
    }
    return result;
}

function parseServer(name: string, value: JsonValue, filePath: string): ParsedServerEntry {
    if (!isJsonMap(value)) throw new Error(`${filePath} server ${name} must be an object`);
    if (value.enabled === false) return { disabled: true };
    if (typeof value.command !== "string" || !value.command.trim()) {
        throw new Error(`${filePath} server ${name} field command must be a string`);
    }
    return {
        disabled: false,
        definition: {
            name,
            command: value.command,
            args: readStringArray(value.args, filePath, name, "args"),
            env: readEnv(value.env, filePath, name),
        },
    };
}

function safeConfigErrorMessage(path: string, error: Error | null): string {
    const message = error?.message || "MCP configuration could not be read.";
    if (message.startsWith(`${path} `)) return message;
    return `${path} could not be parsed.`;
}

async function readConfigFile(
    path: string,
    source: McpSourceKind,
): Promise<{ entries: Map<string, ParsedServerEntry>; warning?: McpWarning }> {
    const info = await safeFileInfo(path);
    if (!info) return { entries: new Map() };
    if (!info.isFile() || info.isSymbolicLink()) {
        return {
            entries: new Map(),
            warning: warning(source, "file", "MCP configuration is not a regular file.", path),
        };
    }
    if (!isOwnerOnlyMode(info.mode)) {
        return {
            entries: new Map(),
            warning: warning(source, "permissions", "MCP configuration must use mode 0600.", path),
        };
    }
    try {
        const text = await fsReadFile(path, "utf8");
        const parsed = parseJsonc(text);
        if (!isJsonMap(parsed)) throw new Error(`${path} must contain an object`);
        const servers = parsed.mcpServers;
        if (servers === undefined) return { entries: new Map() };
        if (!isJsonMap(servers)) throw new Error(`${path} field mcpServers must be an object`);
        const entries = new Map<string, ParsedServerEntry>();
        for (const [name, value] of Object.entries(servers)) entries.set(name, parseServer(name, value, path));
        return { entries };
    } catch (error) {
        const failure = error instanceof Error ? error : null;
        return { entries: new Map(), warning: warning(source, "parse", safeConfigErrorMessage(path, failure), path) };
    }
}

/** Resolve project policy at the primary checkout even when the Session runs in a linked worktree. */
export async function readProjectMcpConfig(cwd: string) {
    const primaryRoot = projects.checkout.primaryRoot(cwd);
    const filePath = join(primaryRoot, PROJECT_RELATIVE_MCP_PATH);
    const safety = await isSafeProjectMcpFile(primaryRoot, filePath);
    return safety.ok
        ? await readConfigFile(filePath, "project")
        : { entries: new Map<string, ParsedServerEntry>(), warning: safety.warning };
}

/** Load enabled personal definitions from the current machine's own account. */
export async function readPersonalMcpConfig(): Promise<PersonalMcpConfig> {
    const file = await readConfigFile(join(getHomeDir(), ".wld", MCP_FILE_NAME), "global");
    const servers: AdmittedMcpServer[] = [];
    for (const entry of file.entries.values()) {
        if (entry.definition && !entry.disabled) servers.push({ ...entry.definition, source: "global" });
    }
    return { servers, warnings: file.warning ? [file.warning] : [] };
}
