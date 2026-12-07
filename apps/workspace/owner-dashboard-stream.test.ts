import process from "node:process";
import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { assertEquals, assertExists } from "../../test-support/assertions.ts";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { strictEqual as assertStrictEquals } from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { getHomeDir } from "@runwield/resources/home";
import { getWorktreeRegistryPath, withWorktreeRegistryLock } from "@runwield/project-runtime/test-fixtures";
import { makeManagedSessionFixture, readTranscriptEvidence } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { defineCommittedGitFixture } from "../../test-support/git-test-fixture.ts";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { plans } from "@runwield/plans";
import { openHostProjectWorkflows } from "@runwield/workflow/project-host";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { createOwnerWorkspaceApp } from "./server.ts";
import { loadOwnerDashboard, loadOwnerSidebar, subscribeOwnerDashboard } from "./server/owner-dashboard.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";

type StreamFrame = {
    type: string;
    progress: { pending: boolean };
    sectionProgress: Record<string, { pending: boolean; failed: boolean }>;
    sections: Array<{ items: Array<{ planId: string }> }>;
};

test("owner dashboard stream authenticates and completes with verified rows", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "rw-dashboard-stream-"));
    const root = `${dir}/project`;
    await fsMkdir(root);
    const store = openOwnerCoordinationStore({ dbPath: `${dir}/owner.sqlite3` });
    const appObject = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
    try {
        await seedPlan(root, "finished", "# Finished\n", {
            planId: "stream-plan",
            classification: "PLANNED_CHANGE",
            status: "user_verified",
            userVerifiedAt: new Date().toISOString(),
        });
        store.projects.register({ root, displayName: "Test Project" });
        const app = appObject.handler();
        const url = "http://127.0.0.1:8787/api/owner/dashboard/stream";
        assertEquals((await app(new Request(url))).status, 401);
        const pairing = store.createPairingRequest({ codeFactory: () => "STR123", proofFactory: () => "proof" });
        store.approvePairingRequest(pairing.code);
        const claimed = store.claimPairingRequest(pairing.proof, {
            credentialFactory: () => "stream-credential",
            csrfFactory: () => "stream-csrf",
        });
        const headers = { cookie: `rw_owner_device=${claimed.credential}; rw_owner_csrf=stream-csrf` };
        const response = await app(new Request(url, { headers }));
        assertEquals(response.status, 200);
        assertEquals(response.headers.get("cache-control"), "no-store");
        assertEquals(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
        const frames = (await response.text())
            .trim()
            .split("\n")
            .map((line: string) => JSON.parse(line));
        assertEquals(frames[0].type, "snapshot");
        assertEquals(frames.at(-1).type, "complete");
        assertEquals(frames.at(-1).progress.pending, false);
        assertEquals(
            frames.some(
                (frame: StreamFrame) =>
                    frame.type === "snapshot" &&
                    frame.progress.pending &&
                    frame.sections.some((section: { items: Array<{ planId: string }> }) =>
                        section.items.some((item) => item.planId === "stream-plan"),
                    ),
            ),
            true,
        );
        assertEquals(JSON.stringify(frames).includes(dir), false);
        const json = await (await app(new Request(url.replace("/stream", ""), { headers }))).json();
        assertEquals(frames.at(-1).sections, json.dashboard.sections);
    } finally {
        if ("close" in appObject && typeof appObject.close === "function") await appObject.close();
        store.close();
        await fsRm(dir, { recursive: true });
    }
});

test("dashboard reads an empty Project without waiting for its registry writer lock", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "rw-dashboard-empty-"));
    const root = join(dir, "project");
    const store = openOwnerCoordinationStore({ dbPath: `${dir}/owner.sqlite3` });
    const continuation = new WorkspaceSessionContinuationService({ store });
    let dashboardRead: ReturnType<typeof loadOwnerDashboard> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        await fsMkdir(root);
        await enterProjectRuntime(root);
        const registryPath = getWorktreeRegistryPath(root);
        await fsMkdir(dirname(registryPath), { recursive: true });
        await fsWriteFile(registryPath, JSON.stringify({ version: 2, entries: [] }));
        store.projects.register({ root, displayName: "Empty" });
        // Passive reads use the saved registry and do not acquire the writer lock.
        await withWorktreeRegistryLock(root, async () => {
            dashboardRead = loadOwnerDashboard(store, continuation);
            assertEquals(
                await Promise.race([
                    dashboardRead.then(() => "completed"),
                    new Promise<string>((resolve) => {
                        timeout = setTimeout(() => resolve("waiting for registry"), 2000);
                    }),
                ]),
                "completed",
            );
        });
        const payload = await dashboardRead!;
        assertEquals(payload.projects.length, 1);
        assertEquals(payload.projects[0].plans, []);
        assertEquals(
            payload.dashboard.sections.every((section) => section.items.length === 0),
            true,
        );
        // Completion must leave no registry reader racing immediate teardown on Windows.
        await fsRm(root, { recursive: true });
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        try {
            await dashboardRead;
        } finally {
            await continuation.close();
            store.close();
            await fsRm(dir, { recursive: true });
        }
    }
});

test("one Project streams a finished row before its unrelated live socket responds", async () => {
    if (process.platform === "win32") return; // The live connection uses a named pipe there.
    const fixture = await makeManagedSessionFixture();
    const { store, session, project } = fixture;
    const operationId = "dashboard-blocked-operation";
    const socketKey = createHash("sha256")
        .update(`${getHomeDir()}:${session.runwieldSessionId}:${operationId}`)
        .digest("hex")
        .slice(0, 40);
    const socketPath = `/tmp/runwield-${socketKey}.sock`;
    let releaseSocket = () => {};
    const socketGate = new Promise<void>((resolve) => {
        releaseSocket = resolve;
    });
    let socketEntered = () => {};
    const entered = new Promise<void>((resolve) => {
        socketEntered = resolve;
    });
    const socket = createServer(async (_request, response) => {
        socketEntered();
        await socketGate;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ operationId, events: [], queuedMessages: [], interaction: null }));
    });
    let socketListening = false;
    const appObject = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let lateReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
        await seedPlan(fixture.projectRoot, "blocked", "# Blocked\n", {
            planId: "blocked-plan",
            classification: "PLANNED_CHANGE",
            status: "in_progress",
        });
        await seedPlan(fixture.projectRoot, "finished", "# Finished\n", {
            planId: "early-plan",
            classification: "PLANNED_CHANGE",
            status: "user_verified",
            userVerifiedAt: new Date().toISOString(),
        });
        await seedPlan(fixture.projectRoot, "validated", "# Validated\n", {
            planId: "validated-plan",
            classification: "PLANNED_CHANGE",
            status: "validated",
        });
        await enterProjectRuntime(fixture.projectRoot);
        let proof = store.acquireSessionActivation({
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            ownerInstanceId: "dashboard-test",
            ownerProcessKind: "test",
            expectedGeneration: 0,
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId)!;
        store.stagePlanAssociation(proof, {
            planId: "blocked-plan",
            planName: "blocked",
            purpose: "execution",
            segmentId: segment.segmentId,
            segmentKind: segment.kind,
            recordedAt: new Date().toISOString(),
        });
        proof = store.changeSessionActivationPhase(proof, "hydrated");
        proof = store.changeSessionActivationPhase(proof, "checkpointing");
        store.publishGenerationAndRelease(proof, {
            generation: 1,
            currentSegmentId: segment.segmentId,
            ...(await readTranscriptEvidence(fixture.transcriptPath)),
        });
        store.acquireSessionActivation({
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            ownerInstanceId: "dashboard-test",
            ownerProcessKind: "test",
            expectedGeneration: 1,
            operationId,
        });
        await new Promise<void>((resolve, reject) => {
            socket.once("error", reject);
            socket.listen(socketPath, () => resolve());
        });
        socketListening = true;
        const pairing = store.createPairingRequest({ codeFactory: () => "EAR123", proofFactory: () => "early-proof" });
        store.approvePairingRequest(pairing.code);
        const claimed = store.claimPairingRequest(pairing.proof, {
            credentialFactory: () => "early-credential",
            csrfFactory: () => "early-csrf",
        });
        const url = "http://127.0.0.1:8787/api/owner/dashboard/stream";
        const headers = { cookie: `rw_owner_device=${claimed.credential}; rw_owner_csrf=early-csrf` };
        const app = appObject.handler();
        const response = await app(new Request(url, { headers }));
        assertEquals(response.status, 200);
        reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let pending = "";
        const nextFrame = async (streamReader: ReadableStreamDefaultReader<Uint8Array>) => {
            while (!pending.includes("\n")) {
                const chunk = await streamReader.read();
                if (chunk.done) throw new Error("Stream ended before an early Plan row");
                pending += decoder.decode(chunk.value, { stream: true });
            }
            const boundary = pending.indexOf("\n");
            const frame: StreamFrame & {
                progress: { pending: boolean; completedProjects: number; totalProjects: number };
            } = JSON.parse(pending.slice(0, boundary));
            pending = pending.slice(boundary + 1);
            return frame;
        };
        const early = (async () => {
            for (;;) {
                const frame = await nextFrame(reader!);
                if (
                    frame.sections.some((section) => section.items.some((item) => item.planId === "early-plan")) &&
                    !frame.sectionProgress["recently-finished"]?.pending
                ) {
                    assertEquals(frame.type, "snapshot");
                    assertEquals(frame.sectionProgress["recently-finished"], { pending: false, failed: false });
                    assertEquals(frame.progress, { pending: true, completedProjects: 0, totalProjects: 1 });
                    assertEquals(
                        frame.sections
                            .flatMap((section) => section.items)
                            .some((item) => item.planId === "blocked-plan"),
                        false,
                    );
                    return frame;
                }
                if (frame.type !== "snapshot") throw new Error("Dashboard completed before the early Plan row");
            }
        })();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.all([entered, early]),
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => reject(new Error("No early row while live socket was held")), 2500);
                }),
            ]);
        } finally {
            clearTimeout(timeout);
        }
        // The navigation response must not wait for dashboard-only live evidence.
        const sidebar = await Promise.race([
            app(new Request(url.replace("/dashboard/stream", "/sidebar"), { headers })),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("Sidebar waited for dashboard live connection")), 2500),
            ),
        ]);
        assertEquals(sidebar.status, 200);
        const sidebarProjects = (await sidebar.json()).projects;
        assertEquals(
            sidebarProjects[0].plans.some((plan: { planId: string }) => plan.planId === "blocked-plan"),
            true,
        );
        assertEquals(
            sidebarProjects[0].plans
                .find((plan: { planId: string }) => plan.planId === "blocked-plan")
                .sessions.some(
                    (listed: { runwieldSessionId: string }) => listed.runwieldSessionId === session.runwieldSessionId,
                ),
            true,
        );
        // A subscriber joining mid-read receives the most recent verified row immediately.
        const late = await app(new Request(url, { headers }));
        lateReader = late.body!.getReader();
        const lateChunk = await lateReader!.read();
        assertEquals(lateChunk.done, false);
        const lateFrame: StreamFrame = JSON.parse(new TextDecoder().decode(lateChunk.value).trim().split("\n")[0]);
        assertEquals(
            lateFrame.sections.some((section) => section.items.some((item) => item.planId === "early-plan")),
            true,
        );
        await lateReader!.cancel();
        lateReader = undefined;
        releaseSocket();
        let finalFrame = await nextFrame(reader!);
        while (finalFrame.type !== "complete") finalFrame = await nextFrame(reader!);
        assertEquals(finalFrame.progress.pending, false);
        assertEquals(
            finalFrame.sections.some((section) => section.items.some((item) => item.planId === "early-plan")),
            true,
        );
        await reader!.cancel();
        reader = undefined;
        // A new request after settlement must start a fresh read, not replay the completed stream.
        const fresh = await app(new Request(url, { headers }));
        const freshFrames = (await fresh.text())
            .trim()
            .split("\n")
            .map((line: string) => JSON.parse(line));
        assertEquals(freshFrames[0].type, "snapshot");
        assertEquals(freshFrames[0].progress.pending, true);
        assertEquals(freshFrames.at(-1).type, "complete");
    } finally {
        releaseSocket();
        await reader?.cancel();
        await lateReader?.cancel();
        if (socketListening) await new Promise<void>((resolve) => socket.close(() => resolve()));
        if ("close" in appObject && typeof appObject.close === "function") await appObject.close();
        await fixture.cleanup();
    }
});

test("unreadable publication registry fails the finished card before unrelated Project checks end", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "rw-dashboard-registry-"));
    const first = `${dir}/first`;
    const second = `${dir}/second`;
    await fsMkdir(first);
    await fsMkdir(second);
    const store = openOwnerCoordinationStore({ dbPath: `${dir}/owner.sqlite3` });
    const gate = Promise.withResolvers<void>();
    try {
        const project = store.projects.register({ root: first, displayName: "Publication" });
        const other = store.projects.register({ root: second, displayName: "Other" });
        await seedPlan(first, "validated", "# Validated\n", {
            planId: "validated-plan",
            classification: "PLANNED_CHANGE",
            status: "validated",
        });
        await enterProjectRuntime(first);
        const path = getWorktreeRegistryPath(first);
        await fsMkdir(dirname(path), { recursive: true });
        const attempt = (id: string) => ({
            id,
            planName: "validated",
            planId: "validated-plan",
            baseBranch: "main",
            baseRef: "HEAD",
            baseCommit: "abc123",
            branch: `runwield/worktree/validated-${id}`,
            path: `${dir}/${id}`,
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        });
        const planId = plans.identity.parse("validated-plan");
        assertExists(planId);
        const workflow = openHostProjectWorkflows(project.projectId, { registry: store.projects });
        await fsWriteFile(path, JSON.stringify({ version: 2, entries: [attempt("a")] }));
        assertEquals((await workflow.readActivity([planId])).size, 0);
        await fsWriteFile(path, JSON.stringify({ version: 2, entries: [attempt("a"), attempt("b")] }));
        const continuation = {
            operations: new Map(),
            async listSessions(projectId: string) {
                if (projectId === other.projectId) await gate.promise;
                return { sessions: [] };
            },
        };
        const seen = Promise.withResolvers<void>();
        const frames: Array<{
            type: string;
            progress: { pending: boolean };
            sectionProgress: Record<string, { pending: boolean; failed: boolean }>;
        }> = [];
        const unsubscribe = subscribeOwnerDashboard(store, continuation, (frame) => {
            frames.push(frame);
            if (frame.sectionProgress["recently-finished"].failed) seen.resolve();
        });
        try {
            await Promise.race([
                seen.promise,
                new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error("Registry error did not reach finished card")), 5000),
                ),
            ]);
            const progress = frames.at(-1)!;
            assertEquals(progress.type, "snapshot");
            assertEquals(progress.progress.pending, true);
            assertEquals(progress.sectionProgress["recently-finished"], { pending: true, failed: true });
        } finally {
            gate.resolve();
            unsubscribe();
        }
        await loadOwnerDashboard(store, continuation);
    } finally {
        gate.resolve();
        store.close();
        await fsRm(dir, { recursive: true });
    }
});

test("standalone Sessions linked to one on-hold Plan remain distinct", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "rw-dashboard-standalone-"));
    const root = `${dir}/project`;
    await fsMkdir(root);
    const store = openOwnerCoordinationStore({ dbPath: `${dir}/owner.sqlite3` });
    try {
        const project = store.projects.register({ root, displayName: "Test" });
        await seedPlan(root, "held", "# Held\n", {
            planId: "held-plan",
            classification: "PLANNED_CHANGE",
            status: "on_hold",
        });
        const operation = (sessionId: string) => ({
            projectId: project.projectId,
            runwieldSessionId: sessionId,
            status: "running",
            liveInteraction: {
                interactionId: sessionId,
                request: { type: "question", _meta: { planId: "held-plan" } },
            },
        });
        const continuation = {
            operations: new Map([
                ["one", operation("session-one")],
                ["two", operation("session-two")],
            ]),
            listSessions() {
                return Promise.resolve({ sessions: [] });
            },
        };
        const result = await loadOwnerDashboard(store, continuation);
        const rows = result.dashboard.sections.flatMap((section) => section.items);
        assertEquals(rows.length, 2);
        assertEquals(new Set(rows.map((item) => item.href)).size, 2);
    } finally {
        store.close();
        await fsRm(dir, { recursive: true });
    }
});

const dashboardScopeFixture = defineCommittedGitFixture({ "README.md": "# Dashboard scope\n" });

test("HTTP dashboard stream completes its producer and starts a fresh read afterward", async () => {
    if (process.platform === "win32") return; // The live connection uses a named pipe there.
    await withProcessGlobalTestLock(async () => {
        const root = await dashboardScopeFixture.checkout({ prefix: "rw-dashboard-scope-" });
        const fixture = await makeManagedSessionFixture({ projectRoot: root });
        const { store, session, project } = fixture;
        const operationId = "dashboard-scope-operation";
        const socketKey = createHash("sha256")
            .update(`${getHomeDir()}:${session.runwieldSessionId}:${operationId}`)
            .digest("hex")
            .slice(0, 40);
        const socketPath = `/tmp/runwield-${socketKey}.sock`;
        const gate = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const socket = createServer(async (_request, response) => {
            entered.resolve();
            await gate.promise;
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ operationId, events: [], queuedMessages: [], interaction: null }));
        });
        let listening = false;
        const appObject = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
        try {
            await seedPlan(root, "finished", "# Finished\n", {
                planId: "scope-plan",
                classification: "PLANNED_CHANGE",
                status: "user_verified",
                userVerifiedAt: new Date().toISOString(),
            });
            await enterProjectRuntime(root);
            store.acquireSessionActivation({
                runwieldSessionId: session.runwieldSessionId,
                projectId: project.projectId,
                ownerInstanceId: "dashboard-scope-test",
                ownerProcessKind: "test",
                expectedGeneration: 0,
                operationId,
            });
            await new Promise<void>((resolve, reject) => {
                socket.once("error", reject);
                socket.listen(socketPath, resolve);
            });
            listening = true;
            const pairing = store.createPairingRequest({
                codeFactory: () => "SCP123",
                proofFactory: () => "scope-proof",
            });
            store.approvePairingRequest(pairing.code);
            const claimed = store.claimPairingRequest(pairing.proof, {
                credentialFactory: () => "scope-credential",
                csrfFactory: () => "scope-csrf",
            });
            const url = "http://127.0.0.1:8787/api/owner/dashboard/stream";
            const headers = { cookie: `rw_owner_device=${claimed.credential}; rw_owner_csrf=scope-csrf` };
            const app = appObject.handler();
            const response = await app(new Request(url, { headers }));
            assertEquals(response.status, 200);
            // The route has returned, but the live socket still holds the producer open.
            await Promise.race([
                entered.promise,
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Live socket not reached")), 5000)),
            ]);
            gate.resolve();
            const frames: StreamFrame[] = (await response.text())
                .trim()
                .split("\n")
                .map((line: string): StreamFrame => JSON.parse(line));
            assertEquals(frames.at(-1)?.type, "complete");
            assertEquals(
                frames.at(-1)?.sections.some((section) => section.items.some((item) => item.planId === "scope-plan")),
                true,
            );
            // A fresh producer must reread Plan content even when Git metadata is unchanged.
            await seedPlan(root, "added-after-completion", "# Added after completion\n", {
                planId: "fresh-scope-plan",
                classification: "PLANNED_CHANGE",
                status: "user_verified",
                userVerifiedAt: new Date().toISOString(),
            });
            const fresh = await app(new Request(url, { headers }));
            const freshFrames: StreamFrame[] = (await fresh.text())
                .trim()
                .split("\n")
                .map((line: string): StreamFrame => JSON.parse(line));
            assertEquals(freshFrames[0].type, "snapshot");
            assertEquals(freshFrames[0].progress.pending, true);
            assertEquals(freshFrames.at(-1)?.type, "complete");
            assertEquals(
                freshFrames
                    .at(-1)
                    ?.sections.some((section) => section.items.some((item) => item.planId === "fresh-scope-plan")),
                true,
            );
        } finally {
            gate.resolve();
            if (listening) await new Promise<void>((resolve) => socket.close(() => resolve()));
            if ("close" in appObject && typeof appObject.close === "function") await appObject.close();
            await fixture.cleanup();
            await fsRm(root, { recursive: true });
        }
    });
});

test("archived Sessions stay under Plans in dashboard and sidebar but leave standalone history", async () => {
    const { WorkspaceSessionContinuationService } = await import("./server/session-continuation.ts");
    const { loadOwnerSidebar } = await import("./server/owner-dashboard.ts");
    const fixture = await makeManagedSessionFixture();
    const { store, session, project } = fixture;
    const continuation = new WorkspaceSessionContinuationService({ store });
    try {
        await seedPlan(fixture.projectRoot, "archive-plan", "# Archive Plan\n", {
            planId: "archive-plan",
            classification: "PLANNED_CHANGE",
            status: "on_hold",
        });
        let proof = store.acquireSessionActivation({
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            ownerInstanceId: "archive-test",
            ownerProcessKind: "test",
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId)!;
        store.stagePlanAssociation(proof, {
            planId: "archive-plan",
            planName: "archive-plan",
            purpose: "execution",
            segmentId: segment.segmentId,
            segmentKind: segment.kind,
            recordedAt: new Date().toISOString(),
        });
        proof = store.changeSessionActivationPhase(proof, "hydrated");
        proof = store.changeSessionActivationPhase(proof, "checkpointing");
        store.publishGenerationAndRelease(proof, {
            generation: 1,
            currentSegmentId: segment.segmentId,
            ...(await readTranscriptEvidence(fixture.transcriptPath)),
        });
        const path = `${fixture.sessionDir}/2026-01-02T00-00-00-000Z_standalone-archive.jsonl`;
        await fsWriteFile(
            path,
            `${JSON.stringify({
                type: "session",
                version: 3,
                id: "standalone-archive",
                timestamp: "2026-01-02T00:00:00.000Z",
                cwd: fixture.projectRoot,
            })}\n`,
        );
        await fsWriteFile(
            path,
            `${JSON.stringify({
                type: "message",
                id: "standalone-user",
                timestamp: "2026-01-02T00:00:01.000Z",
                message: { role: "user", content: [{ type: "text", text: "Standalone conversation" }] },
            })}\n`,
            { flag: "a" },
        );
        const standalone = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "standalone-archive",
            transcriptPath: path,
            transcriptCwd: fixture.projectRoot,
        });
        assertEquals((await continuation.listSessions(project.projectId)).sessions.length, 2);
        store.archiveSession(session.runwieldSessionId);
        store.archiveSession(standalone.runwieldSessionId);
        assertEquals((await continuation.listSessions(project.projectId)).sessions.length, 0);
        const dashboard = await loadOwnerDashboard(store, continuation);
        const sidebar = await loadOwnerSidebar(store, continuation);
        for (const projects of [dashboard.projects, sidebar]) {
            const row = projects.find((item) => item.projectId === project.projectId)!;
            assertEquals(
                row.plans
                    .find((plan) => plan.planId === "archive-plan")
                    ?.sessions.map((item) => item.runwieldSessionId),
                [session.runwieldSessionId],
            );
            assertEquals(
                row.plans.find((plan) => plan.planId === "archive-plan")?.sessions[0].archivedAt != null,
                true,
            );
            assertEquals(row.sessions, []);
        }
    } finally {
        await continuation.close();
        await fixture.cleanup();
    }
});

test("top-level sidebar priority stays ahead of explicit Plan order in both readers", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "sidebar-order-priority-"));
    const root = join(dir, "project");
    await fsMkdir(root);
    const store = openOwnerCoordinationStore({ dbPath: join(dir, "owner.sqlite3") });
    try {
        store.projects.register({ root, displayName: "Priority" });
        await seedPlan(root, "held", "# Held", { planId: "held-id", status: "on_hold", order: 1 });
        await seedPlan(root, "ready", "# Ready", { planId: "ready-id", status: "ready_for_work", order: 10 });
        const continuation = {
            operations: new Map(),
            listSessions() {
                return Promise.resolve({ sessions: [] });
            },
        };
        for (const projects of [
            (await loadOwnerDashboard(store, continuation)).projects,
            await loadOwnerSidebar(store, continuation),
        ]) {
            assertEquals(
                projects[0].plans.map((plan) => plan.planId),
                ["ready-id", "held-id"],
            );
        }
    } finally {
        store.close();
        await fsRm(dir, { recursive: true });
    }
});

for (const reader of [loadOwnerDashboard, loadOwnerSidebar]) {
    test(`${reader.name} keeps sibling order ahead of sidebar priority`, async () => {
        const dir = await fsMkdtemp(join(tmpdir(), "sidebar-child-order-"));
        const root = join(dir, "project");
        await fsMkdir(root);
        const store = openOwnerCoordinationStore({ dbPath: join(dir, "owner.sqlite3") });
        try {
            store.projects.register({ root, displayName: "Children" });
            await seedPlan(root, "epic", "# Epic", { planId: "epic-id", classification: "PROJECT" });
            for (const child of [
                { name: "z-first", order: 1, status: "on_hold" },
                { name: "a-last", order: 10, status: "ready_for_work" },
                { name: "b-unordered", status: "draft" },
            ]) {
                await seedPlan(root, `epic/${child.name}`, `# ${child.name}`, {
                    planId: child.name,
                    parentPlan: "epic",
                    order: child.order,
                    status: child.status,
                });
            }
            await seedPlan(root, "unrelated", "# Unrelated", {
                planId: "unrelated",
                status: "draft",
            });
            const result = await reader(store, {
                operations: new Map(),
                listSessions() {
                    return Promise.resolve({ sessions: [] });
                },
            });
            const projects = Array.isArray(result) ? result : result.projects;
            assertEquals(
                projects[0].plans
                    .filter((plan) => plan.planId !== "unrelated" && plan.planId !== "epic-id")
                    .map((plan) => plan.planId),
                ["z-first", "a-last", "b-unordered"],
            );
        } finally {
            store.close();
            await fsRm(dir, { recursive: true });
        }
    });
}

test("dashboard keeps Promise identity and publishes later Project while first waits", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "rw-dashboard-progress-"));
    const first = `${dir}/first`;
    const second = `${dir}/second`;
    await fsMkdir(first);
    await fsMkdir(second);
    const store = openOwnerCoordinationStore({ dbPath: `${dir}/owner.sqlite3` });
    let release = () => {};
    const blocked = new Promise<void>((resolve) => {
        release = resolve;
    });
    try {
        const firstProject = store.projects.register({ root: first, displayName: "Blocked" });
        store.projects.register({ root: second, displayName: "Available" });
        await seedPlan(second, "finished", "# Finished\n", {
            planId: "available-plan",
            classification: "PLANNED_CHANGE",
            status: "user_verified",
            userVerifiedAt: new Date().toISOString(),
        });
        // The Session catalog is an external read boundary; Plan and Project readers stay real.
        const continuation = {
            operations: new Map(),
            async listSessions(projectId: string) {
                if (projectId === firstProject.projectId) await blocked;
                return { sessions: [] };
            },
        };
        const frames: Array<{ type: string; sections: Array<{ items: Array<{ planId: string }> }> }> = [];
        let rowSeen = () => {};
        const row = new Promise<void>((resolve) => {
            rowSeen = resolve;
        });
        const unsubscribe = subscribeOwnerDashboard(store, continuation, (frame) => {
            frames.push(frame);
            if (frame.sections.some((section) => section.items.some((item) => item.planId === "available-plan"))) {
                rowSeen();
            }
        });
        const a = loadOwnerDashboard(store, continuation);
        assertStrictEquals(a, loadOwnerDashboard(store, continuation));
        await Promise.race([
            row,
            new Promise((_, reject) => setTimeout(() => reject(new Error("No early row")), 5000)),
        ]);
        assertEquals(frames.at(-1)?.type, "snapshot");
        release();
        const payload = await a;
        assertEquals(payload.dashboard.sections.flatMap((section) => section.items).length, 1);
        unsubscribe();
        assertEquals(loadOwnerDashboard(store, continuation) === a, false);
        await loadOwnerDashboard(store, continuation);
    } finally {
        release();
        store.close();
        await fsRm(dir, { recursive: true });
    }
});
