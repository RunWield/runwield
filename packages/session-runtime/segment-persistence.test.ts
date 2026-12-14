import { deepStrictEqual as assertEquals, ok as assert } from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    openLocalFileSessionStore,
    type CatalogedSession,
    type FileSessionProject,
    type LocalFileSessionStore,
    type SessionTranscriptSegment,
} from "@runwield/session-runtime/persistence";
import {
    createRootSessionManager,
    resolveCreatedRootSessionPath,
    sessionDirForRoot,
    syncTranscriptFileAndParent,
} from "@runwield/session-runtime/persistence/host";
import {
    captureTranscriptEvidence,
    projectAggregateTranscript,
    recordPendingSegmentContinuation,
    recordSegmentLineageEvidence,
} from "@runwield/session-runtime/transcript";

interface CommittedSession {
    root: string;
    sessionDir: string;
    store: LocalFileSessionStore;
    project: FileSessionProject;
    session: CatalogedSession;
    segment: SessionTranscriptSegment;
}

async function withCommittedSession(run: (fixture: CommittedSession) => Promise<void>) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "runwield-segment-persistence-")));
    const root = join(dir, "repo");
    const baseDir = join(dir, "sessions");
    const sessionDir = sessionDirForRoot(baseDir, root);
    const store = openLocalFileSessionStore({ baseDir });
    try {
        await mkdir(root);
        const project = store.ensureRuntimeProject({ root, now: () => "t0" });
        const manager = await createRootSessionManager("new", root, sessionDir);
        manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "before" }] });
        const transcriptPath = await resolveCreatedRootSessionPath(root, manager, sessionDir);
        await syncTranscriptFileAndParent(transcriptPath);
        const { session, segment, proof } = await store.ensureSessionCatalogRecordAndAcquire({
            locator: {
                projectId: project.projectId,
                piSessionId: manager.getSessionId(),
                transcriptPath,
                transcriptCwd: root,
                source: "created",
            },
            activation: { ownerInstanceId: "owner-1", ownerProcessKind: "test", phase: "preparing" },
        });
        const hydrated = store.changeSessionActivationPhase(proof, "hydrated");
        const checkpointing = store.changeSessionActivationPhase(hydrated, "checkpointing");
        const evidence = await captureTranscriptEvidence({ transcriptPath, transcriptCwd: root });
        store.publishGenerationAndRelease(checkpointing, {
            generation: 0,
            byteLength: evidence.byteLength,
            terminalEntryId: evidence.terminalEntryId,
            digestHex: evidence.digestHex,
            currentSegmentId: segment.segmentId,
        });
        await run({ root, sessionDir, store, project, session, segment });
    } finally {
        store.close();
        await rm(dir, { recursive: true });
    }
}

test("a successor row without a committed generation degrades the aggregate projection", async () => {
    await withCommittedSession(async (fixture) => {
        const evidence = await captureTranscriptEvidence({
            transcriptPath: fixture.segment.transcriptPath,
            transcriptCwd: fixture.segment.transcriptCwd,
        });
        fixture.store.sealSessionTranscriptSegment({
            runwieldSessionId: fixture.session.runwieldSessionId,
            segmentId: fixture.segment.segmentId,
            evidence,
        });
        const successorManager = await createRootSessionManager("new", fixture.root, fixture.sessionDir);
        const successorPath = await resolveCreatedRootSessionPath(fixture.root, successorManager, fixture.sessionDir);
        await syncTranscriptFileAndParent(successorPath);
        await fixture.store.appendSessionTranscriptSegment({
            runwieldSessionId: fixture.session.runwieldSessionId,
            projectId: fixture.project.projectId,
            piSessionId: successorManager.getSessionId(),
            transcriptPath: successorPath,
            transcriptCwd: fixture.root,
            kind: "execution",
            lineageParentSegmentId: fixture.segment.segmentId,
        });
        const state = fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId);
        assert(state.generation);
        const projected = await projectAggregateTranscript({
            cwd: fixture.root,
            runwieldSessionId: fixture.session.runwieldSessionId,
            runtimeSessionId: "runtime-session",
            generation: state.generation,
            segments: fixture.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId),
        });
        assertEquals(projected.ok, false);
        assertEquals(projected.events, []);
    });
});

test("orphan rollover candidates are identifiable and discardable before any row exists", async () => {
    await withCommittedSession(async (fixture) => {
        const orphanManager = await createRootSessionManager("new", fixture.root, fixture.sessionDir);
        const orphanPath = await resolveCreatedRootSessionPath(fixture.root, orphanManager, fixture.sessionDir);
        recordSegmentLineageEvidence(orphanManager, {
            segmentId: "orphan-segment",
            runwieldSessionId: fixture.session.runwieldSessionId,
            parentSegmentId: fixture.segment.segmentId,
            parentPiSessionId: fixture.segment.piSessionId,
            lineageGroupKey: fixture.segment.segmentId,
        });
        recordPendingSegmentContinuation(orphanManager, { pending: true });
        await syncTranscriptFileAndParent(orphanPath);
        const candidates = await fixture.store.findOrphanRolloverCandidates({
            runwieldSessionId: fixture.session.runwieldSessionId,
            projectId: fixture.project.projectId,
            transcriptCwd: fixture.root,
        });
        assertEquals(
            candidates.map((candidate) => candidate.transcriptPath),
            [orphanPath],
        );
        await fixture.store.discardOrphanRolloverCandidate({
            runwieldSessionId: fixture.session.runwieldSessionId,
            transcriptPath: orphanPath,
        });
        const after = await fixture.store.findOrphanRolloverCandidates({
            runwieldSessionId: fixture.session.runwieldSessionId,
            projectId: fixture.project.projectId,
            transcriptCwd: fixture.root,
        });
        assertEquals(after, []);
    });
});
