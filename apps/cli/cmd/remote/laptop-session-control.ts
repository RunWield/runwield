import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { posix } from "node:path";
import type { RemoteProjectIdentity } from "./project-identity.ts";
import {
    readCommittedRemoteLineage,
    getRunWieldSessionsBaseDir,
    bindRemoteSessionProject,
    createRemoteRootTranscript,
    ensureRemoteProject,
    listProjectsFromDisk,
    readSessionProjectManifests,
    remoteSessionProjectMatches,
} from "@runwield/session-runtime/persistence/host";
import type {
    FileSessionManifest,
    FileSessionProject,
    RemoteSessionProjectBinding,
} from "@runwield/session-runtime/persistence";
import type { FileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { openFileSessionStore, type RemoteSessionOwner } from "@runwield/session-runtime/persistence/file-store";

import {
    buildProjectedSessionInfo,
    readCommittedSessionExport,
    summarizeResumableTranscript,
} from "@runwield/session-runtime/transcript";
import { serializeSessionTranscript, sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import {
    REMOTE_SESSION_IDENTITY_ENTRY,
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
    currentContents?: string;
    active?: true;
}

/** History follows only the committed current segment's parent chain. Hydration remains segment-local. */
function savedSession(project: FileSessionProject, manifest: FileSessionManifest): SavedRemoteSession | null {
    const generation = manifest.generation;
    if (!project.remote || manifest.archivedAt || !generation) return null;
    const { entries, currentContents } = readCommittedRemoteLineage(manifest);
    const contents = serializeSessionTranscript(entries);
    const resumed = summarizeResumableTranscript(entries);
    const info = buildProjectedSessionInfo(entries, {
        sessionId: manifest.runwieldSessionId,
        cwd: manifest.transcriptCwd,
        transcriptPath: "",
    });
    if (!resumed.firstMessage && !info.name) return null;
    return {
        summary: {
            id: manifest.runwieldSessionId,
            name: info.name || manifest.displayName || "",
            firstMessage: resumed.firstMessage || "",
            messageCount: resumed.messageCount,
            modified: generation.committedAt,
            generation: generation.generation,
        },
        targetLabel:
            project.remote.targetLabel ||
            `${project.remote.host.user}@${project.remote.host.hostname}:${project.remote.root}`,
        contents,
        currentContents,
        ...(manifest.activation.state === "active" ? { active: true } : {}),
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
                const session = savedSession(project, manifest);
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

/** Laptop lifecycle authority. The wire holds ids, never native proofs or file locators. */
export class LaptopSessionControl {
    readonly #ownerInstanceId = crypto.randomUUID();
    #closed = false;
    readonly #store: FileSessionStore;
    readonly #owners = new Map<string, RemoteSessionOwner>();
    readonly #rollovers = new Map<string, string>();
    #creating = new Set<string>();
    #admissions = new Map<string, SessionAdmission>();
    #operationAdmissions = new Map<string, string>();
    #settledAdmissions = new Set<string>();
    #binding?: RemoteSessionProjectBinding;

    #settleAdmission(admissionId: string): void {
        const admission = this.#admissions.get(admissionId);
        if (admission?.operation) this.#operationAdmissions.delete(admission.operation);
        this.#admissions.delete(admissionId);
        this.#settledAdmissions.add(admissionId);
        if (this.#settledAdmissions.size > MAX_SETTLED_ADMISSIONS) {
            this.#settledAdmissions.delete(this.#settledAdmissions.values().next().value!);
        }
    }

    #settleOperation(operation: string): void {
        this.#owners.delete(operation);
        for (const [prior, successor] of this.#rollovers) {
            if (successor === operation) this.#rollovers.delete(prior);
        }
        const admissionId = this.#operationAdmissions.get(operation);
        if (admissionId) this.#settleAdmission(admissionId);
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
                identity.cwd !== target.cwd || identity.executionAccountHome !== target.home ||
                (target.gitRoot && identity.checkoutRoot !== target.gitRoot) ||
                relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)
            ) throw new Error("Remote Project identity does not match this checkout.");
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
        this.#owners.delete(input.operation);
        this.#operationAdmissions.delete(input.operation);
        const admission = admissionId ? this.#admissions.get(admissionId) : undefined;
        if (this.#closed || !admission || admission.cancelled) {
            successor.markUncertain();
            throw new Error("Session rollover was cancelled");
        }
        for (const [prior, current] of this.#rollovers) {
            if (current === input.operation) this.#rollovers.set(prior, successor.operation);
        }
        this.#rollovers.set(input.operation, successor.operation);
        admission.operation = successor.operation;
        this.#owners.set(successor.operation, successor);
        this.#operationAdmissions.set(successor.operation, admissionId!);
        return response;
    }

    #projectMatches(project: FileSessionProject): boolean {
        return remoteSessionProjectMatches(project, this.connection.target, this.#binding);
    }

    #locate(sessionId: string) {
        for (const project of listProjectsFromDisk(this.#store.path).filter((project) =>
            this.#projectMatches(project),
        )) {
            if (readSessionProjectManifests(project).some((manifest) => manifest.runwieldSessionId === sessionId))
                return project;
        }
        throw new Error("Session does not belong to this remote target");
    }

    async handle(input: RemoteSessionControlRequest): Promise<RemoteSessionControlResponse> {
        validateSessionControlRequest(input);
        if (this.#closed) throw new Error("Session connection is closed");
        const store = this.#store;
        if (input.kind === "export") {
            const project = this.#locate(input.sessionId);
            const manifest = store.readSessionManifest(input.sessionId, project.projectId);
            if (!manifest) throw new Error("Session Manifest is unavailable.");
            return { exported: await readCommittedSessionExport(manifest, input.sessionId) };
        }
        if (input.kind === "list") {
            // A first interrupted turn can have saved entries but no published
            // generation yet. Connected discovery repairs it; offline viewing
            // remains a read of published evidence only.
            const projects = listProjectsFromDisk(store.path).filter((project) => this.#projectMatches(project));
            for (const project of projects) {
                for (const manifest of readSessionProjectManifests(project)) {
                    if (manifest.generation || (input.sessionId && input.sessionId !== manifest.runwieldSessionId)) {
                        continue;
                    }
                    const state = store.inspectSessionActivation(manifest.runwieldSessionId).activation?.state;
                    if (state === "uncertain" || state === "reconcile_required") {
                        store.recoverRemoteSession(manifest.runwieldSessionId, this.#ownerInstanceId);
                    }
                }
            }
            if (input.sessionId) this.#locate(input.sessionId);
            return {
                sessions: listSavedRemoteSessions(store.path, {
                    directories: projects.map((project) => project.sessionDirectory),
                    sessionId: input.sessionId,
                }).map((saved) => ({
                    ...saved.summary,
                    ...(input.sessionId
                        ? { contents: saved.contents, ...(saved.active ? { active: true as const } : {}) }
                        : {}),
                })),
            };
        }
        if (input.kind === "markUncertain" && "admissionId" in input) {
            const admission = this.#admissions.get(input.admissionId);
            if (!admission) {
                // Cancellation can arrive before the admitting HTTP request.
                this.#settleAdmission(input.admissionId);
                return {};
            }
            admission.cancelled = true;
            if (admission.operation) {
                try {
                    this.#owners.get(admission.operation)?.markUncertain();
                } finally {
                    this.#settleOperation(admission.operation);
                }
            }
            // An acquisition still in progress must release its proof when it completes.
            return {};
        }
        if (input.kind === "checkpoint" || input.kind === "markUncertain") {
            const operation =
                input.kind === "markUncertain"
                    ? this.#rollovers.get(input.operation) || input.operation
                    : input.operation;
            const owner = this.#owners.get(operation);
            if (!owner) throw new Error("Stale Session operation");
            try {
                if (input.kind === "checkpoint") owner.checkpoint();
                else owner.markUncertain();
            } catch (error) {
                owner.markUncertain();
                throw error;
            } finally {
                this.#settleOperation(operation);
            }
            return {};
        }
        const payload = JSON.stringify(
            input.kind === "create"
                ? [input.kind, input.sessionId, input.name]
                : { kind: input.kind, sessionId: input.sessionId, expectedGeneration: input.expectedGeneration },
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
            let proof;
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
                    const { transcriptPath, timestamp } = createRemoteRootTranscript(store.path, {
                        project,
                        piSessionId: input.sessionId,
                        headerVersion: CURRENT_SESSION_VERSION,
                        cwd: this.connection.target.cwd,
                    });
                    const acquired = await store.ensureSessionCatalogRecordAndAcquire({
                        locator: {
                            projectId: project.projectId,
                            piSessionId: input.sessionId,
                            transcriptPath,
                            transcriptCwd: this.connection.target.cwd,
                            source: "created",
                            idFactory: () => input.sessionId,
                        },
                        activation: {
                            ownerInstanceId: this.#ownerInstanceId,
                            ownerProcessKind: "tui",
                            phase: "preparing",
                        },
                    });
                    proof = acquired.proof;
                    const initial = store.readActiveSessionTranscript(proof);
                    store.writeActiveSessionTranscript(
                        proof,
                        initial +
                            serializeSessionTranscript([
                                {
                                    type: "custom",
                                    id: crypto.randomUUID(),
                                    parentId: null,
                                    timestamp,
                                    customType: REMOTE_SESSION_IDENTITY_ENTRY,
                                    data: {
                                        projectId: project.projectId,
                                        currentSegmentId: acquired.segment.segmentId,
                                    },
                                },
                            ]),
                        sessionDigest(initial),
                    );
                } catch (error) {
                    if (proof) store.markSessionUncertain(proof, { reason: "remote_save_uncertain" });
                    throw error;
                } finally {
                    this.#creating.delete(input.sessionId);
                }
            } else {
                const project = this.#locate(input.sessionId);
                const boundProject = this.#bind(project);
                const state = store.inspectSessionActivation(input.sessionId);
                if (state.activation && ["uncertain", "reconcile_required"].includes(state.activation.state)) {
                    store.recoverRemoteSession(input.sessionId, this.#ownerInstanceId);
                }
                proof = store.acquireSessionActivation({
                    runwieldSessionId: input.sessionId,
                    projectId: boundProject.projectId,
                    ownerInstanceId: this.#ownerInstanceId,
                    ownerProcessKind: "tui",
                    phase: "preparing",
                });
                if (input.expectedGeneration !== undefined && proof.expectedGeneration !== input.expectedGeneration) {
                    store.releaseUnchangedActivation(proof);
                    return { refreshRequired: true };
                }
            }
            try {
                if (this.#closed || admission.cancelled) throw new Error("Session admission was cancelled");
                const owner = store.createRemoteSessionOwner(proof);
                this.#owners.set(owner.operation, owner);
                admission.operation = owner.operation;
                this.#operationAdmissions.set(owner.operation, input.admissionId);
                return { operation: owner.operation };
            } catch (error) {
                try {
                    store.markSessionUncertain(proof, { reason: "remote_save_uncertain" });
                } catch {
                    /* Preserve acquisition failure. */
                }
                throw error;
            }
        } finally {
            if (!admission.operation) this.#settleAdmission(input.admissionId);
        }
    }

    close(): void {
        this.#closed = true;
        for (const admission of this.#admissions.values()) admission.cancelled = true;
        try {
            for (const [operation, owner] of this.#owners) {
                try {
                    owner.markUncertain();
                } finally {
                    this.#settleOperation(operation);
                }
            }
        } finally {
            this.#store.close();
        }
    }
}
