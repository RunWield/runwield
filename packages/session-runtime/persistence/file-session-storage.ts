import { getHomeDir } from "@runwield/resources/home";
import { open as fsOpen } from "node:fs/promises";
/**
 * @module session-runtime/persistence/file-session-storage
 * Durable paths, Project identity, and atomic manifest persistence.
 */

import { projects, type Project } from "@runwield/projects";
import {
    FILE_SESSION_STORE_VERSION,
    isSessionManifestVersion,
    listSessionManifestFiles,
    manifestPath,
    projectPath,
    readRecoveryDescriptors,
    recoveryDescriptorPath,
    sessionRelativePath,
    resolveSessionRelativePath,
    sessionStoragePath,
    sessionTranscriptStoragePath,
} from "@runwield/session-files";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { constants, lstatSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { writeJsonAtomically } from "@runwield/resources/fs";
export { ensurePrivateDir, writeJsonAtomically, writeTextAtomically } from "@runwield/resources/fs";
import type {
    FileSessionManifest,
    FileSessionProject,
    RemoteSessionProjectBinding,
} from "./file-session-store-types.ts";
import type { SessionRemoteHost, RemoteSessionProjectTarget } from "./file-session-store-types.ts";

export { bundleDir, FILE_SESSION_STORE_VERSION, manifestPath, recoveryDescriptorPath } from "@runwield/session-files";

export function isoNow(now?: () => string): string {
    return now ? now() : new Date().toISOString();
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

export function projectSessionDirectory(project: Project): string {
    return join(project.path, "sessions");
}

function remoteSessionDirectories(project: Project): string {
    return join(projectSessionDirectory(project), "remote");
}

function personalSessionStore(baseDir: string): boolean {
    return resolve(baseDir) === resolve(getHomeDir(), ".wld", "sessions");
}

export function sessionDirForRoot(_baseDir: string, root: string): string {
    return projectSessionDirectory(projects.openSync(root));
}

export function sessionDirForCheckout(baseDir: string, root: string): string {
    return sessionDirForRoot(baseDir, root);
}

export function sessionDirForManifestPath(path: string): string {
    return dirname(dirname(dirname(dirname(path))));
}

export interface StoredSessionProject extends FileSessionProject {
    legacyProjectId?: string;
    sessionDirectory: string;
}

export function readStoredProject(_baseDir: string, sessionDir: string): StoredSessionProject | null {
    const path = projectPath(sessionDir);
    if (!pathExists(path)) return null;
    const saved = readJson<FileSessionProject>(path);
    const projectId = saved.remote?.binding?.projectId ?? saved.projectId;
    const project = saved.remote ? undefined : projects.byIdSync(projectId);
    const currentRoot = project ? project.root : saved.currentRoot;
    return { ...saved, projectId, currentRoot, sessionDirectory: sessionDir };
}

/** A Session's transcript segments stay with their saved Project. */
export function sessionDirForSuccessor(
    baseDir: string,
    manifestPath: string,
    projectId: string,
    _transcriptCwd: string,
): string {
    const sessionDir = sessionDirForManifestPath(manifestPath);
    const project = readStoredProject(baseDir, sessionDir);
    if (!project || project.projectId !== projectId) throw new Error("Session project is unavailable");
    return sessionDir;
}

export function sessionProjectView({
    sessionDirectory: _sessionDirectory,
    legacyProjectId: _legacyProjectId,
    ...project
}: StoredSessionProject): FileSessionProject {
    return project;
}

export function ensureProject(baseDir: string, root: string, now?: () => string): FileSessionProject {
    if (!root || !isAbsolute(root)) throw new Error("Project root must be absolute");
    if (!statSync(root).isDirectory()) throw new Error("Project root must be a directory");
    const identity = projects.openSync(root);
    const sessionDir = projectSessionDirectory(identity);
    const path = projectPath(sessionDir);
    const existing = readStoredProject(baseDir, sessionDir);
    if (existing) {
        if (existing.remote || existing.projectId !== identity.id)
            throw new Error("Session project identity does not match this directory");
        return sessionProjectView(existing);
    }
    const timestamp = isoNow(now);
    const project: FileSessionProject = {
        projectId: identity.id,
        displayName: basename(identity.root) || identity.root,
        registeredRoot: identity.root,
        currentRoot: identity.root,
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

export function remoteProjectRoot(target: RemoteSessionProjectTarget): string {
    const root = target.primaryRoot || target.gitRoot || target.cwd;
    if (!root.startsWith("/") || root.includes("\0")) throw new Error("Remote project root must be absolute");
    return root;
}

/** Register remote identity without resolving or inspecting its root on the laptop. */
export function ensureRemoteProject(
    baseDir: string,
    host: SessionRemoteHost,
    target: RemoteSessionProjectTarget,
    now?: () => string,
    targetLabel?: string,
    binding?: RemoteSessionProjectBinding,
): FileSessionProject {
    const root = binding?.checkoutRoot ?? remoteProjectRoot(target);
    const identity = JSON.stringify([
        host.hostname,
        host.user,
        host.port,
        host.hostKeyFingerprint,
        root,
        ...(binding
            ? [
                  binding.projectId,
                  binding.executionAccountHome,
                  binding.personalOwnerIdentity,
                  binding.checkoutDirectory,
              ]
            : []),
    ]);
    const storageKey = `remote-${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
    const project = binding && personalSessionStore(baseDir) ? projects.byIdSync(binding.projectId) : undefined;
    const directory = join(project ? remoteSessionDirectories(project) : baseDir, storageKey);
    const path = projectPath(directory);
    const existing = readStoredProject(baseDir, directory);
    if (existing) return existing;
    const projectId = binding?.projectId ?? storageKey;
    const timestamp = isoNow(now);
    const remoteProject: FileSessionProject = {
        projectId,
        displayName: root.split("/").filter(Boolean).at(-1) || root,
        registeredRoot: root,
        currentRoot: root,
        remote: { host: { ...host }, root, ...(binding ? { binding } : {}), ...(targetLabel ? { targetLabel } : {}) },
        lifecycle: "enabled",
        accessScope: "local_runtime",
        createdAt: timestamp,
        updatedAt: timestamp,
        disabledAt: null,
        removedAt: null,
        restoredAt: null,
        relinkedAt: null,
    };
    writeJsonAtomically(path, remoteProject);
    return readStoredProject(baseDir, directory)!;
}

export function sameRemoteHost(left: SessionRemoteHost, right: SessionRemoteHost): boolean {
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
    target: RemoteSessionProjectTarget & { host: SessionRemoteHost },
    binding?: RemoteSessionProjectBinding,
): boolean {
    const remote = project.remote;
    if (!remote || !sameRemoteHost(remote.host, target.host)) return false;
    if (!remote.binding) return remote.root === (binding?.checkoutRoot ?? remoteProjectRoot(target));
    return Boolean(
        binding &&
        remote.binding.projectId === binding.projectId &&
        remote.binding.personalOwnerIdentity === binding.personalOwnerIdentity &&
        remote.binding.executionAccountHome === binding.executionAccountHome &&
        (remote.binding.checkoutDirectory
            ? remote.binding.checkoutDirectory === binding.checkoutDirectory
            : remote.root === binding.checkoutRoot),
    );
}

/** Preserve the Session namespace while updating its verified location. */
export function bindRemoteSessionProject(
    baseDir: string,
    project: FileSessionProject,
    target: RemoteSessionProjectTarget & { host: SessionRemoteHost },
    binding: RemoteSessionProjectBinding,
    targetLabel: string,
): FileSessionProject {
    const directory = sessionDirForProject(baseDir, project);
    const path = projectPath(directory);
    const saved = readJson<FileSessionProject>(path);
    if (!saved.remote || !remoteSessionProjectMatches(saved, target, binding))
        throw new Error("Remote Session Project binding changed.");
    const root = binding.checkoutRoot;
    if (
        saved.remote.binding?.checkoutDirectory &&
        saved.remote.root === root &&
        saved.remote.targetLabel === targetLabel
    )
        return project;
    if (saved.projectId !== binding.projectId) {
        saved.legacyProjectId = saved.projectId;
        saved.projectId = binding.projectId;
    }
    saved.remote.binding = binding;
    saved.remote.root = root;
    saved.remote.targetLabel = targetLabel;
    saved.currentRoot = root;
    saved.updatedAt = isoNow();
    writeJsonAtomically(path, saved);
    return readStoredProject(baseDir, directory)!;
}

/** Retain a host answer without changing the project's canonical identity. */
export function recordRemoteHostAnswer(
    baseDir: string,
    project: FileSessionProject,
    host: SessionRemoteHost,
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
    if ("sessionDirectory" in project && typeof project.sessionDirectory === "string") return project.sessionDirectory;
    if (project.remote) return join(baseDir, project.legacyProjectId ?? project.projectId);
    const identity = projects.byIdSync(project.projectId);
    if (!identity) throw new Error("Session project is unavailable");
    return projectSessionDirectory(identity);
}

export function listProjectsFromDisk(baseDir: string): StoredSessionProject[] {
    const stored: StoredSessionProject[] = [];
    const projectsOnDisk = projects.list();
    const directories = new Set(projectsOnDisk.map(projectSessionDirectory));
    const containers = [
        baseDir,
        ...(personalSessionStore(baseDir) ? projectsOnDisk.map(remoteSessionDirectories) : []),
    ];
    for (const container of containers) {
        try {
            for (const entry of readdirSync(container, { withFileTypes: true })) {
                if (entry.isDirectory()) directories.add(join(container, entry.name));
            }
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
    }
    for (const directory of directories) {
        try {
            const project = readStoredProject(baseDir, directory);
            if (project) stored.push(project);
        } catch {
            // A damaged Project record is not guessed at during a global scan.
        }
    }
    return stored.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function relatedSessionProjects(baseDir: string, projectId: string): StoredSessionProject[] {
    const stored = listProjectsFromDisk(baseDir);
    const canonicalId = stored.find((project) => project.legacyProjectId === projectId)?.projectId ?? projectId;
    return stored.filter((project) => project.projectId === canonicalId);
}

export function sessionProjectMatches(baseDir: string, actualId: string, requestedId: string): boolean {
    return (
        actualId === requestedId ||
        relatedSessionProjects(baseDir, requestedId).some(
            (project) => project.projectId === actualId || project.legacyProjectId === actualId,
        )
    );
}

function projectManifest(manifest: FileSessionManifest, project: StoredSessionProject | null): FileSessionManifest {
    if (project && project.legacyProjectId === manifest.projectId) {
        const previousProjectId = manifest.projectId;
        manifest.projectId = project.projectId;
        for (const segment of manifest.segments) {
            if (segment.projectId === previousProjectId) segment.projectId = project.projectId;
        }
    }
    return manifest;
}

export function rootEvidence(project: FileSessionProject) {
    const currentRoot = project.currentRoot;
    let current = false;
    try {
        current = projects.inspect(currentRoot)?.id === project.projectId;
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const roots = [
        {
            enteredRoot: currentRoot,
            canonicalRoot: currentRoot,
            rootState: current ? "current" : "historical",
        },
    ];
    if (project.registeredRoot !== currentRoot) {
        roots.push({
            enteredRoot: project.registeredRoot,
            canonicalRoot: project.registeredRoot,
            rootState: "historical",
        });
    }
    return roots;
}

/** Open the current registered Session Project directory without creating or repairing storage. */
export function requireStoredSessionProjectRoot(baseDir: string, projectId: string): string {
    const project = relatedSessionProjects(baseDir, projectId).find((item) => !item.remote);
    if (!project) throw new Error("Session project is unavailable");
    const root = rootEvidence(sessionProjectView(project)).find((item) => item.rootState === "current")?.enteredRoot;
    if (!root || !statSync(root).isDirectory()) throw new Error("Session project root is unavailable");
    return root;
}

export function catalogedSession(manifest: FileSessionManifest) {
    const first = manifest.segments[0];
    const current = manifest.segments.find((segment) => segment.segmentId === manifest.currentSegmentId);
    if (!first || !current) throw new Error("Session manifest does not select a transcript segment");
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
        planAssociations: (manifest.planAssociations || []).map((association) => ({ ...association })),
    };
}

function mapManifestPaths(
    manifest: FileSessionManifest,
    transcriptPath: (path: string) => string,
    artifactPath: (path: string) => string,
): FileSessionManifest {
    return {
        ...manifest,
        segments: manifest.segments.map((segment) => ({
            ...segment,
            transcriptPath: transcriptPath(segment.transcriptPath),
        })),
        ...(manifest.artifacts && {
            artifacts: manifest.artifacts.map((artifact) => ({ ...artifact, path: artifactPath(artifact.path) })),
        }),
    };
}

function resolveManifestPaths(manifest: FileSessionManifest, sessionDir: string): FileSessionManifest {
    return mapManifestPaths(
        manifest,
        (path) => (path.startsWith("./") ? resolveSessionRelativePath(path, sessionDir) : path),
        (path) =>
            path.startsWith("session:./")
                ? resolveSessionRelativePath(path.slice("session:".length), sessionDir)
                : path,
    );
}

function writeRecoveryDescriptors(manifest: FileSessionManifest, stored: FileSessionManifest, path: string): void {
    for (const segment of manifest.segments) {
        try {
            const transcript = sessionTranscriptStoragePath(segment.transcriptPath, path);
            const descriptor = dirname(transcript) === sessionDirForManifestPath(path) ? stored : manifest;
            writeJsonAtomically(recoveryDescriptorPath(transcript), descriptor);
        } catch {
            // The primary manifest is already durable. A later successful
            // metadata write will refresh all redundant recovery descriptors.
        }
    }
}

interface LegacyManifestFields {
    activation?: import("@runwield/parsing/jsonc").JsonValue;
    generation?: import("@runwield/parsing/jsonc").JsonValue;
    fence?: number;
}

interface LegacySegmentFields {
    sealedAt?: string | null;
    sealedByteLength?: number | null;
    sealedDigestHex?: string | null;
    sealedTerminalEntryId?: string | null;
}

/** Read both formats without trusting writer state or rewriting the transcript. */
function parseSessionManifest(text: string): FileSessionManifest {
    const saved: FileSessionManifest & LegacyManifestFields = JSON.parse(text);
    if (
        !saved ||
        !isSessionManifestVersion(saved.version) ||
        typeof saved.runwieldSessionId !== "string" ||
        typeof saved.projectId !== "string" ||
        !Array.isArray(saved.segments)
    ) {
        throw new Error("Invalid Session manifest");
    }
    const { activation: _activation, generation: _generation, fence: _fence, ...manifest } = saved;
    const segments = manifest.segments
        .map((segment: FileSessionManifest["segments"][number] & LegacySegmentFields) => {
            const {
                sealedAt: _seal,
                sealedByteLength: _length,
                sealedDigestHex: _digest,
                sealedTerminalEntryId: _entry,
                ...saved
            } = segment;
            if (
                saved.runwieldSessionId !== manifest.runwieldSessionId ||
                saved.projectId !== manifest.projectId ||
                typeof saved.segmentId !== "string" ||
                typeof saved.piSessionId !== "string" ||
                typeof saved.transcriptPath !== "string" ||
                typeof saved.transcriptCwd !== "string" ||
                !Number.isInteger(saved.ordinal)
            ) {
                throw new Error("Invalid Session transcript segment");
            }
            return saved;
        })
        .sort((left, right) => left.ordinal - right.ordinal || left.segmentId.localeCompare(right.segmentId));
    if (!segments.some(({ segmentId }) => segmentId === manifest.currentSegmentId)) {
        throw new Error("Session manifest does not select a transcript segment");
    }
    const planAssociations = manifest.planAssociations?.map(
        ({
            committedGeneration: _generation,
            ...entry
        }: NonNullable<FileSessionManifest["planAssociations"]>[number] & {
            committedGeneration?: number | null;
        }) => entry,
    );
    return {
        ...manifest,
        version: FILE_SESSION_STORE_VERSION,
        segments,
        ...(planAssociations && { planAssociations }),
    };
}

function recoveryProject(baseDir: string, manifest: FileSessionManifest): StoredSessionProject | null {
    const originalTranscript = manifest.segments[0]?.transcriptPath;
    const projects = relatedSessionProjects(baseDir, manifest.projectId);
    if (!originalTranscript) return projects[0] ?? null;
    const directory = dirname(sessionStoragePath(originalTranscript, baseDir));
    return (
        projects.find((project) => project.sessionDirectory === directory) ??
        (projects.length === 1 ? projects[0] : null)
    );
}

function restoreManifest(path: string, manifest: FileSessionManifest): void {
    if (pathExists(path)) {
        try {
            const primary = parseSessionManifest(readFileSync(path, "utf8"));
            if (primary.runwieldSessionId === manifest.runwieldSessionId) return;
        } catch {
            // Preserve the damaged primary before restoring the descriptor.
        }
        try {
            renameSync(path, `${path}.damaged-${Date.now()}`);
        } catch {
            return;
        }
    }
    writeJsonAtomically(path, storedManifest(manifest, sessionDirForManifestPath(path)));
}

function restoreManifestsFromRecoveryDescriptors(sessionDir: string, onlySessionId?: string): void {
    for (const { runwieldSessionId, text } of readRecoveryDescriptors(sessionDir)) {
        if (onlySessionId && runwieldSessionId !== onlySessionId) continue;
        let candidate: FileSessionManifest;
        try {
            candidate = resolveManifestPaths(parseSessionManifest(text), sessionDir);
        } catch {
            continue;
        }
        // A repair transcript's descriptor still belongs to the original Project's bundle.
        const baseDir = dirname(sessionDir);
        const project = recoveryProject(baseDir, candidate);
        const identity = !project ? projects.byIdSync(candidate.projectId) : undefined;
        const ownerSessionDir = project?.sessionDirectory ?? (identity && projectSessionDirectory(identity));
        if (!ownerSessionDir || dirname(candidate.segments[0]?.transcriptPath ?? "") !== ownerSessionDir) continue;
        const path = manifestPath(ownerSessionDir, runwieldSessionId);
        restoreManifest(path, projectManifest(candidate, project));
    }
}

export function listManifests(
    sessionDir: string,
    readOnly = false,
    project?: StoredSessionProject,
): Array<{ path: string; manifest: FileSessionManifest; hasPrimaryManifest: boolean }> {
    if (!readOnly) restoreManifestsFromRecoveryDescriptors(sessionDir);
    return listSessionManifestFiles(sessionDir, readOnly).flatMap(({ path, text, hasPrimaryManifest }) => {
        const manifest = resolveManifestPaths(parseSessionManifest(text), sessionDir);
        if (
            project &&
            !hasPrimaryManifest &&
            recoveryProject(dirname(sessionDir), manifest)?.sessionDirectory !== sessionDir
        )
            return [];
        return [{ path, manifest: project ? projectManifest(manifest, project) : manifest, hasPrimaryManifest }];
    });
}

export function isCatalogedPlanningTranscript(
    directory: string,
    projectId: string,
    transcriptPath: string,
    transcriptCwd: string,
): boolean {
    const path = sessionStoragePath(transcriptPath, directory);
    return listManifests(directory, true).some(
        ({ manifest }) =>
            manifest.projectId === projectId &&
            manifest.segments.some(
                (segment) =>
                    segment.kind === "planning" &&
                    sessionStoragePath(segment.transcriptPath, directory) === path &&
                    segment.transcriptCwd === transcriptCwd,
            ),
    );
}

interface LocatedManifest {
    path: string;
    manifest: FileSessionManifest;
}

function selectManifest(baseDir: string, claims: LocatedManifest[]): LocatedManifest | null {
    if (claims.length <= 1) return claims[0] ?? null;
    const original = claims[0].manifest;
    const directory = dirname(sessionStoragePath(original.segments[0].transcriptPath, baseDir));
    const primary = claims.find((claim) => claim.path === manifestPath(directory, original.runwieldSessionId));
    if (
        !primary ||
        claims.some(
            ({ manifest }) => !isDeepStrictEqual(manifest, { ...primary.manifest, updatedAt: manifest.updatedAt }),
        )
    ) {
        throw new Error("Conflicting Session identity claims");
    }
    return primary;
}

function findManifestById(baseDir: string, runwieldSessionId: string, readOnly: boolean): LocatedManifest | null {
    const claims = listProjectsFromDisk(baseDir).flatMap((project) => {
        const sessionDir = sessionDirForProject(baseDir, project);
        return listManifests(sessionDir, readOnly, project).filter(
            ({ manifest }) =>
                manifest.runwieldSessionId === runwieldSessionId && manifest.projectId === project.projectId,
        );
    });
    return selectManifest(baseDir, claims);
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
 * saved by another RunWield surface remain visible without a catalog scan.
 */
export class FileSessionManifestCache {
    readonly #baseDir: string;
    readonly #manifests = new Map<string, CachedManifest>();
    readonly #manifestIdsByPath = new Map<string, string>();
    readonly #manifestIdsByTranscriptPath = new Map<string, string>();

    constructor(baseDir: string) {
        this.#baseDir = baseDir;
    }

    remember(path: string, manifest: FileSessionManifest): void {
        this.#cacheManifest(path, manifest, manifestFingerprint(path));
    }

    #cacheManifest(path: string, manifest: FileSessionManifest, fingerprint: ManifestFingerprint): void {
        const previous = this.#manifests.get(manifest.runwieldSessionId);
        if (previous) {
            if (previous.path !== path) this.#manifestIdsByPath.delete(previous.path);
            for (const segment of previous.manifest.segments) {
                this.#manifestIdsByTranscriptPath.delete(sessionStoragePath(segment.transcriptPath, this.#baseDir));
            }
        }
        this.#manifests.set(manifest.runwieldSessionId, { path, manifest: structuredClone(manifest), fingerprint });
        this.#manifestIdsByPath.set(path, manifest.runwieldSessionId);
        for (const segment of manifest.segments) {
            this.#manifestIdsByTranscriptPath.set(
                sessionStoragePath(segment.transcriptPath, this.#baseDir),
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
            const manifest = structuredClone(cached.manifest);
            return { path, manifest: this.#projectManifest(manifest, path) };
        }
        const manifest = resolveManifestPaths(
            parseSessionManifest(readFileSync(path, "utf8")),
            sessionDirForManifestPath(path),
        );
        if (manifest.runwieldSessionId !== basename(dirname(path))) {
            throw new Error(`Session manifest identity does not match its path: ${path}`);
        }
        this.#cacheManifest(path, manifest, fingerprint);
        return { path, manifest: this.#projectManifest(manifest, path) };
    }

    findByTranscriptPath(transcriptPath: string): { path: string; manifest: FileSessionManifest } | null {
        const resolvedTranscriptPath = sessionStoragePath(transcriptPath, this.#baseDir);
        const cachedId = this.#manifestIdsByTranscriptPath.get(resolvedTranscriptPath);
        const cached = cachedId ? this.#manifests.get(cachedId) : undefined;
        if (cached) {
            const found = this.#readRestoringPath(cached.path);
            if (
                found?.manifest.segments.some(
                    (segment) => sessionStoragePath(segment.transcriptPath, this.#baseDir) === resolvedTranscriptPath,
                )
            ) {
                return found;
            }
        }
        let recovery: FileSessionManifest;
        try {
            const transcript = sessionTranscriptStoragePath(resolvedTranscriptPath, this.#baseDir);
            recovery = resolveManifestPaths(
                parseSessionManifest(readFileSync(recoveryDescriptorPath(transcript), "utf8")),
                dirname(transcript),
            );
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        }
        if (
            !recovery.segments.some(
                (segment) => sessionStoragePath(segment.transcriptPath, this.#baseDir) === resolvedTranscriptPath,
            )
        )
            return null;
        const project = recoveryProject(this.#baseDir, recovery);
        if (!project) return null;
        const path = manifestPath(sessionDirForProject(this.#baseDir, project), recovery.runwieldSessionId);
        restoreManifest(path, projectManifest(recovery, project));
        return this.readPath(path);
    }

    resolve(
        runwieldSessionId: string,
        projectId?: string,
        readOnly = false,
    ): { path: string; manifest: FileSessionManifest } | null {
        if (
            !runwieldSessionId ||
            runwieldSessionId === "." ||
            runwieldSessionId === ".." ||
            basename(runwieldSessionId) !== runwieldSessionId ||
            runwieldSessionId.includes("\0")
        ) {
            return null;
        }
        const cached = this.#manifests.get(runwieldSessionId);
        let found: LocatedManifest | null;
        if (cached) {
            const claims = listProjectsFromDisk(this.#baseDir).flatMap((project) => {
                const path = manifestPath(sessionDirForProject(this.#baseDir, project), runwieldSessionId);
                if (path === cached.path || !pathExists(path)) return [];
                const other = this.readPath(path);
                return other?.manifest.projectId === project.projectId ? [other] : [];
            });
            const current = readOnly ? this.readPath(cached.path) : this.#readRestoringPath(cached.path);
            if (!current || (projectId && !sessionProjectMatches(this.#baseDir, current.manifest.projectId, projectId)))
                return null;
            claims.push(current);
            found = selectManifest(this.#baseDir, claims);
        } else if (projectId) {
            const claims = relatedSessionProjects(this.#baseDir, projectId).flatMap((project) => {
                const path = manifestPath(sessionDirForProject(this.#baseDir, project), runwieldSessionId);
                const item = readOnly ? this.readPath(path) : this.#readRestoringPath(path);
                return item?.manifest.projectId === project.projectId ? [item] : [];
            });
            found = selectManifest(this.#baseDir, claims);
        } else {
            found = findManifestById(this.#baseDir, runwieldSessionId, readOnly);
        }
        return found;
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
        restoreManifestsFromRecoveryDescriptors(sessionDirForManifestPath(path), basename(dirname(path)));
        return this.readPath(path);
    }

    requirePath(path: string): FileSessionManifest {
        const found = this.readPath(path);
        if (!found) throw new Error("Session manifest is unavailable");
        return found.manifest;
    }

    #projectManifest(manifest: FileSessionManifest, path: string): FileSessionManifest {
        return projectManifest(manifest, readStoredProject(this.#baseDir, sessionDirForManifestPath(path)));
    }
}

function storedManifest(manifest: FileSessionManifest, sessionDir: string): FileSessionManifest {
    return mapManifestPaths(
        manifest,
        (entry) => sessionRelativePath(entry, sessionDir),
        (entry) => {
            if (!isAbsolute(entry)) return entry;
            const path = sessionRelativePath(entry, sessionDir);
            return path.startsWith("./") ? `session:${path}` : path;
        },
    );
}

export function writeManifest(manifest: FileSessionManifest, path: string): void {
    manifest.updatedAt = new Date().toISOString();
    const sessionDir = sessionDirForManifestPath(path);
    const stored = storedManifest(manifest, sessionDir);
    writeJsonAtomically(path, stored);
    writeRecoveryDescriptors(manifest, stored, path);
}

export async function syncTranscriptFileAndParent(transcriptPath: string) {
    const file = await fsOpen(transcriptPath, constants.O_WRONLY);
    try {
        await file.sync();
    } finally {
        await file.close();
    }
    try {
        const dir = await fsOpen(dirname(transcriptPath), "r");
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    } catch {
        // Directory fsync is not available on every platform/filesystem. File fsync is still required.
    }
}
