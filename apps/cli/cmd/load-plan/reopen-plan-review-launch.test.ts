import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { seedPlan } from "../../../../src/shared/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../../../src/testing/assertions.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "../../../../src/shared/owner-coordination/index.ts";

import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";

test("a failed review launch does not claim the review was completed", async () => {
    await withRuntimeCommandFixture("reopen-launch-", async ({ homeDir, projectRoot }) => {
        await seedPlan(projectRoot, "target", "# Target\n\n## Context\n\nReview this Plan.\n", {
            classification: "PLANNED_CHANGE",
            status: "draft",
            affectedPaths: [],
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        const plan = await ensurePlanIdentity(projectRoot, "target");
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
            await runtime.requestInteraction(sessionId, {
                type: RuntimeInteractionTypes.PLAN_REVIEW,
                prompt: "Review target",
                _meta: { planId: plan.attrs.planId, planName: "target", planningAgentName: "planner" },
            });
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction(request) {
                    if (request.type === RuntimeInteractionTypes.PLAN_REVIEW) throw new Error("Browser unavailable");
                    return { outcome: "canceled" };
                },
            });
            const result = await runtime.reopenPlanReview(sessionId);
            assertEquals(result.kind, "unanswered");
            assertStringIncludes(result.message, "without an answer");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});
