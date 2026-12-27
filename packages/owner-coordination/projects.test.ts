import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openRegistry, ProjectChoiceRequiredError, projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { openOwnerCoordinationDatabase } from "./database.ts";
import { DirectoryConfirmationRequired, openOwnerProjects } from "./projects.ts";

const remote = "git@example.test:team/work.git";

async function gitProject(root: string, remoteUri: string) {
    await mkdir(root);
    execFileSync("git", ["-C", root, "init", "-q"]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", remoteUri]);
}

test("Workspace registration, relink and removal preserve the Project and its Sessions", async () => {
    const { getRunWieldSessionDir } = await import("@runwield/session-runtime/persistence/host");
    const { openOwnerCoordinationStore } = await import("./index.ts");
    const fixture = await mkdtemp(join(getHomeDir(), "workspace-project-"));
    const dbPath = join(fixture, "owner.sqlite3");
    const root = join(fixture, "original");
    const moved = join(fixture, "moved");
    await mkdir(root);
    const store = openOwnerCoordinationStore({ dbPath });
    try {
        const pairing = store.createPairingRequest();
        const registration = store.projects.register({ root, displayName: "Workspace label" });
        const project = projects.byIdSync(registration.projectId)!;
        assert.equal(registration.projectId, projects.inspect(root)?.id);
        assert.equal(store.ensureRuntimeProject({ root }).projectId, project.id);
        assert.equal(store.projects.getHealth(project.id).status, "available");
        assert.equal("displayName" in JSON.parse(await readFile(join(root, ".wld", "project.json"), "utf8")), false);
        const transcript = `${JSON.stringify({ type: "session", id: "test-session", cwd: root })}\n`;
        const transcriptPath = join(getRunWieldSessionDir(root), "2026-01-01T00-00-00-000Z_test-session.jsonl");
        await writeFile(transcriptPath, transcript);
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.id,
            piSessionId: "test-session",
            transcriptPath,
            transcriptCwd: root,
        });
        const registry = openRegistry(project);
        await registry.linkSession("plan", session.runwieldSessionId);

        await rename(root, moved);
        assert.equal(store.projects.getHealth(project.id).status, "missing");
        const relinked = store.projects.relink({ projectId: project.id, newRoot: moved });
        assert.equal(relinked.projectId, project.id);
        assert.equal(relinked.displayName, registration.displayName);
        assert.equal(store.projects.requireActiveRoot(project.id), projects.inspect(moved)?.root);
        assert.deepEqual(
            store.projects.listRootEvidence(project.id).map(({ rootState }) => rootState),
            ["current", "historical"],
        );

        store.projects.setStatus(project.id, "inactive");
        assert.equal(store.projects.getHealth(project.id).status, "available");
        assert.throws(() => store.projects.requireActiveRoot(project.id), /inactive/);
        store.projects.setStatus(project.id, "active");
        store.projects.remove(project.id);
        assert.equal(store.projects.get(project.id), null);
        assert.deepEqual(store.projects.list(), []);
        assert.equal(await readFile(transcriptPath, "utf8"), transcript);
        assert.deepEqual(await registry.get("plan"), { sessions: [session.runwieldSessionId] });
        assert.equal(projects.inspect(moved)?.id, project.id);
        assert.equal(
            store.getSessionById(session.runwieldSessionId, project.id)?.runwieldSessionId,
            session.runwieldSessionId,
        );

        const reopened = openOwnerCoordinationStore({ dbPath });
        try {
            assert.deepEqual(reopened.projects.list(), []);
            assert.equal(reopened.projects.register({ root: moved }).projectId, project.id);
            assert.equal(reopened.projects.get(project.id)?.displayName, "Workspace label");
            assert.equal(reopened.getPairingRequestByProof(pairing.proof)?.state, "pending");
        } finally {
            reopened.close();
        }
    } finally {
        store.close();
        await rm(fixture, { recursive: true });
    }
});

test("Workspace automatically uses a unique Git match and asks about multiple saved Projects", async () => {
    const fixture = await mkdtemp(join(getHomeDir(), "workspace-git-project-"));
    const database = openOwnerCoordinationDatabase({ dbPath: join(fixture, "owner.sqlite3") });
    const registration = openOwnerProjects(database);
    try {
        const original = join(fixture, "original");
        const firstClone = join(fixture, "first-clone");
        const secondClone = join(fixture, "second-clone");
        const unlinked = join(fixture, "unlinked");
        for (const root of [original, firstClone, secondClone]) await gitProject(root, remote);
        await mkdir(unlinked);
        const first = registration.register({ root: original });
        assert.equal(registration.register({ root: firstClone }).projectId, first.projectId);
        const separate = projects.openSync(unlinked);
        execFileSync("git", ["-C", unlinked, "init", "-q"]);
        execFileSync("git", ["-C", unlinked, "remote", "add", "origin", remote]);
        assert.equal(projects.openSync(unlinked).id, separate.id);
        assert.throws(() => registration.register({ root: secondClone }), ProjectChoiceRequiredError);
        await assert.rejects(stat(join(secondClone, ".wld")), { code: "ENOENT" });
        const candidates = [first.projectId, separate.id];
        assert.throws(
            () =>
                registration.register({
                    root: secondClone,
                    choice: first.projectId,
                    expectedMatches: [first.projectId],
                }),
            ProjectChoiceRequiredError,
        );
        const resolved = registration.register({
            root: secondClone,
            choice: separate.id,
            expectedMatches: candidates,
        });
        assert.equal(resolved.projectId, separate.id);
        assert.throws(
            () => registration.register({ root: secondClone, choice: first.projectId, expectedMatches: candidates }),
            /different Project identity/,
        );
        assert.equal(projects.inspect(secondClone)?.id, separate.id);
    } finally {
        database.close();
        await rm(fixture, { recursive: true });
    }
});

test("Workspace requires directory confirmation for the entered path and operation", async () => {
    const home = getHomeDir();
    const fixture = await mkdtemp(join(home, "workspace-project-confirmation-"));
    const alias = join(fixture, "home-alias");
    const root = join(fixture, "ordinary");
    const database = openOwnerCoordinationDatabase({ dbPath: join(fixture, "owner.sqlite3") });
    const registration = openOwnerProjects(database);
    await mkdir(root);
    await symlink(home, alias, "junction");
    try {
        let confirmation = "";
        assert.throws(
            () => registration.register({ root: home }),
            (error) => {
                assert.ok(error instanceof DirectoryConfirmationRequired);
                confirmation = error.confirmation;
                return true;
            },
        );
        assert.throws(
            () => registration.register({ root: alias, directoryConfirmation: confirmation }),
            DirectoryConfirmationRequired,
        );
        const projectId = registration.register({ root }).projectId;
        assert.throws(
            () => registration.relink({ projectId, newRoot: home, directoryConfirmation: confirmation }),
            DirectoryConfirmationRequired,
        );
        assert.equal(registration.list().length, 1);
        await assert.rejects(stat(join(home, ".wld", "project.json")), { code: "ENOENT" });
    } finally {
        database.close();
        await rm(fixture, { recursive: true });
    }
});
