import { directory } from "./directory.ts";
export type { DirectoryInspection } from "./directory.ts";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    linkSync,
    mkdirSync,
    unlinkSync,
    readFileSync,
    readdirSync,
    realpathSync,
    statSync,
    type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { env } from "node:process";
import { syncParentDirectory, writeJsonAtomically, replaceTextAtomically } from "@runwield/resources/fs";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import {
    assertPersonalResourcePathSync,
    mountedPersonalPlanRoot,
    personalGlobalRoot,
    remotePersonalResourcesActive,
    remoteProjectOwner,
    shellPlanStoreConfigured,
} from "@runwield/resources/personal";

export type ProjectId = string;

export interface Project {
    id: ProjectId;
    root: string;
    path: string;
    gitUri?: string;
}

export interface OpenProjectOptions {
    /** Select a matching Project ID or use "new" to create a separate Project. */
    choice?: string;
    expectedMatches?: readonly ProjectId[];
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
    id: ProjectId;
}

interface SavedProject extends ProjectIdentity {
    root: string;
    gitUri?: string;
}

interface ProjectFolder {
    root: string;
    checkoutRoot?: string;
    git?: true;
    identity?: ProjectIdentity;
    gitUri?: string;
}

export interface ProjectFolderIdentity {
    id?: ProjectId;
    root: string;
    checkoutRoot: string;
    gitUri?: string;
}

class InvalidProjectIdentityError extends Error {
    constructor(path: string) {
        super(`Invalid Project identity in "${path}".`);
    }
}

const identityFile = "project.json";
const defaultGitPorts: Record<string, string> = { "ssh:": "22", "git:": "9418" };

export function isProjectId(id: string | null | undefined): id is ProjectId {
    return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id);
}

export function parseProjectId(id: string | null | undefined): ProjectId | undefined {
    return isProjectId(id) ? id : undefined;
}

function hasCode(error: Error, code: string) {
    return "code" in error && error.code === code;
}

function savedProjectsPath() {
    const owner = shellPlanStoreConfigured() ? remoteProjectOwner() : undefined;
    const root = (owner && mountedPersonalPlanRoot(owner)) ?? personalGlobalRoot();
    if (!isAbsolute(root)) throw new Error("home_unavailable: Set HOME to use saved Projects.");
    if (remotePersonalResourcesActive()) assertPersonalResourcePathSync(root, "Project store");
    return join(root, "projects");
}

function checkoutIdentityPath(root: string) {
    return join(root, ".wld", identityFile);
}

function readIdentity(path: string) {
    let text;
    try {
        text = readFileSync(path, "utf8");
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
    if (!identity || !isProjectId(identity.id)) throw new InvalidProjectIdentityError(path);
    return { ...identity, id: identity.id };
}

function readSavedProject(projectsPath: string, id: string): Project | undefined {
    if (!parseProjectId(id)) throw new Error(`Invalid Project ID "${id}".`);
    const path = join(projectsPath, id);
    const file = join(path, identityFile);
    const identity = readIdentity(file);
    if (!identity) return undefined;
    const { root, gitUri } = identity;
    if (
        identity.id !== id ||
        typeof root !== "string" ||
        (!isAbsolute(root) && !win32.isAbsolute(root)) ||
        (gitUri !== undefined && (typeof gitUri !== "string" || !/^https:\/\/[^@/?#\s]+\/[^?#\s]+$/.test(gitUri)))
    )
        throw new InvalidProjectIdentityError(file);
    return { id, root, path, ...(gitUri && { gitUri }) };
}

function git(root: string, args: string[]) {
    return execFileSync("git", ["-C", root, ...args], {
        env: { ...env, LC_ALL: "C" },
        windowsHide: true,
        encoding: "utf8",
        stdio: "pipe",
    });
}

function safeStatSync(path: string): Stats | undefined {
    try {
        return statSync(path);
    } catch (error) {
        if (error instanceof Error && (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR"))) return undefined;
        throw error;
    }
}

function safeReadTextSync(path: string): string | undefined {
    try {
        return readFileSync(path, "utf8");
    } catch (error) {
        if (
            error instanceof Error &&
            (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR") || hasCode(error, "EISDIR"))
        )
            return undefined;
        throw error;
    }
}

function isStandardNonBareConfig(gitDir: string): boolean {
    const text = safeReadTextSync(join(gitDir, "config"));
    if (text === undefined) return false;
    if (/^\s*bare\s*=\s*true\b/im.test(text) || /^\s*worktree\s*=/im.test(text) || /^\s*\[include/im.test(text)) {
        return false;
    }
    return true;
}

function resolveGitRootsFast(folder: string): { root: string; checkoutRoot: string } | null | undefined {
    if (env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_CEILING_DIRECTORIES || env.GIT_INDEX_FILE || env.GIT_COMMON_DIR) {
        return undefined;
    }
    for (let current = folder; ; current = dirname(current)) {
        const dotGit = join(current, ".git");
        const dotGitStat = safeStatSync(dotGit);
        if (dotGitStat?.isDirectory()) {
            if (
                safeStatSync(join(dotGit, "HEAD"))?.isFile() &&
                !safeStatSync(join(dotGit, "commondir")) &&
                isStandardNonBareConfig(dotGit)
            ) {
                const root = realpathSync(current);
                return { root, checkoutRoot: root };
            }
            return undefined;
        }
        if (dotGitStat?.isFile()) {
            const dotGitText = safeReadTextSync(dotGit);
            const match = dotGitText?.match(/^gitdir:\s*(.+?)\r?\n?$/);
            if (!match) return undefined;
            const gitDir = resolve(current, match[1].trim());
            const commonDirText = safeReadTextSync(join(gitDir, "commondir"));
            if (commonDirText !== undefined) {
                const commonDir = safeStatSync(resolve(gitDir, commonDirText.trim()))
                    ? realpathSync(resolve(gitDir, commonDirText.trim()))
                    : undefined;
                if (
                    commonDir &&
                    basename(commonDir) === ".git" &&
                    safeStatSync(commonDir)?.isDirectory() &&
                    safeStatSync(join(commonDir, "HEAD"))?.isFile() &&
                    isStandardNonBareConfig(commonDir)
                ) {
                    return { root: realpathSync(dirname(commonDir)), checkoutRoot: realpathSync(current) };
                }
            }
            return undefined;
        }
        if (dotGitStat) return undefined;
        if (safeStatSync(join(current, "HEAD"))?.isFile() && safeStatSync(join(current, "objects"))?.isDirectory()) {
            return undefined;
        }
        if (dirname(current) === current) return null;
    }
}

function gitRoot(folder: string) {
    try {
        // Git lists the main worktree first, even when invoked from a linked worktree.
        const [main] = git(folder, ["worktree", "list", "--porcelain", "-z"]).split("\0", 1);
        if (!main?.startsWith("worktree ")) throw new Error("Git did not report a Project folder.");
        return realpathSync(main.slice("worktree ".length));
    } catch (error) {
        if (
            error instanceof Error &&
            (hasCode(error, "ENOENT") || ("stderr" in error && String(error.stderr).includes("not a git repository")))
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

function readGitUriFast(root: string): string | null | undefined {
    if (
        env.GIT_CONFIG_GLOBAL ||
        env.GIT_CONFIG_SYSTEM ||
        env.GIT_CONFIG_COUNT ||
        env.GIT_CONFIG_NOSYSTEM ||
        env.GIT_DIR
    ) {
        return undefined;
    }
    const home = getHomeDir();
    const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");
    for (const globalPath of [join(home, ".gitconfig"), join(xdgConfig, "git", "config"), "/etc/gitconfig"]) {
        const globalText = safeReadTextSync(globalPath);
        if (globalText !== undefined && (/insteadof/i.test(globalText) || /\[include/i.test(globalText))) {
            return undefined;
        }
    }
    const configText = safeReadTextSync(join(root, ".git", "config"));
    if (configText === undefined || /insteadof/i.test(configText) || /\[include/i.test(configText)) {
        return undefined;
    }
    const remotes = new Map<string, string>();
    const remoteSections = new Set<string>();
    let currentRemote: string | undefined;
    for (const line of configText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
        if (trimmed.startsWith("[")) {
            if (/^\[remote\b/i.test(trimmed)) {
                const match = trimmed.match(/^\[remote\s+"([^"\\]+)"\]$/);
                if (!match) return undefined;
                currentRemote = match[1];
                remoteSections.add(currentRemote);
            } else {
                currentRemote = undefined;
            }
            continue;
        }
        if (currentRemote !== undefined) {
            const urlMatch = trimmed.match(/^url\s*=\s*(.+)$/i);
            if (urlMatch) {
                const raw = urlMatch[1].trim();
                if (!raw || raw.includes('"') || raw.includes("\\") || raw.includes("#") || raw.includes(";")) {
                    return undefined;
                }
                if (remotes.has(currentRemote)) return undefined;
                remotes.set(currentRemote, raw);
            }
        }
    }
    if (remoteSections.size !== remotes.size) return undefined;
    const selected = remotes.get("origin") ?? (remotes.size === 1 ? remotes.values().next().value : undefined);
    return selected ? (normalizeGitUri(selected) ?? null) : null;
}

function gitUri(root: string) {
    const fast = readGitUriFast(root);
    if (fast !== undefined) return fast ?? undefined;
    const remotes = git(root, ["remote"]).trim().split("\n");
    const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
    if (remote) return normalizeGitUri(git(root, ["remote", "get-url", "--", remote]).trim());
    return undefined;
}

function projectFolder(folder: string, readRemote = true): ProjectFolder {
    const absolute = realpathSync(resolve(getCwd(), folder));
    if (!statSync(absolute).isDirectory()) throw new Error(`Project folder "${absolute}" is not a directory.`);
    const fast = resolveGitRootsFast(absolute);
    const root = fast === undefined ? gitRoot(absolute) : fast?.root;
    if (root) {
        return {
            root,
            ...(fast?.checkoutRoot ? { checkoutRoot: fast.checkoutRoot } : {}),
            git: true,
            identity: readIdentity(checkoutIdentityPath(root)),
            gitUri: readRemote ? gitUri(root) : undefined,
        };
    }
    for (let current = absolute; ; current = dirname(current)) {
        const identity = readIdentity(checkoutIdentityPath(current));
        if (identity) {
            // Opening home or a system folder explicitly must not absorb unrelated subfolders.
            if (current !== absolute && directory.inspect(current).classified) return { root: absolute };
            return { root: current, identity };
        }
        if (dirname(current) === current) return { root: absolute };
    }
}

function list(projectsPath = savedProjectsPath()) {
    let directories;
    try {
        directories = readdirSync(projectsPath, { withFileTypes: true });
    } catch (error) {
        if (error instanceof Error && hasCode(error, "ENOENT")) return [];
        throw error;
    }

    const matches: Project[] = [];
    for (const directory of directories) {
        if (!directory.isDirectory() || !parseProjectId(directory.name)) continue;
        try {
            const project = readSavedProject(projectsPath, directory.name);
            if (project) matches.push(project);
        } catch (error) {
            if (!(error instanceof InvalidProjectIdentityError)) throw error;
        }
    }
    return matches.sort((left, right) => left.id.localeCompare(right.id));
}

function findMatches(projectsPath: string, { root, gitUri }: ProjectFolder) {
    return list(projectsPath).filter((project) => (gitUri ? project.gitUri === gitUri : project.root === root));
}

function writeMarker(file: string, marker: ProjectIdentity) {
    replaceTextAtomically(file, JSON.stringify(marker, null, 2) + "\n", 0o600);
}

function publishIdentity(file: string, id: ProjectId) {
    mkdirSync(dirname(file), { recursive: true });
    const candidate = file + "." + randomUUID();
    writeMarker(candidate, { id });
    try {
        linkSync(candidate, file);
        syncParentDirectory(file);
    } finally {
        unlinkSync(candidate);
    }
}

function identifyProject(projectsPath: string, folder: ProjectFolder, options: OpenProjectOptions): ProjectIdentity {
    const candidates = findMatches(projectsPath, folder);
    const file = checkoutIdentityPath(folder.root);
    const concurrent = readIdentity(file);
    if (concurrent) return confirmIdentityChoice(concurrent, options);

    if (
        options.expectedMatches &&
        (options.expectedMatches.length !== candidates.length ||
            candidates.some(({ id }) => !options.expectedMatches?.includes(id)))
    ) {
        throw new ProjectChoiceRequiredError(folder.root, candidates);
    }

    const match = candidates.length === 1 ? candidates[0] : candidates.find(({ id }) => id === options.choice);
    if (candidates.length > 1 && !match && options.choice !== "new")
        throw new ProjectChoiceRequiredError(folder.root, candidates);
    const id = match?.id ?? randomUUID();
    return confirmIdentityChoice(claimIdentity(file, id), options);
}

function confirmIdentityChoice(identity: ProjectIdentity, { choice, expectedMatches }: OpenProjectOptions) {
    if (
        expectedMatches &&
        choice &&
        (choice === "new" ? expectedMatches.includes(identity.id) : choice !== identity.id)
    )
        throw new Error("The folder already has a different Project identity.");
    return identity;
}

function claimIdentity(file: string, id: ProjectId): ProjectIdentity {
    try {
        publishIdentity(file, id);
    } catch (error) {
        if (error instanceof Error && hasCode(error, "EEXIST")) {
            const winner = readIdentity(file);
            if (winner) return winner;
        }
        throw error;
    }
    return { id };
}

function openSync(folder: string, options: OpenProjectOptions = {}): Project {
    const projectsPath = savedProjectsPath();
    const context = projectFolder(folder);
    const identity = context.identity
        ? confirmIdentityChoice(context.identity, options)
        : identifyProject(projectsPath, context, options);
    return saveProject(projectsPath, context, identity);
}

function saveProject(projectsPath: string, context: ProjectFolder, identity: ProjectIdentity): Project {
    const saved = readSavedProject(projectsPath, identity.id);
    const keepSavedLocation = remotePersonalResourcesActive() || shellPlanStoreConfigured();
    const root = (keepSavedLocation ? saved?.root : undefined) ?? context.root;
    const savedGitUri = keepSavedLocation ? saved?.gitUri : undefined;
    const gitUri = savedGitUri ?? context.gitUri ?? saved?.gitUri;
    const record: SavedProject = { id: identity.id, root, ...(gitUri && { gitUri }) };
    const path = join(projectsPath, record.id);
    if (saved?.root !== root || saved.gitUri !== gitUri) writeJsonAtomically(join(path, identityFile), record);
    if ("gitUri" in identity) {
        const { gitUri: _legacyUri, ...marker } = identity;
        writeMarker(checkoutIdentityPath(context.root), marker);
    }
    return { ...record, root: context.root, path };
}

/** Explicitly link an existing Project to a replacement checkout. */
function relinkSync(id: ProjectId, folder: string): Project {
    const projectsPath = savedProjectsPath();
    const saved = readSavedProject(projectsPath, id);
    if (!saved) throw new Error(`Saved Project "${id}" was not found.`);
    const context = projectFolder(folder);
    let identity = context.identity;
    if (!identity) {
        if (
            context.gitUri !== saved.gitUri ||
            findMatches(projectsPath, context).some((match) => !context.gitUri && match.id !== id)
        ) {
            throw new Error("The replacement folder belongs to a different Project.");
        }
        identity = claimIdentity(checkoutIdentityPath(context.root), id);
    }
    if (identity.id !== id) throw new Error("The replacement folder belongs to a different Project.");
    return saveProject(projectsPath, context, identity);
}

function byIdSync(id: string) {
    return readSavedProject(savedProjectsPath(), id);
}

/** Read the checkout marker and Git URI without consulting or changing the saved Project. */
function identify(folder: string): ProjectFolderIdentity {
    const context = projectFolder(folder);
    const checkoutRoot = context.git
        ? (context.checkoutRoot ?? realpathSync(git(folder, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "")))
        : context.root;
    return { id: context.identity?.id, root: context.root, checkoutRoot, gitUri: context.gitUri };
}

/** Look up an existing Project without creating a marker or rebinding the saved folder. */
function inspect(folder: string): Project | undefined {
    const context = projectFolder(folder, false);
    if (context.identity) {
        const saved = byIdSync(context.identity.id);
        return saved && { ...saved, root: context.root };
    }
    const withRemote = context.git ? { ...context, gitUri: gitUri(context.root) } : context;
    const matches = findMatches(savedProjectsPath(), withRemote);
    if (matches.length > 1) throw new ProjectChoiceRequiredError(withRemote.root, matches);
    const saved = matches[0];
    return saved && { ...saved, root: withRemote.root };
}

function primaryRoot(folder: string) {
    const entered = resolve(getCwd(), folder);
    try {
        return projectFolder(entered, false).root;
    } catch (error) {
        if (error instanceof Error && hasCode(error, "ENOENT")) return entered;
        throw error;
    }
}

export const projects = {
    directory,
    primaryRoot,
    identify,
    inspect,
    openSync,
    relinkSync,
    byIdSync,
    list: () => list(),
    open(folder: string, options?: OpenProjectOptions) {
        return Promise.resolve().then(() => openSync(folder, options));
    },
    byId(id: string) {
        return Promise.resolve().then(() => byIdSync(id));
    },
};

export {
    openRegistry,
    planningCheckoutBranch,
    planningCheckoutWorktree,
    type PlanningCheckout,
    type Registration,
} from "./registry.ts";
export { planWorkspace } from "./workspace.ts";
export { projectGit, isSameFilesystemPath, type NewPlanningCheckout, type PlanningCheckoutTree } from "./git.ts";
export {
    getWorktreeReviewDiff,
    readWorktreeReviewBaseFile,
    getReviewDiff,
    reviewCheckoutParent,
    removeCleanWorktree,
    WorktreeReviewComparisonError,
    WorktreeReviewTargetError,
    captureReviewCandidate,
    captureWorktreeReview,
    captureWorktreeTree,
    withWorktreeIndex,
    diffTrees,
    isReviewTreePath,
    readReviewBlob,
    readReviewWorktreeStatus,
    type CodeReviewStatus,
    type InheritedReviewChange,
    type ReviewSnapshot,
    type ReviewTrees,
} from "./review-git.ts";
export { reviewPatchEntries } from "./review-patch.ts";
