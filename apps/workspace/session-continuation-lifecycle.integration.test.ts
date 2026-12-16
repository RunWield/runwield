// @ts-nocheck: Owner-service result records have implicit types.
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { setImmediate as nextEventLoop } from "node:timers/promises";
import { install as installClock } from "@sinonjs/fake-timers";
import { openNativeFileLock } from "@runwield/resources/fs";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import fs from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../test-support/assertions.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import {
    ownerNotificationsStreamApi,
    ownerProjectSessionsApi,
    ownerSessionArchiveApi,
    ownerSessionContinuationStartApi,
    ownerSessionCreateApi,
    ownerSessionUnarchiveApi,
} from "./routes/owner-session-api.ts";
import { associatedPlanSession } from "./routes/owner-api.ts";
import { createOwnerConnectionRegistry } from "./server/owner-connections.ts";
import { agentRegistry } from "@runwield/agents";
import { getHomeDir } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { isMascotEnabled, setCustomSetting } from "@runwield/pi-ai/settings";
import { lockPath } from "@runwield/session-files";
import {
    appendTranscriptEntry,
    makeManagedSessionFixture,
    readTranscriptEvidence,
} from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

async function waitForOperation(service, operationId) {
    for (let index = 0; index < 400; index++) {
        const operation = service.getOperation(operationId);
        if (operation.status !== "running" && operation.status !== "accepted") return operation;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return service.getOperation(operationId);
}

test("a new Workspace Session is discoverable before its first response finishes", async () => {
    await withRuntimeCommandFixture(
        "workspace-first-message-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const modelsPath = `${homeDir}/.wld/models.json`;
            const modelConfiguration = JSON.parse(await fsReadFile(modelsPath, "utf8"));
            modelConfiguration.providers["runtime-command-fixture"].models[0].reasoning = true;
            await fsWriteFile(modelsPath, JSON.stringify(modelConfiguration));
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            let release = () => {};
            const held = new Promise((resolve) => {
                release = resolve;
            });
            const requestedThinking: (string | undefined)[] = [];
            const imageRequests: string[] = [];
            try {
                setModelResponseFactory(async (context, options) => {
                    requestedThinking.push(options?.reasoning);
                    imageRequests.push(JSON.stringify(context.messages));
                    await held;
                    return fixture.recordedModelResponse("Your new Session is ready.")(context);
                });
                const notifications = [];
                service.subscribeNotifications((event) => notifications.push(event));
                const request = {
                    projectId: fixture.project.projectId,
                    requestId: "first-message",
                    text: "Start here.",
                    agentName: primaryAgentIds.IDEATOR,
                    thinkingLevel: "low",
                    images: [
                        {
                            base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                            mimeType: "image/png",
                        },
                    ],
                };
                const [started, duplicate] = await Promise.all([
                    service.createSession(request),
                    service.createSession(request),
                ]);
                assertEquals(duplicate.operationId, started.operationId);
                let operation;
                for (let index = 0; index < 400; index++) {
                    operation = service.getOperation(started.operationId);
                    if ((operation.runwieldSessionId && requestedThinking.length) || operation.status !== "running") {
                        break;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(operation.runwieldSessionId, JSON.stringify(operation));
                assertEquals(operation.status, "running");
                assertEquals(operation.sessionInfo.activeAgent, primaryAgentIds.IDEATOR);
                assertEquals(operation.sessionInfo.activeModel.model, "runtime-command-fixture/fixture-model");
                assertEquals(operation.sessionInfo.thinkingLevel, "low");
                const observer = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                try {
                    const attached = await observer.liveSession(fixture.project.projectId, operation.runwieldSessionId);
                    assertEquals(attached.operation.remote, true);
                    assertEquals(attached.operation.sessionInfo.activeAgent, primaryAgentIds.IDEATOR);
                    assertEquals(attached.operation.sessionInfo.activeModel, operation.sessionInfo.activeModel);
                    assertEquals(attached.operation.sessionInfo.thinkingLevel, "low");
                    assertEquals(attached.operation.sessionInfo.planAssociations, []);
                } finally {
                    observer.close();
                    observer.store.close();
                }
                assertEquals(
                    (await service.liveSession(fixture.project.projectId, operation.runwieldSessionId)).operation
                        .operationId,
                    started.operationId,
                );
                release();
                assertEquals((await waitForOperation(service, started.operationId)).status, "completed");
                const timeline = await service.timeline(operation.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                });
                assert(
                    timeline.events.some(
                        (event) => event.type === "user_message" && event.text.includes("Start here."),
                    ),
                );
                assertEquals(timeline.snapshot.thinkingLevel, "low");
                assertEquals(requestedThinking, ["low"]);
                assertEquals(imageRequests.length, 1);
                assert(imageRequests[0].includes("image/png"));
                assertEquals(notifications.filter((item) => item.event.reason === "agentStopped").length, 1);
                assertEquals(notifications[0].event.notificationSurface, "workspace");
                assertEquals(
                    notifications[0].url,
                    `/projects/${fixture.project.projectId}/sessions/${operation.runwieldSessionId}`,
                );
            } finally {
                release();
                await service.runtime.closeAllSessionsWhenIdle();
                service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace opens an interrupted Session directly from its saved conversation", async () => {
    await withRuntimeCommandFixture("workspace-restart-", async ({ homeDir, projectRoot, setModelResponseFactory }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const writer = fixture.openStore();
        let writerClosed = false;
        const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
        try {
            writer.acquireSessionActivation({
                runwieldSessionId: fixture.session.runwieldSessionId,
                projectId: fixture.project.projectId,
                expectedGeneration: 0,
                ownerInstanceId: "stopped-container",
                ownerProcessKind: "tui",
                operationId: "interrupted-turn",
                phase: "preparing",
            });
            await appendTranscriptEntry(
                fixture.transcriptPath,
                "last-saved-message",
                "Saved before the process stopped.",
            );
            writer.close();
            writerClosed = true;
            const timeline = await service.timeline(fixture.session.runwieldSessionId, {
                projectId: fixture.project.projectId,
                latest: true,
            });
            assertEquals(timeline.state, "idle");
            assertEquals(timeline.generation, 1);
            assert(
                timeline.events.some((event) => JSON.stringify(event).includes("Saved before the process stopped.")),
            );
            setModelResponseFactory(fixture.recordedModelResponse("Continuing after restart."));
            const started = await service.startContinuation({
                projectId: fixture.project.projectId,
                runwieldSessionId: fixture.session.runwieldSessionId,
                expectedGeneration: timeline.generation,
                requestId: "continue-after-restart",
                text: "Continue from here.",
            });
            const completed = await waitForOperation(service, started.operationId);
            assertEquals(completed.status, "completed", JSON.stringify(completed));
            assert(fixture.modelRequests[0].messages.includes("Saved before the process stopped."));
        } finally {
            if (!writerClosed) writer.close();
            await service.runtime.closeAllSessionsWhenIdle();
            service.close();
            service.store.close();
            await fixture.cleanup();
        }
    });
});

test("Workspace receives the final stop from TUI and ACP turns after steering, without polling", async () => {
    for (const ownerProcessKind of ["tui", "acp"]) {
        await withRuntimeCommandFixture(
            `workspace-alert-${ownerProcessKind}-`,
            async ({ homeDir, projectRoot, setModelResponseFactories }) => {
                const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
                const runtimeStore = fixture.openStore();
                const runtime = createSessionRuntime({ sessionStore: runtimeStore, ownerProcessKind });
                const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                const notifications = [];
                service.subscribeNotifications((event) => notifications.push(event));
                let release = () => {};
                const held = new Promise((resolve) => (release = resolve));
                let modelStarted = false;
                let turn;
                try {
                    setModelResponseFactories([
                        async (context) => {
                            modelStarted = true;
                            await held;
                            return fixture.recordedModelResponse("First answer.")(context);
                        },
                        fixture.recordedModelResponse("Steering accepted."),
                    ]);
                    const adopted = runtime.adoptManagedSession({ session: fixture.session, generation: 0 });
                    turn = runtime.promptUserTurn(adopted.sessionId, {
                        initialRequest: "Start from the original surface.",
                    });
                    for (let index = 0; index < 400 && !modelStarted; index++) {
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    assert(modelStarted);
                    const live = await service.liveSession(
                        fixture.project.projectId,
                        fixture.session.runwieldSessionId,
                    );
                    assert(live.operation?.remote);
                    const steered = await service.steerOperation({
                        projectId: fixture.project.projectId,
                        operationId: live.operation.operationId,
                        requestId: "phone-direction",
                        text: "Continue from Workspace.",
                        images: [],
                    });
                    assertEquals(steered.queued, true);
                    release();
                    await turn;
                    const settled = await service.refreshOperation(live.operation.operationId);
                    assertEquals(settled.status, "completed");
                    assertEquals(service.remoteNotificationStreams.size, 0);
                    assertEquals(service.operations.get(live.operation.operationId)?.events.length, 0);
                    // No Session page or operation polling is involved in alert delivery.
                    for (let index = 0; index < 100 && notifications.length === 0; index++) {
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    assertEquals(notifications.filter((item) => item.event.reason === "agentStopped").length, 1);
                    assertEquals(notifications[0].event.notificationSurface, "workspace");
                    assertEquals(
                        notifications[0].url,
                        `/projects/${fixture.project.projectId}/sessions/${fixture.session.runwieldSessionId}`,
                    );
                } finally {
                    release();
                    await turn?.catch(() => {});
                    service.close();
                    await runtime.closeAllSessionsWhenIdle();
                    runtimeStore.close();
                    service.store.close();
                    await fixture.cleanup();
                }
            },
        );
    }
});

test("Workspace notification stream routes live events and closes when its device is revoked", async () => {
    const fixture = await makeManagedSessionFixture();
    const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    const connections = createOwnerConnectionRegistry();
    try {
        service.setOperation("notification-operation", {
            status: "running",
            projectId: fixture.project.projectId,
            runwieldSessionId: fixture.session.runwieldSessionId,
            events: [],
        });
        const response = ownerNotificationsStreamApi({
            state: {
                sessionContinuation: service,
                ownerDevice: { deviceId: "paired-browser" },
                ownerConnections: connections,
            },
        });
        const reader = response.body.getReader();
        assertEquals(new TextDecoder().decode((await reader.read()).value), ": connected\n\n");
        service.appendOperationEvent("notification-operation", {
            type: "attention_requested",
            reason: "agentStopped",
            notificationSurface: "tui",
            sessionName: "Terminal only",
        });
        service.appendOperationEvent("notification-operation", {
            type: "attention_requested",
            reason: "agentStopped",
            notificationSurface: "workspace",
            sessionName: "History",
            eventId: "saved:1",
        });
        service.appendOperationEvent("notification-operation", {
            type: "attention_requested",
            reason: "agentStopped",
            notificationSurface: "workspace",
            sessionName: "Live Workspace stop",
        });
        const frame = new TextDecoder().decode((await reader.read()).value);
        const notification = JSON.parse(frame.slice(6));
        assertEquals(notification.event.sessionName, "Live Workspace stop");
        assertEquals(
            notification.url,
            `/projects/${fixture.project.projectId}/sessions/${fixture.session.runwieldSessionId}`,
        );
        assertEquals(connections.closeDevice("paired-browser"), 1);
        assertEquals((await reader.read()).done, true);
        assertEquals(service.notificationListeners.size, 0);
    } finally {
        connections.closeAll();
        service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

test("Workspace rejects a retired Agent image model before accepting a new turn and accepts a supported continuation", async () => {
    await withRuntimeCommandFixture(
        "workspace-image-http-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            const state = { store: service.store, sessionContinuation: service };
            const params = {
                projectId: fixture.project.projectId,
                runwieldSessionId: fixture.session.runwieldSessionId,
            };
            const body = {
                requestId: "image-request",
                expectedGeneration: 0,
                text: "  inspect image  ",
                agentName: primaryAgentIds.IDEATOR,
                images: [{ base64: btoa("img"), mimeType: "image/png" }],
            };
            const request = () =>
                new Request("http://localhost/image", {
                    method: "POST",
                    body: JSON.stringify(body),
                    headers: { "content-type": "application/json" },
                });
            try {
                setModelResponseFactory(fixture.recordedModelResponse("Ready for images."));
                const initial = await service.createSession({
                    projectId: params.projectId,
                    requestId: "initial-text",
                    text: "Start a conversation.",
                    agentName: primaryAgentIds.IDEATOR,
                });
                const completed = await waitForOperation(service, initial.operationId);
                assertEquals(completed.status, "completed");
                params.runwieldSessionId = completed.runwieldSessionId;
                body.expectedGeneration = completed.generation;
                const saved = service.store.getSessionById(params.runwieldSessionId);
                await assertRejects(
                    () =>
                        service.configureSession({
                            projectId: params.projectId,
                            runwieldSessionId: params.runwieldSessionId,
                            expectedGeneration: body.expectedGeneration,
                            model: "gemini-3.8-flash",
                            provider: "agy-cli",
                        }),
                    Error,
                );
                const beforeRejection = await readTranscriptEvidence(saved.transcriptPath);
                await setCustomSetting(
                    "agents",
                    { [primaryAgentIds.IDEATOR]: { model: "agy-cli/gemini-3.8-flash" } },
                    "project",
                    projectRoot,
                );
                const response = await ownerSessionCreateApi({ state, params, req: request() });
                assertEquals(response.status, 422, await response.clone().text());
                assertEquals(await response.json(), {
                    error: "Antigravity (agy-cli) was removed. Choose a supported model.",
                });
                assertEquals(await readTranscriptEvidence(saved.transcriptPath), beforeRejection);
                assertEquals(
                    service.store.inspectSessionActivation(params.runwieldSessionId).generation.generation,
                    body.expectedGeneration,
                );
                assertEquals(service.operations.size, 1);
                assertEquals(service.createRequests.size, 1);
                await setCustomSetting(
                    "agents",
                    { [primaryAgentIds.IDEATOR]: { model: "runtime-command-fixture/fixture-model" } },
                    "project",
                    projectRoot,
                );
                await service.configureSession({
                    projectId: params.projectId,
                    runwieldSessionId: params.runwieldSessionId,
                    expectedGeneration: body.expectedGeneration,
                    model: "fixture-model",
                    provider: "runtime-command-fixture",
                });
                body.expectedGeneration = service.store.inspectSessionActivation(
                    params.runwieldSessionId,
                ).generation.generation;
                setModelResponseFactory(fixture.recordedModelResponse("Image received."));
                const accepted = await ownerSessionContinuationStartApi({ state, params, req: request() });
                assertEquals(accepted.status, 202, await accepted.clone().text());
                const operation = await accepted.json();
                const replay = await ownerSessionContinuationStartApi({ state, params, req: request() });
                assertEquals((await replay.json()).operationId, operation.operationId);
                assertEquals((await waitForOperation(service, operation.operationId)).status, "completed");
                assertEquals(fixture.modelRequests.length, 2);
            } finally {
                await service.runtime.closeAllSessionsWhenIdle();
                service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("sidebar expansion reads only five unseen matching Session names plus lookahead", async () => {
    const fixture = await makeManagedSessionFixture();
    const store = fixture.openStore();
    const service = new WorkspaceSessionContinuationService({ store });
    const ids = new Map();
    const readFile = fs.readFile;
    try {
        for (let i = 1; i <= 20; i++) {
            const timestamp = `2026-09-${String(i).padStart(2, "0")}T00:00:00.000Z`;
            const transcriptPath = `${fixture.sessionDir}/${timestamp.replace(/[:.]/g, "-")}_expand-${i}.jsonl`;
            const entries = [
                { type: "session", id: `expand-${i}`, cwd: fixture.projectRoot, timestamp },
                {
                    type: "session_info",
                    id: `name-${i}`,
                    name: `Recent ${i}`,
                },
            ];
            await fsWriteFile(transcriptPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
            const session = await store.ensureSessionCatalogRecord({
                projectId: fixture.project.projectId,
                piSessionId: `expand-${i}`,
                transcriptPath,
                transcriptCwd: fixture.projectRoot,
                source: "catalog",
            });
            ids.set(i, session.runwieldSessionId);
            if (i === 15) {
                const segmentId = store.getCurrentSessionSegment(session.runwieldSessionId).segmentId;
                await fsWriteFile(
                    transcriptPath,
                    JSON.stringify({
                        type: "custom",
                        id: "association",
                        customType: "runwield.plan_association",
                        data: {
                            planId: "nested-plan",
                            planName: "Nested",
                            purpose: "planning",
                            segmentId,
                            segmentKind: "session",
                            recordedAt: timestamp,
                        },
                    }) + "\n",
                    { flag: "a" },
                );
                let proof = store.acquireSessionActivation({
                    runwieldSessionId: session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    ownerInstanceId: "test",
                    ownerProcessKind: "test",
                    expectedGeneration: null,
                    phase: "bootstrap",
                });
                store.stagePlanAssociation(proof, {
                    planId: "nested-plan",
                    planName: "Nested",
                    purpose: "planning",
                    segmentId,
                    segmentKind: "session",
                    recordedAt: timestamp,
                });
                proof = store.changeSessionActivationPhase(proof, "checkpointing");
                store.publishGenerationAndRelease(proof, {
                    generation: 0,
                    currentSegmentId: segmentId,
                    ...(await readTranscriptEvidence(transcriptPath)),
                });
            }
        }
        const reads = [];
        fs.readFile = (path, options) => {
            if (String(path).endsWith(".jsonl")) reads.push(String(path));
            return readFile(path, options);
        };
        const query = new URLSearchParams({
            pageSize: "5",
            includeTotal: "false",
            excludeAssociated: "true",
            nestedPlan: "nested-plan",
        });
        for (let i = 16; i <= 20; i++) query.append("excludeSession", ids.get(i));
        const response = await ownerProjectSessionsApi({
            params: { projectId: fixture.project.projectId },
            url: new URL(`http://workspace.local/sessions?${query}`),
            state: { store, sessionContinuation: service },
        });
        assertEquals(response.status, 200);
        const result = await response.json();
        assertEquals(
            result.sessions.map((session) => session.displayName),
            ["Recent 14", "Recent 13", "Recent 12", "Recent 11", "Recent 10"],
        );
        assertEquals(result.hasNext, true);
        assertEquals(result.total, null);
        assertEquals(reads.length, 6);
        assertEquals(
            reads.some((path) => path.endsWith("expand-15.jsonl")),
            false,
        );
        for (const suffix of [
            "excludeAssociated=true&pageSize=20",
            "excludeAssociated=true&nestedPlan=another-plan&pageSize=20",
        ]) {
            const expanded = await ownerProjectSessionsApi({
                params: { projectId: fixture.project.projectId },
                url: new URL(`http://workspace.local/sessions?${suffix}`),
                state: { store, sessionContinuation: service },
            });
            const body = await expanded.json();
            assert(body.sessions.some((session) => session.runwieldSessionId === ids.get(15)));
        }
        const filtered = await ownerProjectSessionsApi({
            params: { projectId: fixture.project.projectId },
            url: new URL("http://workspace.local/sessions?plan=nested-plan&page=0&pageSize=1"),
            state: { store, sessionContinuation: service },
        });
        const filteredBody = await filtered.json();
        assertEquals(
            filteredBody.sessions.map((session) => session.runwieldSessionId),
            [ids.get(15)],
        );
        assertEquals(filteredBody.total, 1);
    } finally {
        fs.readFile = readFile;
        service.close();
        store.close();
        await fixture.cleanup();
    }
});

function archiveRouteContext(service, fixture, body = {}, projectId = fixture.project.projectId) {
    return {
        req: new Request("http://localhost/archive", { method: "POST", body: JSON.stringify(body) }),
        params: { projectId, runwieldSessionId: fixture.session.runwieldSessionId },
        state: { store: service.store, sessionContinuation: service },
    };
}

test("Workspace archive API persists across restart and filters before pagination", async () => {
    const fixture = await makeManagedSessionFixture();
    let service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    try {
        const lock = openNativeFileLock(lockPath(fixture.sessionDir, fixture.session.runwieldSessionId));
        try {
            lock.lockSync(true);
            assertEquals((await ownerSessionArchiveApi(archiveRouteContext(service, fixture))).status, 409);
            assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
        } finally {
            lock.unlockSync();
            lock.close();
        }
        const originalSegments = service.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
        const originalGeneration = service.store.inspectSessionActivation(fixture.session.runwieldSessionId).generation;
        const archivedIds = [fixture.session.runwieldSessionId];
        for (let index = 0; index < 3; index++) {
            const transcriptPath = `${fixture.sessionDir}/2026-01-0${index + 2}T00-00-00-000Z_archive-${index}.jsonl`;
            await fsWriteFile(
                transcriptPath,
                JSON.stringify({
                    type: "session",
                    id: `archive-${index}`,
                    cwd: fixture.projectRoot,
                    timestamp: `2026-01-0${index + 2}T00:00:00.000Z`,
                    name: `Session ${index}`,
                }) + "\n",
            );
            const session = await service.store.ensureSessionCatalogRecord({
                projectId: fixture.project.projectId,
                piSessionId: `archive-${index}`,
                transcriptPath,
                transcriptCwd: fixture.projectRoot,
            });
            if (index < 2) {
                await service.archiveSession({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: session.runwieldSessionId,
                });
                archivedIds.push(session.runwieldSessionId);
            }
        }
        const response = await ownerSessionArchiveApi(archiveRouteContext(service, fixture));
        assertEquals(response.status, 200);
        const archivedAt = (await response.json()).archivedAt;
        assert(archivedAt);
        service.close();
        service.store.close();
        service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
        assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, archivedAt);
        for (const includeTotal of [true, false]) {
            const seen = [];
            for (let page = 0; page < 3; page++) {
                const result = await ownerProjectSessionsApi({
                    ...archiveRouteContext(service, fixture),
                    url: new URL(
                        `http://localhost/sessions?archiveState=archived&page=${page}&pageSize=1&includeTotal=${includeTotal}`,
                    ),
                });
                assertEquals(result.status, 200);
                const body = await result.json();
                assertEquals(body.total, includeTotal ? 3 : null);
                assertEquals(body.hasNext, page < 2);
                assertEquals(body.sessions.length, 1);
                assert(body.sessions[0].archivedAt);
                seen.push(body.sessions[0].runwieldSessionId);
            }
            assertEquals(seen.sort(), [...archivedIds].sort());
        }
        assertEquals((await service.listSessions(fixture.project.projectId)).total, 1);
        assertEquals((await service.listSessions(fixture.project.projectId, { archiveState: "all" })).total, 4);
        assertEquals(
            (
                await ownerProjectSessionsApi({
                    ...archiveRouteContext(service, fixture),
                    url: new URL("http://localhost/sessions?archiveState=invalid"),
                })
            ).status,
            400,
        );
        assertEquals((await ownerSessionUnarchiveApi(archiveRouteContext(service, fixture))).status, 200);
        service.close();
        service.store.close();
        service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
        assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
        assertEquals((await service.listSessions(fixture.project.projectId)).total, 2);
        assertEquals(service.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId), originalSegments);
        assertEquals(
            service.store.inspectSessionActivation(fixture.session.runwieldSessionId).generation,
            originalGeneration,
        );
    } finally {
        service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

test("Workspace archive rejects foreign and inactive Projects before stopping work", async () => {
    const fixture = await makeManagedSessionFixture();
    const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    let proof;
    try {
        proof = fixture.store.acquireSessionActivation({
            projectId: fixture.project.projectId,
            runwieldSessionId: fixture.session.runwieldSessionId,
            expectedGeneration: 0,
            operationId: "inaccessible-owner",
            ownerInstanceId: "test-owner",
            ownerProcessKind: "test",
        });
        const foreignRoot = `${fixture.projectRoot}/foreign`;
        await fsMkdir(foreignRoot);
        const foreign = service.store.projects.register({ root: foreignRoot });
        for (const projectId of [foreign.projectId, "missing-project"]) {
            assertEquals(
                (await ownerSessionArchiveApi(archiveRouteContext(service, fixture, { confirmed: true }, projectId)))
                    .status,
                409,
            );
            assertEquals(
                (await ownerSessionUnarchiveApi(archiveRouteContext(service, fixture, {}, projectId))).status,
                409,
            );
        }
        service.store.projects.setStatus(fixture.project.projectId, "inactive");
        assertEquals(
            (await ownerSessionArchiveApi(archiveRouteContext(service, fixture, { confirmed: true }))).status,
            409,
        );
        assertEquals(
            fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation.state,
            "active",
        );
        assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
        service.store.projects.setStatus(fixture.project.projectId, "active");
        // A confirmed stop cannot reach this owner. The archive must not change.
        assertEquals(
            (await ownerSessionArchiveApi(archiveRouteContext(service, fixture, { confirmed: true }))).status,
            409,
        );
        assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
    } finally {
        if (proof) fixture.store.releaseUnchangedActivation(proof);
        service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

test("Workspace busy archive requires boolean confirmation and waits for settlement", async () => {
    await withRuntimeCommandFixture(
        "workspace-archive-busy-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            let release = () => {};
            const held = new Promise((resolve) => {
                release = resolve;
            });
            let started = false;
            let cancelCount = 0;
            const cancelSession = service.runtime.cancelSession.bind(service.runtime);
            service.runtime.cancelSession = async (sessionId) => {
                cancelCount += 1;
                return await cancelSession(sessionId);
            };
            try {
                setModelResponseFactory(async (context) => {
                    started = true;
                    await held;
                    return fixture.recordedModelResponse("Stopped work.")(context);
                });
                const operation = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    expectedGeneration: 0,
                    requestId: "archive-busy",
                    text: "Work until stopped.",
                });
                for (let index = 0; index < 400 && !started; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(started);
                for (const body of [{}, { confirmed: false }, { confirmed: "true" }, { confirmed: 1 }]) {
                    assertEquals(
                        (await ownerSessionArchiveApi(archiveRouteContext(service, fixture, body))).status,
                        409,
                    );
                    assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
                    assertEquals(
                        service.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation.state,
                        "active",
                    );
                    assertEquals(service.getOperation(operation.operationId).status, "running");
                    assertEquals(cancelCount, 0);
                }
                const pending = ownerSessionArchiveApi(archiveRouteContext(service, fixture, { confirmed: true }));
                await new Promise((resolve) => setTimeout(resolve, 50));
                assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
                release();
                assertEquals((await pending).status, 200);
                assert(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt);
                assertEquals(
                    service.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation.state,
                    "idle",
                );
                assertEquals((await service.listSessions(fixture.project.projectId)).total, 0);
            } finally {
                release();
                await service.runtime.closeAllSessionsWhenIdle();
                service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace archive stops a remote surface through the live connection", async () => {
    await withRuntimeCommandFixture(
        "workspace-archive-remote-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const owner = fixture.openRuntime("tui", "archive-remote-owner");
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            let release = () => {};
            const held = new Promise((resolve) => {
                release = resolve;
            });
            let started = false;
            let canceled = false;
            try {
                setModelResponseFactory(async (context, options) => {
                    started = true;
                    options.signal.addEventListener(
                        "abort",
                        () => {
                            canceled = true;
                        },
                        { once: true },
                    );
                    await held;
                    return fixture.recordedModelResponse("Remote work.")(context);
                });
                const turn = owner.runtime.promptUserTurn(owner.adoptedSessionId, {
                    initialRequest: "Start remote work.",
                });
                for (let index = 0; index < 400 && !started; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(started);
                assertEquals((await ownerSessionArchiveApi(archiveRouteContext(service, fixture))).status, 409);
                assertEquals(service.operations.size, 0);
                const pending = ownerSessionArchiveApi(archiveRouteContext(service, fixture, { confirmed: true }));
                for (let index = 0; index < 400 && !canceled; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(canceled, "The remote provider must receive cancellation before its held response is released.");
                assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
                release();
                assertEquals((await pending).status, 200);
                await turn;
                assert(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt);
                assertEquals(
                    service.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation.state,
                    "idle",
                );
            } finally {
                release();
                await owner.close();
                service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

for (const boundary of ["snapshot", "cancel"]) {
    for (const settlement of [
        "idle",
        "checkpointing",
        "active",
        "uncertain",
        "replacement",
        "replaced-after-checkpoint",
    ]) {
        test(`Workspace confirmed archive reconciles ${settlement} after remote ${boundary} disappears`, async () => {
            await withProcessGlobalTestLock(async () => {
                const fixture = await makeManagedSessionFixture();
                const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                const entered = Promise.withResolvers();
                const reply = Promise.withResolvers();
                const operationId = crypto.randomUUID();
                const key = createHash("sha256")
                    .update(`${getHomeDir()}:${fixture.session.runwieldSessionId}:${operationId}`)
                    .digest("hex")
                    .slice(0, 40);
                const path =
                    process.platform === "win32" ? `\\\\.\\pipe\\runwield-${key}` : `/tmp/runwield-${key}.sock`;
                // Gate the external owner's real transport while the real Session store changes authority.
                const http = createHttpServer(async (request, response) => {
                    response.setHeader("content-type", "application/json");
                    if (boundary === "cancel" && request.method === "GET") {
                        response.end(
                            JSON.stringify({ operationId, events: [], queuedMessages: [], interaction: null }),
                        );
                        return;
                    }
                    entered.resolve();
                    await reply.promise;
                    response.statusCode = 409;
                    response.end(JSON.stringify({ error: "The turn has finished." }));
                });
                const socket = createSocketServer((connection) => http.emit("connection", connection));
                let proof = fixture.store.acquireSessionActivation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    ownerInstanceId: "archive-race-owner",
                    ownerProcessKind: "tui",
                    operationId,
                    expectedGeneration: 0,
                    phase: "turning",
                });
                let held = true;
                let clock;
                try {
                    await new Promise((resolve, reject) => {
                        socket.once("error", reject);
                        socket.listen(path, resolve);
                    });
                    const pending = ownerSessionArchiveApi(archiveRouteContext(service, fixture, { confirmed: true }));
                    await entered.promise;
                    assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
                    if (settlement === "idle") {
                        fixture.store.releaseUnchangedActivation(proof);
                        held = false;
                    } else if (settlement === "checkpointing" || settlement === "replaced-after-checkpoint") {
                        proof = fixture.store.changeSessionActivationPhase(proof, "checkpointing");
                        // The clock boundary exposes the existing settlement wait without a wall-clock race.
                        clock = installClock({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
                    } else if (settlement === "uncertain") {
                        fixture.store.markSessionUncertain(proof, { reason: "Uncertain external completion" });
                        held = false;
                    } else if (settlement === "replacement") {
                        fixture.store.releaseUnchangedActivation(proof);
                        proof = fixture.store.acquireSessionActivation({
                            projectId: fixture.project.projectId,
                            runwieldSessionId: fixture.session.runwieldSessionId,
                            ownerInstanceId: "replacement-owner",
                            ownerProcessKind: "tui",
                            operationId: "replacement-operation",
                            expectedGeneration: 0,
                            phase: "checkpointing",
                        });
                    }
                    let responded = false;
                    pending.then(() => {
                        responded = true;
                    });
                    reply.resolve();
                    if (clock) {
                        const deadline = Date.now() + 3000;
                        while (!responded && clock.countTimers() === 0 && Date.now() < deadline) await nextEventLoop();
                        assert(
                            !responded && clock.countTimers() > 0,
                            "Archive must wait for proven checkpoint settlement.",
                        );
                        assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
                        fixture.store.releaseUnchangedActivation(proof);
                        held = false;
                        if (settlement === "replaced-after-checkpoint") {
                            const replacement = fixture.store.acquireSessionActivation({
                                projectId: fixture.project.projectId,
                                runwieldSessionId: fixture.session.runwieldSessionId,
                                ownerInstanceId: "replacement-owner",
                                ownerProcessKind: "tui",
                                expectedGeneration: 0,
                            });
                            fixture.store.releaseUnchangedActivation(replacement);
                        }
                        await clock.tickAsync(25);
                    }
                    const response = await pending;
                    const success = settlement === "idle" || settlement === "checkpointing";
                    assertEquals(response.status, success ? 200 : 409, await response.clone().text());
                    assertEquals(
                        Boolean(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt),
                        success,
                    );
                    if (!success) {
                        const activation = service.store.inspectSessionActivation(
                            fixture.session.runwieldSessionId,
                        ).activation;
                        assertEquals(
                            activation.state,
                            settlement === "uncertain"
                                ? "uncertain"
                                : settlement === "replaced-after-checkpoint"
                                  ? "idle"
                                  : "active",
                        );
                        if (settlement === "replacement") assertEquals(activation.operationId, "replacement-operation");
                    }
                } finally {
                    reply.resolve();
                    clock?.uninstall();
                    if (held) fixture.store.releaseUnchangedActivation(proof);
                    await new Promise((resolve) => socket.close(resolve));
                    service.close();
                    service.store.close();
                    await fixture.cleanup();
                }
            });
        });
    }
}

test("Workspace Plan-filtered Session API explicitly includes archived associations", async () => {
    const fixture = await makeManagedSessionFixture();
    const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    try {
        const segmentId = fixture.store.getCurrentSessionSegment(fixture.session.runwieldSessionId).segmentId;
        let proof = fixture.store.acquireSessionActivation({
            projectId: fixture.project.projectId,
            runwieldSessionId: fixture.session.runwieldSessionId,
            expectedGeneration: 0,
            operationId: "archive-association",
            ownerInstanceId: "test-owner",
            ownerProcessKind: "test",
        });
        fixture.store.stagePlanAssociation(proof, {
            planId: "archived-plan",
            planName: "Archived Plan",
            purpose: "planning",
            segmentId,
            segmentKind: "session",
            recordedAt: "2026-01-01T00:00:00.000Z",
        });
        proof = fixture.store.changeSessionActivationPhase(proof, "hydrated");
        proof = fixture.store.changeSessionActivationPhase(proof, "checkpointing");
        fixture.store.publishGenerationAndRelease(proof, {
            generation: 1,
            currentSegmentId: segmentId,
            ...(await readTranscriptEvidence(fixture.transcriptPath)),
        });
        assertEquals((await ownerSessionArchiveApi(archiveRouteContext(service, fixture))).status, 200);
        for (const includeTotal of [true, false]) {
            const response = await ownerProjectSessionsApi({
                ...archiveRouteContext(service, fixture),
                url: new URL(`http://localhost/sessions?plan=archived-plan&includeTotal=${includeTotal}`),
            });
            assertEquals(response.status, 200);
            const body = await response.json();
            assertEquals(body.sessions.length, 1);
            assertEquals(body.sessions[0].runwieldSessionId, fixture.session.runwieldSessionId);
            assert(body.sessions[0].archivedAt);
        }
        assertEquals((await service.listSessions(fixture.project.projectId)).sessions, []);
        assertEquals(
            await associatedPlanSession(service.store, fixture.project.projectId, "archived-plan"),
            fixture.session.runwieldSessionId,
        );
    } finally {
        service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

test("Workspace Session options honor and refresh merged mascot visibility", async () => {
    await withRuntimeCommandFixture(
        "workspace-mascot-options-",
        async ({ alternateRoot, homeDir, projectRoot, settingsPath }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const store = fixture.openStore();
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                assertEquals((await service.listSessionOptions(fixture.project.projectId)).mascot, true);
                await setCustomSetting("mascot", false, "global", projectRoot);
                assertEquals((await service.listSessionOptions(fixture.project.projectId)).mascot, false);
                await setCustomSetting("mascot", true, "project", projectRoot);
                assertEquals((await service.listSessionOptions(fixture.project.projectId)).mascot, true);
                await setCustomSetting("mascot", true, "global", projectRoot);
                assertEquals(isMascotEnabled(projectRoot), true);
                assertEquals(isMascotEnabled(alternateRoot), true);
                const projectSettingsPath = `${projectRoot}/.wld/settings.json`;
                const settings = JSON.parse(await fsReadFile(projectSettingsPath, "utf8"));
                await fsWriteFile(projectSettingsPath, JSON.stringify({ ...settings, mascot: false }));
                const personalSettings = JSON.parse(await fsReadFile(settingsPath, "utf8"));
                await fsWriteFile(settingsPath, JSON.stringify({ ...personalSettings, mascot: false }));
                assertEquals(isMascotEnabled(projectRoot), true);
                assertEquals(isMascotEnabled(alternateRoot), true);
                assertEquals((await service.listSessionOptions(fixture.project.projectId)).mascot, false);
                assertEquals(isMascotEnabled(alternateRoot), false);
            } finally {
                service.close();
                store.close();
            }
        },
    );
});
