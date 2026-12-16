// @ts-nocheck: Owner-service result records have implicit types.
import { fileURLToPath } from "node:url";
import { collectProcessOutput } from "../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../test-support/runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { makeTempFile } from "../../test-support/temp-file.ts";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import fs from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../test-support/assertions.ts";
import { ownerProjectSessionsApi, ownerSessionContinuationStartApi } from "./routes/owner-session-api.ts";
import { agentRegistry } from "@runwield/agents";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { manifestPath } from "@runwield/session-files";
import {
    makeManagedSessionFixture,
    readTranscriptEvidence,
} from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import {
    disposeOperationBrowserNotifications,
    observeOperationBrowserNotifications,
    syncOperationBrowserNotificationLifecycle,
} from "./islands/SessionSurface.tsx";
import { readSessionName, WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
const { primary: primaryAgentIds } = agentRegistry.ids;

class BrowserNotification {
    static permission = "granted";
    static created = [];
    closed = false;
    onclick = null;

    constructor(title, options = {}) {
        this.title = title;
        this.options = options;
        BrowserNotification.created.push(this);
    }

    close() {
        this.closed = true;
    }
}

function installBrowserNotifications() {
    BrowserNotification.created = [];
    Reflect.set(globalThis, "Notification", BrowserNotification);
    Reflect.set(globalThis, "document", { visibilityState: "hidden", hasFocus: () => false });
    Reflect.set(globalThis, "focus", () => {});
    return {
        created: BrowserNotification.created,
        cleanup() {
            disposeOperationBrowserNotifications();
            Reflect.deleteProperty(globalThis, "Notification");
            Reflect.deleteProperty(globalThis, "document");
            Reflect.deleteProperty(globalThis, "focus");
        },
    };
}

async function waitForOperation(service, operationId) {
    for (let index = 0; index < 400; index++) {
        const operation = service.getOperation(operationId);
        if (operation.status !== "running" && operation.status !== "accepted") return operation;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return service.getOperation(operationId);
}

test("Workspace Session names prefer saved renames and fall back to the first user message", async () => {
    const namedPath = await makeTempFile({ prefix: "runwield-named-session-", suffix: ".jsonl" });
    const fallbackPath = await makeTempFile({ prefix: "runwield-fallback-session-", suffix: ".jsonl" });
    try {
        await fsWriteFile(
            namedPath,
            [
                { type: "session", id: "pi-1", name: "Real Session Name", timestamp: "2026-01-01T00:00:00.000Z" },
                { type: "message", message: { role: "user", content: "first message text" } },
                { type: "session_info", name: "Renamed Session" },
            ]
                .map((entry) => JSON.stringify(entry))
                .join("\n"),
        );
        await fsWriteFile(
            fallbackPath,
            [
                { type: "session", id: "pi-2", timestamp: "2026-01-01T00:00:00.000Z" },
                {
                    type: "message",
                    message: { role: "user", content: [{ type: "text", text: "fallback first message" }] },
                },
            ]
                .map((entry) => JSON.stringify(entry))
                .join("\n"),
        );

        assertEquals(await readSessionName(namedPath), "Renamed Session");
        await fsWriteFile(namedPath, '\n{"type":"session_info","name":"Renamed again"}\n{"type":', { flag: "a" });
        assertEquals(await readSessionName(namedPath), "Renamed again");
        assertEquals(await readSessionName(fallbackPath), "fallback first message");
        await fsWriteFile(
            fallbackPath,
            JSON.stringify({
                type: "message",
                message: { role: "user", content: "/commit these changes" },
            }) + "\n",
        );
        assertEquals(await readSessionName(fallbackPath), "/commit these changes");
    } finally {
        await fsRm(namedPath).catch(() => undefined);
        await fsRm(fallbackPath).catch(() => undefined);
    }
});

test("Workspace Session list prefers transcript name before stale catalog fallback", async () => {
    const fixture = await makeManagedSessionFixture();
    const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    try {
        const path = manifestPath(fixture.sessionDir, fixture.session.runwieldSessionId);
        const manifest = JSON.parse(await fsReadFile(path, "utf8"));
        manifest.displayName = "Hello";
        await fsWriteFile(path, `${JSON.stringify(manifest, null, 2)}\n`);

        const result = await service.listSessions(fixture.project.projectId);
        assertEquals(result.sessions[0].displayName, "Managed fixture");
    } finally {
        service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

test("Workspace hides only unnamed empty Sessions and paginates the visible list", async () => {
    const fixture = await makeManagedSessionFixture();
    const store = fixture.openStore();
    const service = new WorkspaceSessionContinuationService({ store });
    try {
        for (const [index, name, content] of [
            [1, "", ""],
            [2, "Named empty", ""],
            [3, "", "Hello"],
        ]) {
            const transcriptPath = `${fixture.sessionDir}/2026-01-0${index + 1}T00-00-00-000Z_list-${index}.jsonl`;
            const entries = [
                {
                    type: "session",
                    id: `list-${index}`,
                    cwd: fixture.projectRoot,
                    timestamp: `2026-01-0${index + 1}T00:00:00.000Z`,
                },
            ];
            if (name) entries.push({ type: "session_info", name });
            if (content) entries.push({ type: "message", message: { role: "user", content } });
            await fsWriteFile(transcriptPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
            await store.ensureSessionCatalogRecord({
                projectId: fixture.project.projectId,
                piSessionId: `list-${index}`,
                transcriptPath,
                transcriptCwd: fixture.projectRoot,
                source: "catalog",
            });
        }
        const readFile = fs.readFile;
        const transcriptsRead = [];
        fs.readFile = (path, options) => {
            if (String(path).endsWith(".jsonl")) transcriptsRead.push(String(path));
            return readFile(path, options);
        };
        try {
            const recent = await service.listSessions(fixture.project.projectId, { pageSize: 1, includeTotal: false });
            assertEquals(
                recent.sessions.map((session) => session.displayName),
                ["Hello"],
            );
            assertEquals(recent.hasNext, true);
            assertEquals(recent.total, null);
            assertEquals(transcriptsRead.length, 2);
            transcriptsRead.length = 0;
            const response = await ownerProjectSessionsApi({
                params: { projectId: fixture.project.projectId },
                url: new URL("http://workspace.local/sessions?pageSize=1&includeTotal=false"),
                state: { store, sessionContinuation: service },
            });
            assertEquals(response.status, 200);
            const navigation = await response.json();
            assertEquals(navigation.total, null);
            assertEquals(navigation.hasNext, true);
            assertEquals(
                navigation.sessions.map((session) => session.displayName),
                ["Hello"],
            );
            assert(transcriptsRead.length <= 2);
        } finally {
            fs.readFile = readFile;
        }
        const first = await service.listSessions(fixture.project.projectId, { pageSize: 1 });
        const second = await service.listSessions(fixture.project.projectId, { pageSize: 1, page: 1 });
        const third = await service.listSessions(fixture.project.projectId, { pageSize: 1, page: 2 });
        assertEquals(first.total, 3);
        assertEquals(first.sessions[0].displayName, "Hello");
        assertEquals(second.sessions[0].displayName, "Named empty");
        assertEquals(third.sessions[0].displayName, "Managed fixture");
        assertEquals(third.hasNext, false);
        const recentLast = await service.listSessions(fixture.project.projectId, {
            pageSize: 1,
            page: 2,
            includeTotal: false,
        });
        assertEquals(recentLast.sessions, third.sessions);
        assertEquals(recentLast.hasNext, false);
        assertEquals((await service.listSessions(fixture.project.projectId, { includeEmpty: true })).total, 4);
    } finally {
        service.close();
        store.close();
        await fixture.cleanup();
    }
});

test("Workspace snapshots deliver Agent-stop browser notifications once through the Session observer", async () => {
    const fixture = await makeManagedSessionFixture();
    const browser = installBrowserNotifications();
    await setCustomSetting(
        "notifications",
        {
            enabled: true,
            events: { agentStopped: true, userInterview: false },
            suppressWhenFocused: false,
            terminalBell: false,
        },
        "project",
        fixture.projectRoot,
    );
    const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
    try {
        service.setOperation("operation-full", { status: "running", projectId: fixture.project.projectId, events: [] });
        for (let index = 0; index < 1100; index += 1) {
            service.appendOperationEvent("operation-full", { type: "system_status", message: `event ${index}` });
        }
        service.appendOperationEvent("operation-full", { type: "system_status", message: "latest progress" });
        service.appendOperationEvent("operation-full", {
            type: "attention_requested",
            reason: "agentStopped",
            agentName: "Guide",
            sessionName: "Managed fixture",
        });

        const getSnapshot = service.getOperation("operation-full");
        assertEquals(getSnapshot.browserNotificationPolicy, {
            enabled: true,
            events: { agentStopped: true },
            suppressWhenFocused: false,
        });
        assertEquals(getSnapshot.events.length, 1000);
        assertEquals(getSnapshot.events.at(-1), {
            type: "attention_requested",
            reason: "agentStopped",
            agentName: "Guide",
            sessionName: "Managed fixture",
        });

        let streamed = null;
        const unsubscribe = service.subscribeOperation("operation-full", (snapshot) => (streamed = snapshot));
        unsubscribe();
        assertEquals(streamed.events.length, 1000);
        assertEquals(streamed.events.at(-1), getSnapshot.events.at(-1));

        const cursorRef = { current: null };
        const operationKeyRef = { current: null };
        const scopeKey = fixture.project.projectId;
        const current = { operationId: "operation-full", attempts: 0, scopeKey };
        syncOperationBrowserNotificationLifecycle({
            operationId: current.operationId,
            scopeKey,
            operationKeyRef,
            cursorRef,
        });
        observeOperationBrowserNotifications(current, streamed, cursorRef);
        observeOperationBrowserNotifications(current, streamed, cursorRef);
        observeOperationBrowserNotifications({ ...current, attempts: 1 }, getSnapshot, cursorRef);
        assertEquals(browser.created.length, 1);
        assertEquals(browser.created[0].title, "Guide: Agent stopped — Managed fixture");

        observeOperationBrowserNotifications(
            { ...current, operationId: "operation-restored", restored: true },
            getSnapshot,
            { current: null },
        );
        assertEquals(browser.created.length, 1);

        for (let index = 0; index < 1100; index++) {
            service.appendOperationEvent("operation-full", { type: "system_status", message: `later ${index}` });
        }
        service.appendOperationEvent("operation-full", {
            type: "attention_requested",
            reason: "agentStopped",
            agentName: "Guide",
            sessionName: "Done",
        });
        const terminalSnapshot = service.getOperation("operation-full");
        observeOperationBrowserNotifications(current, terminalSnapshot, cursorRef);
        syncOperationBrowserNotificationLifecycle({ operationId: null, scopeKey, operationKeyRef, cursorRef });
        assertEquals(browser.created.length, 2);
        assertEquals(browser.created[1].closed, false);

        syncOperationBrowserNotificationLifecycle({
            operationId: "operation-next",
            scopeKey,
            operationKeyRef,
            cursorRef,
        });
        assertEquals(browser.created[1].closed, true);
    } finally {
        browser.cleanup();
        service.close();
        service.store.close();
        await fixture.cleanup();
    }
});

test("Workspace continuation publishes once and a TUI observer resumes from the new cursor", async () => {
    await withRuntimeCommandFixture(
        "workspace-continuation-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const workspaceStore = fixture.openStore();
            const service = new WorkspaceSessionContinuationService({ store: workspaceStore });
            const tuiObserver = fixture.openStore();
            try {
                setModelResponseFactory(fixture.recordedModelResponse("Workspace turn."));
                const initialActivation = workspaceStore.inspectSessionActivation(fixture.session.runwieldSessionId);
                const initialTimeline = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                    limit: 20,
                });
                assertEquals(initialTimeline.snapshot.sessionStats, {
                    userMessages: 1,
                    assistantMessages: 1,
                    toolCalls: 0,
                    compactionCount: 0,
                });
                assertEquals(
                    workspaceStore.inspectSessionActivation(fixture.session.runwieldSessionId).activation?.state,
                    initialActivation.activation?.state,
                );

                await assertRejects(
                    () =>
                        service.startContinuation({
                            runwieldSessionId: fixture.session.runwieldSessionId,
                            projectId: fixture.project.projectId,
                            expectedGeneration: 99,
                            requestId: "stale-generation",
                            deviceId: "workspace-device",
                            text: "Stale view.",
                        }),
                    Error,
                    "exact committed generation",
                );
                const activeProof = workspaceStore.acquireSessionActivation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    ownerInstanceId: "workspace-negative-owner",
                    ownerProcessKind: "workspace",
                    operationId: "workspace-negative-active",
                    expectedGeneration: 0,
                    expectedCurrentSegmentId: initialActivation.generation?.currentSegmentId ?? null,
                    phase: "preparing",
                });
                await assertRejects(
                    () =>
                        service.startContinuation({
                            runwieldSessionId: fixture.session.runwieldSessionId,
                            projectId: fixture.project.projectId,
                            expectedGeneration: 0,
                            requestId: "not-idle",
                            deviceId: "workspace-device",
                            text: "Not idle.",
                        }),
                    Error,
                    "still busy",
                );
                workspaceStore.releaseUnchangedActivation(activeProof);

                const pending = workspaceStore.createOrGetOperationReceipt({
                    deviceId: "workspace-device",
                    requestId: "pending-after-process-loss",
                    requestHash: "pending-hash",
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    expectedGeneration: 0,
                    kind: "continuation",
                });
                const recoveryService = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                try {
                    const recoveredPending = recoveryService.getOperation(pending.operationId);
                    assertEquals(recoveredPending.status, "unknown");
                    assertEquals(recoveredPending.error, "operation_not_running");
                } finally {
                    recoveryService.close();
                    recoveryService.store.close();
                }

                const started = await service.startContinuation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    expectedGeneration: 0,
                    requestId: "continue-once",
                    deviceId: "workspace-device",
                    text: "Continue from Workspace.",
                });
                const duplicate = await service.startContinuation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    expectedGeneration: 0,
                    requestId: "continue-once",
                    deviceId: "workspace-device",
                    text: "Continue from Workspace.",
                });
                assertEquals(duplicate.operationId, started.operationId);

                const completed = await waitForOperation(service, started.operationId);
                assertEquals(completed.status, "completed", JSON.stringify(completed));
                assertEquals(completed.runwieldSessionId, fixture.session.runwieldSessionId);
                assertEquals(fixture.modelRequests.length, 1);

                const observedGeneration = tuiObserver.inspectSessionActivation(
                    fixture.session.runwieldSessionId,
                ).generation;
                const resumed = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                    cursorEventId: initialTimeline.nextCursor,
                    limit: 20,
                });
                const restartedService = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
                try {
                    const recovered = restartedService.getOperation(started.operationId);
                    assertEquals(recovered.status, "completed");
                    assertEquals(recovered.runwieldSessionId, fixture.session.runwieldSessionId);
                } finally {
                    restartedService.close();
                    restartedService.store.close();
                }

                assertEquals(observedGeneration?.generation, 1);
                assertEquals(resumed.generation, 1);
                assertEquals(
                    resumed.events.some((event) => JSON.stringify(event).includes("Workspace turn.")),
                    true,
                );
            } finally {
                service.close();
                workspaceStore.close();
                tuiObserver.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace options hide Antigravity while historical timeline model facts stay readable", async () => {
    await withRuntimeCommandFixture(
        "workspace-agy-options-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({
                home: homeDir,
                projectRoot,
                assistantMessages: ["Historical reply."],
            });
            const workspaceStore = fixture.openStore();
            const service = new WorkspaceSessionContinuationService({ store: workspaceStore });
            try {
                const options = await service.listSessionOptions(fixture.project.projectId);
                assertEquals(
                    options.models.some((model) => model.provider === "agy-cli"),
                    false,
                );
                assertEquals(options.thinkingLevels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

                const activation = workspaceStore.inspectSessionActivation(fixture.session.runwieldSessionId);
                const proof = workspaceStore.acquireSessionActivation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    ownerInstanceId: "workspace-agy-facts",
                    ownerProcessKind: "workspace",
                    expectedGeneration: 0,
                    expectedCurrentSegmentId: activation.generation?.currentSegmentId ?? null,
                    phase: "checkpointing",
                });
                const tail = JSON.parse((await fsReadFile(fixture.transcriptPath, "utf8")).trim().split("\n").at(-1)!);
                await fsWriteFile(
                    fixture.transcriptPath,
                    [
                        { type: "model_change", id: "agy-model", provider: "agy-cli", modelId: "gemini-4-neon" },
                        { type: "thinking_level_change", id: "agy-thinking", thinkingLevel: "max" },
                        {
                            type: "custom",
                            id: "agy-manual-model",
                            customType: "runwield.manual_model",
                            data: { provider: "agy-cli", model: "gemini-4-neon" },
                        },
                        {
                            type: "custom",
                            id: "agy-backend",
                            customType: "runwield.execution_backend",
                            data: {
                                version: 1,
                                backend: "agy-cli",
                                provider: "agy-cli",
                                model: "gemini-4-neon",
                                thinkingLevel: "max",
                                effort: "xhigh",
                                backendModel: "gemini-4-neon-xhigh",
                            },
                        },
                    ]
                        .map((entry, index, all) =>
                            JSON.stringify({
                                ...entry,
                                parentId: index === 0 ? tail.id : all[index - 1].id,
                                timestamp: "2026-01-01T00:00:06.000Z",
                            }),
                        )
                        .join("\n") + "\n",
                    { flag: "a" },
                );
                workspaceStore.publishGenerationAndRelease(proof, {
                    generation: 1,
                    currentSegmentId: activation.generation?.currentSegmentId ?? null,
                    ...(await readTranscriptEvidence(fixture.transcriptPath)),
                });

                const timeline = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                    limit: 20,
                });
                assertEquals(timeline.snapshot.provider, "agy-cli");
                assertEquals(timeline.snapshot.model, "gemini-4-neon");
                assertEquals(timeline.snapshot.thinkingLevel, "max");
                assertEquals(timeline.snapshot.executionBackend, {
                    backend: "agy-cli",
                    provider: "agy-cli",
                    model: "gemini-4-neon",
                    thinkingLevel: "max",
                    effort: "xhigh",
                    backendModel: "gemini-4-neon-xhigh",
                });
                assertEquals(JSON.stringify(timeline.events).includes("_meta"), false);
                const identity = {
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                };
                setModelResponseFactory(fixture.recordedModelResponse("Continued on the selected model."));
                const refusedImage = await ownerSessionContinuationStartApi({
                    state: { store: service.store, sessionContinuation: service },
                    params: identity,
                    req: new Request("http://localhost/image", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                            requestId: "retired-model-image-blocked",
                            expectedGeneration: timeline.generation,
                            text: "Inspect this image without changing models.",
                            images: [{ base64: btoa("image"), mimeType: "image/png" }],
                        }),
                    }),
                });
                assertEquals(refusedImage.status, 422, await refusedImage.clone().text());
                assertEquals(await refusedImage.json(), {
                    error: "Antigravity (agy-cli) was removed. Choose a supported model.",
                });
                const blocked = await service.startContinuation({
                    ...identity,
                    expectedGeneration: timeline.generation,
                    requestId: "retired-model-blocked",
                    text: "Continue without changing the model.",
                });
                const failure = await waitForOperation(service, blocked.operationId);
                assertEquals(failure.status, "failed");
                assert(JSON.stringify(failure).includes("Antigravity (agy-cli) was removed"));
                assertEquals(fixture.modelRequests.length, 0);

                assertEquals(JSON.stringify(timeline.events).includes("Historical reply."), true);
                const failedGeneration = service.store.inspectSessionActivation(identity.runwieldSessionId).generation
                    .generation;
                const reconfigured = await service.configureSession({
                    ...identity,
                    expectedGeneration: failedGeneration,
                    provider: "runtime-command-fixture",
                    model: "fixture-model",
                });
                const recovered = await service.startContinuation({
                    ...identity,
                    expectedGeneration: reconfigured.generation,
                    requestId: "replacement-model-continued",
                    text: "Continue on my selected model.",
                });
                assertEquals((await waitForOperation(service, recovered.operationId)).status, "completed");
                assertEquals(fixture.modelRequests.length, 1);
            } finally {
                await service.runtime.closeAllSessionsWhenIdle();
                service.close();
                workspaceStore.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace Agent defaults follow presets and manual choices expire on an Agent change", async () => {
    await withRuntimeCommandFixture(
        "workspace-agent-defaults-",
        async ({ homeDir, projectRoot, setModelResponse }) => {
            const modelsPath = `${homeDir}/.wld/models.json`;
            const modelConfiguration = JSON.parse(await fsReadFile(modelsPath, "utf8"));
            for (const model of modelConfiguration.providers["runtime-command-fixture"].models) model.reasoning = true;
            await fsWriteFile(modelsPath, JSON.stringify(modelConfiguration));
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            try {
                await setCustomSetting(
                    "agents",
                    {
                        ideator: { model: "runtime-command-fixture/fixture-model", thinkingLevel: "low" },
                        guide: { model: "runtime-command-fixture/alternate-model", thinkingLevel: "medium" },
                    },
                    "project",
                    projectRoot,
                );
                await setCustomSetting(
                    "modelPresets",
                    {
                        chosen: {
                            agents: {
                                ideator: { model: "runtime-command-fixture/alternate-model", thinkingLevel: "high" },
                            },
                        },
                    },
                    "project",
                    projectRoot,
                );
                await setCustomSetting("activeModelPreset", "chosen", "project", projectRoot);
                const options = await service.listSessionOptions(fixture.project.projectId);
                assert(options.agents.some((agent) => agent.name === primaryAgentIds.ROUTER));
                assertEquals(options.agents.find((agent) => agent.name === primaryAgentIds.IDEATOR).defaults, {
                    model: "alternate-model",
                    provider: "runtime-command-fixture",
                    thinkingLevel: "high",
                });
                assertEquals(options.agents.find((agent) => agent.name === primaryAgentIds.GUIDE).defaults, {
                    model: "alternate-model",
                    provider: "runtime-command-fixture",
                    thinkingLevel: "medium",
                });
                assert(options.commands.some((command) => command.name === "agent"));
                assert(options.commands.some((command) => command.name.startsWith("skill:")));
                setModelResponse("Ready.");
                const created = await service.createSession({
                    projectId: fixture.project.projectId,
                    requestId: "agent-defaults",
                    text: "Start here.",
                    agentName: primaryAgentIds.IDEATOR,
                });
                const completed = await waitForOperation(service, created.operationId);
                assertEquals(completed.status, "completed", JSON.stringify(completed));
                const readTimeline = () =>
                    service.timeline(completed.runwieldSessionId, { projectId: fixture.project.projectId });
                let timeline = await readTimeline();
                assertEquals(timeline.snapshot.model, "alternate-model");
                assertEquals(timeline.snapshot.thinkingLevel, "high");
                await service.configureSession({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: completed.runwieldSessionId,
                    expectedGeneration: timeline.generation,
                    provider: "runtime-command-fixture",
                    model: "fixture-model",
                    thinkingLevel: "low",
                });
                timeline = await readTimeline();
                const continuation = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: completed.runwieldSessionId,
                    expectedGeneration: timeline.generation,
                    requestId: "manual-follow-up",
                    text: "Continue here.",
                });
                assertEquals((await waitForOperation(service, continuation.operationId)).status, "completed");
                timeline = await readTimeline();
                assertEquals(timeline.snapshot.model, "fixture-model");
                assertEquals(timeline.snapshot.thinkingLevel, "low");
                await service.configureSession({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: completed.runwieldSessionId,
                    expectedGeneration: timeline.generation,
                    agentName: primaryAgentIds.GUIDE,
                });
                timeline = await readTimeline();
                assertEquals(timeline.snapshot.activeAgent, primaryAgentIds.GUIDE);
                assertEquals(timeline.snapshot.model, "alternate-model");
                assertEquals(timeline.snapshot.thinkingLevel, "medium");
            } finally {
                await service.runtime.closeAllSessionsWhenIdle();
                service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
        { additionalModels: [{ id: "alternate-model", name: "Alternate" }] },
    );
});

test("Workspace configuration stages Agent changes during a local active operation", async () => {
    await withRuntimeCommandFixture(
        "workspace-active-config-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const workspaceStore = fixture.openStore();
            const service = new WorkspaceSessionContinuationService({ store: workspaceStore });
            let releaseTurn = () => {};
            const turnReleased = new Promise((resolve) => {
                releaseTurn = resolve;
            });
            try {
                setModelResponseFactory(async (context) => {
                    fixture.recordFixtureModelRequest({ messages: JSON.stringify(context.messages) });
                    await turnReleased;
                    return fixture.recordedModelResponse("Workspace turn after staged config.")(context);
                });
                const started = await service.startContinuation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    expectedGeneration: 0,
                    requestId: "stage-agent-during-turn",
                    deviceId: "workspace-device",
                    text: "Continue while settings change.",
                });
                const staged = await service.configureSession({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    expectedGeneration: 0,
                    agentName: primaryAgentIds.ROUTER,
                });
                assertEquals(staged.status, "staged");
                assertEquals(staged.pendingConfiguration?.agentName, primaryAgentIds.ROUTER);
                assertEquals(
                    service.getOperation(started.operationId).pendingConfiguration?.agentName,
                    primaryAgentIds.ROUTER,
                );

                const thinkingChanged = await service.configureSession({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    expectedGeneration: 0,
                    thinkingLevel: "low",
                });
                assertEquals(thinkingChanged.status, "staged");
                assertEquals(thinkingChanged.pendingConfiguration?.agentName, primaryAgentIds.ROUTER);

                releaseTurn();
                const completed = await waitForOperation(service, started.operationId);
                assertEquals(completed.status, "completed", JSON.stringify(completed));
                assertEquals(completed.pendingConfiguration, null);
                const timeline = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                    limit: 20,
                });
                assertEquals(timeline.snapshot.activeAgent, primaryAgentIds.ROUTER);
                assertEquals(timeline.snapshot.thinkingLevel, "low");
                assertEquals(timeline.generation > 1, true);
            } finally {
                releaseTurn();
                service.close();
                workspaceStore.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace answers a live question in a separate TUI process", async () => {
    await withRuntimeCommandFixture("workspace-live-tui-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
        const storeUrl = new URL("../../packages/owner-coordination/index.ts", import.meta.url).href;
        const runtimeUrl = import.meta.resolve("@runwield/session-runtime/services");
        const code = `
            import { openOwnerCoordinationStore } from ${JSON.stringify(storeUrl)};
            import { createInteractiveSessionRuntime as createSessionRuntime } from ${JSON.stringify(runtimeUrl)};
            const store = openOwnerCoordinationStore({ dbPath: ${JSON.stringify(fixture.dbPath)} });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "tui" });
            const session = store.getSessionById(${JSON.stringify(fixture.session.runwieldSessionId)});
            const adopted = runtime.adoptManagedSession({ session, generation: 0 });
            let dismissed = false;
            runtime.setInteractionAdapter(adopted.sessionId, {
                supportsInteraction: () => true,
                requestInteraction: (_request, signal) => new Promise(resolve => {
                    signal.addEventListener("abort", () => { dismissed = true; resolve({ outcome: "canceled" }); }, { once: true });
                }),
            });
            try {
                const answer = await runtime.requestInteraction(adopted.sessionId, { type: "text", prompt: "What should we build?" });
                console.log(JSON.stringify({ answer, dismissed }));
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        `;
        const child = spawnNativeProcess(process.execPath, {
            args: runtimeSourceArgs([
                "eval",
                "--config",
                fileURLToPath(new URL("../../deno.json", import.meta.url)),
                code,
            ]),
            cwd: projectRoot,
            stdout: "piped",
            stderr: "piped",
            stdin: "null",
        });
        const outputPromise = collectProcessOutput(child);
        let finished = false;
        try {
            let live;
            for (let index = 0; index < 400; index++) {
                live = await service.liveSession(fixture.project.projectId, fixture.session.runwieldSessionId);
                if (live.operation?.liveInteraction) break;
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert(live?.operation?.liveInteraction, "The TUI question should appear in Workspace.");
            const operation = live.operation;
            assertEquals(operation.remote, true);
            const answer = {
                projectId: fixture.project.projectId,
                runwieldSessionId: fixture.session.runwieldSessionId,
                operationId: operation.operationId,
                interactionId: operation.liveInteraction.interactionId,
                requestId: "phone-answer",
                response: { outcome: "text", value: "A simple session screen." },
            };
            assertEquals((await service.answerInteraction(answer)).status, "accepted");
            // A lost HTTP response can retry without answering twice.
            assertEquals((await service.answerInteraction(answer)).status, "accepted");
            const output = await outputPromise;
            finished = true;
            assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
            assertEquals(JSON.parse(new TextDecoder().decode(output.stdout).trim()), {
                answer: { outcome: "text", value: "A simple session screen." },
                dismissed: true,
            });
            assertEquals((await service.refreshOperation(operation.operationId)).status, "completed");
            assertEquals(
                (await service.liveSession(fixture.project.projectId, fixture.session.runwieldSessionId)).operation,
                null,
            );
            await assertRejects(
                () => service.answerInteraction({ ...answer, requestId: "late-answer" }),
                Error,
                "not available",
            );
        } finally {
            if (!finished) {
                try {
                    child.kill();
                } catch {
                    /* already stopped */
                }
                await outputPromise;
            }
            await service.runtime.closeAllSessionsWhenIdle();
            service.close();
            service.store.close();
            await fixture.cleanup();
        }
    });
});

test("long Workspace history stays sendable and an open TUI continues the new conversation", async () => {
    await withRuntimeCommandFixture(
        "workspace-long-history-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            let tui;
            try {
                let proof = fixture.store.acquireSessionActivation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    ownerInstanceId: "history-fixture",
                    ownerProcessKind: "test",
                    expectedGeneration: 0,
                    phase: "bootstrap",
                });
                const entries = Array.from({ length: 1700 }, (_, index) => ({
                    type: "message",
                    id: `long-${index}`,
                    parentId: index ? `long-${index - 1}` : "entry-assistant",
                    timestamp: new Date(1700000000000 + index).toISOString(),
                    message: {
                        role: index % 2 ? "assistant" : "user",
                        content: [{ type: "text", text: `History message ${index}` }],
                    },
                }));
                await fsWriteFile(
                    fixture.transcriptPath,
                    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
                    { flag: "a" },
                );
                proof = fixture.store.changeSessionActivationPhase(proof, "checkpointing");
                fixture.store.publishGenerationAndRelease(proof, {
                    generation: 1,
                    currentSegmentId: fixture.store.getCurrentSessionSegment(fixture.session.runwieldSessionId)
                        .segmentId,
                    ...(await readTranscriptEvidence(fixture.transcriptPath)),
                });
                tui = fixture.openRuntime("tui", "idle-tui");
                const latest = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                    latest: true,
                    limit: 200,
                });
                assertEquals(latest.events.length, 200);
                assert(latest.previousCursor);
                assertEquals(latest.complete, false);
                assert(JSON.stringify(latest.events).includes("History message 1699"));
                const earlier = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                    beforeEventId: latest.previousCursor,
                    limit: 200,
                });
                assertEquals(earlier.events.length, 200);
                assertEquals(
                    earlier.events.some((event) => latest.events.some((next) => event.eventId === next.eventId)),
                    false,
                );
                setModelResponseFactory(fixture.recordedModelResponse("I replied from Workspace."));
                const started = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    expectedGeneration: 1,
                    requestId: "long-history-message",
                    text: "Continue from my phone.",
                });
                assertEquals((await waitForOperation(service, started.operationId)).status, "completed");
                setModelResponseFactory(fixture.recordedModelResponse("Back at the terminal."));
                const result = await tui.runtime.promptUserTurn(tui.adoptedSessionId, {
                    initialRequest: "Continue here.",
                });
                assertEquals(result.ok, true);
                assertEquals(fixture.modelRequests.length, 2);
                assert(fixture.modelRequests[1].messages.includes("I replied from Workspace."));
                assert(fixture.modelRequests[1].messages.includes("Continue from my phone."));
                assertEquals(
                    fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId).generation.generation,
                    3,
                );
            } finally {
                await tui?.close();
                await service.runtime.closeAllSessionsWhenIdle();
                service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace steering reaches the running Agent once and appears in the conversation", async () => {
    await withRuntimeCommandFixture(
        "workspace-steering-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            let release = () => {};
            const held = new Promise((resolve) => {
                release = resolve;
            });
            let modelStarted = false;
            try {
                setModelResponseFactories([
                    async (context) => {
                        if (!modelStarted) {
                            modelStarted = true;
                            await held;
                        }
                        return fixture.recordedModelResponse("Starting your work.")(context);
                    },
                    fixture.recordedModelResponse("Responding to your direction."),
                ]);
                const started = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    requestId: "start-steer-turn",
                    expectedGeneration: 0,
                    text: "Start working.",
                });
                for (let index = 0; index < 400 && !modelStarted; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(modelStarted, JSON.stringify(service.getOperation(started.operationId)));
                const request = {
                    projectId: fixture.project.projectId,
                    operationId: started.operationId,
                    requestId: "steer-once",
                    text: "Use the existing implementation.",
                    images: [],
                };
                const results = await Promise.all([service.steerOperation(request), service.steerOperation(request)]);
                assertEquals(
                    results.map((result) => result.queued),
                    [true, true],
                );
                const live = await service.liveSession(fixture.project.projectId, fixture.session.runwieldSessionId);
                assertEquals(live.operation.queuedMessages.filter((message) => message.delivery === "steer").length, 1);
                release();
                assertEquals((await waitForOperation(service, started.operationId)).status, "completed");
                assertEquals(fixture.modelRequests.length, 2);
                assert(fixture.modelRequests[1].messages.includes("Use the existing implementation."));
                const timeline = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                });
                assertEquals(
                    timeline.events.filter((event) => event.type === "user_message" && event.text === request.text)
                        .length,
                    1,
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
