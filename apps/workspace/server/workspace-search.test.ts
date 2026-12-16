import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { rejects } from "node:assert/strict";
import { serveHttp } from "@runwield/resources/http-server";
import { constants as fsConstants, readdirSync as fsReaddirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
    cp as fsCp,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    open as fsOpen,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
    type FileHandle,
} from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { join } from "node:path";
import { DatabaseSync } from "@runwield/resources/sqlite";

import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { defineCommittedGitFixture, git } from "../../../test-support/git-test-fixture.ts";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import {
    makeManagedSessionFixture,
    readTranscriptEvidence,
} from "../../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { readProjectArtifact } from "./project-artifacts.ts";
import { loadWorkspaceDetail } from "./plan-adapter.ts";
import { createWorkspaceSearchService, WORKSPACE_SEARCH_SCAN_INTERVAL_MS } from "./workspace-search.ts";
import { createOwnerWorkspaceApp, startWorkspaceServer } from "../server.ts";

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await condition()) return true;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return await condition();
}

async function searchFixture(
    name: string,
    searchOptions: { scanIntervalMs?: number; refreshPollIntervalMs?: number } = {},
) {
    const dir = await fsMkdtemp(join(tmpdir(), `runwield-search-${name}-`));
    const root = join(dir, "project");
    await fsMkdir(root, { recursive: true });
    const store = openOwnerCoordinationStore({ dbPath: join(dir, "owner.sqlite3") });
    const project = store.projects.register({ root, displayName: "Search Project" });
    const search = createWorkspaceSearchService({ store, dbPath: join(dir, "search.sqlite3"), ...searchOptions });
    await search.refresh();
    return {
        dir,
        root,
        store,
        project,
        search,
        async close() {
            await search.close();
            store.close();
            await fsRm(dir, { recursive: true });
        },
    };
}

test("Workspace search ranks every valid candidate before paging", async () => {
    const fixture = await searchFixture("pagination");
    try {
        await fsMkdir(join(fixture.root, "docs", "prd"), { recursive: true });
        await Promise.all(
            Array.from({ length: 505 }, (_, index) =>
                fsWriteFile(
                    join(fixture.root, "docs", "prd", `${String(index).padStart(3, "0")}.md`),
                    `# Candidate ${index}\n\nNeedle ranking body.\n`,
                ),
            ),
        );
        await fsWriteFile(
            join(fixture.root, "docs", "prd", "exact.md"),
            "# Needle ranking\n\nExact title after a large candidate set.\n",
        );
        await fixture.search.refresh();
        const first = await fixture.search.search({ query: "Needle ranking", page: 1, pageSize: 20 });
        const second = await fixture.search.search({ query: "Needle ranking", page: 2, pageSize: 20 });
        assertEquals(first.total, 506);
        assertEquals(first.results[0].title, "Needle ranking");
        assertEquals(first.results.length, 20);
        assertEquals(second.results.length, 20);
        assertEquals(new Set([...first.results, ...second.results].map((result) => result.id)).size, 40);
    } finally {
        await fixture.close();
    }
});

test("Workspace search keeps deterministic order across Projects and applies the Project filter", async () => {
    const fixture = await searchFixture("project-filter");
    const secondRoot = join(fixture.dir, "second-project");
    try {
        await fsMkdir(join(fixture.root, "docs", "prd"), { recursive: true });
        await fsMkdir(join(secondRoot, "docs", "prd"), { recursive: true });
        await fsWriteFile(join(fixture.root, "docs", "prd", "one.md"), "# Shared exact\n\nMulti Project needle.\n");
        await fsWriteFile(join(secondRoot, "docs", "prd", "two.md"), "# Shared exact\n\nMulti Project needle.\n");
        const second = fixture.store.projects.register({ root: secondRoot, displayName: "Second Project" });
        await fixture.search.refresh();
        const all = await fixture.search.search({ query: "Shared exact" });
        const repeated = await fixture.search.search({ query: "Shared exact" });
        assertEquals(
            all.results.map((result) => result.id),
            repeated.results.map((result) => result.id),
        );
        assertEquals(all.total, 2);
        const filtered = await fixture.search.search({ query: "Shared exact", projectId: second.projectId });
        assertEquals(
            filtered.results.map((result) => result.projectName),
            ["Second Project"],
        );
    } finally {
        await fixture.close();
    }
});

test("Workspace search hydrates edited Work Records and keeps their evidence", async (t) => {
    const f = await searchFixture("work-record");
    t.after(() => f.close());
    const { workRecords } = openPlanStore(await projects.open(f.root));
    const record = await workRecords.write({
        name: "work",
        body: "# Search Record\n\nOld summary",
        planIds: ["old"],
        completionMode: "user_verified",
    });
    await f.search.refresh();
    await workRecords.write({
        id: record.id,
        body: "# Search Record\n\nCurrent searchable summary.",
        planIds: ["current"],
    });
    const result = await f.search.search({ query: "Search Record" });
    assertEquals(result.results[0].completionMode, "user_verified");
    assertEquals(result.results[0].sourceLinks, ["current"]);
    assertStringIncludes(JSON.stringify(result.results[0]), "Current searchable summary");
});
test("Workspace search revokes removed Domain Language map entries at query and open time", async () => {
    const fixture = await searchFixture("domain-map");
    try {
        await fsMkdir(join(fixture.root, "docs", "context"), { recursive: true });
        await fsWriteFile(
            join(fixture.root, "docs", "domain-language-map.md"),
            "# Map\n\n[Context](context/domain-language.md)\n",
        );
        await fsWriteFile(
            join(fixture.root, "docs", "context", "domain-language.md"),
            "# Context Language\n\nRevocable glossary token.\n",
        );
        await fixture.search.refresh();
        assertEquals((await fixture.search.search({ query: "Revocable glossary" })).total, 1);
        await fsWriteFile(join(fixture.root, "docs", "domain-language-map.md"), "# Map\n\nNo contexts.\n");
        assertEquals((await fixture.search.search({ query: "Revocable glossary" })).total, 0);
        let message = "";
        try {
            await readProjectArtifact(fixture.root, "domain-language", "docs/context/domain-language.md");
        } catch (error) {
            message = error instanceof Error ? error.message : String(error);
        }
        assertStringIncludes(message, "current map");
    } finally {
        await fixture.close();
    }
});

test("Workspace search rejects Project reader symlink escapes and names the failed reader", async () => {
    const fixture = await searchFixture("escape");
    const outside = join(fixture.dir, "outside");
    try {
        await fsMkdir(outside);
        await fsWriteFile(join(outside, "outside.md"), "# Outside Secret\n\nEscaped token.\n");
        await fsMkdir(join(fixture.root, "docs"), { recursive: true });
        await fsSymlink(outside, join(fixture.root, "docs", "prd"));
        await fixture.search.refresh();
        const payload = await fixture.search.search({ query: "Escaped token" });
        assertEquals(payload.total, 0);
        assertEquals(payload.states[0].reader, "Documentation reader");
        assertEquals(payload.states[0].message, "Documentation reader indexing failed.");
        assertEquals(JSON.stringify(payload).includes(outside), false);
    } finally {
        await fixture.close();
    }
});

test("Workspace search reads the Project Plan Store when checkout delivery copies are unsafe", async () => {
    const fixture = await searchFixture("plan-store-authority");
    try {
        const outside = join(fixture.dir, "outside");
        await fsMkdir(outside);
        await fsWriteFile(join(outside, "decoy.md"), "# Escaped checkout needle\n");
        await fsMkdir(join(fixture.root, "docs"));

        await openPlanStore(await projects.open(fixture.root)).plans.write({
            name: "authority",
            body: "# Canonical Plan needle",
        });
        await fsSymlink(outside, join(fixture.root, "docs", "plans"), "junction");
        await fixture.search.refresh();
        const payload = await fixture.search.search({ query: "needle", contentType: "plan" });
        assertEquals(
            payload.results.map((row: { title: string }) => row.title),
            ["Canonical Plan needle"],
        );
    } finally {
        await fixture.close();
    }
});
test("Workspace search discards rejected candidates before pagination", async () => {
    const fixture = await searchFixture("rejected-pagination");
    try {
        await fixture.search.refresh();
        await fsMkdir(join(fixture.root, "docs", "prd"), { recursive: true });
        for (let index = 0; index < 25; index += 1) {
            await fsWriteFile(
                join(fixture.root, "docs", "prd", `${index}.md`),
                `# Paging ${index}\n\nRejected candidate needle.\n`,
            );
        }
        await fixture.search.refresh();
        for (let index = 0; index < 10; index += 1) {
            await fsRm(join(fixture.root, "docs", "prd", `${index}.md`));
        }
        const first = await fixture.search.search({ query: "Rejected candidate", page: 1, pageSize: 10 });
        const second = await fixture.search.search({ query: "Rejected candidate", page: 2, pageSize: 10 });
        assertEquals(first.total, 15);
        assertEquals(first.results.length, 10);
        assertEquals(second.results.length, 5);
    } finally {
        await fixture.close();
    }
});

test("Workspace search quarantines a newer database and rebuilds recoverable results across restart", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-search-corrupt-"));
    const root = join(dir, "project");
    const dbPath = join(dir, "search.sqlite3");
    await fsMkdir(join(root, "docs", "prd"), { recursive: true });
    await fsWriteFile(join(root, "docs", "prd", "recovered.md"), "# Recovered\n\nRecovery needle.\n");
    const newer = new DatabaseSync(dbPath);
    newer.exec("PRAGMA user_version = 99");
    newer.close();
    const ownerDbPath = join(dir, "owner.sqlite3");
    const store = openOwnerCoordinationStore({ dbPath: ownerDbPath });
    store.projects.register({ root });
    let search = createWorkspaceSearchService({ store, dbPath });
    try {
        await search.refresh();
        assertEquals((await search.search({ query: "Recovery needle" })).total, 1);
        const names = [...fsReaddirSync(dir, { withFileTypes: true })].map((entry) => entry.name);
        assertEquals(
            names.some((name) => name.startsWith("search.sqlite3.quarantine-")),
            true,
        );
        await search.close();
        store.close();
        const restartedStore = openOwnerCoordinationStore({ dbPath: ownerDbPath });
        search = createWorkspaceSearchService({ store: restartedStore, dbPath });
        await search.refresh();
        assertEquals((await search.search({ query: "Recovery needle" })).total, 1);
        await search.close();
        restartedStore.close();
        search = null;
    } finally {
        if (search) await search.close();
        try {
            store.close();
        } catch {
            // The restart path already closed this handle.
        }
        await fsRm(dir, { recursive: true });
    }
});

test("Workspace search quarantines a corrupt database and rebuilds recoverable results", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-search-corrupt-"));
    const root = join(dir, "project");
    const dbPath = join(dir, "search.sqlite3");
    await fsMkdir(join(root, "docs", "prd"), { recursive: true });
    await fsWriteFile(join(root, "docs", "prd", "recovered.md"), "# Recovered\n\nCorrupt recovery needle.\n");
    await fsWriteFile(dbPath, "not a sqlite database");
    const store = openOwnerCoordinationStore({ dbPath: join(dir, "owner.sqlite3") });
    store.projects.register({ root });
    const search = createWorkspaceSearchService({ store, dbPath });
    try {
        await search.refresh();
        assertEquals((await search.search({ query: "Corrupt recovery needle" })).total, 1);
        const names = [...fsReaddirSync(dir, { withFileTypes: true })].map((entry) => entry.name);
        assertEquals(
            names.some((name) => name.startsWith("search.sqlite3.quarantine-")),
            true,
        );
    } finally {
        await search.close();
        store.close();
        await fsRm(dir, { recursive: true });
    }
});

test("owner Workspace app closes and reopens durable Search state", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-search-app-restart-"));
    const root = join(dir, "project");
    const ownerDbPath = join(dir, "owner.sqlite3");
    await fsMkdir(join(root, "docs", "prd"), { recursive: true });
    await fsWriteFile(join(root, "docs", "prd", "restart.md"), "# App Restart\n\nApp restart needle.\n");
    let store = openOwnerCoordinationStore({ dbPath: ownerDbPath });
    store.projects.register({ root });
    let app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
    try {
        await app.workspaceSearch.refresh();
        assertEquals((await app.workspaceSearch.search({ query: "App restart needle" })).total, 1);
        await app.close();
        store.close();

        store = openOwnerCoordinationStore({ dbPath: ownerDbPath });
        app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
        assertEquals((await app.workspaceSearch.search({ query: "App restart needle" })).total, 1);
    } finally {
        await app.close();
        store.close();
        await fsRm(dir, { recursive: true });
    }
});

test("production Workspace HTTP server closes and restarts Search", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-search-http-restart-"));
    const root = join(dir, "project");
    const ownerDbPath = join(dir, "owner.sqlite3");
    await fsMkdir(join(root, "docs", "prd"), { recursive: true });
    await fsWriteFile(join(root, "docs", "prd", "restart.md"), "# HTTP Restart\n\nHTTP restart needle.\n");
    const reservation = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => new Response("reserved"));
    const port = reservation.addr.port;
    await reservation.shutdown();
    const origin = `http://127.0.0.1:${port}`;
    let store = openOwnerCoordinationStore({ dbPath: ownerDbPath });
    store.projects.register({ root });
    const pairing = store.createPairingRequest({ codeFactory: () => "SEA123", proofFactory: () => "proof" });
    store.approvePairingRequest(pairing.code);
    const claimed = store.claimPairingRequest(pairing.proof, {
        credentialFactory: () => "credential-secret",
        csrfFactory: () => "csrf-secret",
    });
    const headers = { cookie: `rw_owner_device=${encodeURIComponent(claimed.credential)}` };
    let server = startWorkspaceServer({ mode: "owner", host: "127.0.0.1", port, publicOrigin: origin, store });
    try {
        const indexed = async () => {
            const response = await fetch(`${origin}/api/owner/search?q=HTTP+restart+needle`, { headers });
            return response.ok && (await response.json()).total === 1;
        };
        assertEquals(await waitFor(indexed), true);
        await server.shutdown();
        store.close();

        store = openOwnerCoordinationStore({ dbPath: ownerDbPath });
        server = startWorkspaceServer({ mode: "owner", host: "127.0.0.1", port, publicOrigin: origin, store });
        assertEquals(await waitFor(indexed), true);
    } finally {
        await server.shutdown();
        store.close();
        await fsRm(dir, { recursive: true });
    }
});

const executionAuthorityFixture = defineCommittedGitFixture();
test("nested and execution-worktree Plan writes refresh searchable content before the periodic scan", async () => {
    const fixture = await searchFixture("plan-write-refresh", { scanIntervalMs: 60_000, refreshPollIntervalMs: 25 });
    const repository = await executionAuthorityFixture.checkout();
    const executionRoot = join(fixture.dir, "execution");
    const found = (query: string) => waitFor(async () => (await fixture.search.search({ query })).total === 1, 5000);
    try {
        await fsCp(repository, fixture.root, { recursive: true });

        const project = await projects.open(fixture.root);
        const { plans } = openPlanStore(project);
        const parent = await plans.write({ name: "epic", body: "# Epic", type: "epic" });
        const child = await plans.write({ name: "child", body: "# Fallow refresh", parentId: parent.id });
        assertEquals(await found("Fallow refresh"), true);
        await plans.write({ id: child.id, body: "# Marigold refresh" });
        assertEquals(await found("Marigold refresh"), true);
        await git(fixture.root, ["worktree", "add", "-b", "execution", executionRoot, "main"]);
        const linked = await projects.open(executionRoot);
        assertEquals(linked.id, project.id);
        await openPlanStore(linked).plans.write({ id: child.id, body: "# Mica refresh" });
        assertEquals(await found("Mica refresh"), true);
    } finally {
        await fixture.close();
        await fsRm(repository, { recursive: true, force: true });
    }
});

test("Workspace search rescans external edits without manual refresh", async () => {
    const fixture = await searchFixture("auto-scan", { scanIntervalMs: 100 });
    try {
        assertEquals(WORKSPACE_SEARCH_SCAN_INTERVAL_MS <= 30_000, true);
        const indexed = async () => (await fixture.search.search({ query: "Automatic needle" })).total;
        const ready = async () =>
            (await fixture.search.search({ query: "Automatic needle" })).states.some(
                (state) => state.state === "ready",
            );
        assertEquals(await waitFor(ready), true);
        await fsMkdir(join(fixture.root, "docs", "prd"), { recursive: true });
        const documentPath = join(fixture.root, "docs", "prd", "auto.md");
        await fsWriteFile(documentPath, "# Auto Doc\n\nAutomatic needle body.\n");
        assertEquals(await waitFor(async () => (await indexed()) === 1), true);
        await fsRm(documentPath);
        assertEquals(await waitFor(async () => (await indexed()) === 0), true);
    } finally {
        await fixture.close();
    }
});

test("a refresh request triggers an earlier scan than the interval", async () => {
    const fixture = await searchFixture("marker-refresh", {
        scanIntervalMs: WORKSPACE_SEARCH_SCAN_INTERVAL_MS,
        refreshPollIntervalMs: 25,
    });
    try {
        const found = async () => (await fixture.search.search({ query: "Marker needle" })).total === 1;
        const ready = async () =>
            (await fixture.search.search({ query: "Marker needle" })).states.some((state) => state.state === "ready");
        assertEquals(await waitFor(ready), true);
        await fsMkdir(join(fixture.root, "docs", "prd"), { recursive: true });
        await fsWriteFile(join(fixture.root, "docs", "prd", "marker.md"), "# Marker Doc\n\nMarker needle.\n");
        assertEquals(await found(), false);
        await requestWorkspaceSearchRefresh(fixture.root);
        assertEquals(await waitFor(found, 5000), true);
    } finally {
        await fixture.close();
    }
});

test("Workspace search verifies committed Session evidence and reads every catalog page", async () => {
    const fixture = await makeManagedSessionFixture();
    const search = createWorkspaceSearchService({
        store: fixture.store,
        dbPath: join(fixture.home, "session-search.sqlite3"),
    });
    try {
        const prepared = await Promise.all(
            Array.from({ length: 100 }, async (_, index) => {
                const piSessionId = `catalog-page-${index}`;
                const timestamp = new Date(Date.UTC(2026, 0, 2, 0, 0, index)).toISOString();
                const transcriptPath = join(
                    fixture.sessionDir,
                    `${timestamp.replace(/[:.]/g, "-")}_${piSessionId}.jsonl`,
                );
                const transcript = `${JSON.stringify({
                    type: "session",
                    id: piSessionId,
                    timestamp,
                    cwd: fixture.projectRoot,
                    name: `Catalog page Session ${index}`,
                })}\n`;
                await fsWriteFile(transcriptPath, transcript);
                return {
                    index,
                    piSessionId,
                    timestamp,
                    transcriptPath,
                    evidence: await readTranscriptEvidence(transcriptPath),
                };
            }),
        );
        for (const { index, piSessionId, timestamp, transcriptPath, evidence } of prepared) {
            let id = 0;
            const session = await fixture.store.ensureSessionCatalogRecord({
                projectId: fixture.project.projectId,
                piSessionId,
                transcriptPath,
                transcriptCwd: fixture.projectRoot,
                source: "catalog",
                idFactory: () => `${piSessionId}-${++id}`,
                now: () => timestamp,
            });
            let proof = fixture.store.acquireSessionActivation({
                runwieldSessionId: session.runwieldSessionId,
                projectId: fixture.project.projectId,
                ownerInstanceId: `catalog-test-${index}`,
                ownerProcessKind: "test",
                operationId: `catalog-test-${index}`,
                expectedGeneration: null,
                phase: "bootstrap",
                now: () => timestamp,
            });
            proof = fixture.store.changeSessionActivationPhase(proof, "checkpointing", { now: () => timestamp });
            fixture.store.publishGenerationAndRelease(
                proof,
                {
                    generation: 0,
                    currentSegmentId:
                        fixture.store.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId ?? null,
                    ...evidence,
                },
                { now: () => timestamp },
            );
        }

        await search.refresh();
        const firstPage = await search.search({ query: "Managed fixture", contentType: "session" });
        assertEquals(firstPage.total, 1);
        assertEquals(firstPage.results[0].sourceId, fixture.session.runwieldSessionId);
        assertEquals(firstPage.results[0].snippet, "Hello");
        const lastCatalogPage = await search.search({ query: "Catalog page Session 0", contentType: "session" });
        assertEquals(lastCatalogPage.total, 1);

        await fsWriteFile(fixture.transcriptPath, '{"changed":true}\n', { flag: "a" });
        const appended = await search.search({ query: "Managed fixture", contentType: "session" });
        assertEquals(appended.total, 1);
        assertEquals(appended.results[0].snippet, "Hello");
        const committedBytes = await fsReadFile(fixture.transcriptPath, "utf8");
        await fsWriteFile(fixture.transcriptPath, committedBytes.replace('"content":"Hello"', '"content":"Hallo"'));
        const changed = await search.search({ query: "Managed fixture", contentType: "session" });
        assertEquals(changed.total, 0);
    } finally {
        await search.close();
        await fixture.cleanup();
    }
});

test("Workspace search and Plan detail reject a redirected saved folder after indexing", async (t) => {
    const f = await searchFixture("contained");
    t.after(() => f.close());
    const project = await projects.open(f.root);
    const plan = await openPlanStore(project).plans.write({ name: "contained", body: "# Issued destination needle" });
    await f.search.refresh();
    const total = async () => (await f.search.search({ query: "Issued destination" })).total;
    assertEquals(await total(), 1);
    const path = join(project.path, "plans"),
        outside = join(f.dir, "outside");
    await fsRename(path, outside);
    await fsSymlink(outside, path, "junction");
    assertEquals(await total(), 0);
    await rejects(loadWorkspaceDetail(f.root, plan.id));
});
test(
    "Workspace refresh requested during a scan includes files added after that scan began",
    { skip: platform() === "win32" }, // Windows does not provide POSIX filesystem pipes.
    async () => {
        const fixture = await searchFixture("refresh-during-scan");
        const secondRoot = join(fixture.dir, "second-project");
        const pipePath = join(secondRoot, "docs", "design-system.md");
        const gate = Promise.withResolvers<void>();
        let writer: FileHandle | undefined;
        let firstScan: Promise<void> | undefined;
        let requestedRefresh: Promise<void> | undefined;
        let releaseRead: Promise<void> | undefined;
        try {
            await fsMkdir(join(fixture.root, "docs", "prd"), { recursive: true });
            await fsMkdir(join(secondRoot, "docs"), { recursive: true });
            execFileSync("mkfifo", [pipePath]);
            fixture.store.projects.register({ root: secondRoot, displayName: "ZZ Second Project" });

            firstScan = fixture.search.refresh();
            // A nonblocking writer can connect only once the real reader has opened
            // the pipe in the second Project. The first Project is already indexed.
            assertEquals(
                await waitFor(async () => {
                    try {
                        writer = await fsOpen(pipePath, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
                        return true;
                    } catch (error) {
                        if (error instanceof Error && "code" in error && error.code === "ENXIO") return false;
                        throw error;
                    }
                }, 5000),
                true,
            );
            if (!writer) throw new Error("The second Project reader did not open its pipe");
            const connectedWriter = writer;
            releaseRead = (async () => {
                await gate.promise;
                // The queued scan must read a regular file, not wait on another pipe.
                await fsRm(pipePath);
                await fsWriteFile(pipePath, "# Second Project design\n");
                await connectedWriter.writeFile("# Second Project design\n");
                await connectedWriter.close();
                writer = undefined;
            })();

            await fsWriteFile(join(fixture.root, "docs", "prd", "new.md"), "# Concurrent refresh needle\n");
            requestedRefresh = fixture.search.refresh();
            gate.resolve();
            await Promise.all([firstScan, requestedRefresh, releaseRead]);
            assertEquals((await fixture.search.search({ query: "Concurrent refresh needle" })).total, 1);
        } finally {
            gate.resolve();
            await releaseRead;
            await writer?.close();
            await Promise.all([firstScan, requestedRefresh]);
            await fixture.close();
        }
    },
);

test("Workspace search returns a large Plan result set", async () => {
    const fixture = await searchFixture("plan-volume");
    try {
        const { plans } = openPlanStore(await projects.open(fixture.root));
        for (let i = 0; i < 55; i++)
            await plans.write({ name: "volume-" + i, body: "# Matching Plan\n\nShared volume needle." });
        await fixture.search.refresh();
        const first = await fixture.search.search({ query: "Shared volume needle", contentType: "plan", pageSize: 50 });
        const second = await fixture.search.search({
            query: "Shared volume needle",
            contentType: "plan",
            pageSize: 50,
            page: 2,
        });
        assertEquals(first.total, 55);
        assertEquals(second.total, 55);
        assertEquals(new Set([...first.results, ...second.results].map((result) => result.sourceId)).size, 55);
    } finally {
        await fixture.close();
    }
});
