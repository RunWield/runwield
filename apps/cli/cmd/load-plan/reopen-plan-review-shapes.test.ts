import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../../src/shared/testing/plan-state-fixture.ts";
import { assertEquals } from "../../../../src/testing/assertions.ts";
import { test } from "node:test";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "../../../../src/shared/owner-coordination/index.ts";

import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";

for (const classification of ["PLANNED_CHANGE", "PROJECT"] as const) {
    test(`an idle Session opens the current ${classification} Plan and cancellation leaves its status unchanged`, async () => {
        await withRuntimeCommandFixture(`reopen-${classification}-`, async ({ homeDir, projectRoot }) => {
            await seedPlan(projectRoot, "target", "# Target\n\n## Context\n\nCurrent text.", {
                classification,
                status: "draft",
                affectedPaths: [],
                ...(classification === "PLANNED_CHANGE"
                    ? { executionAgent: "engineer", collaborationRecommendation: "autonomous" }
                    : {}),
            });
            const plan = await ensurePlanIdentity(projectRoot, "target");
            const ownerStore = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: ownerStore, ownerProcessKind: "test" });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
                await runtime.requestInteraction(sessionId, {
                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                    prompt: "Review target",
                    _meta: { planId: plan.attrs.planId, planName: "target", planningAgentName: "architect" },
                });
                let requested = false;
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction(request) {
                        if (request.type === RuntimeInteractionTypes.PLAN_REVIEW) {
                            requested =
                                request._meta?.planName === "target" &&
                                request._meta?.planningAgentName === "architect";
                        }
                        return { outcome: "canceled" };
                    },
                });
                assertEquals((await runtime.reopenPlanReview(sessionId)).kind, "unanswered");
                assertEquals(requested, true);
                assertEquals((await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status, "draft");
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                ownerStore.close();
            }
        });
    });
}
