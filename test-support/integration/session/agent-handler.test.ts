import { createHash } from "node:crypto";
import { workflowEvents } from "@runwield/workflow/events";
import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { createWritePlanTool } from "@runwield/session-runtime/host/native-tools/write-plan";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertExists, assertRejects } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { type ExtensionToolContext, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createTaskCompletedTool } from "@runwield/session-runtime/host/native-tools/task-completed";
import { createAgentHandler } from "@runwield/session-runtime/host/active-agent";
import { HostedSession, type AgentHandler } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { RuntimeEventTypes, type RuntimeQueuedMessage } from "@runwield/session-runtime/events";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { listPendingTaskCompletions, recordAcceptedTaskCompletion } from "@runwield/workflow/completion-outbox";

import { dispatchPostTriage } from "@runwield/session-runtime/host/interactive-workflow";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";

import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";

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
        await fixture.hostedSession.dispose();
    });
});

for (const checks of ["auto", "off"]) {
    test(`CORE-VAL-23: a Core root-turn completion offers a choice after three rejected checkpoint repairs (checks ${checks})`, async () => {
        await withRuntimeCommandFixture("root-checkpoint-", async ({ projectRoot, setModelResponseFactories }) => {
            await setCustomSetting("mechanicalValidation", checks, "project", projectRoot);
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await writeFile(join(projectRoot, "source.txt"), "before\n");
            await git(projectRoot, ["add", "source.txt"]);
            await git(projectRoot, ["commit", "-m", "Baseline"]);
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const plan = await plans.write({ name: "root-checkpoint", body: "# Plan\n\nChange source.txt." });
            await plans.approve(plan.id, approvalHash(plan.body));
            const checkout = await openCheckoutWorkflow({ cwd: projectRoot, planId: plan.id, planName: plan.name });
            const attempt = await checkout.startOrResume();
            const cwd = attempt.state.executionCwd;
            assertExists(cwd);
            const hooks = join(projectRoot, ".git", "hooks");
            await git(projectRoot, ["config", "core.hooksPath", hooks]);
            await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\necho 'checkpoint repair needed' >&2\nexit 1\n", {
                mode: 0o755,
            });
            await writeFile(join(cwd, "source.txt"), "rejected\n");
            const events: CapturedRuntimeEvent[] = [];
            const fixture = await activateHandler(projectRoot, "plan-engineer", events);
            try {
                fixture.hostedSession.setActiveExecutionWorkflow({ ...attempt.state });
                let repairs = 0;
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Implemented source.txt." })),
                    ...Array.from(
                        { length: 3 },
                        () => (context: Parameters<Parameters<typeof setModelResponseFactories>[0][number]>[0]) => {
                            const input = JSON.stringify(context.messages);
                            if (!input.includes("checkpoint repair needed") || input.includes("merge conflict"))
                                throw new Error(`Wrong repair context: ${input}`);
                            repairs++;
                            return fauxAssistantMessage(
                                fauxToolCall("task_completed", { message: "Checked the same files." }),
                            );
                        },
                    ),
                ]);
                await fixture.handler("Finish the Plan.", [], fixture.sessionManager);
                const saved = await plans.get(plan.id);
                assertEquals(saved.state.status, "in_progress");
                assertEquals(repairs, 3);
                assertEquals(saved.validationCounts?.ciRuns, 0);
                assertEquals(saved.validationCounts?.ciRepairs, 3);
                const pending = readValidationCheckpoint(saved)?.pending;
                assertEquals(pending?.kind === "decision" && pending.identity.key, "ci_limit");
                assertEquals(
                    events.some((event) => String(event.message).includes("halted before validation")),
                    false,
                );
            } finally {
                await attempt.release();
                await fixture.hostedSession.dispose();
            }
        });
    });
}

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
        await fixture.hostedSession.dispose();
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
        await fixture.hostedSession.dispose();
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
        await fixture.hostedSession.dispose();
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
        await fixture.hostedSession.dispose();
    });
});

test("a durable named Plan report cannot complete a separately started ad hoc Quick Fix", async () => {
    await withRuntimeCommandFixture("handler-quick-fix-report-owner-", async ({ projectRoot, setModelResponse }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const before = await plans.write({ name: "quick-fix", body: "# Named Quick Fix\n" });
        const planId = before.id;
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
        await original.dispose();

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
            assertEquals(planRevision(await plans.get(planId)), planRevision(before));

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
                await reopened.dispose();
            }
        } finally {
            await resumed.dispose();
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
        await fixture.hostedSession.dispose();
    });
});

test("follow-up QUICK_FIX completion with noRepoChanges skips Mechanical Validation and rearms for later edits", async () => {
    await withRuntimeCommandFixture("agent-handler-quick-fix-no-repo-", async ({ projectRoot, setModelResponse }) => {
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
            manualQaName: "no-repo follow-up",
            manualQaContext: "First turn writes only gitignored artifact; second turn edits code.",
        });
        const tool = createTaskCompletedTool({
            hostedSession: fixture.hostedSession,
            agentName: "engineer",
        });

        await tool.execute(
            "quick-fix-no-repo-1",
            { message: "- Wrote gitignored artifact.", noRepoChanges: true },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        await fixture.handler("artifact completion", [], fixture.sessionManager);
        assertEquals(
            events.filter((event) => event.type === RuntimeEventTypes.TOOL_START && event.toolName === "bash").length,
            0,
        );
        assertEquals(
            events.some(
                (event) =>
                    event.type === RuntimeEventTypes.SYSTEM_STATUS &&
                    typeof event.message === "string" &&
                    event.message.includes("Mechanical Validation skipped"),
            ),
            true,
        );
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.triageMeta?.classification, "QUICK_FIX");
        assertEquals((fixture.hostedSession.getActiveExecutionWorkflow()?.executionAttemptStartedAtMs ?? 0) > 1, true);
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.validationContinuation, undefined);
        assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);

        await tool.execute(
            "quick-fix-repo-2",
            { message: "- Edited repository source." },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        await fixture.handler("code completion", [], fixture.sessionManager);
        assertEquals(
            events.filter((event) => event.type === RuntimeEventTypes.TOOL_START && event.toolName === "bash").length,
            1,
        );
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.triageMeta?.classification, "QUICK_FIX");
        assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
        await fixture.hostedSession.dispose();
    });
});

test("a pending QUICK_FIX repair ignores noRepoChanges and still runs Mechanical Validation", async () => {
    await withRuntimeCommandFixture(
        "agent-handler-quick-fix-repair-no-repo-",
        async ({ projectRoot, setModelResponse }) => {
            setModelResponse("Continuing repair.");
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
            try {
                fixture.hostedSession.setActiveExecutionWorkflow({
                    planName: "quick-fix",
                    triageMeta: { classification: "QUICK_FIX", summary: "Repair pending failure" },
                    executionAgent: "engineer",
                    executionStarted: true,
                    executionAttemptStartedAtMs: 10,
                    projectRoot,
                    executionCwd: projectRoot,
                    manualQaName: "repair-no-repo",
                    manualQaContext: "Pending repair must still rerun Mechanical Validation.",
                    validationContinuation: true,
                });
                recordAcceptedTaskCompletion({
                    hostedSession: fixture.hostedSession,
                    toolCallId: "repair-no-repo-call",
                    agentName: "engineer",
                    report: "- No new repo edits on this turn.",
                    noRepoChanges: true,
                    timestampMs: Date.now(),
                });

                await fixture.handler("continue repair", [], fixture.sessionManager);

                assertEquals(
                    events.filter((event) => event.type === RuntimeEventTypes.TOOL_START && event.toolName === "bash")
                        .length,
                    1,
                );
                assertEquals(
                    events.some(
                        (event) =>
                            event.type === RuntimeEventTypes.SYSTEM_STATUS &&
                            typeof event.message === "string" &&
                            event.message.includes("Mechanical Validation skipped"),
                    ),
                    false,
                );
                assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.validationContinuation, undefined);
                assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
            } finally {
                await fixture.hostedSession.dispose();
            }
        },
    );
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
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const plan = await plans.write({ name: "event-plan", body: "# Event Plan\n\nImplement the reviewed change." });
        const events: CapturedRuntimeEvent[] = [];
        const reviewOpened = deferredVoid();
        const releaseReview = deferredVoid();
        let reviews = 0;
        let providers = 0;
        const fixture = await activateHandler(projectRoot, "guide", events, (hostedSession) => [
            createWritePlanTool(
                projectRoot,
                hostedSession,
                {
                    classification: "PLANNED_CHANGE",
                    complexity: "MEDIUM",
                    summary: "Reviewed change",
                    affectedPaths: [],
                },
                "planner",
            ),
        ]);
        fixture.hostedSession.setInteractionAdapter({
            supportsInteraction: () => true,
            async requestInteraction(request) {
                if (request.type !== "plan_review") throw new Error(`Unexpected interaction ${request.type}`);
                reviews++;
                if (reviews === 1) {
                    reviewOpened.resolve();
                    await releaseReview.promise;
                    return {
                        outcome: "selected",
                        _meta: {
                            approved: false,
                            feedback: "Clarify the revised user journey.",
                        },
                    };
                }
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
            },
        });
        setModelResponseFactories([
            () => {
                providers++;
                return fauxAssistantMessage(fauxToolCall("write_plan", { id: plan.id, mode: "review" }));
            },
            (context) => {
                providers++;
                assertEquals(JSON.stringify(context.messages).includes("Clarify the revised user journey."), true);
                return fauxAssistantMessage(
                    fauxToolCall("write_plan", {
                        id: plan.id,
                        mode: "review",
                        body: "# Event Plan\n\nRevised user journey is explicit.",
                        expectedHash: createHash("sha256").update(plan.body).digest("hex"),
                    }),
                );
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
            await Promise.race([
                reviewOpened.promise,
                pending.then(() => {
                    throw new Error("The Plan review did not open.");
                }),
            ]);
            await Promise.resolve();
            assertEquals(settled, false);
            releaseReview.resolve();
            assertEquals(await pending, { kind: "complete" });
            assertEquals(reviews, 2);
            assertEquals(providers, 2);
            const approved = await plans.get(plan.id);
            assertEquals(approved.body, "# Event Plan\n\nRevised user journey is explicit.");
            assertEquals(approved.state.status, "approved");
            await plans.unlock(await plans.lock(plan.id, "Another Session after approval"));
        } finally {
            releaseReview.resolve();
            await pending;
            await fixture.hostedSession.dispose();
        }
    });
});
