import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../test-support/assertions.ts";

import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import {
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import { spawnAttachedCli, submitReview, withProject } from "./attached-test-fixture.ts";

test("a saved pending checkpoint with committed approval/readiness recovers without replaying Plan writes", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        const location = locateAttachedWorkflows(root);
        const pending = await loadAttachedWorkflowRecord(location, workflow.workflowId);
        assert(pending.status === "found");
        const opened = await openAttachedReviewRound(root, workflow.workflowId);
        assert(opened.kind === "opened");
        await applyAttachedReviewDecision(root, workflow.workflowId, opened.basis, {
            approved: true,
            approvalAction: "run",
        });
        const applied = await loadAttachedWorkflowRecord(location, workflow.workflowId);
        assert(applied.status === "found");
        // Recreate the disk checkpoint left by loss between Core and Attached commits.
        assertEquals(
            (await writeAttachedWorkflowRecord(location, pending.record, applied.record.revision)).status,
            "written",
        );
        const { plans } = openPlanStore(await projects.open(root));
        const plan = await plans.get(workflow.plan!.planId);
        const fresh = await spawnAttachedCli("status", root, { workflowId: workflow.workflowId });
        assert(fresh.result.ok);
        assertEquals(fresh.result.workflow.state, "plan_ready");
        const restored = await openAttachedReviewRound(root, workflow.workflowId);
        assert(restored.kind === "not_pending");
        assertEquals(restored.workflow.state, "plan_ready");
        assertEquals(await plans.get(plan.id), plan);
        assertEquals(plan.state.status, "ready_for_work");
        assertEquals(restored.workflow.review?.outcome, undefined, "Recovery must not invent a browser outcome.");
    });
});
