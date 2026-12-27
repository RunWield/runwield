import { createRunningPlanFixture } from "./testing-plan.ts";
import { planTriage } from "@runwield/workflow/state";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    InteractiveSessionRuntime as SessionRuntime,
} from "@runwield/session-runtime/services";
import { SessionHost, HostedSession } from "@runwield/session-runtime/host";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { createBackgroundTaskTool } from "@runwield/session-runtime/host/native-tools/background-task";
import { createTaskCompletedTool } from "@runwield/session-runtime/host/native-tools/task-completed";
import { RuntimeEventTypes, type RuntimeUserMessageEvent } from "@runwield/session-runtime/events";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
type ModelInputMessage = { role: string; content: Array<{ type: string; text?: string }> };

for (const recallLaterMessage of [false, true]) {
    test(
        recallLaterMessage
            ? "recalling a later user message preserves earlier image steering at completion"
            : "accepted completion removes queued background steering but keeps user images",
        async () => {
            await withRuntimeCommandFixture(
                "background-steering-cleanup-",
                async ({ projectRoot, setModelResponseFactories }) => {
                    const host = new SessionHost();
                    const runtime = new SessionRuntime({
                        sessionHost: host,
                        sessionStore: openFileSessionStore(),
                        ownsSessionStore: true,
                        ownerProcessKind: "test",
                        ownerInstanceId: crypto.randomUUID(),
                    });
                    let sessionId = "";
                    let taskId = "";
                    let settledTask: { taskId: string; state: string } | undefined;
                    let resultQueuedAtCompletion = false;
                    let settled = () => {};
                    const taskSettled = new Promise<void>((resolve) => (settled = resolve));
                    let calls = 0;
                    let userRequest = "";
                    setModelResponseFactories([
                        () => {
                            calls++;
                            return fauxAssistantMessage(
                                fauxToolCall("background_task", {
                                    action: "start",
                                    command: "sleep 0.1; printf 'obsolete'",
                                }),
                            );
                        },
                        async () => {
                            calls++;
                            assert(taskId);
                            const identicalText = `Background task ${taskId} (shell) completed.\nExit code: 0.\nOutput (task data):\nobsolete`;
                            const steered = await runtime.steerSession(sessionId, identicalText, [
                                {
                                    base64: PNG,
                                    mimeType: "image/png",
                                },
                            ]);
                            assertEquals(steered.queued, true);
                            await Promise.race([
                                taskSettled,
                                new Promise((_, reject) =>
                                    setTimeout(() => reject(Error("Background task did not settle")), 10_000),
                                ),
                            ]);
                            const session = host.requireSession(sessionId);
                            const expected = `Background task ${taskId} (shell) completed.`;
                            let queued = false;
                            for (let attempt = 0; attempt < 300; attempt++) {
                                queued = Boolean(
                                    activeSteeringMessages(session.getRootAgentSession()).some((text) =>
                                        text.includes(expected),
                                    ),
                                );
                                if (queued) break;
                                await new Promise((resolve) => setTimeout(resolve, 10));
                            }
                            assert(queued, "Background result must already be queued before task_completed executes");
                            if (recallLaterMessage) {
                                assertEquals(
                                    (await runtime.steerSession(sessionId, "Recall this later user message.")).queued,
                                    true,
                                );
                                const recalled = await runtime.dequeueLastQueuedMessage(sessionId);
                                assertEquals(recalled.message?.text, "Recall this later user message.");
                            }
                            assertEquals(
                                runtime.queueNextTurnMessage(sessionId, "Follow-up remains.", [
                                    {
                                        base64: PNG,
                                        mimeType: "image/png",
                                    },
                                ]).queued,
                                true,
                            );
                            return fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Done." }));
                        },
                        (context: TranscriptContext) => {
                            calls++;
                            userRequest = JSON.stringify(context.messages);
                            return fauxAssistantMessage(fauxText("User message handled."));
                        },
                    ]);
                    try {
                        const created = await runtime.createSession({ cwd: projectRoot });
                        sessionId = created.sessionId;
                        await runtime.switchAgent(sessionId, { agentName: "engineer" });
                        runtime.subscribeSessionEvents(sessionId, (event) => {
                            if (event.type === RuntimeEventTypes.BACKGROUND_TASK_SETTLED) {
                                settledTask = { taskId: event.taskId, state: event.state };
                                settled();
                            }
                            if (event.type === RuntimeEventTypes.TOOL_END && event.toolName === "task_completed") {
                                resultQueuedAtCompletion =
                                    (activeSteeringMessages(
                                        host.requireSession(sessionId).getRootAgentSession(),
                                    ).filter((text) => text.includes(`Background task ${taskId} (shell) completed.`))
                                        .length || 0) > 1;
                            }
                            if (
                                event.type === RuntimeEventTypes.TOOL_END &&
                                event.toolName === "background_task" &&
                                event.details &&
                                typeof event.details === "object" &&
                                "task_id" in event.details &&
                                typeof event.details.task_id === "string"
                            )
                                taskId = event.details.task_id;
                        });
                        assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Finish." })).ok, true);
                        assertEquals(calls, 3);
                        assertEquals(settledTask, { taskId, state: "completed" });
                        assertEquals(resultQueuedAtCompletion, false);
                        assertStringIncludes(userRequest, "image/png");
                        const messages = JSON.parse(userRequest) as ModelInputMessage[];
                        const matching = messages.filter(
                            (message) =>
                                message.role === "user" &&
                                message.content.some((block) =>
                                    block.text?.includes(`Background task ${taskId} (shell) completed.`),
                                ),
                        );
                        assertEquals(matching.length, 1);
                        assertEquals(
                            matching[0].content.some((block) => block.type === "image"),
                            true,
                        );
                        assertEquals(runtime.getSessionBackgroundTaskState(sessionId)?.pending, 0);
                        const followUp = runtime.takeNextTurnMessage(sessionId);
                        assertEquals(followUp.message?.text, "Follow-up remains.");
                        assertEquals(followUp.message?.images?.[0]?.base64, PNG);
                        const store = openFileSessionStore();
                        try {
                            const session = store.getSessionById(
                                runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId || "",
                            );
                            assert(session);
                            assertStringIncludes(
                                await fsReadFile(session.transcriptPath, "utf8"),
                                "runwield.background_task_steering",
                            );
                        } finally {
                            store.close();
                        }
                    } finally {
                        await runtime.closeAllSessionsWhenIdle();
                    }
                },
            );
        },
    );
}

test("a result consumed as steering during the turn is not delivered again as a new turn", async () => {
    await withRuntimeCommandFixture("background-steering-once-", async ({ projectRoot, setModelResponseFactories }) => {
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        let sessionId = "";
        let calls = 0;
        let steeredRequest = "";
        let duplicateRequest = "";
        setModelResponseFactories([
            () => {
                calls++;
                return fauxAssistantMessage(
                    fauxToolCall("background_task", { action: "start", command: "printf 'steered result'" }),
                );
            },
            async () => {
                calls++;
                const root = host.requireSession(sessionId).getRootAgentSession();
                for (let attempt = 0; attempt < 500; attempt++) {
                    if (activeSteeringMessages(root).some((text) => text.includes("steered result"))) break;
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(activeSteeringMessages(root).some((text) => text.includes("steered result")));
                return fauxAssistantMessage(fauxToolCall("ls", { path: "." }));
            },
            (context: TranscriptContext) => {
                calls++;
                steeredRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Result seen."));
            },
            (context: TranscriptContext) => {
                calls++;
                duplicateRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("I already saw this result."));
            },
        ]);
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            sessionId = created.sessionId;
            await runtime.switchAgent(sessionId, { agentName: "engineer" });
            assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Start work." })).ok, true);
            assertStringIncludes(steeredRequest, "steered result");
            // The drain loop polls every 100 ms; give a duplicate delivery time to start.
            for (let attempt = 0; attempt < 100 && calls < 4; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assertEquals(duplicateRequest, "");
            assertEquals(calls, 3);
            assertEquals(runtime.getSessionBackgroundTaskState(sessionId)?.pending, 0);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("a result the agent already read through status is not delivered again", async () => {
    await withRuntimeCommandFixture("background-status-once-", async ({ projectRoot, setModelResponseFactories }) => {
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        let sessionId = "";
        let taskId = "";
        let calls = 0;
        let finalRequest = "";
        setModelResponseFactories([
            () => {
                calls++;
                return fauxAssistantMessage(
                    fauxToolCall("background_task", { action: "start", command: "printf 'status %s' result" }),
                );
            },
            async () => {
                calls++;
                const tasks = host.requireSession(sessionId).backgroundTasks;
                assert(taskId);
                await tasks.wait(taskId);
                return fauxAssistantMessage(fauxToolCall("background_task", { action: "status", task_id: taskId }));
            },
            (context: TranscriptContext) => {
                calls++;
                finalRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Result seen."));
            },
            (context: TranscriptContext) => {
                calls++;
                finalRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("I already saw this result."));
            },
        ]);
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            sessionId = created.sessionId;
            await runtime.switchAgent(sessionId, { agentName: "engineer" });
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (
                    event.type === RuntimeEventTypes.TOOL_END &&
                    event.toolName === "background_task" &&
                    event.details &&
                    typeof event.details === "object" &&
                    "task_id" in event.details &&
                    typeof event.details.task_id === "string"
                )
                    taskId = event.details.task_id;
            });
            assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Start work." })).ok, true);
            // The drain loop polls every 100 ms; give a duplicate delivery time to start.
            for (let attempt = 0; attempt < 100 && calls < 4; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            const messages = JSON.parse(finalRequest) as ModelInputMessage[];
            assertEquals(
                messages.filter(
                    (message) => message.role !== "system" && JSON.stringify(message).includes("status result"),
                ).length,
                1,
            );
            assertEquals(calls, 3);
            assertEquals(runtime.getSessionBackgroundTaskState(sessionId)?.pending, 0);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("completion during generated result acquisition prevents model dispatch", async () => {
    await withRuntimeCommandFixture("background-dispatch-race-", async ({ projectRoot, setModelResponseFactories }) => {
        let calls = 0;
        setModelResponseFactories([
            () => {
                calls++;
                return fauxAssistantMessage(
                    fauxToolCall("background_task", {
                        action: "start",
                        command: "sleep 0.2; printf 'old result'",
                    }),
                );
            },
            () => {
                calls++;
                return fauxAssistantMessage(fauxText("Parent finished."));
            },
            () => {
                calls++;
                return fauxAssistantMessage(fauxText("Unexpected old result."));
            },
        ]);
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
            const completions: Array<Promise<{ details: { outcome: string } }>> = [];
            let parentEnded = false;
            runtime.subscribeSessionEvents(created.sessionId, (event) => {
                if (event.type === RuntimeEventTypes.TURN_END) parentEnded = true;
                if (event.type !== RuntimeEventTypes.BUSY_CHANGED || !event.busy || !parentEnded || completions.length)
                    return;
                const session = host.requireSession(created.sessionId);
                // Suppress while the generated result is being acquired.
                void session.backgroundTasks.cancelAllAndSuppress();
                const tool = createTaskCompletedTool({ hostedSession: session, agentName: "engineer" });
                // @ts-expect-error The tool ignores the unused extension context in this direct execution.
                completions.push(tool.execute("completion", { message: "- Done." }));
            });
            assertEquals((await runtime.promptUserTurn(created.sessionId, { initialRequest: "Start work." })).ok, true);
            for (let index = 0; index < 300 && !completions.length; index++) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assert(completions.length);
            assertEquals((await completions[0]).details.outcome, "task_completed");
            assertEquals(calls, 2);
            assertEquals(runtime.getSessionBackgroundTaskState(created.sessionId)?.pending, 0);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("completion during generated result owner alignment rejects the stale turn", async () => {
    await withRuntimeCommandFixture(
        "background-alignment-race-",
        async ({ projectRoot, setModelResponseFactories }) => {
            const { plan, project } = await createRunningPlanFixture(projectRoot, { name: "alignment-plan" });
            let calls = 0;
            setModelResponseFactories([
                () => {
                    calls++;
                    return fauxAssistantMessage(
                        fauxToolCall("background_task", {
                            action: "start",
                            command: "sleep 0.8; printf 'stale'",
                        }),
                    );
                },
                () => {
                    calls++;
                    return fauxAssistantMessage(fauxText("Parent finished."));
                },
                () => {
                    calls++;
                    return fauxAssistantMessage(fauxText("Unexpected stale result."));
                },
            ]);
            const host = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost: host,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                const created = await runtime.createSession({ cwd: projectRoot });
                await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
                assertEquals(
                    (await runtime.promptUserTurn(created.sessionId, { initialRequest: "Start task." })).ok,
                    true,
                );
                await runtime.switchAgent(created.sessionId, { agentName: "planner" });
                assertEquals(
                    (
                        await runtime.setActiveExecutionWorkflow(created.sessionId, {
                            planName: plan.name,
                            project,
                            executionId: plan.state.executionId,
                            triageMeta: planTriage(plan),
                            executionAgent: "engineer",
                            executionStarted: true,
                        })
                    ).ok,
                    true,
                );
                const completions: Array<Promise<{ details: { outcome: string } }>> = [];
                const session = host.requireSession(created.sessionId);
                const beginTurn = session.beginTurn.bind(session);
                let staleTurnAccepted = false;
                session.beginTurn = (turnId: string) => {
                    staleTurnAccepted = true;
                    return beginTurn(turnId);
                };
                runtime.subscribeSessionEvents(created.sessionId, (event) => {
                    if (
                        event.type !== RuntimeEventTypes.AGENT_CHANGED ||
                        event.agentName !== "plan-engineer" ||
                        completions.length
                    )
                        return;
                    const tool = createTaskCompletedTool({
                        hostedSession: host.requireSession(created.sessionId),
                        agentName: "Plan Engineer",
                    });
                    // @ts-expect-error Direct execution ignores extension context.
                    completions.push(tool.execute("alignment", { message: "- Done." }));
                });
                for (let index = 0; index < 300 && !completions.length; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(completions.length, "Generated turn did not align its owner");
                assertEquals((await completions[0]).details.outcome, "task_completed");
                assertEquals(staleTurnAccepted, false);
                assertEquals(calls, 2);
                assertEquals(runtime.getSessionBackgroundTaskState(created.sessionId)?.pending, 0);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("completion after generated turn acceptance prevents final model dispatch", async () => {
    await withRuntimeCommandFixture(
        "background-final-dispatch-",
        async ({ projectRoot, setModelResponseFactories }) => {
            let calls = 0;
            setModelResponseFactories([
                () => {
                    calls++;
                    return fauxAssistantMessage(
                        fauxToolCall("background_task", {
                            action: "start",
                            command: `while [ ! -f '${projectRoot}/release-result' ]; do sleep 0.01; done; printf 'stale output'`,
                        }),
                    );
                },
                () => {
                    calls++;
                    return fauxAssistantMessage(fauxText("Parent finished."));
                },
                () => {
                    calls++;
                    return fauxAssistantMessage(fauxText("Unexpected stale result."));
                },
            ]);
            const host = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost: host,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            let releasePreparation = () => {};
            let settlementTimeout: ReturnType<typeof setTimeout> | undefined;
            try {
                const created = await runtime.createSession({ cwd: projectRoot });
                await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
                const session = host.requireSession(created.sessionId);
                releasePreparation = () => session.completeAgentSteeringPreparation("hold-generated-prompt");
                const completions: Array<Promise<{ details: { outcome: string } }>> = [];
                let generatedTurnId = "";
                let preparationHeld = false;
                let enteredPreparationWait = () => {};
                const preparationWaitEntered = new Promise<void>((resolve) => (enteredPreparationWait = resolve));
                const waitForPreparation = session.waitForAgentSteeringPreparations.bind(session);
                session.waitForAgentSteeringPreparations = () => {
                    if (preparationHeld) enteredPreparationWait();
                    return waitForPreparation();
                };
                let settleGeneratedOperation = () => {};
                const generatedOperationSettled = new Promise<void>((resolve) => (settleGeneratedOperation = resolve));
                runtime.subscribeSessionEvents(created.sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.USER_MESSAGE && event.origin === "background_task_result") {
                        generatedTurnId = event.turnId || "";
                    }
                    if (event.type === RuntimeEventTypes.BUSY_CHANGED && !event.busy && preparationHeld) {
                        settleGeneratedOperation();
                    }
                    if (
                        event.type !== RuntimeEventTypes.TURN_START ||
                        !generatedTurnId ||
                        event.turnId !== generatedTurnId ||
                        preparationHeld
                    )
                        return;
                    preparationHeld = true;
                    session.beginAgentSteeringPreparation("hold-generated-prompt");
                });
                assertEquals(
                    (await runtime.promptUserTurn(created.sessionId, { initialRequest: "Start work." })).ok,
                    true,
                );
                await fsWriteFile(`${projectRoot}/release-result`, "");
                for (let attempt = 0; attempt < 300 && !preparationHeld; attempt++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(preparationHeld, "Generated turn did not reach prompt preparation");
                // TURN_START also marks managed acquisition. Wait for the accepted
                // generated turn before completing work, while preparation blocks dispatch.
                for (let attempt = 0; attempt < 300 && !session.generatedTaskTurn; attempt++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(session.generatedTaskTurn, "Generated turn was not accepted");
                // Observe the real wait instead of assuming prompt preparation finishes within a fixed delay.
                await Promise.race([
                    preparationWaitEntered,
                    new Promise((_, reject) =>
                        setTimeout(() => reject(Error("Generated turn did not enter preparation wait")), 10_000),
                    ),
                ]);
                const tool = createTaskCompletedTool({ hostedSession: session, agentName: "engineer" });
                // @ts-expect-error Direct execution ignores extension context.
                completions.push(tool.execute("final", { message: "- Done." }));
                assertEquals((await completions[0]).details.outcome, "task_completed");
                session.completeAgentSteeringPreparation("hold-generated-prompt");
                // Completion can reject the accepted operation before a prompt turn starts.
                // Wait for operation settlement, not a prompt-only TURN_END event.
                await Promise.race([
                    generatedOperationSettled,
                    new Promise((_, reject) => {
                        settlementTimeout = setTimeout(() => reject(Error("Generated turn did not settle")), 60_000);
                    }),
                ]);
                assertEquals(calls, 2);
            } finally {
                clearTimeout(settlementTimeout);
                releasePreparation();
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("automatic validation repair can start fresh background work after completion", async () => {
    await withRuntimeCommandFixture("background-repair-", async ({ projectRoot }) => {
        const session = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
        try {
            const completed = createTaskCompletedTool({ hostedSession: session, agentName: "engineer" });
            // @ts-expect-error Direct execution ignores extension context.
            assertEquals((await completed.execute("old", { message: "- Done." })).details.outcome, "task_completed");
            const port = createValidationSessionPort(session, {
                semanticReviewPort: {
                    runIsolatedAgentSession: async () => {
                        const task = session.backgroundTasks.startShell({
                            command: "printf 'fresh repair'",
                            cwd: projectRoot,
                        });
                        await session.backgroundTasks.wait(task.task_id);
                        assertEquals(
                            session.backgroundTasks.pendingDeliveries().map((result) => result.task_id),
                            [task.task_id],
                        );
                        return [];
                    },
                },
            });
            await port.runIndependentRepairTurn({
                kind: "validation",
                agentName: "reviewer-feedback-engineer",
                userRequest: "Repair.",
                cwd: projectRoot,
            });
            assertEquals(session.backgroundTasks.pendingDeliveries().length, 1);
        } finally {
            await session.dispose();
        }
    });
});

test("fresh work in the same Session receives new background results after completion", async () => {
    await withRuntimeCommandFixture("background-next-work-", async ({ projectRoot, setModelResponseFactories }) => {
        let generatedRequest = "";
        let received = () => {};
        const delivered = new Promise<void>((resolve) => (received = resolve));
        setModelResponseFactories([
            () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Previous work complete." })),
            () =>
                fauxAssistantMessage(
                    fauxToolCall("background_task", {
                        action: "start",
                        command: "sleep 0.2; printf 'fresh result'",
                    }),
                ),
            () => fauxAssistantMessage(fauxText("New parent finished.")),
            (context: TranscriptContext) => {
                generatedRequest = JSON.stringify(context.messages);
                received();
                return fauxAssistantMessage(fauxText("Fresh result received."));
            },
        ]);
        const runtime = createSessionRuntime({ ownerProcessKind: "test" });
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
            assertEquals(
                (await runtime.promptUserTurn(created.sessionId, { initialRequest: "Complete old work." })).ok,
                true,
            );
            assertEquals(
                (await runtime.promptUserTurn(created.sessionId, { initialRequest: "Start new work." })).ok,
                true,
            );
            await Promise.race([
                delivered,
                new Promise((_, reject) => setTimeout(() => reject(Error("Fresh result did not arrive")), 10_000)),
            ]);
            assertStringIncludes(generatedRequest, "fresh result");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("task_completed warns before cancelling a running shell task and does not deliver its late result", async () => {
    await withRuntimeCommandFixture("background-completion-", async ({ projectRoot, setModelResponseFactories }) => {
        let calls = 0;
        const outcomes: string[] = [];
        let taskId = "";
        setModelResponseFactories([
            () => {
                calls++;
                return fauxAssistantMessage(
                    fauxToolCall("background_task", {
                        action: "start",
                        command: "sleep 8; printf 'late result'",
                    }),
                );
            },
            () => {
                calls++;
                return fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Done." }));
            },
            () => {
                calls++;
                return fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Done." }));
            },
            () => {
                calls++;
                return fauxAssistantMessage(fauxText("Unexpected model request."));
            },
        ]);
        const runtime = createSessionRuntime({ ownerProcessKind: "test" });
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
            runtime.subscribeSessionEvents(created.sessionId, (event) => {
                if (event.type !== RuntimeEventTypes.TOOL_END) return;
                if (
                    event.toolName === "background_task" &&
                    event.details &&
                    typeof event.details === "object" &&
                    "task_id" in event.details &&
                    typeof event.details.task_id === "string"
                ) {
                    taskId = event.details.task_id;
                }
                if (
                    event.toolName === "task_completed" &&
                    event.details &&
                    typeof event.details === "object" &&
                    "outcome" in event.details &&
                    typeof event.details.outcome === "string"
                ) {
                    outcomes.push(event.details.outcome);
                }
            });
            assertEquals(
                (await runtime.promptUserTurn(created.sessionId, { initialRequest: "Finish the task." })).ok,
                true,
            );
            assert(taskId);
            assertEquals(outcomes, ["rejected", "task_completed"]);
            assertEquals(calls, 3);
            const state = runtime.getSessionBackgroundTaskState(created.sessionId);
            assertEquals(state?.active, 0);
            assertEquals(state?.pending, 0);
            assertStringIncludes(JSON.stringify(runtime.getSessionSnapshot(created.sessionId)), "engineer");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

function activeSteeringMessages(
    session: ReturnType<import("@runwield/session-runtime/host").HostedSession["getRootAgentSession"]>,
): readonly string[] {
    return session instanceof AgentSession ? session.getSteeringMessages() : [];
}

test("cancelling queued timer steering preserves user images and follow-ups", (t) => checkTimerCleanup(t, false));
test("timer cleanup keeps ref-marked images when Pi omits queue updates", (t) => checkTimerCleanup(t, true));

async function checkTimerCleanup(t: TestContext, silent: boolean) {
    await withRuntimeCommandFixture(
        "background-queued-timer-cancel-",
        async ({ projectRoot, setModelResponseFactories }) => {
            const host = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost: host,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            t.mock.timers.enable({ apis: ["setInterval"] });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                await runtime.switchAgent(sessionId, { agentName: "engineer" });
                const session = host.requireSession(sessionId);
                let finalPrompt = "";
                const ref = "attachment:" + crypto.randomUUID();
                const images = [{ base64: PNG, mimeType: "image/png", ...(silent ? { ref } : {}) }];
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("background_task", { action: "timer", seconds: 1, repeat: true }),
                        ),
                    async () => {
                        const [timer] = session.backgroundTasks.runningTasks();
                        assert(timer?.kind === "timer");
                        if (silent) {
                            const root = session.getRootAgentSession();
                            assert(root instanceof AgentSession);
                            Reflect.set(root, "_emitQueueUpdate", () => {});
                        }
                        t.mock.timers.tick(1000);
                        const queued = () =>
                            activeSteeringMessages(session.getRootAgentSession()).some((text) =>
                                text.includes("Wake receipt:"),
                            );
                        for (let attempt = 0; attempt < 300 && !queued(); attempt++) await Bun.sleep(10);
                        assert(queued(), "The wake must reach the busy steering queue before cancellation");
                        assertEquals((await runtime.steerSession(sessionId, "Check this image.", images)).queued, true);
                        assertEquals(
                            runtime.queueNextTurnMessage(sessionId, "Keep this follow-up.", images).queued,
                            true,
                        );
                        return fauxAssistantMessage(
                            fauxToolCall("background_task", { action: "cancel", task_id: timer.task_id }),
                        );
                    },
                    ({ messages }) => {
                        finalPrompt = JSON.stringify(messages);
                        return fauxAssistantMessage(fauxText("User steering received."));
                    },
                ]);
                assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Start a timer." })).ok, true);
                assertStringIncludes(finalPrompt, "Check this image.");
                assertStringIncludes(finalPrompt, "image/png");
                if (silent) {
                    assertStringIncludes(finalPrompt, ref);
                    assertStringIncludes(finalPrompt, PNG);
                    assertEquals(
                        runtime.getQueuedMessages(sessionId).map((message) => message.text),
                        ["Keep this follow-up."],
                    );
                }
                assert(!finalPrompt.includes("Wake receipt:"));
                const followUp = runtime.takeNextTurnMessage(sessionId);
                assertEquals(followUp.message?.text, "Keep this follow-up.");
                assertEquals(followUp.message?.images[0]?.base64, PNG);
                assertEquals(runtime.getSessionBackgroundTaskState(sessionId), { active: 0, pending: 0 });
            } finally {
                await runtime.closeAllSessions();
                t.mock.timers.reset();
            }
        },
    );
}

test("cancelling an acquired timer wake prevents model dispatch and preserves transition steering", async (t) => {
    await withRuntimeCommandFixture(
        "background-acquired-timer-cancel-",
        async ({ projectRoot, setModelResponseFactories }) => {
            const host = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost: host,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            t.mock.timers.enable({ apis: ["setInterval"] });
            let release = () => {};
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                await runtime.switchAgent(sessionId, { agentName: "engineer" });
                const session = host.requireSession(sessionId);
                const preparing = Promise.withResolvers<void>();
                const settled = Promise.withResolvers<void>();
                let generated = false;
                let parentEnded = false;
                let calls = 0;
                setModelResponseFactories([
                    () => {
                        calls++;
                        return fauxAssistantMessage(
                            fauxToolCall("background_task", { action: "timer", seconds: 1, repeat: true }),
                        );
                    },
                    () => {
                        calls++;
                        return fauxAssistantMessage(fauxText("Timer set."));
                    },
                    () => {
                        calls++;
                        return fauxAssistantMessage(fauxText("A cancelled wake must never trigger this call."));
                    },
                ]);
                const wait = session.waitForAgentSteeringPreparations.bind(session);
                session.waitForAgentSteeringPreparations = () => {
                    if (session.generatedTaskTurn) preparing.resolve();
                    return wait();
                };
                runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (!parentEnded) return;
                    if (
                        event.type === RuntimeEventTypes.USER_MESSAGE &&
                        event.origin === "background_task_result" &&
                        !generated
                    ) {
                        generated = true;
                        session.beginAgentSteeringPreparation("hold-generated-timer");
                        release = () => session.completeAgentSteeringPreparation("hold-generated-timer");
                    }
                    if (generated && event.type === RuntimeEventTypes.BUSY_CHANGED && !event.busy) settled.resolve();
                });
                assertEquals(
                    (await runtime.promptUserTurn(sessionId, { initialRequest: "Start waking periodically." })).ok,
                    true,
                );
                parentEnded = true;
                t.mock.timers.tick(1000);
                await Promise.race([
                    preparing.promise,
                    Bun.sleep(3000).then(() => {
                        throw new Error("No generated prompt reached preparation");
                    }),
                ]);
                const receipt = session.generatedTaskTurn;
                assert(receipt);
                session.beginAgentTransition();
                const images = [{ base64: PNG, mimeType: "image/png" }];
                assertEquals((await runtime.steerSession(sessionId, "Do not lose this input.", images)).queued, true);
                const tool = createBackgroundTaskTool({
                    hostedSession: session,
                    cwd: projectRoot,
                    allowShellStart: true,
                });
                const cancelled = await tool.execute(
                    "cancel",
                    { action: "cancel", task_id: receipt.task_id },
                    new AbortController().signal,
                    () => {},
                    {} as never,
                );
                assertEquals(cancelled.details?.state, "cancelled");
                release();
                await Promise.race([
                    settled.promise,
                    Bun.sleep(3000).then(() => {
                        throw new Error("Cancelled generated prompt did not settle");
                    }),
                ]);
                assertEquals(calls, 2);
                assertEquals(runtime.getSessionBackgroundTaskState(sessionId), { active: 0, pending: 0 });
                const [preserved] = runtime.getQueuedMessages(sessionId);
                assertEquals(preserved?.text, "Do not lose this input.");
                assertEquals(preserved?.images[0]?.base64, PNG);
            } finally {
                release();
                await runtime.closeAllSessions();
                t.mock.timers.reset();
            }
        },
    );
});

test("R1-1: later interval steers the same busy turn after the first wake is consumed", async (t) => {
    await withRuntimeCommandFixture(
        "background-busy-next-wake-",
        async ({ projectRoot, setModelResponseFactories }) => {
            const host = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost: host,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            const firstWake = Promise.withResolvers<string>();
            const release = Promise.withResolvers<void>();
            let parent: ReturnType<typeof runtime.promptUserTurn> | undefined;
            let finalContext = "";
            t.mock.timers.enable({ apis: ["setInterval"] });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                await runtime.switchAgent(sessionId, { agentName: "engineer" });
                const root = host.requireSession(sessionId).getRootAgentSession();
                const queuedWake = () => activeSteeringMessages(root).find((text) => text.includes("Wake receipt:"));
                const waitForQueuedWake = async () => {
                    for (let attempt = 0; attempt < 300 && !queuedWake(); attempt++) await Bun.sleep(10);
                    const wake = queuedWake();
                    assert(wake, "The busy root did not queue the wake");
                    return wake;
                };
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("background_task", { action: "timer", seconds: 1, repeat: true }),
                        ),
                    async () => {
                        t.mock.timers.tick(1000);
                        await waitForQueuedWake();
                        return fauxAssistantMessage(fauxText("Deliver the first wake."));
                    },
                    async ({ messages }) => {
                        firstWake.resolve(JSON.stringify(messages));
                        await release.promise;
                        return fauxAssistantMessage(fauxText("Deliver the second wake."));
                    },
                    ({ messages }) => {
                        finalContext = JSON.stringify(messages);
                        return fauxAssistantMessage(fauxText("Both wakes received."));
                    },
                ]);
                parent = runtime.promptUserTurn(sessionId, { initialRequest: "Start periodic checks." });
                const firstContext = await Promise.race([
                    firstWake.promise,
                    Bun.sleep(4000).then(() => {
                        throw new Error("The first wake did not reach the busy root");
                    }),
                ]);
                assertEquals(firstContext.match(/Wake receipt:/g)?.length, 1);
                assertEquals(runtime.getSessionBackgroundTaskState(sessionId)?.pending, 0);
                t.mock.timers.tick(1000);
                const secondWake = await waitForQueuedWake();
                assert(!firstContext.includes(secondWake));
                release.resolve();
                assertEquals((await parent).ok, true);
                assertEquals(finalContext.match(/Wake receipt:/g)?.length, 2);
            } finally {
                release.resolve();
                await parent?.catch(() => {});
                await runtime.closeAllSessions();
                t.mock.timers.reset();
            }
        },
    );
});

test("R1-2: a timer wake can route from Router to Guide in one generated turn; R2-4: replay keeps the wake's receipt", async () => {
    await withRuntimeCommandFixture("background-wake-triage-", async ({ projectRoot, setModelResponseFactories }) => {
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        const wakeTurn = Promise.withResolvers<boolean>();
        let generatedTurnId: string | undefined;
        let receiptId: string | undefined;
        let guideContext = "";
        setModelResponseFactories([
            () => fauxAssistantMessage(fauxText("Ready.")),
            () =>
                fauxAssistantMessage(
                    fauxToolCall("triage_report", {
                        routingIntent: "INQUIRY",
                        complexity: "LOW",
                        summary: "Check the timer wake.",
                    }),
                ),
            ({ messages }) => {
                guideContext = JSON.stringify(messages);
                return fauxAssistantMessage(fauxText("Timer checked."));
            },
        ]);
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(sessionId, { agentName: "router" });
            assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Get ready." })).ok, true);
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.USER_MESSAGE && event.origin === "background_task_result") {
                    generatedTurnId = event.turnId;
                    receiptId = event.receiptId;
                }
                if (event.type === RuntimeEventTypes.TURN_END && generatedTurnId && event.turnId === generatedTurnId) {
                    wakeTurn.resolve(event.ok);
                }
            });
            const timer = host.requireSession(sessionId).backgroundTasks.startTimer(1, false);
            const ok = await Promise.race([
                wakeTurn.promise,
                Bun.sleep(4000).then(() => {
                    throw new Error("The routed wake did not finish");
                }),
            ]);
            assertEquals(ok, true);
            assertStringIncludes(guideContext, "Wake receipt:");
            assert(receiptId, "The live wake must carry a receipt");

            const replayInputs: RuntimeUserMessageEvent[] = [];
            const replay = await runtime.replaySession(sessionId, {
                onEvent(event) {
                    if (event.type === RuntimeEventTypes.USER_MESSAGE) replayInputs.push(event);
                },
            });
            assertEquals(replay.ok, true);
            const wakes = replayInputs.filter((event) => event.text.includes("Wake receipt:"));
            const expectedWake = { origin: "background_task_result", taskId: timer.task_id, receiptId };
            assertEquals(
                wakes.map(({ origin, taskId, receiptId }) => ({ origin, taskId, receiptId })),
                [expectedWake, expectedWake],
            );
            assert(wakes.every((event) => !event.text.startsWith("## User Request")));
            const userInput = replayInputs.find((event) => event.text === "Get ready.");
            assert(userInput);
            assertEquals(userInput.origin, undefined);
        } finally {
            await runtime.closeAllSessions();
        }
    });
});

test("R1-3: a permanent prompt preparation error settles a finite result during host drain", async (t) => {
    await withRuntimeCommandFixture("background-failed-wake-drain-", async ({ projectRoot, setModelResponse }) => {
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        const errors: string[] = [];
        const repeated = Promise.withResolvers<never>();
        setModelResponse("Ready.");
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(sessionId, { agentName: "engineer" });
            assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Get ready." })).ok, true);
            const session = host.requireSession(sessionId);
            const root = session.getRootAgentSession();
            assert(root instanceof AgentSession);
            const getCompactionSettings = root.settingsManager.getCompactionSettings.bind(root.settingsManager);
            t.mock.method(
                root.settingsManager,
                "getCompactionSettings",
                (...args: Parameters<typeof getCompactionSettings>) => {
                    if (session.generatedTaskTurn) throw new Error("Compaction settings unavailable");
                    return getCompactionSettings(...args);
                },
            );
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.TERMINAL_ERROR) {
                    errors.push(event.message);
                    if (errors.length > 1) repeated.reject(new Error("The failed wake was retried during drain"));
                }
            });
            session.backgroundTasks.startShell({ command: "printf 'finite result'", cwd: projectRoot });
            const drained = await Promise.race([
                runtime.closeAllSessionsAfterDrain(),
                repeated.promise,
                Bun.sleep(4000).then(() => {
                    throw new Error("Host drain did not finish");
                }),
            ]);
            assertEquals(drained, { ok: true, closed: 1 });
            assertEquals(errors, ["Compaction settings unavailable"]);
        } finally {
            await runtime.closeAllSessions();
        }
    });
});

test("Pi input handled by an extension cannot claim later user steering during background cleanup", async () => {
    await withRuntimeCommandFixture("background-handled-input-", async ({ projectRoot, setModelResponseFactories }) => {
        const host = new SessionHost();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: openFileSessionStore(),
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        let observeHandled = () => {};
        const handled = new Promise<void>((resolve) => (observeHandled = resolve));
        let sessionId = "";
        let userRequest = "";
        const laterText = "Keep this user steering after completion.";
        setModelResponseFactories([
            () => {
                const root = host.requireSession(sessionId).getRootAgentSession();
                assert(root instanceof AgentSession);
                const extension = root.extensionRunner;
                const hasHandlers = extension.hasHandlers.bind(extension);
                const emitInput = extension.emitInput.bind(extension);
                extension.hasHandlers = (event) => event === "input" || hasHandlers(event);
                extension.emitInput = async (...args) => {
                    if (args[0].startsWith("Background task ")) {
                        observeHandled();
                        return { action: "handled" };
                    }
                    return await emitInput(...args);
                };
                return fauxAssistantMessage(
                    fauxToolCall("background_task", { action: "start", command: "printf 'extension-handled result'" }),
                );
            },
            async () => {
                let timeout: ReturnType<typeof setTimeout> | undefined;
                try {
                    await Promise.race([
                        handled,
                        new Promise((_, reject) => {
                            timeout = setTimeout(
                                () => reject(Error("Pi did not handle the background steering")),
                                10_000,
                            );
                        }),
                    ]);
                } finally {
                    clearTimeout(timeout);
                }
                const steered = await runtime.steerSession(sessionId, laterText);
                assertEquals(steered.queued, true);
                assertEquals(activeSteeringMessages(host.requireSession(sessionId).getRootAgentSession()), [laterText]);
                return fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Done." }));
            },
            (context: TranscriptContext) => {
                userRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("User steering handled."));
            },
        ]);
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            sessionId = created.sessionId;
            await runtime.switchAgent(sessionId, { agentName: "engineer" });
            assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "Finish." })).ok, true);
            assertStringIncludes(userRequest, laterText);
            assertEquals(runtime.getSessionBackgroundTaskState(sessionId)?.pending, 0);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});
