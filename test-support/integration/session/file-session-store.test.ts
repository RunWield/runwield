import { projects } from "@runwield/projects";
import {
    FILE_SESSION_STORE_VERSION,
    projectPath,
    lockPath,
    manifestPath,
    recoveryDescriptorPath,
} from "@runwield/session-files";
import { execPath, platform } from "node:process";
import { getCwd } from "@runwield/resources/home";
import { spawnNativeProcess } from "@runwield/resources/process";
import { collectProcessOutput } from "../../subprocess-output.ts";
import { runtimeSourceArgs } from "../../runtime-source-args.ts";
import { readdirSync, readFileSync } from "node:fs";
import { openNativeFileLock } from "@runwield/resources/fs";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertFalse, assertThrows } from "../../assertions.ts";
import { dirname, join } from "node:path";
import { classifyRootSessionLocator, sessionDirForRoot } from "@runwield/session-runtime/persistence/host";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import type { PlanAssociation, SessionSegmentLineageEvidence } from "@runwield/session-runtime/transcript";
import { getWorkspaceSearchRefreshMarker } from "@runwield/resources/workspace-search-refresh";

const TIMESTAMP = "2026-01-01T00:00:00.000Z";

type TestLineage = Required<SessionSegmentLineageEvidence>;

async function writeTranscript(
    sessionDir: string,
    cwd: string,
    id: string,
    lineage: TestLineage | null = null,
    timestamp = TIMESTAMP,
) {
    await mkdir(sessionDir, { recursive: true });
    const path = join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
    const entries = [JSON.stringify({ type: "session", version: 3, id, timestamp, cwd })];
    if (lineage) {
        entries.push(JSON.stringify({ type: "custom", customType: "runwield.segment_lineage", data: lineage }));
    }
    await writeFile(path, `${entries.join("\n")}\n`);
    return path;
}

async function makeFixture() {
    const rootDir = await mkdtemp(join(tmpdir(), "runwield-file-session-store-"));
    const projectRoot = join(rootDir, "project");
    const sessionBaseDir = join(rootDir, "sessions");
    await mkdir(projectRoot);
    const canonicalProjectRoot = await realpath(projectRoot);
    const sessionDir = sessionDirForRoot(sessionBaseDir, canonicalProjectRoot);
    return { rootDir, projectRoot, sessionBaseDir, sessionDir };
}

test(
    "local Session creation and reconnect use the same admitted Project across login HOME spellings",
    { skip: platform === "win32" },
    async () => {
        const { withProcessGlobalTestLock } = await import("../../process-global-lock.ts");
        await withProcessGlobalTestLock(async () => {
            const base = await realpath(await mkdtemp(join(tmpdir(), "session-home-alias-")));
            const physical = join(base, "physical");
            const alias = join(base, "alias");
            const previous = process.env.HOME;
            await mkdir(physical);
            await symlink(physical, alias);
            try {
                process.env.HOME = alias;
                const projectRoot = join(base, "project");
                await mkdir(projectRoot);
                try {
                    const project = await projects.open(projectRoot);
                    const sessions = join(alias, ".wld", "sessions");
                    const store = openLocalFileSessionStore({ baseDir: sessions });
                    const current = store.ensureRuntimeProject({ root: projectRoot });
                    assertEquals(current.projectId, project.id);
                    const transcript = await writeTranscript(join(project.path, "sessions"), projectRoot, "alias-test");
                    const found = await store.ensureSessionCatalogRecord({
                        projectId: current.projectId,
                        piSessionId: "alias-test",
                        transcriptCwd: projectRoot,
                        transcriptPath: transcript,
                        source: "created",
                    });
                    store.close();
                    for (const home of [physical, alias]) {
                        process.env.HOME = home;
                        const reopened = openLocalFileSessionStore({ baseDir: join(home, ".wld", "sessions") });
                        try {
                            assertEquals(
                                reopened.ensureRuntimeProject({ root: projectRoot }).projectId,
                                current.projectId,
                            );
                            assertEquals(
                                (await reopened.listProjectSessions(current.projectId)).sessions.map(
                                    (s) => s.runwieldSessionId,
                                ),
                                [found.runwieldSessionId],
                            );
                            assertEquals(
                                reopened.getSessionById(found.runwieldSessionId, current.projectId)?.runwieldSessionId,
                                found.runwieldSessionId,
                            );
                            for (const spelling of [physical, alias]) {
                                const sessionPath = transcript.replace(physical, spelling);
                                const classified = await classifyRootSessionLocator({
                                    cwd: projectRoot,
                                    sessionPath,
                                    ownerCoordinationStore: reopened,
                                });
                                assertEquals(classified.kind, "managed");
                                assertEquals(
                                    reopened.findSessionByLocator({
                                        projectId: current.projectId,
                                        transcriptPath: sessionPath,
                                    })?.runwieldSessionId,
                                    found.runwieldSessionId,
                                );
                            }
                            const resumed = await reopened.ensureSessionCatalogRecord({
                                projectId: current.projectId,
                                piSessionId: "alias-test",
                                transcriptCwd: projectRoot,
                                transcriptPath: transcript.replace(physical, home),
                                source: "catalog",
                            });
                            assertEquals(resumed.runwieldSessionId, found.runwieldSessionId);
                        } finally {
                            reopened.close();
                        }
                    }
                } finally {
                    await rm(projectRoot, { recursive: true });
                }
            } finally {
                if (previous === undefined) delete process.env.HOME;
                else process.env.HOME = previous;
                await rm(base, { recursive: true, force: true });
            }
        });
    },
);

test("a new Session can start in the current store when an older store shares its Project ID", async () => {
    const fixture = await makeFixture();
    const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
    try {
        const oldRoot = join(fixture.rootDir, "old-project");
        await mkdir(oldRoot);
        const previous = store.ensureRuntimeProject({ root: oldRoot, now: () => TIMESTAMP });
        const oldSessionDir = sessionDirForRoot(store.path, oldRoot);
        const oldTranscript = await writeTranscript(oldSessionDir, oldRoot, "old-session");
        const project = store.ensureRuntimeProject({
            root: fixture.projectRoot,
            now: () => "2026-01-02T00:00:00.000Z",
        });
        await writeFile(projectPath(oldSessionDir), JSON.stringify({ ...previous, projectId: project.projectId }));
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "new-session");
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "new-session",
            transcriptPath,
            transcriptCwd: fixture.projectRoot,
            source: "created",
        });
        assertEquals(session.transcriptPath, transcriptPath);
        const { sessions } = await store.listProjectSessions(project.projectId);
        assertEquals(sessions.map((item) => item.transcriptPath).sort(), [oldTranscript, transcriptPath].sort());
    } finally {
        store.close();
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("Core catalogs every local Session without creating a Workspace database", async () => {
    const fixture = await makeFixture();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "legacy-session");
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const first = await store.listProjectSessions(project.projectId);
        assertEquals(first.sessions.length, 1);
        assertEquals(first.sessions[0].piSessionId, "legacy-session");
        assertEquals(first.sessions[0].transcriptPath, transcriptPath);
        assertEquals(
            store.listSessionTranscriptSegments(first.sessions[0].runwieldSessionId).map((item) => item.kind),
            ["planning"],
        );
        assertFalse(await exists(join(fixture.rootDir, "owner-coordination.sqlite3")));
        const stableId = first.sessions[0].runwieldSessionId;
        store.close();

        const reopened = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        assertEquals((await reopened.listProjectSessions(project.projectId)).sessions[0].runwieldSessionId, stableId);
        reopened.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("Windows aliases share one saved Session authority", { skip: platform !== "win32" }, async () => {
    const fixture = await makeFixture();
    const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
    try {
        const canonicalRoot = await realpath(fixture.projectRoot);
        const alias = fixture.projectRoot.toUpperCase();
        const project = store.ensureRuntimeProject({ root: alias });
        assertEquals(project.currentRoot, canonicalRoot);
        assertEquals(store.ensureRuntimeProject({ root: canonicalRoot }).projectId, project.projectId);
        assertEquals(store.listSessionProjects().length, 1);
        assertEquals(sessionDirForRoot(fixture.sessionBaseDir, alias), fixture.sessionDir);
        const transcriptPath = await writeTranscript(fixture.sessionDir, alias, "Alias Transcript");
        const sessions = await store.listProjectSessions(project.projectId);
        assertEquals(
            sessions.sessions.map((session) => session.piSessionId),
            ["Alias Transcript"],
        );
        assertEquals(
            store.findSessionByLocator({ transcriptPath: transcriptPath.toUpperCase() })?.runwieldSessionId,
            sessions.sessions[0].runwieldSessionId,
        );
    } finally {
        store.close();
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("Project Session listing paginates and provides a sorted unpaged snapshot", async () => {
    const fixture = await makeFixture();
    try {
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        for (let index = 0; index < 101; index += 1) {
            await writeTranscript(
                fixture.sessionDir,
                fixture.projectRoot,
                `session-${index}`,
                null,
                new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
            );
        }

        const firstPage = await store.listProjectSessions(project.projectId, { page: 0, pageSize: 30 });
        const secondPage = await store.listProjectSessions(project.projectId, { page: 1, pageSize: 30 });
        const snapshot = await store.listProjectSessions(project.projectId, { all: true, catalog: false });

        assertEquals(snapshot.sessions.length, 101);
        assertEquals(snapshot.sessions.slice(0, 30), firstPage.sessions);
        assertEquals(snapshot.sessions.slice(30, 60), secondPage.sessions);
        assertEquals(firstPage.sessions.length, 30);
        assertEquals(secondPage.sessions.length, 30);
        assertEquals(firstPage.total, 101);
        assertEquals(firstPage.hasNext, true);
        assertEquals(secondPage.hasNext, true);
        assertEquals(firstPage.sessions[0].piSessionId, "session-100");
        assertEquals(snapshot.sessions[snapshot.sessions.length - 1].piSessionId, "session-0");
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("real and symlinked Project roots share one file authority", async () => {
    const fixture = await makeFixture();
    const linkedRoot = join(fixture.rootDir, "project-link");
    try {
        await symlink(fixture.projectRoot, linkedRoot);
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const realProject = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const linkedProject = store.ensureRuntimeProject({ root: linkedRoot });
        assertEquals(linkedProject.projectId, realProject.projectId);
        assertEquals(
            store.listSessionProjects().filter((project) => project.projectId === realProject.projectId).length,
            1,
        );
        const linkedSessionDir = fixture.sessionDir;
        assertEquals(
            (await classifyRootSessionLocator({ cwd: linkedRoot, ownerCoordinationStore: store })).project?.projectId,
            realProject.projectId,
        );
        assertEquals(
            (await classifyRootSessionLocator({ cwd: fixture.projectRoot, ownerCoordinationStore: store })).project
                ?.projectId,
            realProject.projectId,
        );

        const transcriptPath = await writeTranscript(linkedSessionDir, linkedRoot, "linked-session");
        const session = await store.ensureSessionCatalogRecord({
            projectId: linkedProject.projectId,
            piSessionId: "linked-session",
            transcriptPath,
            transcriptCwd: linkedRoot,
            source: "created",
        });
        assertEquals(session.projectId, realProject.projectId);
        assertEquals(session.transcriptPath, transcriptPath);
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("successor segments stay in the saved Project store when their transcript cwd changes", async () => {
    const fixture = await makeFixture();
    const worktreeRoot = join(fixture.rootDir, "worktree-project");
    const linkedWorktreeRoot = join(fixture.rootDir, "worktree-link");
    try {
        await mkdir(worktreeRoot);
        await symlink(worktreeRoot, linkedWorktreeRoot);
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const originalPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "predecessor-session");
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "predecessor-session",
            transcriptPath: originalPath,
            transcriptCwd: fixture.projectRoot,
        });
        const worktreeSessionDir = fixture.sessionDir;
        const transcriptPath = await writeTranscript(worktreeSessionDir, linkedWorktreeRoot, "successor-session");

        const predecessor = store.getCurrentSessionSegment(session.runwieldSessionId);
        assert(predecessor);
        const safe = await store.appendSessionTranscriptSegment({
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            piSessionId: "successor-session",
            transcriptPath,
            transcriptCwd: linkedWorktreeRoot,
            kind: "execution",
            lineageParentSegmentId: predecessor.segmentId,
            lineageParentPiSessionId: predecessor.piSessionId,
        });

        assertEquals(safe.piSessionId, "successor-session");
        assertEquals(safe.transcriptPath, transcriptPath);
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("artifact references deduplicate and retain their source segment after reopen", async () => {
    const fixture = await makeFixture();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "artifact-session");
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "artifact-session",
            transcriptPath,
            transcriptCwd: fixture.projectRoot,
            source: "created",
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        assert(segment);

        const artifact = store.registerSessionArtifact(segment, {
            kind: "prd",
            path: "docs/prd/session-sidebar.md",
            title: "Session Sidebar",
            registeredBy: "Ideator",
            idFactory: () => "artifact-1",
            now: () => TIMESTAMP,
        });
        const duplicate = store.registerSessionArtifact(segment, {
            kind: "prd",
            path: "docs/prd/session-sidebar.md",
            title: "Changed title",
            registeredBy: "Ideator",
            idFactory: () => "artifact-2",
        });

        assertEquals(artifact, {
            artifactId: "artifact-1",
            kind: "prd",
            path: "docs/prd/session-sidebar.md",
            title: "Session Sidebar",
            registeredAt: TIMESTAMP,
            registeredBy: "Ideator",
            sourceSegmentId: segment.segmentId,
        });
        assertEquals(duplicate, artifact);
        assertEquals(store.listSessionArtifacts(session.runwieldSessionId), [artifact]);

        store.close();
        const reopened = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        assertEquals(reopened.listSessionArtifacts(session.runwieldSessionId), [artifact]);
        reopened.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("created and loaded Sessions do not scan unrelated Session manifests", async () => {
    const fixture = await makeFixture();
    const siblingRoot = join(fixture.rootDir, "sibling-project");
    try {
        await mkdir(siblingRoot);
        const canonicalSiblingRoot = await realpath(siblingRoot);
        const siblingSessionDir = sessionDirForRoot(fixture.sessionBaseDir, canonicalSiblingRoot);
        const siblingTranscript = await writeTranscript(siblingSessionDir, canonicalSiblingRoot, "sibling-session");
        const seedStore = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const siblingProject = seedStore.ensureRuntimeProject({ root: canonicalSiblingRoot, now: () => TIMESTAMP });
        const sibling = await seedStore.ensureSessionCatalogRecord({
            projectId: siblingProject.projectId,
            piSessionId: "sibling-session",
            transcriptPath: siblingTranscript,
            transcriptCwd: canonicalSiblingRoot,
            source: "created",
            idFactory: () => "sibling-runwield-session",
            now: () => TIMESTAMP,
        });
        seedStore.close();
        const siblingManifest = manifestPath(siblingSessionDir, sibling.runwieldSessionId);
        await rm(siblingManifest);
        assertFalse(await exists(siblingManifest));

        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "current-session");
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const current = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "current-session",
            transcriptPath,
            transcriptCwd: fixture.projectRoot,
            source: "created",
            idFactory: () => "current-runwield-session",
        });
        assertFalse(await exists(siblingManifest));
        assertEquals(store.listSessionArtifacts(current.runwieldSessionId), []);
        assertFalse(await exists(siblingManifest));
        store.close();

        const reopened = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        assertEquals(reopened.findSessionByLocator({ transcriptPath })?.runwieldSessionId, current.runwieldSessionId);
        assertFalse(await exists(siblingManifest));
        assertEquals(
            reopened.getSessionById(current.runwieldSessionId, project.projectId)?.runwieldSessionId,
            current.runwieldSessionId,
        );
        assertFalse(await exists(siblingManifest));
        reopened.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("cached Session manifests refresh after another surface publishes a change", async () => {
    const fixture = await makeFixture();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "shared-session");
        const reader = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = reader.ensureRuntimeProject({ root: fixture.projectRoot });
        const session = await reader.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "shared-session",
            transcriptPath,
            transcriptCwd: fixture.projectRoot,
            source: "created",
        });
        const segment = reader.getCurrentSessionSegment(session.runwieldSessionId);
        assert(segment);
        assertEquals(reader.listSessionArtifacts(session.runwieldSessionId), []);

        const writer = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const artifact = writer.registerSessionArtifact(segment, {
            kind: "report",
            path: "reports/fresh.md",
            title: "Fresh report",
            registeredBy: "Reviewer",
            idFactory: () => "fresh-artifact",
            now: () => TIMESTAMP,
        });

        assertEquals(reader.listSessionArtifacts(session.runwieldSessionId), [artifact]);
        writer.close();
        reader.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("concurrent legacy imports in separate processes return the same saved Session ID", async () => {
    const fixture = await makeFixture();
    const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
    const controller = new AbortController();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "legacy-race");
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const gate = join(fixture.rootDir, "start-import");
        const workers = ["first", "second"].map((name) => {
            const ready = join(fixture.rootDir, name);
            const source = `
                import { existsSync, writeFileSync } from "node:fs";
                import { openLocalFileSessionStore } from ${JSON.stringify(import.meta.resolve("@runwield/session-runtime/persistence"))};
                const store = openLocalFileSessionStore({ baseDir: ${JSON.stringify(store.path)} });
                writeFileSync(${JSON.stringify(ready)}, "ready");
                while (!existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 5));
                const session = await store.ensureSessionCatalogRecord({
                    projectId: ${JSON.stringify(project.projectId)}, piSessionId: "legacy-race",
                    transcriptCwd: ${JSON.stringify(fixture.projectRoot)}, transcriptPath: ${JSON.stringify(transcriptPath)},
                    source: "catalog", idFactory: () => ${JSON.stringify(name)},
                });
                console.log(session.runwieldSessionId);
                store.close();
            `;
            const worker = spawnNativeProcess(execPath, {
                args: runtimeSourceArgs(["eval", source]),
                cwd: getCwd(),
                stdin: "null",
                stdout: "piped",
                stderr: "piped",
                signal: controller.signal,
            });
            return { ready, output: collectProcessOutput(worker) };
        });
        const deadline = Date.now() + 5000;
        while (!(await Promise.all(workers.map(({ ready }) => exists(ready)))).every(Boolean)) {
            assert(Date.now() < deadline, "Both import processes must reach the start gate");
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await writeFile(gate, "start");
        const outputs = await Promise.all(workers.map(({ output }) => output));
        const ids = outputs.map(({ success, stderr, stdout }) => {
            assert(success, new TextDecoder().decode(stderr));
            return new TextDecoder().decode(stdout).trim();
        });
        assert(ids[0]);
        assertEquals(ids[0], ids[1]);
        const listing = await store.listProjectSessions(project.projectId, { catalog: false });
        assertEquals(
            listing.sessions.map(({ runwieldSessionId }) => runwieldSessionId),
            [ids[0]],
        );
    } finally {
        controller.abort();
        store.close();
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("a missing or damaged manifest is restored from transcript-adjacent recovery evidence", async () => {
    const fixture = await makeFixture();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "recover-session");
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "recover-session",
            transcriptPath,
            transcriptCwd: fixture.projectRoot,
            source: "created",
        });
        const manifestPath = join(
            fixture.sessionDir,
            ".runwield",
            "session-bundles",
            session.runwieldSessionId,
            "manifest.json",
        );
        await rm(manifestPath);
        assertEquals(store.getSessionById(session.runwieldSessionId)?.runwieldSessionId, session.runwieldSessionId);
        await writeFile(manifestPath, "not json\n");
        const fresh = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        try {
            assertEquals(
                fresh.findSessionByLocator({ transcriptPath, projectId: project.projectId })?.runwieldSessionId,
                session.runwieldSessionId,
            );
        } finally {
            fresh.close();
        }
        const bundleEntries = [...readdirSync(dirname(manifestPath), { withFileTypes: true })];
        assert(bundleEntries.some((entry) => entry.name.startsWith("manifest.json.damaged-")));
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("transcript lineage reconstructs one ordered Session without a database or manifest", async () => {
    const fixture = await makeFixture();
    try {
        const planningPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "planning");
        await writeFile(
            planningPath,
            `${JSON.stringify({
                type: "custom",
                customType: "runwield.plan_association",
                data: {
                    planId: "planning-plan",
                    planName: "planning-plan",
                    purpose: "planning",
                    segmentId: "planning-segment",
                    segmentKind: "planning",
                    recordedAt: TIMESTAMP,
                },
            })}\n`,
            { flag: "a" },
        );
        const executionPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "execution", {
            runwieldSessionId: "stable-session",
            segmentId: "execution-segment",
            parentSegmentId: "planning-segment",
            parentPiSessionId: "planning",
            lineageGroupKey: "planning-segment",
            kind: "execution",
        });
        await writeFile(
            executionPath,
            `${JSON.stringify({
                type: "custom",
                customType: "runwield.plan_association",
                data: {
                    planId: "continuation-boundary-plan",
                    planName: "continuation-boundary-plan",
                    purpose: "planning",
                    segmentId: "execution-segment",
                    segmentKind: "execution",
                    recordedAt: TIMESTAMP,
                },
            })}\n${JSON.stringify({ type: "custom", customType: "runwield.pending_segment_continuation", data: {} })}\n`,
            { flag: "a" },
        );
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const result = await store.listProjectSessions(project.projectId);
        assertEquals(result.diagnostics, []);
        assertEquals(result.sessions.length, 1);
        assertEquals(result.sessions[0].runwieldSessionId, "stable-session");
        assertEquals(
            store.listSessionTranscriptSegments("stable-session").map((item) => ({
                piSessionId: item.piSessionId,
                kind: item.kind,
                ordinal: item.ordinal,
            })),
            [
                { piSessionId: "planning", kind: "planning", ordinal: 0 },
                { piSessionId: "execution", kind: "execution", ordinal: 1 },
            ],
        );
        assertEquals(store.listSessionPlanAssociations("stable-session"), [
            {
                planId: "planning-plan",
                planName: "planning-plan",
                purpose: "planning",
                segmentId: "planning-segment",
                segmentKind: "planning",
                recordedAt: TIMESTAMP,
            },
            {
                planId: "continuation-boundary-plan",
                planName: "continuation-boundary-plan",
                purpose: "planning",
                segmentId: "execution-segment",
                segmentKind: "execution",
                recordedAt: TIMESTAMP,
            },
        ]);
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("lineage recovery restores saved associations even without a successor", async () => {
    const fixture = await makeFixture();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "planning", {
            runwieldSessionId: "root-only-session",
            segmentId: "planning-segment",
            parentSegmentId: null,
            parentPiSessionId: null,
            lineageGroupKey: "planning-segment",
            kind: "planning",
        });
        await writeFile(
            transcriptPath,
            `${JSON.stringify({
                type: "custom",
                customType: "runwield.plan_association",
                data: {
                    planId: "tail-plan",
                    planName: "tail-plan",
                    purpose: "planning",
                    segmentId: "planning-segment",
                    segmentKind: "planning",
                    recordedAt: TIMESTAMP,
                },
            })}\n`,
            { flag: "a" },
        );
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const result = await store.listProjectSessions(project.projectId);
        assertEquals(result.diagnostics, []);
        assertEquals(result.sessions.length, 1);
        assertEquals(result.sessions[0].runwieldSessionId, "root-only-session");
        assertEquals(
            store.listSessionPlanAssociations("root-only-session").map(({ planId }) => planId),
            ["tail-plan"],
        );
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("lineage recovery rejects a mismatched parent Pi identity", async () => {
    const fixture = await makeFixture();
    try {
        await writeTranscript(fixture.sessionDir, fixture.projectRoot, "planning", {
            runwieldSessionId: "mismatched-parent",
            segmentId: "planning-segment",
            parentSegmentId: null,
            parentPiSessionId: null,
            lineageGroupKey: "planning-segment",
            kind: "planning",
        });
        await writeTranscript(fixture.sessionDir, fixture.projectRoot, "execution", {
            runwieldSessionId: "mismatched-parent",
            segmentId: "execution-segment",
            parentSegmentId: "planning-segment",
            parentPiSessionId: "different-pi-session",
            lineageGroupKey: "planning-segment",
            kind: "execution",
        });
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const result = await store.listProjectSessions(project.projectId);
        assertEquals(result.sessions, []);
        assert(result.diagnostics.every((item) => item.code === "lineage_recovery_blocked"));
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("malformed lineage is blocked instead of cataloged as a legacy Session", async () => {
    const fixture = await makeFixture();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "malformed-lineage");
        await writeFile(
            transcriptPath,
            `${JSON.stringify({
                type: "custom",
                customType: "runwield.segment_lineage",
                data: { segmentId: "only" },
            })}\n`,
            { flag: "a" },
        );
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const result = await store.listProjectSessions(project.projectId);
        assertEquals(result.sessions, []);
        assertEquals(
            result.diagnostics.map((item) => item.code),
            ["lineage_recovery_blocked"],
        );
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("conflicting lineage entries fail closed", async () => {
    const fixture = await makeFixture();
    try {
        const firstLineage: TestLineage = {
            runwieldSessionId: "stable-session",
            segmentId: "planning-segment",
            parentSegmentId: null,
            parentPiSessionId: null,
            lineageGroupKey: "planning-segment",
            kind: "planning",
        };
        const transcriptPath = await writeTranscript(
            fixture.sessionDir,
            fixture.projectRoot,
            "conflicting-lineage",
            firstLineage,
        );
        await writeFile(
            transcriptPath,
            `${JSON.stringify({
                type: "custom",
                customType: "runwield.segment_lineage",
                data: { ...firstLineage, runwieldSessionId: "different-session" },
            })}\n`,
            { flag: "a" },
        );
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const result = await store.listProjectSessions(project.projectId);
        assertEquals(result.sessions, []);
        assertEquals(
            result.diagnostics.map((item) => item.code),
            ["lineage_recovery_blocked"],
        );
        store.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

async function exists(path: string) {
    try {
        await stat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

for (const markerAvailable of [true, false]) {
    test(`Session artifact registration succeeds with a ${markerAvailable ? "writable" : "blocked"} search refresh marker`, async () => {
        const fixture = await makeFixture();
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const marker = await getWorkspaceSearchRefreshMarker(fixture.projectRoot);
        try {
            if (!markerAvailable) await mkdir(marker, { recursive: true });
            const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
            const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "search-refresh");
            const session = await store.ensureSessionCatalogRecord({
                projectId: project.projectId,
                piSessionId: "search-refresh",
                transcriptPath,
                transcriptCwd: fixture.projectRoot,
                source: "created",
            });
            const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
            assert(segment);
            const artifact = store.registerSessionArtifact(segment, {
                kind: "report",
                path: "report.md",
                title: "Searchable report",
                registeredBy: "Reviewer",
            });
            if (markerAvailable) assert(/^\d+\n$/.test(readFileSync(marker, "utf8")));
            assertEquals(store.listSessionArtifacts(session.runwieldSessionId), [artifact]);
        } finally {
            store.close();
            await rm(marker, { recursive: true, force: true });
            await rm(fixture.rootDir, { recursive: true });
        }
    });
}

test("Plan Association metadata is durable and must identify the selected segment", async () => {
    const fixture = await makeFixture();
    try {
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "plan-associated");
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "plan-associated",
            transcriptPath,
            transcriptCwd: fixture.projectRoot,
            source: "created",
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        assert(segment);
        const association: PlanAssociation = {
            planId: "plan-1",
            planName: "example-plan",
            purpose: "planning",
            segmentId: segment.segmentId,
            segmentKind: "planning",
            recordedAt: TIMESTAMP,
        };
        assertThrows(
            () => store.recordPlanAssociation(segment, { ...association, segmentId: "wrong" }),
            Error,
            "different transcript",
        );
        assertEquals(store.listSessionPlanAssociations(session.runwieldSessionId), []);
        assertEquals(store.recordPlanAssociation(segment, association), association);
        assertEquals(store.listSessionPlanAssociations(session.runwieldSessionId), [association]);
        store.close();

        const reopened = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        assertEquals(reopened.listSessionPlanAssociations(session.runwieldSessionId), [association]);
        reopened.close();
    } finally {
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("Session archive survives reopen and restores transcript segments and Plan associations", async () => {
    const fixture = await makeFixture();
    let store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
    try {
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "archive-root");
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "archive-root",
            transcriptPath,
            transcriptCwd: fixture.projectRoot,
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        assert(segment);
        store.recordPlanAssociation(segment, {
            planId: "archive-plan",
            planName: "archive-plan",
            purpose: "planning",
            segmentId: segment.segmentId,
            segmentKind: "planning",
            recordedAt: TIMESTAMP,
        });
        const bytes = await readFile(transcriptPath);
        const segments = store.listSessionTranscriptSegments(session.runwieldSessionId);
        const associations = store.listSessionPlanAssociations(session.runwieldSessionId);
        const archived = store.archiveSession(session.runwieldSessionId, project.projectId);
        assert(archived.archivedAt);
        assertEquals(store.archiveSession(session.runwieldSessionId).archivedAt, archived.archivedAt);
        store.close();
        store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        assertEquals(store.getSessionById(session.runwieldSessionId)?.archivedAt, archived.archivedAt);
        assertEquals((await store.listProjectSessions(project.projectId)).sessions, []);
        assertEquals((await store.listProjectSessions(project.projectId, { archiveState: "archived" })).total, 1);
        assertEquals(store.unarchiveSession(session.runwieldSessionId).archivedAt, null);
        assertEquals(store.unarchiveSession(session.runwieldSessionId).runwieldSessionId, session.runwieldSessionId);
        assertEquals((await store.listProjectSessions(project.projectId)).total, 1);
        assertEquals(store.listSessionTranscriptSegments(session.runwieldSessionId), segments);
        assertEquals(store.listSessionPlanAssociations(session.runwieldSessionId), associations);
        assertEquals(await readFile(transcriptPath), bytes);
    } finally {
        store.close();
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("Session archive filters apply before pagination and totals", async () => {
    const fixture = await makeFixture();
    const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
    try {
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        for (let index = 0; index < 6; index++) {
            await writeTranscript(
                fixture.sessionDir,
                fixture.projectRoot,
                `archive-page-${index}`,
                null,
                new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
            );
        }
        const all = await store.listProjectSessions(project.projectId, { all: true });
        for (const session of all.sessions.filter((_, index) => index % 2 === 0)) {
            store.archiveSession(session.runwieldSessionId);
        }
        for (const archivedView of [false, true]) {
            const archiveState = archivedView ? "archived" : "active";
            const first = await store.listProjectSessions(project.projectId, { archiveState, pageSize: 2 });
            const second = await store.listProjectSessions(project.projectId, { archiveState, pageSize: 2, page: 1 });
            assertEquals(first.total, 3);
            assertEquals(second.total, 3);
            assertEquals(first.sessions.length, 2);
            assertEquals(second.sessions.length, 1);
            assertEquals(first.hasNext, true);
            assertEquals(second.hasNext, false);
            assertEquals(
                [...first.sessions, ...second.sessions].map((item) => Boolean(item.archivedAt)),
                [archiveState === "archived", archiveState === "archived", archiveState === "archived"],
            );
        }
        assertEquals((await store.listProjectSessions(project.projectId, { archiveState: "all", all: true })).total, 6);
    } finally {
        store.close();
        await rm(fixture.rootDir, { recursive: true });
    }
});

test("Session archive is retained when the primary manifest is recovered from its descriptor", async () => {
    const fixture = await makeFixture();
    let store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
    try {
        const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
        await writeTranscript(fixture.sessionDir, fixture.projectRoot, "archive-recovery");
        const session = (await store.listProjectSessions(project.projectId)).sessions[0];
        const archived = store.archiveSession(session.runwieldSessionId);
        store.close();
        await rm(manifestPath(fixture.sessionDir, session.runwieldSessionId));
        store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        assertEquals(store.getSessionById(session.runwieldSessionId)?.archivedAt, archived.archivedAt);
        assertEquals((await store.listProjectSessions(project.projectId)).total, 0);
    } finally {
        store.close();
        await rm(fixture.rootDir, { recursive: true });
    }
});

for (const state of ["uninitialized", "idle", "active", "uncertain", "reconcile_required"]) {
    test(`version-1 ${state} metadata preserves saved history and ignores the old writer lock`, async () => {
        const fixture = await makeFixture();
        const store = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
        try {
            const project = store.ensureRuntimeProject({ root: fixture.projectRoot });
            const transcriptPath = await writeTranscript(fixture.sessionDir, fixture.projectRoot, "legacy-metadata");
            const session = await store.ensureSessionCatalogRecord({
                projectId: project.projectId,
                piSessionId: "legacy-metadata",
                transcriptPath,
                transcriptCwd: fixture.projectRoot,
                source: "created",
            });
            const { runwieldSessionId } = session;
            const saved = store.readSessionManifest(runwieldSessionId, project.projectId);
            assert(saved);
            const segment = saved.segments[0];
            const legacyAssociation = {
                planId: "plan-legacy",
                planName: "legacy-plan",
                purpose: "planning" as const,
                segmentId: segment.segmentId,
                segmentKind: "planning",
                recordedAt: TIMESTAMP,
            };
            const legacyArtifact = {
                artifactId: "review-report",
                kind: "report",
                path: "docs/review.md",
                title: "Review report",
                registeredAt: TIMESTAMP,
                registeredBy: "Reviewer",
                sourceSegmentId: segment.segmentId,
            };
            const legacyReview = {
                planId: "plan-legacy",
                planName: "legacy-plan",
                planningAgentName: "Architect",
                requestedAt: TIMESTAMP,
            };
            const legacy = {
                ...saved,
                version: 1,
                archivedAt: TIMESTAMP,
                displayName: "Saved review",
                activation: { state },
                fence: 5,
                generation: { generation: 4 },
                segments: [{ ...segment, sealedAt: TIMESTAMP, sealedByteLength: 0, sealedDigestHex: "obsolete" }],
                planAssociations: [{ ...legacyAssociation, committedGeneration: 4 }],
                artifacts: [legacyArtifact],
                lastPlanReview: legacyReview,
            };
            const path = manifestPath(fixture.sessionDir, runwieldSessionId);
            const descriptor = recoveryDescriptorPath(transcriptPath);
            const serialized = JSON.stringify(legacy);
            await writeFile(path, serialized);
            await writeFile(descriptor, serialized);
            const bytes = await readFile(transcriptPath);
            const lock = openNativeFileLock(lockPath(fixture.sessionDir, runwieldSessionId));
            try {
                assertEquals(lock.tryLockSync(true), true);
                const reopened = openLocalFileSessionStore({ baseDir: fixture.sessionBaseDir });
                try {
                    const loaded = reopened.readSessionManifest(runwieldSessionId, project.projectId);
                    assert(loaded);
                    assertEquals(loaded.version, FILE_SESSION_STORE_VERSION);
                    assertEquals(loaded.displayName, "Saved review");
                    assertEquals(loaded.archivedAt, TIMESTAMP);
                    assertEquals(loaded.segments, [segment]);
                    assertEquals(loaded.planAssociations, [legacyAssociation]);
                    assertEquals(loaded.artifacts, [legacyArtifact]);
                    assertEquals(loaded.lastPlanReview, legacyReview);
                    assertEquals(await readFile(path, "utf8"), serialized);
                    assertEquals(await readFile(transcriptPath), bytes);

                    await rm(path);
                    assertEquals(
                        reopened.getSessionById(runwieldSessionId, project.projectId)?.runwieldSessionId,
                        runwieldSessionId,
                    );
                    assertEquals(reopened.readSessionManifest(runwieldSessionId, project.projectId), loaded);
                    assertEquals(reopened.unarchiveSession(runwieldSessionId, project.projectId).archivedAt, null);
                    const updated = JSON.parse(await readFile(path, "utf8"));
                    assertEquals(updated.version, FILE_SESSION_STORE_VERSION);
                    for (const key of ["activation", "fence", "generation"]) assertFalse(key in updated);
                    assertFalse("sealedAt" in updated.segments[0]);
                    assertFalse("committedGeneration" in updated.planAssociations[0]);
                    assertEquals(await readFile(transcriptPath), bytes);
                    const entry =
                        JSON.stringify({
                            type: "message",
                            id: "legacy-append",
                            timestamp: TIMESTAMP,
                            message: { role: "user", content: "Continued the saved Session" },
                        }) + "\n";
                    reopened.appendSessionTranscript(segment, entry);
                    assertEquals(store.readSessionTranscript(segment), bytes.toString("utf8") + entry);
                } finally {
                    reopened.close();
                }
            } finally {
                lock.unlockSync();
                lock.close();
            }
        } finally {
            store.close();
            await rm(fixture.rootDir, { recursive: true });
        }
    });
}
