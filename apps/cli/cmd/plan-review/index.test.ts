import { seedPlan } from "../../../../src/shared/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../../../src/testing/assertions.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "../../../../src/shared/owner-coordination/index.ts";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import { runPlanReviewCommand } from "./index.ts";

test("/plan-review reports the live URL published by the review surface without another presentation", async () => {
    await withRuntimeCommandFixture("plan-review-command-", async ({ homeDir, projectRoot }) => {
        await seedPlan(projectRoot, "target", "# Target", { planId: "plan-id" });
        const ownerStore = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: ownerStore, ownerProcessKind: "test" });
        const pending = Promise.withResolvers<{ outcome: "canceled" }>();
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            let presentations = 0;
            let originalCallbackUrl = "";
            const presented = Promise.withResolvers<void>();
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction(request) {
                    presentations++;
                    const ready = request._meta?.onSurfaceReady;
                    if (typeof ready === "function") {
                        ready({ url: "http://127.0.0.1:4321/review?token=test", opened: true });
                    }
                    presented.resolve();
                    return pending.promise;
                },
            });
            const original = runtime.requestInteraction(sessionId, {
                type: RuntimeInteractionTypes.PLAN_REVIEW,
                prompt: "Review target",
                _meta: {
                    planId: "plan-id",
                    planName: "target",
                    planningAgentName: "planner",
                    onSurfaceReady: (surface: { url: string }) => {
                        originalCallbackUrl = surface.url;
                    },
                },
            });
            await presented.promise;
            const messages: string[] = [];
            await runPlanReviewCommand([], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: {
                    appendSystemMessage: (message: string) => {
                        messages.push(message);
                    },
                    appendAgentMessageStart: () => ({ appendText: () => {} }),
                    requestRender: () => {},
                    promptSelect: () => Promise.resolve(null),
                    promptText: () => Promise.resolve(null),
                    showModelSelector: () => {},
                    abortActivePrompt: () => {},
                },
            });
            assertEquals(presentations, 1);
            assertEquals(originalCallbackUrl, "http://127.0.0.1:4321/review?token=test");
            assertStringIncludes(messages.join("\n"), "http://127.0.0.1:4321/review?token=test");
            pending.resolve({ outcome: "canceled" });
            await original;
        } finally {
            pending.resolve({ outcome: "canceled" });
            await runtime.closeAllSessionsWhenIdle();
            ownerStore.close();
        }
    });
});
