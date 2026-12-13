import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
// @ts-nocheck: Owner-service result records have implicit types.
// @ts-nocheck: Owner-service result records have implicit types.
import { collectProcessOutput } from "../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../test-support/runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { makeTempFile } from "../../test-support/temp-file.ts";
import { test } from "node:test";
import { createHash } from "node:crypto";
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
import { makeManagedSessionFixture } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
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

type OperationSnapshot = ReturnType<WorkspaceSessionContinuationService["getOperation"]>;

async function waitForRunningOperation(
    service: WorkspaceSessionContinuationService,
    operationId: string,
    ready: (operation: OperationSnapshot) => boolean,
) {
    for (let attempt = 0; attempt < 400; attempt++) {
        const operation = service.getOperation(operationId);
        assertEquals(operation.status, "running", JSON.stringify(operation));
        if (ready(operation)) return operation;
        await Bun.sleep(10);
    }
    throw new Error(`Operation ${operationId} was not ready: ${JSON.stringify(service.getOperation(operationId))}`);
}

test("Workspace saves a retried continuation once and an independent reader resumes from its cursor", async () => {
    await withRuntimeCommandFixture(
        "workspace-continuation-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            const observer = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            const identity = {
                projectId: fixture.project.projectId,
                runwieldSessionId: fixture.session.runwieldSessionId,
            };
            try {
                setModelResponseFactory(fixture.recordedModelResponse("Workspace turn."));
                const initial = await observer.timeline(identity.runwieldSessionId, { projectId: identity.projectId });
                assertEquals(initial.snapshot.sessionStats, {
                    userMessages: 1,
                    assistantMessages: 1,
                    toolCalls: 0,
                    compactionCount: 0,
                });
                assert(initial.nextCursor);
                assertEquals(
                    (await observer.discoverSessionOperations(identity.projectId, identity.runwieldSessionId)).targets,
                    [],
                );
                const request = {
                    ...identity,
                    requestId: "continue-once",
                    deviceId: "workspace-device",
                    text: "Continue from Workspace.",
                };
                const [started, duplicate] = await Promise.all([
                    service.startContinuation(request),
                    service.startContinuation(request),
                ]);
                assertEquals(duplicate.operationId, started.operationId);
                const completed = await waitForOperation(service, started.operationId);
                assertEquals(completed.status, "completed", JSON.stringify(completed));
                assertEquals(completed.runwieldSessionId, identity.runwieldSessionId);
                assertEquals(fixture.modelRequests.length, 1);

                const resumed = await observer.timeline(identity.runwieldSessionId, {
                    projectId: identity.projectId,
                    cursorEventId: initial.nextCursor,
                });
                assert(!resumed.events.some((event) => initial.events.some((old) => old.eventId === event.eventId)));
                assertEquals(
                    resumed.events.filter((event) => event.type === "user_message").map(({ text }) => text),
                    [request.text],
                );
                assert(JSON.stringify(resumed.events).includes("Workspace turn."));
                const recovered = await observer.startContinuation(request);
                assertEquals(recovered.operationId, started.operationId);
                assertEquals(recovered.status, "completed");
                assertEquals(recovered.runwieldSessionId, identity.runwieldSessionId);
                assertEquals(fixture.modelRequests.length, 1);
            } finally {
                await service.close();
                await observer.close();
                service.store.close();
                observer.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace replays a continuation receipt written by an older Workspace", async () => {
    await withRuntimeCommandFixture("workspace-legacy-continuation-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const store = fixture.openStore();
        const service = new WorkspaceSessionContinuationService({ store });
        try {
            const { projectId } = fixture.project;
            const { runwieldSessionId } = fixture.session;
            const requestId = "old-continuation";
            const expectedGeneration = 5;
            const text = "Continue from Workspace.";
            const requestHash = createHash("sha256")
                .update(
                    JSON.stringify({
                        kind: "continuation",
                        session: runwieldSessionId,
                        expectedGeneration,
                        text,
                        images: [],
                    }),
                )
                .digest("hex");
            const receipt = store.createOrGetOperationReceipt({
                projectId,
                runwieldSessionId,
                requestId,
                requestHash,
                kind: "continuation",
            });
            store.updateOperationReceipt(receipt.operationId, { status: "completed" });
            const submit = (agentName?: string) =>
                ownerSessionContinuationStartApi({
                    req: new Request("http://workspace.local", {
                        method: "POST",
                        body: JSON.stringify({ requestId, expectedGeneration, text, agentName }),
                    }),
                    params: { projectId, runwieldSessionId },
                    state: { store, sessionContinuation: service },
                });
            const retry = await submit();
            assertEquals(retry.status, 202, await retry.clone().text());
            const result = await retry.json();
            assertEquals(result.operationId, receipt.operationId);
            assertEquals(result.status, "completed");
            const changed = await submit("guide");
            assertEquals(changed.status, 409);
            assertEquals((await changed.json()).error, "Operation request id was reused with different input");
        } finally {
            await service.close();
            store.close();
            await fixture.cleanup();
        }
    });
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
                    requestId: "retired-model-blocked",
                    text: "Continue without changing the model.",
                });
                const failure = await waitForOperation(service, blocked.operationId);
                assertEquals(failure.status, "failed");
                assert(JSON.stringify(failure).includes("Antigravity (agy-cli) was removed"));
                assertEquals(fixture.modelRequests.length, 0);

                assertEquals(JSON.stringify(timeline.events).includes("Historical reply."), true);
                const recovered = await service.startContinuation({
                    ...identity,
                    provider: "runtime-command-fixture",
                    model: "fixture-model",
                    requestId: "replacement-model-continued",
                    text: "Continue on my selected model.",
                });
                assertEquals((await waitForOperation(service, recovered.operationId)).status, "completed");
                assertEquals(fixture.modelRequests.length, 1);
            } finally {
                await service.close();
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
                assert(options.commands.some((command) => command.name === "model"));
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
                const identity = {
                    projectId: fixture.project.projectId,
                    runwieldSessionId: completed.runwieldSessionId,
                };
                const continuation = await service.startContinuation({
                    ...identity,
                    provider: "runtime-command-fixture",
                    model: "fixture-model",
                    thinkingLevel: "low",
                    requestId: "manual-follow-up",
                    text: "Continue here.",
                });
                assertEquals((await waitForOperation(service, continuation.operationId)).status, "completed");
                timeline = await readTimeline();
                assertEquals(timeline.snapshot.model, "fixture-model");
                assertEquals(timeline.snapshot.thinkingLevel, "low");
                const sameAgent = await service.startContinuation({
                    ...identity,
                    requestId: "same-agent-follow-up",
                    text: "Keep my choices.",
                });
                assertEquals((await waitForOperation(service, sameAgent.operationId)).status, "completed");
                timeline = await readTimeline();
                assertEquals(timeline.snapshot.model, "fixture-model");
                assertEquals(timeline.snapshot.thinkingLevel, "low");
                const changedAgent = await service.startContinuation({
                    ...identity,
                    agentName: primaryAgentIds.GUIDE,
                    requestId: "agent-change",
                    text: "Continue with Guide.",
                });
                assertEquals((await waitForOperation(service, changedAgent.operationId)).status, "completed");
                timeline = await readTimeline();
                assertEquals(timeline.snapshot.activeAgent, primaryAgentIds.GUIDE);
                assertEquals(timeline.snapshot.model, "alternate-model");
                assertEquals(timeline.snapshot.thinkingLevel, "medium");
            } finally {
                await service.close();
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
            const releaseTurn = Promise.withResolvers<void>();
            let modelStarted = false;
            try {
                setModelResponseFactory(async (context) => {
                    modelStarted = true;
                    await releaseTurn.promise;
                    return fixture.recordedModelResponse("Workspace turn after staged config.")(context);
                });
                const identity = {
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                };
                const started = await service.startContinuation({
                    ...identity,
                    requestId: "stage-agent-during-turn",
                    deviceId: "workspace-device",
                    text: "Continue while settings change.",
                });
                const operation = await waitForRunningOperation(service, started.operationId, () => modelStarted);
                assert(operation.selection);
                const target = { ...identity, operationId: started.operationId, selection: operation.selection };
                await assertRejects(
                    () =>
                        service.configureSession({
                            ...target,
                            selection: undefined,
                            agentName: primaryAgentIds.ROUTER,
                        }),
                    Error,
                    "selected running agent has changed",
                );
                const staged = await service.configureSession({ ...target, agentName: primaryAgentIds.ROUTER });
                assertEquals(staged.status, "staged");
                assertEquals(staged.pendingConfiguration?.agentName, primaryAgentIds.ROUTER);
                assertEquals(
                    service.getOperation(started.operationId).pendingConfiguration?.agentName,
                    primaryAgentIds.ROUTER,
                );

                const thinkingChanged = await service.configureSession({ ...target, thinkingLevel: "low" });
                assertEquals(thinkingChanged.status, "staged");
                assertEquals(thinkingChanged.pendingConfiguration?.agentName, primaryAgentIds.ROUTER);

                releaseTurn.resolve();
                const completed = await waitForOperation(service, started.operationId);
                assertEquals(completed.status, "completed", JSON.stringify(completed));
                assertEquals(completed.pendingConfiguration, null);
                const timeline = await service.timeline(fixture.session.runwieldSessionId, {
                    projectId: fixture.project.projectId,
                    limit: 20,
                });
                assertEquals(timeline.snapshot.activeAgent, primaryAgentIds.ROUTER);
                assertEquals(timeline.snapshot.thinkingLevel, "low");
            } finally {
                releaseTurn.resolve();
                await service.close();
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
            const store = openOwnerCoordinationStore({
                dbPath: ${JSON.stringify(fixture.dbPath)},
                sessionBaseDir: ${JSON.stringify(fixture.sessionBaseDir)},
            });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "tui" });
            const opened = await runtime.resumeSession({
                cwd: ${JSON.stringify(projectRoot)},
                sessionId: ${JSON.stringify(fixture.session.runwieldSessionId)},
            });
            if (!opened) throw new Error("The saved Session did not open.");
            let dismissed = false;
            runtime.setInteractionAdapter(opened.sessionId, {
                supportsInteraction: () => true,
                requestInteraction: (_request, signal) => new Promise(resolve => {
                    signal.addEventListener("abort", () => { dismissed = true; resolve({ outcome: "canceled" }); }, { once: true });
                }),
            });
            try {
                const answer = await runtime.requestInteraction(opened.sessionId, { type: "text", prompt: "What should we build?" });
                console.log(JSON.stringify({ answer, dismissed }));
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        `;
        const child = spawnNativeProcess(process.execPath, {
            args: runtimeSourceArgs(["eval", code]),
            cwd: projectRoot,
            stdout: "piped",
            stderr: "piped",
            stdin: "null",
        });
        const outputPromise = collectProcessOutput(child);
        let finished = false;
        try {
            const identity = {
                projectId: fixture.project.projectId,
                runwieldSessionId: fixture.session.runwieldSessionId,
            };
            let selection;
            for (let index = 0; index < 200 && !selection; index++) {
                ({
                    targets: [selection],
                } = await service.discoverSessionOperations(identity.projectId, identity.runwieldSessionId));
                if (!selection) await Bun.sleep(10);
            }
            assert(selection, "Workspace should discover the separate TUI execution.");
            const operation = await service.attachSessionOperation(
                identity.projectId,
                identity.runwieldSessionId,
                selection,
            );
            assertEquals(operation.remote, true);
            let question = operation.liveInteraction;
            for (let index = 0; index < 200 && !question; index++) {
                await Bun.sleep(10);
                question = service.getOperation(operation.operationId).liveInteraction;
            }
            assert(question, "The TUI question should appear in Workspace.");
            assertEquals(question.request.prompt, "What should we build?");
            const answer = {
                ...identity,
                selection,
                operationId: operation.operationId,
                interactionId: question.interactionId,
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
            assertEquals((await waitForOperation(service, operation.operationId)).status, "completed");
            assertEquals(
                (await service.discoverSessionOperations(identity.projectId, identity.runwieldSessionId)).targets,
                [],
            );
            await assertRejects(
                () => service.answerInteraction({ ...answer, requestId: "late-answer" }),
                Error,
                "no longer available",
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
            await service.close();
            service.store.close();
            await fixture.cleanup();
        }
    });
});

test("long Workspace history stays sendable and the TUI sees the new conversation on reopen", async () => {
    await withRuntimeCommandFixture(
        "workspace-long-history-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            const tuiStore = fixture.openStore();
            const tui = createSessionRuntime({ sessionStore: tuiStore, ownerProcessKind: "tui" });
            const openInTui = () =>
                tui.resumeSession({ cwd: projectRoot, sessionId: fixture.session.runwieldSessionId });
            try {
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
                const firstOpen = await openInTui();
                assert(firstOpen);
                assert(JSON.stringify(firstOpen.replayEvents).includes("History message 1699"));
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
                    requestId: "long-history-message",
                    text: "Continue from my phone.",
                });
                assertEquals((await waitForOperation(service, started.operationId)).status, "completed");
                setModelResponseFactory(fixture.recordedModelResponse("Back at the terminal."));
                await tui.closeSessionWhenIdle(firstOpen.sessionId);
                const reopened = await openInTui();
                assert(reopened);
                assert(JSON.stringify(reopened.replayEvents).includes("I replied from Workspace."));
                const result = await tui.promptUserTurn(reopened.sessionId, {
                    initialRequest: "Continue here.",
                });
                assertEquals(result.ok, true);
                assertEquals(fixture.modelRequests.length, 2);
                assert(fixture.modelRequests[1].messages.includes("I replied from Workspace."));
                assert(fixture.modelRequests[1].messages.includes("Continue from my phone."));
            } finally {
                await tui.closeAllSessionsWhenIdle();
                tuiStore.close();
                await service.close();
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
            const held = Promise.withResolvers<void>();
            let modelStarted = false;
            try {
                setModelResponseFactories([
                    async (context) => {
                        modelStarted = true;
                        await held.promise;
                        return fixture.recordedModelResponse("Starting your work.")(context);
                    },
                    fixture.recordedModelResponse("Responding to your direction."),
                ]);
                const started = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    requestId: "start-steer-turn",
                    text: "Start working.",
                });
                const operation = await waitForRunningOperation(service, started.operationId, () => modelStarted);
                assert(operation.selection);
                const request = {
                    projectId: fixture.project.projectId,
                    operationId: started.operationId,
                    selection: operation.selection,
                    requestId: "steer-once",
                    text: "Use the existing implementation.",
                    images: [],
                };
                const results = await Promise.all([service.steerOperation(request), service.steerOperation(request)]);
                assertEquals(
                    results.map((result) => result.queued),
                    [true, true],
                );
                const live = service.getOperation(started.operationId);
                assertEquals(live.queuedMessages.filter((message) => message.delivery === "steer").length, 1);
                held.resolve();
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
                held.resolve();
                await service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});
