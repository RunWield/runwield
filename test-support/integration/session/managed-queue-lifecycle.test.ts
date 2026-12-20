import { assertEquals } from "../../assertions.ts";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveCompositionHarness } from "../../../apps/tui/testing/interactive-composition-fixture.ts";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";

test("the TUI delivers a deferred message once and canceled messages stay cleared after reopen", async () => {
    await withRuntimeCommandFixture("managed-queue-lifecycle-", async ({ setModelResponseFactories }) => {
        const firstModelStarted = Promise.withResolvers<void>();
        const finishFirstResponse = Promise.withResolvers<void>();
        const canceledToolStarted = Promise.withResolvers<void>();
        let modelCalls = 0;
        setModelResponseFactories([
            async () => {
                modelCalls += 1;
                firstModelStarted.resolve();
                await finishFirstResponse.promise;
                return fauxAssistantMessage(fauxToolCall("bash", { command: "true" }));
            },
            () => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxText("Steering message applied."));
            },
            () => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxText("Deferred message applied."));
            },
            () => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 5" }));
            },
        ]);
        const tui = createInteractiveCompositionHarness({ initialAgentName: "engineer" });
        await tui.waitForIdle(20_000);
        const { runtime, sessionId } = tui;
        try {
            const statuses: string[] = [];
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === RuntimeEventTypes.QUEUED_MESSAGE_CHANGED) statuses.push(event.status);
                if (event.type === RuntimeEventTypes.TOOL_START && modelCalls === 4) canceledToolStarted.resolve();
            });

            await tui.type("start the managed turn");
            await tui.pressKey("enter");
            await firstModelStarted.promise;
            assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
            const steeredText = "consume this steering message exactly once";
            assertEquals((await runtime.steerSession(sessionId, steeredText, [])).queued, true);
            const deliveredText = "deliver this deferred message exactly once";
            assertEquals(runtime.queueNextTurnMessage(sessionId, deliveredText, []).queued, true);
            assertEquals(modelCalls, 1);
            finishFirstResponse.resolve();
            await tui.waitForIdle(20_000);
            assertEquals(modelCalls, 3);
            assertEquals(runtime.getQueuedMessages(sessionId), []);

            const canceledText = "cancel this message before delivery";
            const canceledTurn = runtime.promptUserTurn(sessionId, {
                initialRequest: "start the turn that will be canceled",
            });
            await Promise.race([canceledToolStarted.promise, canceledTurn]);
            assertEquals(modelCalls, 4);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
            assertEquals(runtime.queueNextTurnMessage(sessionId, canceledText, []).queued, true);
            assertEquals(runtime.cancelSession(sessionId).ok, true);
            await canceledTurn;
            await tui.waitForIdle(20_000);
            assertEquals(modelCalls, 4);
            assertEquals(runtime.getQueuedMessages(sessionId), []);
            assertEquals(statuses, ["queued", "queued", "consumed", "consumed", "queued", "dequeued"]);

            const snapshot = runtime.getSessionSnapshot(sessionId);
            if (!snapshot?.managed) throw new Error("Expected managed Session metadata");
            assertEquals(await runtime.closeSession(sessionId), { ok: true, closed: true });
            const reopened = await runtime.resumeSession({
                cwd: snapshot.cwd,
                sessionId: snapshot.managed.runwieldSessionId,
            });
            try {
                assertEquals(runtime.getQueuedMessages(reopened.sessionId), []);
                const messages = reopened.replayEvents.flatMap((event) =>
                    event.type === RuntimeEventTypes.USER_MESSAGE ? [event.text] : [],
                );
                assertEquals(messages.filter((text) => text === deliveredText).length, 1);
                assertEquals(messages.includes(canceledText), false);
            } finally {
                await runtime.closeSession(reopened.sessionId);
            }
        } finally {
            finishFirstResponse.resolve();
            await tui.dispose();
        }
    });
});
