import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";

import { assertEquals } from "../../../../src/testing/assertions.ts";
import { test } from "node:test";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "../../../../src/shared/owner-coordination/index.ts";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";

test("reopening a live review returns its address without opening another review", async () => {
    await withRuntimeCommandFixture("reopen-live-", async ({ homeDir, projectRoot }) => {
        await authorCheckoutPlan(projectRoot, { planName: "target", contextMarkdown: "# Target\n" });
        const plan = await checkoutPlanDocuments.open(projectRoot).load("target");
        const ownerStore = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: ownerStore, ownerProcessKind: "test" });
        const pending = Promise.withResolvers<{ outcome: "canceled" }>();
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            let presentations = 0;
            const presented = Promise.withResolvers<void>();
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction() {
                    presentations++;
                    presented.resolve();
                    return pending.promise;
                },
            });
            const original = runtime.requestInteraction(sessionId, {
                type: RuntimeInteractionTypes.PLAN_REVIEW,
                prompt: "Review target",
                reviewUrl: "https://example.test/current-review",
                _meta: { planId: plan!.attrs.planId, planName: "target", planningAgentName: "planner" },
            });
            await presented.promise;
            const result = await runtime.reopenPlanReview(sessionId);
            assertEquals(result.kind, "live");
            assertEquals(result.url, "https://example.test/current-review");
            assertEquals(presentations, 1);
            pending.resolve({ outcome: "canceled" });
            await original;
        } finally {
            pending.resolve({ outcome: "canceled" });
            await runtime.closeAllSessionsWhenIdle();
            ownerStore.close();
        }
    });
});
