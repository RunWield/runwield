import {
    syncTranscriptFileAndParent,
    createRootSessionManager,
    sessionDirForRoot,
    openPersistedRootSession,
    resolveCreatedRootSessionPath,
} from "@runwield/session-runtime/persistence/host";
import { rollSessionTranscriptSegment } from "@runwield/session-runtime/transcript/host";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, realpath, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../assertions.ts";
import { join } from "node:path";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type SessionManagerExtensions, HostedSession } from "@runwield/session-runtime/host";

import {
    PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
    projectAggregateTranscript,
    readExecutionWorkflowSnapshot,
    readPersistedTutorialContext,
} from "@runwield/session-runtime/transcript";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";

type ManagedFixture = Awaited<ReturnType<typeof createManagedFixture>>;

async function createManagedFixture(
    tutorialContext: ReturnType<typeof readPersistedTutorialContext> = null,
    customStorage = false,
) {
    const dir = await realpath(await fsMkdtemp(join(tmpdir(), "runwield-segment-rollover-")));
    const root = join(dir, "repo");
    await fsMkdir(root);
    const store = openLocalFileSessionStore(customStorage ? { baseDir: join(dir, "sessions") } : {});
    const project = store.ensureRuntimeProject({ root });
    const sessionDir = sessionDirForRoot(store.path, root);
    const manager = await createRootSessionManager("new", root, sessionDir);
    manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "before" }] });
    const piSessionId = manager.getSessionId();
    manager.appendMessage(fauxAssistantMessage("before reply"));
    const transcriptPath = await resolveCreatedRootSessionPath(root, manager, sessionDir);
    await syncTranscriptFileAndParent(transcriptPath);
    const session = await store.ensureSessionCatalogRecord({
        projectId: project.projectId,
        piSessionId,
        transcriptPath,
        transcriptCwd: root,
        source: "created",
    });
    const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
    assert(segment);
    const hosted = new HostedSession({
        id: "runtime-session",
        cwd: root,
        sessionManager: manager,
        managed: {
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            piSessionId: session.piSessionId,
            transcriptPath: session.transcriptPath,
            currentSegmentId: segment.segmentId,
            name: null,
            activeAgent: null,
            workflowContext: null,
            tutorialContext,
        },
    });
    return { dir, root, store, project, session, segment, hosted };
}

async function cleanupFixture(fixture: ManagedFixture) {
    await fixture.hosted.dispose();
    fixture.store.close();
    await fsRm(fixture.dir, { recursive: true });
}

async function readProjection(fixture: ManagedFixture) {
    const current = fixture.store.getCurrentSessionSegment(fixture.session.runwieldSessionId);
    assert(current);
    return await projectAggregateTranscript({
        cwd: fixture.root,
        runwieldSessionId: fixture.session.runwieldSessionId,
        runtimeSessionId: fixture.hosted.id,
        currentSegmentId: current.segmentId,
        segments: fixture.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId),
    });
}

test("segment rollover keeps aggregate projection readable and rolls managed metadata atomically", async () => {
    const tutorialContext = {
        version: 1,
        guidanceEnabled: true,
        shownExplanationIds: ["welcome", "plans"],
        recapShown: false,
        planId: null,
    };
    const fixture = await createManagedFixture(tutorialContext);
    const workflow: ActiveExecutionWorkflow = {
        planName: "follow-up",
        triageMeta: {},
        executionAgent: "engineer",
        executionCwd: fixture.root,
    };
    fixture.hosted.restoreActiveExecutionWorkflow(workflow, null);
    try {
        const before = await readProjection(fixture);
        assert(before.ok);
        const result = await rollSessionTranscriptSegment({
            hostedSession: fixture.hosted,
            store: fixture.store,
            kind: "execution",
            continuation: { next: "engineer" },
        });
        const after = await readProjection(fixture);
        assert(after.ok);
        assertEquals(
            after.events.map((event) => event.type),
            before.events.map((event) => event.type),
        );
        const managed = fixture.hosted.getManagedMetadata();
        assert(managed);
        assertEquals(managed.piSessionId, result.piSessionId);
        assertEquals(managed.transcriptPath, result.transcriptPath);
        assertEquals(managed.currentSegmentId, result.successorSegmentId);
        assertEquals(fixture.hosted.getRootSessionManager()?.getSessionId?.(), result.piSessionId);
        const { sessionManager: successorManager } = await openPersistedRootSession({
            cwd: fixture.root,
            sessionDir: sessionDirForRoot(fixture.store.path, fixture.root),
            sessionId: result.piSessionId,
            sessionPath: result.transcriptPath,
        });
        const marker = successorManager
            .getBranch()
            .findLast(
                (entry) => entry.type === "custom" && entry.customType === PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
            );
        assert(marker?.type === "custom");
        assertEquals(marker.data, { next: "engineer" });
        assertEquals(readPersistedTutorialContext(successorManager), tutorialContext);
        assertEquals(readExecutionWorkflowSnapshot(successorManager), { version: 1, workflow });
        await Promise.resolve((successorManager as SessionManagerExtensions).dispose?.());
    } finally {
        await cleanupFixture(fixture);
    }
});

test("segment rollover uses one generic continuation path for execution and semantic repair", async () => {
    const tutorialContext = {
        version: 1,
        guidanceEnabled: false,
        shownExplanationIds: ["welcome", "welcome", "plans"],
        recapShown: true,
        planId: null,
    };
    const fixture = await createManagedFixture(tutorialContext);
    try {
        const execution = await rollSessionTranscriptSegment({
            hostedSession: fixture.hosted,
            store: fixture.store,
            kind: "execution",
            continuation: { mode: "execution" },
        });
        const repair = await rollSessionTranscriptSegment({
            hostedSession: fixture.hosted,
            store: fixture.store,
            kind: "semantic_repair",
            continuation: { mode: "repair" },
        });
        assertEquals(execution.continuation, { mode: "execution" });
        assertEquals(repair.continuation, { mode: "repair" });
        for (const result of [execution, repair]) {
            const { sessionManager } = await openPersistedRootSession({
                cwd: fixture.root,
                sessionDir: sessionDirForRoot(fixture.store.path, fixture.root),
                sessionId: result.piSessionId,
                sessionPath: result.transcriptPath,
            });
            assertEquals(readPersistedTutorialContext(sessionManager), {
                ...tutorialContext,
                shownExplanationIds: ["welcome", "plans"],
            });
            await Promise.resolve((sessionManager as SessionManagerExtensions).dispose?.());
        }
        assertEquals(
            fixture.store
                .listSessionTranscriptSegments(fixture.session.runwieldSessionId)
                .map((segment) => segment.kind),
            ["planning", "execution", "semantic_repair"],
        );
    } finally {
        await cleanupFixture(fixture);
    }
});

test("consecutive rollovers keep parent links, the newest default, and continuous projection", async () => {
    const fixture = await createManagedFixture(null, true);
    try {
        for (let index = 0; index < 3; index += 1) {
            await rollSessionTranscriptSegment({
                hostedSession: fixture.hosted,
                store: fixture.store,
                kind: "execution",
                continuation: { index },
            });
        }
        const segments = fixture.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
        assertEquals(
            segments.map((segment) => segment.ordinal),
            [0, 1, 2, 3],
        );
        assertEquals(
            segments.slice(1).map((segment) => segment.lineageParentSegmentId),
            segments.slice(0, -1).map((segment) => segment.segmentId),
        );
        assertEquals(
            fixture.store.getCurrentSessionSegment(fixture.session.runwieldSessionId)?.segmentId,
            segments[3].segmentId,
        );
        const projected = await readProjection(fixture);
        assert(projected.ok);
    } finally {
        await cleanupFixture(fixture);
    }
});

test("a second hosted execution saves to its older segment after rollover and archive", async () => {
    const fixture = await createManagedFixture();
    const managed = fixture.hosted.getManagedMetadata();
    assert(managed);
    const { sessionManager } = await openPersistedRootSession({
        cwd: fixture.root,
        sessionDir: sessionDirForRoot(fixture.store.path, fixture.root),
        managedProjectRoot: fixture.root,
        managedSegmentCwd: fixture.root,
        sessionPath: fixture.segment.transcriptPath,
        sessionId: fixture.segment.piSessionId,
    });
    const older = new HostedSession({ id: "older-runtime", cwd: fixture.root, managed, sessionManager });
    const reopened = openLocalFileSessionStore({ baseDir: fixture.store.path });
    try {
        const successorCwd = join(fixture.dir, "successor-checkout");
        await fsMkdir(successorCwd);
        const rollover = await rollSessionTranscriptSegment({
            hostedSession: fixture.hosted,
            store: fixture.store,
            kind: "execution",
            continuation: { next: "engineer" },
            transcriptCwd: successorCwd,
        });
        assertEquals(fixture.hosted.getRootSessionManager()?.getCwd?.(), successorCwd);
        assert(reopened.archiveSession(fixture.session.runwieldSessionId).archivedAt);
        sessionManager.appendMessage({ role: "user", timestamp: Date.now(), content: "saved on the predecessor" });
        assertEquals(older.getRootSessionManager(), sessionManager);
        assertEquals(older.getManagedMetadata()?.currentSegmentId, fixture.segment.segmentId);
        assertEquals(older.cwd, fixture.root);
        assertEquals(sessionManager.getCwd(), fixture.root);
        assertEquals(
            reopened.getCurrentSessionSegment(fixture.session.runwieldSessionId)?.segmentId,
            rollover.successorSegmentId,
        );
        const result = await readProjection(fixture);
        assert(result.ok);
        const saved = result.events.find(
            (event) => event.type === "user_message" && JSON.stringify(event).includes("saved on the predecessor"),
        );
        assertEquals(saved?.segmentOrdinal, 0);
    } finally {
        await older.dispose();
        reopened.close();
        await cleanupFixture(fixture);
    }
});

test("an invalid successor storage path leaves the real predecessor selected and writable", async () => {
    const fixture = await createManagedFixture();
    try {
        const predecessor = fixture.hosted.getRootSessionManager();
        assert(predecessor?.appendMessage);
        await assertRejects(
            () =>
                rollSessionTranscriptSegment({
                    hostedSession: fixture.hosted,
                    store: fixture.store,
                    kind: "execution",
                    continuation: {},
                    successorSessionDir: join(fixture.dir, "outside-storage"),
                }),
            Error,
            "outside the RunWield session directory",
        );
        assertEquals(fixture.hosted.getRootSessionManager(), predecessor);
        assertEquals(fixture.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId), [fixture.segment]);
        predecessor.appendMessage({ role: "user", timestamp: Date.now(), content: "continue after failed rollover" });
        const result = await readProjection(fixture);
        assert(result.ok);
        assert(JSON.stringify(result.events).includes("continue after failed rollover"));
    } finally {
        await cleanupFixture(fixture);
    }
});
