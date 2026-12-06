import {
    syncTranscriptFileAndParent,
    createRootSessionManager,
    openNativeSessionFileStore,
    openPersistedRootSession,
    resolveCreatedRootSessionPath,
} from "@runwield/session-runtime/persistence/host";
import { sessionTranscriptRollover } from "@runwield/session-runtime/transcript/host";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../../src/testing/assertions.ts";
import { join } from "node:path";
import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { type SessionManagerExtensions, HostedSession } from "@runwield/session-runtime/host";

import {
    captureTranscriptEvidence,
    PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
    projectAggregateTranscript,
    readExecutionWorkflowSnapshot,
    readPersistedTutorialContext,
} from "@runwield/session-runtime/transcript";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";

type ManagedFixture = Awaited<ReturnType<typeof createManagedFixture>>;

async function createManagedFixture(
    tutorialContext: ReturnType<typeof readPersistedTutorialContext> = null,
    ownerStore?: ReturnType<typeof openOwnerCoordinationStore>,
) {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-segment-rollover-"));
    const root = join(dir, "repo");
    await fsMkdir(root);
    const store = ownerStore ?? openOwnerCoordinationStore({ dbPath: join(dir, "owner.sqlite3") });
    const project = store.projects.register({ root, now: () => "t0" });
    const manager = await createRootSessionManager("new", root);
    manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "before" }] });
    const piSessionId = manager.getSessionId();
    const transcriptPath = await resolveCreatedRootSessionPath(root, manager);
    await Promise.resolve((manager as SessionManagerExtensions).dispose?.());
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
    let proof = store.acquireSessionActivation({
        runwieldSessionId: session.runwieldSessionId,
        projectId: project.projectId,
        ownerInstanceId: "owner-1",
        ownerProcessKind: "test",
        expectedGeneration: null,
        expectedCurrentSegmentId: segment.segmentId,
        phase: "preparing",
    });
    proof = store.changeSessionActivationPhase(proof, "hydrated");
    proof = store.changeSessionActivationPhase(proof, "checkpointing");
    const evidence = await captureTranscriptEvidence({ transcriptPath, transcriptCwd: root });
    store.publishGenerationAndRelease(proof, {
        generation: 0,
        byteLength: evidence.byteLength,
        terminalEntryId: evidence.terminalEntryId,
        digestHex: evidence.digestHex,
        currentSegmentId: segment.segmentId,
    });
    const hosted = new HostedSession({
        id: "runtime-session",
        cwd: root,
        sessionManager: null,
        managed: {
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            piSessionId: session.piSessionId,
            transcriptPath: session.transcriptPath,
            currentSegmentId: segment.segmentId,
            generation: 0,
            acknowledgedGeneration: 0,
            acknowledgedEventId: null,
            name: null,
            activeAgent: null,
            workflowContext: null,
            tutorialContext,
        },
    });
    return { dir, root, store, project, session, segment, hosted };
}

async function cleanupFixture(fixture: ManagedFixture) {
    fixture.store.close();
    await fsRm(fixture.dir, { recursive: true });
}

async function readProjection(fixture: ManagedFixture) {
    const state = fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId);
    assert(state.generation);
    return await projectAggregateTranscript({
        cwd: fixture.root,
        runwieldSessionId: fixture.session.runwieldSessionId,
        runtimeSessionId: fixture.hosted.id,
        generation: state.generation,
        segments: fixture.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId),
    });
}

test("segment rollover keeps aggregate projection readable and rolls managed metadata atomically", async () => {
    await withProcessGlobalTestLock(async () => {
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
            const result = await sessionTranscriptRollover.rollManaged({
                hostedSession: fixture.hosted,
                ownerCoordinationStore: fixture.store,
                ownerInstanceId: "owner-1",
                ownerProcessKind: "test",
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
            assertEquals(managed.generation, 1);
            assertEquals(fixture.hosted.getRootSessionManager(), null);
            const { sessionManager: successorManager } = await openPersistedRootSession({
                cwd: fixture.root,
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
            const postProof = fixture.store.acquireSessionActivation({
                runwieldSessionId: managed.runwieldSessionId,
                projectId: managed.projectId,
                ownerInstanceId: "owner-2",
                ownerProcessKind: "test",
                expectedGeneration: managed.generation,
                expectedCurrentSegmentId: managed.currentSegmentId,
                phase: "preparing",
            });
            fixture.store.releaseUnchangedActivation(postProof);
        } finally {
            await cleanupFixture(fixture);
        }
    });
});

test("segment rollover does not dehydrate a hosted manager when activation acquisition rejects", async () => {
    await withProcessGlobalTestLock(async () => {
        const fixture = await createManagedFixture();
        try {
            const managed = fixture.hosted.getManagedMetadata();
            assert(managed);
            const { sessionManager } = await openPersistedRootSession({
                cwd: fixture.root,
                sessionId: managed.piSessionId,
                sessionPath: managed.transcriptPath,
            });
            const hosted = new HostedSession({
                id: "runtime-session-with-manager",
                cwd: fixture.root,
                sessionManager,
                managed,
            });
            await assertRejects(
                async () =>
                    await sessionTranscriptRollover.rollManaged({
                        hostedSession: hosted,
                        ownerCoordinationStore: fixture.store,
                        ownerInstanceId: "owner-1",
                        ownerProcessKind: "test",
                        kind: "execution",
                        continuation: { next: "engineer" },
                        expectedGeneration: 99,
                    }),
            );
            assertEquals(hosted.getRootSessionManager(), sessionManager);
            assertEquals(hosted.getRootSessionManager()?.getSessionId?.(), managed.piSessionId);
            await hosted.dispose();
        } finally {
            await cleanupFixture(fixture);
        }
    });
});

test("segment rollover uses one generic continuation path for execution and semantic repair", async () => {
    await withProcessGlobalTestLock(async () => {
        const tutorialContext = {
            version: 1,
            guidanceEnabled: false,
            shownExplanationIds: ["welcome", "welcome", "plans"],
            recapShown: true,
            planId: null,
        };
        const fixture = await createManagedFixture(tutorialContext);
        try {
            const execution = await sessionTranscriptRollover.rollManaged({
                hostedSession: fixture.hosted,
                ownerCoordinationStore: fixture.store,
                ownerInstanceId: "owner-1",
                ownerProcessKind: "test",
                kind: "execution",
                continuation: { mode: "execution" },
            });
            const repair = await sessionTranscriptRollover.rollManaged({
                hostedSession: fixture.hosted,
                ownerCoordinationStore: fixture.store,
                ownerInstanceId: "owner-1",
                ownerProcessKind: "test",
                kind: "semantic_repair",
                continuation: { mode: "repair" },
            });
            assertEquals(execution.continuation, { mode: "execution" });
            assertEquals(repair.continuation, { mode: "repair" });
            for (const result of [execution, repair]) {
                const { sessionManager } = await openPersistedRootSession({
                    cwd: fixture.root,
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
});

test("consecutive rollovers preserve one unsealed current segment and continuous projection", async () => {
    await withProcessGlobalTestLock(async () => {
        const fixture = await createManagedFixture();
        try {
            for (let index = 0; index < 3; index += 1) {
                await sessionTranscriptRollover.rollManaged({
                    hostedSession: fixture.hosted,
                    ownerCoordinationStore: fixture.store,
                    ownerInstanceId: "owner-1",
                    ownerProcessKind: "test",
                    kind: "execution",
                    continuation: { index },
                });
            }
            const segments = fixture.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
            assertEquals(
                segments.map((segment) => segment.ordinal),
                [0, 1, 2, 3],
            );
            assertEquals(segments.filter((segment) => !segment.sealedAt).length, 1);
            const generations = fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId);
            assertEquals(generations.generation?.generation, 3);
            const projected = await readProjection(fixture);
            assert(projected.ok);
        } finally {
            await cleanupFixture(fixture);
        }
    });
});

test("a stale rollover proof cannot settle or close the native writer that owns its operation", async () => {
    await withProcessGlobalTestLock(async () => {
        const fixture = await createManagedFixture();
        try {
            const proof = fixture.store.acquireSessionActivation({
                runwieldSessionId: fixture.session.runwieldSessionId,
                projectId: fixture.project.projectId,
                ownerInstanceId: "existing-owner",
                ownerProcessKind: "test",
                expectedGeneration: 0,
                expectedCurrentSegmentId: fixture.segment.segmentId,
                phase: "preparing",
            });
            const original = fixture.store.readActiveSessionTranscript(proof);
            await assertRejects(
                () =>
                    sessionTranscriptRollover.rollActive({
                        hostedSession: fixture.hosted,
                        ownerCoordinationStore: fixture.store,
                        activeProof: { ...proof, fence: proof.fence - 1 },
                        kind: "execution",
                        continuation: { next: "engineer" },
                    }),
                Error,
                "Session writer proof was rejected",
            );
            assertEquals(fixture.store.readActiveSessionTranscript(proof), original);
            assertEquals(fixture.store.inspectSessionActivation(proof.runwieldSessionId).activation?.state, "active");
            assertEquals(fixture.store.listSessionTranscriptSegments(proof.runwieldSessionId), [fixture.segment]);
            fixture.store.releaseUnchangedActivation(proof);
        } finally {
            await cleanupFixture(fixture);
        }
    });
});

test("rollover admission preserves foreign, ineligible, and newer native writers", async () => {
    await withProcessGlobalTestLock(async () => {
        const first = await createManagedFixture();
        const second = await createManagedFixture(null, first.store);
        const store = first.store;
        try {
            const firstWriter = store.acquireSessionActivation({
                runwieldSessionId: first.session.runwieldSessionId,
                projectId: first.project.projectId,
                ownerInstanceId: "first-writer",
                ownerProcessKind: "test",
                expectedGeneration: 0,
                expectedCurrentSegmentId: first.segment.segmentId,
                phase: "preparing",
            });
            const secondWriter = store.acquireSessionActivation({
                runwieldSessionId: second.session.runwieldSessionId,
                projectId: second.project.projectId,
                ownerInstanceId: "second-writer",
                ownerProcessKind: "test",
                expectedGeneration: 0,
                expectedCurrentSegmentId: second.segment.segmentId,
                phase: "preparing",
            });
            const options = {
                ownerCoordinationStore: store,
                kind: "execution",
                continuation: { next: "engineer" },
            } as const;
            const firstContents = store.readActiveSessionTranscript(firstWriter);
            const secondContents = store.readActiveSessionTranscript(secondWriter);

            await assertRejects(
                () =>
                    sessionTranscriptRollover.rollActive({
                        ...options,
                        hostedSession: first.hosted,
                        activeProof: secondWriter,
                    }),
                Error,
                "Rollover writer identity was rejected",
            );
            await assertRejects(
                () =>
                    sessionTranscriptRollover.rollActive({
                        ...options,
                        hostedSession: second.hosted,
                        activeProof: secondWriter,
                        expectedGeneration: null,
                    }),
                Error,
                "Session generation changed; refresh and retry",
            );
            const firstHydrated = store.changeSessionActivationPhase(firstWriter, "hydrated");
            const firstTurning = store.changeSessionActivationPhase(firstHydrated, "turning");
            await assertRejects(
                () =>
                    sessionTranscriptRollover.rollActive({
                        ...options,
                        hostedSession: first.hosted,
                        activeProof: firstTurning,
                    }),
                Error,
                "Rollover writer identity was rejected",
            );
            assertEquals(store.readActiveSessionTranscript(firstTurning), firstContents);
            assertEquals(store.readActiveSessionTranscript(secondWriter), secondContents);
            assertEquals(
                store.getCurrentSessionSegment(firstWriter.runwieldSessionId)?.segmentId,
                first.segment.segmentId,
            );
            assertEquals(
                store.getCurrentSessionSegment(secondWriter.runwieldSessionId)?.segmentId,
                second.segment.segmentId,
            );
            const rolled = await sessionTranscriptRollover.rollActive({
                ...options,
                hostedSession: second.hosted,
                activeProof: secondWriter,
                expectedGeneration: 0,
            });
            assertEquals(rolled.generation, 1);
            assertEquals(store.readActiveSessionTranscript(firstTurning), firstContents);
            store.releaseUnchangedActivation(firstTurning);
        } finally {
            await cleanupFixture(first);
            await fsRm(second.dir, { recursive: true });
        }
    });
});

test("a fresh store finds an interrupted rollover without discarding committed history", async () => {
    await withProcessGlobalTestLock(async () => {
        const fixture = await createManagedFixture();
        const saved = openNativeSessionFileStore({ baseDir: fixture.store.sessionStorageDirectory });
        try {
            const identity = {
                runwieldSessionId: fixture.session.runwieldSessionId,
                projectId: fixture.project.projectId,
            };
            const before = fixture.store.inspectSessionActivation(identity.runwieldSessionId).generation;
            const options = {
                hostedSession: fixture.hosted,
                ownerCoordinationStore: fixture.store,
                ownerInstanceId: "retry-owner",
                ownerProcessKind: "test",
                kind: "execution",
                continuation: { next: "engineer" },
            } as const;
            await assertRejects(
                () =>
                    sessionTranscriptRollover.rollManaged({
                        ...options,
                        now() {
                            throw new Error("interrupted before publication");
                        },
                    }),
                Error,
                "interrupted before publication",
            );
            assertEquals(saved.inspectSessionActivation(identity.runwieldSessionId).generation, before);
            assertEquals(
                saved.getCurrentSessionSegment(identity.runwieldSessionId)?.segmentId,
                fixture.segment.segmentId,
            );
            const candidates = await saved.findOrphanRolloverCandidates({ ...identity, transcriptCwd: fixture.root });
            assertEquals(candidates.length, 1);
            const [orphan] = candidates;
            assertEquals(orphan.parentSegmentId, fixture.segment.segmentId);
            await assertRejects(
                () =>
                    saved.discardOrphanRolloverCandidate({
                        ...identity,
                        transcriptPath: fixture.segment.transcriptPath,
                    }),
                Error,
                "Committed Session transcript cannot be discarded",
            );
            await saved.discardOrphanRolloverCandidate({ ...identity, transcriptPath: orphan.transcriptPath });
            const retried = await sessionTranscriptRollover.rollManaged({ ...options, ownerCoordinationStore: saved });
            assertEquals(retried.generation, 1);
            assertEquals(
                saved.listSessionTranscriptSegments(identity.runwieldSessionId).map((segment) => segment.segmentId),
                [fixture.segment.segmentId, retried.successorSegmentId],
            );
        } finally {
            saved.close();
            await cleanupFixture(fixture);
        }
    });
});
