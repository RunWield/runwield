import { deepStrictEqual, equal, match, notEqual, ok, throws } from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
    createAgentSession,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
    nativePiRequestGuards,
    RunawayLoopGuardStoppedError,
} from "@runwield/session-runtime/host/native-request-guards";
import { HostedSession } from "@runwield/session-runtime/host";
import { createReplayEvents } from "@runwield/session-runtime/transcript";
import { RuntimeEventTypes, type RuntimeEventDraft } from "@runwield/session-runtime/events";

async function makePiFixture(context: TestContext) {
    const cwd = await mkdtemp(join(tmpdir(), "native-request-guards-"));
    context.after(() => rm(cwd, { recursive: true, force: true }));
    const sessionDir = join(cwd, "sessions");
    const agentDir = join(cwd, "agent");
    const provider = fauxProvider({ tokensPerSecond: 0 });
    const modelRuntime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(provider.provider);
    return {
        provider,
        cwd,
        sessionDir,
        manager: SessionManager.create(cwd, sessionDir),
        async open(manager: SessionManager, customTools: ToolDefinition[]) {
            const settingsManager = SettingsManager.inMemory();
            const resourceLoader = new DefaultResourceLoader({
                cwd,
                agentDir,
                settingsManager,
                noExtensions: true,
                noSkills: true,
                noPromptTemplates: true,
                noContextFiles: true,
            });
            await resourceLoader.reload();
            const { session } = await createAgentSession({
                cwd,
                agentDir,
                modelRuntime,
                model: provider.getModel(),
                settingsManager,
                resourceLoader,
                sessionManager: manager,
                noTools: "builtin",
                customTools,
            });
            context.after(() => session.dispose());
            return session;
        },
    };
}

test("Pi finishes allowed sibling tools before delivering steering and preserves the previous tool hook", async (context) => {
    const fixture = await makePiFixture(context);
    const executed: string[] = [];
    const tool = {
        name: "probe",
        label: "Probe",
        description: "Track tool execution order",
        executionMode: "sequential",
        parameters: { type: "object", properties: {} },
        async execute(id) {
            executed.push(id);
            if (id === "first") await session.steer("Follow the new direction");
            return { content: [{ type: "text", text: id }], details: null };
        },
    } satisfies ToolDefinition;
    const session = await fixture.open(fixture.manager, [tool]);
    const seenHooks: string[] = [];
    const sdkHook = session.agent.beforeToolCall;
    const receiver = { label: "Explicit hook receiver" };
    const probeCall = fauxToolCall("probe", {}, { id: "hook-probe" });
    const hookContext: BeforeToolCallContext = {
        assistantMessage: fauxAssistantMessage(probeCall),
        toolCall: probeCall,
        args: {},
        context: { messages: [] },
    };
    const probeSignal = new AbortController().signal;
    const probeResult = { block: true, reason: "Explicit hook result" };
    const originalHook: NonNullable<typeof sdkHook> = async function (this: typeof receiver, call, signal) {
        if (call.toolCall.id === probeCall.id) {
            equal(this, receiver);
            equal(call, hookContext);
            equal(signal, probeSignal);
            return probeResult;
        }
        seenHooks.push(call.toolCall.id);
        ok(signal && !signal.aborted);
        if (call.toolCall.id === "blocked") return { block: true, reason: "Existing hook blocked this call" };
        return await sdkHook?.call(this, call, signal);
    };
    session.agent.beforeToolCall = originalHook;
    nativePiRequestGuards.preserveToolCallHook(session);
    const wrapped = session.agent.beforeToolCall;
    ok(wrapped);
    notEqual(wrapped, originalHook);
    nativePiRequestGuards.preserveToolCallHook(session);
    equal(session.agent.beforeToolCall, wrapped);
    equal(await wrapped.call(receiver, hookContext, probeSignal), probeResult);

    fixture.provider.setResponses([
        fauxAssistantMessage([
            fauxToolCall("probe", {}, { id: "first" }),
            fauxToolCall("probe", {}, { id: "sibling" }),
            fauxToolCall("probe", {}, { id: "blocked" }),
        ]),
        ({ messages }) => {
            deepStrictEqual(executed, ["first", "sibling"]);
            const tail = messages.slice(-4);
            deepStrictEqual(
                tail.map((message) => message.role),
                ["toolResult", "toolResult", "toolResult", "user"],
            );
            match(JSON.stringify(tail[2]), /Existing hook blocked this call/);
            match(JSON.stringify(tail[3]), /Follow the new direction/);
            return fauxAssistantMessage("Steering received");
        },
    ]);
    await session.prompt("Run the tool group");
    deepStrictEqual(seenHooks, ["first", "sibling", "blocked"]);
    match(JSON.stringify(session.messages.at(-1)), /Steering received/);
});

test("different tool commands with the same result do not stop the request", async (context) => {
    const fixture = await makePiFixture(context);
    const tool = {
        name: "probe",
        label: "Probe",
        description: "Report the same result for every command",
        parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        execute() {
            return Promise.resolve({ content: [{ type: "text", text: "Command finished" }], details: null });
        },
    } satisfies ToolDefinition;
    const session = await fixture.open(fixture.manager, [tool]);
    const guard = nativePiRequestGuards.attachRunawayLoopGuard({ session, requestId: "distinct-commands" });
    context.after(guard.dispose);
    fixture.provider.setResponses([
        ...["git status", "git diff", "git log"].map((command) =>
            fauxAssistantMessage(fauxToolCall("probe", { command })),
        ),
        fauxAssistantMessage("All commands finished."),
    ]);
    await session.prompt("Check the repository.");
    guard.throwIfStopped();
    match(JSON.stringify(session.messages.at(-1)), /All commands finished/);
});

test("Pi restores fingerprint history and records one stop across reopens of the same request", async (context) => {
    const fixture = await makePiFixture(context);
    const notices: RuntimeEventDraft[] = [];
    const hostedSession = new HostedSession({
        id: "guard-warnings",
        cwd: fixture.cwd,
        eventSink: (event) => notices.push(event),
    });
    let executions = 0;
    const tool = {
        name: "probe",
        label: "Probe",
        description: "Return the same result with different property order",
        parameters: { type: "object", properties: { alpha: { type: "number" }, beta: { type: "number" } } },
        execute() {
            executions += 1;
            return Promise.resolve({
                content: [{ type: "text", text: "stable result" }],
                details: executions % 2 ? { x: 1, y: 2 } : { y: 2, x: 1 },
            });
        },
    } satisfies ToolDefinition;
    const repeatedCall = (reverseOrder: boolean) =>
        fauxAssistantMessage(fauxToolCall("probe", reverseOrder ? { beta: 2, alpha: 1 } : { alpha: 1, beta: 2 }));
    const requestId = "reopen-same-request";
    const attach = (session: Awaited<ReturnType<typeof fixture.open>>) =>
        nativePiRequestGuards.attachRunawayLoopGuard({ session, requestId, hostedSession, maxModelRequests: 0 });

    const session = await fixture.open(fixture.manager, [tool]);
    const initialGuard = attach(session);
    try {
        fixture.provider.setResponses([repeatedCall(false), repeatedCall(true), fauxAssistantMessage("Completed")]);
        await session.prompt("Use the probe twice");
        initialGuard.throwIfStopped();
        equal(executions, 2);
    } finally {
        initialGuard.dispose();
    }
    const sessionFile = fixture.manager.getSessionFile();
    ok(sessionFile);
    const markerLines = async () =>
        (await readFile(sessionFile, "utf8"))
            .split("\n")
            .filter((line) => line.includes('"customType":"runwield.loop_guard_'));
    const initialMarkers = await markerLines();
    equal(initialMarkers.length, 5);
    const fingerprint = "da7cba91cb79e77962961a43e440b83090d5f73cc091cebc1fa3e50f621498d0";
    equal(initialMarkers.filter((line) => line.includes(`"signature":"${fingerprint}"`)).length, 2);

    fixture.provider.setResponses([repeatedCall(false), fauxAssistantMessage("Untracked request finished")]);
    await session.prompt("Use the probe without a guard");
    initialGuard.throwIfStopped();
    deepStrictEqual(await markerLines(), initialMarkers);

    const manager = SessionManager.open(sessionFile, fixture.sessionDir, fixture.cwd);
    const resumed = await fixture.open(manager, [tool]);
    const resumedGuard = attach(resumed);
    const shouldNotContinue = fauxAssistantMessage("A stopped request must not continue");
    try {
        fixture.provider.setResponses([repeatedCall(false), shouldNotContinue]);
        await resumed.prompt("Continue the earlier guarded request");
        throws(resumedGuard.throwIfStopped, RunawayLoopGuardStoppedError);
        equal(fixture.provider.getPendingResponseCount(), 1);
    } finally {
        resumedGuard.dispose();
    }

    const stoppedMarkers = await markerLines();
    deepStrictEqual(stoppedMarkers.slice(0, initialMarkers.length), initialMarkers);
    equal(stoppedMarkers.length, initialMarkers.length + 3);
    match(
        stoppedMarkers.at(-1) ?? "",
        /"data":\{"version":1,"requestId":"reopen-same-request","reason":"repeated_tool_result","stoppedAt":"[^"]+"\}/,
    );
    const warnings = notices.filter((notice) => notice.type === RuntimeEventTypes.SYSTEM_STATUS);
    equal(warnings.length, 1);
    match(warnings[0].message, /repeated 3 times/);

    const reopened = await fixture.open(SessionManager.open(sessionFile, fixture.sessionDir, fixture.cwd), [tool]);
    const stoppedGuard = attach(reopened);
    const newGuard = nativePiRequestGuards.attachRunawayLoopGuard({ session: reopened, requestId: "new-request" });
    try {
        throws(stoppedGuard.throwIfStopped, RunawayLoopGuardStoppedError);
        newGuard.throwIfStopped();
        deepStrictEqual(await markerLines(), stoppedMarkers);
        const replay = createReplayEvents("native-guard", reopened.sessionManager.getEntries());
        const warning = replay.find(
            (event) => event.type === RuntimeEventTypes.SYSTEM_STATUS && event.level === "warning",
        );
        ok(warning);
        notEqual(warning.message, warnings[0].message);
        equal(
            warning.message,
            "Stopped this request after the same tool call and result repeated. Your Session is saved; send a new instruction to continue.",
        );
    } finally {
        newGuard.dispose();
        stoppedGuard.dispose();
    }
});
