import { ProjectChoiceRequiredError, projects } from "@runwield/projects";
import { lockPath, manifestPath } from "@runwield/session-files";
import { test } from "node:test";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import {
    createRootSessionManager,
    resolveCreatedRootSessionPath,
    sessionDirForRoot,
} from "@runwield/session-runtime/persistence/host";
import { captureTranscriptEvidence } from "@runwield/session-runtime/transcript";

const repository = defineCommittedGitFixture();
const storeModule = import.meta.resolve("@runwield/session-runtime/persistence");
const rootModule = import.meta.resolve("@runwield/session-runtime/persistence/host");
const identityModule = import.meta.resolve("@runwield/projects");
const resumeModule = import.meta.resolve("@runwield/session-runtime/live/host");
const projectionModule = import.meta.resolve("@runwield/session-runtime/transcript");

async function withHome(body: (home: string) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const home = await realpath(await mkdtemp(join(tmpdir(), "session-continuity-")));
        const previous = process.env.HOME;
        process.env.HOME = home;
        try {
            await body(home);
        } finally {
            if (previous === undefined) delete process.env.HOME;
            else process.env.HOME = previous;
            await rm(home, { recursive: true, force: true });
        }
    });
}

async function seed(root: string, text = "Original history") {
    const store = openLocalFileSessionStore();
    const project = store.ensureRuntimeProject({ root });
    const transcriptCwd = root;
    const sessionDir = sessionDirForRoot(store.path, root);
    const manager = await createRootSessionManager("new", transcriptCwd, sessionDir);
    manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text }] });
    manager.appendModelChange("anthropic", "preserved-model");
    const path = await resolveCreatedRootSessionPath(transcriptCwd, manager, sessionDir);
    const session = await store.ensureSessionCatalogRecord({
        projectId: project.projectId,
        piSessionId: manager.getSessionId(),
        transcriptCwd,
        transcriptPath: path,
    });
    const proof = store.acquireSessionActivation({
        runwieldSessionId: session.runwieldSessionId,
        projectId: session.projectId,
        ownerInstanceId: "seed",
        ownerProcessKind: "test",
        expectedGeneration: null,
        phase: "bootstrap",
    });
    const segment = store.getCurrentSessionSegment(session.runwieldSessionId)!;
    store.stagePlanAssociation(proof, {
        planId: "continuity-plan",
        planName: "continuity",
        purpose: "planning",
        segmentId: segment.segmentId,
        segmentKind: "planning",
        recordedAt: new Date().toISOString(),
    });
    const evidence = await captureTranscriptEvidence({ transcriptPath: path, transcriptCwd });
    store.publishGenerationAndRelease(store.changeSessionActivationPhase(proof, "checkpointing"), {
        generation: 0,
        byteLength: evidence.byteLength,
        digestHex: evidence.digestHex,
        terminalEntryId: evidence.terminalEntryId,
    });
    store.close();
    return { session, path, project, segment };
}

async function child(root: string, code: string, signal?: AbortSignal) {
    const result = await captureForegroundProcess(process.execPath, {
        cwd: root,
        args: ["-e", code],
        env: { HOME: process.env.HOME! },
        timeoutMs: 30000,
        signal,
    });
    equal(result.code, 0, new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
}

for (const kind of ["Git", "non-Git"] as const) {
    test(`${kind} move discovers and appends the same Session in a fresh process without rewriting history`, async () => {
        await withHome(async (home) => {
            const root = kind === "Git" ? await repository.checkout() : join(home, "original");
            if (kind === "non-Git") await mkdir(root);
            const canonicalRoot = await realpath(root);
            const moved = `${canonicalRoot}-moved`;
            try {
                const saved = await seed(canonicalRoot);
                const prefix = await readFile(saved.path);
                equal((await projects.open(root)).id, saved.project.projectId);
                const manifest = manifestPath(dirname(saved.path), saved.session.runwieldSessionId);
                const lock = lockPath(dirname(saved.path), saved.session.runwieldSessionId);
                const lockInode = (await stat(lock)).ino;
                await rename(canonicalRoot, moved);
                const output = await child(
                    moved,
                    `
                    import { projects } from ${JSON.stringify(identityModule)};
                    import { openLocalFileSessionStore } from ${JSON.stringify(storeModule)};
                    import { liveSession } from ${JSON.stringify(resumeModule)};
                    import { openPersistedRootSession } from ${JSON.stringify(rootModule)};
                    import { captureTranscriptEvidence } from ${JSON.stringify(projectionModule)};
                    const root = ${JSON.stringify(moved)};
                    await projects.open(root);
                    const store = openLocalFileSessionStore();
                    const listed = await liveSession.listResumable(root, store);
                    if (listed.length !== 1) throw Error('Expected one Session: ' + JSON.stringify(listed));
                    const session = store.findSessionByLocator({ transcriptPath: listed[0].path });
                    const proof = store.acquireSessionActivation({ runwieldSessionId: session.runwieldSessionId, projectId: session.projectId, ownerInstanceId: 'child', ownerProcessKind: 'test', expectedGeneration: 0, phase: 'preparing' });
                    const { sessionManager, resolved } = await openPersistedRootSession({ cwd: root, sessionId: session.piSessionId, sessionPath: session.transcriptPath });
                    if (resolved.cwd !== root || sessionManager.getCwd() !== root) throw Error('Tool cwd did not move');
                    sessionManager.appendMessage({ role: 'user', timestamp: Date.now(), content: [{ type: 'text', text: 'Continued after move' }] });
                    const evidence = await captureTranscriptEvidence({ transcriptPath: session.transcriptPath, transcriptCwd: session.transcriptCwd });
                    store.publishGenerationAndRelease(store.changeSessionActivationPhase(store.changeSessionActivationPhase(proof, 'hydrated'), 'checkpointing'), { generation: 1, byteLength: evidence.byteLength, digestHex: evidence.digestHex, terminalEntryId: evidence.terminalEntryId });
                    console.log(JSON.stringify({ id: session.runwieldSessionId, path: session.transcriptPath, projectId: session.projectId, associations: store.listSessionPlanAssociations(session.runwieldSessionId).length }));
                    store.close();
                `,
                );
                deepEqual(JSON.parse(output), {
                    id: saved.session.runwieldSessionId,
                    path: saved.path,
                    projectId: saved.project.projectId,
                    associations: 1,
                });
                const after = await readFile(saved.path);
                ok(after.subarray(0, prefix.length).equals(prefix));
                equal(after.toString().split("Continued after move").length - 1, 1);
                equal((await stat(lock)).ino, lockInode);
                const store = openLocalFileSessionStore();
                equal(
                    store.readSessionManifest(saved.session.runwieldSessionId, saved.project.projectId)?.generation
                        ?.generation,
                    1,
                );
                ok(await stat(manifest));
                throws(
                    () =>
                        store.acquireSessionActivation({
                            runwieldSessionId: saved.session.runwieldSessionId,
                            projectId: saved.project.projectId,
                            expectedGeneration: 0,
                            ownerInstanceId: "stale",
                            ownerProcessKind: "test",
                        }),
                    /generation changed/,
                );
                store.close();
            } finally {
                await rm(root, { recursive: true, force: true });
                await rm(moved, { recursive: true, force: true });
            }
        });
    });
}

test("copying a saved Project restores its Sessions in another home", async () => {
    await withHome(async (home) => {
        const root = join(home, "checkout");
        const otherHome = join(home, "second-home");
        const moved = join(otherHome, "checkout");
        await mkdir(root);
        const saved = await seed(root);
        const project = await projects.open(root);
        const prefix = await readFile(saved.path);
        await mkdir(join(otherHome, ".wld", "projects"), { recursive: true });
        await cp(project.path, join(otherHome, ".wld", "projects", project.id), { recursive: true });
        await rename(root, moved);
        await rm(project.path, { recursive: true });

        process.env.HOME = otherHome;
        try {
            const restoredProject = await projects.open(moved);
            equal(restoredProject.id, project.id);
            const store = openLocalFileSessionStore();
            try {
                const sessions = await store.listProjectSessions(restoredProject.id);
                equal(sessions.total, 1);
                const restored = sessions.sessions[0];
                equal(restored.runwieldSessionId, saved.session.runwieldSessionId);
                equal(
                    restored.transcriptPath,
                    join(restoredProject.path, "sessions", saved.path.split(/[\\/]/).at(-1)!),
                );
                deepEqual(await readFile(restored.transcriptPath), prefix);
                equal(store.listSessionPlanAssociations(restored.runwieldSessionId).length, 1);
            } finally {
                store.close();
            }
        } finally {
            process.env.HOME = home;
        }
    });
});

test("linked Git worktrees share the Project's Session catalog", async () => {
    await withHome(async (home) => {
        const root = await repository.checkout();
        const worktree = join(home, "feature");
        try {
            const saved = await seed(root);
            await git(root, ["worktree", "add", "-b", "feature", worktree]);
            const project = await projects.open(worktree);
            equal(project.id, saved.project.projectId);
            const store = openLocalFileSessionStore();
            try {
                const link = store.ensureRuntimeProject({ root: worktree });
                equal(link.projectId, saved.project.projectId);
                const sessions = await store.listProjectSessions(link.projectId);
                deepEqual(
                    sessions.sessions.map((session) => session.runwieldSessionId),
                    [saved.session.runwieldSessionId],
                );
            } finally {
                store.close();
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

test("clones recover a unique saved Project and require a choice after a second Project matches", async () => {
    await withHome(async (home) => {
        const root = await repository.checkout();
        const firstClone = join(home, "first-clone");
        const secondClone = join(home, "second-clone");
        const ambiguous = join(home, "ambiguous-clone");
        const remote = "https://example.test/runwield/project.git";
        try {
            for (const checkout of [firstClone, secondClone, ambiguous]) {
                await git(root, ["clone", root, checkout]);
                await git(checkout, ["remote", "set-url", "origin", remote]);
            }
            await git(root, ["remote", "add", "origin", remote]);
            const saved = await seed(root);
            equal((await projects.open(firstClone)).id, saved.project.projectId);

            await git(secondClone, ["remote", "set-url", "origin", "https://example.test/runwield/other.git"]);
            const separate = await projects.open(secondClone);
            await git(secondClone, ["remote", "set-url", "origin", remote]);
            const project = await projects.open(secondClone);
            equal(project.id, separate.id);
            const candidates = [project.id, saved.project.projectId].sort();
            throws(
                () => projects.openSync(ambiguous),
                (error) => {
                    ok(error instanceof ProjectChoiceRequiredError);
                    deepEqual(error.candidates.map(({ id }) => id).sort(), candidates);
                    return true;
                },
            );
            equal((await projects.open(ambiguous, { choice: project.id, expectedMatches: candidates })).id, project.id);
            const store = openLocalFileSessionStore();
            try {
                equal((await store.listProjectSessions(project.id)).total, 0);
                equal((await store.listProjectSessions(saved.project.projectId)).total, 1);
            } finally {
                store.close();
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
