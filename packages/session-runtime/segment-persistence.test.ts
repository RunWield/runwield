import { deepStrictEqual as assertEquals, ok as assert, rejects, throws } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    projectAggregateTranscript,
    recordPendingSegmentContinuation,
    recordSegmentLineageEvidence,
} from "@runwield/session-runtime/transcript";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostedSession } from "@runwield/session-runtime/host";
import { buildDeliveryReport } from "@runwield/workflow/delivery-report";
import { createValidationProgress } from "@runwield/workflow/state";
import { emitRunWieldSystemStatus } from "./validation-progress.ts";

interface SavedSession {
    root: string;
    sessionDir: string;
    store: LocalFileSessionStore;
    project: FileSessionProject;
    session: CatalogedSession;
    segment: SessionTranscriptSegment;
}

async function withSavedSession(run: (fixture: SavedSession) => Promise<void>) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "runwield-segment-persistence-")));
    const root = join(dir, "repo");
    const baseDir = join(dir, "sessions");
    await mkdir(root);
    const sessionDir = sessionDirForRoot(baseDir, root);
    const store = openLocalFileSessionStore({ baseDir });
    try {
        const project = store.ensureRuntimeProject({ root, now: () => "t0" });
        const manager = await createRootSessionManager("new", root, sessionDir);
        manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "before" }] });
        const transcriptPath = await resolveCreatedRootSessionPath(root, manager, sessionDir);
        await syncTranscriptFileAndParent(transcriptPath);
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: manager.getSessionId(),
            transcriptPath,
            transcriptCwd: root,
            source: "created",
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        assert(segment);
        await run({ root, sessionDir, store, project, session, segment });
    } finally {
        store.close();
        await rm(dir, { recursive: true });
    }
}

test("a completed delivery report replays from the saved Session once", async () => {
    await withSavedSession(async ({ root, store, session, segment }) => {
        const hosted = new HostedSession({ cwd: root, sessionManager: SessionManager.open(segment.transcriptPath) });
        try {
            const report = buildDeliveryReport({
                planName: "Guide example",
                attrs: { planId: "guide" },
                guidedReview: "none",
                codeReview: "none",
                workRecordFailed: false,
                semanticRequired: true,
                publication: {
                    landingBranch: "main",
                    publishedCommit: "delivered",
                    verifiedAt: "2026-01-01T00:00:00Z",
                },
                evidence: {
                    entries: [],
                    artifacts: [
                        { title: "Delivery Report", kind: "report", path: "delivery/guide", artifactId: "reader" },
                    ],
                },
            });
            const progress = createValidationProgress({
                kind: "workflow",
                stage: "terminal",
                outcome: "verified",
                cycle: 1,
                maxCycles: 3,
                checks: { ci: "passed", semanticReview: "passed", humanReview: "skipped", merge: "passed" },
                deliveryReport: report,
            });
            let liveMessageId: string | undefined;
            hosted.setEventSink((event) => {
                if (event.type === "system_status" && event.validationProgress?.deliveryReport)
                    liveMessageId = event.messageId;
            });
            emitRunWieldSystemStatus(hosted, "Verified delivery.", "success", progress);
            emitRunWieldSystemStatus(hosted, "Ready for input.");
            const projected = await projectAggregateTranscript({
                cwd: root,
                runwieldSessionId: session.runwieldSessionId,
                currentSegmentId: segment.segmentId,
                segments: store.listSessionTranscriptSegments(session.runwieldSessionId),
            });
            assert(projected.ok);
            const reports = projected.events.filter(
                (event) => event.type === "system_status" && event.validationProgress?.deliveryReport,
            );
            assertEquals(reports.length, 1);
            assertEquals(reports[0]?.validationProgress?.deliveryReport, JSON.parse(JSON.stringify(report)));
            assert(liveMessageId);
            assertEquals(reports[0]?.messageId, liveMessageId);
        } finally {
            await hosted.dispose();
        }
    });
});

test("a validated successor joins the saved transcript without a separate publication", async () => {
    await withSavedSession(async (fixture) => {
        const successorManager = await createRootSessionManager("new", fixture.root, fixture.sessionDir);
        const successorPath = await resolveCreatedRootSessionPath(fixture.root, successorManager, fixture.sessionDir);
        await syncTranscriptFileAndParent(successorPath);
        const successorOptions = {
            runwieldSessionId: fixture.session.runwieldSessionId,
            projectId: fixture.project.projectId,
            piSessionId: successorManager.getSessionId(),
            transcriptPath: successorPath,
            transcriptCwd: fixture.root,
            kind: "execution" as const,
            lineageParentSegmentId: fixture.segment.segmentId,
            lineageParentPiSessionId: fixture.segment.piSessionId,
        };
        await rejects(
            fixture.store.appendSessionTranscriptSegment({
                ...successorOptions,
                lineageParentPiSessionId: "other-pi",
            }),
            /predecessor does not belong/,
        );
        assertEquals(fixture.store.getCurrentSessionSegment(fixture.session.runwieldSessionId), fixture.segment);
        const successor = await fixture.store.appendSessionTranscriptSegment(successorOptions);
        fixture.store.appendSessionTranscript(
            fixture.segment,
            JSON.stringify({
                type: "message",
                id: "older-write",
                timestamp: "2026-01-01T00:00:00.000Z",
                message: { role: "user", content: "Older transcript stays writable" },
            }) + "\n",
        );
        const projected = await projectAggregateTranscript({
            cwd: fixture.root,
            runwieldSessionId: fixture.session.runwieldSessionId,
            runtimeSessionId: "runtime-session",
            currentSegmentId: successor.segmentId,
            segments: fixture.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId),
        });
        assert(projected.ok);
        assertEquals(
            projected.segments.map(({ current }) => current),
            [false, true],
        );
        assert(
            projected.events.some(
                (event) =>
                    event.segmentOrdinal === 0 &&
                    event.type === "user_message" &&
                    event.text === "Older transcript stays writable",
            ),
        );
    });
});

test("an interrupted successor is reported without replacing the saved default", async () => {
    await withSavedSession(async (fixture) => {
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
        const reopened = openLocalFileSessionStore({ baseDir: fixture.store.path });
        try {
            const before = await readFile(orphanPath);
            const listed = await reopened.listProjectSessions(fixture.project.projectId);
            assertEquals(
                listed.sessions.map(({ runwieldSessionId }) => runwieldSessionId),
                [fixture.session.runwieldSessionId],
            );
            assertEquals(
                listed.diagnostics.map(({ code, sessionPath }) => [code, sessionPath]),
                [["catalog_failed", orphanPath]],
            );
            assertEquals(reopened.getCurrentSessionSegment(fixture.session.runwieldSessionId), fixture.segment);
            assertEquals(await readFile(orphanPath), before);
        } finally {
            reopened.close();
        }
    });
});

test("a wrong Project cannot read or change a transcript through a forged selection", async () => {
    await withSavedSession(async ({ root, store, segment }) => {
        const otherRoot = join(dirname(root), "other-project");
        await mkdir(otherRoot);
        const other = store.ensureRuntimeProject({ root: otherRoot });
        assert(other.projectId !== segment.projectId);
        const forged = { ...segment, projectId: other.projectId };
        const original = await readFile(segment.transcriptPath);
        throws(() => store.readSessionTranscript(forged), /Session identity is unavailable/);
        throws(() => store.appendSessionTranscript(forged, "{}\n"), /Session identity is unavailable/);
        throws(() => store.rewriteSessionTranscript(forged, "{}\n"), /Session identity is unavailable/);
        assertEquals(await readFile(segment.transcriptPath), original);
    });
});

test("an append or rewrite cannot recreate a missing transcript", async () => {
    await withSavedSession(async ({ store, segment }) => {
        await rm(segment.transcriptPath);
        throws(() => store.appendSessionTranscript(segment, "{}\n"), { code: "ENOENT" });
        throws(() => store.rewriteSessionTranscript(segment, "{}\n"), { code: "ENOENT" });
        await rejects(readFile(segment.transcriptPath), { code: "ENOENT" });
        assertEquals(store.getCurrentSessionSegment(segment.runwieldSessionId), segment);
    });
});
