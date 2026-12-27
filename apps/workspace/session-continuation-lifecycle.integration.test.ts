import { ownerSessionUnarchiveApi } from "./routes/owner-session-api.ts";
import { ownerSessionCreateApi } from "./routes/owner-session-api.ts";
import { ownerSessionArchiveApi } from "./routes/owner-session-api.ts";
import { ownerNotificationsStreamApi } from "./routes/owner-session-api.ts";
import { findAssociatedPlanSessions } from "./server/owner-plan-progress.ts";
import { createOwnerConnectionRegistry } from "./server/owner-connections.ts";
// @ts-nocheck: Owner-service result records have implicit types.
// @ts-nocheck: Owner-service result records have implicit types.
import { collectProcessOutput } from "../../test-support/subprocess-output.ts";
import { bunEvalArgs } from "../../test-support/runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import fs from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../test-support/assertions.ts";
import { ownerProjectSessionsApi, ownerSessionContinuationStartApi } from "./routes/owner-session-api.ts";
import { agentRegistry } from "@runwield/agents";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { isMascotEnabled, setCustomSetting } from "@runwield/pi-ai/settings";
import {
    makeManagedSessionFixture,
    type ManagedSessionFixture,
} from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";

import {
    type WorkspaceAttentionNotification,
    WorkspaceSessionContinuationService,
} from "./server/session-continuation.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

async function waitForOperation(service, operationId) {
    for (let index = 0; index < 400; index++) {
        const operation = service.getOperation(operationId);
        if (operation.status !== "running" && operation.status !== "accepted") return operation;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return service.getOperation(operationId);
}

async function waitForRunningOperation(
    service: WorkspaceSessionContinuationService,
    operationId: string,
    ready: (operation: ReturnType<WorkspaceSessionContinuationService["getOperation"]>) => boolean,
) {
    for (let attempt = 0; attempt < 400; attempt++) {
        const operation = service.getOperation(operationId);
        assertEquals(operation.status, "running", JSON.stringify(operation));
        if (ready(operation)) return operation;
        await Bun.sleep(10);
    }
    throw new Error(`Operation ${operationId} was not ready: ${JSON.stringify(service.getOperation(operationId))}`);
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
            const held = Promise.withResolvers<void>();
            const requestedThinking: (string | undefined)[] = [];
            const imageRequests: string[] = [];
            try {
                setModelResponseFactory(async (context, options) => {
                    requestedThinking.push(options?.reasoning);
                    imageRequests.push(JSON.stringify(context.messages));
                    await held.promise;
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
                const operation = await waitForRunningOperation(service, started.operationId, (current) =>
                    Boolean(current.runwieldSessionId && current.selection && requestedThinking.length),
                );
                assert(operation.runwieldSessionId);
                assertEquals(operation.sessionInfo.activeAgent, primaryAgentIds.IDEATOR);
                assertEquals(operation.sessionInfo.activeModel.provider, "runtime-command-fixture");
                assertEquals(operation.sessionInfo.activeModel.model, "fixture-model");
                assertEquals(operation.sessionInfo.thinkingLevel, "low");
                const observer = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                try {
                    const runwieldSessionId = operation.runwieldSessionId;
                    const projectId = fixture.project.projectId;
                    const list = await observer.listSessions(projectId);
                    assert(list.sessions.some((session) => session.runwieldSessionId === runwieldSessionId));
                    const history = await observer.timeline(runwieldSessionId, { projectId });
                    assert(JSON.stringify(history.events).includes("Start here."));
                    assert(!JSON.stringify(history.events).includes("Your new Session is ready."));
                    const { targets } = await observer.discoverSessionOperations(projectId, runwieldSessionId);
                    assertEquals(targets, [operation.selection]);
                    const attached = await observer.attachSessionOperation(projectId, runwieldSessionId, targets[0]);
                    assertEquals(attached.remote, true);
                    assertEquals(attached.status, "running");
                    assertEquals(attached.sessionInfo.activeAgent, primaryAgentIds.IDEATOR);
                    assertEquals(attached.sessionInfo.activeModel, operation.sessionInfo.activeModel);
                    assertEquals(attached.sessionInfo.thinkingLevel, "low");
                    assertEquals(attached.sessionInfo.planAssociations, []);
                    const local = await service.attachSessionOperation(projectId, runwieldSessionId, targets[0]);
                    assertEquals(local.operationId, started.operationId);
                } finally {
                    await observer.close();
                    observer.store.close();
                }
                held.resolve();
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
                held.resolve();
                await service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace opens an interrupted Session directly from its saved conversation", async () => {
    await withRuntimeCommandFixture("workspace-restart-", async ({ homeDir, projectRoot, setModelResponseFactory }) => {
        const fixture = await makeManagedSessionFixture({
            home: homeDir,
            projectRoot,
            assistantMessages: ["Saved before the process stopped."],
        });
        const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
        const identity = {
            projectId: fixture.project.projectId,
            runwieldSessionId: fixture.session.runwieldSessionId,
        };
        const storeUrl = new URL("../../packages/owner-coordination/index.ts", import.meta.url).href;
        const runtimeUrl = import.meta.resolve("@runwield/session-runtime/services");
        const code = `
            import { openOwnerCoordinationStore } from ${JSON.stringify(storeUrl)};
            import { createInteractiveSessionRuntime } from ${JSON.stringify(runtimeUrl)};
            const store = openOwnerCoordinationStore(${JSON.stringify({
                dbPath: fixture.dbPath,
                sessionBaseDir: fixture.sessionBaseDir,
            })});
            const runtime = createInteractiveSessionRuntime({ sessionStore: store, ownerProcessKind: "tui" });
            const opened = await runtime.resumeSession(${JSON.stringify({
                cwd: projectRoot,
                sessionId: identity.runwieldSessionId,
            })});
            if (!opened) throw new Error("The saved Session did not open.");
            runtime.setInteractionAdapter(opened.sessionId, {
                supportsInteraction: () => true,
                requestInteraction: () => process.exit(23),
            });
            await runtime.requestInteraction(opened.sessionId, { type: "text", prompt: "An interrupted question" });
        `;
        const child = spawnNativeProcess(process.execPath, {
            args: bunEvalArgs(code),
            cwd: projectRoot,
            stdout: "piped",
            stderr: "piped",
            stdin: "null",
        });
        try {
            const output = await collectProcessOutput(child);
            assertEquals(output.code, 23, new TextDecoder().decode(output.stderr));
            const timeline = await service.timeline(identity.runwieldSessionId, {
                projectId: identity.projectId,
                latest: true,
            });
            assert(timeline.ok, JSON.stringify(timeline));
            assert(
                timeline.events.some((event) => JSON.stringify(event).includes("Saved before the process stopped.")),
            );
            assertEquals(
                (await service.discoverSessionOperations(identity.projectId, identity.runwieldSessionId)).targets,
                [],
            );
            setModelResponseFactory(fixture.recordedModelResponse("Continuing after restart."));
            const started = await service.startContinuation({
                ...identity,
                requestId: "continue-after-restart",
                text: "Continue from here.",
            });
            const completed = await waitForOperation(service, started.operationId);
            assertEquals(completed.status, "completed", JSON.stringify(completed));
            assert(fixture.modelRequests[0].messages.includes("Saved before the process stopped."));
        } finally {
            await service.close();
            service.store.close();
            await fixture.cleanup();
        }
    });
});

test("Workspace receives the final stop from TUI and ACP turns after steering, without polling", async () => {
    for (const ownerProcessKind of ["tui", "acp"] as const) {
        await withRuntimeCommandFixture(
            `workspace-alert-${ownerProcessKind}-`,
            async ({ homeDir, projectRoot, setModelResponseFactories }) => {
                const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
                const owner = fixture.openRuntime(ownerProcessKind, `alert-${ownerProcessKind}`);
                const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                const notifications: WorkspaceAttentionNotification[] = [];
                const unsubscribeNotifications = service.subscribeNotifications((event) => notifications.push(event));
                const held = Promise.withResolvers<void>();
                const modelStarted = Promise.withResolvers<void>();
                const settled = Promise.withResolvers<string>();
                let unsubscribeOperation = () => {};
                let turn;
                try {
                    setModelResponseFactories([
                        async (context) => {
                            modelStarted.resolve();
                            await held.promise;
                            return fixture.recordedModelResponse("First answer.")(context);
                        },
                        fixture.recordedModelResponse("Steering accepted."),
                    ]);
                    turn = owner.runtime.promptUserTurn(owner.adoptedSessionId, {
                        initialRequest: "Start from the original surface.",
                    });
                    await workspaceDeadline(modelStarted.promise, "The original turn did not reach its model.");
                    const { projectId } = fixture.project;
                    const { runwieldSessionId } = fixture.session;
                    const { targets } = await service.discoverSessionOperations(projectId, runwieldSessionId);
                    assertEquals(targets.length, 1);
                    const [selection] = targets;
                    const operation = await service.attachSessionOperation(projectId, runwieldSessionId, selection);
                    assertEquals(operation.remote, true);
                    assertEquals(operation.selection, selection);
                    unsubscribeOperation = service.subscribeOperationChanges(operation.operationId, (status) => {
                        if (status !== "running") settled.resolve(status);
                    });
                    const steered = await service.steerOperation({
                        projectId,
                        operationId: operation.operationId,
                        selection,
                        requestId: "phone-direction",
                        text: "Continue from Workspace.",
                        images: [],
                    });
                    assertEquals(steered.queued, true);
                    held.resolve();
                    assertEquals((await turn).ok, true);
                    assertEquals(
                        await workspaceDeadline(settled.promise, "The attached turn did not settle."),
                        "completed",
                    );
                    const stops = notifications.filter((item) => item.event.reason === "agentStopped");
                    assertEquals(stops.length, 1);
                    assertEquals(stops[0].event.notificationSurface, "workspace");
                    assertEquals(stops[0].url, `/projects/${projectId}/sessions/${runwieldSessionId}`);
                    assertEquals(fixture.modelRequests.length, 2);
                    assert(fixture.modelRequests[1].messages.includes("Continue from Workspace."));
                } finally {
                    held.resolve();
                    unsubscribeOperation();
                    unsubscribeNotifications();
                    await turn?.catch(() => {});
                    await service.close();
                    await owner.close();
                    service.store.close();
                    await fixture.cleanup();
                }
            },
        );
    }
});

async function workspaceDeadline<Value>(work: Promise<Value>, message: string) {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            work,
            new Promise<never>((_resolve, reject) => {
                timeout = setTimeout(() => reject(new Error(message)), 4000);
            }),
        ]);
    } finally {
        clearTimeout(timeout);
    }
}

test("Workspace notification stream routes live events and closes when its device is revoked", async () => {
    await withRuntimeCommandFixture(
        "workspace-device-notifications-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            const connections = createOwnerConnectionRegistry();
            const started = Promise.withResolvers<void>();
            const held = Promise.withResolvers<void>();
            try {
                setModelResponseFactory(async (context) => {
                    started.resolve();
                    await held.promise;
                    return fixture.recordedModelResponse("The Workspace reply is ready.")(context);
                });
                const { projectId } = fixture.project;
                const { runwieldSessionId } = fixture.session;
                const response = ownerNotificationsStreamApi({
                    state: {
                        sessionContinuation: service,
                        ownerDevice: { deviceId: "paired-browser" },
                        ownerConnections: connections,
                    },
                });
                assert(response.body);
                const reader = response.body.getReader();
                const decoder = new TextDecoder();
                assertEquals(decoder.decode((await reader.read()).value), ": connected\n\n");
                const { operationId } = await service.startContinuation({
                    projectId,
                    runwieldSessionId,
                    requestId: "device-alert",
                    text: "Let me know when you stop.",
                });
                await workspaceDeadline(started.promise, "The model did not start.");
                service.appendOperationEvent(operationId, {
                    type: "attention_requested",
                    reason: "agentStopped",
                    notificationSurface: "tui",
                    sessionName: "Terminal only",
                });
                service.appendOperationEvent(operationId, {
                    type: "attention_requested",
                    reason: "agentStopped",
                    notificationSurface: "workspace",
                    sessionName: "History",
                    eventId: "saved:1",
                });
                held.resolve();
                const frame = decoder.decode((await workspaceDeadline(reader.read(), "No live alert arrived.")).value);
                const notification = JSON.parse(frame.slice(6));
                assertEquals(notification.event.reason, "agentStopped");
                assertEquals(notification.event.notificationSurface, "workspace");
                assertEquals(notification.event.eventId, undefined);
                assertEquals(notification.url, `/projects/${projectId}/sessions/${runwieldSessionId}`);
                assertEquals((await waitForOperation(service, operationId)).status, "completed");
                assertEquals(connections.closeDevice("paired-browser"), 1);
                assertEquals((await reader.read()).done, true);
            } finally {
                held.resolve();
                connections.closeAll();
                await service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace rejects a retired Agent image model before accepting a new turn and accepts a supported continuation", async () => {
    await withRuntimeCommandFixture(
        "workspace-image-http-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            const state = { store: service.store, sessionContinuation: service };
            const { projectId } = fixture.project;
            const params = { projectId, runwieldSessionId: fixture.session.runwieldSessionId };
            const imageData =
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
            const body = {
                requestId: "image-request",
                text: "  inspect image  ",
                agentName: primaryAgentIds.IDEATOR,
                images: [{ base64: imageData, mimeType: "image/png" }],
            };
            const request = (input: typeof body & { model?: string; provider?: string } = body) =>
                new Request("http://localhost/image", {
                    method: "POST",
                    body: JSON.stringify(input),
                    headers: { "content-type": "application/json" },
                });
            try {
                const before = await service.listSessions(projectId, { includeEmpty: true });
                const beforeRejection = await fsReadFile(fixture.transcriptPath, "utf8");
                await setCustomSetting(
                    "agents",
                    { [primaryAgentIds.IDEATOR]: { model: "agy-cli/gemini-3.8-flash" } },
                    "project",
                    projectRoot,
                );
                for (const route of [ownerSessionCreateApi, ownerSessionContinuationStartApi]) {
                    const response = await route({ state, params, req: request() });
                    assertEquals(response.status, 422, await response.clone().text());
                    assertEquals(await response.json(), {
                        error: "Antigravity (agy-cli) was removed. Choose a supported model.",
                    });
                }
                assertEquals(await service.listSessions(projectId, { includeEmpty: true }), before);
                assertEquals(await fsReadFile(fixture.transcriptPath, "utf8"), beforeRejection);
                assertEquals(fixture.modelRequests.length, 0);
                const timeline = await service.timeline(params.runwieldSessionId, { projectId });
                assert(timeline.ok, JSON.stringify(timeline));
                assertEquals(
                    timeline.events.some(
                        (event) => event.type === "user_message" && event.text.includes("inspect image"),
                    ),
                    false,
                );

                setModelResponseFactory(fixture.recordedModelResponse("Image received."));
                const supported = { ...body, provider: "runtime-command-fixture", model: "fixture-model" };
                const accepted = await ownerSessionContinuationStartApi({ state, params, req: request(supported) });
                assertEquals(accepted.status, 202, await accepted.clone().text());
                const operation = await accepted.json();
                const replay = await ownerSessionContinuationStartApi({ state, params, req: request(supported) });
                assertEquals(replay.status, 202, await replay.clone().text());
                assertEquals((await replay.json()).operationId, operation.operationId);
                assertEquals((await waitForOperation(service, operation.operationId)).status, "completed");
                assertEquals(fixture.modelRequests.length, 1);
                assert(fixture.modelRequests[0].messages.includes(imageData));
                assert(fixture.modelRequests[0].messages.includes("inspect image"));
            } finally {
                await service.close();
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
                const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
                assert(segment);
                store.recordPlanAssociation(segment, {
                    planId: "nested-plan",
                    planName: "Nested",
                    purpose: "planning",
                    segmentId: segment.segmentId,
                    segmentKind: segment.kind,
                    recordedAt: timestamp,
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
        await service.close();
        store.close();
        await fixture.cleanup();
    }
});

function archiveRouteContext(
    service: WorkspaceSessionContinuationService,
    fixture: ManagedSessionFixture,
    projectId = fixture.project.projectId,
) {
    return {
        req: new Request("http://localhost/archive", { method: "POST" }),
        params: { projectId, runwieldSessionId: fixture.session.runwieldSessionId },
        state: { store: service.store, sessionContinuation: service },
    };
}

test("Workspace archive API persists across restart and filters before pagination", async () => {
    const fixture = await makeManagedSessionFixture();
    let service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    try {
        const originalSegments = service.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
        const originalTranscript = await fsReadFile(fixture.transcriptPath, "utf8");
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
        await service.close();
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
        await service.close();
        service.store.close();
        service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
        assertEquals(service.store.getSessionById(fixture.session.runwieldSessionId).archivedAt, null);
        assertEquals((await service.listSessions(fixture.project.projectId)).total, 2);
        assertEquals(service.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId), originalSegments);
        assertEquals(await fsReadFile(fixture.transcriptPath, "utf8"), originalTranscript);
    } finally {
        await service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

test("Workspace archive and unarchive reject foreign, missing, and inactive Projects", async () => {
    const fixture = await makeManagedSessionFixture();
    const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    try {
        const foreignRoot = `${fixture.projectRoot}/foreign`;
        await fsMkdir(foreignRoot);
        const foreign = service.store.projects.register({ root: foreignRoot });
        const readArchiveState = () => service.store.getSessionById(fixture.session.runwieldSessionId)?.archivedAt;
        const own = archiveRouteContext(service, fixture);
        const rejectedProjects = [foreign.projectId, "missing-project", fixture.project.projectId];
        for (const projectId of rejectedProjects) {
            if (projectId === fixture.project.projectId) service.store.projects.setStatus(projectId, "inactive");
            const denied = await ownerSessionArchiveApi(archiveRouteContext(service, fixture, projectId));
            assertEquals(denied.status, 409, await denied.clone().text());
            assertEquals(readArchiveState(), null);
        }
        service.store.projects.setStatus(fixture.project.projectId, "active");
        const archived = await ownerSessionArchiveApi(own);
        assertEquals(archived.status, 200);
        const { archivedAt } = await archived.json();
        assert(archivedAt);

        for (const projectId of rejectedProjects) {
            if (projectId === fixture.project.projectId) service.store.projects.setStatus(projectId, "inactive");
            const denied = await ownerSessionUnarchiveApi(archiveRouteContext(service, fixture, projectId));
            assertEquals(denied.status, 409, await denied.clone().text());
            assertEquals(readArchiveState(), archivedAt);
        }
        service.store.projects.setStatus(fixture.project.projectId, "active");
        assertEquals((await ownerSessionUnarchiveApi(own)).status, 200);
        assertEquals(readArchiveState(), null);
    } finally {
        await service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

for (const surface of ["local", "remote"] as const) {
    test(`Workspace archives during an active ${surface} turn without stopping it`, async () => {
        await withRuntimeCommandFixture(
            `workspace-archive-${surface}-`,
            async ({ homeDir, projectRoot, setModelResponseFactory }) => {
                const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
                const owner = surface === "remote" ? fixture.openRuntime("tui", "archive-remote-owner") : null;
                const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                const started = Promise.withResolvers<void>();
                const held = Promise.withResolvers<void>();
                let signal: AbortSignal | undefined;
                let turn;
                try {
                    setModelResponseFactory(async (context, options) => {
                        signal = options.signal;
                        started.resolve();
                        await held.promise;
                        return fixture.recordedModelResponse("Work completed after Archive.")(context);
                    });
                    const { projectId, runwieldSessionId } = archiveRouteContext(service, fixture).params;
                    const text = "Finish this work even if I archive it.";
                    let operationId: string | undefined;
                    if (owner) {
                        turn = owner.runtime.promptUserTurn(owner.adoptedSessionId, { initialRequest: text });
                    } else {
                        ({ operationId } = await service.startContinuation({
                            projectId,
                            runwieldSessionId,
                            requestId: "archive-busy",
                            text,
                        }));
                    }
                    await workspaceDeadline(started.promise, "The turn did not reach its model.");
                    const discover = () => service.discoverSessionOperations(projectId, runwieldSessionId);
                    const { targets } = await discover();
                    assertEquals(targets.length, 1);
                    assert(signal);
                    assertEquals(signal.aborted, false);
                    const before = await fsReadFile(fixture.transcriptPath, "utf8");

                    const response = await workspaceDeadline(
                        ownerSessionArchiveApi(archiveRouteContext(service, fixture)),
                        "Archive did not return while the model response was held.",
                    );
                    assertEquals(response.status, 200, await response.clone().text());
                    const archived = await response.json();
                    assertEquals(archived.runwieldSessionId, runwieldSessionId);
                    assert(archived.archivedAt);
                    assertEquals(signal.aborted, false);
                    assertEquals(await discover(), { targets });
                    if (operationId) assertEquals(service.getOperation(operationId).status, "running");
                    assertEquals(await fsReadFile(fixture.transcriptPath, "utf8"), before);
                    assertEquals((await service.listSessions(projectId)).sessions, []);

                    held.resolve();
                    if (turn) assertEquals((await turn).ok, true);
                    if (operationId) assertEquals((await waitForOperation(service, operationId)).status, "completed");
                    const timeline = await service.timeline(runwieldSessionId, { projectId });
                    assert(timeline.ok, JSON.stringify(timeline));
                    assert(
                        timeline.events.some((event) =>
                            JSON.stringify(event).includes("Work completed after Archive."),
                        ),
                    );
                    const archivedList = await service.listSessions(projectId, { archiveState: "archived" });
                    assertEquals(
                        archivedList.sessions.map(({ runwieldSessionId, archivedAt }) => ({
                            runwieldSessionId,
                            archivedAt,
                        })),
                        [archived],
                    );
                } finally {
                    held.resolve();
                    await turn?.catch(() => {});
                    await service.close();
                    await owner?.close();
                    service.store.close();
                    await fixture.cleanup();
                }
            },
        );
    });
}

test("Workspace Plan-filtered Session API explicitly includes archived associations", async () => {
    const fixture = await makeManagedSessionFixture();
    const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    try {
        const segment = fixture.store.getCurrentSessionSegment(fixture.session.runwieldSessionId);
        assert(segment);
        fixture.store.recordPlanAssociation(segment, {
            planId: "archived-plan",
            planName: "Archived Plan",
            purpose: "planning",
            segmentId: segment.segmentId,
            segmentKind: segment.kind,
            recordedAt: "2026-01-01T00:00:00.000Z",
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
            (await findAssociatedPlanSessions(service.store, fixture.project.projectId, "archived-plan")).historyId,
            fixture.session.runwieldSessionId,
        );
    } finally {
        await service.close();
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
                await service.close();
                store.close();
                await fixture.cleanup();
            }
        },
    );
});
