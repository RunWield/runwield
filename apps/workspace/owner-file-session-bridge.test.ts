import { liveSession } from "@runwield/session-runtime/live/host";
import { projects } from "@runwield/projects";
import assert from "node:assert/strict";
import process from "node:process";
import { readdir, rename } from "node:fs/promises";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import {
    createRootSessionManager,
    resolveCreatedRootSessionPath,
    openPersistedRootSession,
    sessionDirForRoot,
} from "@runwield/session-runtime/persistence/host";
import { captureTranscriptEvidence } from "@runwield/session-runtime/transcript";
import { sessionBelongsToOwnerProject } from "./server/owner-projects.ts";
import { assertEquals } from "../../test-support/assertions.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "@runwield/resources/sqlite";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";

function countRows(database: DatabaseSync, table: string) {
    const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
    return Number(row?.count ?? -1);
}

test("browsing an empty registered Project leaves Session storage empty", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "workspace-empty-sessions-"));
    const sessionBaseDir = join(root, "sessions");
    const store = openOwnerCoordinationStore({ dbPath: join(root, "workspace.sqlite3"), sessionBaseDir });
    try {
        const checkout = join(root, "checkout");
        await fsMkdir(checkout);
        const { projectId } = store.projects.register({ root: checkout });
        const before = await readdir(sessionBaseDir);
        assert.equal((await store.listProjectSessions(projectId, { catalog: false })).total, 0);
        assert.equal(store.getSessionById("absent", projectId), null);
        assert.equal(store.readSessionManifest("absent", projectId), null);
        assert.deepEqual(await readdir(sessionBaseDir), before);
    } finally {
        store.close();
        await fsRm(root, { recursive: true, force: true });
    }
});

test("Workspace stores receipts but leaves Session authority in files", async () => {
    const rootDir = await fsMkdtemp(join(tmpdir(), "runwield-workspace-file-session-"));
    const projectRoot = join(rootDir, "project");
    const sessionBaseDir = join(rootDir, "sessions");
    const databasePath = join(rootDir, "workspace.sqlite3");
    await fsMkdir(projectRoot);
    const canonicalProjectRoot = await fsRealpath(projectRoot);
    const sessionDir = sessionDirForRoot(sessionBaseDir, canonicalProjectRoot);
    await fsMkdir(sessionDir, { recursive: true });
    const timestamp = "2026-01-01T00:00:00.000Z";
    const piSessionId = "workspace-file-session";
    const transcriptPath = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${piSessionId}.jsonl`);
    await fsWriteFile(
        transcriptPath,
        `${JSON.stringify({ type: "session", version: 3, id: piSessionId, timestamp, cwd: projectRoot })}\n`,
    );

    let runwieldSessionId = "";
    const store = openOwnerCoordinationStore({ dbPath: databasePath, sessionBaseDir });
    try {
        const workspaceProject = store.projects.register({ root: projectRoot });
        const sessionProject = store.ensureRuntimeProject({ root: projectRoot });
        const session = await store.ensureSessionCatalogRecord({
            projectId: sessionProject.projectId,
            piSessionId,
            transcriptPath,
            transcriptCwd: projectRoot,
            source: "created",
        });
        runwieldSessionId = session.runwieldSessionId;
        store.createOrGetOperationReceipt({
            requestId: "request-1",
            requestHash: "hash-1",
            runwieldSessionId,
            projectId: workspaceProject.projectId,
            expectedGeneration: null,
            kind: "continuation",
        });

        const database = new DatabaseSync(databasePath);
        try {
            assertEquals(countRows(database, "runwield_sessions"), 0);
            assertEquals(countRows(database, "session_transcript_segments"), 0);
            assertEquals(countRows(database, "session_activation_state"), 0);
            assertEquals(countRows(database, "owner_session_operations"), 1);
        } finally {
            database.close();
        }
    } finally {
        store.close();
    }

    await fsRm(databasePath);
    const coreStore = openFileSessionStore({ baseDir: sessionBaseDir });
    try {
        assertEquals(coreStore.getSessionById(runwieldSessionId)?.piSessionId, piSessionId);
    } finally {
        coreStore.close();
        await fsRm(rootDir, { recursive: true });
    }
});

test("Workspace relink preserves registration and history; removing SQLite leaves Core continuation usable", async () => {
    await withProcessGlobalTestLock(async () => {
        const home = await fsRealpath(await fsMkdtemp(join(tmpdir(), "workspace-project-continuity-")));
        const root = join(home, "original"),
            moved = join(home, "moved");
        const previous = process.env.HOME;
        process.env.HOME = home;
        try {
            await fsMkdir(root);
            const dbPath = join(home, "workspace.sqlite3");
            const store = openOwnerCoordinationStore({ dbPath });
            const registered = store.projects.register({ root });
            const project = store.ensureRuntimeProject({ root });
            const manager = await createRootSessionManager("new", root);
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "Workspace history" }],
            });
            const path = await resolveCreatedRootSessionPath(root, manager);
            const session = await store.ensureSessionCatalogRecord({
                projectId: project.projectId,
                piSessionId: manager.getSessionId(),
                transcriptPath: path,
                transcriptCwd: root,
            });
            let proof = store.acquireSessionActivation({
                runwieldSessionId: session.runwieldSessionId,
                projectId: project.projectId,
                ownerInstanceId: "workspace",
                ownerProcessKind: "test",
                phase: "bootstrap",
            });
            const evidence = await captureTranscriptEvidence({ transcriptPath: path, transcriptCwd: root });
            store.publishGenerationAndRelease(store.changeSessionActivationPhase(proof, "checkpointing"), {
                generation: 0,
                byteLength: evidence.byteLength,
                digestHex: evidence.digestHex,
                terminalEntryId: evidence.terminalEntryId,
            });
            assertEquals((await projects.open(root)).id, project.projectId);
            await rename(root, moved);
            assertEquals((await projects.open(moved)).id, project.projectId);
            const relinked = store.projects.relink({ projectId: registered.projectId, newRoot: moved });
            assertEquals(relinked.projectId, registered.projectId);
            assertEquals(
                (await store.listProjectSessions(registered.projectId)).sessions.map((item) => item.runwieldSessionId),
                [session.runwieldSessionId],
            );
            assertEquals(sessionBelongsToOwnerProject(store, session, registered.projectId), true);
            store.projects.setStatus(registered.projectId, "inactive");
            assert.throws(() => store.projects.requireActiveRoot(registered.projectId), /inactive/);
            store.projects.setStatus(registered.projectId, "active");
            store.projects.remove(registered.projectId);
            assertEquals(sessionBelongsToOwnerProject(store, session, registered.projectId), false);
            assertEquals(store.projects.get(registered.projectId), null);
            assertEquals(
                store.getSessionById(session.runwieldSessionId, project.projectId)?.runwieldSessionId,
                session.runwieldSessionId,
            );
            store.close();
            await fsRm(dbPath);
            const core = openFileSessionStore();
            assertEquals((await liveSession.listResumable(moved, core)).length, 1);
            proof = core.acquireSessionActivation({
                runwieldSessionId: session.runwieldSessionId,
                projectId: project.projectId,
                ownerInstanceId: "core",
                ownerProcessKind: "test",
                expectedGeneration: 0,
                phase: "preparing",
            });
            const reopened = await openPersistedRootSession({
                cwd: moved,
                sessionId: session.piSessionId,
                sessionPath: path,
            });
            reopened.sessionManager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "Core after SQLite removal" }],
            });
            const continued = await captureTranscriptEvidence({ transcriptPath: path, transcriptCwd: root });
            core.publishGenerationAndRelease(
                core.changeSessionActivationPhase(
                    core.changeSessionActivationPhase(proof, "hydrated"),
                    "checkpointing",
                ),
                {
                    generation: 1,
                    byteLength: continued.byteLength,
                    digestHex: continued.digestHex,
                    terminalEntryId: continued.terminalEntryId,
                },
            );
            core.close();
            const registeredAgain = openOwnerCoordinationStore({ dbPath });
            const registration = registeredAgain.projects.register({ root: moved });
            assertEquals(
                (await registeredAgain.listProjectSessions(registration.projectId)).sessions.map(
                    (item) => item.runwieldSessionId,
                ),
                [session.runwieldSessionId],
            );
            registeredAgain.close();
        } finally {
            if (previous === undefined) delete process.env.HOME;
            else process.env.HOME = previous;
            await fsRm(home, { recursive: true, force: true });
        }
    });
});

test("scoped Workspace catalogs and lists Sessions in its launch account", async () => {
    await withProcessGlobalTestLock(async () => {
        const dir = await fsRealpath(await fsMkdtemp(join(tmpdir(), "workspace-scoped-sessions-")));
        const processHome = join(dir, "process-home");
        const scopedHome = join(dir, "scoped-home");
        const root = join(dir, "project");
        for (const path of [processHome, scopedHome, root]) await fsMkdir(path);
        const previous = process.env.HOME;
        process.env.HOME = processHome;
        const recordSession = async (store: ReturnType<typeof openOwnerCoordinationStore>, label: string) => {
            const registration = store.projects.register({ root });
            const sessionProject = store.ensureRuntimeProject({ root });
            const manager = await createRootSessionManager("new", root);
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: label }],
            });
            const transcriptPath = await resolveCreatedRootSessionPath(root, manager);
            const session = await store.ensureSessionCatalogRecord({
                projectId: sessionProject.projectId,
                piSessionId: manager.getSessionId(),
                transcriptPath,
                transcriptCwd: root,
                source: "created",
            });
            return { registration, session, transcriptPath };
        };
        try {
            const outside = openOwnerCoordinationStore();
            try {
                const first = await recordSession(outside, "Process account Session");
                assert.ok(
                    first.transcriptPath.startsWith(
                        join(processHome, ".wld", "projects", first.registration.projectId, "sessions") + sep,
                    ),
                );
                process.env.HOME = scopedHome;
                const scoped = openOwnerCoordinationStore();
                const second = await (async () => {
                    try {
                        assertEquals(scoped.path, join(scopedHome, ".wld", "owner-coordination.sqlite3"));
                        assertEquals(scoped.projects.list(), []);
                        assertEquals(scoped.listSessionProjects(), []);

                        const recorded = await recordSession(scoped, "Scoped account Session");
                        assert.ok(
                            recorded.transcriptPath.startsWith(
                                join(scopedHome, ".wld", "projects", recorded.registration.projectId, "sessions") + sep,
                            ),
                        );
                        const listed = await scoped.listProjectSessions(recorded.registration.projectId);
                        assertEquals(
                            listed.sessions.map(({ runwieldSessionId }) => runwieldSessionId),
                            [recorded.session.runwieldSessionId],
                        );
                        return recorded;
                    } finally {
                        scoped.close();
                        process.env.HOME = processHome;
                    }
                })();
                assertEquals(second.registration.projectId, first.registration.projectId);
                assertEquals(outside.projects.get(second.registration.projectId), first.registration);
                assertEquals(outside.getSessionById(second.session.runwieldSessionId), null);
                const listed = await outside.listProjectSessions(first.registration.projectId);
                assertEquals(
                    listed.sessions.map(({ runwieldSessionId }) => runwieldSessionId),
                    [first.session.runwieldSessionId],
                );
            } finally {
                outside.close();
            }
        } finally {
            if (previous === undefined) delete process.env.HOME;
            else process.env.HOME = previous;
            await fsRm(dir, { recursive: true });
        }
    });
});
