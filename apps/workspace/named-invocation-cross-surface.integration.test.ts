import { projectGit, projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { manifestPath } from "@runwield/session-files";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { listPersistedRootSessions } from "@runwield/session-runtime/persistence/host";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { git } from "../../test-support/git-test-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionOptionsApi } from "./routes/owner-session-api.ts";
import { Container, TuiMainScreen } from "@earendil-works/pi-tui";
import { VirtualTerminal } from "../tui/testing/virtual-terminal.ts";
import { createUiApi } from "../tui/api.ts";
import { SpinnerBlock } from "../tui/blocks.ts";
import { initRunWieldTheme } from "@runwield/terminal-theme";
import { runScopedSubmitHandoffLoop } from "../tui/chat-session.ts";
import { startRunWieldAcpServer } from "../cli/cmd/acp/server.ts";

interface NamedInvocationProfile {
    agentName?: string;
    model?: string;
    thinkingLevel?: string;
}

interface NamedInvocationPayload {
    expansionDigest?: string;
    profile?: NamedInvocationProfile;
}

interface TranscriptEntry {
    id?: string;
    parentId?: string;
    type?: string;
    customType?: string;
    provider?: string;
    modelId?: string;
    data?: NamedInvocationPayload & { agentName?: string };
    message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
    targetId?: string;
    replacement?: { content?: Array<{ type?: string; text?: string }> } | null;
}

interface CommandOptionsResponse {
    commands: { name: string; description: string }[];
}

interface SurfaceEventSummary {
    type: string;
    text?: string;
    agentName?: string;
    model?: string;
    thinkingLevel?: string;
}

interface RuntimeSurfaceEvent {
    type?: string;
    text?: string;
    delta?: string;
    agentName?: string;
    model?: string;
    provider?: string;
    thinkingLevel?: string;
}

interface AcpUpdate {
    sessionUpdate?: string;
    content?: { text?: string };
    _meta?: { runwield?: JsonMap };
}

interface SurfaceSummary {
    surface: string;
    events: SurfaceEventSummary[];
    digest: string;
    profile: NamedInvocationProfile;
    result: string;
    activeAgent: string;
    activeModel: string;
}

interface TestServerHandle {
    inputWriter: WritableStreamDefaultWriter<Uint8Array>;
    outputReader: ReadableStreamDefaultReader<Uint8Array>;
    connection: ReturnType<typeof startRunWieldAcpServer>;
}

type JsonValue = string | number | boolean | null | JsonValue[] | JsonMap;

interface JsonMap {
    [key: string]: JsonValue;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const compactInvocation = "/cross-surface compare surfaces";
const expectedDisplayedInvocation = "Cross-surface expansion: {{input}}\n\ncompare surfaces";
const expectedProfile = {
    agentName: "operator",
    model: "runtime-command-fixture/alternate-fixture-model",
    thinkingLevel: "off",
};
const expectedAssistantText = "cross-surface done";

async function writeCrossSurfacePrompt(projectRoot: string): Promise<void> {
    const promptDir = join(projectRoot, ".wld", "prompts");
    await fsMkdir(promptDir, { recursive: true });
    await fsWriteFile(
        join(promptDir, "cross-surface.md"),
        [
            "---",
            "agent: operator",
            "model: runtime-command-fixture/alternate-fixture-model",
            "thinkingLevel: off",
            "---",
            "Cross-surface expansion: {{input}}",
        ].join("\n"),
    );
}

async function readTranscriptSummary(transcriptPath: string): Promise<{
    payload: NamedInvocationPayload;
    activeAgent: string;
    activeModel: string;
}> {
    const text = await fsReadFile(transcriptPath, "utf8");
    assertStringIncludes(text, compactInvocation);
    const entries = text
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as TranscriptEntry);
    const namedEntries = entries.filter(
        (entry) => entry.type === "custom" && entry.customType === "runwield.named_invocation",
    );
    const namedEntry = namedEntries.at(-1);
    const payload = namedEntry?.data;
    if (!payload) throw new Error(`No named invocation payload found in ${transcriptPath}`);
    const userEntry = entries.find(
        (entry) => entry.type === "message" && entry.parentId === namedEntry?.id && entry.message?.role === "user",
    );
    assertEquals(userEntry?.message?.content, [{ type: "text", text: compactInvocation }]);
    const contextEdit = entries.find((entry) => entry.type === "context_edit" && entry.targetId === userEntry?.id);
    assertEquals(contextEdit?.replacement?.content, [{ type: "text", text: expectedDisplayedInvocation }]);
    let activeAgent = "";
    let activeModel = "";
    for (const entry of entries) {
        if (entry.type === "custom" && entry.customType === "runwield.active_agent") {
            activeAgent = entry.data?.agentName || "";
        }
        if (entry.type === "model_change") {
            activeModel = `${entry.provider || ""}/${entry.modelId || ""}`;
        }
    }
    return { payload, activeAgent, activeModel };
}

async function transcriptPathForSession(projectRoot: string, sessionId: string): Promise<string> {
    const sessions = await listPersistedRootSessions(projectRoot);
    const session = sessions.find((candidate) => candidate.id === sessionId);
    if (!session?.path) throw new Error(`No transcript found for ${sessionId}`);
    return session.path;
}

function normalizeModelValue(model: string | undefined, provider: string | undefined = undefined): string {
    if (!model) return "";
    if (provider && !model.includes("/")) return `${provider}/${model}`;
    return model;
}

function runtimeSurfaceEvents(events: RuntimeSurfaceEvent[]): SurfaceEventSummary[] {
    const summaries: SurfaceEventSummary[] = [];
    let sawUser = false;
    let sawAgent = false;
    let sawModel = false;
    let sawThinking = false;
    let sawAssistant = false;
    for (const event of events) {
        if (!sawUser && event.type === "user_message" && event.text === expectedDisplayedInvocation) {
            summaries.push({ type: "user_message", text: event.text });
            sawUser = true;
            continue;
        }
        if (!sawAgent && event.type === "agent_changed" && event.agentName === expectedProfile.agentName) {
            summaries.push({
                type: "agent_changed",
                agentName: event.agentName,
                model: normalizeModelValue(event.model, event.provider),
            });
            sawAgent = true;
            continue;
        }
        const model = normalizeModelValue(event.model, event.provider);
        if (!sawModel && event.type === "model_changed" && model === expectedProfile.model) {
            summaries.push({ type: "model_changed", model });
            sawModel = true;
            continue;
        }
        if (
            !sawThinking &&
            event.type === "thinking_level_changed" &&
            event.thinkingLevel === expectedProfile.thinkingLevel
        ) {
            summaries.push({ type: "thinking_level_changed", thinkingLevel: event.thinkingLevel });
            sawThinking = true;
            continue;
        }
        if (!sawAssistant && event.type === "assistant_text_delta" && event.delta) {
            summaries.push({ type: "assistant_text_delta" });
            sawAssistant = true;
        }
    }
    return summaries;
}

function runtimeAssistantText(events: RuntimeSurfaceEvent[]): string {
    return events
        .filter((event) => event.type === "assistant_text_delta")
        .map((event) => event.delta || "")
        .join("");
}

function getAcpUpdate(message: JsonMap): AcpUpdate | undefined {
    const params = message.params as { update?: AcpUpdate } | undefined;
    return params?.update;
}

function metaString(meta: JsonMap | undefined, key: string): string {
    const value = meta?.[key];
    return typeof value === "string" ? value : "";
}

function acpSurfaceEvents(messages: JsonMap[]): SurfaceEventSummary[] {
    const summaries: SurfaceEventSummary[] = [];
    let sawUser = false;
    let sawAgent = false;
    let sawModel = false;
    let sawThinking = false;
    let sawAssistant = false;
    for (const message of messages) {
        const update = getAcpUpdate(message);
        const meta = update?._meta?.runwield;
        const contentText = update?.content?.text || "";
        if (!sawUser && update?.sessionUpdate === "user_message_chunk" && contentText === expectedDisplayedInvocation) {
            summaries.push({ type: "user_message", text: contentText });
            sawUser = true;
            continue;
        }
        if (!sawAgent && meta?.type === "agent_changed") {
            const agentName = metaString(meta, "agentName");
            if (agentName === expectedProfile.agentName) {
                summaries.push({
                    type: "agent_changed",
                    agentName,
                    model: normalizeModelValue(metaString(meta, "model")),
                });
                sawAgent = true;
                continue;
            }
        }
        if (!sawModel && meta?.type === "model_changed") {
            const model = normalizeModelValue(metaString(meta, "model"), metaString(meta, "provider"));
            if (model === expectedProfile.model) {
                summaries.push({ type: "model_changed", model });
                sawModel = true;
                continue;
            }
        }
        if (!sawThinking && meta?.type === "thinking_level_changed") {
            const thinkingLevel = metaString(meta, "thinkingLevel");
            if (thinkingLevel === expectedProfile.thinkingLevel) {
                summaries.push({ type: "thinking_level_changed", thinkingLevel });
                sawThinking = true;
                continue;
            }
        }
        if (!sawAssistant && update?.sessionUpdate === "agent_message_chunk" && meta?.messageKind === "assistant") {
            summaries.push({ type: "assistant_text_delta" });
            sawAssistant = true;
        }
    }
    return summaries;
}

function acpAssistantText(messages: JsonMap[]): string {
    return messages
        .map((message) => {
            const params = message.params as
                | {
                      update?: { sessionUpdate?: string; content?: { text?: string }; _meta?: { runwield?: JsonMap } };
                  }
                | undefined;
            const update = params?.update;
            if (update?.sessionUpdate !== "agent_message_chunk") return "";
            if (update?._meta?.runwield?.messageKind !== "assistant") return "";
            return update.content?.text || "";
        })
        .join("");
}

function normalizedProfile(profile: NamedInvocationProfile | undefined): NamedInvocationProfile {
    return {
        agentName: profile?.agentName || "",
        model: profile?.model || "",
        thinkingLevel: profile?.thinkingLevel || "",
    };
}

function startTestServer(): TestServerHandle {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const connection = startRunWieldAcpServer({ readable: input.readable, writable: output.writable });
    return {
        inputWriter: input.writable.getWriter(),
        outputReader: output.readable.getReader(),
        connection,
    };
}

async function sendMessage(handle: TestServerHandle, message: JsonMap): Promise<void> {
    await handle.inputWriter.write(encoder.encode(`${JSON.stringify(message)}\n`));
}

async function readMessage(handle: TestServerHandle): Promise<JsonMap> {
    const chunk = await handle.outputReader.read();
    assert(!chunk.done, "server should write a message");
    return JSON.parse(decoder.decode(chunk.value).trim().split("\n")[0]) as JsonMap;
}

async function readThroughResponse(
    handle: TestServerHandle,
    requestId: string,
): Promise<{ response: JsonMap; messages: JsonMap[] }> {
    const messages: JsonMap[] = [];
    for (let index = 0; index < 80; index += 1) {
        const message = await readMessage(handle);
        messages.push(message);
        if (message.id === requestId) return { response: message, messages };
    }
    throw new Error(`ACP response ${requestId} was not received`);
}

async function closeTestServer(handle: TestServerHandle): Promise<void> {
    await handle.inputWriter.close();
    handle.connection.close();
    await handle.connection.closed;
    handle.outputReader.releaseLock();
}

async function runTuiSurface(projectRoot: string): Promise<SurfaceSummary> {
    initRunWieldTheme();
    const terminal = new VirtualTerminal();
    const tui = new TuiMainScreen(terminal);
    const messages = new Container();
    const uiAPI = createUiApi(null, tui, messages, new SpinnerBlock());
    const runtime = createSessionRuntime();
    const events: RuntimeSurfaceEvent[] = [];
    try {
        const created = await runtime.createSession({ cwd: projectRoot });
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            events.push(event);
        });
        await runScopedSubmitHandoffLoop({
            runtime,
            sessionId: created.sessionId,
            uiAPI,
            initialRequest: compactInvocation,
            initialImages: [],
        });
        const after = runtime.getSessionSnapshot(created.sessionId);
        const transcriptPath = await transcriptPathForSession(projectRoot, after?.sessionManagerId || "");
        const transcript = await readTranscriptSummary(transcriptPath);
        return {
            surface: "tui",
            events: runtimeSurfaceEvents(events),
            digest: transcript.payload.expansionDigest || "",
            profile: normalizedProfile(transcript.payload.profile),
            result: runtimeAssistantText(events),
            activeAgent: transcript.activeAgent,
            activeModel: transcript.activeModel,
        };
    } finally {
        await runtime.closeAllSessionsWhenIdle?.();
        tui.stop();
    }
}

async function runWorkspaceSurface(projectRoot: string): Promise<SurfaceSummary> {
    const store = openOwnerCoordinationStore();
    const service = new WorkspaceSessionContinuationService({ store });
    try {
        const project = store.projects.register({ root: projectRoot });
        const created = await service.createSession({
            projectId: project.projectId,
            requestId: "workspace-cross-surface",
            text: compactInvocation,
        });
        let operation = service.getOperation(created.operationId);
        for (let attempt = 0; operation?.status === "running" && attempt < 100; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            operation = service.getOperation(created.operationId);
        }
        if (!operation || operation.status === "running") throw new Error("Workspace operation did not finish");
        if (!operation.runwieldSessionId) throw new Error("Workspace operation did not record a Session id");
        const segment = store.getCurrentSessionSegment(operation.runwieldSessionId);
        if (!segment) throw new Error("Workspace operation did not record a current segment");
        const transcript = await readTranscriptSummary(segment.transcriptPath);
        const history = await service.timeline(operation.runwieldSessionId, { projectId: project.projectId });
        assertStringIncludes(JSON.stringify(history.events), expectedAssistantText);
        assertEquals(operation.events, []);
        return {
            surface: "workspace",
            events: runtimeSurfaceEvents(operation.events),
            digest: transcript.payload.expansionDigest || "",
            profile: normalizedProfile(transcript.payload.profile),
            result: expectedAssistantText,
            activeAgent: transcript.activeAgent,
            activeModel: transcript.activeModel,
        };
    } finally {
        service.close();
        store.close();
    }
}

async function runAcpSurface(projectRoot: string): Promise<SurfaceSummary> {
    const handle = startTestServer();
    try {
        await sendMessage(handle, {
            jsonrpc: "2.0",
            id: "initialize",
            method: "initialize",
            params: { protocolVersion: 1, clientCapabilities: {} },
        });
        const initialization = await readMessage(handle);
        assert(initialization.result, JSON.stringify(initialization));
        await sendMessage(handle, {
            jsonrpc: "2.0",
            id: "new",
            method: "session/new",
            params: { cwd: projectRoot, mcpServers: [] },
        });
        const newResponse = await readMessage(handle);
        const newResult = newResponse.result as {
            sessionId?: string;
            _meta?: { runwield?: { persistedSessionId?: string } };
        };
        const acpSessionId = newResult.sessionId || "";
        const persistedSessionId = newResult._meta?.runwield?.persistedSessionId || "";
        await sendMessage(handle, {
            jsonrpc: "2.0",
            id: "prompt",
            method: "session/prompt",
            params: { sessionId: acpSessionId, prompt: [{ type: "text", text: compactInvocation }] },
        });
        const { response, messages } = await readThroughResponse(handle, "prompt");
        const result = response.result as { stopReason?: string } | undefined;
        assertEquals(result?.stopReason, "end_turn");
        const transcriptPath = await transcriptPathForSession(projectRoot, persistedSessionId);
        const transcript = await readTranscriptSummary(transcriptPath);
        return {
            surface: "acp",
            events: acpSurfaceEvents(messages),
            digest: transcript.payload.expansionDigest || "",
            profile: normalizedProfile(transcript.payload.profile),
            result: acpAssistantText(messages),
            activeAgent: transcript.activeAgent,
            activeModel: transcript.activeModel,
        };
    } finally {
        await closeTestServer(handle);
    }
}

test("named invocation fixture matches TUI, Workspace, and ACP surfaces", async () => {
    await withRuntimeCommandFixture(
        "named-invocation-cross-surface-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await writeCrossSurfacePrompt(projectRoot);
            const requests: string[] = [];
            setModelResponseFactories([
                (context: TranscriptContext) => {
                    requests.push(JSON.stringify(context.messages));
                    return fauxAssistantMessage(fauxText(expectedAssistantText));
                },
                (context: TranscriptContext) => {
                    requests.push(JSON.stringify(context.messages));
                    return fauxAssistantMessage(fauxText(expectedAssistantText));
                },
                (context: TranscriptContext) => {
                    requests.push(JSON.stringify(context.messages));
                    return fauxAssistantMessage(fauxText(expectedAssistantText));
                },
            ]);

            const summaries = [
                await runTuiSurface(projectRoot),
                await runWorkspaceSurface(projectRoot),
                await runAcpSurface(projectRoot),
            ];
            assertEquals(new Set(summaries.map((summary) => summary.digest)).size, 1);
            assertEquals(summaries.find((summary) => summary.surface === "acp")?.events, summaries[0].events);
            assertEquals(new Set(summaries.map((summary) => JSON.stringify(summary.profile))).size, 1);
            assertEquals(new Set(summaries.map((summary) => summary.result)).size, 1);
            assertEquals(new Set(summaries.map((summary) => summary.activeAgent)).size, 1);
            assertEquals(new Set(summaries.map((summary) => summary.activeModel)).size, 1);
            for (const summary of summaries) {
                const expectedEvents: SurfaceEventSummary[] = [
                    { type: "model_changed", model: expectedProfile.model },
                    { type: "thinking_level_changed", thinkingLevel: expectedProfile.thinkingLevel },
                    { type: "user_message", text: expectedDisplayedInvocation },
                    { type: "assistant_text_delta" },
                ];
                expectedEvents.unshift({
                    type: "agent_changed",
                    agentName: expectedProfile.agentName,
                    model: expectedProfile.model,
                });
                if (summary.surface !== "workspace") assertEquals(summary.events, expectedEvents);
                assertEquals(summary.profile, expectedProfile);
                assertEquals(summary.result, expectedAssistantText);
                assertEquals(summary.activeAgent, "operator");
                assertEquals(summary.activeModel, expectedProfile.model);
            }
            assertEquals(requests.length, 3);
            for (const request of requests) {
                assertStringIncludes(request, "Cross-surface expansion: {{input}}\\n\\ncompare surfaces");
                assert(!request.includes(compactInvocation));
            }
        },
        { additionalModels: [{ id: "alternate-fixture-model", name: "Alternate Fixture Model" }] },
    );
});

test("Workspace lists and invokes the active execution checkout's commands", async () => {
    await withRuntimeCommandFixture(
        "workspace-selected-checkout-commands-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await git(projectRoot, [
                "-c",
                "user.name=RunWield",
                "-c",
                "user.email=runwield@example.test",
                "commit",
                "--allow-empty",
                "-m",
                "Start project",
            ]);
            const executionRoot = join(projectRoot, "..", "execution");
            const saved = await projects.open(projectRoot);
            const { plans } = openPlanStore(saved);
            const heldPlan = await plans.write({ name: "checkout-command-fixture", body: "# Command catalog" });
            const heldPlanId = heldPlan.id;
            const heldAttempt = await projectGit.prepareWorktree(saved, heldPlanId, "main");
            const heldCheckout = heldAttempt.path;
            const alternateCheckout = join(projectRoot, "..", "same-segment");
            const alternateRoot = join(alternateCheckout, "selected-directory");
            const rolloverRoot = join(projectRoot, "..", "rollover");
            await git(projectRoot, ["worktree", "add", "-b", "execution", executionRoot]);
            await git(projectRoot, ["worktree", "add", "-b", "same-segment", alternateCheckout]);
            await git(projectRoot, ["worktree", "add", "-b", "rollover", rolloverRoot]);
            for (const [cwd, description] of [
                [projectRoot, "Primary checkout prompt"],
                [executionRoot, "Execution checkout prompt"],
                [heldCheckout, "Uncheckpointed execution prompt"],
                [alternateRoot, "Same-segment checkout prompt"],
                [rolloverRoot, "Committed rollover prompt"],
            ]) {
                await fsMkdir(join(cwd, ".wld", "prompts"), { recursive: true });
                await fsWriteFile(
                    join(cwd, ".wld", "prompts", "checkout.md"),
                    `---\nagent: engineer\n---\n${description}`,
                );
            }
            await fsWriteFile(
                join(executionRoot, ".wld", "prompts", "execution-only.md"),
                "Only in the execution checkout",
            );
            for (const [cwd, body] of [
                [projectRoot, "Primary skill instructions"],
                [executionRoot, "Prior execution skill instructions"],
                [heldCheckout, "Held execution skill instructions"],
            ]) {
                const path = join(cwd, ".wld", "skills", "verify-checkout");
                await fsMkdir(path, { recursive: true });
                await fsWriteFile(
                    join(path, "SKILL.md"),
                    `---\nname: verify-checkout\ndescription: Check checkout scope\n---\n${body}`,
                );
            }
            const requests: string[] = [];
            const captureTurn = (context: TranscriptContext) => {
                requests.push(JSON.stringify(context.messages.findLast(({ role }) => role === "user")));
                return fauxAssistantMessage(fauxText("done"));
            };
            setModelResponseFactories([
                captureTurn,
                () => fauxAssistantMessage(fauxToolCall("hold_catalog_writer", {})),
                captureTurn,
                captureTurn,
                captureTurn,
                captureTurn,
            ]);
            const store = openOwnerCoordinationStore();
            const service = new WorkspaceSessionContinuationService({ store });
            const externalStore = openOwnerCoordinationStore();
            const external = new WorkspaceSessionContinuationService({ store: externalStore });
            try {
                const project = store.projects.register({ root: projectRoot });
                const { sessionId } = await service.runtime.createSession({ cwd: projectRoot, agentName: "engineer" });
                await service.runtime.promptUserTurn(sessionId, {
                    initialRequest: "Bootstrap this Session",
                    initialImages: [],
                });
                const workflow = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                    planName: "checkout-command-fixture",
                    executionCwd: executionRoot,
                    executionAgent: "engineer",
                    triageMeta: { classification: "QUICK_FIX" },
                });
                assertEquals(workflow.ok, true);
                const session = service.runtime.getSessionSnapshot(sessionId)?.managed;
                assert(session?.runwieldSessionId && session.generation !== null);
                const initialSegment = store.getCurrentSessionSegment(session.runwieldSessionId);
                assert(initialSegment);
                const requestOptions = (sessionId?: string, fromExternal = false) => {
                    const url = new URL("http://owner.test/session-options");
                    if (sessionId) url.searchParams.set("session", sessionId);
                    return ownerSessionOptionsApi({
                        url,
                        params: { projectId: project.projectId },
                        state: fromExternal
                            ? { store: externalStore, sessionContinuation: external }
                            : { store, sessionContinuation: service },
                    });
                };
                const list = async (sessionId?: string, fromExternal = false) => {
                    const response = await requestOptions(sessionId, fromExternal);
                    assertEquals(response.status, 200);
                    return ((await response.json()) as CommandOptionsResponse).commands;
                };
                const projectOptions = await list();
                assertEquals(
                    projectOptions.find(({ name }) => name === "checkout")?.description,
                    "Primary checkout prompt",
                );
                assertEquals(
                    projectOptions.some(({ name }) => name === "execution-only"),
                    false,
                );
                const nativeOptions = await service.runtime.listSessionPromptTemplates(sessionId);
                assertEquals(
                    nativeOptions.find(({ name }) => name === "checkout")?.description,
                    "Execution checkout prompt",
                );
                const options = await list(session.runwieldSessionId);
                assertEquals(options.find(({ name }) => name === "checkout")?.description, "Execution checkout prompt");
                assertEquals(
                    options.some(({ name }) => name === "execution-only"),
                    true,
                );
                const committedBeforeTool = store.readSessionManifest(
                    session.runwieldSessionId,
                    project.projectId,
                )?.generation;
                assert(committedBeforeTool);
                const toolStarted = Promise.withResolvers<void>();
                const releaseTool = Promise.withResolvers<void>();
                const moveDuringRead = Promise.withResolvers<boolean>();
                const movedDuringRead = Promise.withResolvers<void>();
                const held = service.runtime.promptUserTurn(sessionId, {
                    initialRequest: "Hold this native Session writer",
                    agentName: "engineer",
                    customTools: [
                        {
                            name: "hold_catalog_writer",
                            label: "Hold writer",
                            description: "Wait for the fixture to inspect the writer's selected checkout.",
                            parameters: Type.Object({}),
                            async execute() {
                                const changed = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                                    planName: "checkout-command-fixture",
                                    executionCwd: heldCheckout,
                                    executionAgent: "engineer",
                                    worktreeId: heldAttempt.id,
                                    worktreeBranch: heldAttempt.branch,
                                    triageMeta: { classification: "QUICK_FIX", planId: heldPlanId },
                                });
                                assertEquals(changed.ok, true);
                                toolStarted.resolve();
                                if (await moveDuringRead.promise) {
                                    const changedAgain = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                                        planName: "checkout-command-fixture",
                                        executionCwd: executionRoot,
                                        executionAgent: "engineer",
                                        triageMeta: { classification: "QUICK_FIX" },
                                    });
                                    assertEquals(changedAgain.ok, true);
                                    movedDuringRead.resolve();
                                }
                                await releaseTool.promise;
                                return { content: [{ type: "text", text: "Released" }], details: {} };
                            },
                        },
                    ],
                });
                try {
                    await Promise.race([
                        toolStarted.promise,
                        held.then((result) => {
                            throw new Error(`The writer did not enter the tool: ${JSON.stringify(result)}`);
                        }),
                    ]);
                    assertEquals(store.inspectSessionActivation(session.runwieldSessionId).activation?.state, "active");
                    assertEquals(
                        store.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId,
                        initialSegment.segmentId,
                    );
                    assertEquals(
                        service.runtime.getRuntimeActiveExecutionWorkflow(sessionId)?.executionCwd,
                        heldCheckout,
                    );
                    assertEquals(
                        store.readSessionManifest(session.runwieldSessionId, project.projectId)?.generation,
                        committedBeforeTool,
                    );
                    for (const fromExternal of [false, true]) {
                        assertEquals(
                            (await list(session.runwieldSessionId, fromExternal)).find(
                                ({ name }) => name === "checkout",
                            )?.description,
                            "Uncheckpointed execution prompt",
                        );
                    }
                    assertStringIncludes(
                        await service.runtime.expandSessionSkillCommand(sessionId, "verify-checkout"),
                        "Held execution skill instructions",
                    );
                    const liveBefore = await service.timeline(session.runwieldSessionId, {
                        projectId: project.projectId,
                    });
                    const heldOperationId = store.inspectSessionActivation(session.runwieldSessionId).activation
                        ?.operationId;
                    assert(heldOperationId);
                    assertEquals(liveBefore.state, "active");
                    assert("commandCatalogKey" in liveBefore && liveBefore.commandCatalogKey);
                    const parked = join(projectRoot, "..", "held-checkout-parked");
                    await fsRename(heldCheckout, parked);
                    try {
                        await fsMkdir(join(heldCheckout, ".wld", "prompts"), { recursive: true });
                        await git(heldCheckout, ["init", "-b", "foreign"]);
                        await fsWriteFile(
                            join(heldCheckout, ".wld", "prompts", "foreign.md"),
                            "Foreign checkout prompt",
                        );
                        assertEquals((await requestOptions(session.runwieldSessionId)).status, 400);
                        assertEquals((await requestOptions(session.runwieldSessionId, true)).status, 409);
                        await assertRejects(
                            () => service.runtime.listSessionPromptTemplates(sessionId),
                            Error,
                            "The Session checkout no longer belongs to this Project.",
                        );
                        assertEquals(
                            store.inspectSessionActivation(session.runwieldSessionId).activation?.state,
                            "active",
                        );
                    } finally {
                        await fsRm(heldCheckout, { recursive: true, force: true });
                        await fsRename(parked, heldCheckout);
                    }
                    await git(projectRoot, ["worktree", "move", heldCheckout, parked]);
                    await git(parked, ["checkout", "--detach"]);
                    await git(projectRoot, [
                        "worktree",
                        "add",
                        "-b",
                        "wrong-worktree",
                        heldCheckout,
                        heldAttempt.branch,
                    ]);
                    try {
                        assertEquals((await requestOptions(session.runwieldSessionId)).status, 400);
                        assertEquals((await requestOptions(session.runwieldSessionId, true)).status, 409);
                    } finally {
                        await git(projectRoot, ["worktree", "remove", heldCheckout]);
                        await git(parked, ["checkout", heldAttempt.branch]);
                        await git(projectRoot, ["worktree", "move", parked, heldCheckout]);
                    }
                    const reading = service.runtime.listCatalogedSessionCommands(
                        project.projectId,
                        session.runwieldSessionId,
                    );
                    moveDuringRead.resolve(true);
                    await Promise.race([
                        movedDuringRead.promise,
                        held.then(() => {
                            throw new Error("The live writer finished before changing its checkout.");
                        }),
                    ]);
                    assertEquals(
                        (await reading).templates.find(({ name }) => name === "checkout")?.description,
                        "Execution checkout prompt",
                    );
                    const liveAfter = await service.timeline(session.runwieldSessionId, {
                        projectId: project.projectId,
                    });
                    assertEquals(liveAfter.state, "active");
                    assertEquals(
                        store.inspectSessionActivation(session.runwieldSessionId).activation?.operationId,
                        heldOperationId,
                    );
                    assertEquals(liveAfter.generation, liveBefore.generation);
                    assert("commandCatalogKey" in liveAfter && liveAfter.commandCatalogKey);
                    assert(liveAfter.commandCatalogKey !== liveBefore.commandCatalogKey);
                } finally {
                    moveDuringRead.resolve(false);
                    releaseTool.resolve();
                    assertEquals((await held).ok, true);
                }
                assertEquals(
                    (await list(session.runwieldSessionId, true)).find(({ name }) => name === "checkout")?.description,
                    "Execution checkout prompt",
                );

                const otherWriter = async <T>(
                    operation: (writer: ReturnType<typeof createSessionRuntime>, id: string) => Promise<T>,
                ): Promise<T> => {
                    const writer = createSessionRuntime({ ownerProcessKind: "tui" });
                    try {
                        const saved = store.getSessionById(session.runwieldSessionId);
                        const generation = store.inspectSessionActivation(session.runwieldSessionId).generation;
                        assert(saved && generation);
                        const adopted = writer.adoptManagedSession({
                            session: saved,
                            generation: generation.generation,
                        });
                        return await operation(writer, adopted.sessionId);
                    } finally {
                        await writer.closeAllSessions();
                    }
                };
                const workflowAt = (cwd: string): Parameters<typeof service.runtime.setActiveExecutionWorkflow>[1] => ({
                    planName: "checkout-command-fixture",
                    executionCwd: cwd,
                    executionAgent: "engineer",
                    triageMeta: { classification: "QUICK_FIX" },
                });

                assertEquals(
                    (
                        await otherWriter((writer, id) =>
                            writer.setActiveExecutionWorkflow(id, workflowAt(alternateRoot)),
                        )
                    ).ok,
                    true,
                );
                assertEquals(
                    store.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId,
                    initialSegment.segmentId,
                );
                assertEquals(service.runtime.getRuntimeActiveExecutionWorkflow(sessionId)?.executionCwd, executionRoot);
                assertEquals(
                    (await list(session.runwieldSessionId)).find(({ name }) => name === "checkout")?.description,
                    "Same-segment checkout prompt",
                );
                assertEquals(
                    (
                        await service.runtime.promptUserTurn(sessionId, {
                            initialRequest: "/checkout use the changed planning segment",
                        })
                    ).ok,
                    true,
                );
                assertStringIncludes(requests.at(-1) || "", "Same-segment checkout prompt");

                assertEquals((await otherWriter((writer, id) => writer.clearActiveExecutionWorkflow(id))).ok, true);
                assertEquals(
                    store.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId,
                    initialSegment.segmentId,
                );
                assertEquals(
                    (await list(session.runwieldSessionId)).find(({ name }) => name === "checkout")?.description,
                    "Primary checkout prompt",
                );
                assertEquals(
                    (
                        await service.runtime.promptUserTurn(sessionId, {
                            initialRequest: "/checkout use the cleared planning segment",
                        })
                    ).ok,
                    true,
                );
                assertStringIncludes(requests.at(-1) || "", "Primary checkout prompt");

                await otherWriter((writer, id) =>
                    writer.replaceSessionForExecutionFollowUp(id, workflowAt(rolloverRoot)),
                );
                const rolled = store.getCurrentSessionSegment(session.runwieldSessionId);
                assertEquals(rolled?.kind, "execution");
                assertEquals(rolled?.transcriptCwd, rolloverRoot);
                assertEquals(service.runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
                assertEquals(
                    (await list(session.runwieldSessionId)).find(({ name }) => name === "checkout")?.description,
                    "Committed rollover prompt",
                );
                assertEquals(
                    (await service.runtime.listSessionPromptTemplates(sessionId)).find(
                        ({ name }) => name === "checkout",
                    )?.description,
                    "Committed rollover prompt",
                );
                service.retainContinuationSession(session.runwieldSessionId, sessionId, "command-fixture");
                const generation = store.inspectSessionActivation(session.runwieldSessionId).generation;
                assert(generation);
                const submitted = await service.startContinuation({
                    projectId: project.projectId,
                    runwieldSessionId: session.runwieldSessionId,
                    expectedGeneration: generation.generation,
                    requestId: "use-checkout-prompt",
                    text: "/checkout show selected context",
                    images: [
                        {
                            base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                            mimeType: "image/png",
                        },
                    ],
                });
                let operation = service.getOperation(submitted.operationId);
                for (let attempt = 0; operation?.status === "running" && attempt < 200; attempt++) {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    operation = service.getOperation(submitted.operationId);
                }
                assertEquals(operation?.status, "completed", JSON.stringify(operation));
                assertStringIncludes(requests.at(-1) || "", "Committed rollover prompt");
                assertStringIncludes(requests.at(-1) || "", "show selected context");
                assertStringIncludes(requests.at(-1) || "", '"type":"image"');
                assertEquals((requests.at(-1) || "").includes("Primary checkout prompt"), false);
                assertEquals((requests.at(-1) || "").includes("Execution checkout prompt"), false);

                const path = manifestPath(dirname(initialSegment.transcriptPath), session.runwieldSessionId);
                const manifest = await fsReadFile(path, "utf8");
                const damaged = "unreadable Session manifest";
                await fsWriteFile(path, damaged);
                assertEquals((await requestOptions(session.runwieldSessionId)).status, 400);
                assertEquals(await fsReadFile(path, "utf8"), damaged);
                await fsWriteFile(path, manifest);

                await git(projectRoot, ["worktree", "remove", "--force", rolloverRoot]);
                await fsMkdir(join(rolloverRoot, ".wld", "prompts"), { recursive: true });
                await git(rolloverRoot, ["init", "-b", "main"]);
                await fsWriteFile(join(rolloverRoot, ".wld", "prompts", "foreign.md"), "Foreign checkout prompt");
                const unavailable = await requestOptions(session.runwieldSessionId);
                assertEquals(unavailable.status, 400);
                assertStringIncludes(await unavailable.text(), "checkout no longer belongs to this Project");
            } finally {
                await external.close();
                externalStore.close();
                await service.close();
                store.close();
            }
        },
    );
});

test("Workspace follows a conflicting template into its new Session and keeps planning resumable", async () => {
    await withRuntimeCommandFixture(
        "workspace-template-conflict-",
        async ({ projectRoot, setModelResponseFactories }) => {
            const dir = join(projectRoot, ".wld", "prompts");
            await fsMkdir(dir, { recursive: true });
            await fsWriteFile(join(dir, "separate.md"), "---\nagent: engineer\n---\nSEPARATE TEMPLATE BODY");
            setModelResponseFactories(Array.from({ length: 4 }, () => () => fauxAssistantMessage(fauxText("done"))));
            const store = openOwnerCoordinationStore();
            const service = new WorkspaceSessionContinuationService({ store });
            const waitFor = async (
                id: string,
                predicate: (operation: ReturnType<typeof service.getOperation>) => boolean,
            ) => {
                for (let attempt = 0; attempt < 200; attempt++) {
                    const operation = service.getOperation(id);
                    if (predicate(operation)) return operation;
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                throw new Error("Workspace operation did not reach the expected state");
            };
            try {
                const project = store.projects.register({ root: projectRoot });
                const started = await service.createSession({
                    projectId: project.projectId,
                    requestId: "plan",
                    text: "Plan this change.",
                    agentName: "planner",
                });
                assert(started.operationId);
                const original = await waitFor(started.operationId, (operation) => operation?.status !== "running");
                assertEquals(original.status, "completed");
                assert(original.runwieldSessionId && original.generation != null);
                const continued = await service.startContinuation({
                    projectId: project.projectId,
                    runwieldSessionId: original.runwieldSessionId,
                    requestId: "template",
                    text: "/separate",
                    expectedGeneration: original.generation,
                });
                assert(continued.operationId);
                const question = await waitFor(
                    continued.operationId,
                    (operation) => Boolean(operation.liveInteraction) || operation.status !== "running",
                );
                assert(question.liveInteraction, JSON.stringify(question));
                assert(question.liveInteraction.request.prompt);
                assertStringIncludes(question.liveInteraction.request.prompt, "unfinished planning");
                await service.answerInteraction({
                    projectId: project.projectId,
                    runwieldSessionId: original.runwieldSessionId,
                    operationId: continued.operationId,
                    interactionId: question.liveInteraction.interactionId,
                    requestId: "open-new",
                    response: { outcome: "selected", value: "new_session" },
                });
                const finished = await waitFor(continued.operationId, (operation) => operation?.status !== "running");
                assertEquals(finished.status, "completed", JSON.stringify(finished));
                assert(finished.runwieldSessionId && finished.runwieldSessionId !== original.runwieldSessionId);
                assert(finished.generation != null);
                const newTimeline = await service.timeline(finished.runwieldSessionId, {
                    projectId: project.projectId,
                });
                assert(JSON.stringify(newTimeline.events).includes("SEPARATE TEMPLATE BODY"));
                const originalTimeline = await service.timeline(original.runwieldSessionId, {
                    projectId: project.projectId,
                });
                assert("snapshot" in originalTimeline && originalTimeline.snapshot);
                assertEquals(originalTimeline.snapshot.activeAgent, "planner");
                assert(
                    !originalTimeline.events.some(
                        (event) => event.type === "user_message" && event.text === "SEPARATE TEMPLATE BODY",
                    ),
                );
                const followUp = await service.startContinuation({
                    projectId: project.projectId,
                    runwieldSessionId: finished.runwieldSessionId,
                    requestId: "follow-up",
                    text: "Continue.",
                    expectedGeneration: finished.generation,
                });
                assert(followUp.operationId);
                assertEquals(
                    (await waitFor(followUp.operationId, (operation) => operation?.status !== "running")).status,
                    "completed",
                );
            } finally {
                await service.runtime.closeAllSessionsWhenIdle();
                service.close();
                store.close();
            }
        },
    );
});

test("Workspace keeps dormant command catalogs with their original clone and its execution worktree", async () => {
    await withRuntimeCommandFixture(
        "workspace-clone-command-catalog-",
        async ({ projectRoot: first, alternateRoot: second, setModelResponseFactories }) => {
            await git(first, ["init", "-b", "main"]);
            await git(first, [
                "-c",
                "user.name=RunWield",
                "-c",
                "user.email=runwield@example.test",
                "commit",
                "--allow-empty",
                "-m",
                "Start project",
            ]);
            await git(first, ["clone", first, second]);
            const origin = "https://example.invalid/command-catalog.git";
            await git(first, ["remote", "add", "origin", origin]);
            await git(second, ["remote", "set-url", "origin", origin]);
            const store = openOwnerCoordinationStore();
            const service = new WorkspaceSessionContinuationService({ store });
            const execution = join(second, "..", "second-execution");
            try {
                const firstProject = store.projects.register({ root: first });
                const secondProject = store.projects.register({ root: second });
                assertEquals((await projects.open(first)).id, firstProject.projectId);
                assertEquals((await projects.open(second)).id, secondProject.projectId);
                assertEquals(firstProject.projectId, secondProject.projectId);
                await git(second, ["worktree", "add", "-b", "second-execution", execution]);
                for (const [cwd, text] of [
                    [first, "First clone"],
                    [second, "Second clone"],
                    [execution, "Second execution"],
                ]) {
                    const prompts = join(cwd, ".wld", "prompts");
                    await fsMkdir(prompts, { recursive: true });
                    await fsWriteFile(join(prompts, "deploy.md"), `---\ndescription: ${text}\n---\n${text} body.\n`);
                }
                setModelResponseFactories(
                    Array.from({ length: 4 }, () => () => fauxAssistantMessage(fauxText("Session persisted."))),
                );
                const save = async (cwd: string, executionCwd?: string) => {
                    const { sessionId } = await service.runtime.createSession({ cwd, agentName: "engineer" });
                    const turn = await service.runtime.promptUserTurn(sessionId, {
                        initialRequest: "Prepare command catalog.",
                    });
                    assertEquals(turn.ok, true);
                    const managed = service.runtime.getSessionSnapshot(sessionId)?.managed;
                    assert(managed?.runwieldSessionId);
                    if (executionCwd) {
                        const changed = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                            planName: "recorded-checkout",
                            executionCwd,
                            executionAgent: "engineer",
                            triageMeta: { classification: "QUICK_FIX" },
                        });
                        assertEquals(changed.ok, true);
                    }
                    return managed.runwieldSessionId;
                };
                const firstSession = await save(first);
                const secondSession = await save(second);
                const executionSession = await save(second, execution);
                const outside = join(second, "..", "other-project");
                await fsMkdir(outside);
                await projects.open(outside);
                const foreignSession = await save(second, outside);
                await service.runtime.closeAllSessions();
                const options = (projectId: string, session: string) =>
                    ownerSessionOptionsApi({
                        url: new URL(`http://owner.test/session-options?session=${session}`),
                        params: { projectId },
                        state: { store, sessionContinuation: service },
                    });
                for (const [projectId, id, expected] of [
                    [firstProject.projectId, firstSession, "First clone"],
                    [secondProject.projectId, secondSession, "Second clone"],
                    [secondProject.projectId, executionSession, "Second execution"],
                ]) {
                    const response = await options(projectId, id);
                    const body = (await response.json()) as CommandOptionsResponse;
                    assertEquals(response.status, 200, JSON.stringify(body));
                    assertEquals(body.commands.find(({ name }) => name === "deploy")?.description, expected);
                }
                const foreign = await options(secondProject.projectId, foreignSession);
                assertEquals(foreign.status, 400);
                assertStringIncludes(await foreign.text(), "checkout no longer belongs to this Project");
            } finally {
                await service.runtime.closeAllSessions();
                service.close();
                store.close();
            }
        },
    );
});
