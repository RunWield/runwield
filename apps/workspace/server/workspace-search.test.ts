import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { workRecords } from "@runwield/plans/work-records";
import { projects } from "@runwield/projects";
import { seedPlan } from "../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import {
    withRetainedPlanFixture,
    withRetainedPlanReadFixture,
} from "../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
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
    realpath as fsRealpath,
    rename as fsRename,
    rm as fsRm,
    stat as fsStat,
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
import { addEntry, withWorktreeRegistryLock } from "@runwield/project-runtime/test-fixtures";
import { replaceWorkRecord, restoreWorkRecordDocument } from "@runwield/plans/work-record-store";
import {
    getWorkspaceSearchRefreshMarker,
    requestWorkspaceSearchRefresh,
} from "@runwield/resources/workspace-search-refresh";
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

async function searchFixture(name: string, searchOptions: { scanIntervalMs?: number } = {}) {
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
        for (let index = 0; index < 505; index += 1) {
            await fsWriteFile(
                join(fixture.root, "docs", "prd", `${String(index).padStart(3, "0")}.md`),
                `# Candidate ${index}\n\nNeedle ranking body.\n`,
            );
        }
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

test("Workspace search hydrates current Work Record confidence, summary, links, and notices", async () => {
    const fixture = await searchFixture("work-record");
    try {
        const attrs = {
            kind: "work_record",
            recordId: "a1111111-1111-4111-8111-111111111111",
            status: "approved",
            scope: "planned_change",
            origin: "internal",
            completionMode: "verified",
            createdAt: "2026-09-01T00:00:00.000Z",
            provenance: { sourcePlans: ["old-plan"] },
        };
        const record = await restoreWorkRecordDocument(
            fixture.root,
            attrs,
            "# Search Record\n\n## Summary\n\nOld searchable summary.\n",
            { fileName: "record.md" },
        );
        await fixture.search.refresh();
        await replaceWorkRecord(
            fixture.root,
            record,
            workRecords.documents.format(
                { ...attrs, completionMode: "done_enough", provenance: { sourcePlans: ["current-plan"] } },
                "# Search Record\n\n## Summary\n\nCurrent searchable summary.\n\n## Deferred Work\n\nFollow up.\n",
            ),
        );
        const payload = await fixture.search.search({ query: "Search Record" });
        assertEquals(payload.results[0].summary, "Current searchable summary.");
        assertEquals(payload.results[0].completionMode, "done_enough");
        assertEquals(payload.results[0].sourceLinks, ["current-plan"]);
        assertEquals(payload.results[0].notices.length > 0, true);
    } finally {
        await fixture.close();
    }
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
        await fsSymlink(outside, join(fixture.root, "docs", "plans"));
        await authorCheckoutPlan(fixture.root, { planName: "authority", contextMarkdown: "# Canonical Plan needle\n" });
        await fixture.search.refresh();
        const payload = await fixture.search.search({ query: "needle", contentType: "plan" });
        assertEquals(
            payload.results.map((row: { title: string }) => row.title),
            ["Canonical Plan needle"],
        );
        await withRetainedPlanReadFixture(fixture.root, async () => {
            await fixture.search.refresh();
            const retained = await fixture.search.search({ query: "needle", contentType: "plan" });
            assertEquals(retained.total, 0);
            assertEquals(retained.states[0].reader, "Plan reader");
        });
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

test("nested and execution-worktree Plan writes refresh searchable content before the periodic scan", async () => {
    const fixture = await searchFixture("plan-write-refresh", { scanIntervalMs: 60_000 });
    const repository = await executionAuthorityFixture.checkout();
    const executionRoot = join(fixture.dir, "execution");
    const found = (query: string) => waitFor(async () => (await fixture.search.search({ query })).total === 1, 5000);
    try {
        await fsCp(repository, fixture.root, { recursive: true });
        const name = "epic/child";
        await authorCheckoutPlan(fixture.root, { planName: name, contextMarkdown: "# Fallow refresh\n" });
        assertEquals(await found("Fallow refresh"), true);
        const first = await checkoutPlanDocuments.open(fixture.root).load(name);
        if (!first) throw new Error("Missing authored child Plan.");
        await checkoutPlanUpdates.saveProse(fixture.root, name, "# Marigold refresh\n", first.revision);
        assertEquals(await found("Marigold refresh"), true);
        await git(fixture.root, ["worktree", "add", "--detach", executionRoot, "HEAD"]);
        assertEquals((await projects.checkout.admit(executionRoot)).kind, "existing");
        const current = await checkoutPlanDocuments.open(executionRoot).load(name);
        if (!current) throw new Error("The linked worktree could not resolve the child Plan.");
        await checkoutPlanUpdates.saveProse(executionRoot, name, "# Mica refresh\n", current.revision);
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
    const fixture = await searchFixture("marker-refresh", { scanIntervalMs: WORKSPACE_SEARCH_SCAN_INTERVAL_MS });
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
        for (let index = 0; index < 100; index += 1) {
            const piSessionId = `catalog-page-${index}`;
            const timestamp = new Date(Date.UTC(2026, 0, 2, 0, 0, index)).toISOString();
            const transcriptPath = join(fixture.sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${piSessionId}.jsonl`);
            const transcript = `${JSON.stringify({
                type: "session",
                id: piSessionId,
                timestamp,
                cwd: fixture.projectRoot,
                name: `Catalog page Session ${index}`,
            })}\n`;
            await fsWriteFile(transcriptPath, transcript);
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
                    ...(await readTranscriptEvidence(transcriptPath)),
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

test("Workspace search and Plan opens reject a linked Plan directory after indexing", async () => {
    const fixture = await searchFixture("plan-open-containment");
    const outside = join(fixture.dir, "outside-plans");
    try {
        await withRetainedPlanFixture(fixture.root, async () => {
            await seedPlan(fixture.root, "contained", "# Contained Plan\n\nIssued destination needle.\n", {
                planId: "contained-plan-id",
                classification: "PLANNED_CHANGE",
                status: "draft",
            });
            await fixture.search.refresh();
            assertEquals((await fixture.search.search({ query: "Issued destination" })).total, 1);
            await fsRename(join(fixture.root, "docs", "plans"), outside);
            await fsSymlink(outside, join(fixture.root, "docs", "plans"));
            assertEquals((await fixture.search.search({ query: "Issued destination" })).total, 0);
            let message = "";
            try {
                await loadWorkspaceDetail(fixture.root, "contained-plan-id");
            } catch (error) {
                message = error instanceof Error ? error.message : String(error);
            }
            assertStringIncludes(message, "leaves the Project");
        });
    } finally {
        await fixture.close();
    }
});

const executionAuthorityFixture = defineCommittedGitFixture();

test("Workspace search and Plan opens accept registered execution-worktree authority", async () => {
    const fixture = await searchFixture("execution-authority");
    const executionRoot = join(fixture.dir, "execution");
    const repository = await executionAuthorityFixture.checkout();
    try {
        await fsCp(repository, fixture.root, { recursive: true });
        await withRetainedPlanFixture(fixture.root, async () => {
            await git(fixture.root, ["worktree", "add", "-b", "worktree/authority", executionRoot]);
            await seedPlan(fixture.root, "authority", "# Primary authority\n\nOld primary body.\n", {
                planId: "execution-authority-id",
                title: "Primary authority",
                classification: "PLANNED_CHANGE",
                status: "in_progress",
            });
            await fsMkdir(join(executionRoot, "docs", "plans"), { recursive: true });
            const primary = await fsReadFile(join(fixture.root, "docs", "plans", "authority.md"), "utf8");
            await fsWriteFile(
                join(executionRoot, "docs", "plans", "authority.md"),
                primary
                    .replaceAll("Primary authority", "Execution authority")
                    .replace("Old primary body", "Execution needle"),
            );
            const now = "2026-09-01T00:00:00.000Z";
            await addEntry(fixture.root, {
                id: "execution-attempt",
                planName: "authority",
                planId: "execution-authority-id",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: await git(fixture.root, ["rev-parse", "HEAD"]),
                branch: "worktree/authority",
                path: executionRoot,
                status: "active",
                createdAt: now,
                updatedAt: now,
            });
            await fixture.search.refresh();
            const payload = await fixture.search.search({ query: "Execution needle", contentType: "plan" });
            assertEquals(payload.results[0].title, "Execution authority");
            assertEquals(
                (await loadWorkspaceDetail(fixture.root, "execution-authority-id")).title,
                "Execution authority",
            );

            const outsidePlans = join(fixture.dir, "outside-execution-plans");
            await fsRename(join(executionRoot, "docs", "plans"), outsidePlans);
            await fsSymlink(outsidePlans, join(executionRoot, "docs", "plans"));
            assertEquals((await fixture.search.search({ query: "Execution needle", contentType: "plan" })).total, 0);
            let message = "";
            try {
                await loadWorkspaceDetail(fixture.root, "execution-authority-id");
            } catch (error) {
                message = error instanceof Error ? error.message : String(error);
            }
            // Registered authority validation excludes the unsafe document before hydration.
            // The stale primary copy must not become a replacement detail result.
            assertEquals(message, "Plan not found for planId: execution-authority-id");
        });
    } finally {
        await fixture.close();
        await fsRm(repository, { recursive: true, force: true });
    }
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

test("Workspace refresh reads through registry writer locks and sees new files on the next refresh", async () => {
    const fixture = await searchFixture("refresh-with-writer");
    const secondPath = join(fixture.dir, "locked-project");
    await fsMkdir(secondPath);
    const secondRoot = await fsRealpath(secondPath);
    fixture.store.projects.register({ root: secondRoot, displayName: "ZZ Locked Project" });
    await fsMkdir(join(fixture.root, "docs", "prd"), { recursive: true });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        await withWorktreeRegistryLock(secondRoot, async () => {
            await Promise.race([
                fixture.search.refresh(),
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => reject(new Error("Passive Search waited for a registry writer")), 2500);
                }),
            ]);
            await fsWriteFile(join(fixture.root, "docs", "prd", "new.md"), "# Fresh refresh needle\n");
            await fixture.search.refresh();
            assertEquals((await fixture.search.search({ query: "Fresh refresh needle" })).total, 1);
        });
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        await fixture.close();
    }
});

test("Workspace search returns a large Plan result set", async () => {
    const fixture = await searchFixture("plan-volume");
    try {
        await seedPlan(fixture.root, "template", "# Matching Plan\n\nShared volume needle.\n", {
            planId: "volume-0",
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        for (let index = 1; index < 80; index++) {
            await seedPlan(fixture.root, `volume-${index}`, "# Matching Plan\n\nShared volume needle.\n", {
                planId: `volume-${index}`,
                classification: "PLANNED_CHANGE",
                status: "draft",
            });
        }
        await fixture.search.refresh();
        const first = await fixture.search.search({ query: "Shared volume needle", contentType: "plan", pageSize: 50 });
        const second = await fixture.search.search({
            query: "Shared volume needle",
            contentType: "plan",
            pageSize: 50,
            page: 2,
        });
        assertEquals(first.total, 80);
        assertEquals(second.total, 80);
        assertEquals(new Set([...first.results, ...second.results].map((result) => result.sourceId)).size, 80);
    } finally {
        await fixture.close();
    }
});

test("Workspace search leaves a lone Plan without an ID unchanged", async () => {
    const fixture = await searchFixture("plan-identity-diagnostics");
    try {
        await fsMkdir(join(fixture.root, "docs", "plans"), { recursive: true });
        await fsMkdir(join(fixture.root, "docs", "plans"), { recursive: true });
        const path = join(fixture.root, "docs", "plans", "missing-id.md");
        const markdown = "---\nclassification: PLANNED_CHANGE\nstatus: draft\n---\n# Missing ID\n";
        await fsWriteFile(path, markdown);
        await fixture.search.refresh();
        const payload = await fixture.search.search({ query: "Missing ID" });
        assertEquals(payload.results, []);
        assertEquals(payload.states[0].state, "ready");
        assertEquals(await fsReadFile(path, "utf8"), markdown);
    } finally {
        await fixture.close();
    }
});

test("Workspace search skips a Plan without an ID and keeps other results", async () => {
    const fixture = await searchFixture("plan-identity-diagnostics");
    try {
        await seedPlan(fixture.root, "valid", "# Searchable Plan\n\nShared needle.\n", {
            planId: "valid-id",
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        await fsMkdir(join(fixture.root, "docs", "plans"), { recursive: true });
        const path = join(fixture.root, "docs", "plans", "missing-id.md");
        const markdown = "---\nclassification: PLANNED_CHANGE\nstatus: draft\n---\n# Missing ID\n\nShared needle.\n";
        await fsWriteFile(path, markdown);
        await fixture.search.refresh();
        let payload = await fixture.search.search({ query: "Shared needle" });
        // savePlan's refresh marker can start another scan while search hydrates
        // candidates. Assert the settled response, not a valid interim indexing state.
        assertEquals(
            await waitFor(async () => {
                payload = await fixture.search.search({ query: "Shared needle" });
                return payload.states[0]?.state === "ready";
            }),
            true,
            `Search did not settle: ${JSON.stringify(payload.states)}`,
        );
        assertEquals(
            payload.results.map((result) => result.sourceId),
            ["valid-id"],
        );
        assertEquals(payload.states[0].state, "ready");
        assertEquals(await fsReadFile(path, "utf8"), markdown);
    } finally {
        await fixture.close();
    }
});

test("Workspace search reports duplicate Plan identity diagnostics", async () => {
    const fixture = await searchFixture("duplicate-plan-identities");
    try {
        await withRetainedPlanFixture(fixture.root, async () => {
            await seedPlan(fixture.root, "first", "# First duplicate Plan\n", {
                planId: "duplicate-plan-id",
                classification: "PLANNED_CHANGE",
                status: "draft",
            });
            const first = await fsReadFile(join(fixture.root, "docs", "plans", "first.md"), "utf8");
            await fsWriteFile(
                join(fixture.root, "docs", "plans", "second.md"),
                first.replace("First duplicate Plan", "Second duplicate Plan"),
            );
            await fixture.search.refresh();
            const payload = await fixture.search.search({ query: "duplicate Plan" });
            assertStringIncludes(payload.states[0].message, "Duplicate planId values");
        });
    } finally {
        await fixture.close();
    }
});

test("Workspace search reports duplicate Work Record identity diagnostics and excludes historical records", async () => {
    const fixture = await searchFixture("record-identities");
    try {
        const base = {
            kind: "work_record",
            recordId: "b2222222-2222-4222-8222-222222222222",
            scope: "planned_change",
            origin: "internal",
            completionMode: "verified",
            createdAt: "2026-09-01T00:00:00.000Z",
            provenance: { sourcePlans: ["plan-id"] },
        };
        const original = await restoreWorkRecordDocument(
            fixture.root,
            { ...base, status: "approved" },
            "# Current Record\n\n## Summary\n\nCurrent record needle.\n",
            { fileName: "current.md" },
        );
        await restoreWorkRecordDocument(
            fixture.root,
            { ...base, recordId: "c3333333-3333-4333-8333-333333333333", status: "draft" },
            "# Draft Record\n\n## Summary\n\nDraft record needle.\n",
            { fileName: "draft.md" },
        );
        await restoreWorkRecordDocument(
            fixture.root,
            { ...base, recordId: "c3333333-3333-4333-8333-333333333334", status: "pending_verification" },
            "# Pending Verification Record\n\n## Summary\n\nPending verification record needle.\n",
            { fileName: "pending-verification.md" },
        );
        await restoreWorkRecordDocument(
            fixture.root,
            {
                ...base,
                recordId: "d4444444-4444-4444-8444-444444444444",
                status: "approved",
                archivedAt: "2026-09-02T00:00:00.000Z",
            },
            "# Archived Record\n\n## Summary\n\nArchived record needle.\n",
            { fileName: "archived.md" },
        );
        await restoreWorkRecordDocument(
            fixture.root,
            {
                ...base,
                recordId: "e5555555-5555-4555-8555-555555555555",
                status: "approved",
                supersededBy: "f6666666-6666-4666-8666-666666666666",
            },
            "# Superseded Record\n\n## Summary\n\nSuperseded record needle.\n",
            { fileName: "superseded.md" },
        );
        await fixture.search.refresh();
        assertEquals((await fixture.search.search({ query: "Current record needle" })).total, 1);
        assertEquals((await fixture.search.search({ query: "Draft record needle" })).total, 0);
        assertEquals((await fixture.search.search({ query: "Pending verification record needle" })).total, 0);
        assertEquals((await fixture.search.search({ query: "Archived record needle" })).total, 0);
        assertEquals((await fixture.search.search({ query: "Superseded record needle" })).total, 0);
        // Corrupt the stored bytes directly: the public writer correctly refuses duplicate identities.
        await fsWriteFile(
            join(original.path, "..", "duplicate.md"),
            workRecords.documents.format(
                { ...base, status: "approved" },
                "# Duplicate Record\n\n## Summary\n\nDuplicate record.\n",
            ),
        );
        await fixture.search.refresh();
        // A background refresh can replace the diagnostic with an interim indexing state.
        const pendingRefresh = fixture.search.refresh();
        let payload = await fixture.search.search({ query: "Current Record" });
        const failed = await waitFor(async () => {
            payload = await fixture.search.search({ query: "Current Record" });
            return payload.states[0]?.state === "failed";
        });
        await pendingRefresh;
        assertEquals(failed, true, `Search did not report failure: ${JSON.stringify(payload.states)}`);
        assertStringIncludes(payload.states[0].message, "duplicate durable identities");
    } finally {
        await fixture.close();
    }
});

test("Workspace search uses current authoritative Plan evidence", async () => {
    const fixture = await searchFixture("plan-evidence");
    try {
        await seedPlan(fixture.root, "authority", "# Old authority\n\nCanonical needle.\n", {
            planId: "authority-plan",
            title: "Old authority",
            classification: "PLANNED_CHANGE",
            status: "draft",
        });
        await fixture.search.refresh();
        const plan = (await checkoutPlanDocuments.open(fixture.root).load("authority"))!;
        await authorCheckoutPlan(fixture.root, {
            planName: "authority",
            contextMarkdown: plan.markdown.replaceAll("Old authority", "Current authority"),
            definition: { title: "Current authority" },
            expectedRevision: plan.revision,
        });
        const payload = await fixture.search.search({ query: "authority" });
        assertEquals(payload.results[0].title, "Current authority");
        assertEquals(payload.results[0].freshness, "changed");
    } finally {
        await fixture.close();
    }
});

test("nested and execution-worktree Plan writes request refresh for the primary Project", async () => {
    const dir = await defineCommittedGitFixture().checkout();
    try {
        await authorCheckoutPlan(dir, { planName: "epic/child", contextMarkdown: "# Child Plan\n" });
        const marker = await getWorkspaceSearchRefreshMarker(dir);
        assertEquals((await fsStat(marker)).isFile(), true);
        await fsRm(marker);
        const current = await checkoutPlanDocuments.open(dir).load("epic/child");
        await checkoutPlanUpdates.saveProse(dir, "epic/child", "# Updated child\n", current!.revision);
        assertEquals((await fsStat(marker)).isFile(), true);
        await fsRm(marker);
        const executionRoot = join(dir, "execution-worktree");
        await git(dir, ["worktree", "add", "-b", "execution-refresh", executionRoot]);
        const updated = await checkoutPlanDocuments.open(dir).load("epic/child");
        await authorCheckoutPlan(executionRoot, {
            planName: "epic/child",
            contextMarkdown: "# Execution update\n",
            expectedRevision: updated!.revision,
        });
        assertEquals(
            (await checkoutPlanDocuments.open(executionRoot).load("epic/child"))?.markdown,
            "# Execution update\n",
        );
        assertEquals((await fsStat(marker)).isFile(), true);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("owner search uses each registered Project's Plan authority and filters by Project ID", async () => {
    const { packageFixture, create, tree } =
        await import("../../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { recordAttrs, recordBody } =
        await import("../../../test-support/integration/work-records/test-fixtures/package-records.ts");
    const f = await packageFixture();
    const other = await packageFixture();
    const store = openOwnerCoordinationStore({ dbPath: ":memory:" });
    let search;
    try {
        await create(f.identity);
        await create(other.identity, {
            documents: { "context.md": "# Other private home Plan\n", "validation.md": "# Validation\n" },
        });
        const project = store.projects.register({ root: f.root });
        const unrelated = store.projects.register({ root: other.root });
        let record;
        search = await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, "plan-one"))!,
            async () => {
                record = await restoreWorkRecordDocument(f.root, recordAttrs(), recordBody);
                return createWorkspaceSearchService({ store, dbPath: ":memory:" });
            },
        );
        const before = await tree(f.root);
        await search.refresh();
        const found = await search.search({ query: "Canonical evidence", projectId: project.projectId });
        assertEquals(found.results.length, 1);
        assertEquals(found.results[0].contentType, "work-record");
        assertEquals((await search.search({ query: "Prose", projectId: project.projectId })).results.length, 1);
        const query = "Other private home Plan";
        const otherPlans = await search.search({ query, projectId: unrelated.projectId });
        assertEquals(otherPlans.results.length, 1);
        assertEquals(otherPlans.results[0].projectId, unrelated.projectId);
        assertEquals((await search.search({ query, projectId: project.projectId })).results.length, 0);
        await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, "plan-one"))!,
            async () => {
                const artifact = await readProjectArtifact(f.root, "work-record", record.attrs.recordId);
                assertStringIncludes(artifact.markdown, "Canonical evidence");
            },
        );
        assertEquals(await tree(f.root), before);
    } finally {
        await search?.close();
        store.close();
        await f.cleanup();
        await other.cleanup();
    }
});
