import type { ManifestPlanAssociation } from "../plan-association.ts";
/**
 * @module session-runtime/persistence/file-session-control
 * Operation-scoped writer locks, generation publication, and explicit recovery.
 */

import { sessionStoragePath, sessionTranscriptStoragePath } from "@runwield/session-files";
import { linkPublishingSessionPlans } from "./session-plan-registry.ts";
import { readPlanReviewSegmentImages } from "./session-attachments.ts";
import { readFileSync, openSync, closeSync, writeSync, fsyncSync } from "node:fs";
import { dirname } from "node:path";
import { openNativeFileLock } from "@runwield/resources/fs";
import { requireLocalSessionWriter } from "./local-writer.ts";
import {
    decodeSessionTranscript,
    inspectRecoverableSessionTranscript,
    inspectSessionTranscript,
    sessionDigest,
} from "./session-jsonl.ts";
import { requestWorkspaceSearchRefreshSync } from "@runwield/resources/workspace-search-refresh";
import {
    activationView,
    assertProof,
    committedTranscriptMatches,
    generationView,
    idleActivation,
    markRecoveryAfterAbandonedWriter,
    reconcilePendingTranscriptMigration,
    releaseHeldLock,
    requireHeldLock,
} from "./file-session-activation-state.ts";
import {
    bundleDir,
    catalogedSession,
    ensurePrivateDir,
    FILE_SESSION_STORE_VERSION,
    FileSessionManifestCache,
    readStoredProject,
    isoNow,
    lockPath,
    sessionDirForManifestPath,
    sessionDirForSuccessor,
    sessionProjectMatches,
    writeTextAtomically,
} from "./file-session-storage.ts";
import type {
    FileActivationProof,
    FileSessionManifest,
    NativeSessionFileStore,
    HeldFileLock,
    RolloverCommitResult,
    RolloverOptions,
    SessionArtifactReference,
    SessionControlSnapshot,
    SessionRecoveryOptions,
    TranscriptEvidence,
} from "./file-session-store-types.ts";

interface FileSessionControlOptions {
    baseDir: string;
    locks: Map<string, HeldFileLock>;
    manifests: FileSessionManifestCache;
    now?: () => string;
}

function stampPendingPlanAssociations(manifest: FileSessionManifest, generation: number): void {
    manifest.planAssociations = (manifest.planAssociations || []).map((association) =>
        association.committedGeneration === null ? { ...association, committedGeneration: generation } : association,
    );
}

function dropPendingPlanAssociations(manifest: FileSessionManifest): void {
    manifest.planAssociations = (manifest.planAssociations || []).filter(
        (association) => association.committedGeneration !== null,
    );
}

type FileSessionControl = Pick<
    NativeSessionFileStore,
    | "readActiveSessionTranscript"
    | "inspectActiveSessionTranscript"
    | "inspectSettledSessionTranscript"
    | "writeActiveSessionTranscript"
    | "migrateActiveSessionTranscript"
    | "archiveSession"
    | "unarchiveSession"
    | "inspectSessionActivation"
    | "acquireSessionActivation"
    | "changeSessionActivationPhase"
    | "registerSessionArtifact"
    | "stagePlanAssociation"
    | "recordLastPlanReview"
    | "publishGenerationAndRelease"
    | "publishLocalSessionGeneration"
    | "releaseUnchangedActivation"
    | "recoverSessionControl"
    | "recoverLocalSessionControl"
    | "recoverNativeSession"
    | "markSessionReconcileRequired"
    | "markSessionUncertain"
    | "markSessionReconcileRequiredWithProof"
    | "commitSegmentRolloverAndPublish"
    | "commitLocalSegmentRollover"
>;

interface PreparedPublication<Result> {
    manifest: FileSessionManifest;
    path: string;
    commit(): Result;
    release(): void;
}

function publishPrepared<Result>(publication: PreparedPublication<Result>): Result {
    try {
        return publication.commit();
    } finally {
        publication.release();
    }
}

async function publishPreparedLocal<Result>(publication: PreparedPublication<Result>): Promise<Result> {
    try {
        // The Session lock remains held from validation through publication.
        // Record the links before exposing a generation that refers to them.
        await linkPublishingSessionPlans(publication.manifest, publication.path);
        return publication.commit();
    } finally {
        publication.release();
    }
}

export function createFileSessionControl(options: FileSessionControlOptions): FileSessionControl {
    const { locks, manifests } = options;

    function refreshLocalProject(path: string, manifest: FileSessionManifest): void {
        const project = readStoredProject(options.baseDir, sessionDirForManifestPath(path));
        if (project?.projectId === manifest.projectId && !project.remote)
            requestWorkspaceSearchRefreshSync(project.currentRoot);
    }

    function setArchiveState(runwieldSessionId: string, projectId: string | undefined, archived: boolean) {
        const found = manifests.resolve(runwieldSessionId, projectId);
        if (!found || (projectId && !sessionProjectMatches(options.baseDir, found.manifest.projectId, projectId))) {
            throw new Error("Session identity is unavailable");
        }
        const file = openNativeFileLock(lockPath(sessionDirForManifestPath(found.path), runwieldSessionId));
        try {
            if (!file.tryLockSync(true)) throw new Error("Session is open in another RunWield surface");
            try {
                const manifest = manifests.requirePath(found.path);
                if (
                    manifest.version !== FILE_SESSION_STORE_VERSION ||
                    manifest.runwieldSessionId !== runwieldSessionId ||
                    (projectId && !sessionProjectMatches(options.baseDir, manifest.projectId, projectId))
                ) {
                    throw new Error("Session identity is unavailable");
                }
                if (manifest.activation.state === "active") {
                    markRecoveryAfterAbandonedWriter(manifest, isoNow(options.now), options.baseDir);
                    manifests.write(manifest, found.path);
                }
                if (["uncertain", "reconcile_required"].includes(manifest.activation.state)) {
                    throw new Error(`Session requires recovery: ${manifest.activation.blockedReason || "unknown"}`);
                }
                if (Boolean(manifest.archivedAt) !== archived) {
                    manifest.archivedAt = archived ? isoNow(options.now) : null;
                    manifests.write(manifest, found.path);
                }
                return catalogedSession(manifest);
            } finally {
                file.unlockSync();
            }
        } finally {
            file.close();
        }
    }

    function activeTranscript(proof: FileActivationProof) {
        requireLocalSessionWriter();
        const held = requireHeldLock(locks, proof);
        const manifest = manifests.requirePath(held.manifestPath);
        assertProof(manifest, proof);
        if (manifest.activation.pendingMigration) throw new Error("Session migration must settle before writing");
        if (manifest.runwieldSessionId !== proof.runwieldSessionId || manifest.projectId !== proof.projectId) {
            throw new Error("Session writer identity was rejected");
        }
        const segment = manifest.segments.find((item) => item.segmentId === manifest.currentSegmentId);
        if (!segment || segment.sealedAt || segment.segmentId !== proof.expectedCurrentSegmentId) {
            throw new Error("Session segment is not writable");
        }
        return sessionTranscriptStoragePath(segment.transcriptPath, options.baseDir);
    }

    function inspectSessionActivation(runwieldSessionId: string, projectId?: string): SessionControlSnapshot {
        const found = manifests.resolve(runwieldSessionId, projectId);
        if (!found) return { activation: null, generation: null };
        let manifest = found.manifest;
        if (manifest.activation.state === "active" || manifest.activation.pendingMigration) {
            const sessionDir = sessionDirForManifestPath(found.path);
            const file = openNativeFileLock(lockPath(sessionDir, manifest.runwieldSessionId));
            try {
                if (file.tryLockSync(true)) {
                    try {
                        manifest = manifests.requirePath(found.path);
                        if (
                            manifest.runwieldSessionId !== runwieldSessionId ||
                            manifest.projectId !== found.manifest.projectId
                        ) {
                            throw new Error("Session identity is unavailable");
                        }
                        markRecoveryAfterAbandonedWriter(manifest, isoNow(options.now), options.baseDir);
                        manifests.write(manifest, found.path);
                    } finally {
                        file.unlockSync();
                    }
                }
            } finally {
                file.close();
            }
        }
        return { activation: activationView(manifest), generation: generationView(manifest) };
    }

    function prepareRecovery(
        recoveryOptions: Omit<SessionRecoveryOptions, "transcriptEvidence">,
        suppliedEvidence?: TranscriptEvidence,
    ): PreparedPublication<SessionControlSnapshot> {
        const found = manifests.resolve(recoveryOptions.runwieldSessionId, recoveryOptions.projectId);
        if (!found) throw new Error("Session identity is unavailable");
        const sessionDir = sessionDirForManifestPath(found.path);
        const file = openNativeFileLock(lockPath(sessionDir, found.manifest.runwieldSessionId));
        if (!file.tryLockSync(true)) {
            file.close();
            throw new Error("Session is still open in another RunWield surface");
        }
        const release = () => {
            file.unlockSync();
            file.close();
        };
        try {
            const manifest = manifests.requirePath(found.path);
            if (manifest.fence !== recoveryOptions.expectedFence) {
                throw new Error("Session recovery information changed; refresh and retry");
            }
            if ((manifest.generation?.generation ?? null) !== recoveryOptions.expectedGeneration) {
                throw new Error("Session recovery generation changed; refresh and retry");
            }
            const expectedSegment = recoveryOptions.expectedCurrentSegmentId ?? manifest.currentSegmentId;
            if (expectedSegment !== manifest.currentSegmentId) {
                throw new Error("Session recovery segment changed; refresh and retry");
            }
            if (
                manifest.runwieldSessionId !== recoveryOptions.runwieldSessionId ||
                manifest.projectId !== found.manifest.projectId
            ) {
                throw new Error("Session identity is unavailable");
            }
            if (!suppliedEvidence && !["uncertain", "reconcile_required"].includes(manifest.activation.state)) {
                throw new Error("Session is not awaiting recovery");
            }
            const current = manifest.segments.find((segment) => segment.segmentId === manifest.currentSegmentId);
            if (!current) throw new Error("Session recovery transcript is unavailable");
            const transcriptPath = sessionTranscriptStoragePath(current.transcriptPath, options.baseDir);
            const bytes = readFileSync(transcriptPath);
            const digestHex = sessionDigest(bytes);
            const recovered = suppliedEvidence ? null : inspectRecoverableSessionTranscript(bytes);
            let evidence = suppliedEvidence ?? {
                byteLength: bytes.byteLength,
                digestHex,
                terminalEntryId: recovered?.terminalEntryId ?? null,
            };
            if (recoveryOptions.expectedGeneration === null) {
                const baselineByteLength = manifest.activation.baselineByteLength;
                const baselineDigestHex = manifest.activation.baselineDigestHex;
                if (baselineByteLength === null || baselineByteLength === undefined || !baselineDigestHex) {
                    throw new Error("Initial Session recovery baseline is unavailable");
                }
                const baselineBytes = bytes.subarray(0, baselineByteLength);
                if (
                    baselineBytes.byteLength !== baselineByteLength ||
                    sessionDigest(baselineBytes) !== baselineDigestHex
                ) {
                    throw new Error("Initial Session recovery baseline changed; recovery is blocked");
                }
            } else {
                const committed = manifest.generation;
                if (!committed || bytes.byteLength < committed.byteLength) {
                    throw new Error("Committed Session recovery baseline is unavailable");
                }
                const committedBytes = bytes.subarray(0, committed.byteLength);
                if (sessionDigest(committedBytes) !== committed.digestHex) {
                    throw new Error("Committed Session recovery baseline changed; recovery is blocked");
                }
            }
            if (bytes.byteLength !== evidence.byteLength || digestHex !== evidence.digestHex) {
                throw new Error("Session recovery transcript changed; refresh and retry");
            }
            if (suppliedEvidence && bytes.at(-1) === 10) decodeSessionTranscript(bytes);
            if (bytes.at(-1) !== 10) {
                const retainedTranscript = recovered ?? inspectRecoverableSessionTranscript(bytes);
                const retained = new TextEncoder().encode(retainedTranscript.contents);
                const baselineLength = manifest.generation?.byteLength ?? manifest.activation.baselineByteLength ?? 0;
                if (retained.length < baselineLength) {
                    throw new Error("Recovery cannot discard saved baseline bytes");
                }
                writeTextAtomically(transcriptPath, retainedTranscript.contents);
                evidence = {
                    byteLength: retained.length,
                    digestHex: sessionDigest(retained),
                    terminalEntryId: retainedTranscript.terminalEntryId,
                };
            }
            const now = isoNow(recoveryOptions.now || options.now);
            const generation = recoveryOptions.expectedGeneration === null ? 0 : recoveryOptions.expectedGeneration + 1;
            manifest.fence += 1;
            manifest.generation = {
                runwieldSessionId: manifest.runwieldSessionId,
                projectId: manifest.projectId,
                generation,
                evidenceVersion: evidence.evidenceVersion || 1,
                digestAlgorithm: evidence.digestAlgorithm || "sha256",
                byteLength: evidence.byteLength,
                terminalEntryId: evidence.terminalEntryId ?? null,
                digestHex: evidence.digestHex,
                operationId: recoveryOptions.operationId || crypto.randomUUID(),
                fence: manifest.fence,
                currentSegmentId: manifest.currentSegmentId,
                committedAt: now,
            };
            manifest.activation = idleActivation(manifest);
            stampPendingPlanAssociations(manifest, generation);
            return {
                manifest,
                path: found.path,
                commit() {
                    manifests.write(manifest, found.path);
                    refreshLocalProject(found.path, manifest);
                    return { activation: activationView(manifest), generation: generationView(manifest) };
                },
                release,
            };
        } catch (error) {
            release();
            throw error;
        }
    }

    function prepareCheckpoint(
        proof: FileActivationProof,
        evidence: TranscriptEvidence & { generation: number },
    ): PreparedPublication<SessionControlSnapshot> {
        const held = requireHeldLock(locks, proof);
        const release = () => releaseHeldLock(locks, proof);
        try {
            const manifest = manifests.requirePath(held.manifestPath);
            assertProof(manifest, proof);
            if (proof.phase !== "checkpointing") throw new Error("Session publication requires checkpointing");
            const expected = manifest.generation ? manifest.generation.generation + 1 : 0;
            if (evidence.generation !== expected) throw new Error(`Session generation must advance to ${expected}`);
            const currentSegmentId = evidence.currentSegmentId || proof.expectedCurrentSegmentId;
            if (currentSegmentId !== manifest.currentSegmentId) {
                throw new Error("Current segment proof was rejected");
            }
            const now = isoNow(options.now);
            manifest.generation = {
                runwieldSessionId: manifest.runwieldSessionId,
                projectId: manifest.projectId,
                generation: evidence.generation,
                evidenceVersion: evidence.evidenceVersion || 1,
                digestAlgorithm: evidence.digestAlgorithm || "sha256",
                byteLength: evidence.byteLength,
                terminalEntryId: evidence.terminalEntryId ?? null,
                digestHex: evidence.digestHex,
                operationId: proof.operationId,
                fence: proof.fence,
                currentSegmentId: manifest.currentSegmentId,
                committedAt: now,
            };
            manifest.activation = idleActivation(manifest);
            stampPendingPlanAssociations(manifest, evidence.generation);
            return {
                manifest,
                path: held.manifestPath,
                commit() {
                    assertProof(manifests.requirePath(held.manifestPath), proof);
                    manifests.write(manifest, held.manifestPath);
                    refreshLocalProject(held.manifestPath, manifest);
                    return { activation: activationView(manifest), generation: generationView(manifest) };
                },
                release,
            };
        } catch (error) {
            release();
            throw error;
        }
    }

    function prepareRollover(
        proof: FileActivationProof,
        rolloverOptions: RolloverOptions,
    ): PreparedPublication<RolloverCommitResult> {
        const held = requireHeldLock(locks, proof);
        const release = () => {
            if (locks.has(proof.operationId)) releaseHeldLock(locks, proof);
        };
        try {
            let successorProof: FileActivationProof | undefined;
            const manifest = manifests.requirePath(held.manifestPath);
            assertProof(manifest, proof);
            if (proof.phase !== "checkpointing") throw new Error("Segment rollover requires checkpointing");
            const predecessor = manifest.segments.find(
                (segment) => segment.segmentId === rolloverOptions.predecessorSegmentId,
            );
            if (!predecessor || predecessor.segmentId !== manifest.currentSegmentId) {
                throw new Error("Rollover predecessor is not current");
            }
            const supplied = rolloverOptions.predecessorEvidence;
            const bytes = readFileSync(sessionTranscriptStoragePath(predecessor.transcriptPath, options.baseDir));
            if (bytes.byteLength !== supplied.byteLength || sessionDigest(bytes) !== supplied.digestHex) {
                throw new Error("Rollover predecessor evidence changed");
            }
            const now = isoNow(rolloverOptions.now || options.now);
            predecessor.sealedAt = now;
            predecessor.sealedByteLength = supplied.byteLength;
            predecessor.sealedDigestHex = supplied.digestHex;
            predecessor.sealedTerminalEntryId = supplied.terminalEntryId ?? null;
            predecessor.lastCatalogedAt = now;
            const successorOptions = rolloverOptions.successor;
            const safe = rolloverOptions.successorSafeLocator;
            const successorDirectory = sessionDirForSuccessor(
                options.baseDir,
                held.manifestPath,
                manifest.projectId,
                safe.headerCwd,
            );
            if (
                dirname(sessionTranscriptStoragePath(safe.sessionPath, options.baseDir)) !== successorDirectory ||
                sessionStoragePath(successorOptions.transcriptPath, options.baseDir) !==
                    sessionStoragePath(safe.sessionPath, options.baseDir) ||
                successorOptions.piSessionId !== safe.piSessionId ||
                successorOptions.runwieldSessionId !== manifest.runwieldSessionId ||
                !sessionProjectMatches(options.baseDir, manifest.projectId, successorOptions.projectId)
            ) {
                throw new Error("Rollover successor does not belong to the Session storage directory");
            }
            const successor = {
                segmentId: successorOptions.idFactory ? successorOptions.idFactory() : crypto.randomUUID(),
                runwieldSessionId: manifest.runwieldSessionId,
                projectId: manifest.projectId,
                piSessionId: safe.piSessionId,
                transcriptPath: safe.sessionPath,
                transcriptCwd: safe.headerCwd,
                ordinal: manifest.segments.length,
                kind: successorOptions.kind,
                sealedAt: null,
                headerVersion: safe.headerVersion,
                headerTimestamp: safe.headerTimestamp,
                firstCatalogedAt: now,
                lastCatalogedAt: now,
                lineageParentSegmentId: successorOptions.lineageParentSegmentId ?? null,
                lineageParentPiSessionId: successorOptions.lineageParentPiSessionId ?? null,
                lineageGroupKey: successorOptions.lineageGroupKey ?? null,
                lineageRecordedAt: now,
                sealedByteLength: null,
                sealedDigestHex: null,
                sealedTerminalEntryId: null,
            };
            if (manifest.segments.some((segment) => segment.segmentId === successor.segmentId)) {
                throw new Error("Successor segment identity already exists");
            }
            manifest.segments.push(successor);
            manifest.currentSegmentId = successor.segmentId;
            const evidence = rolloverOptions.generationEvidence;
            const expected = manifest.generation ? manifest.generation.generation + 1 : 0;
            if (evidence.generation !== expected) throw new Error(`Session generation must advance to ${expected}`);
            manifest.generation = {
                runwieldSessionId: manifest.runwieldSessionId,
                projectId: manifest.projectId,
                generation: evidence.generation,
                evidenceVersion: evidence.evidenceVersion || 1,
                digestAlgorithm: evidence.digestAlgorithm || "sha256",
                byteLength: evidence.byteLength,
                terminalEntryId: evidence.terminalEntryId ?? null,
                digestHex: evidence.digestHex,
                operationId: proof.operationId,
                fence: proof.fence,
                currentSegmentId: successor.segmentId,
                committedAt: now,
            };
            manifest.activation = idleActivation(manifest);
            if (rolloverOptions.retainActivation) {
                const operationId = crypto.randomUUID();
                manifest.fence += 1;
                manifest.activation = {
                    state: "active",
                    phase: "preparing",
                    ownerInstanceId: proof.ownerInstanceId,
                    ownerProcessKind: proof.ownerProcessKind,
                    operationId,
                    expectedGeneration: evidence.generation,
                    expectedCurrentSegmentId: successor.segmentId,
                    acquiredAt: now,
                    blockedReason: null,
                    baselineByteLength: evidence.byteLength,
                    baselineDigestHex: evidence.digestHex,
                };
                successorProof = {
                    ...proof,
                    operationId,
                    fence: manifest.fence,
                    phase: "preparing",
                    expectedGeneration: evidence.generation,
                    expectedCurrentSegmentId: successor.segmentId,
                };
            }
            stampPendingPlanAssociations(manifest, evidence.generation);
            return {
                manifest,
                path: held.manifestPath,
                commit() {
                    assertProof(manifests.requirePath(held.manifestPath), proof);
                    manifests.write(manifest, held.manifestPath);
                    refreshLocalProject(held.manifestPath, manifest);
                    if (successorProof) {
                        // Keep the same native lock across the segment change.
                        locks.set(successorProof.operationId, held);
                        locks.delete(proof.operationId);
                    }
                    return {
                        ...(successorProof ? { successorProof } : {}),
                        predecessor: { ...predecessor },
                        successor: { ...successor },
                        activation: activationView(manifest),
                        generation: generationView(manifest),
                    };
                },
                release,
            };
        } catch (error) {
            release();
            throw error;
        }
    }

    return {
        readActiveSessionTranscript(proof) {
            return decodeSessionTranscript(readFileSync(activeTranscript(proof)));
        },
        inspectActiveSessionTranscript(proof) {
            return inspectSessionTranscript(readFileSync(activeTranscript(proof)));
        },
        inspectSettledSessionTranscript(proof) {
            const manifest = manifests.resolve(proof.runwieldSessionId, proof.projectId, true)?.manifest;
            if (
                !manifest ||
                manifest.fence < proof.fence ||
                (manifest.fence === proof.fence && manifest.activation.state === "active")
            ) {
                throw new Error("Session writer has not settled");
            }
            const segment = manifest.segments.find(
                (candidate) =>
                    candidate.segmentId === proof.expectedCurrentSegmentId &&
                    candidate.runwieldSessionId === proof.runwieldSessionId &&
                    candidate.projectId === manifest.projectId,
            );
            if (!segment) throw new Error("Session transcript is unavailable");
            const path = sessionTranscriptStoragePath(segment.transcriptPath, options.baseDir);
            return inspectSessionTranscript(readFileSync(path));
        },
        writeActiveSessionTranscript(proof, contents, expectedDigestHex) {
            const path = activeTranscript(proof);
            const old = readFileSync(path);
            if (sessionDigest(old) !== expectedDigestHex) {
                throw new Error("Session transcript evidence changed");
            }
            const bytes = new TextEncoder().encode(contents);
            const terminal = JSON.parse(contents.trimEnd().split("\n").at(-1) || "null");
            const append = bytes.length >= old.length && old.every((byte, index) => bytes[index] === byte);
            if (!append) {
                writeTextAtomically(path, contents);
            } else {
                const file = openSync(path, "a");
                try {
                    let offset = old.length;
                    while (offset < bytes.length) offset += writeSync(file, bytes.subarray(offset));
                    fsyncSync(file);
                } finally {
                    closeSync(file);
                }
            }
            const saved = readFileSync(path);
            if (saved.length !== bytes.length || !saved.every((byte, index) => byte === bytes[index])) {
                throw new Error("Session save bytes did not match");
            }
            return {
                byteLength: bytes.length,
                digestHex: sessionDigest(bytes),
                terminalEntryId: terminal?.type === "session" ? null : (terminal?.id ?? null),
            };
        },
        migrateActiveSessionTranscript(proof, contents, expectedDigestHex) {
            if (proof.phase !== "preparing") throw new Error("Session migration requires preparing phase");
            const path = activeTranscript(proof);
            const before = readFileSync(path);
            if (sessionDigest(before) !== expectedDigestHex) {
                throw new Error("Session migration evidence changed");
            }
            const terminal = JSON.parse(contents.trimEnd().split("\n").at(-1) || "null");
            const held = requireHeldLock(locks, proof);
            const manifest = manifests.requirePath(held.manifestPath);
            assertProof(manifest, proof);
            manifest.activation.pendingMigration = {
                beforeByteLength: before.length,
                beforeDigestHex: expectedDigestHex,
                after: {
                    byteLength: new TextEncoder().encode(contents).length,
                    digestHex: sessionDigest(contents),
                    terminalEntryId: terminal?.type === "session" ? null : (terminal?.id ?? null),
                },
                headerVersion: JSON.parse(contents.split("\n", 1)[0]).version,
            };
            // Intent is durable before the atomic replacement, so owner death cannot orphan the new digest.
            manifests.write(manifest, held.manifestPath);
            writeTextAtomically(path, contents);
            reconcilePendingTranscriptMigration(manifest, isoNow(options.now), options.baseDir);
            manifests.write(manifest, held.manifestPath);
            return { ...proof, expectedGeneration: manifest.activation.expectedGeneration };
        },
        archiveSession(runwieldSessionId, projectId) {
            return setArchiveState(runwieldSessionId, projectId, true);
        },
        unarchiveSession(runwieldSessionId, projectId) {
            return setArchiveState(runwieldSessionId, projectId, false);
        },

        inspectSessionActivation,

        acquireSessionActivation(activationOptions) {
            const found = manifests.resolve(activationOptions.runwieldSessionId, activationOptions.projectId);
            if (!found) throw new Error("Session identity is unavailable");
            const sessionDir = sessionDirForManifestPath(found.path);
            ensurePrivateDir(bundleDir(sessionDir, found.manifest.runwieldSessionId));
            const file = openNativeFileLock(lockPath(sessionDir, found.manifest.runwieldSessionId));
            if (!file.tryLockSync(true)) {
                file.close();
                throw new Error("Session is open in another RunWield surface");
            }
            const operationId =
                activationOptions.operationId ||
                (activationOptions.idFactory ? activationOptions.idFactory() : crypto.randomUUID());
            try {
                const manifest = manifests.requirePath(found.path);
                const now = isoNow(activationOptions.now || options.now);
                markRecoveryAfterAbandonedWriter(manifest, now, options.baseDir);
                if (
                    ["idle", "uninitialized"].includes(manifest.activation.state) &&
                    !committedTranscriptMatches(manifest, options.baseDir)
                ) {
                    manifest.activation = {
                        ...idleActivation(manifest),
                        state: "reconcile_required",
                        blockedReason: "committed_transcript_evidence_changed",
                    };
                }
                if (["uncertain", "reconcile_required"].includes(manifest.activation.state)) {
                    manifests.write(manifest, found.path);
                    throw new Error(`Session requires recovery: ${manifest.activation.blockedReason || "unknown"}`);
                }
                const latestGeneration = manifest.generation?.generation ?? null;
                const expectedGeneration =
                    activationOptions.expectedGeneration === undefined
                        ? latestGeneration
                        : activationOptions.expectedGeneration;
                const expectedSegment =
                    activationOptions.expectedCurrentSegmentId === undefined
                        ? manifest.currentSegmentId
                        : activationOptions.expectedCurrentSegmentId;
                if (expectedGeneration !== latestGeneration) {
                    throw new Error("Session generation changed; refresh and retry");
                }
                if (expectedSegment !== manifest.currentSegmentId) {
                    throw new Error("Session segment changed; refresh and retry");
                }
                const phase = activationOptions.phase || "preparing";
                const bootstrap = manifest.activation.state === "uninitialized" && latestGeneration === null;
                if (!bootstrap && manifest.activation.state !== "idle") {
                    throw new Error("Session is not available for writing");
                }
                const current = manifest.segments.find((segment) => segment.segmentId === manifest.currentSegmentId);
                if (!current) throw new Error("Session transcript is unavailable");
                const baselineBytes = readFileSync(
                    sessionTranscriptStoragePath(current.transcriptPath, options.baseDir),
                );
                manifest.fence += 1;
                manifest.activation = {
                    state: "active",
                    phase,
                    ownerInstanceId: activationOptions.ownerInstanceId,
                    ownerProcessKind: activationOptions.ownerProcessKind,
                    operationId,
                    expectedGeneration,
                    expectedCurrentSegmentId: expectedSegment,
                    acquiredAt: now,
                    blockedReason: null,
                    baselineByteLength: baselineBytes.byteLength,
                    baselineDigestHex: sessionDigest(baselineBytes),
                };
                manifests.write(manifest, found.path);
                const proof: FileActivationProof = {
                    runwieldSessionId: manifest.runwieldSessionId,
                    projectId: manifest.projectId,
                    ownerInstanceId: activationOptions.ownerInstanceId,
                    ownerProcessKind: activationOptions.ownerProcessKind,
                    operationId,
                    fence: manifest.fence,
                    phase,
                    expectedGeneration,
                    expectedCurrentSegmentId: expectedSegment,
                };
                locks.set(operationId, { file, manifestPath: found.path });
                return proof;
            } catch (error) {
                try {
                    file.unlockSync();
                } finally {
                    file.close();
                }
                throw error;
            }
        },

        changeSessionActivationPhase(proof, nextPhase) {
            const legal = new Set([
                "bootstrap:checkpointing",
                "preparing:hydrated",
                "hydrated:turning",
                "hydrated:checkpointing",
                "turning:checkpointing",
            ]);
            if (!legal.has(`${proof.phase}:${nextPhase}`)) {
                throw new Error(`Illegal Session writer phase transition: ${proof.phase} -> ${nextPhase}`);
            }
            const held = requireHeldLock(locks, proof);
            const manifest = manifests.requirePath(held.manifestPath);
            assertProof(manifest, proof);
            manifest.activation.phase = nextPhase;
            manifests.write(manifest, held.manifestPath);
            return { ...proof, phase: nextPhase };
        },

        registerSessionArtifact(proof, artifactOptions) {
            const held = requireHeldLock(locks, proof);
            const manifest = manifests.requirePath(held.manifestPath);
            assertProof(manifest, proof);
            const artifacts = manifest.artifacts || [];
            const existing = artifacts.find(
                (artifact) => artifact.kind === artifactOptions.kind && artifact.path === artifactOptions.path,
            );
            if (existing) return { ...existing };
            const artifact: SessionArtifactReference = {
                artifactId: artifactOptions.idFactory ? artifactOptions.idFactory() : crypto.randomUUID(),
                kind: artifactOptions.kind,
                path: artifactOptions.path,
                title: artifactOptions.title,
                registeredAt: isoNow(artifactOptions.now || options.now),
                registeredBy: artifactOptions.registeredBy,
                sourceSegmentId: artifactOptions.sourceSegmentId ?? manifest.currentSegmentId,
            };
            manifest.artifacts = [...artifacts, artifact];
            manifests.write(manifest, held.manifestPath);
            refreshLocalProject(held.manifestPath, manifest);
            return { ...artifact };
        },

        stagePlanAssociation(proof, entry) {
            const held = requireHeldLock(locks, proof);
            const manifest = manifests.requirePath(held.manifestPath);
            assertProof(manifest, proof);
            const association: ManifestPlanAssociation = { ...entry, committedGeneration: null };
            manifest.planAssociations = [...(manifest.planAssociations || []), association];
            manifests.write(manifest, held.manifestPath);
            return { ...association };
        },

        recordLastPlanReview(proof, review) {
            const held = requireHeldLock(locks, proof);
            const manifest = manifests.requirePath(held.manifestPath);
            assertProof(manifest, proof);
            if (!review.planId?.trim() || !review.planName?.trim() || !review.planningAgentName?.trim()) {
                throw new Error("Plan review requires a Plan ID, name, and planning Agent");
            }
            const { submission, handledOperationId, workspaceSubmission, approvalImages } = review;
            const prior = manifest.lastPlanReview;
            if (
                submission &&
                (prior?.planId !== review.planId ||
                    prior.planName !== review.planName ||
                    prior.planningAgentName !== review.planningAgentName ||
                    submission.planId !== review.planId ||
                    Object.keys(submission).sort().join(",") !== "decisionDigest,documentRevision,operationId,planId" ||
                    typeof submission.operationId !== "string" ||
                    !/^[a-f0-9-]{36}$/.test(submission.operationId) ||
                    typeof submission.documentRevision !== "string" ||
                    !/^[a-f0-9]{64}$/.test(submission.documentRevision) ||
                    typeof submission.decisionDigest !== "string" ||
                    !/^[a-f0-9]{64}$/.test(submission.decisionDigest))
            )
                throw new Error("Plan review submission does not match the displayed Session review");
            const sameSubmission =
                submission &&
                prior?.submission?.operationId === submission.operationId &&
                prior.submission.documentRevision === submission.documentRevision &&
                prior.submission.decisionDigest === submission.decisionDigest;
            if (handledOperationId !== undefined && (!sameSubmission || handledOperationId !== submission.operationId))
                throw new Error("Plan review completion does not match the Session submission");
            if (workspaceSubmission !== undefined && (workspaceSubmission !== true || !submission))
                throw new Error("Workspace review ownership requires a Session submission");
            if (
                approvalImages &&
                (!submission ||
                    Object.keys(approvalImages).sort().join(",") !== "attachments,segmentId" ||
                    (!sameSubmission && approvalImages.segmentId !== manifest.currentSegmentId) ||
                    !Array.isArray(approvalImages.attachments) ||
                    !approvalImages.attachments.every(
                        (image) =>
                            image &&
                            Object.keys(image).sort().join(",") === "digest,mimeType,name,ref" &&
                            typeof image.ref === "string" &&
                            /^attachment:[0-9a-f-]{36}$/.test(image.ref) &&
                            typeof image.name === "string" &&
                            typeof image.mimeType === "string" &&
                            typeof image.digest === "string" &&
                            /^[a-f0-9]{64}$/.test(image.digest),
                    ))
            )
                throw new Error("Plan review images require attachments from the original Session segment");
            if (approvalImages && !sameSubmission) {
                const segment = manifest.segments.find(({ segmentId }) => segmentId === approvalImages.segmentId);
                if (!segment) throw new Error("The original Plan review attachment segment is missing.");
                readPlanReviewSegmentImages(approvalImages, segment);
            }
            const retainedImages = sameSubmission ? prior.approvalImages : approvalImages;
            const handled = handledOperationId ?? (sameSubmission ? prior.handledOperationId : undefined);
            const reference = {
                planId: review.planId,
                planName: review.planName,
                planningAgentName: review.planningAgentName,
                requestedAt: submission && prior ? prior.requestedAt : isoNow(options.now),
                ...(submission && { submission: { ...submission } }),
                ...(retainedImages && { approvalImages: structuredClone(retainedImages) }),
                ...(handled && { handledOperationId: handled }),
                ...((workspaceSubmission || (sameSubmission && prior.workspaceSubmission)) && {
                    workspaceSubmission: true,
                }),
            };
            manifest.lastPlanReview = reference;
            manifests.write(manifest, held.manifestPath);
            return structuredClone(reference);
        },

        publishGenerationAndRelease(proof, evidence) {
            return publishPrepared(prepareCheckpoint(proof, evidence));
        },

        async publishLocalSessionGeneration(proof, evidence) {
            return await publishPreparedLocal(prepareCheckpoint(proof, evidence));
        },

        releaseUnchangedActivation(proof) {
            const held = requireHeldLock(locks, proof);
            try {
                const manifest = manifests.requirePath(held.manifestPath);
                assertProof(manifest, proof);
                reconcilePendingTranscriptMigration(manifest, isoNow(options.now), options.baseDir);
                manifest.activation = idleActivation(manifest);
                dropPendingPlanAssociations(manifest);
                manifests.write(manifest, held.manifestPath);
                return { activation: activationView(manifest), generation: generationView(manifest) };
            } finally {
                releaseHeldLock(locks, proof);
            }
        },

        recoverSessionControl(recoveryOptions) {
            return publishPrepared(prepareRecovery(recoveryOptions, recoveryOptions.transcriptEvidence));
        },

        async recoverLocalSessionControl(recoveryOptions) {
            return await publishPreparedLocal(prepareRecovery(recoveryOptions, recoveryOptions.transcriptEvidence));
        },

        recoverNativeSession(recoveryOptions) {
            const inspected = inspectSessionActivation(recoveryOptions.runwieldSessionId, recoveryOptions.projectId);
            const activation = inspected.activation;
            if (!activation || !["uncertain", "reconcile_required"].includes(activation.state)) {
                throw new Error("Session is not awaiting recovery");
            }
            return publishPrepared(
                prepareRecovery({
                    ...recoveryOptions,
                    projectId: recoveryOptions.projectId ?? activation.projectId,
                    expectedFence: activation.fence,
                    expectedGeneration: inspected.generation?.generation ?? null,
                    expectedCurrentSegmentId: activation.currentSegmentId,
                }),
            );
        },

        markSessionReconcileRequired(session, reconciliationOptions = {}) {
            const found = manifests.resolve(session.runwieldSessionId, session.projectId);
            if (!found) throw new Error("Session identity is unavailable");
            const sessionDir = sessionDirForManifestPath(found.path);
            const file = openNativeFileLock(lockPath(sessionDir, found.manifest.runwieldSessionId));
            if (!file.tryLockSync(true)) {
                file.close();
                throw new Error("Session is open in another RunWield surface");
            }
            try {
                const manifest = manifests.requirePath(found.path);
                manifest.activation = {
                    ...idleActivation(manifest),
                    state: "reconcile_required",
                    blockedReason: reconciliationOptions.reason || "transcript_evidence_changed",
                };
                dropPendingPlanAssociations(manifest);
                manifests.write(manifest, found.path);
                return { activation: activationView(manifest), generation: generationView(manifest) };
            } finally {
                file.unlockSync();
                file.close();
            }
        },

        markSessionUncertain(proof, uncertaintyOptions = {}) {
            const held = requireHeldLock(locks, proof);
            try {
                const manifest = manifests.requirePath(held.manifestPath);
                assertProof(manifest, proof);
                reconcilePendingTranscriptMigration(manifest, isoNow(options.now), options.baseDir);
                const baselineByteLength = manifest.activation.baselineByteLength;
                const baselineDigestHex = manifest.activation.baselineDigestHex;
                manifest.activation = {
                    ...idleActivation(manifest),
                    state: "uncertain",
                    blockedReason: uncertaintyOptions.reason || "writer_interrupted",
                    baselineByteLength,
                    baselineDigestHex,
                };
                dropPendingPlanAssociations(manifest);
                manifests.write(manifest, held.manifestPath);
                return { activation: activationView(manifest), generation: generationView(manifest) };
            } finally {
                releaseHeldLock(locks, proof);
            }
        },

        markSessionReconcileRequiredWithProof(proof, reconciliationOptions = {}) {
            const held = requireHeldLock(locks, proof);
            try {
                const manifest = manifests.requirePath(held.manifestPath);
                assertProof(manifest, proof);
                reconcilePendingTranscriptMigration(manifest, isoNow(options.now), options.baseDir);
                const baselineByteLength = manifest.activation.baselineByteLength;
                const baselineDigestHex = manifest.activation.baselineDigestHex;
                manifest.activation = {
                    ...idleActivation(manifest),
                    state: "reconcile_required",
                    blockedReason: reconciliationOptions.reason || "transcript_evidence_changed",
                    baselineByteLength,
                    baselineDigestHex,
                };
                dropPendingPlanAssociations(manifest);
                manifests.write(manifest, held.manifestPath);
                return { activation: activationView(manifest), generation: generationView(manifest) };
            } finally {
                releaseHeldLock(locks, proof);
            }
        },

        commitSegmentRolloverAndPublish(proof, rolloverOptions) {
            return publishPrepared(prepareRollover(proof, rolloverOptions));
        },

        async commitLocalSegmentRollover(proof, rolloverOptions) {
            return await publishPreparedLocal(prepareRollover(proof, rolloverOptions));
        },
    };
}
