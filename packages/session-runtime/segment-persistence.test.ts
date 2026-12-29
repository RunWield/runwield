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
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { getModelRuntime } from "@runwield/pi-ai/models";
import { createInteractiveSessionRuntime } from "./services.ts";
import { getSettingsManager, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { buildDeliveryReport } from "@runwield/workflow/delivery-report";
import { createValidationProgress } from "@runwield/workflow/state";
import { ManagedOperationCapability } from "./runtime/managed-operation-capability.ts";
import { sessionMechanicalValidation } from "./mechanical-validation.ts";
import { createValidationSessionPort } from "./validation-session-adapter.ts";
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

test("CORE-TUI-NAME-1: the Session Name survives execution and repair rollovers", async () => {
    await withSavedSession(async ({ root, store, session }) => {
        const faux = fauxProvider({ provider: "segment-name", tokensPerSecond: 0 });
        const models = await getModelRuntime();
        models.registerNativeProvider(faux.provider);
        await models.setRuntimeApiKey("segment-name", "fixture-key");
        const settings = getSettingsManager(root);
        settings.setDefaultModelAndProvider("segment-name", faux.getModel().id);
        await settings.flush();
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        try {
            const resumed = await runtime.resumeSession({ cwd: root, sessionId: session.runwieldSessionId });
            assert(resumed);
            const id = resumed.sessionId;
            const name = "Saved repair Session";
            faux.setResponses([
                fauxAssistantMessage(fauxToolCall("set_session_name", { name })),
                fauxAssistantMessage("Session named."),
            ]);
            assert(
                (
                    await runtime.promptUserTurn(id, {
                        initialRequest: `Name this Session ${name}.`,
                        agentName: "guide",
                        toolNames: ["set_session_name"],
                    })
                ).ok,
            );
            assertEquals(runtime.getSessionSnapshot(id)?.name, name);
            for (const kind of ["execution", "validation_repair"] as const) {
                const successor = await runtime.rollManagedSessionSegment(id, { kind, continuation: { test: kind } });
                assertEquals(runtime.getSessionSnapshot(id)?.name, name);
                assertEquals(SessionManager.open(successor.transcriptPath).getSessionName(), name);
            }
            await runtime.closeSession(id);
            const reopened = await runtime.resumeSession({ cwd: root, sessionId: session.runwieldSessionId });
            assert(reopened);
            assertEquals(runtime.getSessionSnapshot(reopened.sessionId)?.name, name);
        } finally {
            await runtime.closeAllSessions();
        }
    });
});

test("CORE-TUI-NAME-1: a rename during rollover is saved on the selected successor", async (t) => {
    await withSavedSession(async ({ root, store, session }) => {
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        const { promise: ready, resolve: signalReady } = Promise.withResolvers<void>();
        const { promise: release, resolve: finishRollover } = Promise.withResolvers<void>();
        const append = store.appendSessionTranscriptSegment.bind(store);
        t.mock.method(store, "appendSessionTranscriptSegment", async (request: Parameters<typeof append>[0]) => {
            signalReady();
            await release;
            return await append(request);
        });
        try {
            const { sessionId } = runtime.adoptManagedSession({ session });
            assert((await runtime.renameSession(sessionId, "Old name")).ok);
            const rollover = runtime.rollManagedSessionSegment(sessionId, {
                kind: "validation_repair",
                continuation: { test: "rename during rollover" },
            });
            await Promise.race([ready, rollover]);
            const rename = runtime.renameSession(sessionId, "New name");
            const renameStarted = runtime.getSessionSnapshot(sessionId)?.busy;
            finishRollover();
            const [successor, renamed] = await Promise.all([rollover, rename]);
            assertEquals(renameStarted, false, "Rename waits while rollover owns the Session");
            assert(renamed.ok);
            assertEquals(SessionManager.open(successor.transcriptPath).getSessionName(), "New name");
            await runtime.closeSession(sessionId);
            const resumed = await runtime.resumeSession({ cwd: root, sessionId: session.runwieldSessionId });
            assertEquals(runtime.getSessionSnapshot(resumed.sessionId)?.name, "New name");
        } finally {
            finishRollover();
            await runtime.closeAllSessions();
        }
    });
});

test("CORE-TUI-NAME-1: a live rename during first-message cataloging survives creation and resume", async (t) => {
    await withSavedSession(async ({ root, store }) => {
        const faux = fauxProvider({ provider: "first-message-name", tokensPerSecond: 0 });
        const models = await getModelRuntime();
        models.registerNativeProvider(faux.provider);
        await models.setRuntimeApiKey(faux.provider.name, "fixture-key");
        const settings = getSettingsManager(root);
        settings.setDefaultModelAndProvider(faux.provider.name, faux.getModel().id);
        await settings.flush();
        faux.setResponses([fauxAssistantMessage("Ready.")]);
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        const { promise: cataloging, resolve: start } = Promise.withResolvers<void>();
        const { promise: released, resolve: release } = Promise.withResolvers<void>();
        const ensure = store.ensureSessionCatalogRecord.bind(store);
        t.mock.method(store, "ensureSessionCatalogRecord", async (request: Parameters<typeof ensure>[0]) => {
            start();
            await released;
            return await ensure(request);
        });
        try {
            const { sessionId } = await runtime.createSession({
                cwd: root,
                agentName: "guide",
                deferPersistenceUntilFirstMessage: true,
            });
            assert((await runtime.renameSession(sessionId, "Before submit")).ok);
            const submit = runtime.promptUserTurn(sessionId, { initialRequest: "Hello" });
            await Promise.race([cataloging, submit]);
            assert((await runtime.renameSession(sessionId, "While saving")).ok);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.name, "While saving");
            release();
            assert((await submit).ok);
            const snapshot = runtime.getSessionSnapshot(sessionId);
            assertEquals(snapshot?.name, "While saving");
            assert(snapshot?.managed);
            await runtime.closeSession(sessionId);
            const resumed = await runtime.resumeSession({ cwd: root, sessionId: snapshot.managed.runwieldSessionId });
            assertEquals(runtime.getSessionSnapshot(resumed.sessionId)?.name, "While saving");
        } finally {
            release();
            await runtime.closeAllSessions();
        }
    });
});

test("CORE-TUI-NAME-2: resuming a Session whose name is only in an earlier segment shows that name", async () => {
    await withSavedSession(async ({ root, store, session, segment }) => {
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        try {
            const { sessionId } = runtime.adoptManagedSession({ session });
            const successor = await runtime.rollManagedSessionSegment(sessionId, {
                kind: "execution",
                continuation: { test: "older unnamed successor" },
            });
            await runtime.closeSession(sessionId);
            // A Session from before rollover copied names has only the predecessor's entry.
            SessionManager.open(segment.transcriptPath).appendSessionInfo("  Original   Session ");
            assert(!SessionManager.open(successor.transcriptPath).getSessionName());
            const resumed = await runtime.resumeSession({ cwd: root, sessionId: session.runwieldSessionId });
            assert(resumed);
            assertEquals(runtime.getSessionSnapshot(resumed.sessionId)?.name, "Original Session");
            const adopted = runtime.adoptManagedSession({ session });
            assertEquals(runtime.getSessionSnapshot(adopted.sessionId)?.name, "Original Session");
        } finally {
            await runtime.closeAllSessions();
        }
    });
});

test("delivery report updates replay under the original card identity", async () => {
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
            const updatedReport = {
                ...report,
                rows: report.rows.map((row) => (row.label === "Work Record" ? { ...row, outcome: "Created" } : row)),
            };
            const messageId = "delivery-report:guide-execution";
            const liveMessageIds: Array<string | undefined> = [];
            hosted.setEventSink((event) => {
                if (event.type === "system_status" && event.validationProgress?.deliveryReport)
                    liveMessageIds.push(event.messageId);
            });
            emitRunWieldSystemStatus(hosted, "Verified delivery.", "success", progress, { messageId });
            emitRunWieldSystemStatus(hosted, "Work Record saved.");
            emitRunWieldSystemStatus(
                hosted,
                "Verified delivery.",
                "success",
                { ...progress, deliveryReport: updatedReport },
                { messageId },
            );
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
            assertEquals(liveMessageIds, [messageId, messageId]);
            assertEquals(
                reports.map((event) => event.messageId),
                liveMessageIds,
            );
            assertEquals(
                reports.map((event) => event.validationProgress?.deliveryReport),
                JSON.parse(JSON.stringify([report, updatedReport])),
            );
            assert(reports[0]?.eventId !== reports[1]?.eventId, "The update must have its own replay cursor.");
        } finally {
            await hosted.dispose();
        }
    });
});

test("missing Session artifact storage warns without pausing confirmed delivery", async () => {
    await withSavedSession(async ({ root, store, session, segment }) => {
        const hosted = new HostedSession({
            cwd: root,
            sessionManager: SessionManager.open(segment.transcriptPath),
            managed: {
                runwieldSessionId: session.runwieldSessionId,
                projectId: segment.projectId,
                piSessionId: segment.piSessionId,
                transcriptPath: segment.transcriptPath,
                // The transcript can still accept progress, but the artifact store cannot locate this segment.
                currentSegmentId: "missing",
                activeAgent: null,
                workflowContext: null,
            },
        });
        try {
            hosted.setManagedOperationCapability(new ManagedOperationCapability(hosted, store, "validation"));
            const project = await projects.open(root);
            const { plans } = openPlanStore(project);
            const epic = await plans.write({ name: "account", type: "epic", body: "# Account" });
            const plan = await plans.write({ name: "login", parentId: epic.id, body: "Support saved accounts." });
            const writer = await plans.lock(plan.id, "validation");
            const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
            const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
            await plans.advance(writer, { type: "implement" }, planRevision(started));
            await plans.saveManualQa(writer, "- [ ] Sign in with a saved account.");
            await workflowExecutionPreferences.update(root, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            setExactProjectCustomSetting("codereview", "none", root);
            await workflowValidationCommand.save(root, "true", "exact-project");
            const port = createValidationSessionPort(hosted);
            let warning: string | undefined;
            hosted.setEventSink((event) => {
                if (
                    event.type === "system_status" &&
                    event.validationProgress?.outcome === "verified" &&
                    event.message.includes("Delivery Report")
                )
                    warning = event.message;
            });
            const result = await runValidationAttempt({
                projectRoot: root,
                planName: plan.name,
                writer,
                runtime: {
                    kind: "core",
                    session: port,
                    bindPorts: () => ({
                        session: port,
                        git: projectGit,
                        localCI: {
                            run: (options) => sessionMechanicalValidation.run({ ...options, hostedSession: hosted }),
                        },
                    }),
                },
            });
            assertEquals(result.kind, "verified", result.reason ?? "Expected verified delivery.");
            assert(result.reason?.includes("Could not show the Delivery Report in this Session"));
            assert(warning?.includes("Use wld plans report."));
            assert(await plans.deliveryReport(plan.id));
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
