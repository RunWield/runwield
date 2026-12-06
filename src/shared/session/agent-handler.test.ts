import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan as savePlan, seedPlanState } from "../testing/plan-state-fixture.ts";
import { createPlanWrittenTool } from "@runwield/session-runtime/host/plan-submission";
import { applySharedPlanReviewDecision } from "@runwield/plans/testing/retained-review";
import { capturePlanReviewInput } from "@runwield/plans/testing/retained-review";
import { test } from "node:test";
import { join } from "node:path";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { approvePlanForExecution } from "../testing/ready-plan-fixture.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { assertEquals, assertExists, assertRejects } from "../../testing/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { type ExtensionToolContext, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createTaskCompletedTool } from "@runwield/session-runtime/host/native-tools/task-completed";
import { createAgentHandler } from "@runwield/session-runtime/host/active-agent";
import { HostedSession, type AgentHandler } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { RuntimeEventTypes, type RuntimeQueuedMessage } from "@runwield/session-runtime/events";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { workflowEvents } from "@runwield/workflow/events";
import { listPendingTaskCompletions, recordAcceptedTaskCompletion } from "@runwield/workflow/completion-outbox";

import { dispatchPostTriage } from "@runwield/session-runtime/host/interactive-workflow";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { makeValidationProjectRoot } from "../../../test-support/integration/workflow/validation-test-helpers.ts";
import { makeValidationCheckpoint } from "@runwield/workflow/state";

import { PlanAccessMismatchError } from "@runwield/plans/checkout-access";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import { hostFixture } from "../../../test-support/integration/workflow/testing/validation-host-fixture.ts";

const EXTENSION_CONTEXT = {} as ExtensionToolContext;
type HostedSessionManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;

function hostedSessionManager(sessionManager: SessionManager): HostedSessionManager {
    return sessionManager as HostedSessionManager;
}

interface CapturedRuntimeEvent {
    type: string;
    agentName?: string;
    reason?: string;
    workflowMessage?: string;
    message?: string | RuntimeQueuedMessage;
    toolName?: string;
}

interface ActiveHandlerFixture {
    handler: AgentHandler;
    hostedSession: HostedSession;
    sessionManager: SessionManager;
}

async function activateHandler(
    projectRoot: string,
    agentName: string,
    events: CapturedRuntimeEvent[],
    customToolFactory?: (session: HostedSession) => ToolDefinition[],
): Promise<ActiveHandlerFixture> {
    const sessionManager = SessionManager.inMemory(projectRoot);
    const hostedSession = new HostedSession({
        id: `agent-handler-${crypto.randomUUID()}`,
        cwd: projectRoot,
        sessionManager: hostedSessionManager(sessionManager),
        eventSink: { emit: (event: CapturedRuntimeEvent) => events.push(event) },
    });
    const customTools = customToolFactory?.(hostedSession);
    const handler = createAgentHandler(agentName, { hostedSession, customTools });
    await ensureRootAgentSession({
        hostedSession,
        agentName,
        activeHandler: handler,
        sessionManager,
        customTools,
    });
    return { handler, hostedSession, sessionManager };
}

function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => {};
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

test("agent handler completes a real root turn and requests user attention", async () => {
    await withRuntimeCommandFixture("agent-handler-turn-", async ({ projectRoot, setModelResponse }) => {
        const events: CapturedRuntimeEvent[] = [];
        setModelResponse("Fixture answer from the real Guide root session.");
        const fixture = await activateHandler(projectRoot, "guide", events);

        const result = await fixture.handler("Explain the fixture.", [], fixture.sessionManager);

        assertEquals(result, { kind: "complete" });
        assertEquals(
            events.some(
                (event) =>
                    event.type === RuntimeEventTypes.ATTENTION_REQUESTED &&
                    event.reason === "agentStopped" &&
                    event.agentName === "guide",
            ),
            true,
        );
        fixture.hostedSession.dispose();
    });
});

test("agent handler routes a real triage tool outcome through Operator completion", async () => {
    await withRuntimeCommandFixture("agent-handler-operation-", async ({ projectRoot, setModelMessages }) => {
        const events: CapturedRuntimeEvent[] = [];
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("triage_report", {
                    routingIntent: "OPERATION",
                    complexity: "LOW",
                    summary: "Inspect the fixture state without changing code.",
                    sessionName: "Inspect fixture state",
                }),
            ),
            fauxAssistantMessage(
                fauxToolCall("task_completed", {
                    message: "- Inspected the isolated fixture state.",
                }),
            ),
        ]);
        const fixture = await activateHandler(projectRoot, "router", events);

        const result = await fixture.handler("Inspect the fixture state.", [], fixture.sessionManager);

        assertEquals(result, { kind: "complete" });
        assertEquals(fixture.hostedSession.getRootAgentName(), "operator");
        assertEquals(
            events.some((event) => event.type === RuntimeEventTypes.AGENT_CHANGED && event.agentName === "operator"),
            true,
        );
        assertEquals(
            events.some(
                (event) =>
                    event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA && event.workflowMessage === "task_completed",
            ),
            true,
        );
        fixture.hostedSession.dispose();
    });
});

test("agent handler does not redispatch a stale Triage report on a later invocation", async () => {
    await withRuntimeCommandFixture("agent-handler-stale-triage-", async ({ projectRoot, setModelResponse }) => {
        const events: CapturedRuntimeEvent[] = [];
        setModelResponse("The later Router invocation completed without another routing decision.");
        const fixture = await activateHandler(projectRoot, "router", events);
        workflowEvents(fixture.hostedSession).publish({
            toolCallId: "stale-triage",
            kind: "triage_report",
            payload: {
                routingIntent: "INQUIRY",
                complexity: "LOW",
                summary: "A prior Router invocation already reported this request.",
            },
        });

        const result = await fixture.handler("A later request.", [], fixture.sessionManager);

        assertEquals(result, { kind: "complete" });
        assertEquals(fixture.hostedSession.getRootAgentName(), "router");
        assertEquals(
            events.filter((event) => event.type === RuntimeEventTypes.AGENT_CHANGED && event.agentName === "guide"),
            [],
        );
        assertEquals(workflowEvents(fixture.hostedSession).pending().length, 1);
        fixture.hostedSession.dispose();
    });
});

test("agent handler rejects a handler whose root Agent changed", async () => {
    await withRuntimeCommandFixture("agent-handler-drift-", async ({ projectRoot }) => {
        const events: CapturedRuntimeEvent[] = [];
        const fixture = await activateHandler(projectRoot, "guide", events);
        const staleRouterHandler = createAgentHandler("router", { hostedSession: fixture.hostedSession });

        await assertRejects(
            () => staleRouterHandler("Continue.", [], fixture.sessionManager),
            Error,
            'active handler "router" does not match root agent "guide"',
        );
        fixture.hostedSession.dispose();
    });
});

test("agent handler does not treat a resume phrase as Pair authority", async () => {
    await withRuntimeCommandFixture("agent-handler-pair-", async ({ projectRoot, setModelResponse }) => {
        const events: CapturedRuntimeEvent[] = [];
        setModelResponse("Continuing the isolated Pair execution.");
        const fixture = await activateHandler(projectRoot, "engineer", events);
        fixture.hostedSession.setActiveExecutionWorkflow({
            planName: "fixture-plan",
            triageMeta: { classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionStarted: true,
            collaborationStyle: "pair",
            pairCheckpointCount: 1,
            pairPauseReason: "stop",
            pairStopRequested: true,
        });

        await fixture.handler("resume execution", [], fixture.sessionManager);

        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.pairPauseReason, "stop");
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.pairStopRequested, true);
        fixture.hostedSession.dispose();
    });
});

test("a reopened Engineer stops before a turn with an unverified report and can run newly approved work", async () => {
    await withRuntimeCommandFixture(
        "agent-handler-durable-completion-",
        async ({ projectRoot, setModelResponseFactories }) => {
            const planName = "durable-operation";
            const planId = crypto.randomUUID();
            await savePlan(projectRoot, planName, "# Durable operation\n", {
                planId,
                classification: "PLANNED_CHANGE",
            });
            const before = await checkoutPlanDocuments.open(projectRoot).load(planName);
            const sessionDir = join(projectRoot, "sessions");
            const originalManager = SessionManager.create(projectRoot, sessionDir);
            originalManager.appendMessage({ role: "user", timestamp: Date.now(), content: "Implement the Plan." });
            originalManager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
            const original = new HostedSession({
                id: "durable-handler-original",
                cwd: projectRoot,
                sessionManager: hostedSessionManager(originalManager),
            });
            original.setActiveExecutionWorkflow({
                planName,
                triageMeta: { planId, classification: "PLANNED_CHANGE" },
                executionAgent: "engineer",
                executionStarted: true,
                executionAttemptStartedAtMs: 1234,
                projectRoot,
            });
            await createTaskCompletedTool({ hostedSession: original, agentName: "plan-engineer" }).execute(
                "durable-handler-call",
                { message: "- Operation completed before restart." },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
            const [unverified] = listPendingTaskCompletions(original);
            assertExists(unverified);
            const path = originalManager.getSessionFile();
            assertExists(path);
            original.dispose();

            const sessionManager = SessionManager.open(path, sessionDir, projectRoot);
            const events: CapturedRuntimeEvent[] = [];
            let modelTurns = 0;
            setModelResponseFactories([
                () => {
                    modelTurns++;
                    return fauxAssistantMessage(fauxText("Working on the newly approved Plan."));
                },
            ]);
            const resumed = new HostedSession({
                id: "durable-handler-resumed",
                cwd: projectRoot,
                sessionManager: hostedSessionManager(sessionManager),
                eventSink: { emit: (event: CapturedRuntimeEvent) => events.push(event) },
            });
            const handler = createAgentHandler("plan-engineer", { hostedSession: resumed });
            await ensureRootAgentSession({
                hostedSession: resumed,
                agentName: "plan-engineer",
                activeHandler: handler,
                sessionManager,
            });

            for (const request of ["resume", "retry"]) {
                assertEquals(await handler(request, [], sessionManager), { kind: "complete" });
                assertEquals(resumed.getActiveExecutionWorkflow(), null);
                assertEquals(
                    listPendingTaskCompletions(resumed).map(({ completionId }) => completionId),
                    [unverified.completionId],
                );
            }
            assertEquals(modelTurns, 0);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load(planName))?.revision, before?.revision);
            assertEquals(
                events.some((event) => event.type === RuntimeEventTypes.ATTENTION_REQUESTED),
                true,
            );

            await approvePlanForExecution(projectRoot, planName);
            workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
            const plan = await openCheckoutWorkflow({ cwd: projectRoot, planName, planId });
            const attempt = await plan.startOrResume({
                executionCheckout: projectRoot,
                hostedSession: resumed,
                executionHost: sessionExecutionPreparationHost(resumed),
            });
            assertExists(attempt.state.packageAttemptId);
            await handler("Continue the independently approved implementation.", [], sessionManager);
            assertEquals(modelTurns, 1);
            assertEquals(
                listPendingTaskCompletions(resumed).map(({ completionId }) => completionId),
                [unverified.completionId],
            );

            const completionTool = createTaskCompletedTool({ hostedSession: resumed, agentName: "plan-engineer" });
            for (const callId of ["other-completion", "handled-completion"]) {
                await completionTool.execute(callId, { message: "Done." }, undefined, undefined, EXTENSION_CONTEXT);
            }
            const sameText = listPendingTaskCompletions(resumed).filter(({ report }) => report === "Done.");
            assertEquals(sameText.length, 2);
            const [other, handled] = sameText;
            resumed.clearActiveExecutionWorkflow();
            const document = await checkoutPlanDocuments.open(projectRoot).load(planName);
            assertExists(document);
            const savedDocument = `${document.path}.temporarily-unavailable`;
            await rename(document.path, savedDocument);
            await mkdir(document.path);
            try {
                await handler("resume", [], sessionManager);
                assertEquals(modelTurns, 1);
                assertEquals(resumed.getActiveExecutionWorkflow(), null);
                assertEquals(
                    listPendingTaskCompletions(resumed).some(
                        ({ completionId }) => completionId === handled.completionId,
                    ),
                    true,
                );
                assertEquals(
                    events.some(
                        ({ message }) =>
                            typeof message === "string" &&
                            message.includes("The saved report is pending") &&
                            message.includes("Retry to verify the original attempt"),
                    ),
                    true,
                );
                resumed.setActiveExecutionWorkflow({ ...attempt.state, executionStarted: true });
                await handler("retry", [], sessionManager);
                assertEquals(
                    events.filter(
                        ({ message }) => typeof message === "string" && message.includes("The saved report is pending"),
                    ).length,
                    2,
                );
                assertEquals(modelTurns, 1);
            } finally {
                await rm(document.path, { recursive: true });
                await rename(savedDocument, document.path);
            }
            await handler("resume", [], sessionManager);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load(planName))?.attrs.executionReport,
                "Done.",
            );
            resumed.dispose();

            const replay = new HostedSession({
                id: "durable-handler-replay",
                cwd: projectRoot,
                sessionManager: hostedSessionManager(SessionManager.open(path, sessionDir, projectRoot)),
            });
            const pending = listPendingTaskCompletions(replay).map(({ completionId }) => completionId);
            assertEquals(pending.includes(handled.completionId), false);
            assertEquals(pending.includes(other.completionId), true);
            assertEquals(pending.includes(unverified.completionId), true);
            replay.dispose();
        },
    );
});

test("verified replacement of an in-place attempt calls for new evidence even with a saved report on disk", async () => {
    await withRuntimeCommandFixture("replacement-report-owner-", async ({ projectRoot, setModelResponseFactory }) => {
        await withRetainedPlanFixture(projectRoot, async () => {
            const planName = "replacement";
            const planId = crypto.randomUUID();
            await savePlan(projectRoot, planName, "# Replacement Plan\n", { planId, classification: "PLANNED_CHANGE" });
            await approvePlanForExecution(projectRoot, planName);
            workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
            const plan = await openCheckoutWorkflow({ cwd: projectRoot, planName, planId });
            const bound = (await plan.startOrResume({ executionCheckout: projectRoot })).state;
            assertExists(bound.inPlaceAttemptId);
            const before = await checkoutPlanDocuments.open(projectRoot).load(planName);
            assertEquals(before?.attrs.inPlaceAttemptId, bound.inPlaceAttemptId);
            const saved = { ...bound, executionStarted: true, inPlaceAttemptId: crypto.randomUUID() };
            await assertRejects(
                () => plan.resumeSavedAttempt({ workflow: saved }),
                PlanAccessMismatchError,
                "durable execution context is missing",
            );

            const sessionDirectory = join(projectRoot, "sessions");
            const manager = SessionManager.create(projectRoot, sessionDirectory);
            manager.appendMessage({
                role: "user",
                timestamp: Date.now(),
                content: "Implement the original Plan attempt.",
            });
            manager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
            const original = new HostedSession({
                id: "replacement-original",
                cwd: projectRoot,
                sessionManager: hostedSessionManager(manager),
            });
            original.setActiveExecutionWorkflow(saved);
            const completionId = recordAcceptedTaskCompletion({
                hostedSession: original,
                toolCallId: "replaced-attempt-report",
                agentName: "plan-engineer",
                report: "The original implementation is done.",
                timestampMs: Date.now(),
            });
            assertExists(completionId);
            const transcriptPath = manager.getSessionFile();
            assertExists(transcriptPath);
            original.dispose();

            let modelTurns = 0;
            setModelResponseFactory(() => {
                modelTurns++;
                return fauxAssistantMessage(fauxText("Unexpected execution."));
            });
            const events: CapturedRuntimeEvent[] = [];
            const sessionManager = SessionManager.open(transcriptPath, sessionDirectory, projectRoot);
            const hostedSession = new HostedSession({
                id: "replacement-reopened",
                cwd: projectRoot,
                sessionManager: hostedSessionManager(sessionManager),
                eventSink: { emit: (event: CapturedRuntimeEvent) => events.push(event) },
            });
            try {
                const handler = createAgentHandler("plan-engineer", { hostedSession });
                await ensureRootAgentSession({
                    hostedSession,
                    agentName: "plan-engineer",
                    activeHandler: handler,
                    sessionManager,
                });
                await handler("resume", [], sessionManager);
                assertEquals(hostedSession.getActiveExecutionWorkflow(), null);
                hostedSession.setActiveExecutionWorkflow(saved);
                await handler("retry", [], sessionManager);
                assertEquals(modelTurns, 0);
                const status = events.flatMap(({ message }) => (typeof message === "string" ? [message] : []));
                assertEquals(status.filter((message) => message.includes("prepare new execution evidence")).length, 2);
                assertEquals(
                    status.some((message) => message.includes("Retry to verify the original attempt")),
                    false,
                );
                assertEquals(
                    listPendingTaskCompletions(hostedSession).map((entry) => entry.completionId),
                    [completionId],
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load(planName))?.revision,
                    before?.revision,
                );
            } finally {
                hostedSession.dispose();
            }
        });
    });
});

test("saved Workflow replay refuses a retained document rebound to a different Plan", async () => {
    const fixture = await hostFixture({ retained: true });
    try {
        await withRetainedPlanFixture(fixture.root, async () => {
            const { planName, triageMeta, worktreeId } = fixture.execution;
            assertExists(triageMeta.planId);
            assertExists(worktreeId);
            const workflow = await openCheckoutWorkflow({ cwd: fixture.root, planName, planId: triageMeta.planId });
            const resume = () => workflow.resumeSavedAttempt({ workflow: fixture.execution });
            const path = fixture.issuedPlan.path;
            const original = await readFile(path, "utf8");
            const rebound = original.replace(triageMeta.planId, crypto.randomUUID());
            assertEquals(rebound === original, false);
            assertEquals((await resume()).state.worktreeId, worktreeId);
            await writeFile(path, rebound);
            try {
                await assertRejects(resume, PlanAccessMismatchError, "Workflow belongs to a different Plan.");
                assertEquals(await readFile(path, "utf8"), rebound);
            } finally {
                await writeFile(path, original);
            }

            const pending = `${path}.unavailable`;
            await rename(path, pending);
            await mkdir(path);
            try {
                const error = await assertRejects(resume, Error);
                assertEquals(error instanceof PlanAccessMismatchError, false);
            } finally {
                await rm(path, { recursive: true });
                await rename(pending, path);
            }
            assertEquals((await resume()).state.worktreeId, worktreeId);
        });
    } finally {
        await fixture.close();
    }
});

test("a durable named Plan report cannot complete a separately started ad hoc Quick Fix", async () => {
    await withRuntimeCommandFixture("handler-quick-fix-report-owner-", async ({ projectRoot, setModelResponse }) => {
        const planId = crypto.randomUUID();
        await savePlan(projectRoot, "quick-fix", "# Named Quick Fix\n", { planId, classification: "QUICK_FIX" });
        const before = await checkoutPlanDocuments.open(projectRoot).load("quick-fix");
        workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "quickFix");
        await setCustomSetting("verification_command", "echo verified", "project", projectRoot);
        const sessionDirectory = join(projectRoot, "sessions");
        const manager = SessionManager.create(projectRoot, sessionDirectory);
        manager.appendMessage({ role: "user", timestamp: Date.now(), content: "Work on the named Plan." });
        manager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
        const path = manager.getSessionFile();
        assertExists(path);
        const original = new HostedSession({
            id: "saved-named",
            cwd: projectRoot,
            sessionManager: hostedSessionManager(manager),
        });
        original.setActiveExecutionWorkflow({
            planName: "quick-fix",
            triageMeta: { planId, classification: "QUICK_FIX" },
            executionAgent: "engineer",
            executionStarted: true,
        });
        const namedId = recordAcceptedTaskCompletion({
            hostedSession: original,
            toolCallId: "named-completion",
            agentName: "engineer",
            report: "Done.",
            timestampMs: Date.now(),
        });
        assertExists(namedId);
        original.dispose();

        const sessionManager = SessionManager.open(path, sessionDirectory, projectRoot);
        const events: CapturedRuntimeEvent[] = [];
        const resumed = new HostedSession({
            id: "ad-hoc-after-reopen",
            cwd: projectRoot,
            sessionManager: hostedSessionManager(sessionManager),
            eventSink: { emit: (event: CapturedRuntimeEvent) => events.push(event) },
        });
        try {
            const handler = createAgentHandler("engineer", { hostedSession: resumed });
            await ensureRootAgentSession({
                hostedSession: resumed,
                agentName: "engineer",
                activeHandler: handler,
                sessionManager,
            });
            setModelResponse("The separate Quick Fix is still in progress.");
            await dispatchPostTriage({
                hostedSession: resumed,
                triage: { routingIntent: "QUICK_FIX", complexity: "LOW", summary: "Independent fix" },
                userRequest: "Start independent work.",
                sessionManager,
                localCI: sessionMechanicalValidation,
            });
            const inProgress = resumed.getActiveExecutionWorkflow();
            assertExists(inProgress);
            assertEquals(inProgress.triageMeta.planId, undefined);
            const validationRuns = () =>
                events.filter((event) => event.type === RuntimeEventTypes.TOOL_START && event.toolName === "bash")
                    .length;
            await handler("continue", [], sessionManager);
            assertEquals(validationRuns(), 0);
            assertEquals(resumed.getActiveExecutionWorkflow(), inProgress);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("quick-fix"))?.revision, before?.revision);

            await createTaskCompletedTool({ hostedSession: resumed, agentName: "engineer" }).execute(
                "ad-hoc-completion",
                { message: "Done." },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
            const adHoc = listPendingTaskCompletions(resumed).find(({ completionId }) => completionId !== namedId);
            assertExists(adHoc?.completionId);
            await handler("continue", [], sessionManager);
            assertEquals(validationRuns(), 1);
            const reopened = new HostedSession({
                id: "ad-hoc-settlement-reopened",
                cwd: projectRoot,
                sessionManager: hostedSessionManager(SessionManager.open(path, sessionDirectory, projectRoot)),
            });
            try {
                assertEquals(
                    listPendingTaskCompletions(reopened).map(({ completionId }) => completionId),
                    [namedId],
                );
            } finally {
                reopened.dispose();
            }
        } finally {
            resumed.dispose();
        }
    });
});

test("the root handler consumes only the saved report for its active repair generation", async () => {
    await withRuntimeCommandFixture("handler-repair-generation-", async ({ projectRoot, setModelResponse }) => {
        const planName = "repair-replay";
        await makeValidationProjectRoot(
            planName,
            { status: "implemented", executionMode: "non_git_in_place" },
            "# Implement repair\n",
            projectRoot,
        );
        const current = await checkoutPlanDocuments.open(projectRoot).load(planName);
        assertExists(current?.attrs.planId);
        const plan = await openCheckoutWorkflow({ cwd: projectRoot, planName, planId: current.attrs.planId });
        const attempt = (await plan.resumeAttempt()).state;
        const active = {
            ...attempt,
            executionStarted: true,
            validationContinuation: true,
            validationGeneration: crypto.randomUUID(),
            validationRepairGeneration: crypto.randomUUID(),
        };
        const checkpoint = makeValidationCheckpoint({
            attemptId: "in-place",
            generation: active.validationGeneration,
            status: "implemented",
            phase: "mechanical",
            state: "awaiting_repair",
            repairKind: "semantic",
            repairGeneration: active.validationRepairGeneration,
        });
        await seedPlanState(projectRoot, planName, { validationCheckpoint: checkpoint }, current.attrs, {
            expectedRevision: current.revision,
        });
        setModelResponse("The fixture can pause at the next validation step.");
        const events: CapturedRuntimeEvent[] = [];
        const { handler, hostedSession, sessionManager } = await activateHandler(projectRoot, "plan-engineer", events);
        try {
            hostedSession.setActiveExecutionWorkflow(active);
            const report = { hostedSession, agentName: "plan-engineer", report: "Done.", timestampMs: Date.now() };
            const intended = recordAcceptedTaskCompletion({ ...report, toolCallId: "intended-repair" });
            assertExists(intended);
            const unrelatedGeneration = crypto.randomUUID();
            hostedSession.setActiveExecutionWorkflow({ ...active, validationRepairGeneration: unrelatedGeneration });
            const unrelated = recordAcceptedTaskCompletion({ ...report, toolCallId: "unrelated-repair" });
            assertExists(unrelated);
            hostedSession.setActiveExecutionWorkflow(active);
            await handler("resume", [], sessionManager);
            assertEquals(
                listPendingTaskCompletions(hostedSession).map(({ completionId }) => completionId),
                [unrelated],
            );
        } finally {
            hostedSession.dispose();
        }
    });
});

test("sequential QUICK_FIX completions each run Mechanical Validation", async () => {
    await withRuntimeCommandFixture("agent-handler-quick-fix-rearm-", async ({ projectRoot, setModelResponse }) => {
        setModelResponse("Continuing QUICK_FIX work.");
        await setCustomSetting(
            "verification_command",
            process.platform === "win32"
                ? `"${process.execPath}" ${"--eval"} "process.exit(0)"`
                : `'${process.execPath.replaceAll("'", "'\"'\"'")}' ${"--eval"} 'process.exit(0)'`,
            "project",
            projectRoot,
        );
        const events: CapturedRuntimeEvent[] = [];
        const fixture = await activateHandler(projectRoot, "engineer", events);
        fixture.hostedSession.setActiveExecutionWorkflow({
            planName: "quick-fix",
            triageMeta: { classification: "QUICK_FIX" },
            executionAgent: "engineer",
            executionStarted: true,
            executionAttemptStartedAtMs: 1,
            projectRoot,
            executionCwd: projectRoot,
            manualQaName: "sequential quick fix",
            manualQaContext: "Two separate completions in one QUICK_FIX session.",
        });
        const tool = createTaskCompletedTool({
            hostedSession: fixture.hostedSession,
            agentName: "engineer",
        });

        await tool.execute(
            "quick-fix-completion-1",
            { message: "- First task done." },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        await fixture.handler("first completion", [], fixture.sessionManager);
        const firstWorkflow = fixture.hostedSession.getActiveExecutionWorkflow();
        assertEquals(firstWorkflow?.triageMeta?.classification, "QUICK_FIX");
        assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);

        await tool.execute(
            "quick-fix-completion-2",
            { message: "- Second task done." },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        await fixture.handler("second completion", [], fixture.sessionManager);

        const validationRuns = events.filter(
            (event) => event.type === RuntimeEventTypes.TOOL_START && event.toolName === "bash",
        );
        assertEquals(validationRuns.length, 2);
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.triageMeta?.classification, "QUICK_FIX");
        assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
        fixture.hostedSession.dispose();
    });
});

test("a later QUICK_FIX completion preserves the pending Mechanical Validation repair", async () => {
    await withRuntimeCommandFixture("agent-handler-quick-fix-repair-", async ({ projectRoot, setModelResponse }) => {
        setModelResponse("Repair blocked by a missing dependency.");
        await setCustomSetting("verification_command", "exit 1", "project", projectRoot);
        const fixture = await activateHandler(projectRoot, "engineer", []);
        try {
            fixture.hostedSession.setActiveExecutionWorkflow({
                planName: "quick-fix",
                triageMeta: { classification: "QUICK_FIX", summary: "Repair settings persistence" },
                executionAgent: "engineer",
                executionStarted: true,
                executionAttemptStartedAtMs: 42,
                projectRoot,
                executionCwd: projectRoot,
                manualQaName: "settings-save",
                manualQaContext: "Verify the edited settings after reloading.",
            });
            await createTaskCompletedTool({ hostedSession: fixture.hostedSession, agentName: "engineer" }).execute(
                "quick-fix-repair-completion",
                { message: "- Initial task done." },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
            await fixture.handler("Continue with verification.", [], fixture.sessionManager);

            const active = fixture.hostedSession.getActiveExecutionWorkflow();
            assertEquals(active?.validationContinuation, true);
            assertEquals(active?.executionAttemptStartedAtMs, 42);
            assertEquals(active?.triageMeta.summary, "Repair settings persistence");
            assertEquals(active?.manualQaName, "settings-save");
            assertEquals(active?.manualQaContext, "Verify the edited settings after reloading.");
            assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("real Plan review feedback resumes the handler and saved approval settles without another model answer", async () => {
    await withRuntimeCommandFixture("handler-real-plan-review-", async ({ projectRoot, setModelResponseFactories }) => {
        await savePlan(projectRoot, "event-plan", "# Event Plan\n\nImplement the reviewed change.", {
            classification: "PLANNED_CHANGE",
            status: "approved",
        });
        const events: CapturedRuntimeEvent[] = [];
        const reviewOpened = deferredVoid();
        const releaseReview = deferredVoid();
        let reviews = 0;
        let providers = 0;
        const fixture = await activateHandler(projectRoot, "guide", events, (hostedSession) => [
            createPlanWrittenTool({
                hostedSession,
                agentName: "planner",
                triageMeta: {
                    classification: "PLANNED_CHANGE",
                    complexity: "MEDIUM",
                    summary: "Reviewed change",
                    affectedPaths: [],
                },
            }),
        ]);
        fixture.hostedSession.setInteractionAdapter({
            supportsInteraction: () => true,
            async requestInteraction(request) {
                if (request.type !== "plan_review") throw new Error(`Unexpected interaction ${request.type}`);
                reviews++;
                const plan = await checkoutPlanDocuments.open(projectRoot).load("event-plan");
                if (!plan) throw new Error("Plan missing before review");
                if (reviews === 1) {
                    reviewOpened.resolve();
                    await releaseReview.promise;
                    return {
                        outcome: "selected",
                        _meta: {
                            approved: false,
                            feedback: "Clarify the revised user journey.",
                            revision: plan.revision,
                        },
                    };
                }
                const decision = { approved: true, approvalAction: "later" as const };
                const accepted = await applySharedPlanReviewDecision({
                    packageInput: await capturePlanReviewInput(projectRoot, "event-plan", plan.revision),
                    cwd: projectRoot,
                    planName: "event-plan",
                    planPath: plan.path,
                    planWithFrontMatter: plan.markdown,
                    planRevision: plan.revision,
                    originalAttrs: plan.attrs,
                    trustedClassification: plan.attrs.classification,
                    decision,
                });
                return { outcome: "accepted", _meta: { ...decision, ...accepted } };
            },
        });
        setModelResponseFactories([
            () => {
                providers++;
                return fauxAssistantMessage(fauxToolCall("plan_written", { planName: "event-plan" }));
            },
            async (context) => {
                providers++;
                assertEquals(JSON.stringify(context.messages).includes("Clarify the revised user journey."), true);
                const plan = await checkoutPlanDocuments.open(projectRoot).load("event-plan");
                if (!plan) throw new Error("Plan missing before revision");
                await savePlan(
                    projectRoot,
                    "event-plan",
                    "# Event Plan\n\nRevised user journey is explicit.",
                    plan.attrs,
                    { expectedRevision: plan.revision },
                );
                return fauxAssistantMessage(fauxToolCall("plan_written", { planName: "event-plan" }));
            },
            () => {
                providers++;
                throw new Error("Saved Plan must not prompt again");
            },
        ]);
        let settled = false;
        const pending = fixture.handler("Review and save the Plan.", [], fixture.sessionManager).finally(() => {
            settled = true;
        });
        try {
            await reviewOpened.promise;
            await Promise.resolve();
            assertEquals(settled, false);
            releaseReview.resolve();
            assertEquals(await pending, { kind: "complete" });
            assertEquals(reviews, 2);
            assertEquals(providers, 2);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("event-plan"))?.attrs.status,
                "ready_for_work",
            );
        } finally {
            releaseReview.resolve();
            await pending;
            fixture.hostedSession.dispose();
        }
    });
});
