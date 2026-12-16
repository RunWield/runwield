import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { EVIDENCE, spawnAttachedCli } from "./attached-test-fixture.ts";
import { crash } from "./delivery-recovery-test-fixture.ts";
import { toDelivery } from "./delivery-test-fixture.ts";

for (const timing of ["before", "after"] as const) {
    test(`a fresh process reports in-place completion ${timing} Core verification without a Git claim`, async () => {
        const fixture = await attachedValidationFixture({ nonGit: true, attrs: { humanReviewMode: "none" } });
        try {
            const started = await toDelivery(fixture);
            assert(started.ok && started.workflow.nextAction.kind === "recorder", JSON.stringify(started));
            await crash(
                fixture,
                "work_record_completed",
                {
                    workflowId: fixture.workflowId,
                    expectedRevision: started.workflow.revision,
                    operationId: "interrupted-in-place-record",
                    evidence: EVIDENCE,
                    payload: {
                        actionId: started.workflow.nextAction.actionId,
                        title: "In-place value",
                        summary: "Implemented in place with consent.",
                    },
                },
                "in_place_verified",
                timing,
            );
            const status = await spawnAttachedCli("status", fixture.root, { workflowId: fixture.workflowId });
            assert(status.result.ok);
            const resumed =
                status.result.workflow.nextAction.kind === "delivered"
                    ? status
                    : await spawnAttachedCli("start_validation", fixture.root, {
                          workflowId: fixture.workflowId,
                          expectedRevision: status.result.workflow.revision,
                          operationId: "resume-in-place",
                          evidence: EVIDENCE,
                          payload: {},
                      });
            assert(
                resumed.result.ok && resumed.result.workflow.nextAction.kind === "delivered",
                JSON.stringify(resumed.result),
            );
            assertEquals(resumed.result.workflow.nextAction.completionMode, "in_place");
            const { workRecords } = openPlanStore(await projects.open(fixture.root));
            const records = await workRecords.list();
            assertEquals(records.length, 1);
            assertEquals(records[0].planIds, [fixture.planId]);
            assertEquals((await fixture.plan()).state.status, "verified");
        } finally {
            await fixture.close();
        }
    });
}
