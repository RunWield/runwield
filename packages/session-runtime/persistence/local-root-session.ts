/**
 * @module session-runtime/persistence/local-root-session
 * Root interactive Session lifecycle helpers.
 */

import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { sessionStoragePath, sessionTranscriptStoragePath } from "@runwield/session-files";
import type {
    FileEntry,
    SessionEntry,
    SessionHeader,
    SessionInfo,
    SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@runwield/parsing/jsonc";
import type {
    CatalogDiagnostic,
    CatalogedSession,
    FileSessionProject,
    LocalFileSessionStore,
} from "./file-session-store-types.ts";
import type { FileSessionManifest } from "./file-session-store-types.ts";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { open, readdir, realpath, stat as fsStat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep as SEPARATOR } from "node:path";
import {
    ensureProject,
    isCatalogedPlanningTranscript,
    listManifests,
    projectSessionDirectory,
    readStoredProject,
    sessionProjectMatches,
    writeTextAtomically,
} from "./file-session-storage.ts";
import { readLineage } from "./file-session-lineage.ts";
import { requireLocalSessionStorage } from "./local-storage-guard.ts";
import {
    decodeSessionTranscript,
    serializeSessionManagerTranscript,
    serializeSessionTranscript,
    type SessionTranscriptSource,
} from "./session-jsonl.ts";

export type RootSessionStartMode = "new" | "continue";

export type PersistedRootSessionInfo = Pick<SessionInfo, "id" | "path" | "cwd"> &
    Partial<Pick<SessionInfo, "messageCount" | "firstMessage" | "name">> & {
        modified?: Date | string | number;
    };

export interface ResolvePersistedRootSessionOptions {
    cwd: string;
    sessionId: string;
    sessionPath?: string;
    sessionDir?: string;
    managedProjectRoot?: string;
    managedSegmentCwd?: string;
}

export interface ResolvedPersistedRootSession {
    cwd: string;
    sessionDir: string;
    sessionId: string;
    sessionPath: string;
    info: PersistedRootSessionInfo | null;
}

export interface OpenedPersistedRootSession {
    sessionManager: SessionManager;
    resolved: ResolvedPersistedRootSession;
}

export interface ClassifyRootSessionLocatorOptions {
    cwd: string;
    sessionId?: string;
    sessionPath?: string;
    ownerCoordinationStore?: RootSessionCatalogStore | null;
    allowCatalog?: boolean;
}

export interface RootSessionCatalogStore extends Pick<
    LocalFileSessionStore,
    | "path"
    | "listSessionProjects"
    | "listProjectRootEvidence"
    | "requireSessionProjectRoot"
    | "findSessionByLocator"
    | "listSessionTranscriptSegments"
    | "ensureSessionCatalogRecord"
> {
    /** Workspace also exposes its separate owner database path. */
    sessionStorageDirectory?: string;
}

export interface RootSessionProjectLocator {
    projectId: string;
    cwd: string;
}

export interface RootSessionLocatorClassification {
    kind: "uncataloged" | "managed" | "blocked";
    reason?: string;
    session?: CatalogedSession;
    project?: RootSessionProjectLocator;
    locator?: CatalogSafeRootSessionLocator;
}

export interface CatalogSafeRootSessionLocator {
    cwd: string;
    sessionDir: string;
    sessionPath: string;
    piSessionId: string;
    headerCwd: string;
    headerVersion: number | null;
    headerTimestamp: string | null;
    modified: Date | null;
}

export type CatalogSafeLocatorDiagnostic = CatalogDiagnostic;
export type CatalogSafeRootSessionCandidate = Pick<CatalogSafeRootSessionLocator, "sessionPath" | "modified">;

export interface CatalogSafeLocatorOptions {
    sessionDir?: string;
    maxHeaderBytes?: number;
}

export interface ReadCatalogSafeLocatorOptions extends CatalogSafeLocatorOptions {
    cwd: string;
    sessionPath: string;
}

export interface ListCatalogSafeLocatorsOptions extends CatalogSafeLocatorOptions {
    recentLimit?: number;
}

export interface CatalogSafeLocatorList {
    locators: CatalogSafeRootSessionLocator[];
    diagnostics: CatalogSafeLocatorDiagnostic[];
}

export interface RootSessionBranchReader<Entry> {
    getBranch?: () => Entry[];
    getEntries?: () => Entry[];
}

type RootSessionHeaderFields = Pick<SessionHeader, "type" | "id" | "cwd" | "timestamp" | "version">;
type RawRootSessionHeader = Partial<Record<keyof RootSessionHeaderFields, JsonValue>>;
export interface CreatedSessionTranscriptSource extends SessionTranscriptSource {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
}

/**
 * Resolve the root RunWield sessions base directory.
 */
export function getRunWieldSessionsBaseDir(executionAccountHome?: string) {
    requireLocalSessionStorage();
    const home = executionAccountHome ?? getHomeDir();
    return join(home || "~", ".wld", "sessions");
}

function canonicalizeCwd(cwd: string) {
    let canonicalCwd = resolve(cwd);
    try {
        canonicalCwd = realpathSync.native(canonicalCwd);
    } catch {
        // A not-yet-created cwd still gets a stable absolute locator.
    }
    return canonicalCwd;
}

function existingProject(cwd: string) {
    try {
        return projects.inspect(cwd);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
}

/**
 * Resolve RunWield root session directory for a cwd.
 */
export function getRunWieldSessionDir(cwd: string) {
    requireLocalSessionStorage();
    return projectSessionDirectory(projects.openSync(cwd));
}

/**
 * Resolve the image-artifact directory for a persisted root session.
 */
export function getRunWieldSessionImageDir(cwd: string, sessionId: string) {
    return join(getRunWieldSessionDir(cwd), `${sessionId}_images`);
}

/**
 * Resolve the memory-backup artifact directory for a persisted root session.
 */
export function getRunWieldSessionMemoryBackupDir(cwd: string, sessionId: string) {
    return join(getRunWieldSessionDir(cwd), `${sessionId}_memory-backups`);
}

/**
 * Ensure a directory exists.
 */
function ensureDir(dir: string) {
    mkdirSync(dir, { recursive: true });
}

/**
 * Create or continue the persisted root session manager.
 * @param directory Laptop-owned remote Project directory.
 */
export async function createRootSessionManager(
    mode: RootSessionStartMode,
    cwd: string,
    directory?: string,
): Promise<SessionManager> {
    requireLocalSessionStorage();
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const canonicalCwd = directory ? cwd : canonicalizeCwd(cwd);
    if (!directory) ensureProject(getRunWieldSessionsBaseDir(), canonicalCwd);
    const sessionDir = directory || getRunWieldSessionDir(canonicalCwd);
    ensureDir(sessionDir);

    const manager =
        mode === "continue"
            ? SessionManager.continueRecent(canonicalCwd, sessionDir)
            : SessionManager.create(canonicalCwd, sessionDir);
    return installSessionPersistence(manager);
}

function installSessionPersistence(sessionManager: SessionManager, migrated = false): SessionManager {
    function rewriteFile() {
        const transcriptPath = sessionManager.getSessionFile?.();
        const contents = serializeSessionManagerTranscript(sessionManager);
        if (!transcriptPath || contents === null) return;
        writeTextAtomically(transcriptPath, contents);
        migrated = false;
    }

    function persist(entry: SessionEntry) {
        const transcriptPath = sessionManager.getSessionFile?.();
        if (!transcriptPath) return;
        if (migrated) return rewriteFile();
        try {
            statSync(transcriptPath);
            writeFileSync(transcriptPath, serializeSessionTranscript([entry]), { flag: "a" });
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            const contents = serializeSessionManagerTranscript(sessionManager);
            if (contents === null) return;
            writeFileSync(transcriptPath, contents, { flag: "wx" });
        }
        Reflect.set(sessionManager, "flushed", true);
    }

    return new Proxy(sessionManager, {
        get(target, property, receiver) {
            if (property === "_rewriteFile") return rewriteFile;
            if (property === "_persist") return persist;
            return Reflect.get(target, property, receiver);
        },
    });
}

async function ensureCreatedSessionTranscriptFile(
    sessionManager: CreatedSessionTranscriptSource,
    transcriptPath: string,
) {
    try {
        const stat = await fsStat(transcriptPath);
        if (stat.isFile()) return;
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const contents = serializeSessionManagerTranscript(sessionManager);
    if (contents === null) throw new Error(`Created Session transcript was not persisted: ${transcriptPath}`);
    await writeFile(transcriptPath, contents, { flag: "wx" });
    if ("flushed" in sessionManager) sessionManager.flushed = true;
    const stat = await fsStat(transcriptPath);
    if (!stat.isFile()) throw new Error(`Created Session transcript was not persisted: ${transcriptPath}`);
}

export async function resolveCreatedRootSessionPath(
    cwd: string,
    sessionManager: CreatedSessionTranscriptSource,
    directory?: string,
) {
    requireLocalSessionStorage();
    const piSessionId = sessionManager.getSessionId?.();
    if (!piSessionId) throw new Error("The Session could not be persisted");
    const sessions = directory ? [] : await listPersistedRootSessions(cwd);
    const match = sessions.find((session) => session.id === piSessionId);
    if (match?.path) return match.path;
    const transcriptPath = sessionManager.getSessionFile?.();
    const sessionDir = directory || getRunWieldSessionDir(cwd);
    if (
        !transcriptPath ||
        typeof transcriptPath !== "string" ||
        !isAbsolute(transcriptPath) ||
        !isPathInside(transcriptPath, sessionDir) ||
        !basename(transcriptPath).includes(piSessionId)
    ) {
        throw new Error(`Created Session transcript was not found: ${piSessionId}`);
    }
    await ensureCreatedSessionTranscriptFile(sessionManager, transcriptPath);
    return transcriptPath;
}

export function isPathInside(path: string, baseDir: string) {
    const child = relative(resolve(baseDir), resolve(path));
    return child === "" || (child !== ".." && !child.startsWith(`..${SEPARATOR}`) && !isAbsolute(child));
}

async function assertRealPathInside(path: string, baseDir: string) {
    const realPath = await realpath(path);
    const realBase = await realpath(baseDir);
    if (!isPathInside(realPath, realBase)) {
        throw new Error("Persisted session path resolves outside the RunWield session directory for cwd");
    }
}

function isSameOrInsidePath(child: string, parent: string) {
    return isPathInside(resolve(child), resolve(parent));
}

/**
 * Resolve a root Session locator through the file-backed Session catalog before
 * any Pi SessionManager API is used.
 */
export async function classifyRootSessionLocator(
    options: ClassifyRootSessionLocatorOptions,
): Promise<RootSessionLocatorClassification> {
    if (!options?.cwd || !isAbsolute(options.cwd)) {
        return { kind: "blocked", reason: "invalid_cwd" };
    }
    const store = options.ownerCoordinationStore || null;
    if (!store) return { kind: "blocked", reason: "session_store_unavailable" };
    const baseDir = store.sessionStorageDirectory ?? store.path;
    let realCwd;
    try {
        realCwd = await realpath(options.cwd);
    } catch {
        realCwd = resolve(options.cwd);
    }
    const sessionProjects = store.listSessionProjects();
    if (sessionProjects.length === 0) {
        return { kind: "uncataloged", reason: "session_catalog_empty" };
    }
    const requestedCwd = resolve(options.cwd);
    const identity = existingProject(options.cwd);
    const exactCurrentProjects: FileSessionProject[] = [];
    const canonicalCurrentProjects: FileSessionProject[] = [];
    const exactHistoricalProjects: FileSessionProject[] = [];
    const canonicalHistoricalProjects: FileSessionProject[] = [];
    // A verified identity takes precedence over path matches, including a parent Project.
    for (const project of identity ? [] : sessionProjects) {
        if (
            ![project.currentRoot, project.registeredRoot].some(
                (root) => requestedCwd === resolve(root) || isSameOrInsidePath(realCwd, root),
            )
        )
            continue;
        const roots = store.listProjectRootEvidence(project.projectId);
        const exactCurrent = roots.some(
            (root) =>
                root.rootState === "current" &&
                (requestedCwd === resolve(root.enteredRoot) || realCwd === resolve(root.canonicalRoot)),
        );
        const canonicalCurrent = roots.some(
            (root) => root.rootState === "current" && isSameOrInsidePath(realCwd, root.canonicalRoot),
        );
        const exactHistorical = roots.some(
            (root) =>
                root.rootState === "historical" &&
                (requestedCwd === resolve(root.enteredRoot) || realCwd === resolve(root.canonicalRoot)),
        );
        const canonicalHistorical = roots.some(
            (root) => root.rootState === "historical" && isSameOrInsidePath(realCwd, root.canonicalRoot),
        );
        if (exactCurrent) exactCurrentProjects.push(project);
        else if (canonicalCurrent) canonicalCurrentProjects.push(project);
        if (exactHistorical) exactHistoricalProjects.push(project);
        else if (canonicalHistorical) canonicalHistoricalProjects.push(project);
    }
    const candidates = exactCurrentProjects.length > 0 ? exactCurrentProjects : canonicalCurrentProjects;
    const currentProjects = identity
        ? sessionProjects.filter((project) => project.projectId === identity.id)
        : candidates;
    const historicalProjects =
        exactHistoricalProjects.length > 0 ? exactHistoricalProjects : canonicalHistoricalProjects;
    if (currentProjects.length > 1 || historicalProjects.length > 1) {
        return { kind: "blocked", reason: "locator_conflict" };
    }
    if (currentProjects.length === 0 && historicalProjects.length > 0) {
        return { kind: "blocked", reason: "historical_project_root" };
    }
    const project = currentProjects[0] || null;
    if (!project) return { kind: "uncataloged", reason: "session_project_absent" };
    if (project.lifecycle !== "enabled") return { kind: "blocked", reason: "project_not_enabled" };
    try {
        store.requireSessionProjectRoot(project.projectId);
    } catch {
        return { kind: "blocked", reason: "project_root_unavailable" };
    }
    if (!options.sessionPath && !options.sessionId) {
        return { kind: "managed", project: { projectId: project.projectId, cwd: realCwd } };
    }
    if (!options.sessionPath && options.sessionId) {
        const cataloged = store.findSessionByLocator({ projectId: project.projectId, piSessionId: options.sessionId });
        if (!cataloged) return { kind: "blocked", reason: "session_path_required" };
        return { kind: "managed", session: cataloged, project: { projectId: project.projectId, cwd: realCwd } };
    }
    const saved = projects.byIdSync(project.projectId);
    const locatorSessionDir = saved && projectSessionDirectory(saved);
    if (!locatorSessionDir) return { kind: "blocked", reason: "invalid_transcript_locator" };
    let locator;
    try {
        locator = await readCatalogSafeRootSessionLocator({
            cwd: options.cwd,
            sessionPath: String(options.sessionPath),
            sessionDir: locatorSessionDir,
        });
    } catch {
        return { kind: "blocked", reason: "invalid_transcript_locator" };
    }
    const byPath = store.findSessionByLocator({ transcriptPath: locator.sessionPath });
    const byPi = store.findSessionByLocator({ projectId: project.projectId, piSessionId: locator.piSessionId });
    if (byPath && byPi && byPath.runwieldSessionId !== byPi.runwieldSessionId) {
        return { kind: "blocked", reason: "locator_conflict" };
    }
    if (
        !byPath &&
        byPi &&
        sessionStoragePath(byPi.transcriptPath, locator.sessionDir) !==
            sessionStoragePath(locator.sessionPath, locator.sessionDir)
    ) {
        return { kind: "blocked", reason: "locator_conflict" };
    }
    let session = byPath || byPi || null;
    if (
        options.sessionId &&
        options.sessionId !== locator.piSessionId &&
        options.sessionId !== session?.runwieldSessionId
    ) {
        return { kind: "blocked", reason: "locator_conflict" };
    }
    if (!session && options.allowCatalog !== false) {
        try {
            session = await store.ensureSessionCatalogRecord({
                projectId: project.projectId,
                piSessionId: locator.piSessionId,
                transcriptPath: locator.sessionPath,
                transcriptCwd: locator.headerCwd,
                headerVersion: locator.headerVersion,
                headerTimestamp: locator.headerTimestamp,
                source: "catalog",
            });
        } catch {
            return { kind: "blocked", reason: "catalog_unavailable" };
        }
    }
    if (!session) return { kind: "blocked", reason: "session_not_cataloged" };
    if (!sessionProjectMatches(baseDir, session.projectId, project.projectId))
        return { kind: "blocked", reason: "locator_conflict" };
    return { kind: "managed", session, project: { projectId: project.projectId, cwd: realCwd }, locator };
}

/**
 * List persisted RunWield root sessions for a cwd.
 */
export async function listPersistedRootSessions(cwd: string): Promise<PersistedRootSessionInfo[]> {
    if (!cwd || !isAbsolute(cwd)) throw new Error("listPersistedRootSessions requires an absolute cwd");
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const project = existingProject(cwd);
    return project ? await SessionManager.listAll(projectSessionDirectory(project)) : [];
}

/**
 * Resolve a persisted RunWield root session by id or guarded file path.
 */
export async function resolvePersistedRootSession(
    options: ResolvePersistedRootSessionOptions,
): Promise<ResolvedPersistedRootSession> {
    if (!options?.cwd || !isAbsolute(options.cwd)) {
        throw new Error("resolvePersistedRootSession requires an absolute cwd");
    }
    if (!options.sessionId || typeof options.sessionId !== "string") {
        throw new Error("resolvePersistedRootSession requires a session id");
    }
    const canonicalCwd = canonicalizeCwd(options.cwd);
    const requestedPath = options.sessionPath ? resolve(options.sessionPath) : "";
    const project = existingProject(options.cwd);
    const defaultSessionDir = project && projectSessionDirectory(project);
    const sessionDir = options.sessionDir ? resolve(options.sessionDir) : defaultSessionDir;
    if (!sessionDir) throw new Error(`Persisted session not found for cwd: ${options.sessionId}`);
    const usesManagedProjectSessionDir = defaultSessionDir !== sessionDir;
    if (usesManagedProjectSessionDir) {
        if (!options.managedProjectRoot || !isAbsolute(options.managedProjectRoot)) {
            throw new Error("Cross-root persisted session path requires managed Project evidence");
        }
        if (!options.managedSegmentCwd || canonicalizeCwd(options.managedSegmentCwd) !== canonicalCwd) {
            throw new Error("Cross-root persisted session path requires managed segment evidence");
        }
        const owner = existingProject(options.managedProjectRoot);
        if (!owner || projectSessionDirectory(owner) !== sessionDir) {
            throw new Error("Cross-root persisted session directory does not match managed Project evidence");
        }
    }
    if (requestedPath) {
        const locator = await readCatalogSafeRootSessionLocator({
            cwd: options.cwd,
            sessionDir,
            sessionPath: requestedPath,
        });
        if (locator.piSessionId !== options.sessionId) {
            throw new Error(`Persisted session not found for cwd: ${options.sessionId}`);
        }
        const baseDir = getRunWieldSessionsBaseDir();
        const stored = readStoredProject(baseDir, sessionDir);
        if (
            canonicalizeCwd(locator.headerCwd) !== canonicalCwd &&
            (!stored || !isPathInside(locator.headerCwd, stored.registeredRoot)) &&
            (!project || existingProject(locator.headerCwd)?.id !== project.id) &&
            (!stored ||
                !isCatalogedPlanningTranscript(sessionDir, stored.projectId, locator.sessionPath, locator.headerCwd))
        ) {
            throw new Error(
                usesManagedProjectSessionDir
                    ? "Cross-root persisted session header does not match managed segment cwd"
                    : "Persisted session cwd does not match requested cwd",
            );
        }
        return {
            cwd: canonicalCwd,
            sessionDir,
            sessionId: locator.piSessionId,
            sessionPath: locator.sessionPath,
            info: {
                id: locator.piSessionId,
                path: locator.sessionPath,
                cwd: locator.headerCwd,
                modified: locator.modified || undefined,
            },
        };
    }

    const { locators } = await listCatalogSafeRootSessionLocators(options.cwd, { sessionDir });
    const match = locators.find((locator) => locator.piSessionId === options.sessionId);
    if (!match) throw new Error(`Persisted session not found for cwd: ${options.sessionId}`);
    return await resolvePersistedRootSession({ ...options, sessionPath: match.sessionPath });
}

/**
 * Open a persisted RunWield root session by id or guarded file path.
 */
export async function openPersistedRootSession(
    options: ResolvePersistedRootSessionOptions,
): Promise<OpenedPersistedRootSession> {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const resolved = await resolvePersistedRootSession(options);
    const transcriptPath = sessionTranscriptStoragePath(resolved.sessionPath, resolved.sessionDir);
    const text = decodeSessionTranscript(readFileSync(transcriptPath));
    const entries: FileEntry[] = text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
    if (entries[0]?.type !== "session" || entries[0].id !== resolved.sessionId) {
        throw new Error(`Session transcript header does not match ${resolved.sessionId}`);
    }
    const before = JSON.stringify(entries);
    const sessionManager = SessionManager.inMemory(resolved.cwd, undefined, entries);
    Reflect.set(sessionManager, "sessionFile", transcriptPath);
    Reflect.set(sessionManager, "sessionDir", resolved.sessionDir);
    Reflect.set(sessionManager, "persist", true);
    Reflect.set(sessionManager, "flushed", true);
    return { sessionManager: installSessionPersistence(sessionManager, before !== JSON.stringify(entries)), resolved };
}

export function getRootSessionBranchEntries<Entry>(sessionManager: RootSessionBranchReader<Entry>): Entry[] {
    const entries = sessionManager?.getBranch?.() || sessionManager?.getEntries?.() || [];
    return Array.isArray(entries) ? entries : [];
}

/**
 * Read only the first JSONL record from a persisted root Session file.
 * This helper intentionally avoids Pi SessionManager.open() so cataloging does
 * not migrate, rewrite, or otherwise mutate legacy transcripts.
 */
export async function readCatalogSafeRootSessionLocator(
    options: ReadCatalogSafeLocatorOptions,
): Promise<CatalogSafeRootSessionLocator> {
    if (!options?.cwd || !isAbsolute(options.cwd)) {
        throw new Error("readCatalogSafeRootSessionLocator requires an absolute cwd");
    }
    const project = options.sessionDir ? undefined : existingProject(options.cwd);
    const sessionDir = options.sessionDir || (project && projectSessionDirectory(project));
    if (!sessionDir) throw new Error("RunWield Session project is unavailable");
    const enteredPath = resolve(options.sessionPath || "");
    const sessionPath = sessionStoragePath(enteredPath, sessionDir);
    if (!isPathInside(sessionPath, sessionDir)) {
        throw new Error("Persisted session path is outside the RunWield session directory for cwd");
    }
    if (!sessionPath.endsWith(".jsonl")) throw new Error("Persisted session path must be a JSONL file");
    await assertRealPathInside(sessionPath, sessionDir);
    const file = await open(sessionPath, "r");
    try {
        const fileInfo = await file.stat();
        const maxHeaderBytes = Math.max(128, options.maxHeaderBytes || 65536);
        const buffer = new Uint8Array(maxHeaderBytes);
        const { bytesRead } = await file.read(buffer);
        if (!bytesRead) throw new Error("Persisted session file is empty");
        const chunk = new TextDecoder().decode(buffer.subarray(0, bytesRead));
        const newlineIndex = chunk.indexOf("\n");
        if (newlineIndex === -1 && bytesRead >= maxHeaderBytes) {
            throw new Error("Persisted session header exceeds catalog limit");
        }
        const firstLine = (newlineIndex === -1 ? chunk : chunk.slice(0, newlineIndex)).trim();
        if (!firstLine) throw new Error("Persisted session header is empty");
        const header: RawRootSessionHeader | null = JSON.parse(firstLine);
        if (!header || typeof header !== "object" || header.type !== "session") {
            throw new Error("Persisted session header is not a session record");
        }
        const piSessionId = typeof header.id === "string" ? header.id : "";
        const headerCwd = typeof header.cwd === "string" ? header.cwd : "";
        if (!piSessionId) throw new Error("Persisted session header is missing an id");
        if (!headerCwd || !isAbsolute(headerCwd)) {
            throw new Error("Persisted session header is missing an absolute cwd");
        }
        const match = basename(sessionPath).match(/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)_(.+)\.jsonl$/);
        if (!match || match[2] !== piSessionId) {
            throw new Error("Persisted session filename does not exactly match the Pi session id");
        }
        const headerTimestamp = typeof header.timestamp === "string" ? header.timestamp : null;
        if (headerTimestamp && match[1] !== headerTimestamp.replace(/[:.]/g, "-")) {
            throw new Error("Persisted session filename timestamp does not match the session header");
        }
        return {
            cwd: options.cwd,
            sessionDir: resolve(sessionDir),
            sessionPath: enteredPath,
            piSessionId,
            headerCwd,
            headerVersion: typeof header.version === "number" ? header.version : null,
            headerTimestamp: typeof header.timestamp === "string" ? header.timestamp : null,
            modified: fileInfo.mtime,
        };
    } finally {
        await file.close();
    }
}

interface SavedSessionTranscript {
    manifest: FileSessionManifest;
    kind: string;
    hasPrimaryManifest: boolean;
}

/** Read the latest eligible transcript in the checkout's verified Session directories. */
export async function findLatestSavedSession(cwd: string) {
    const { locators } = await listCatalogSafeRootSessionLocators(cwd);
    if (locators.length === 0) return null;
    const baseDir = getRunWieldSessionsBaseDir();
    const manifestsByTranscript = new Map<string, SavedSessionTranscript>();
    const savedSessionIds = new Set<string>();
    for (const directory of new Set(locators.map((locator) => locator.sessionDir))) {
        for (const { manifest, hasPrimaryManifest } of listManifests(directory, true)) {
            if (!Array.isArray(manifest.segments)) continue;
            savedSessionIds.add(manifest.runwieldSessionId);
            for (const segment of manifest.segments) {
                if (typeof segment?.transcriptPath !== "string") continue;
                const path = sessionStoragePath(segment.transcriptPath, baseDir);
                const prior = manifestsByTranscript.get(path);
                const authority = Number(hasPrimaryManifest) - Number(prior?.hasPrimaryManifest);
                if (!prior || authority > 0 || (authority === 0 && manifest.updatedAt > prior.manifest.updatedAt)) {
                    manifestsByTranscript.set(path, { manifest, kind: segment.kind, hasPrimaryManifest });
                }
            }
        }
    }
    const sorted = locators.toSorted((left, right) => {
        const modifiedDifference = (right.modified?.getTime() ?? 0) - (left.modified?.getTime() ?? 0);
        return modifiedDifference || right.sessionPath.localeCompare(left.sessionPath);
    });
    for (const locator of sorted) {
        const saved = manifestsByTranscript.get(sessionStoragePath(locator.sessionPath, baseDir));
        if (saved?.manifest.archivedAt || saved?.kind === "semantic_repair" || saved?.kind === "validation_repair")
            continue;
        if (!saved) {
            // A manifest already exists: its unlisted successors were never selected.
            const lineage = readLineage(locator.sessionPath);
            if (lineage.kind === "valid" && savedSessionIds.has(lineage.lineage.runwieldSessionId)) continue;
        }
        return { locator, manifest: saved?.manifest };
    }
    return null;
}

/**
 * Enumerate catalog-safe metadata for persisted root Session JSONL files.
 * Invalid candidates are returned as diagnostics so callers can continue
 * cataloging valid transcripts.
 */
export async function listCatalogSafeRootSessionLocators(
    cwd: string,
    options: ListCatalogSafeLocatorsOptions = {},
): Promise<CatalogSafeLocatorList> {
    if (!cwd || !isAbsolute(cwd)) throw new Error("listCatalogSafeRootSessionLocators requires an absolute cwd");
    const project = options.sessionDir ? undefined : existingProject(cwd);
    const sessionDir = options.sessionDir || (project && projectSessionDirectory(project));
    const locators: CatalogSafeRootSessionLocator[] = [];
    const diagnostics: CatalogSafeLocatorDiagnostic[] = [];
    if (!sessionDir) return { locators, diagnostics };
    const candidates: CatalogSafeRootSessionCandidate[] = [];
    const recentLimit =
        typeof options.recentLimit === "number" && Number.isFinite(options.recentLimit)
            ? Math.max(0, Math.floor(options.recentLimit))
            : null;
    try {
        for (const entry of await readdir(sessionDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
            const sessionPath = join(sessionDir, entry.name);
            if (recentLimit === null) {
                candidates.push({ sessionPath, modified: null });
                continue;
            }
            try {
                const fileInfo = await fsStat(sessionPath);
                candidates.push({ sessionPath, modified: fileInfo.mtime });
            } catch (error) {
                diagnostics.push({
                    sessionPath,
                    code: "invalid_locator",
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return { locators, diagnostics };
        throw error;
    }
    const candidatesToRead =
        recentLimit === null
            ? candidates
            : candidates
                  .toSorted((left, right) => {
                      const timeDifference = (right.modified?.getTime() || 0) - (left.modified?.getTime() || 0);
                      return timeDifference || right.sessionPath.localeCompare(left.sessionPath);
                  })
                  .slice(0, recentLimit);
    for (const candidate of candidatesToRead) {
        try {
            locators.push(
                await readCatalogSafeRootSessionLocator({
                    cwd,
                    sessionDir,
                    sessionPath: candidate.sessionPath,
                    maxHeaderBytes: options.maxHeaderBytes,
                }),
            );
        } catch (error) {
            diagnostics.push({
                sessionPath: candidate.sessionPath,
                code: "invalid_locator",
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }
    locators.sort((a, b) => a.sessionPath.localeCompare(b.sessionPath));
    return { locators, diagnostics };
}
