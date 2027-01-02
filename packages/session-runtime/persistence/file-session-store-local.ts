import { sessionStoragePath, sessionTranscriptStoragePath } from "@runwield/session-files";
import { createInitialSessionManifest } from "./file-session-catalog-manifest.ts";
import { requireLocalSessionStorage } from "./local-storage-guard.ts";
import { closeSync, constants, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { decodeSessionTranscript } from "./session-jsonl.ts";
import { dirname, resolve } from "node:path";
import { readPlanReviewSegmentImages } from "./session-attachments.ts";
import { requestWorkspaceSearchRefreshSync } from "@runwield/resources/workspace-search-refresh";
import {
    getRunWieldSessionsBaseDir,
    listCatalogSafeRootSessionLocators,
    readCatalogSafeRootSessionLocator,
} from "./local-root-session.ts";
import { readLineage, reconstructManifestFromLineage } from "./file-session-lineage.ts";
import {
    catalogedSession,
    ensurePrivateDir,
    ensureProject,
    FileSessionManifestCache,
    isoNow,
    listManifests,
    listProjectsFromDisk,
    manifestPath,
    readStoredProject,
    rootEvidence,
    relatedSessionProjects,
    requireStoredSessionProjectRoot,
    sessionProjectMatches,
    sessionProjectView,
    sessionDirForManifestPath,
    sessionDirForSuccessor,
    writeTextAtomically,
    type StoredSessionProject,
} from "./file-session-storage.ts";
import type {
    CatalogedTranscriptLocator,
    LocalFileSessionStore,
    EnsureSessionCatalogOptions,
    SessionTranscriptReference,
    LocatedSegmentLineage,
    OpenFileSessionStoreOptions,
    SessionArtifactReference,
    SessionTranscriptSegment,
} from "./file-session-store-types.ts";

export { FILE_SESSION_STORE_VERSION } from "./file-session-storage.ts";

/**
 * Open the file-authoritative Session store. The store has no database and no
 * Workspace registration side effects.
 */
export function openLocalFileSessionStore(options: OpenFileSessionStoreOptions = {}): LocalFileSessionStore {
    requireLocalSessionStorage();
    const baseDir = resolve(options.baseDir || getRunWieldSessionsBaseDir());
    const storagePath = (path: string) => sessionStoragePath(path, baseDir);
    ensurePrivateDir(baseDir);
    const manifests = new FileSessionManifestCache(baseDir);

    async function ensureCatalogRecord(locator: EnsureSessionCatalogOptions) {
        const transcriptDir = dirname(storagePath(locator.transcriptPath));
        const project = relatedSessionProjects(baseDir, locator.projectId).find(
            (item) => item.sessionDirectory === transcriptDir,
        );
        if (!project) throw new Error("Session project is unavailable");
        const safe = await readCatalogSafeRootSessionLocator({
            cwd: locator.transcriptCwd,
            sessionDir: project.sessionDirectory,
            sessionPath: locator.transcriptPath,
        });
        const transcript = sessionTranscriptStoragePath(safe.sessionPath, baseDir);
        const existing = store.findSessionByLocator({ transcriptPath: safe.sessionPath, projectId: project.projectId });
        if (existing) return existing;
        const lineage = readLineage(transcript);
        if (lineage.kind === "malformed") throw new Error(lineage.reason);
        if (lineage.kind === "valid") {
            const found = manifests.resolve(lineage.lineage.runwieldSessionId, project.projectId);
            if (!found) {
                const recovered = reconstructManifestFromLineage(project, [
                    { locator: safe, lineage: lineage.lineage },
                ]);
                if (!recovered) throw new Error("Session lineage is missing its parent transcript");
                manifests.write(recovered, manifestPath(project.sessionDirectory, recovered.runwieldSessionId));
                return catalogedSession(recovered);
            }
            if (!found.manifest.segments.some((segment) => storagePath(segment.transcriptPath) === transcript)) {
                throw new Error("Session manifest is missing this transcript segment");
            }
            return catalogedSession(found.manifest);
        }
        if (locator.source !== "created") {
            const aliased = store.findSessionByLocator({ projectId: project.projectId, piSessionId: safe.piSessionId });
            if (aliased) {
                // Another process may have cataloged this transcript after the first lookup.
                const imported = store.findSessionByLocator({
                    transcriptPath: safe.sessionPath,
                    projectId: project.projectId,
                    piSessionId: safe.piSessionId,
                });
                if (imported?.runwieldSessionId === aliased.runwieldSessionId) return imported;
                throw new Error("Conflicting transcript paths for Pi Session identity");
            }
        }
        const manifest = createInitialSessionManifest(project.projectId, safe, locator, options.now);
        manifests.write(manifest, manifestPath(project.sessionDirectory, manifest.runwieldSessionId));
        return catalogedSession(manifest);
    }

    function requireManifest(runwieldSessionId: string, projectId?: string) {
        const found = manifests.resolve(runwieldSessionId, projectId);
        if (!found) throw new Error("Session identity is unavailable");
        return found;
    }

    function selectedManifest(transcript: SessionTranscriptReference) {
        const found = requireManifest(transcript.runwieldSessionId, transcript.projectId);
        const segment = found.manifest.segments.find(({ segmentId }) => segmentId === transcript.segmentId);
        if (
            !segment ||
            segment.piSessionId !== transcript.piSessionId ||
            segment.transcriptCwd !== transcript.transcriptCwd ||
            storagePath(segment.transcriptPath) !== storagePath(transcript.transcriptPath)
        ) {
            throw new Error("Selected Session transcript is unavailable");
        }
        return found;
    }

    function setArchiveState(runwieldSessionId: string, projectId: string | undefined, archived: boolean) {
        const { manifest, path } = requireManifest(runwieldSessionId, projectId);
        if (Boolean(manifest.archivedAt) !== archived) {
            manifest.archivedAt = archived ? isoNow(options.now) : null;
            manifests.write(manifest, path);
        }
        return catalogedSession(manifest);
    }

    async function listStoredProjectSessions(
        project: StoredSessionProject | null,
        sessionOptions: import("./file-session-store-types.ts").ListSessionOptions = {},
    ) {
        if (!project || project.remote) {
            return {
                sessions: [],
                diagnostics: [],
                page: 0,
                pageSize: 30,
                total: 0,
                hasNext: false,
                hasPrevious: false,
            };
        }
        const { projectId, sessionDirectory: sessionDir } = project;
        const diagnostics: Array<{ sessionPath: string; code: string; message: string }> = [];
        if (sessionOptions.catalog !== false) {
            const { locators, diagnostics: locatorDiagnostics } = await listCatalogSafeRootSessionLocators(
                project.registeredRoot,
                { sessionDir },
            );
            diagnostics.push(...locatorDiagnostics);

            const lineageGroups = new Map<string, LocatedSegmentLineage[]>();
            const locatorsByPiSessionId = new Map<string, CatalogedTranscriptLocator>();
            for (const locator of locators) locatorsByPiSessionId.set(locator.piSessionId, locator);
            const malformedLineagePaths = new Set<string>();
            for (const locator of locators) {
                const lineageResult = readLineage(locator.sessionPath);
                if (lineageResult.kind === "malformed") {
                    malformedLineagePaths.add(locator.sessionPath);
                    diagnostics.push({
                        sessionPath: locator.sessionPath,
                        code: "lineage_recovery_blocked",
                        message: lineageResult.reason,
                    });
                    continue;
                }
                if (lineageResult.kind === "absent") continue;
                const lineage = lineageResult.lineage;
                const group = lineageGroups.get(lineage.runwieldSessionId) || [];
                group.push({ locator, lineage });
                lineageGroups.set(lineage.runwieldSessionId, group);
            }
            for (const [runwieldSessionId, group] of lineageGroups) {
                if (manifests.resolve(runwieldSessionId, projectId)) continue;
                const representedPiIds = new Set(group.map((item) => item.locator.piSessionId));
                for (const item of [...group]) {
                    const parentPiSessionId = item.lineage.parentPiSessionId;
                    const parentSegmentId = item.lineage.parentSegmentId;
                    if (!parentPiSessionId || !parentSegmentId || representedPiIds.has(parentPiSessionId)) continue;
                    const parentLocator = locatorsByPiSessionId.get(parentPiSessionId);
                    if (!parentLocator) continue;
                    const parentLineage = readLineage(parentLocator.sessionPath);
                    if (parentLineage.kind === "malformed") {
                        malformedLineagePaths.add(parentLocator.sessionPath);
                        continue;
                    }
                    if (parentLineage.kind === "valid") continue;
                    group.push({
                        locator: parentLocator,
                        lineage: {
                            runwieldSessionId,
                            segmentId: parentSegmentId,
                            parentSegmentId: null,
                            parentPiSessionId: null,
                            lineageGroupKey: item.lineage.lineageGroupKey,
                            kind: "planning",
                        },
                    });
                    representedPiIds.add(parentPiSessionId);
                }
                const recovered = reconstructManifestFromLineage(project, group, sessionOptions.now || options.now);
                if (recovered) {
                    manifests.write(recovered, manifestPath(sessionDir, runwieldSessionId));
                } else {
                    for (const item of group) {
                        diagnostics.push({
                            sessionPath: item.locator.sessionPath,
                            code: "lineage_recovery_blocked",
                            message: "This Session's transcript segments could not be ordered safely.",
                        });
                    }
                }
            }
            for (const locator of locators) {
                if (malformedLineagePaths.has(locator.sessionPath)) continue;
                const lineageResult = readLineage(locator.sessionPath);
                if (lineageResult.kind === "malformed") continue;
                if (
                    lineageResult.kind === "valid" &&
                    !manifests.resolve(lineageResult.lineage.runwieldSessionId, projectId)
                )
                    continue;
                try {
                    await store.ensureSessionCatalogRecord({
                        projectId,
                        piSessionId: locator.piSessionId,
                        transcriptPath: locator.sessionPath,
                        transcriptCwd: locator.headerCwd,
                        headerVersion: locator.headerVersion,
                        headerTimestamp: locator.headerTimestamp,
                        source: "catalog",
                        idFactory: sessionOptions.idFactory,
                        now: sessionOptions.now,
                    });
                } catch (error) {
                    diagnostics.push({
                        sessionPath: locator.sessionPath,
                        code: "catalog_failed",
                        message: error instanceof Error ? error.message : String(error),
                    });
                }
            }
        }
        const requestedPage = sessionOptions.page;
        const page: number =
            typeof requestedPage === "number" && Number.isInteger(requestedPage) && requestedPage >= 0
                ? requestedPage
                : 0;
        const requestedPageSize = sessionOptions.pageSize;
        const pageSize: number =
            typeof requestedPageSize === "number" && Number.isInteger(requestedPageSize) && requestedPageSize > 0
                ? Math.min(requestedPageSize, 100)
                : 30;
        const listedManifests = listManifests(sessionDir, sessionOptions.catalog === false, project).filter(
            (item) => item.manifest.projectId === projectId,
        );
        if (sessionOptions.catalog !== false) {
            for (const item of listedManifests) manifests.remember(item.path, item.manifest);
        }
        const sessions = listedManifests
            .map((item) => catalogedSession(item.manifest))
            .filter(
                (session) =>
                    sessionOptions.archiveState === "all" ||
                    (sessionOptions.archiveState === "archived" ? Boolean(session.archivedAt) : !session.archivedAt),
            )
            .sort(
                (left, right) =>
                    Date.parse(right.headerTimestamp || "") - Date.parse(left.headerTimestamp || "") ||
                    right.runwieldSessionId.localeCompare(left.runwieldSessionId),
            );
        const start = page * pageSize;
        return {
            sessions: sessionOptions.all ? sessions : sessions.slice(start, start + pageSize),
            diagnostics,
            page,
            pageSize,
            total: sessions.length,
            hasNext: start + pageSize < sessions.length,
            hasPrevious: page > 0 && start < sessions.length,
        };
    }

    const store: LocalFileSessionStore = {
        path: baseDir,
        close() {},
        ensureRuntimeProject(projectOptions) {
            return ensureProject(baseDir, projectOptions.root, projectOptions.now || options.now);
        },
        listSessionProjects() {
            const local = listProjectsFromDisk(baseDir).filter((project) => !project.remote);
            return [...new Map(local.map((project) => [project.projectId, sessionProjectView(project)])).values()];
        },
        getSessionProjectById(projectId) {
            const project = relatedSessionProjects(baseDir, projectId).find((item) => !item.remote);
            return project ? sessionProjectView(project) : null;
        },
        listProjectRootEvidence(projectId) {
            const project = store.getSessionProjectById(projectId);
            return project ? rootEvidence(project) : [];
        },
        requireSessionProjectRoot(projectId) {
            return requireStoredSessionProjectRoot(baseDir, projectId);
        },
        findSessionByLocator(locator) {
            if (locator.transcriptPath) {
                const found = manifests.findByTranscriptPath(locator.transcriptPath);
                if (!found) return null;
                const project = readStoredProject(baseDir, sessionDirForManifestPath(found.path));
                if (!project || project.remote || project.projectId !== found.manifest.projectId) return null;
                const segment = found.manifest.segments.find(
                    (candidate) =>
                        storagePath(candidate.transcriptPath) === storagePath(String(locator.transcriptPath)),
                );
                if (!segment) return null;
                if (locator.projectId && !sessionProjectMatches(baseDir, found.manifest.projectId, locator.projectId))
                    return null;
                if (locator.piSessionId && segment.piSessionId !== locator.piSessionId) return null;
                return catalogedSession(found.manifest);
            }
            const sessionProjects = (
                locator.projectId ? relatedSessionProjects(baseDir, locator.projectId) : listProjectsFromDisk(baseDir)
            ).filter((project) => !project.remote);
            for (const project of sessionProjects) {
                for (const item of listManifests(project.sessionDirectory, false, project)) {
                    if (item.manifest.projectId !== project.projectId) continue;
                    manifests.remember(item.path, item.manifest);
                    const segment = item.manifest.segments.find(
                        (candidate) => candidate.piSessionId === locator.piSessionId,
                    );
                    if (segment) return catalogedSession(item.manifest);
                }
            }
            return null;
        },
        getSessionById(runwieldSessionId, projectId) {
            const found = manifests.resolve(runwieldSessionId, projectId);
            if (!found) return null;
            const project = readStoredProject(baseDir, sessionDirForManifestPath(found.path));
            return project && !project.remote && project.projectId === found.manifest.projectId
                ? catalogedSession(found.manifest)
                : null;
        },
        readSessionManifest(runwieldSessionId, projectId) {
            return manifests.resolve(runwieldSessionId, projectId, true)?.manifest ?? null;
        },
        ensureSessionCatalogRecord: ensureCatalogRecord,
        archiveSession(runwieldSessionId, projectId) {
            return setArchiveState(runwieldSessionId, projectId, true);
        },
        unarchiveSession(runwieldSessionId, projectId) {
            return setArchiveState(runwieldSessionId, projectId, false);
        },
        async listProjectSessions(projectId, sessionOptions = {}) {
            const projects = relatedSessionProjects(baseDir, projectId);
            if (projects.length <= 1) return listStoredProjectSessions(projects[0] ?? null, sessionOptions);
            const listed = await Promise.all(
                projects.map((project) => listStoredProjectSessions(project, { ...sessionOptions, all: true })),
            );
            const diagnostics = listed.flatMap((result) => result.diagnostics);
            const byId = new Map<string, import("./file-session-store-types.ts").CatalogedSession>();
            const conflicts = new Set<string>();
            for (const session of listed.flatMap((result) => result.sessions)) {
                const prior = byId.get(session.runwieldSessionId);
                if (prior) conflicts.add(session.runwieldSessionId);
                else byId.set(session.runwieldSessionId, session);
            }
            for (const id of conflicts) {
                diagnostics.push({
                    code: "locator_conflict",
                    sessionPath: byId.get(id)!.transcriptPath,
                    message: "Conflicting Session identity claims",
                });
                byId.delete(id);
            }
            const sessions = [...byId.values()].sort((a, b) => b.lastCatalogedAt.localeCompare(a.lastCatalogedAt));
            const page = Math.max(0, sessionOptions.page ?? 0);
            const pageSize = Math.min(100, Math.max(1, sessionOptions.pageSize ?? 30));
            const start = page * pageSize;
            return {
                sessions: sessionOptions.all ? sessions : sessions.slice(start, start + pageSize),
                diagnostics,
                page,
                pageSize,
                total: sessions.length,
                hasNext: start + pageSize < sessions.length,
                hasPrevious: page > 0 && start < sessions.length,
            };
        },
        async catalogProjectSessions(projectId, sessionOptions = {}) {
            const result = await store.listProjectSessions(projectId, { ...sessionOptions, catalog: true });
            return { cataloged: result.sessions, diagnostics: result.diagnostics };
        },
        listSessionTranscriptSegments(runwieldSessionId) {
            const found = manifests.resolve(runwieldSessionId);
            return found ? found.manifest.segments.map((segment) => ({ ...segment })) : [];
        },
        listSessionArtifacts(runwieldSessionId, projectId) {
            const found = manifests.resolve(runwieldSessionId, projectId);
            if (!found) return [];
            return (found.manifest.artifacts || []).map((artifact: SessionArtifactReference) => ({ ...artifact }));
        },
        listSessionPlanAssociations(runwieldSessionId, projectId) {
            const found = manifests.resolve(runwieldSessionId, projectId);
            if (!found) return [];
            return (found.manifest.planAssociations || []).map((association) => ({ ...association }));
        },
        getLastPlanReview(runwieldSessionId, projectId) {
            const found = manifests.resolve(runwieldSessionId, projectId);
            return found?.manifest.lastPlanReview ? structuredClone(found.manifest.lastPlanReview) : null;
        },
        getCurrentSessionSegment(runwieldSessionId) {
            const found = manifests.resolve(runwieldSessionId);
            if (!found) return null;
            return (
                found.manifest.segments.find((segment) => segment.segmentId === found.manifest.currentSegmentId) || null
            );
        },
        readSessionTranscript(transcript) {
            selectedManifest(transcript);
            const path = sessionTranscriptStoragePath(transcript.transcriptPath, baseDir);
            return decodeSessionTranscript(readFileSync(path));
        },
        appendSessionTranscript(transcript, entries) {
            selectedManifest(transcript);
            const path = sessionTranscriptStoragePath(transcript.transcriptPath, baseDir);
            // Append without O_CREAT: a missing transcript has no Pi header.
            const file = openSync(path, constants.O_WRONLY | constants.O_APPEND);
            try {
                writeFileSync(file, entries);
                fsyncSync(file);
            } finally {
                closeSync(file);
            }
        },
        rewriteSessionTranscript(transcript, contents) {
            selectedManifest(transcript);
            const path = sessionTranscriptStoragePath(transcript.transcriptPath, baseDir);
            // Surface a missing transcript instead of creating a replacement file.
            closeSync(openSync(path, "r"));
            writeTextAtomically(path, contents);
        },
        async appendSessionTranscriptSegment(segmentOptions) {
            const { runwieldSessionId, projectId } = segmentOptions;
            const found = requireManifest(runwieldSessionId, projectId);
            const safe = await readCatalogSafeRootSessionLocator({
                cwd: segmentOptions.transcriptCwd,
                sessionDir: sessionDirForSuccessor(
                    baseDir,
                    found.path,
                    found.manifest.projectId,
                    segmentOptions.transcriptCwd,
                ),
                sessionPath: segmentOptions.transcriptPath,
            });
            const { manifest, path } = requireManifest(runwieldSessionId, projectId);
            const predecessor = manifest.segments.find(
                (segment) => segment.segmentId === segmentOptions.lineageParentSegmentId,
            );
            if (!predecessor || predecessor.piSessionId !== segmentOptions.lineageParentPiSessionId) {
                throw new Error("Rollover predecessor does not belong to the Session");
            }
            if (safe.piSessionId !== segmentOptions.piSessionId || safe.headerCwd !== segmentOptions.transcriptCwd) {
                throw new Error("Rollover transcript header does not match the successor");
            }
            const now = isoNow(segmentOptions.now || options.now);
            const successor: SessionTranscriptSegment = {
                segmentId: segmentOptions.idFactory ? segmentOptions.idFactory() : crypto.randomUUID(),
                runwieldSessionId,
                projectId: manifest.projectId,
                piSessionId: safe.piSessionId,
                transcriptPath: safe.sessionPath,
                transcriptCwd: safe.headerCwd,
                ordinal: Math.max(...manifest.segments.map(({ ordinal }) => ordinal)) + 1,
                kind: segmentOptions.kind,
                headerVersion: safe.headerVersion,
                headerTimestamp: safe.headerTimestamp,
                firstCatalogedAt: now,
                lastCatalogedAt: now,
                lineageParentSegmentId: predecessor.segmentId,
                lineageParentPiSessionId: predecessor.piSessionId,
                lineageGroupKey: segmentOptions.lineageGroupKey ?? null,
                lineageRecordedAt: now,
            };
            if (
                manifest.segments.some(
                    (segment) =>
                        segment.segmentId === successor.segmentId ||
                        storagePath(segment.transcriptPath) === storagePath(successor.transcriptPath),
                )
            ) {
                throw new Error("Successor segment already exists");
            }
            manifest.segments.push(successor);
            manifest.currentSegmentId = successor.segmentId;
            manifests.write(manifest, path);
            return successor;
        },
        registerSessionArtifact(transcript, artifactOptions) {
            const { manifest, path } = selectedManifest(transcript);
            const artifacts = manifest.artifacts || [];
            const existing = artifacts.find(
                (artifact) => artifact.kind === artifactOptions.kind && artifact.path === artifactOptions.path,
            );
            if (existing) {
                if (artifactOptions.kind === "prototype" && artifactOptions.title !== existing.title) {
                    existing.title = artifactOptions.title;
                    manifests.write(manifest, path);
                }
                return { ...existing };
            }
            const artifact: SessionArtifactReference = {
                artifactId: artifactOptions.idFactory ? artifactOptions.idFactory() : crypto.randomUUID(),
                kind: artifactOptions.kind,
                path: artifactOptions.path,
                title: artifactOptions.title,
                registeredAt: isoNow(artifactOptions.now || options.now),
                registeredBy: artifactOptions.registeredBy,
                sourceSegmentId: artifactOptions.sourceSegmentId ?? transcript.segmentId,
            };
            manifest.artifacts = [...artifacts, artifact];
            manifests.write(manifest, path);
            const project = readStoredProject(baseDir, sessionDirForManifestPath(path));
            if (project && !project.remote) requestWorkspaceSearchRefreshSync(transcript.transcriptCwd);
            return { ...artifact };
        },

        recordPlanAssociation(transcript, entry) {
            const { manifest, path } = selectedManifest(transcript);
            if (entry.segmentId !== transcript.segmentId)
                throw new Error("Plan Association refers to a different transcript");
            const association = { ...entry };
            manifest.planAssociations = [...(manifest.planAssociations || []), association];
            manifests.write(manifest, path);
            return { ...association };
        },

        recordLastPlanReview(transcript, review, prior) {
            const { manifest, path } = selectedManifest(transcript);
            if (!review.planId?.trim() || !review.planName?.trim() || !review.planningAgentName?.trim()) {
                throw new Error("Plan review requires a Plan ID, name, and planning Agent");
            }
            const { submission, handledOperationId, workspaceSubmission, approvalImages } = review;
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
                throw new Error("Plan review submission does not match the execution review");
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
                    (!sameSubmission && approvalImages.segmentId !== transcript.segmentId) ||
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
            manifests.write(manifest, path);
            return structuredClone(reference);
        },
    };
    return store;
}
