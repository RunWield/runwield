import { readFile as fsReadFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { createReplayEvents } from "@runwield/session-runtime/transcript";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";

test("a completed task steers the busy parent root once before its next model request", async () => {
    await withRuntimeCommandFixture("background-busy-delivery-", async ({ projectRoot, setModelResponseFactories }) => {
        let nextRequest = "";
        let calls = 0;
        setModelResponseFactories([
            () => {
                calls++;
                return fauxAssistantMessage(
                    fauxToolCall("background_task", {
                        action: "start",
                        command: "sleep 0.15; printf 'busy result'",
                    }),
                );
            },
            () => {
                calls++;
                return fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 0.5" }));
            },
            (context: TranscriptContext) => {
                calls++;
                nextRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Busy parent received task output."));
            },
        ]);
        const runtime = createSessionRuntime({ ownerProcessKind: "test" });
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
            assertEquals(
                (
                    await runtime.promptUserTurn(created.sessionId, {
                        initialRequest: "Keep working while the command runs.",
                    })
                ).ok,
                true,
            );
            assertStringIncludes(nextRequest, "busy result");
            assertEquals(calls, 3);
            const snapshot = runtime.getSessionSnapshot(created.sessionId);
            const store = openFileSessionStore();
            try {
                const saved = store.getSessionById(snapshot?.managed?.runwieldSessionId || "");
                assert(saved);
                const entries = (await fsReadFile(saved.transcriptPath, "utf8"))
                    .trim()
                    .split("\n")
                    .map((line) => JSON.parse(line));
                const replay = createReplayEvents("busy", entries);
                const generated = replay.filter(
                    (event) =>
                        event.type === RuntimeEventTypes.USER_MESSAGE && event.origin === "background_task_result",
                );
                assertEquals(generated.length, 1);
                assertStringIncludes(generated[0].text!, "busy result");
                assert(generated[0].taskId);
            } finally {
                store.close();
            }
            assertEquals(runtime.getSessionBackgroundTaskState(created.sessionId)?.pending, 0);
            assert(nextRequest.includes("Background task"));
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("three unchanged polls of a running command do not stop the request", async () => {
    await withRuntimeCommandFixture("background-running-polls-", async ({ projectRoot, setModelResponseFactories }) => {
        const runtime = createSessionRuntime({ ownerProcessKind: "test" });
        const { sessionId } = await runtime.createSession({ cwd: projectRoot });
        let taskId = "";
        const states: string[] = [];
        const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type !== RuntimeEventTypes.TOOL_END || event.toolName !== "background_task") return;
            const details = event.details;
            if (!details || typeof details !== "object") return;
            if ("task_id" in details && typeof details.task_id === "string") taskId = details.task_id;
            if ("state" in details && typeof details.state === "string") states.push(details.state);
        });
        const poll = () => fauxAssistantMessage(fauxToolCall("background_task", { action: "status", task_id: taskId }));
        setModelResponseFactories([
            () => fauxAssistantMessage(fauxToolCall("background_task", { action: "start", command: "sleep 60" })),
            poll,
            poll,
            poll,
            () => fauxAssistantMessage(fauxToolCall("background_task", { action: "cancel", task_id: taskId })),
            () => fauxAssistantMessage(fauxText("Polling finished.")),
        ]);
        try {
            await runtime.switchAgent(sessionId, { agentName: "engineer" });
            const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Monitor the command." });
            assertEquals(result.ok, true);
            assertEquals(states, ["running", "running", "running", "running", "cancelled"]);
        } finally {
            unsubscribe();
            runtime.cancelSession(sessionId);
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("a busy root receives task output rather than its foreground delegated child", async () => {
    await withRuntimeCommandFixture("background-parent-target-", async ({ projectRoot, setModelResponseFactories }) => {
        let parentRequest = "";
        let childRequest = "";
        setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("background_task", {
                        action: "start",
                        command: "sleep 0.15; printf 'root-only task result'",
                    }),
                ),
            () => fauxAssistantMessage(fauxToolCall("delegate_agent", { mode: "read", brief: "Inspect briefly." })),
            async (context: TranscriptContext) => {
                childRequest = JSON.stringify(context.messages);
                await new Promise((resolve) => setTimeout(resolve, 500));
                return fauxAssistantMessage(fauxText("Child inspection finished."));
            },
            (context: TranscriptContext) => {
                parentRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Parent received its task result."));
            },
        ]);
        const runtime = createSessionRuntime({ ownerProcessKind: "test" });
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
            assertEquals(
                (await runtime.promptUserTurn(created.sessionId, { initialRequest: "Use both helpers." })).ok,
                true,
            );
            assertStringIncludes(parentRequest, "root-only task result");
            assertEquals(childRequest.includes("root-only task result"), false);
            assertEquals(runtime.getSessionBackgroundTaskState(created.sessionId)?.pending, 0);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});
