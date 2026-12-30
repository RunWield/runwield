import { statSync } from "node:fs";
import { dirname } from "node:path";
import { sessionStoragePath } from "@runwield/session-files";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { posix } from "node:path";
import type { RemoteProjectIdentity } from "./project-identity.ts";
import {
    readSavedRemoteTranscripts,
    getRunWieldSessionsBaseDir,
    bindRemoteSessionProject,
    createRemoteRootTranscript,
    ensureRemoteProject,
    listProjectsFromDisk,
    readCatalogSafeRootSessionLocator,
    readSessionProjectManifests,
    remoteSessionProjectMatches,
    type StoredSessionProject,
} from "@runwield/session-runtime/persistence/host";
import type {
    FileSessionManifest,
    FileSessionProject,
    RemoteSessionProjectBinding,
    SessionTranscriptSegment,
} from "@runwield/session-runtime/persistence";
import type { FileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { openFileSessionStore, type RemoteSessionOwner } from "@runwield/session-runtime/persistence/file-store";

import {
    buildProjectedSessionInfo,
    readSavedSessionExport,
    summarizeResumableTranscript,
} from "@runwield/session-runtime/transcript";
import { serializeSessionTranscript } from "@runwield/session-runtime/persistence/jsonl";
import {
    type RemoteSessionControlRequest,
    type RemoteSessionControlResponse,
    type RemoteSessionRequest,
    type RemoteSessionSummary,
    validateSessionControlRequest,
} from "@runwield/session-runtime/remote";
import type { ResolvedRemoteTarget } from "./target.ts";

export interface LaptopSessionTarget {
    baseDir?: string;
    target: ResolvedRemoteTarget;
    targetLabel: string;
}
export interface SavedRemoteSession {
    summary: RemoteSessionSummary;
    targetLabel: string;
    contents: string;
}

/** Project saved history across segments. The live channel still uses one segment. */
function manifestBelongsToProject(project: StoredSessionProject, manifest: FileSessionManifest) {
    return (
        manifest.projectId === project.projectId &&
        manifest.segments.every(
            ({ transcriptPath }) =>
                dirname(sessionStoragePath(transcriptPath, project.sessionDirectory)) === project.sessionDirectory,
        )
    );
}

function savedSession(
    project: StoredSessionProject,
    manifest: FileSessionManifest,
    includeEmpty: boolean,
): SavedRemoteSession | null {
    if (!project.remote || manifest.archivedAt || !manifestBelongsToProject(project, manifest)) return null;
    const { entries } = readSavedRemoteTranscripts(manifest);
    const contents = serializeSessionTranscript(entries);
    const resumed = summarizeResumableTranscript(entries);
    const info = buildProjectedSessionInfo(entries, {
        sessionId: manifest.runwieldSessionId,
        cwd: manifest.transcriptCwd,
        transcriptPath: "",
    });
    if (!includeEmpty && !resumed.firstMessage && !info.name) return null;
    const modified = Math.max(
        Date.parse(manifest.updatedAt),
        ...manifest.segments.map((segment) => statSync(segment.transcriptPath).mtimeMs),
    );
    return {
        summary: {
            id: manifest.runwieldSessionId,
            name: info.name || manifest.displayName || "",
            firstMessage: resumed.firstMessage || "",
            messageCount: resumed.messageCount,
            modified: new Date(modified).toISOString(),
        },
        targetLabel:
            project.remote.targetLabel ||
            `${project.remote.host.user}@${project.remote.host.hostname}:${project.remote.root}`,
        contents,
    };
}

interface SavedRemoteSessionScope {
    directories: string[];
    sessionId?: string;
}

export function listSavedRemoteSessions(
    baseDir = getRunWieldSessionsBaseDir(),
    scope?: SavedRemoteSessionScope,
): SavedRemoteSession[] {
    const saved: SavedRemoteSession[] = [];
    for (const project of listProjectsFromDisk(baseDir).filter(
        (project) => project.remote && (!scope || scope.directories.includes(project.sessionDirectory)),
    )) {
        for (const manifest of readSessionProjectManifests(project)) {
            if (scope?.sessionId && manifest.runwieldSessionId !== scope.sessionId) continue;
            try {
                const session = savedSession(project, manifest, Boolean(scope?.sessionId));
                if (session) saved.push(session);
            } catch {
                // A global history list does not invent content from damaged evidence.
            }
        }
    }
    return saved.sort((left, right) => right.summary.modified.localeCompare(left.summary.modified));
}

interface SessionAdmission {
    payload: string;
    cancelled: boolean;
    operation?: string;
}

/** Recent terminal admissions are tombstones, not replayable results. */
const MAX_SETTLED_ADMISSIONS = 1024;

/** Opens channels for the authenticated target. The wire never holds laptop file locators. */
export class LaptopSessionControl {
    #closed = false;
    readonly #store: FileSessionStore;
    readonly #owners = new Map<string, RemoteSessionOwner>();
    #creating = new Set<string>();
    #admissions = new Map<string, SessionAdmission>();
    #operationAdmissions = new Map<string, string>();
    #settledAdmissions = new Set<string>();
    #binding?: RemoteSessionProjectBinding;

    #settleAdmission(admissionId: string): void {
        this.#admissions.delete(admissionId);
        this.#settledAdmissions.add(admissionId);
        if (this.#settledAdmissions.size > MAX_SETTLED_ADMISSIONS) {
            this.#settledAdmissions.delete(this.#settledAdmissions.values().next().value!);
        }
    }

    async #closeAdmission(admissionId: string): Promise<void> {
        const admission = this.#admissions.get(admissionId);
        if (admission) admission.cancelled = true;
        const owners = [...this.#operationAdmissions].filter(([, ownerAdmission]) => ownerAdmission === admissionId);
        await Promise.all(
            owners.map(async ([operation]) => {
                const owner = this.#owners.get(operation);
                owner?.close();
                await owner?.awaitRolloverSettlement();
                this.#owners.delete(operation);
                this.#operationAdmissions.delete(operation);
            }),
        );
        this.#settleAdmission(admissionId);
    }

    constructor(readonly connection: LaptopSessionTarget) {
        this.#store = openFileSessionStore({ baseDir: connection.baseDir });
    }

    /** Only the trusted launcher supplies evidence; Session HTTP requests cannot bind identities. */
    bindProjectIdentity(identity: RemoteProjectIdentity | null): void {
        if (this.#closed) throw new Error("Session connection is closed");
        const { target } = this.connection;
        if (identity) {
            const relative = posix.relative(identity.checkoutRoot, target.cwd);
            if (
                identity.cwd !== target.cwd ||
                identity.executionAccountHome !== target.home ||
                (target.gitRoot && identity.checkoutRoot !== target.gitRoot) ||
                relative === ".." ||
                relative.startsWith("../") ||
                posix.isAbsolute(relative)
            )
                throw new Error("Remote Project identity does not match this checkout.");
        }
        this.#binding = identity
            ? {
                  projectId: identity.projectId,
                  personalOwnerIdentity: identity.personalOwner.identity,
                  executionAccountHome: identity.executionAccountHome,
                  checkoutRoot: identity.checkoutRoot,
                  checkoutDirectory: identity.checkoutDirectory,
              }
            : undefined;
    }

    #bind(project: FileSessionProject): FileSessionProject {
        return this.#binding
            ? bindRemoteSessionProject(
                  this.#store.path,
                  project,
                  this.connection.target,
                  this.#binding,
                  this.connection.targetLabel,
              )
            : project;
    }

    handleSave(input: RemoteSessionRequest) {
        const owner = this.#owners.get(input.operation);
        if (!owner || this.#closed) throw new Error("Stale Session operation");
        if (input.kind === "rollover") return this.#rollover(input, owner);
        return owner.handle(input);
    }

    async #rollover(input: RemoteSessionRequest, owner: RemoteSessionOwner) {
        const admissionId = this.#operationAdmissions.get(input.operation);
        const { successor, response } = await owner.handleRollover(input);
        const admission = admissionId ? this.#admissions.get(admissionId) : undefined;
        if (this.#closed || !admission || admission.cancelled) {
            successor.close();
            throw new Error("Session rollover was cancelled");
        }
        // Keep the predecessor's receipts available until this channel closes.
        if (!this.#owners.has(successor.operation)) {
            this.#owners.set(successor.operation, successor);
            this.#operationAdmissions.set(successor.operation, admissionId!);
        }
        return response;
    }

    #projectMatches(project: FileSessionProject): boolean {
        return remoteSessionProjectMatches(project, this.connection.target, this.#binding);
    }

    #locate(sessionId: string) {
        for (const project of listProjectsFromDisk(this.#store.path).filter((project) =>
            this.#projectMatches(project),
        )) {
            const manifest = readSessionProjectManifests(project).find(
                (item) => item.runwieldSessionId === sessionId && manifestBelongsToProject(project, item),
            );
            if (manifest) return { project, manifest };
        }
        throw new Error("Session does not belong to this remote target");
    }

    async handle(input: RemoteSessionControlRequest): Promise<RemoteSessionControlResponse> {
        validateSessionControlRequest(input);
        if (this.#closed) throw new Error("Session connection is closed");
        const store = this.#store;
        if (input.kind === "export") {
            const { manifest } = this.#locate(input.sessionId);
            return { exported: await readSavedSessionExport(manifest, input.sessionId) };
        }
        if (input.kind === "list") {
            const projects = listProjectsFromDisk(store.path).filter((project) => this.#projectMatches(project));
            if (input.sessionId) this.#locate(input.sessionId);
            return {
                sessions: listSavedRemoteSessions(store.path, {
                    directories: projects.map((project) => project.sessionDirectory),
                    sessionId: input.sessionId,
                }).map((saved) => ({
                    ...saved.summary,
                    ...(input.sessionId ? { contents: saved.contents } : {}),
                })),
            };
        }
        if (input.kind === "close") {
            const admissionId =
                "admissionId" in input ? input.admissionId : this.#operationAdmissions.get(input.operation);
            if (admissionId) await this.#closeAdmission(admissionId);
            return {};
        }
        const payload = JSON.stringify(
            input.kind === "create"
                ? [input.kind, input.sessionId, input.name]
                : [input.kind, input.sessionId, input.rollover],
        );
        if (this.#settledAdmissions.has(input.admissionId)) throw new Error("Session admission is settled");
        const prior = this.#admissions.get(input.admissionId);
        if (prior) {
            if (prior.payload !== payload) throw new Error("Conflicting Session admission identity");
            if (prior.cancelled || !prior.operation) throw new Error("Session admission is not available");
            return { operation: prior.operation };
        }
        const admission: SessionAdmission = { payload, cancelled: false };
        this.#admissions.set(input.admissionId, admission);
        try {
            let transcript: SessionTranscriptSegment | undefined;
            if (input.kind === "create") {
                if (this.#creating.has(input.sessionId)) throw new Error("Session creation is already running");
                this.#creating.add(input.sessionId);
                try {
                    let project =
                        listProjectsFromDisk(store.path).find((project) => this.#projectMatches(project)) ??
                        ensureRemoteProject(
                            store.path,
                            this.connection.target.host,
                            this.connection.target,
                            undefined,
                            this.connection.targetLabel,
                            this.#binding,
                        );
                    if (!this.#projectMatches(project)) throw new Error("Remote Session Project identity changed.");
                    project = this.#bind(project);
                    const { transcriptPath } = createRemoteRootTranscript(store.path, {
                        project,
                        piSessionId: input.sessionId,
                        headerVersion: CURRENT_SESSION_VERSION,
                        cwd: this.connection.target.cwd,
                    });
                    await store.ensureSessionCatalogRecord({
                        projectId: project.projectId,
                        piSessionId: input.sessionId,
                        transcriptPath,
                        transcriptCwd: this.connection.target.cwd,
                        source: "created",
                        idFactory: () => input.sessionId,
                    });
                    transcript = store
                        .readSessionManifest(input.sessionId, project.projectId)
                        ?.segments.find((segment) => segment.transcriptPath === transcriptPath);
                } finally {
                    this.#creating.delete(input.sessionId);
                }
            } else {
                const { project, manifest } = this.#locate(input.sessionId);
                const bound = this.#bind(project);
                if (!manifest.archivedAt) {
                    const recovery = input.rollover;
                    const successor =
                        recovery &&
                        manifest.segments.find((segment) => segment.segmentId === recovery.successorSegmentId);
                    if (successor && successor.lineageParentSegmentId !== recovery?.predecessorSegmentId)
                        throw new Error("Saved rollover successor does not match its predecessor");
                    const selected =
                        successor ??
                        manifest.segments.find(
                            (segment) =>
                                segment.segmentId === (recovery?.predecessorSegmentId ?? manifest.currentSegmentId),
                        );
                    if (selected) {
                        const locator = await readCatalogSafeRootSessionLocator({
                            cwd: selected.transcriptCwd,
                            sessionDir: project.sessionDirectory,
                            sessionPath: selected.transcriptPath,
                        });
                        if (
                            locator.piSessionId === selected.piSessionId &&
                            locator.headerCwd === selected.transcriptCwd
                        ) {
                            transcript = { ...selected, projectId: bound.projectId };
                        }
                    }
                }
            }
            if (this.#closed || admission.cancelled) throw new Error("Session admission was cancelled");
            if (!transcript) throw new Error("Selected Session transcript is unavailable");
            const owner = store.createRemoteSessionOwner(transcript);
            this.#owners.set(owner.operation, owner);
            admission.operation = owner.operation;
            this.#operationAdmissions.set(owner.operation, input.admissionId);
            return { operation: owner.operation };
        } finally {
            if (!admission.operation) this.#settleAdmission(input.admissionId);
        }
    }

    close(): void {
        this.#closed = true;
        for (const admissionId of this.#admissions.keys()) void this.#closeAdmission(admissionId);
        this.#store.close();
    }
}
