import { openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { parseDeliveryReport } from "@runwield/workflow/delivery-report";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import type { AttachedOperationResult } from "@runwield/workflow/attached-operations";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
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

for (const nonGit of [false, true]) {
    test(`CORE-WR-4: Connect delivers an Epic child without asking for a record (${nonGit ? "in place" : "worktree"})`, async () => {
        const fixture = await attachedValidationFixture(
            {
                nonGit,
                epicRepair: !nonGit,
                attrs: { parentPlan: "epic", humanReviewMode: nonGit ? "none" : "always" },
            },
            nonGit ? EVIDENCE : { ...EVIDENCE, host: "codex", hostVersion: "0.164.0-alpha.11.1" },
        );
        try {
            await workflowExecutionPreferences.update(fixture.root, "project", {
                key: "autoGenerateWorkRecords",
                enabled: true,
            });
            let result: AttachedOperationResult = await toDelivery(fixture);
            if (!nonGit) {
                assert(result.ok && result.workflow.nextAction.kind === "code_review", JSON.stringify(result));
                result = await fixture.call("validation_decision", result.workflow, {
                    actionId: result.workflow.nextAction.actionId,
                    answer: { outcome: "approved" },
                });
            }
            assert(result.ok && result.workflow.nextAction.kind === "delivered", JSON.stringify(result));
            assertEquals(result.workflow.nextAction.completionMode, nonGit ? "in_place" : "publication");
            assertEquals(result.workflow.nextAction.guidance.includes("Suggest manual checks from the Plan"), nonGit);
            assertEquals(result.workflow.nextAction.workRecord, undefined);
            const { plans, workRecords } = openPlanStore(await projects.open(fixture.root));
            assertEquals((await fixture.plan()).state.status, "verified");
            assertEquals(await workRecords.list(true), []);
            const report = await plans.deliveryReport(fixture.planId);
            assert(report);
            const rows = parseDeliveryReport(report).rows;
            const recording = rows.find(({ label }) => label === "Work Record");
            assertEquals(recording?.outcome, "Skipped");
            assertEquals(recording?.detail, "the parent Epic's Work Record covers this Plan");
        } finally {
            await fixture.close();
        }
    });
}

test("Connect honors a recorder choice saved for an Epic child before publication", async () => {
    const fixture = await attachedValidationFixture({ attrs: { parentPlan: "epic", humanReviewMode: "always" } });
    try {
        const review = await toDelivery(fixture);
        const action = review.workflow.nextAction;
        assert(action.kind === "code_review", JSON.stringify(review));
        const { plans, workRecords } = openPlanStore(await projects.open(fixture.root));
        const { writer } = fixture.execution;
        assert(writer);
        const plan = await plans.checkWriter(writer);
        const checkpoint = readValidationCheckpoint(plan);
        assert(checkpoint);
        await plans.saveValidationCheckpoint(
            writer,
            JSON.stringify({ ...checkpoint, autoRecord: true }),
            planRevision(plan),
        );
        const recorded = await fixture.call("validation_decision", review.workflow, {
            actionId: action.actionId,
            answer: { outcome: "approved" },
        });
        assert(recorded.ok && recorded.workflow.nextAction.kind === "recorder", JSON.stringify(recorded));
        const delivered = await fixture.call("work_record_completed", recorded.workflow, {
            actionId: recorded.workflow.nextAction.actionId,
            title: "Epic child outcome",
            summary: "The child supplies the integration value.",
        });
        assert(delivered.ok && delivered.workflow.nextAction.kind === "delivered", JSON.stringify(delivered));
        assertEquals((await fixture.plan()).state.status, "verified");
        assertEquals(
            (await workRecords.list()).map(({ planIds }) => planIds),
            [[fixture.planId]],
        );
    } finally {
        await fixture.close();
    }
});
