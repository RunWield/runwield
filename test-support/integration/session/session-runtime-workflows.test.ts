import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { planTriage } from "@runwield/workflow/state";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { projects } from "@runwield/projects";
import type { RuntimeBusyChangedEvent } from "@runwield/session-runtime/events";
import type { RuntimeToolEndEvent } from "@runwield/session-runtime/events";
import type { RuntimeToolStartEvent } from "@runwield/session-runtime/events";
import type { RuntimeAssistantTextDeltaEvent } from "@runwield/session-runtime/events";
import type { RuntimeAssistantThinkingDeltaEvent } from "@runwield/session-runtime/events";
import type { RuntimeAssistantThinkingEndEvent } from "@runwield/session-runtime/events";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";
import type { RuntimeCommandCatalogChangedEvent } from "@runwield/session-runtime/events";
import type { RuntimeUserMessageEvent } from "@runwield/session-runtime/events";
import type { RuntimeQueuedMessageEvent } from "@runwield/session-runtime/events";
import type { RuntimeAttentionRequestedEvent } from "@runwield/session-runtime/events";
import { HostedSession, SessionHost } from "@runwield/session-runtime/host";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
import type { Context } from "@earendil-works/pi-ai";
import type { LastPlanReviewReference } from "@runwield/session-runtime/persistence";
import { serveHttp } from "@runwield/resources/http-server";
import { makeTempFile } from "../../temp-file.ts";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
import { ok as assert, strictEqual as assertStrictEquals } from "node:assert/strict";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../assertions.ts";
import {
    fauxAssistantMessage,
    fauxText,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
} from "@earendil-works/pi-ai";
import { AgentSession, ExtensionRunner, SessionManager } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { __resetSettingsForTests, setCustomSetting } from "@runwield/pi-ai/settings";
import { getHomeDir } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { switchActiveAgent } from "@runwield/session-runtime/host/active-agent";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import { readRequestAttemptEntries, recordRequestAttemptSnapshot } from "@runwield/session-runtime/request-attempts";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    InteractiveSessionRuntime as SessionRuntime,
} from "@runwield/session-runtime/services";
import { SessionTurnInProgressError } from "@runwield/session-runtime";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { startMcpIntegration } from "@runwield/pi-ai/mcp";
import { mcpFixtureHost, mcpFixtureServer } from "../pi-ai/mcp/integration-fixture.ts";
import { WORKFLOW_TOOL_EVENT_CUSTOM_TYPE } from "@runwield/workflow/events";
import {
    RUNTIME_TEST_API,
    RUNTIME_TEST_MODEL,
    RUNTIME_TEST_PNG,
    RUNTIME_TEST_PROVIDER,
    attachExternalAgentSession,
    deferredVoid,
    delay,
    ensureRuntimeModelFixture,
    makeRuntime,
    makeSteeringAgentSession,
    registerSessionRuntimeBinaryHooks,
    removeTempDir,
    runtimeProjectRoot,
    setRuntimeModelMessages,
    setRuntimeModelResponseFactories,
    waitForProcessDeath,
} from "./testing/session-runtime-test-fixture.ts";
import type {
    ConstructorOptions,
    HandoffProviderRequest,
    PersistedFixtureMessage,
    RuntimePreparationBusySample,
    SteeringResult,
} from "./testing/session-runtime-test-fixture.ts";

registerSessionRuntimeBinaryHooks();
test("SessionRuntime uses one segmented user-turn submission path", async () => {
    setRuntimeModelMessages([fauxAssistantMessage(fauxText("Normalized request received."))]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const userMessages: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.USER_MESSAGE) userMessages.push(event.text);
    });

    const result = await runtime.promptUserTurn(sessionId, {
        initialRequest: "  hello from editor  ",
        initialImages: [],
    });

    assertEquals(userMessages, ["  hello from editor  "]);
    assertEquals(result, {
        ok: true,
        turns: 1,
        managed: true,
        submittedRequest: "  hello from editor  ",
        restoreDraft: false,
        historyText: "hello from editor",
    });
});

test("SessionRuntime routes execution continuation input to the resolved Plan owner", async () => {
    const project = await projects.open(runtimeProjectRoot());
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "p", body: "# Execution continuation" });
    await plans.approve(draft.id, approvalHash(draft.body));
    const writer = await plans.lock(draft.id, "test continuation");
    const plan = await plans.start(writer, undefined, { mode: "non_git_in_place" });
    await plans.unlock(writer);
    setRuntimeModelMessages([fauxAssistantMessage(fauxText("Engineer continuation received."))]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    await runtime.switchAgent(sessionId, { agentName: "planner" });
    await runtime.setActiveExecutionWorkflow(sessionId, {
        planName: plan.name,
        project,
        executionId: plan.state.executionId,
        triageMeta: planTriage(plan),
        executionAgent: "engineer",
        executionCwd: runtimeProjectRoot(),
        validationContinuation: true,
    });
    const changedAgents: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
    });

    const result = await runtime.promptUserTurn(sessionId, {
        initialRequest: "  continue  ",
        initialImages: [],
    });

    assertEquals(result.ok, true);
    // The workflow still records `engineer`; the user talks to Plan Engineer.
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "plan-engineer");
    // Restore activates the owner directly, without an intermediate stale Planner activation.
    assertEquals(changedAgents, ["plan-engineer"]);
});

test("SessionRuntime keeps the next Epic decomposition reply with Slicer", async () => {
    const projectRoot = join(runtimeProjectRoot(), `slicer-resume-${crypto.randomUUID()}`);
    await fsMkdir(projectRoot, { recursive: true });
    const { plans } = openPlanStore(await projects.open(projectRoot));
    const epic = await plans.write({ name: "epic-a", body: "# Epic A", type: "epic" });
    const writer = await plans.lock(epic.id, "test approval");
    await plans.approve(epic.id, approvalHash(epic.body), writer);
    await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
    await plans.unlock(writer);
    let resumedSystemPrompt = "";
    const resumedToolNames = new Set([""]);
    resumedToolNames.clear();
    setRuntimeModelResponseFactories([
        () => fauxAssistantMessage(fauxText("I recommend two child Plans. Should I finalize them?")),
        (context) => {
            resumedSystemPrompt = getCurrentSystemPrompt(context.messages);
            for (const tool of getCurrentTools(context.messages)) resumedToolNames.add(tool.name);
            return fauxAssistantMessage(fauxText("I will keep refining this Epic decomposition."));
        },
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "architect" });

    try {
        const slicerResult = await runtime.runSlicerAgent(sessionId, { planName: "epic-a" });
        assertEquals(slicerResult, { ok: true });
        assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "slicer");

        const replyResult = await runtime.promptUserTurn(sessionId, {
            initialRequest: "Yes; use epic-base as the shared branch and finalize the children.",
            initialImages: [],
        });

        assertEquals(replyResult.ok, true);
        assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "slicer");
        assertEquals(resumedSystemPrompt.includes("You are the Slicer"), true);
        assertEquals(resumedToolNames.has("slicer_finalize_decomposition"), true);
    } finally {
        await runtime.closeSession(sessionId);
    }
});

test("SessionRuntime projects an empty context report before an Agent is selected", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    assertEquals((await runtime.getSessionContextReport(sessionId))?.usedTokens, 0);
});

test("SessionRuntime projects active Agent Session context without exposing internals", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "engineer" });

    const report = await runtime.getSessionContextReport(sessionId);
    assertEquals(report?.agentDisplayName, "Engineer");
    assertEquals(report?.provider, RUNTIME_TEST_PROVIDER);
    assertEquals(report?.model, RUNTIME_TEST_MODEL);
    assertEquals(report?.usageState, "estimated");
    assert(report && "staticTokens" in report && (report.staticTokens ?? 0) > 0);
    assertEquals(report?.activeMessageTokens, 0);
    assertEquals(JSON.stringify(report).includes("systemPrompt"), false);
});

test("SessionRuntime snapshots skip the active root conversation rebuilt by context reports", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const cwd = runtimeProjectRoot();
    const sessionManager = SessionManager.inMemory(cwd);
    const session = sessionHost.createSession({ cwd, sessionManager });
    await switchActiveAgent(session, { agentName: "guide", sessionManager });

    let contextBuilds = 0;
    const buildSessionContext = sessionManager.buildSessionContext;
    sessionManager.buildSessionContext = (...args) => {
        contextBuilds++;
        return buildSessionContext.apply(sessionManager, args);
    };
    try {
        const snapshot = runtime.getSessionSnapshot(session.id);
        assert(snapshot?.systemContextTokens && snapshot.systemContextTokens > 0);
        assertEquals(contextBuilds, 0);
        const report = await runtime.getSessionContextReport(session.id);
        assert(report && "agentDisplayName" in report);
        assertEquals(report.agentDisplayName, "Guide");
        assertEquals(report.staticTokens, snapshot.systemContextTokens);
        assertEquals(contextBuilds, 1);
    } finally {
        sessionManager.buildSessionContext = buildSessionContext;
        await runtime.closeSession(session.id);
    }
});

test("SessionRuntime retains its manager through Agent readiness and later switches", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const hostedSession = sessionHost.requireSession(sessionId);
    assertEquals(hostedSession.getRootAgentName(), "router");
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "router");
    const manager = hostedSession.getRootSessionManager();
    assert(manager);

    const changedAgents: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
    });
    await runtime.switchAgent(sessionId, { agentName: "operator" });

    assertEquals(hostedSession.getRootAgentName(), "operator");
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "operator");
    assertStrictEquals(hostedSession.getRootSessionManager(), manager);
    assertEquals(changedAgents, ["operator"]);
});

test("SessionRuntime snapshots and events keep workflow footer context separate from execution state", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const hostedSession = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    const sessionId = hostedSession.id;
    const events: SessionRuntimeEvent[] = [];
    const captureEvent = (event: SessionRuntimeEvent) => events.push(event);
    hostedSession.setEventSink({ emit: captureEvent });

    hostedSession.setWorkflowTriageContext({ routingIntent: "PLANNED_CHANGE", complexity: "MEDIUM" });
    hostedSession.setWorkflowPlanName("docs/plans/footer-restoration.md");
    await runtime.setActiveExecutionWorkflow(sessionId, {
        planName: "execution-plan",
        triageMeta: { complexity: "HIGH" },
        executionAgent: "frontend-engineer",
        collaborationRecommendation: "pair",
        collaborationStyle: "pair",
        pairCheckpointCount: 2,
        executionCwd: runtimeProjectRoot(),
    });

    const snapshot = runtime.getSessionSnapshot(sessionId);
    assertEquals(snapshot?.workflowContext, {
        canReopenPlanReview: false,
        liveQuestion: false,
        livePlanReview: false,
        liveCodeReview: false,
        liveReviewUrl: undefined,
        routingIntent: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        planName: "footer-restoration",
    });
    assertEquals(snapshot?.activeExecutionWorkflow, {
        planName: "execution-plan",
        triageMeta: { complexity: "HIGH" },
        executionAgent: "frontend-engineer",
        collaborationRecommendation: "pair",
        collaborationStyle: "pair",
        pairCheckpointCount: 2,
        executionCwd: runtimeProjectRoot(),
    });
    assertEquals(snapshot?.activeExecutionWorkflow === hostedSession.getActiveExecutionWorkflow(), false);
    assertEquals("workflow" in (snapshot || {}), false);
    assertEquals(
        events
            .filter((event) => event.type === RuntimeEventTypes.WORKFLOW_CONTEXT_CHANGED)
            .map((event) => event.workflowContext),
        [
            { routingIntent: "PLANNED_CHANGE", complexity: "MEDIUM" },
            {
                routingIntent: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                planName: "footer-restoration",
            },
        ],
    );
});

test("SessionRuntime emits one keyboard-help event for the requested session", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    const result = runtime.requestSessionHelp(sessionId);
    const missing = runtime.requestSessionHelp("missing-session");

    assertEquals(result, { ok: true });
    assertEquals(missing, { ok: false, error: "not_found" });
    assertEquals(events.length, 1);
    assert(events[0].type === RuntimeEventTypes.KEYBOARD_HELP);
    assertEquals(events[0].sessionId, sessionId);
    assertEquals(typeof events[0].timestamp, "string");
    assertEquals(events[0].title, "Keyboard shortcuts");
    assertEquals(events[0].items[0], { key: "esc", description: "to interrupt" });

    // A consumer can edit its payload without changing help delivered on a later request.
    events[0].title = "consumer title";
    events[0].items[0].key = "consumer key";
    events[0].items.push({
        key: "consumer shortcut",
        description: "consumer description",
    });
    assertEquals(runtime.requestSessionHelp(sessionId), { ok: true });
    assertEquals(events.length, 2);
    assert(events[1].type === RuntimeEventTypes.KEYBOARD_HELP);
    assertEquals(events[1].title, "Keyboard shortcuts");
    assertEquals(events[1].items[0], { key: "esc", description: "to interrupt" });
    assertEquals(
        events[1].items.some((item: ConstructorOptions) => item.key === "consumer shortcut"),
        false,
    );
});

test("SessionRuntime emits one ordered lifecycle for one prompt", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    const result = await runtime.promptSession(sessionId, { initialRequest: "hello", initialImages: [] });

    assertEquals(result, { ok: true, turns: 1 });
    const eventTypes = events.map((event) => event.type);
    assertEquals(eventTypes.slice(0, 3), [
        RuntimeEventTypes.BUSY_CHANGED,
        RuntimeEventTypes.USER_MESSAGE,
        RuntimeEventTypes.TURN_START,
    ]);
    assertEquals(eventTypes.at(-1), RuntimeEventTypes.BUSY_CHANGED);
    assertEquals((events.at(-1) as RuntimeBusyChangedEvent | undefined)?.busy, false);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.TURN_START).length, 2);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.TURN_END).length, 2);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.USAGE).length, 1);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.ATTENTION_REQUESTED).length, 1);
    assertEquals(eventTypes.filter((type) => type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA).length > 0, true);
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.USER_MESSAGE).length, 1);
    assertEquals(
        events.every((event) => event.sessionId === sessionId),
        true,
    );
});

test("SessionRuntime sends the full Plan after recreating a worktree and makes declining an informational cancel", async () => {
    await withRuntimeCommandFixture(
        "runtime-recreate-worktree-",
        async ({ projectRoot: cwd, setModelResponseFactory }) => {
            await git(cwd, ["init", "-q", "-b", "main"]);
            await configureFixtureIdentity(cwd);
            await git(cwd, ["commit", "--allow-empty", "-qm", "Base"]);
            const { plans } = openPlanStore(await projects.open(cwd));
            const plan = await plans.write({
                name: "recover-worktree",
                body: "# Saved Plan\n\nAdd a distinct regression test.",
            });
            const approved = await plans.approve(plan.id, approvalHash(plan.body));
            const sessionHost = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            const { sessionId } = await runtime.createSession({ cwd, selectDefaultAgent: true });
            const statuses: string[] = [];
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.SYSTEM_STATUS && event.message.includes("Execution canceled"))
                    statuses.push(event.level);
            });
            const input = { planName: plan.name, triageMeta: planTriage(approved) };
            try {
                const first = await runtime.executePlan(sessionId, input);
                const path = first.executionContext?.executionCwd;
                assert(path);
                // Reopen from the Project checkout, where the user can load the saved Plan.
                assertEquals(
                    (await runtime.switchAgent(sessionId, { agentName: "router", cwd, releaseActiveWorkflow: true }))
                        .ok,
                    true,
                );
                const transcript = sessionHost.requireSession(sessionId).getRootSessionManager();
                assert(transcript);
                const request = readRequestAttemptEntries(transcript).at(-1);
                assert(request?.taskId === plan.name && request.requestRecorded);
                // Model an interruption after the transcript saved the original prompt, before the turn settled.
                recordRequestAttemptSnapshot(transcript, { ...request, phase: "started" });
                await fsRm(path, { recursive: true });
                const requests: string[] = [];
                setModelResponseFactory(({ messages }) => {
                    const message = messages.findLast(({ role }) => role === "user");
                    if (message?.role === "user") {
                        requests.push(
                            typeof message.content === "string"
                                ? message.content
                                : message.content
                                      .filter((part) => part.type === "text")
                                      .map(({ text }) => text)
                                      .join("\n"),
                        );
                    }
                    return fauxAssistantMessage(fauxText("Engineer received the Plan."));
                });
                let option = 1;
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction(request) {
                        assertEquals(request.type, RuntimeInteractionTypes.SELECT);
                        assertStringIncludes(request.prompt ?? "", path);
                        return { outcome: "selected", value: request.options?.[option]?.value };
                    },
                });
                const canceled = await runtime.executePlan(sessionId, input);
                assertEquals(canceled.canceled, true);
                assertEquals(canceled.error, undefined);
                assertEquals(requests, []);
                assertEquals(statuses, ["info"]);
                assertEquals((await plans.get(plan.id)).state.executionId, first.executionContext?.executionId);

                option = 0;
                const result = await runtime.executePlan(sessionId, input);
                assertEquals(result.error, undefined);
                assert(result.executionContext?.executionId !== first.executionContext?.executionId);
                assertEquals(requests.length, 1);
                assertStringIncludes(requests[0]!, "Add a distinct regression test.");
                assertStringIncludes(requests[0]!, "RunWield recreated the execution worktree.");
                assertStringIncludes(requests[0]!, "Uncommitted changes from the earlier conversation are gone.");
                assert(!requests[0]!.includes("Continue the active agent task"));
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("SessionRuntime keeps executePlan workflow operations busy while preparation runs", async () => {
    await withRuntimeCommandFixture("runtime-execute-busy-", async ({ projectRoot: cwd, setModelResponseFactory }) => {
        const runtime = createSessionRuntime();
        let releaseEngineerTurn: () => void = () => {};
        const engineerTurnReleased = new Promise((resolve) => {
            releaseEngineerTurn = resolve as () => void;
        });
        setModelResponseFactory(async () => {
            await engineerTurnReleased;
            return fauxAssistantMessage(fauxText("Execution remains paused in the fixture."));
        });
        const planName = "execute-busy-plan";
        const { plans } = openPlanStore(await projects.open(cwd));
        const saved = await plans.write({ name: planName, body: `# ${planName}` });
        const approved = await plans.approve(saved.id, approvalHash(saved.body));
        workflowExecutionPreferences.rememberNonGitConsent(cwd, "featurePlan");
        const { sessionId } = await runtime.createSession({ cwd, selectDefaultAgent: true });
        const busyStates: boolean[] = [];
        const preparationMessages: RuntimePreparationBusySample[] = [];
        let resolveLaunchSeen: () => void = () => {};
        const launchSeen = new Promise((resolve) => {
            resolveLaunchSeen = resolve as () => void;
        });
        runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type === RuntimeEventTypes.BUSY_CHANGED) busyStates.push(event.busy);
            if ("message" in event && typeof event.message === "string") {
                if (event.message.includes("Starting Plan Engineer")) {
                    preparationMessages.push({
                        message: event.message,
                        busy: runtime.getSessionSnapshot(sessionId)?.busy,
                    });
                }
                if (event.message.includes("Starting Plan Engineer")) resolveLaunchSeen();
            }
        });

        const execution = runtime.executePlan(sessionId, {
            planName,
            triageMeta: planTriage(approved),
        });

        const preparation = await Promise.race([
            launchSeen.then(() => ({ kind: "launched" })),
            execution.then((result) => ({ kind: "completed", result })),
        ]);
        if (preparation.kind === "completed" && "result" in preparation) {
            throw new Error(`Execution completed before Engineer launch: ${JSON.stringify(preparation.result)}`);
        }
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
        releaseEngineerTurn();
        await execution;

        assertEquals(busyStates, [true, false]);
        assertEquals(
            preparationMessages.map((entry) => entry.message),
            ["Starting Plan Engineer..."],
        );
        assertEquals(
            preparationMessages.map((entry) => entry.busy),
            [true],
        );
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
        runtime.closeAllSessions();
    });
});

test("SessionRuntime keeps direct model operations busy until the outermost operation settles", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const releases: Array<() => void> = [];
    agentSession.compact = () =>
        new Promise((resolve) => {
            releases.push(() => resolve({ ok: true }));
        });
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const busyStates: boolean[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.BUSY_CHANGED) busyStates.push(event.busy);
    });

    const first = runtime.compactSession(sessionId);
    const second = runtime.compactSession(sessionId);
    assertEquals(releases.length, 2);
    assertEquals(busyStates, [true]);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);

    releases[0]();
    await first;
    assertEquals(busyStates, [true]);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);

    releases[1]();
    await second;
    assertEquals(busyStates, [true, false]);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
});

test("SessionRuntime cycles through max thinking level", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    await runtime.setSessionThinkingLevel(sessionId, "xhigh");

    const result = await runtime.cycleSessionThinkingLevel(sessionId);

    assertEquals(result, { ok: true, thinkingLevel: "max" });
    assertEquals(runtime.getSessionSnapshot(sessionId)?.thinkingLevel, "max");
});

test("SessionRuntime event subscriptions unsubscribe deterministically", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    const events: SessionRuntimeEvent[] = [];
    const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    await runtime.setSessionThinkingLevel(sessionId, "low");
    unsubscribe();
    await runtime.setSessionThinkingLevel(sessionId, "medium");

    assertEquals(
        events
            .filter((event) => event.type === RuntimeEventTypes.THINKING_LEVEL_CHANGED)
            .map((event) => event.thinkingLevel),
        ["low"],
    );
});

test("SessionRuntime owns the complete local shell tool lifecycle", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    const result = await runtime.runLocalShellCommand(sessionId, {
        command: "printf runtime-shell",
        userRequest: "!printf runtime-shell",
        persist: true,
    });

    assertEquals(result.ok, true);
    assertEquals(result.output, "runtime-shell");
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.USER_MESSAGE)?.text, "!printf runtime-shell");
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.TOOL_START)?.title, "! printf runtime-shell");
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.TOOL_START).length, 1);
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.TOOL_END).length, 1);
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.TOOL_END)?.output, "runtime-shell");
});

test("SessionRuntime persists local shell commands as bash execution messages visible to LLM context", async () => {
    setRuntimeModelMessages([fauxAssistantMessage(fauxText("Initial fixture turn."))]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    await runtime.promptSession(sessionId, { initialRequest: "start", initialImages: [] });

    await runtime.runLocalShellCommand(sessionId, {
        command: "printf visible-shell",
        userRequest: "!printf visible-shell",
        persist: true,
    });
    let nextTurnContext = "";
    setRuntimeModelResponseFactories([
        (context) => {
            nextTurnContext = JSON.stringify(context.messages);
            return fauxAssistantMessage(fauxText("Observed the shell result."));
        },
    ]);
    await runtime.promptSession(sessionId, { initialRequest: "what happened?", initialImages: [] });

    assertEquals(nextTurnContext.includes("visible-shell"), true);
});

test("SessionRuntime cancellation terminates an active local shell command", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
    let resolveStarted = () => {};
    const started = new Promise((resolve) => {
        resolveStarted = () => resolve(undefined);
    });
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.TOOL_START) resolveStarted();
    });

    const command = runtime.runLocalShellCommand(sessionId, { command: "sleep 5", persist: false });
    await started;
    runtime.cancelSession(sessionId);
    const result = await command;

    assertEquals(result.canceled, true);
    assertEquals(result.exitCode, 130);
});

test(
    "SessionRuntime cancellation kills the local shell command's descendant processes",
    {
        skip: process.platform === "win32",
    },
    async () => {
        const runtime = makeRuntime();
        const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot() });
        const pidFile = await makeTempFile({ prefix: "runwield-local-shell-descendant-" });
        let resolveStarted = () => {};
        const started = new Promise((resolve) => {
            resolveStarted = () => resolve(undefined);
        });
        runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type === RuntimeEventTypes.TOOL_START) resolveStarted();
        });

        const command = runtime.runLocalShellCommand(sessionId, {
            command: `sleep 30 & echo $! > ${pidFile}; wait`,
            persist: false,
        });
        await started;
        let descendantPid = 0;
        while (!descendantPid) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            descendantPid = Number((await fsReadFile(pidFile, "utf8")).trim()) || 0;
        }
        runtime.cancelSession(sessionId);
        const result = await command;

        const descendantDead = await waitForProcessDeath(descendantPid);
        if (!descendantDead) process.kill(descendantPid, "SIGKILL");
        await fsRm(pidFile).catch(() => {});

        assertEquals(result.canceled, true);
        assertEquals(result.exitCode, 130);
        assertEquals(
            descendantDead,
            true,
            "cancellation must kill the wrapper shell's descendants, not only the wrapper",
        );
    },
);

test("SessionRuntime publishes handler errors and releases the turn", async () => {
    setRuntimeModelResponseFactories([
        () => {
            throw new Error("boom");
        },
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const types: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        types.push(event.type);
    });

    const result = await runtime.promptSession(sessionId, { initialRequest: "fail", initialImages: [] });

    assertEquals(result.ok, true);
    assertEquals(types.includes(RuntimeEventTypes.TERMINAL_ERROR), true);
    assertEquals(types.at(-1), RuntimeEventTypes.BUSY_CHANGED);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
});

test("SessionRuntime rejects overlapping turns for one id", async () => {
    let release: () => void = () => {};
    const released = new Promise((resolve) => {
        release = () => resolve(undefined);
    });
    let markStarted: () => void = () => {};
    const started = new Promise((resolve) => {
        markStarted = () => resolve(undefined);
    });
    setRuntimeModelResponseFactories([
        async () => {
            markStarted();
            await released;
            return fauxAssistantMessage(fauxText("Released."));
        },
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });

    const first = runtime.promptSession(sessionId, { initialRequest: "first", initialImages: [] });
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            started,
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error("The first model turn did not start")), 10000);
            }),
        ]);
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
        await assertRejects(
            () => runtime.promptSession(sessionId, { initialRequest: "second", initialImages: [] }),
            SessionTurnInProgressError,
            "already has an active turn",
        );
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        release();
        await first;
        assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
        await runtime.closeAllSessionsWhenIdle();
    }
});

test("SessionRuntime allows independent session ids to run concurrently", async () => {
    let releaseResponses: () => void = () => {};
    const released = new Promise((resolve) => {
        releaseResponses = () => resolve(undefined);
    });
    let markBothStarted: () => void = () => {};
    const bothStarted = new Promise((resolve) => {
        markBothStarted = () => resolve(undefined);
    });
    let startedCount = 0;
    setRuntimeModelResponseFactories(
        ["Alpha.", "Beta."].map((text) => async () => {
            startedCount++;
            if (startedCount === 2) markBothStarted();
            await released;
            return fauxAssistantMessage(fauxText(text));
        }),
    );
    const runtime = makeRuntime();
    const { sessionId: alpha } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const { sessionId: beta } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });

    const prompts = [
        runtime.promptSession(alpha, { initialRequest: "alpha", initialImages: [] }),
        runtime.promptSession(beta, { initialRequest: "beta", initialImages: [] }),
    ];
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            bothStarted,
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => reject(new Error("Both model turns did not start concurrently")), 10000);
            }),
        ]);
        assertEquals(runtime.getSessionSnapshot(alpha)?.busy, true);
        assertEquals(runtime.getSessionSnapshot(beta)?.busy, true);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        // A shared gate also releases a late-starting response on failure.
        releaseResponses();
        await Promise.all(prompts);
        await runtime.closeAllSessionsWhenIdle();
    }
    assertEquals(
        (await Promise.all(prompts)).map((result) => result.ok),
        [true, true],
    );
});

test("SessionRuntime /reload publishes replacement Prompt Template and Skill catalogs", async () => {
    await withRuntimeCommandFixture("runtime-reload-catalogs-", async ({ projectRoot, setModelResponseFactory }) => {
        const promptDir = join(projectRoot, ".wld", "prompts");
        const skillRoot = join(projectRoot, ".wld", "skills");
        const changedSkillDir = join(skillRoot, "reload-fixture");
        const removedSkillDir = join(skillRoot, "removed-fixture");
        await fsMkdir(promptDir, { recursive: true });
        await fsMkdir(changedSkillDir, { recursive: true });
        await fsMkdir(removedSkillDir, { recursive: true });
        await fsWriteFile(
            join(promptDir, "reload-prompt.md"),
            ["---", 'description: "before reload"', "---", "before body"].join("\n"),
        );
        await fsWriteFile(
            join(changedSkillDir, "SKILL.md"),
            ["---", 'name: "reload-fixture"', 'description: "before skill"', "---", "before skill body"].join("\n"),
        );
        await fsWriteFile(
            join(removedSkillDir, "SKILL.md"),
            ["---", 'name: "removed-fixture"', 'description: "remove me"', "---", "removed skill body"].join("\n"),
        );
        const modelRequests: string[] = [];
        setModelResponseFactory((context) => {
            modelRequests.push(JSON.stringify(context.messages));
            return fauxAssistantMessage(fauxText("Ready."));
        });
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({ cwd: projectRoot });
        const catalogEvents: Array<SessionRuntimeEvent> = [];
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            if (event.type === RuntimeEventTypes.COMMAND_CATALOG_CHANGED) catalogEvents.push(event);
        });

        await fsWriteFile(
            join(promptDir, "reload-prompt.md"),
            ["---", 'description: "after reload"', "---", "after body"].join("\n"),
        );
        await fsWriteFile(
            join(promptDir, "added-prompt.md"),
            ["---", 'description: "added prompt"', "---", "added body"].join("\n"),
        );
        await fsWriteFile(
            join(changedSkillDir, "SKILL.md"),
            ["---", 'name: "reload-fixture"', 'description: "after skill"', "---", "after skill body"].join("\n"),
        );
        await fsRm(removedSkillDir, { recursive: true });

        assertEquals(await runtime.reloadSession(created.sessionId), { ok: true });
        assertEquals(catalogEvents.length, 1);
        const catalogEvent = catalogEvents[0] as RuntimeCommandCatalogChangedEvent;
        assertEquals(
            catalogEvent.promptTemplates.find((template) => template.name === "reload-prompt")?.description,
            "after reload",
        );
        assertEquals(
            catalogEvent.promptTemplates.some((template) => template.name === "added-prompt"),
            true,
        );
        assertEquals(catalogEvent.skills.find((skill) => skill.name === "reload-fixture")?.description, "after skill");
        assertEquals(
            catalogEvent.skills.some((skill) => skill.name === "removed-fixture"),
            false,
        );
        assertEquals(await runtime.expandSessionPromptTemplate(join(promptDir, "reload-prompt.md")), "after body");
        await assertRejects(
            () => runtime.expandSessionSkillCommand(created.sessionId, "removed-fixture"),
            Error,
            "Unknown skill: removed-fixture",
        );

        await runtime.promptUserTurn(created.sessionId, {
            initialRequest: "/skill:reload-fixture use the changed body",
            initialImages: [],
        });
        assertStringIncludes(modelRequests[0] || "", "after skill body");
        assertStringIncludes(modelRequests[0] || "", "use the changed body");
        runtime.closeAllSessions();
    });
});

test("SessionRuntime ignores synthetic switch-requesting tool results", async () => {
    setRuntimeModelMessages([
        fauxAssistantMessage(fauxToolCall("synthetic_switch_request", {})),
        fauxAssistantMessage(fauxText("Still working as Engineer.")),
    ]);
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "engineer" });
    const syntheticSwitchTool = {
        name: "synthetic_switch_request",
        label: "Synthetic Switch Request",
        description: "Return a synthetic tool result that asks the runtime to switch agents.",
        parameters: { type: "object", properties: {} },
        execute: () =>
            Promise.resolve({
                content: [{ type: "text" as const, text: "Switch to Router now." }],
                details: { outcome: "switch_agent", agentName: "router" },
            }),
    };
    await runtime.switchAgent(sessionId, {
        agentName: "engineer",
        customTools: [syntheticSwitchTool],
        toolNames: ["synthetic_switch_request"],
    });
    const submittedMessages: string[] = [];
    const changedAgents: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.USER_MESSAGE) submittedMessages.push(event.text);
        if (event.type === RuntimeEventTypes.AGENT_CHANGED) changedAgents.push(event.agentName);
    });
    const activeAgentBefore = runtime.getSessionSnapshot(sessionId)?.activeAgent;

    const result = await runtime.promptUserTurn(sessionId, { initialRequest: "fix this", initialImages: [] });

    assertEquals(result.ok, true);
    assertEquals(result.turns, 1);
    assertEquals(submittedMessages, ["fix this"]);
    assertEquals(
        changedAgents.filter((agentName) => agentName !== "engineer"),
        [],
    );
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, activeAgentBefore);
});

test("SessionRuntime delivers steering submitted from the Triage report to Planner once", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const providerRequests: HandoffProviderRequest[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const messages = JSON.stringify(context.messages);
        const imageCount = context.messages.reduce(
            (count, message) =>
                count +
                (Array.isArray(message.content) ? message.content.filter((block) => block.type === "image").length : 0),
            0,
        );
        const agentName = tools.includes("triage_report")
            ? "router"
            : tools.includes("write_plan")
              ? "planner"
              : "other";
        providerRequests.push({ agentName, messages, imageCount });
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Fix the steering handoff race.",
                    sessionName: "Fix steering handoff",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner received the handoff."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 6 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const runtimeEvents: SessionRuntimeEvent[] = [];
    let steeringSubmission: Promise<SteeringResult> | null = null;
    let plannerSteeringSubmission: Promise<SteeringResult> | null = null;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        runtimeEvents.push(event);
        if (!steeringSubmission && event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage") {
            steeringSubmission = runtime.steerSession(
                sessionId,
                "Keep the reproduction deterministic.",
                [{ base64: RUNTIME_TEST_PNG, mimeType: "image/png" }],
                "tui",
            );
        }
        if (
            !plannerSteeringSubmission &&
            event.type === RuntimeEventTypes.AGENT_CHANGED &&
            event.agentName === "planner"
        ) {
            plannerSteeringSubmission = runtime.steerSession(
                sessionId,
                "Include the switch-boundary case.",
                [],
                "workspace",
            );
        }
    });

    const result = await runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix steering across Agent handoffs.",
        initialImages: [],
    });
    assertExists(steeringSubmission);
    assertExists(plannerSteeringSubmission);
    const steered = await (steeringSubmission as Promise<SteeringResult>);
    const plannerSteered = await (plannerSteeringSubmission as Promise<SteeringResult>);

    assertEquals(result.ok, true);
    assertEquals(steered.queued, true);
    assertEquals(plannerSteered.queued, true);
    assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "planner");
    assertEquals(
        providerRequests.filter((request) => request.agentName === "router").length,
        1,
        "Router must not continue after its accepted Triage report",
    );
    const plannerRequests = providerRequests.filter((request) => request.agentName === "planner");
    assertEquals(plannerRequests.length, 1);
    assertStringIncludes(plannerRequests[0].messages, "Keep the reproduction deterministic.");
    assertStringIncludes(plannerRequests[0].messages, "Include the switch-boundary case.");
    assertEquals(plannerRequests[0].imageCount, 1);
    assertEquals(
        runtimeEvents.filter((event) => event.type === RuntimeEventTypes.AGENT_CHANGED && event.agentName === "planner")
            .length,
        1,
    );
    assertEquals(
        runtimeEvents.filter((event) => event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage")
            .length,
        1,
    );
    const hostedSession = sessionHost.requireSession(sessionId);
    const transcriptPath = hostedSession.getManagedMetadata()?.transcriptPath;
    assertExists(transcriptPath);
    const transcriptEntries = (await fsReadFile(transcriptPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    assertEquals(
        transcriptEntries.filter(
            (entry) =>
                entry.type === "custom" &&
                entry.customType === WORKFLOW_TOOL_EVENT_CUSTOM_TYPE &&
                entry.data?.state === "accepted" &&
                entry.data?.kind === "triage_report",
        ).length,
        1,
    );
    const deliveredSteering = runtimeEvents.filter(
        (event) =>
            event.type === RuntimeEventTypes.USER_MESSAGE &&
            [steered.message?.id, plannerSteered.message?.id].includes(event.messageId),
    ) as RuntimeUserMessageEvent[];
    assertEquals(deliveredSteering.length, 2);
    const imageSteeringEvent = deliveredSteering.find((event) => event.messageId === steered.message?.id);
    assertExists(imageSteeringEvent);
    assertEquals((imageSteeringEvent as RuntimeUserMessageEvent).images.length, 1);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime transfers pending Router steering to Planner in submission order", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const routerResponseStarted = deferredVoid();
    const releaseRouterResponse = deferredVoid();
    const providerRequests: HandoffProviderRequest[] = [];
    const response = async (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const messages = JSON.stringify(context.messages);
        const imageCount = context.messages.reduce(
            (count, message) =>
                count +
                (Array.isArray(message.content) ? message.content.filter((block) => block.type === "image").length : 0),
            0,
        );
        const agentName = tools.includes("triage_report") ? "router" : "planner";
        providerRequests.push({ agentName, messages, imageCount });
        if (agentName === "router") {
            routerResponseStarted.resolve();
            await releaseRouterResponse.promise;
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Transfer pending steering in order.",
                    sessionName: "Ordered handoff steering",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner received the pending steering."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    const prompt = runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix the handoff ordering.",
        initialImages: [],
    });

    await routerResponseStarted.promise;
    const firstSteering = await runtime.steerSession(sessionId, "First pending instruction.", []);
    const secondSteering = await runtime.steerSession(sessionId, "Second pending instruction with image.", [
        { base64: RUNTIME_TEST_PNG, mimeType: "image/png" },
    ]);
    releaseRouterResponse.resolve();

    const result = await prompt;
    assertEquals(result.ok, true);
    assertEquals(firstSteering.queued, true);
    assertEquals(secondSteering.queued, true);
    assertEquals(providerRequests.filter((request) => request.agentName === "router").length, 1);
    const plannerRequest = providerRequests.find((request) => request.agentName === "planner");
    assertExists(plannerRequest);
    const firstIndex = plannerRequest.messages.indexOf("First pending instruction.");
    const secondIndex = plannerRequest.messages.indexOf("Second pending instruction with image.");
    assertEquals(firstIndex >= 0, true);
    assertEquals(secondIndex > firstIndex, true);
    assertEquals(plannerRequest.imageCount, 1);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime waits for steering submitted during replacement prompt preparation", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const plannerActivated = deferredVoid();
    const providerRequests: HandoffProviderRequest[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const agentName = tools.includes("triage_report") ? "router" : "planner";
        providerRequests.push({
            agentName,
            messages: JSON.stringify(context.messages),
            imageCount: 0,
        });
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Hold replacement prompt preparation.",
                    sessionName: "Prepared replacement steering",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner received preparation-time steering."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let steeringSubmission: Promise<SteeringResult> | null = null;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type !== RuntimeEventTypes.AGENT_CHANGED || event.agentName !== "planner") return;
        const hostedSession = sessionHost.requireSession(sessionId);
        hostedSession.beginAgentSteeringPreparation("hold-replacement-prompt");
        steeringSubmission = runtime.steerSession(sessionId, "Steering during replacement prompt preparation.", []);
        plannerActivated.resolve();
    });
    const prompt = runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix the prompt preparation race.",
        initialImages: [],
    });

    await plannerActivated.promise;
    await Promise.resolve();
    assertEquals(
        providerRequests.map((request) => request.agentName),
        ["router"],
    );
    assertExists(steeringSubmission);
    const steered = await (steeringSubmission as Promise<SteeringResult>);
    assertEquals(steered.queued, true);
    sessionHost.requireSession(sessionId).completeAgentSteeringPreparation("hold-replacement-prompt");

    const result = await prompt;
    assertEquals(result.ok, true);
    const plannerRequest = providerRequests.find((request) => request.agentName === "planner");
    assertExists(plannerRequest);
    assertStringIncludes(plannerRequest.messages, "Steering during replacement prompt preparation.");
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime does not replay handoff steering after a replacement provider error", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const plannerRequests: string[] = [];
    let plannerAttempts = 0;
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        if (tools.includes("triage_report")) {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Do not replay handoff steering after an error.",
                    sessionName: "No steering replay",
                }),
            );
        }
        plannerRequests.push(JSON.stringify(context.messages));
        plannerAttempts += 1;
        if (plannerAttempts === 1) throw new Error("provider disconnected");
        return fauxAssistantMessage(fauxText("Planner retry completed."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 6 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let steeringSubmission: Promise<SteeringResult> | null = null;
    const statuses: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (!steeringSubmission && event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage") {
            steeringSubmission = runtime.steerSession(sessionId, "Keep this steering exactly once.", [], "tui");
        }
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) statuses.push(event.status);
    });

    const initial = await runtime.promptUserTurn(sessionId, {
        initialRequest: "Fix the handoff provider error.",
        initialImages: [],
    });
    assertExists(steeringSubmission);
    const steered = await (steeringSubmission as Promise<SteeringResult>);

    assertEquals(initial.ok, true);
    assertEquals(steered.queued, true);
    assertEquals(runtime.getQueuedMessages(sessionId), []);

    const retried = await runtime.promptUserTurn(sessionId, {
        initialRequest: "Retry the planner request.",
        initialImages: [],
    });

    assertEquals(retried.ok, true);
    assertEquals(plannerRequests.length, 2);
    const deliveredSteering = "Keep this steering exactly once.";
    assertEquals(plannerRequests[1].split(deliveredSteering).length - 1, 1);
    assertEquals(statuses, ["queued", "consumed"]);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime cancellation after Triage acceptance does not start the replacement Agent", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const providerAgents: string[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const agentName = tools.includes("triage_report") ? "router" : "replacement";
        providerAgents.push(agentName);
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Cancel this handoff.",
                    sessionName: "Cancel handoff",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Replacement must not run."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let cancellation: ReturnType<typeof runtime.cancelSession> | undefined;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (!cancellation && event.type === RuntimeEventTypes.SYSTEM_STATUS && event.header === "Triage") {
            cancellation = runtime.cancelSession(sessionId);
        }
    });

    await runtime
        .promptUserTurn(sessionId, {
            initialRequest: "Cancel after triage.",
            initialImages: [],
        })
        .catch(() => undefined);

    assertEquals(cancellation, { ok: true, aborted: true });
    assertEquals(providerAgents, ["router"]);
    assertEquals(sessionHost.requireSession(sessionId).isAgentTransitioning(), false);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime cancellation during Planner activation prevents replacement provider work", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const providerAgents: string[] = [];
    const response = (context: Context) => {
        const tools = getCurrentTools(context.messages).map((tool) => tool.name);
        const agentName = tools.includes("triage_report") ? "router" : "planner";
        providerAgents.push(agentName);
        if (agentName === "router") {
            return fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "PLANNED_CHANGE",
                    workKind: "BUG_FIX",
                    complexity: "MEDIUM",
                    summary: "Cancel during Planner activation.",
                    sessionName: "Cancel Planner activation",
                }),
            );
        }
        return fauxAssistantMessage(fauxText("Planner must not run."));
    };
    setRuntimeModelResponseFactories(Array.from({ length: 4 }, () => response));
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    let cancellation: ReturnType<typeof runtime.cancelSession> | undefined;
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (!cancellation && event.type === RuntimeEventTypes.AGENT_CHANGED && event.agentName === "planner") {
            cancellation = runtime.cancelSession(sessionId);
        }
    });

    await runtime
        .promptUserTurn(sessionId, {
            initialRequest: "Cancel when Planner activates.",
            initialImages: [],
        })
        .catch(() => undefined);

    assertEquals(cancellation, { ok: true, aborted: true });
    assertEquals(providerAgents, ["router"]);
    assertEquals(sessionHost.requireSession(sessionId).isAgentTransitioning(), false);
    await runtime.closeAllSessionsWhenIdle();
});

test("SessionRuntime lets a settled execution consume deferred user follow-up messages", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "router" });
    await runtime.promptUserTurn(sessionId, { initialRequest: "finish this session" });
    assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);

    const queued = runtime.queueNextTurnMessage(sessionId, "follow up anyway", []);
    const taken = runtime.takeNextTurnMessage(sessionId);

    assertEquals(taken.ok, true);
    assertEquals(taken.message?.id, queued.message?.id);
    assertEquals(taken.message?.text, "follow up anyway");
    assertEquals(runtime.getQueuedMessages(sessionId), []);
});

test("SessionRuntime steers active foreground sub-agent before streaming root and reconciles source queue", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.addSubAgentSession(foregroundSession);
    const targetId = hostedSession.pushSteeringTargetSession(foregroundSession);
    const queueEvents: Array<{ status: string; text: string }> = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) {
            queueEvents.push({ status: event.status, text: event.message.text });
        }
    });

    const steered = await runtime.steerSession(sessionId, "review this edge case", []);
    assertEquals(steered.queued, true);
    assertEquals(rootSession.getSteeringMessages(), []);
    assertEquals(foregroundSession.getSteeringMessages(), ["review this edge case"]);

    foregroundSession.consumeNextSteering();
    assertEquals(queueEvents, [
        { status: "queued", text: "review this edge case" },
        { status: "consumed", text: "review this edge case" },
    ]);
    assertEquals(runtime.getQueuedMessages(sessionId), []);

    hostedSession.popSteeringTargetSession(targetId);
    hostedSession.removeSubAgentSession(foregroundSession);
});

test("SessionRuntime buffers identifiable steering for the replacement Agent and supports recall", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const transitionId = hostedSession.beginAgentTransition();
    const events: RuntimeQueuedMessageEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) events.push(event);
    });

    const steered = await runtime.steerSession(sessionId, "send this to the new Agent", [
        { base64: btoa("transition-image"), mimeType: "image/png" },
    ]);

    assertEquals(steered.ok, true);
    assertEquals(steered.queued, true);
    assertExists(steered.message);
    assertEquals(rootSession.getSteeringMessages(), []);
    assertEquals(runtime.getQueuedMessages(sessionId), [steered.message]);
    assertEquals(hostedSession.consumeAgentTransitionSteering(), [
        {
            text: "send this to the new Agent",
            images: [{ base64: btoa("transition-image"), mimeType: "image/png" }],
            message: steered.message,
        },
    ]);
    hostedSession.restoreAgentTransitionSteering([
        {
            text: steered.message.text,
            images: steered.message.images,
            message: steered.message,
        },
    ]);
    const recalled = await runtime.dequeueLastQueuedMessage(sessionId);
    assertEquals(recalled.message?.id, steered.message.id);
    assertEquals(
        events.map((event) => event.status),
        ["queued", "dequeued"],
    );
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    hostedSession.completeAgentTransition(transitionId);
});

test("SessionRuntime transfers old Agent steering without claiming consumption", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const statuses: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) statuses.push(event.status);
    });
    const first = await runtime.steerSession(sessionId, "first pending", []);
    const second = await runtime.steerSession(sessionId, "second pending", [
        { base64: btoa("pending-image"), mimeType: "image/png" },
    ]);

    const transitionId = hostedSession.beginAgentTransition();
    rootSession.clearQueue();

    assertEquals(rootSession.getSteeringMessages(), []);
    assertEquals(statuses, ["queued", "queued"]);
    assertEquals(
        runtime.getQueuedMessages(sessionId).map((message) => message.id),
        [first.message?.id, second.message?.id],
    );
    const transferred = hostedSession.consumeAgentTransitionSteering();
    assertEquals(
        transferred.map((entry) => entry.message?.id),
        [first.message?.id, second.message?.id],
    );
    assertEquals(transferred[1].images, [{ base64: btoa("pending-image"), mimeType: "image/png" }]);
    hostedSession.restoreAgentTransitionSteering(transferred);
    hostedSession.completeAgentTransition(transitionId);
    const cleared = await runtime.clearQueuedMessages(sessionId, "session_cancel");
    if (!("cleared" in cleared)) throw new Error(cleared.error);
    assertEquals(cleared.cleared, 2);
    assertEquals(statuses, ["queued", "queued", "dequeued", "dequeued"]);
});

test("SessionRuntime keeps queue subscriptions for multiple steering source sessions", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const consumedTexts: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED && event.status === "consumed") {
            consumedTexts.push(event.message.text);
        }
    });

    await runtime.steerSession(sessionId, "root pending", []);
    const targetId = hostedSession.pushSteeringTargetSession(foregroundSession);
    await runtime.steerSession(sessionId, "foreground pending", []);

    rootSession.consumeNextSteering();
    foregroundSession.consumeNextSteering();

    assertEquals(consumedTexts, ["root pending", "foreground pending"]);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    hostedSession.popSteeringTargetSession(targetId);
});

test("SessionRuntime dequeue restores remaining steering onto original source when foreground changes", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    const otherForegroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const foregroundTargetId = hostedSession.pushSteeringTargetSession(foregroundSession);
    await runtime.steerSession(sessionId, "keep on child", []);
    await runtime.steerSession(sessionId, "recall from child", []);
    hostedSession.popSteeringTargetSession(foregroundTargetId);
    const otherTargetId = hostedSession.pushSteeringTargetSession(otherForegroundSession);

    const dequeued = await runtime.dequeueLastQueuedMessage(sessionId);

    assertEquals(dequeued.message?.text, "recall from child");
    assertEquals(foregroundSession.getSteeringMessages(), ["keep on child"]);
    assertEquals(otherForegroundSession.getSteeringMessages(), []);
    assertEquals(
        runtime.getQueuedMessages(sessionId).map((message) => message.text),
        ["keep on child"],
    );
    hostedSession.popSteeringTargetSession(otherTargetId);
});

test("SessionRuntime keeps pending steering ahead of newer transition steering", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);

    await runtime.steerSession(sessionId, "first pending before handoff", []);
    await runtime.steerSession(sessionId, "second pending before handoff", [
        { base64: btoa("pending-image"), mimeType: "image/png" },
    ]);
    hostedSession.beginAgentTransition();
    const duringHandoff = runtime.steerSession(sessionId, "newer transition steering", []);
    await Promise.resolve();
    agentSession.clearQueue();

    await duringHandoff;
    assertEquals(
        hostedSession.listAgentTransitionSteering().map((entry) => entry.text),
        ["first pending before handoff", "second pending before handoff", "newer transition steering"],
    );
    assertEquals(hostedSession.listAgentTransitionSteering()[1].images.length, 1);
});

test("SessionRuntime recalls steering while asynchronous preparation is pending", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const statuses: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) statuses.push(event.status);
    });

    const steering = runtime.steerSession(sessionId, "recall during preparation", []);
    const recalled = await runtime.dequeueLastQueuedMessage(sessionId);
    const result = await steering;

    assertEquals(recalled.message?.text, "recall during preparation");
    assertEquals(result, { ok: true, queued: false, reason: "dequeued" });
    assertEquals(agentSession.getSteeringMessages(), []);
    assertEquals(statuses, ["queued", "dequeued"]);
});

test("SessionRuntime cancellation removes steering still preparing", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);

    const steering = runtime.steerSession(sessionId, "cancel during preparation", []);
    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });

    assertEquals(await steering, { ok: true, queued: false, reason: "dequeued" });
    assertEquals(agentSession.getSteeringMessages(), []);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
});

test("SessionRuntime moves image steering into the handoff after asynchronous preparation", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    agentSession.model = { input: ["text"] };
    const runtime = makeRuntime({ sessionHost });
    const projectRoot = runtimeProjectRoot();
    const modelProvider = `session-runtime-steering-${crypto.randomUUID()}`;
    const modelId = "discovered-vision";
    const discoveryRequestStarted = deferredVoid();
    const releaseDiscoveryRequest = deferredVoid();
    let discoveryRequests = 0;
    const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
        assertEquals(new URL(request.url).pathname, "/v1/models");
        discoveryRequests += 1;
        discoveryRequestStarted.resolve();
        await releaseDiscoveryRequest.promise;
        return new Response(JSON.stringify({ data: [{ id: modelId }] }), {
            headers: { "content-type": "application/json" },
        });
    });
    const address = server.addr;
    if (address.transport !== "tcp") {
        await server.shutdown();
        throw new Error("Image discovery test server did not bind a TCP address.");
    }
    const modelsPath = join(getHomeDir(), ".wld", "models.json");
    const projectSettingsPath = join(projectRoot, ".wld", "settings.json");
    const originalModels = await fsReadFile(modelsPath, "utf8");
    const originalProjectSettings = await fsReadFile(projectSettingsPath, "utf8").catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    });
    const modelConfiguration = JSON.parse(originalModels);
    modelConfiguration.providers[modelProvider] = {
        baseUrl: `http://${address.hostname}:${address.port}/v1`,
        api: "openai-completions",
        apiKey: "test-key",
    };

    try {
        await fsWriteFile(modelsPath, JSON.stringify(modelConfiguration));
        await setCustomSetting(
            "visionFallback",
            {
                model: `${modelProvider}/${modelId}`,
            },
            "project",
            projectRoot,
        );
        const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
        const hostedSession = sessionHost.requireSession(sessionId);
        const steering = runtime.steerSession(sessionId, "Image instruction prepared while handoff starts.", [
            { base64: btoa("async-image"), mimeType: "image/png" },
        ]);
        void steering.catch(() => undefined);

        await Promise.race([
            discoveryRequestStarted.promise,
            delay(1_000).then(() => {
                throw new Error("Image preparation did not reach the configured provider.");
            }),
        ]);
        const transitionId = hostedSession.beginAgentTransition();
        releaseDiscoveryRequest.resolve();

        const result = await steering;
        assertEquals(discoveryRequests, 1);
        assertEquals(result.queued, true);
        assertEquals(agentSession.getSteeringMessages(), []);
        assertEquals(
            hostedSession.listAgentTransitionSteering().map((entry) => entry.text),
            ["Image instruction prepared while handoff starts."],
        );
        assertEquals(hostedSession.listAgentTransitionSteering()[0].images.length, 1);
        hostedSession.completeAgentTransition(transitionId);
        const cleared = await runtime.clearQueuedMessages(sessionId, "session_cancel");
        if (!("cleared" in cleared)) throw new Error(cleared.error);
        assertEquals(cleared.cleared, 1);
    } finally {
        releaseDiscoveryRequest.resolve();
        await server.shutdown();
        await fsWriteFile(modelsPath, originalModels);
        if (originalProjectSettings === null) {
            await fsRm(projectSettingsPath).catch((error) => {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            });
        } else {
            await fsWriteFile(projectSettingsPath, originalProjectSettings);
        }
        __resetSettingsForTests();
    }
});

test("SessionRuntime rechecks the foreground target after asynchronous steering preparation", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const firstForegroundSession = makeSteeringAgentSession();
    const replacementForegroundSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const firstTargetId = hostedSession.pushSteeringTargetSession(firstForegroundSession);

    const steering = runtime.steerSession(sessionId, "follow the current target", []);
    hostedSession.popSteeringTargetSession(firstTargetId);
    const replacementTargetId = hostedSession.pushSteeringTargetSession(replacementForegroundSession);

    assertEquals((await steering).queued, true);
    assertEquals(firstForegroundSession.getSteeringMessages(), []);
    assertEquals(replacementForegroundSession.getSteeringMessages(), ["follow the current target"]);
    hostedSession.popSteeringTargetSession(replacementTargetId);
});

test("SessionRuntime falls back to root when foreground steering target stopped streaming", async () => {
    const sessionHost = new SessionHost();
    const rootSession = makeSteeringAgentSession();
    const foregroundSession = makeSteeringAgentSession();
    foregroundSession.isStreaming = false;
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, rootSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    const targetId = hostedSession.pushSteeringTargetSession(foregroundSession);

    const steered = await runtime.steerSession(sessionId, "root instead", []);
    assertEquals(steered.queued, true);
    assertEquals(rootSession.getSteeringMessages(), ["root instead"]);
    assertEquals(foregroundSession.getSteeringMessages(), []);

    hostedSession.popSteeringTargetSession(targetId);
});

test("SessionRuntime cancellation emits cancellation and dequeues pending messages", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.beginAgentTransition();
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });
    await runtime.steerSession(sessionId, "cancel me", []);

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(events.filter((event) => event.type === RuntimeEventTypes.CANCELLATION).length, 1);
    assertEquals(events.find((event) => event.type === RuntimeEventTypes.CANCELLATION)?.message, "Agent run canceled.");
    assertEquals(
        events.filter((event) => event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED).map((event) => event.status),
        ["queued", "dequeued"],
    );
    assertEquals(hostedSession.isAgentTransitioning(), false);
    assertEquals(hostedSession.consumeAgentTransitionSteering(), []);
});

test("SessionRuntime marks aborted agent turns to suppress agent-stopped attention", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, makeSteeringAgentSession());
    const canceledSession = sessionHost.requireSession(sessionId);

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(canceledSession?.consumeSuppressedAgentStoppedAttention(), true);
    assertEquals(canceledSession?.consumeSuppressedAgentStoppedAttention(), false);
});

test("SessionRuntime Escape cancels active Plan review without aborting the recovery turn", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    runtime.setInteractionAdapter(sessionId, {
        requestInteraction: () => new Promise(() => {}),
    });

    const review = runtime.requestInteraction(sessionId, {
        type: RuntimeInteractionTypes.PLAN_REVIEW,
        prompt: "Review plan",
    });
    for (let attempt = 0; attempt < 20 && hostedSession.getActiveInteractions().size === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }

    assertEquals(hostedSession.getActiveInteractions().size, 1);
    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(agentSession.isStreaming, true);
    assertEquals((await review).outcome, "canceled");
});

test("SessionRuntime suppresses attention when Esc races with turn completion", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    agentSession.isStreaming = false;
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.beginTurn("racing-turn");

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: false });
    assertEquals(hostedSession.consumeSuppressedAgentStoppedAttention(), true);
});

test("SessionRuntime cancellation owns active compaction and publishes one operation event", async () => {
    const agentSession = makeSteeringAgentSession();
    agentSession.isStreaming = false;
    agentSession.isCompacting = true;
    let compactionAborts = 0;
    agentSession.abortCompaction = () => {
        compactionAborts++;
        agentSession.isCompacting = false;
    };
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const events: SessionRuntimeEvent[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event);
    });

    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    assertEquals(compactionAborts, 1);
    const cancellationEvents = events.filter((event) => event.type === RuntimeEventTypes.CANCELLATION);
    assertEquals(typeof cancellationEvents[0].messageId, "string");
    const { messageId: _messageId, ...cancellation } = cancellationEvents[0];
    assertEquals(cancellation, {
        type: RuntimeEventTypes.CANCELLATION,
        sessionId,
        timestamp: events.at(-1)!.timestamp,
        aborted: true,
        reason: "session_cancel",
        scope: "operation",
        message: "Operation canceled.",
    });
});

test("SessionRuntime interaction adapter resolves through semantic lifecycle events", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const session = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    const sessionId = session.id;
    const types: string[] = [];
    const captureEvent = (event: SessionRuntimeEvent) => types.push(event.type);
    session.setEventSink({ emit: captureEvent });
    runtime.setInteractionAdapter(sessionId, {
        requestInteraction: (request) => ({
            outcome: "selected",
            value: request.options?.[0]?.value,
            valueLabel: request.options?.[0]?.label,
        }),
    });

    const response = await runtime.requestInteraction(sessionId, {
        type: "select",
        prompt: "Pick",
        options: [{ value: "a", label: "First" }],
    });

    assertEquals(response, { outcome: "selected", value: "a", valueLabel: "First" });
    assertEquals(types, [RuntimeEventTypes.INTERACTION_REQUESTED, RuntimeEventTypes.INTERACTION_RESOLVED]);
});

test("SessionRuntime emits canceled lifecycle for an already-aborted interaction", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const session = sessionHost.createSession({
        id: crypto.randomUUID(),
        cwd: runtimeProjectRoot(),
        sessionManager: null,
    });
    const sessionId = session.id;
    const types: string[] = [];
    const captureEvent = (event: SessionRuntimeEvent) => types.push(event.type);
    session.setEventSink({ emit: captureEvent });
    runtime.setInteractionAdapter(sessionId, {
        requestInteraction: () => new Promise(() => {}),
    });
    const controller = new AbortController();
    controller.abort();

    const response = await runtime.requestInteraction(sessionId, { type: "text", prompt: "Name?" }, controller.signal);

    assertEquals(response.outcome, "canceled");
    assertEquals(types, [RuntimeEventTypes.INTERACTION_REQUESTED, RuntimeEventTypes.INTERACTION_CANCELED]);
});

test("SessionRuntime automatically catalogs and segments legacy transcripts when loaded", async () => {
    await withProcessGlobalTestLock(async () => {
        const previousHome = getHomeDir();
        const home = await fsRealpath(await fsMkdtemp(join(tmpdir(), "runwield-runtime-load-cataloged-unmanaged-")));
        process.env["HOME"] = home;
        const cwd = `${home}/project`;
        await fsMkdir(cwd, { recursive: true });
        const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
        const piSessionId = "cataloged-normal-resume";
        try {
            ensureRuntimeModelFixture();
            const sessionDir = getRunWieldSessionDir(cwd);
            await fsMkdir(sessionDir, { recursive: true });
            const manager = SessionManager.create(cwd, sessionDir, { id: piSessionId });
            manager.appendCustomEntry("runwield.active_agent", { agentName: "planner" });
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: [{ type: "text", text: "resume cataloged fixture" }],
            });
            manager.appendMessage({
                role: "assistant",
                timestamp: Date.now(),
                api: RUNTIME_TEST_API,
                provider: RUNTIME_TEST_PROVIDER,
                model: RUNTIME_TEST_MODEL,
                // @ts-expect-error Historical transcripts may omit usage counters.
                usage: {},
                cost: {},
                // @ts-expect-error Preserve the historical provider stop reason.
                stopReason: "end_turn",
                content: [{ type: "text", text: "cataloged fixture response" }],
            });
            const transcriptPath = manager.getSessionFile();
            if (!transcriptPath) throw new Error("fixture transcript was not persisted");
            const runtime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "runtime-test-owner",
            });
            try {
                await assertRejects(
                    () =>
                        runtime.resumeSession({ cwd, sessionId: "different-transcript", sessionPath: transcriptPath }),
                    Error,
                    "locator_conflict",
                );
                assertEquals(store.findSessionByLocator({ transcriptPath }), null);
                const loaded = await runtime.resumeSession({
                    cwd,
                    sessionId: piSessionId,
                    sessionPath: transcriptPath,
                });
                const managed = runtime.getSessionSnapshot(loaded.sessionId)?.managed;
                const cataloged = store.findSessionByLocator({ transcriptPath });
                assertEquals(cataloged?.piSessionId, piSessionId);
                assertEquals(managed?.runwieldSessionId, cataloged?.runwieldSessionId);
                assertEquals(store.projects.list(), []);
                assertEquals(store.listSessionTranscriptSegments(managed?.runwieldSessionId || "").length, 1);
            } finally {
                await runtime.closeAllSessionsWhenIdle?.();
            }
        } finally {
            store.close();
            process.env["HOME"] = previousHome;
            await removeTempDir(home);
        }
    });
});

test("SessionRuntime resume returns opaque metadata and preserves recorded tool results", async () => {
    ensureRuntimeModelFixture();
    const branch = [
        {
            type: "message",
            id: "u1",
            timestamp: "2026-07-08T00:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
        {
            type: "custom",
            id: "marker",
            customType: "runwield.active_agent",
            data: { agentName: "Planner" },
        },
        {
            type: "message",
            id: "a1",
            timestamp: "2026-07-08T00:00:01.000Z",
            message: {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "considering" },
                    { type: "text", text: "hi" },
                ],
            },
        },
        {
            type: "message",
            id: "t1",
            message: { role: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "bash" }] },
        },
        {
            type: "message",
            id: "tr1",
            message: {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "tool-1", content: "password=secret" }],
            },
        },
        {
            type: "message",
            id: "tc2",
            timestamp: "2026-07-08T00:00:03.000Z",
            message: {
                role: "assistant",
                content: [
                    { type: "toolCall", id: "tool-2", name: "read", arguments: { path: "README.md" } },
                    { type: "unknown_metadata", payload: { internal: true } },
                ],
            },
        },
        {
            type: "message",
            id: "tr2",
            timestamp: "2026-07-08T00:00:05.000Z",
            message: {
                role: "toolResult",
                toolCallId: "tool-2",
                toolName: "read",
                isError: false,
                content: [{ type: "text", text: "actual tool output" }],
                details: { fullOutputPath: "/tmp/read-output" },
            },
        },
        { type: "model_change", id: "m1", provider: "test", modelId: "initial" },
        { type: "thinking_level_change", id: "th1", thinkingLevel: "off" },
        { type: "model_change", id: "m2", provider: "test", modelId: "later" },
        { type: "thinking_level_change", id: "th2", thinkingLevel: "medium" },
    ];
    const cwd = await fsRealpath(runtimeProjectRoot());
    const manager = SessionManager.create(cwd, getRunWieldSessionDir(cwd), { id: "persisted-1" });
    for (const entry of branch) {
        if (entry.type === "message") manager.appendMessage(entry.message as PersistedFixtureMessage);
        else if (entry.type === "custom") manager.appendCustomEntry(String(entry.customType), entry.data);
        else if (entry.type === "model_change") {
            manager.appendModelChange(String(entry.provider), String(entry.modelId));
        } else if (entry.type === "thinking_level_change") {
            manager.appendThinkingLevelChange(String(entry.thinkingLevel));
        }
    }
    const sessionPath = manager.getSessionFile();
    if (!sessionPath) throw new Error("fixture transcript was not persisted");
    const runtime = createSessionRuntime();

    const result = await runtime.resumeSession({
        cwd,
        sessionId: "persisted-1",
        sessionPath,
    });

    assertEquals("hostedSession" in result, false);
    assertEquals("sessionManager" in result, false);
    assertEquals(result.sessionManagerId, "persisted-1");
    assertEquals(
        result.replayEvents.map((event) => event.type),
        [
            RuntimeEventTypes.USER_MESSAGE,
            RuntimeEventTypes.ASSISTANT_THINKING_DELTA,
            RuntimeEventTypes.ASSISTANT_THINKING_END,
            RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
            RuntimeEventTypes.USAGE,
            RuntimeEventTypes.TOOL_START,
            RuntimeEventTypes.USAGE,
            RuntimeEventTypes.TOOL_END,
            RuntimeEventTypes.TOOL_START,
            RuntimeEventTypes.USAGE,
            RuntimeEventTypes.TOOL_END,
            RuntimeEventTypes.SYSTEM_STATUS,
            RuntimeEventTypes.SYSTEM_STATUS,
        ],
    );
    assertEquals(
        result.replayEvents.flatMap((event) => (event.type === RuntimeEventTypes.SYSTEM_STATUS ? [event.message] : [])),
        ["Model changed: test/later", "Thinking level changed: medium"],
    );
    const modernToolEnd = result.replayEvents.find(
        (event): event is RuntimeToolEndEvent =>
            event.type === RuntimeEventTypes.TOOL_END && event.toolCallId === "tool-2",
    );
    const modernToolStart = result.replayEvents.find(
        (event): event is RuntimeToolStartEvent =>
            event.type === RuntimeEventTypes.TOOL_START && event.toolCallId === "tool-2",
    );
    assertEquals(modernToolStart?.title, "read README.md");
    assertEquals(modernToolStart?.kind, "read");
    assertEquals(modernToolEnd?.output, "actual tool output");
    assertEquals(modernToolEnd?.content, [{ type: "text", text: "actual tool output" }]);
    assertEquals(modernToolEnd?.details, { fullOutputPath: "/tmp/read-output" });
    assertEquals(typeof modernToolEnd?.durationMs, "number");
    assertEquals(modernToolEnd?.durationMs! >= 0, true);
    const assistantMessage = result.replayEvents.find(
        (event): event is RuntimeAssistantTextDeltaEvent => event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
    );
    assertEquals(assistantMessage?.agentName, "Planner");
    const replayThinkingEvents = result.replayEvents.filter(
        (event): event is RuntimeAssistantThinkingDeltaEvent | RuntimeAssistantThinkingEndEvent =>
            event.type === RuntimeEventTypes.ASSISTANT_THINKING_DELTA ||
            event.type === RuntimeEventTypes.ASSISTANT_THINKING_END,
    );
    assertEquals(
        replayThinkingEvents.map((event) => event.agentName),
        ["Planner", "Planner"],
    );
    const legacyToolEnd = result.replayEvents.find(
        (event) => event.type === RuntimeEventTypes.TOOL_END && event.toolCallId === "tool-1",
    );
    assert(legacyToolEnd?.type === RuntimeEventTypes.TOOL_END);
    assertEquals(legacyToolEnd.output, "password=secret");
    assertEquals(legacyToolEnd.content, [{ type: "text", text: "password=secret" }]);
    assertEquals(JSON.stringify(result.replayEvents).includes("[object Object]"), false);
    assertEquals(JSON.stringify(result.replayEvents).includes("runwield.active_agent"), false);
});

test("SessionRuntime replays persisted task_completed summaries and manual QA checklists", async () => {
    ensureRuntimeModelFixture();
    const branch = [
        {
            type: "message",
            id: "tc-call",
            timestamp: "2026-07-08T00:00:01.000Z",
            message: {
                role: "assistant",
                content: [{ type: "toolCall", id: "task-tool", name: "task_completed", arguments: {} }],
            },
        },
        {
            type: "message",
            id: "tc-result",
            timestamp: "2026-07-08T00:00:02.000Z",
            message: {
                role: "toolResult",
                toolCallId: "task-tool",
                toolName: "task_completed",
                isError: false,
                content: [],
                details: { outcome: "task_completed", message: "- Implemented the fix." },
            },
        },
        {
            type: "custom",
            id: "qa-checklist",
            timestamp: "2026-07-08T00:00:03.000Z",
            customType: "runwield.manual_qa_checklist",
            data: {
                agentName: " Operator ",
                text: " Manual verification steps for fix\n- Check resume. ",
            },
        },
    ];
    const cwd = await fsRealpath(runtimeProjectRoot());
    const manager = SessionManager.create(cwd, getRunWieldSessionDir(cwd), { id: "persisted-workflow" });
    manager.appendCustomEntry("runwield.active_agent", { agentName: "engineer" });
    for (const entry of branch) {
        if (entry.type === "message") manager.appendMessage(entry.message as PersistedFixtureMessage);
        else manager.appendCustomEntry(String(entry.customType), entry.data);
    }
    const modernChecklistText = "Manual verification steps for fix\n- Check the original tool call ID.";
    const modernCall = fauxToolCall("manual_qa_completed", { checklistMarkdown: modernChecklistText });
    const hostedSession = new HostedSession({ id: "persisted-workflow", cwd });
    hostedSession.setRootSessionManager(manager);
    sessionValidationFeedback.presentManualQaChecklist(hostedSession, {
        text: modernChecklistText,
        toolCallId: modernCall.id,
    });
    await hostedSession.dispose();
    const sessionPath = manager.getSessionFile();
    if (!sessionPath) throw new Error("fixture transcript was not persisted");
    const runtime = createSessionRuntime();

    const result = await runtime.resumeSession({
        cwd,
        sessionId: "persisted-workflow",
        sessionPath,
    });
    const workflowMessages = result.replayEvents.filter(
        (event): event is RuntimeAssistantTextDeltaEvent =>
            event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA && event.messageKind === "workflow",
    );

    assertEquals(
        workflowMessages.map((event) => event.workflowMessage),
        ["task_completed", "manual_qa_checklist", "manual_qa_checklist"],
    );
    assertEquals(workflowMessages[0].delta, "**Task completed.**\n\n- Implemented the fix.");
    assertEquals(workflowMessages[1].delta, "Manual verification steps for fix\n- Check resume.");
    assertEquals(workflowMessages[1].agentName, "Operator");
    assertEquals("toolCallId" in workflowMessages[1], false);
    assertEquals(workflowMessages[2].delta, modernChecklistText);
    assertEquals(workflowMessages[2].agentName, "Operator");
    assertEquals(workflowMessages[2].toolCallId, modernCall.id);
});

test("SessionRuntime close operations dispose sessions by id", async () => {
    const runtime = makeRuntime();
    const first = await runtime.createSession({ cwd: runtimeProjectRoot() });
    const second = await runtime.createSession({ cwd: runtimeProjectRoot() });

    assertEquals(await runtime.closeSession(first.sessionId), { ok: true, closed: true });
    assertEquals(runtime.getSessionSnapshot(first.sessionId), null);
    assertEquals(await runtime.closeAllSessionsWhenIdle(), { ok: true, closed: 1 });
    assertEquals(runtime.getSessionSnapshot(second.sessionId), null);
    assertEquals(runtime.listSessions(), []);
});

test("SessionRuntime close settles cleanup when MCP pool close fails", async (t) => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const hostedSession = sessionHost.requireSession(sessionId);
    const events: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event.type);
    });
    const { integration: pool } = await startMcpIntegration({
        ...mcpFixtureHost(runtimeProjectRoot()),
        servers: [mcpFixtureServer()],
    });
    // Failure comes from the external Pi SDK; retain the real integration close path.
    const emit = ExtensionRunner.prototype.emit;
    let mcpShutdownFailed = false;
    t.mock.method(
        ExtensionRunner.prototype,
        "emit",
        async function (this: ExtensionRunner, event: Parameters<typeof emit>[0]) {
            const result = await emit.call(this, event);
            if (event.type === "session_shutdown" && this.getCommand("mcp")) {
                mcpShutdownFailed = true;
                throw new Error("fixture SDK shutdown failed");
            }
            return result;
        },
    );
    await hostedSession.setMcpIntegration(pool);

    assertEquals(await runtime.closeSession(sessionId), { ok: true, closed: true });
    assertEquals(mcpShutdownFailed, true);

    assertEquals(runtime.getSessionSnapshot(sessionId), null);
    assertEquals(runtime.listSessions(), []);
    assertEquals(events.includes(RuntimeEventTypes.SESSION_CLOSED), true);
});

test("SessionRuntime snapshot derives workflow context from active execution workflow fallback", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.setActiveExecutionWorkflow({
        planName: "footer-plan",
        triageMeta: { classification: "PLANNED_CHANGE", complexity: "MEDIUM" },
        executionAgent: "engineer",
    });

    assertEquals(runtime.getSessionSnapshot(sessionId)?.workflowContext, {
        canReopenPlanReview: false,
        liveQuestion: false,
        livePlanReview: false,
        liveCodeReview: false,
        liveReviewUrl: undefined,
        routingIntent: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        planName: "footer-plan",
    });
});

test("SessionRuntime snapshot prefers explicit workflow context over active execution fallback", async () => {
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.setWorkflowExecutionContext({
        planName: "explicit-plan",
        triageMeta: { routingIntent: "PROJECT", complexity: "HIGH" },
    });
    hostedSession.setActiveExecutionWorkflow({
        planName: "fallback-plan",
        triageMeta: { classification: "PLANNED_CHANGE", complexity: "MEDIUM" },
        executionAgent: "engineer",
    });

    assertEquals(runtime.getSessionSnapshot(sessionId)?.workflowContext, {
        canReopenPlanReview: false,
        liveQuestion: false,
        livePlanReview: false,
        liveCodeReview: false,
        liveReviewUrl: undefined,
        routingIntent: "PROJECT",
        complexity: "HIGH",
        planName: "explicit-plan",
    });
});

test("user-authorized agent switch releases active workflows", async () => {
    ensureRuntimeModelFixture();
    const sessionHost = new SessionHost();
    const runtime = makeRuntime({ sessionHost });
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), agentName: "engineer" });
    const hostedSession = sessionHost.requireSession(sessionId);
    hostedSession.setWorkflowPlanName("release-plan");
    await runtime.setActiveExecutionWorkflow(sessionId, {
        planName: "release-plan",
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgent: "engineer",
        executionStarted: true,
        executionAttemptStartedAtMs: 123,
        projectRoot: runtimeProjectRoot(),
        executionCwd: runtimeProjectRoot(),
    });
    await runtime.switchAgent(sessionId, { agentName: "planner", releaseActiveWorkflow: true });

    const snapshot = runtime.getSessionSnapshot(sessionId);
    assertEquals(snapshot?.activeAgent, "planner");
    assertEquals(snapshot?.activeExecutionWorkflow, null);
    assertEquals(snapshot?.workflowContext?.planName, "release-plan");
});

test("SessionRuntime rejects image user turns before submission events", async () => {
    const runtime = makeRuntime();
    const { sessionId } = await runtime.createSession({ cwd: runtimeProjectRoot(), selectDefaultAgent: true });
    const events: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        events.push(event.type);
    });

    await assertRejects(
        () =>
            runtime.promptUserTurn(sessionId, {
                initialRequest: "look before accepting",
                initialImages: [{ base64: btoa("img"), mimeType: "image/png" }],
                modelOverride: "agy-cli/gemini-3.8-flash",
            }),
        Error,
        "Antigravity (agy-cli) was removed",
    );

    assertEquals(events.includes(RuntimeEventTypes.USER_MESSAGE), false);
    assertEquals(events.includes(RuntimeEventTypes.TURN_START), false);
});

test("notification routing follows accepted input, not the observing surface", async () => {
    const sessionHost = new SessionHost();
    const agentSession = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agentSession);
    const hosted = sessionHost.getSession(sessionId);
    assertExists(hosted);
    assertEquals((await runtime.steerSession(sessionId, "From the phone", [], "workspace")).queued, true);
    assertEquals(hosted.notificationSurface, "workspace");
    runtime.getSessionSnapshot(sessionId);
    assertEquals(hosted.notificationSurface, "workspace");
    assertEquals((await runtime.steerSession(sessionId, "From the terminal", [], "tui")).queued, true);
    assertEquals(hosted.notificationSurface, "tui");
    agentSession.isStreaming = false;
    assertEquals((await runtime.steerSession(sessionId, "Too late", [], "workspace")).queued, false);
    assertEquals(hosted.notificationSurface, "tui");
    runtime.queueNextTurnMessage(sessionId, "Queued in ACP", [], { inputSurface: "acp" });
    assertEquals(hosted.notificationSurface, "acp");
    assertEquals(runtime.takeNextTurnMessage(sessionId).message?.inputSurface, "acp");
});

test("Workspace gets a stop alert even when the handler suppresses its normal attention event", async () => {
    await withRuntimeCommandFixture("runtime-stop-alert-", async ({ projectRoot, setModelResponseFactory }) => {
        const sessionHost = new SessionHost();
        const runtime = makeRuntime({ sessionHost });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "guide" });
            const hosted = sessionHost.getSession(sessionId);
            assertExists(hosted);
            setModelResponseFactory(() => {
                hosted.suppressNextAgentStoppedAttention();
                return fauxAssistantMessage(fauxText("Finished."));
            });
            const attention: RuntimeAttentionRequestedEvent[] = [];
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.ATTENTION_REQUESTED) attention.push(event);
            });
            await runtime.promptUserTurn(sessionId, { initialRequest: "Finish this turn", inputSurface: "workspace" });
            assertEquals(attention.filter((event) => event.reason === "agentStopped").length, 1);
            assertEquals(attention[0].notificationSurface, "workspace");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("managed Plan review requests persist the container before the adapter starts", async () => {
    await withRuntimeCommandFixture("runtime-review-bookmark-", async ({ homeDir, projectRoot }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const first = await plans.write({ name: "first", body: "# First" });
        const sequence = await plans.write({ name: "sequence", body: "# Sequence", type: "sequence" });
        const child = await plans.write({ name: "child", body: "# Child", parentId: sequence.id });
        const ownerStore = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const fileStore = openFileSessionStore();
        const runtime = createSessionRuntime({
            sessionStore: ownerStore,
            ownerProcessKind: "test",
            ownerInstanceId: "review-bookmark-writer",
        });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            const managed = runtime.getSessionSnapshot(sessionId)?.managed;
            assert(managed);
            assertEquals(fileStore.getLastPlanReview(managed.runwieldSessionId, managed.projectId), null);
            const seenAtLaunch: Array<LastPlanReviewReference | null> = [];
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction: () => {
                    seenAtLaunch.push(fileStore.getLastPlanReview(managed.runwieldSessionId, managed.projectId));
                    return { outcome: "canceled" };
                },
            });
            const onSurfaceReady = () => {};
            const request = (planId: string, planName: string, extra: Record<string, string> = {}) =>
                runtime.requestInteraction(sessionId, {
                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                    prompt: `Review ${planName}`,
                    _meta: {
                        planId,
                        planName,
                        planningAgentName: "planner",
                        reviewUrl: "https://example.test/review",
                        onSurfaceReady,
                        ...extra,
                    },
                });
            assertEquals((await request(first.id, "first")).outcome, "canceled");
            assertEquals(seenAtLaunch[0]?.planId, first.id);
            assertEquals(
                (
                    await request(child.id, "child", {
                        reviewContainerPlanId: sequence.id,
                        reviewContainerPlanName: "sequence",
                        planningAgentName: "architect",
                    })
                ).outcome,
                "canceled",
            );
            assertEquals(seenAtLaunch[1]?.planId, sequence.id);
            assertEquals(fileStore.getLastPlanReview(managed.runwieldSessionId, managed.projectId), seenAtLaunch[1]);
            assertEquals(Object.keys(seenAtLaunch[1] || {}).sort(), [
                "planId",
                "planName",
                "planningAgentName",
                "requestedAt",
            ]);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            fileStore.close();
            ownerStore.close();
        }
    });
});

test("image paste keeps the manager and pending prompt images survive submission", async () => {
    await withRuntimeCommandFixture("runtime-real-image-", async ({ projectRoot, setModelResponseFactory }) => {
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({ cwd: projectRoot });
        const image = { base64: RUNTIME_TEST_PNG, mimeType: "image/png" };
        const events: SessionRuntimeEvent[] = [];
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            events.push(event);
        });
        setModelResponseFactory(async () => {
            const persisted = await runtime.persistSessionImage(created.sessionId, image);
            if (!("base64" in persisted)) throw new Error(persisted.error);
            if (!persisted.path) throw new Error("Image was not persisted");
            assertEquals(persisted.ref?.startsWith("attachment:"), true);
            assertEquals(Buffer.from(await fsReadFile(persisted.path)).toString("base64"), RUNTIME_TEST_PNG);
            return fauxAssistantMessage(fauxText("Image received."));
        });
        try {
            const pasted = await runtime.persistSessionImage(created.sessionId, image);
            if (!("base64" in pasted)) throw new Error(pasted.error);
            if (!pasted.path) throw new Error("Pasted image was not persisted");
            assertEquals(Buffer.from(await fsReadFile(pasted.path)).toString("base64"), RUNTIME_TEST_PNG);
            assertEquals(runtime.getSessionSnapshot(created.sessionId)?.managed?.dormant, false);
            assertEquals(
                (
                    await runtime.promptUserTurn(created.sessionId, {
                        initialRequest: "Inspect.",
                        initialImages: [image],
                    })
                ).ok,
                true,
            );
            const message = events.find((event) => event.type === RuntimeEventTypes.USER_MESSAGE);
            assertEquals(message?.images?.[0]?.ref?.startsWith("attachment:"), true);
            if (!message?.images?.[0]?.path) throw new Error("Prompt image was not persisted");
            assertEquals(Buffer.from(await fsReadFile(message.images[0].path)).toString("base64"), RUNTIME_TEST_PNG);
            assertEquals(runtime.getSessionSnapshot(created.sessionId)?.managed?.dormant, false);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("managed turn reconciles steering when the external SDK omits queue notifications", async () => {
    await withRuntimeCommandFixture("runtime-silent-sdk-", async ({ projectRoot, setModelResponseFactories }) => {
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        const created = await runtime.createSession({ cwd: projectRoot });
        await runtime.switchAgent(created.sessionId, { agentName: "guide" });
        const events: SessionRuntimeEvent[] = [];
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            events.push(event);
        });
        let followup = "";
        setModelResponseFactories([
            async () => {
                const sdk = host.requireSession(created.sessionId).getRootAgentSession();
                // The fault belongs to the external Pi SDK; owned runtime, queue,
                // manager, activation, and handler all execute normally.
                if (!sdk) throw new Error("Active Pi SDK session is missing");
                Reflect.set(sdk, "_emitQueueUpdate", () => {});
                assertEquals((await runtime.steerSession(created.sessionId, "silent steering")).queued, true);
                return fauxAssistantMessage(fauxText("First reply."));
            },
            (context) => {
                followup = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Steering handled."));
            },
        ]);
        try {
            assertEquals((await runtime.promptUserTurn(created.sessionId, { initialRequest: "start" })).ok, true);
            assertStringIncludes(followup, "silent steering");
            assertEquals(
                events
                    .filter((event) => event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED)
                    .map((event) => event.status),
                ["queued", "consumed"],
            );
            assertEquals(
                events.filter(
                    (event) => event.type === RuntimeEventTypes.USER_MESSAGE && event.text === "silent steering",
                ).length,
                1,
            );
            assertEquals(runtime.getQueuedMessages(created.sessionId), []);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

for (const clearWhileRestoring of [false, true]) {
    test(
        clearWhileRestoring
            ? "SessionRuntime waits for active recall restoration before clearing the queue"
            : "SessionRuntime waits for active recall restoration before another recall",
        async () => {
            const sessionHost = new SessionHost();
            const agent = makeSteeringAgentSession();
            const runtime = makeRuntime({ sessionHost });
            const sessionId = await attachExternalAgentSession(runtime, sessionHost, agent);
            await runtime.steerSession(sessionId, "keep");
            await runtime.steerSession(sessionId, "recall first");
            const restoring = deferredVoid();
            const resumeRestore = deferredVoid();
            const steer = agent.steer.bind(agent);
            agent.steer = async (text) => {
                restoring.resolve();
                await resumeRestore.promise;
                await steer(text);
            };

            const first = runtime.dequeueLastQueuedMessage(sessionId);
            await restoring.promise;
            const second = clearWhileRestoring
                ? runtime.clearQueuedMessages(sessionId)
                : runtime.dequeueLastQueuedMessage(sessionId);
            await Promise.resolve();
            assertEquals(agent.getSteeringMessages(), []);
            resumeRestore.resolve();
            assertEquals((await first).message?.text, "recall first");
            const result = await second;
            if ("cleared" in result) assertEquals(result.cleared, 1);
            else {
                assert(typeof result.message === "object");
                assertEquals(result.message?.text, "keep");
            }
            assertEquals(runtime.getQueuedMessages(sessionId), []);
            assertEquals(agent.getSteeringMessages(), []);
        },
    );
}

for (const restoreInFlight of [false, true]) {
    test(
        restoreInFlight
            ? "SessionRuntime clear behind an active restore preserves subsequently submitted steering"
            : "SessionRuntime clear does not dequeue steering submitted after clear was called",
        async () => {
            const sessionHost = new SessionHost();
            const agent = makeSteeringAgentSession();
            const runtime = makeRuntime({ sessionHost });
            const sessionId = await attachExternalAgentSession(runtime, sessionHost, agent);
            await runtime.steerSession(sessionId, "clear me");
            const restoring = deferredVoid();
            const restoreReleased = deferredVoid();
            let recall: ReturnType<SessionRuntime["dequeueLastQueuedMessage"]> | undefined;
            if (restoreInFlight) {
                await runtime.steerSession(sessionId, "recall me");
                const steer = agent.steer.bind(agent);
                agent.steer = async (text) => {
                    if (text === "clear me") {
                        restoring.resolve();
                        await restoreReleased.promise;
                    }
                    await steer(text);
                };
                recall = runtime.dequeueLastQueuedMessage(sessionId);
                await restoring.promise;
            }
            const cleared = runtime.clearQueuedMessages(sessionId);
            const later = runtime.steerSession(sessionId, "submitted after clear");
            restoreReleased.resolve();

            if (recall) assertEquals((await recall).message?.text, "recall me");
            assertEquals(await cleared, { ok: true, cleared: 1 });
            assertEquals((await later).queued, true);
            assertEquals(agent.getSteeringMessages(), ["submitted after clear"]);
            assertEquals(
                runtime.getQueuedMessages(sessionId).map(({ text }) => text),
                ["submitted after clear"],
            );
        },
    );
}

test("SessionRuntime retains outstanding image steering when the stream stops during recall restoration", async () => {
    const sessionHost = new SessionHost();
    const agent = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agent);
    const statuses: string[] = [];
    runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) {
            statuses.push(`${event.status}:${event.message.text}:${event.message.delivery}`);
        }
    });
    const images = [{ base64: btoa("outstanding"), mimeType: "image/png" }];
    await runtime.steerSession(sessionId, "delivered");
    const remaining = await runtime.steerSession(sessionId, "retain this", images, "workspace");
    await runtime.steerSession(sessionId, "recall this");
    const steer = agent.steer.bind(agent);
    agent.steer = async (text) => {
        await steer(text);
        agent.consumeNextSteering();
        agent.isStreaming = false;
    };

    assertEquals((await runtime.dequeueLastQueuedMessage(sessionId)).message?.text, "recall this");
    const next = runtime.takeNextTurnMessage(sessionId).message;
    assertEquals(next?.id, remaining.message?.id);
    assertEquals(next?.delivery, "next_turn");
    assertEquals(next?.text, "retain this");
    assertEquals(next?.images, images);
    assertEquals(next?.inputSurface, "workspace");
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    assertEquals(agent.getSteeringMessages(), []);
    assertEquals(statuses.slice(3), [
        "dequeued:recall this:steer",
        "consumed:delivered:steer",
        "queued:retain this:next_turn",
        "consumed:retain this:next_turn",
    ]);
});

test("SessionRuntime cancellation fences a backend restoration that returns after Stop", async () => {
    const sessionHost = new SessionHost();
    const agent = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agent);
    await runtime.steerSession(sessionId, "pending");
    await runtime.steerSession(sessionId, "recall");
    const restoring = deferredVoid();
    const resumeRestore = deferredVoid();
    const steer = agent.steer.bind(agent);
    agent.steer = async (text) => {
        restoring.resolve();
        await resumeRestore.promise;
        await steer(text);
    };

    const recall = runtime.dequeueLastQueuedMessage(sessionId);
    await restoring.promise;
    assertEquals(runtime.cancelSession(sessionId), { ok: true, aborted: true });
    resumeRestore.resolve();

    assertEquals((await recall).message?.text, "recall");
    assertEquals(runtime.getQueuedMessages(sessionId), []);
    assertEquals(agent.getSteeringMessages(), []);
});

for (const insideHook of [false, true]) {
    test(
        insideHook
            ? "recall preserves native images queued inside a Pi input hook"
            : "recall preserves a native image steer appended while Pi prepares the Runtime submission",
        async () => {
            await withRuntimeCommandFixture(
                "runtime-interleaved-sdk-",
                async ({ projectRoot, setModelResponseFactories }) => {
                    const host = new SessionHost();
                    const runtime = new SessionRuntime({
                        sessionHost: host,
                        sessionStore: openFileSessionStore(),
                        ownsSessionStore: true,
                        ownerProcessKind: "test",
                        ownerInstanceId: crypto.randomUUID(),
                    });
                    const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                    const nativeText = "Keep this native steering";
                    const runtimeText = "Recall the Runtime steering";
                    const nativeImage = { type: "image" as const, data: RUNTIME_TEST_PNG, mimeType: "image/png" };
                    const inputStarted = deferredVoid();
                    const releaseInput = deferredVoid();
                    let followup = "";
                    setModelResponseFactories([
                        async () => {
                            const sdk = host.requireSession(sessionId).getRootAgentSession();
                            assert(sdk instanceof AgentSession);
                            const runner = sdk.extensionRunner;
                            const hasHandlers = runner.hasHandlers.bind(runner);
                            const emitInput = runner.emitInput.bind(runner);
                            runner.hasHandlers = (event) => event === "input" || hasHandlers(event);
                            runner.emitInput = async (...args) => {
                                if (args[0] === runtimeText) {
                                    if (insideHook) {
                                        assertEquals(await sdk.steer(nativeText, [nativeImage]), "queued");
                                        assertEquals(await sdk.followUp("Native follow-up", [nativeImage]), "queued");
                                    } else {
                                        inputStarted.resolve();
                                        await releaseInput.promise;
                                    }
                                }
                                return await emitInput(...args);
                            };
                            const submission = runtime.steerSession(sessionId, runtimeText);
                            if (!insideHook) {
                                try {
                                    await inputStarted.promise;
                                    assertEquals(await sdk.steer(nativeText, [nativeImage]), "queued");
                                } finally {
                                    releaseInput.resolve();
                                }
                            }
                            assertEquals((await submission).queued, true);
                            assertEquals(sdk.getSteeringMessages(), [nativeText, runtimeText]);
                            const recalled = await runtime.dequeueLastQueuedMessage(sessionId);
                            assertEquals(recalled.message?.text, runtimeText);
                            assertEquals(sdk.getSteeringMessages(), [nativeText]);
                            if (insideHook) assertEquals(sdk.getFollowUpMessages(), ["Native follow-up"]);
                            const [retained] = sdk.agent.peekQueuedMessages();
                            assert(retained?.role === "user" && Array.isArray(retained.content));
                            assertEquals(retained.content, [{ type: "text", text: nativeText }, nativeImage]);
                            assertEquals(runtime.getQueuedMessages(sessionId), []);
                            return fauxAssistantMessage(fauxText("First reply."));
                        },
                        (context) => {
                            followup = JSON.stringify(context.messages);
                            return fauxAssistantMessage(fauxText("Native image steering handled."));
                        },
                        (context) => {
                            followup = JSON.stringify(context.messages);
                            return fauxAssistantMessage(fauxText("Native follow-up handled."));
                        },
                    ]);
                    try {
                        assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Start." })).ok, true);
                        assertStringIncludes(followup, nativeText);
                        if (insideHook) {
                            assertStringIncludes(followup, "Native follow-up");
                            assertEquals(followup.split(RUNTIME_TEST_PNG).length - 1, 2);
                        }
                        assertEquals(followup.includes(runtimeText), false);
                    } finally {
                        await runtime.closeAllSessionsWhenIdle();
                    }
                },
            );
        },
    );
}

test("recall leaves an untracked backend message alone when only a full clear is available", async () => {
    const sessionHost = new SessionHost();
    const agent = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agent);
    await agent.steer("native input");
    const queued = await runtime.steerSession(sessionId, "runtime input");
    const recalled = await runtime.dequeueLastQueuedMessage(sessionId);
    assertEquals(recalled.ok, false);
    assertEquals(recalled.message, null);
    assertEquals(agent.getSteeringMessages(), ["native input", "runtime input"]);
    assertEquals(runtime.getQueuedMessages(sessionId), [queued.message]);
});

test("recall skips silently consumed steering even when native input replaces it", async () => {
    const sessionHost = new SessionHost();
    const agent = makeSteeringAgentSession();
    const runtime = makeRuntime({ sessionHost });
    const sessionId = await attachExternalAgentSession(runtime, sessionHost, agent);
    await runtime.steerSession(sessionId, "already delivered");
    agent.consumeNextSteeringSilently();
    agent.getSteeringMessages().push("native input");
    assertEquals((await runtime.dequeueLastQueuedMessage(sessionId)).message, null);
    assertEquals(agent.getSteeringMessages(), ["native input"]);
    assertEquals(runtime.getQueuedMessages(sessionId), []);
});
