/**
 * @module shared/session/file-session-storage
 * Durable paths, Project identity, and atomic manifest persistence.
 */

import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { openNativeFileLock } from "../native-file-lock.ts";
import { ensurePrivateDir, syncParentDirectory, writeJsonAtomically } from "../private-json-file.ts";
export { ensurePrivateDir, writeJsonAtomically, writeTextAtomically } from "../private-json-file.ts";
import {
    assertUnclaimedSessionRoot,
    establishProjectSessionStorage,
    executionAccountStoragePath,
    inspectProjectStorage,
    inspectSessionProjectRoots,
} from "../project-identity.ts";
import { encodeCwdForSessionDir } from "../project-directory-key.ts";
import type {
    FileSessionManifest,
    FileSessionProject,
    RemoteSessionProjectBinding,
} from "./file-session-store-types.ts";
import type { RemoteHostIdentity, RemoteTarget } from "../remote/target.ts";

export const FILE_SESSION_STORE_VERSION = 1;
const FILE_SESSION_METADATA_DIR = ".runwield";
const FILE_SESSION_BUNDLES_DIR = "session-bundles";

export function isoNow(now?: () => string): string {
    return now ? now() : new Date().toISOString();
}

function deterministicProjectId(root: string): string {
    const digest = createHash("sha256").update(root).digest("hex");
    return `local-${digest.slice(0, 32)}`;
}

export function readJson<Value>(path: string): Value {
    return JSON.parse(readFileSync(path, "utf8"));
}

export function pathExists(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

function metadataDir(sessionDir: string): string {
    return join(sessionDir, FILE_SESSION_METADATA_DIR);
}

function projectPath(sessionDir: string): string {
    return join(metadataDir(sessionDir), "project.json");
}

function bundlesDir(sessionDir: string): string {
    return join(metadataDir(sessionDir), FILE_SESSION_BUNDLES_DIR);
}

export function bundleDir(sessionDir: string, runwieldSessionId: string): string {
    return join(bundlesDir(sessionDir), runwieldSessionId);
}

export function manifestPath(sessionDir: string, runwieldSessionId: string): string {
    return join(bundleDir(sessionDir, runwieldSessionId), "manifest.json");
}

export function lockPath(sessionDir: string, runwieldSessionId: string): string {
    return join(bundleDir(sessionDir, runwieldSessionId), "session.lock");
}

export function catalogLockPath(sessionDir: string, transcriptPath: string): string {
    const directory = join(metadataDir(sessionDir), "catalog-locks");
    ensurePrivateDir(directory);
    const canonicalPath = realpathSync.native(transcriptPath);
    const key = createHash("sha256").update(canonicalPath).digest("hex");
    return join(directory, `${key}.lock`);
}

export function sessionDirForRoot(baseDir: string, root: string): string {
    let canonicalRoot = resolve(root);
    try {
        canonicalRoot = realpathSync.native(canonicalRoot);
    } catch {
        // A not-yet-created root still gets a stable absolute locator.
    }
    return join(baseDir, encodeCwdForSessionDir(canonicalRoot));
}

/** Current checkout writes and successor validation share the admitted storage selection. */
export function sessionDirForCheckout(baseDir: string, root: string): string {
    const binding = inspectProjectStorage(root).find(
        (item) => dirname(item.sessionDirectory) === executionAccountStoragePath(baseDir),
    );
    if (binding) return binding.sessionDirectory;
    let canonicalRoot = resolve(root);
    try {
        canonicalRoot = realpathSync.native(canonicalRoot);
    } catch {
        // A removed execution checkout retains its historical absolute locator.
    }
    assertUnclaimedSessionRoot(canonicalRoot);
    return sessionDirForRoot(baseDir, canonicalRoot);
}

export function sessionDirForManifestPath(path: string): string {
    return dirname(dirname(dirname(dirname(path))));
}

export function ensureProject(
    baseDir: string,
    root: string,
    now?: () => string,
    idFactory?: () => string,
): FileSessionProject {
    if (!root || !isAbsolute(root)) throw new Error("Project root must be absolute");
    const enteredRoot = resolve(root);
    const stat = statSync(enteredRoot);
    if (!stat.isDirectory()) throw new Error("Project root must be a directory");
    const canonicalRoot = realpathSync.native(enteredRoot);
    const bindings = inspectProjectStorage(canonicalRoot).filter(
        (item) => dirname(item.sessionDirectory) === executionAccountStoragePath(baseDir),
    );
    const bound = bindings.find((item) => item.root === canonicalRoot) ?? bindings[0];
    if (bound) {
        const path = projectPath(bound.sessionDirectory);
        if (pathExists(path)) {
            const project = readJson<FileSessionProject>(path);
            if (project.remote || project.projectId !== bound.sessionProjectId)
                throw new Error("Bound Session project is unavailable");
            establishProjectSessionStorage(canonicalRoot, project.projectId, bound.sessionDirectory);
            return project;
        }
        // Only a locator with no prior history can create a new project record.
        if (bound.sessionStoreEstablished || listManifests(bound.sessionDirectory, true).length)
            throw new Error("Bound Session project is unavailable");
        const timestamp = isoNow(now);
        const project: FileSessionProject = {
            projectId: bound.sessionProjectId,
            displayName: basename(enteredRoot),
            registeredRoot: bound.root,
            currentRoot: bound.root,
            lifecycle: "enabled",
            accessScope: "local_runtime",
            createdAt: timestamp,
            updatedAt: timestamp,
            disabledAt: null,
            removedAt: null,
            restoredAt: null,
            relinkedAt: null,
        };
        writeJsonAtomically(path, project);
        establishProjectSessionStorage(canonicalRoot, project.projectId, bound.sessionDirectory);
        return project;
    }
    assertUnclaimedSessionRoot(canonicalRoot);
    const existing = listProjectsFromDisk(baseDir).find(
        (project) =>
            !project.remote &&
            (resolve(project.currentRoot) === resolve(canonicalRoot) ||
                resolve(project.registeredRoot) === enteredRoot),
    );
    if (existing) return existing;
    const sessionDir = sessionDirForRoot(baseDir, canonicalRoot);
    ensurePrivateDir(sessionDir);
    const path = projectPath(sessionDir);
    if (pathExists(path)) {
        const project = readJson<FileSessionProject>(path);
        if (resolve(project.currentRoot) !== resolve(canonicalRoot)) {
            throw new Error("Session project identity does not match this directory");
        }
        return project;
    }
    const timestamp = isoNow(now);
    const project: FileSessionProject = {
        projectId: idFactory ? idFactory() : deterministicProjectId(canonicalRoot),
        displayName: basename(enteredRoot) || enteredRoot,
        registeredRoot: enteredRoot,
        currentRoot: canonicalRoot,
        lifecycle: "enabled",
        accessScope: "local_runtime",
        createdAt: timestamp,
        updatedAt: timestamp,
        disabledAt: null,
        removedAt: null,
        restoredAt: null,
        relinkedAt: null,
    };
    writeJsonAtomically(path, project);
    return project;
}

export function remoteProjectRoot(target: RemoteTarget): string {
    const root = target.primaryRoot || target.gitRoot || target.cwd;
    if (!root.startsWith("/") || root.includes("\0")) throw new Error("Remote project root must be absolute");
    return root;
}

/** Register remote identity without resolving or inspecting its root on the laptop. */
export function ensureRemoteProject(
    baseDir: string,
    host: RemoteHostIdentity,
    target: RemoteTarget,
    now?: () => string,
    targetLabel?: string,
): FileSessionProject {
    const root = remoteProjectRoot(target);
    const identity = JSON.stringify([host.hostname, host.user, host.port, host.hostKeyFingerprint, root]);
    const projectId = `remote-${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
    const path = projectPath(join(baseDir, projectId));
    if (pathExists(path)) return readJson<FileSessionProject>(path);
    const timestamp = isoNow(now);
    const project: FileSessionProject = {
        projectId,
        displayName: root.split("/").filter(Boolean).at(-1) || root,
        registeredRoot: root,
        currentRoot: root,
        remote: { host: { ...host }, root, ...(targetLabel ? { targetLabel } : {}) },
        lifecycle: "enabled",
        accessScope: "local_runtime",
        createdAt: timestamp,
        updatedAt: timestamp,
        disabledAt: null,
        removedAt: null,
        restoredAt: null,
        relinkedAt: null,
    };
    writeJsonAtomically(path, project);
    return project;
}

export function sameRemoteHost(left: RemoteHostIdentity, right: RemoteHostIdentity): boolean {
    return (
        left.hostname === right.hostname &&
        left.user === right.user &&
        left.port === right.port &&
        left.hostKeyFingerprint === right.hostKeyFingerprint
    );
}

/** A missing historical binding never authorizes a different pathname. */
export function remoteSessionProjectMatches(
    project: FileSessionProject,
    target: RemoteTarget & { host: RemoteHostIdentity },
    binding?: RemoteSessionProjectBinding,
): boolean {
    const remote = project.remote;
    if (!remote || !sameRemoteHost(remote.host, target.host)) return false;
    if (!remote.binding) return remote.root === remoteProjectRoot(target);
    return Boolean(
        binding &&
        remote.binding.projectId === binding.projectId &&
        remote.binding.repositoryId === binding.repositoryId &&
        remote.binding.checkoutId === binding.checkoutId &&
        remote.binding.personalOwnerIdentity === binding.personalOwnerIdentity &&
        remote.binding.executionAccountHome === binding.executionAccountHome,
    );
}

/** Preserve the Session namespace and writer lock while updating its verified location. */
export function bindRemoteSessionProject(
    baseDir: string,
    project: FileSessionProject,
    target: RemoteTarget & { host: RemoteHostIdentity },
    binding: RemoteSessionProjectBinding,
    targetLabel: string,
): void {
    const path = projectPath(sessionDirForProject(baseDir, project));
    const saved = readJson<FileSessionProject>(path);
    if (!saved.remote || !remoteSessionProjectMatches(saved, target, binding))
        throw new Error("Remote Session Project binding changed.");
    const root = remoteProjectRoot(target);
    if (saved.remote.binding && saved.remote.root === root && saved.remote.targetLabel === targetLabel) return;
    saved.remote.binding = binding;
    saved.remote.root = root;
    saved.remote.targetLabel = targetLabel;
    saved.currentRoot = root;
    saved.updatedAt = isoNow();
    writeJsonAtomically(path, saved);
}

/** Retain a host answer without changing the project's canonical identity. */
export function recordRemoteHostAnswer(
    baseDir: string,
    project: FileSessionProject,
    host: RemoteHostIdentity,
    answer: "acceptedHosts" | "refusedHosts",
): void {
    const path = projectPath(sessionDirForProject(baseDir, project));
    const saved = readJson<FileSessionProject>(path);
    if (!saved.remote) throw new Error("Remote host answer requires a remote project");
    const hosts = saved.remote[answer] || [];
    if (hosts.some((prior) => sameRemoteHost(prior, host))) return;
    saved.remote[answer] = [...hosts, { ...host }];
    saved.updatedAt = isoNow();
    writeJsonAtomically(path, saved);
}

export function sessionDirForProject(baseDir: string, project: FileSessionProject): string {
    return project.remote
        ? join(baseDir, project.projectId)
        : join(baseDir, encodeCwdForSessionDir(resolve(project.currentRoot)));
}

export function listProjectsFromDisk(baseDir: string): FileSessionProject[] {
    const projects: FileSessionProject[] = [];
    try {
        for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const path = projectPath(join(baseDir, entry.name));
            if (!pathExists(path)) continue;
            try {
                projects.push(readJson<FileSessionProject>(path));
            } catch {
                // A damaged Project record is not guessed at during a global scan.
            }
        }
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return projects.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function findProject(baseDir: string, projectId: string): FileSessionProject | null {
    const projects = listProjectsFromDisk(baseDir);
    const direct = projects.find((project) => project.projectId === projectId);
    if (direct) return direct;
    for (const root of inspectSessionProjectRoots(projectId)) {
        for (const binding of inspectProjectStorage(root)) {
            if (dirname(binding.sessionDirectory) !== executionAccountStoragePath(baseDir)) continue;
            const project = projects.find((item) => item.projectId === binding.sessionProjectId);
            if (project) return project;
        }
    }
    return null;
}

export function relatedSessionProjects(baseDir: string, projectId: string): FileSessionProject[] {
    const projects = listProjectsFromDisk(baseDir);
    const roots = inspectSessionProjectRoots(projectId);
    const ids = new Set([projectId]);
    for (const root of roots)
        for (const binding of inspectProjectStorage(root)) {
            if (dirname(binding.sessionDirectory) === executionAccountStoragePath(baseDir))
                ids.add(binding.sessionProjectId);
        }
    return projects.filter((project) => ids.has(project.projectId));
}

export function sessionProjectMatches(baseDir: string, actualId: string, requestedId: string): boolean {
    return (
        actualId === requestedId ||
        relatedSessionProjects(baseDir, requestedId).some((project) => project.projectId === actualId)
    );
}

export function rootEvidence(project: FileSessionProject) {
    const roots = inspectSessionProjectRoots(project.projectId);
    if (roots.length) return roots.map((root) => ({ enteredRoot: root, canonicalRoot: root, rootState: "current" }));
    return [
        {
            enteredRoot: project.registeredRoot,
            canonicalRoot: project.currentRoot,
            rootState: "current",
        },
    ];
}

export function catalogedSession(manifest: FileSessionManifest) {
    const first = manifest.segments[0];
    const current =
        manifest.segments.find((segment) => segment.segmentId === manifest.currentSegmentId) ||
        manifest.segments.at(-1);
    if (!first || !current) throw new Error("Session manifest has no transcript segment");
    return {
        runwieldSessionId: manifest.runwieldSessionId,
        projectId: manifest.projectId,
        displayName: manifest.displayName,
        archivedAt: manifest.archivedAt || null,
        source: manifest.source,
        piSessionId: current.piSessionId,
        transcriptPath: current.transcriptPath,
        transcriptCwd: manifest.transcriptCwd,
        headerVersion: current.headerVersion,
        headerTimestamp: current.headerTimestamp,
        firstCatalogedAt: first.firstCatalogedAt,
        lastCatalogedAt: manifest.updatedAt,
        planAssociations: (manifest.planAssociations || [])
            .filter((association) => association.committedGeneration !== null)
            .map((association) => ({ ...association })),
    };
}

export function recoveryDescriptorPath(transcriptPath: string): string {
    return `${transcriptPath}.runwield.json`;
}

function writeRecoveryDescriptors(manifest: FileSessionManifest): void {
    for (const segment of manifest.segments) {
        try {
            writeJsonAtomically(recoveryDescriptorPath(segment.transcriptPath), manifest);
        } catch {
            // The primary manifest is already durable. A later successful
            // checkpoint will refresh all redundant recovery descriptors.
        }
    }
}

function readRecoverableManifests(sessionDir: string) {
    const recoverable = new Map<string, FileSessionManifest>();
    try {
        for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".jsonl.runwield.json")) continue;
            try {
                const candidate = readJson<FileSessionManifest>(join(sessionDir, entry.name));
                if (candidate.version !== FILE_SESSION_STORE_VERSION || !candidate.runwieldSessionId) continue;
                const previous = recoverable.get(candidate.runwieldSessionId);
                if (!previous || previous.updatedAt < candidate.updatedAt) {
                    recoverable.set(candidate.runwieldSessionId, candidate);
                }
            } catch {
                // Another descriptor for the same Session may still be valid.
            }
        }
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return recoverable;
}

function restoreManifestsFromRecoveryDescriptors(sessionDir: string): void {
    for (const [runwieldSessionId, candidate] of readRecoverableManifests(sessionDir)) {
        // Repair segments can live in a worktree's transcript directory. Their
        // recovery descriptors still belong to the original Project's bundle.
        const baseDir = dirname(sessionDir);
        const project = findProject(baseDir, candidate.projectId);
        const ownerSessionDir = project
            ? sessionDirForProject(baseDir, project)
            : sessionDirForRoot(baseDir, candidate.transcriptCwd);
        const path = manifestPath(ownerSessionDir, runwieldSessionId);

        if (pathExists(path)) {
            try {
                const existing = readJson<FileSessionManifest>(path);
                if (existing.version === FILE_SESSION_STORE_VERSION) continue;
            } catch {
                const damagedPath = `${path}.damaged-${Date.now()}`;
                try {
                    renameSync(path, damagedPath);
                } catch {
                    continue;
                }
            }
        }
        writeJsonAtomically(path, candidate);
    }
}

export function listManifests(
    sessionDir: string,
    readOnly = false,
): Array<{ path: string; manifest: FileSessionManifest }> {
    if (!readOnly) restoreManifestsFromRecoveryDescriptors(sessionDir);
    const manifests: Array<{ path: string; manifest: FileSessionManifest }> = [];
    try {
        for (const entry of readdirSync(bundlesDir(sessionDir), { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const path = manifestPath(sessionDir, entry.name);
            try {
                const manifest = readJson<FileSessionManifest>(path);
                if (manifest.version !== FILE_SESSION_STORE_VERSION || manifest.runwieldSessionId !== entry.name) {
                    continue;
                }
                manifests.push({ path, manifest });
            } catch {
                // Direct loads report damaged manifests. Global lists omit them
                // rather than inventing session identity from incomplete state.
            }
        }
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (readOnly) {
        for (const [id, manifest] of readRecoverableManifests(sessionDir)) {
            if (!manifests.some((item) => item.manifest.runwieldSessionId === id)) {
                manifests.push({ path: manifestPath(sessionDir, id), manifest });
            }
        }
    }
    return manifests;
}

interface LocatedManifest {
    path: string;
    manifest: FileSessionManifest;
}

function sameRecoveryState(primary: FileSessionManifest, copy: FileSessionManifest): boolean {
    return primary.activation.state === "idle" && isDeepStrictEqual(primary, { ...copy, updatedAt: primary.updatedAt });
}

function selectManifest(claims: LocatedManifest[]): LocatedManifest | null {
    if (claims.length <= 1) return claims[0] ?? null;
    const conflict = new Error("Conflicting Session identity claims");
    if (claims.length !== 2) throw conflict;
    const [first, second] = claims;
    const initialTranscript = first.manifest.segments[0]?.transcriptPath;
    if (!initialTranscript || first.manifest.projectId !== second.manifest.projectId) throw conflict;
    const originalDir = dirname(executionAccountStoragePath(initialTranscript));
    const primaryPath = manifestPath(originalDir, first.manifest.runwieldSessionId);
    const primary = claims.find((claim) => claim.path === primaryPath);
    if (!primary) throw conflict;
    const copy = primary === first ? second : first;
    const original = readJson<FileSessionManifest>(primary.path);
    if (!sameRecoveryState(original, readJson(copy.path))) throw conflict;

    // Both locks must stay held until the copy no longer claims Session authority.
    const locks: ReturnType<typeof openNativeFileLock>[] = [];
    try {
        for (const path of [primary.path, copy.path].sort()) {
            const lock = openNativeFileLock(
                lockPath(sessionDirForManifestPath(path), primary.manifest.runwieldSessionId),
            );
            locks.push(lock);
            if (!lock.tryLockSync(true)) throw conflict;
        }
        const current = readJson<FileSessionManifest>(primary.path);
        if (!sameRecoveryState(original, current) || !sameRecoveryState(current, readJson(copy.path))) throw conflict;
        renameSync(copy.path, `${copy.path}.redundant-${randomUUID()}`);
        syncParentDirectory(copy.path);
        return primary;
    } finally {
        for (const lock of locks.reverse()) lock.close();
    }
}

function findManifestById(baseDir: string, runwieldSessionId: string): LocatedManifest | null {
    const claims = listProjectsFromDisk(baseDir).flatMap((project) => {
        const sessionDir = sessionDirForProject(baseDir, project);
        return listManifests(sessionDir).filter(
            ({ manifest }) =>
                manifest.runwieldSessionId === runwieldSessionId && manifest.projectId === project.projectId,
        );
    });
    return selectManifest(claims);
}

interface ManifestFingerprint {
    inode: number | null;
    modifiedAt: number | null;
    size: number;
}

interface CachedManifest {
    path: string;
    manifest: FileSessionManifest;
    fingerprint: ManifestFingerprint;
}

function manifestFingerprint(path: string): ManifestFingerprint {
    const stat = statSync(path);
    return {
        inode: stat.ino,
        modifiedAt: stat.mtime?.getTime() ?? null,
        size: stat.size,
    };
}

function sameManifestFingerprint(left: ManifestFingerprint, right: ManifestFingerprint): boolean {
    return left.inode === right.inode && left.modifiedAt === right.modifiedAt && left.size === right.size;
}

/**
 * Keeps the manifest locator and last parsed value for Sessions this process
 * has actually touched. Cache hits still stat that one manifest so changes
 * published by another RunWield surface remain visible without a catalog scan.
 */
export class FileSessionManifestCache {
    readonly #baseDir: string;
    readonly #manifests = new Map<string, CachedManifest>();
    readonly #manifestIdsByPath = new Map<string, string>();
    readonly #manifestIdsByTranscriptPath = new Map<string, string>();
    readonly #projects = new Map<string, FileSessionProject>();

    constructor(baseDir: string) {
        this.#baseDir = baseDir;
    }

    rememberProject(project: FileSessionProject): void {
        this.#projects.set(project.projectId, { ...project });
    }

    remember(path: string, manifest: FileSessionManifest): void {
        this.#cacheManifest(path, manifest, manifestFingerprint(path));
    }

    #cacheManifest(path: string, manifest: FileSessionManifest, fingerprint: ManifestFingerprint): void {
        const previous = this.#manifests.get(manifest.runwieldSessionId);
        if (previous) {
            if (previous.path !== path) this.#manifestIdsByPath.delete(previous.path);
            for (const segment of previous.manifest.segments) {
                this.#manifestIdsByTranscriptPath.delete(executionAccountStoragePath(segment.transcriptPath));
            }
        }
        this.#manifests.set(manifest.runwieldSessionId, { path, manifest: structuredClone(manifest), fingerprint });
        this.#manifestIdsByPath.set(path, manifest.runwieldSessionId);
        for (const segment of manifest.segments) {
            this.#manifestIdsByTranscriptPath.set(
                executionAccountStoragePath(segment.transcriptPath),
                manifest.runwieldSessionId,
            );
        }
    }

    readPath(path: string): { path: string; manifest: FileSessionManifest } | null {
        let fingerprint: ManifestFingerprint;
        try {
            fingerprint = manifestFingerprint(path);
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        }
        const cachedId = this.#manifestIdsByPath.get(path);
        const cached = cachedId ? this.#manifests.get(cachedId) : undefined;
        if (cached && sameManifestFingerprint(cached.fingerprint, fingerprint)) {
            return { path, manifest: structuredClone(cached.manifest) };
        }
        const manifest = readJson<FileSessionManifest>(path);
        if (manifest.version !== FILE_SESSION_STORE_VERSION) return null;
        this.#cacheManifest(path, manifest, fingerprint);
        return { path, manifest };
    }

    findByTranscriptPath(transcriptPath: string): { path: string; manifest: FileSessionManifest } | null {
        const resolvedTranscriptPath = executionAccountStoragePath(transcriptPath);
        const cachedId = this.#manifestIdsByTranscriptPath.get(resolvedTranscriptPath);
        const cached = cachedId ? this.#manifests.get(cachedId) : undefined;
        if (cached) {
            const found = this.readPath(cached.path);
            if (
                found?.manifest.segments.some(
                    (segment) => executionAccountStoragePath(segment.transcriptPath) === resolvedTranscriptPath,
                )
            ) {
                return found;
            }
        }
        let recovery: FileSessionManifest;
        try {
            recovery = readJson<FileSessionManifest>(recoveryDescriptorPath(resolvedTranscriptPath));
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        }
        if (
            recovery.version !== FILE_SESSION_STORE_VERSION ||
            !recovery.segments.some(
                (segment) => executionAccountStoragePath(segment.transcriptPath) === resolvedTranscriptPath,
            )
        )
            return null;
        const project = this.#project(recovery.projectId);
        if (!project) return null;
        const path = manifestPath(sessionDirForProject(this.#baseDir, project), recovery.runwieldSessionId);
        const found = this.readPath(path);
        if (found) return found;
        writeManifest(recovery, path);
        this.remember(path, recovery);
        return { path, manifest: structuredClone(recovery) };
    }

    resolve(runwieldSessionId: string, projectId?: string): { path: string; manifest: FileSessionManifest } | null {
        const cached = this.#manifests.get(runwieldSessionId);
        let found: LocatedManifest | null;
        if (cached) {
            const claims = listProjectsFromDisk(this.#baseDir).flatMap((project) => {
                const path = manifestPath(sessionDirForProject(this.#baseDir, project), runwieldSessionId);
                if (path === cached.path || !pathExists(path)) return [];
                const other = this.readPath(path);
                return other?.manifest.projectId === project.projectId ? [other] : [];
            });
            const current = this.#readRestoringPath(cached.path);
            if (!current || (projectId && !sessionProjectMatches(this.#baseDir, current.manifest.projectId, projectId)))
                return null;
            claims.push(current);
            found = selectManifest(claims);
        } else if (projectId) {
            const claims = relatedSessionProjects(this.#baseDir, projectId).flatMap((project) => {
                const path = manifestPath(sessionDirForProject(this.#baseDir, project), runwieldSessionId);
                const item = this.#readRestoringPath(path);
                return item?.manifest.projectId === project.projectId ? [item] : [];
            });
            found = selectManifest(claims);
        } else {
            found = findManifestById(this.#baseDir, runwieldSessionId);
        }
        return found ? this.readPath(found.path) : null;
    }

    write(manifest: FileSessionManifest, path: string): void {
        writeManifest(manifest, path);
        this.remember(path, manifest);
    }

    #readRestoringPath(path: string): { path: string; manifest: FileSessionManifest } | null {
        try {
            const found = this.readPath(path);
            if (found) return found;
        } catch {
            // The targeted recovery below preserves the damaged manifest before
            // restoring it from transcript-adjacent evidence.
        }
        restoreManifestsFromRecoveryDescriptors(sessionDirForManifestPath(path));
        return this.readPath(path);
    }

    #project(projectId: string): FileSessionProject | null {
        const cached = this.#projects.get(projectId);
        if (cached) return { ...cached };
        const project = findProject(this.#baseDir, projectId);
        if (!project) return null;
        this.rememberProject(project);
        return project;
    }
}

export function writeManifest(manifest: FileSessionManifest, path: string): void {
    manifest.updatedAt = new Date().toISOString();
    writeJsonAtomically(path, manifest);
    writeRecoveryDescriptors(manifest);
}
