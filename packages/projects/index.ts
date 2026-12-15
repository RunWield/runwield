import { directory } from "./directory.ts";
export type { DirectoryInspection } from "./directory.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { env } from "node:process";
import { promisify } from "node:util";
import { atomicWriteTextFileIfAbsent, writeJsonAtomically } from "@runwield/resources/fs";
import { getCwd } from "@runwield/resources/home";
import { personalGlobalRoot } from "@runwield/resources/personal";

export interface Project {
    id: string;
    root: string;
    path: string;
    gitUri?: string;
}

export interface OpenProjectOptions {
    /** Select a matching Project ID or use "new" to create a separate Project. */
    choice?: string;
}

export class ProjectChoiceRequiredError extends Error {
    constructor(
        readonly root: string,
        readonly candidates: readonly Project[],
    ) {
        super(`Choose a saved Project or create a new one for "${root}".`);
        this.name = "ProjectChoiceRequiredError";
    }
}

interface ProjectIdentity {
    id: string;
    gitUri?: string;
}

interface SavedProject extends ProjectIdentity {
    root: string;
}

interface ProjectFolder {
    root: string;
    identity?: ProjectIdentity;
    gitUri?: string;
}

class InvalidProjectIdentityError extends Error {
    constructor(path: string) {
        super(`Invalid Project identity in "${path}".`);
    }
}

const gitExec = promisify(execFile);
const identityFile = "project.json";
const defaultGitPorts: Record<string, string> = { "ssh:": "22", "git:": "9418" };

function validId(id: string) {
    return /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id);
}

function hasCode(error: Error, code: string) {
    return "code" in error && error.code === code;
}

function savedProjectsPath() {
    return join(personalGlobalRoot(), "projects");
}

function checkoutIdentityPath(root: string) {
    return join(root, ".wld", identityFile);
}

async function readIdentity(path: string) {
    let text;
    try {
        text = await readFile(path, "utf8");
    } catch (error) {
        if (error instanceof Error && hasCode(error, "ENOENT")) return undefined;
        throw error;
    }

    let identity: Partial<SavedProject> | null;
    try {
        identity = JSON.parse(text);
    } catch {
        throw new InvalidProjectIdentityError(path);
    }
    if (
        !identity ||
        typeof identity.id !== "string" ||
        !validId(identity.id) ||
        (identity.gitUri !== undefined &&
            (typeof identity.gitUri !== "string" || !/^https:\/\/[^@/?#\s]+\/[^?#\s]+$/.test(identity.gitUri)))
    )
        throw new InvalidProjectIdentityError(path);
    return { id: identity.id, gitUri: identity.gitUri, root: identity.root };
}

async function readSavedProject(projectsPath: string, id: string): Promise<Project | undefined> {
    if (!validId(id)) throw new Error(`Invalid Project ID "${id}".`);
    const path = join(projectsPath, id);
    const file = join(path, identityFile);
    const identity = await readIdentity(file);
    if (!identity) return undefined;
    const { root, gitUri } = identity;
    if (identity.id !== id || typeof root !== "string" || (!isAbsolute(root) && !win32.isAbsolute(root)))
        throw new InvalidProjectIdentityError(file);
    return { id, root, path, ...(gitUri && { gitUri }) };
}

async function git(root: string, args: string[]) {
    const { stdout } = await gitExec("git", ["-C", root, ...args], {
        env: { ...env, LC_ALL: "C" },
        windowsHide: true,
    });
    return stdout;
}

async function gitRoot(folder: string) {
    try {
        // Git lists the main worktree first, even when invoked from a linked worktree.
        const [main] = (await git(folder, ["worktree", "list", "--porcelain", "-z"])).split("\0", 1);
        if (!main?.startsWith("worktree ")) throw new Error("Git did not report a Project folder.");
        return await realpath(main.slice("worktree ".length));
    } catch (error) {
        if (
            error instanceof Error &&
            (hasCode(error, "ENOENT") ||
                ("stderr" in error &&
                    typeof error.stderr === "string" &&
                    error.stderr.includes("not a git repository")))
        )
            return undefined;
        throw error;
    }
}

function normalizeGitUri(remote: string) {
    const scp = /^(?:[^@/\s]+@)?(\[[^\]]+\]|[^:/\\@\s]+):([^\\]+)$/.exec(remote);
    const url = URL.parse(
        !remote.includes("://") && scp && !/^[a-z]:[/\\]/i.test(remote)
            ? `ssh://${scp[1]}/${scp[2]?.replace(/^\/+/, "")}`
            : remote,
    );
    if (!url?.hostname || !["http:", "https:", "ssh:", "git:"].includes(url.protocol)) return undefined;
    const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
    if (!path || path === "/") return undefined;
    const port = url.port === defaultGitPorts[url.protocol] ? "" : url.port;
    return `https://${url.hostname.toLowerCase()}${port ? `:${port}` : ""}${path}`;
}

async function gitUri(root: string) {
    const remotes = (await git(root, ["remote"])).trim().split("\n");
    const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
    if (remote) return normalizeGitUri((await git(root, ["remote", "get-url", "--", remote])).trim());
    return undefined;
}

async function projectFolder(folder: string): Promise<ProjectFolder> {
    const absolute = await realpath(resolve(getCwd(), folder));
    if (!(await stat(absolute)).isDirectory()) throw new Error(`Project folder "${absolute}" is not a directory.`);
    const root = await gitRoot(absolute);
    if (root) {
        const [identity, uri] = await Promise.all([readIdentity(checkoutIdentityPath(root)), gitUri(root)]);
        return { root, identity, gitUri: uri };
    }
    for (let current = absolute; ; current = dirname(current)) {
        const identity = await readIdentity(checkoutIdentityPath(current));
        if (identity) return { root: current, identity };
        if (dirname(current) === current) return { root: absolute };
    }
}

async function findMatches(projectsPath: string, { root, gitUri }: ProjectFolder) {
    let directories;
    try {
        directories = await readdir(projectsPath, { withFileTypes: true });
    } catch (error) {
        if (error instanceof Error && hasCode(error, "ENOENT")) return [];
        throw error;
    }

    const matches: Project[] = [];
    for (const directory of directories) {
        if (!directory.isDirectory() || !validId(directory.name)) continue;
        try {
            const project = await readSavedProject(projectsPath, directory.name);
            if (project && (gitUri ? project.gitUri === gitUri : project.root === root)) matches.push(project);
        } catch (error) {
            if (!(error instanceof InvalidProjectIdentityError)) throw error;
        }
    }
    return matches.sort((left, right) => left.id.localeCompare(right.id));
}

async function identifyProject(
    projectsPath: string,
    folder: ProjectFolder,
    options: OpenProjectOptions,
): Promise<ProjectIdentity> {
    const candidates = await findMatches(projectsPath, folder);
    const file = checkoutIdentityPath(folder.root);
    const concurrent = await readIdentity(file);
    if (concurrent) return concurrent;

    const match = candidates.length === 1 ? candidates[0] : candidates.find(({ id }) => id === options.choice);
    if (candidates.length > 1 && !match && options.choice !== "new")
        throw new ProjectChoiceRequiredError(folder.root, candidates);
    const id = match?.id ?? randomUUID();
    const gitUri = folder.gitUri ?? match?.gitUri;
    const identity = { id, ...(gitUri && { gitUri }) };
    try {
        await atomicWriteTextFileIfAbsent(file, `${JSON.stringify(identity, null, 2)}\n`);
    } catch (error) {
        if (error instanceof Error && hasCode(error, "EEXIST")) {
            const winner = await readIdentity(file);
            if (winner) return winner;
        }
        throw error;
    }
    return identity;
}

async function open(folder: string, options: OpenProjectOptions = {}): Promise<Project> {
    const projectsPath = savedProjectsPath();
    const context = await projectFolder(folder);
    const identity = context.identity ?? (await identifyProject(projectsPath, context, options));
    const saved = await readSavedProject(projectsPath, identity.id);
    const root = context.root;
    const gitUri = context.gitUri ?? saved?.gitUri ?? identity.gitUri;
    const record: SavedProject = { id: identity.id, root, ...(gitUri && { gitUri }) };
    const path = join(projectsPath, record.id);
    if (saved?.root !== root || saved.gitUri !== gitUri) writeJsonAtomically(join(path, identityFile), record);
    return { ...record, path };
}

export const projects = {
    directory,
    async primaryRoot(folder: string) {
        return (await projectFolder(folder)).root;
    },
    open,
    /** Read the saved Project even if its checkout has moved or is unavailable. */
    byId(id: string): Promise<Project | undefined> {
        return readSavedProject(savedProjectsPath(), id);
    },
};

export { openRegistry, type Registration } from "./registry.ts";
export { planWorkspace } from "./workspace.ts";
