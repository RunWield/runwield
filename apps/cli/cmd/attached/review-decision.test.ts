import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import {
    EVIDENCE,
    planWrittenInput,
    preparePlanning,
    reachPlanning,
    runOperation,
    spawnAttachedCli,
    submitReview,
    withProject,
} from "./attached-test-fixture.ts";
import { executionInput } from "./execution-test-fixture.ts";

test("formatting changes preserve approval and replay returns the same decision", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        const { plans } = openPlanStore(await projects.open(root));
        const plan = await plans.get(workflow.plan!.planId);
        const opened = await openAttachedReviewRound(root, workflow.workflowId);
        assert.equal(opened.kind, "opened");
        const formatted = plan.body.replaceAll("\n", "\r\n");
        await plans.write({ id: plan.id, body: formatted });
        const decision = { approved: true, approvalAction: "run" as const, plan: plan.body };
        const result = await applyAttachedReviewDecision(root, workflow.workflowId, opened.basis, decision);
        assert.deepEqual(await applyAttachedReviewDecision(root, workflow.workflowId, opened.basis, decision), result);
        assert.equal((await plans.get(plan.id)).body, formatted);
        const fresh = await spawnAttachedCli("status", root, { workflowId: workflow.workflowId });
        assert(fresh.result.ok);
        assert.equal(fresh.result.workflow.nextAction.kind, "plan_ready");
    });
});

test("feedback saves readable images and a distinct Planner action", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        const opened = await openAttachedReviewRound(root, workflow.workflowId);
        assert.equal(opened.kind, "opened");
        const path = join(root, "feedback.png");
        await writeFile(path, "image fixture");
        await applyAttachedReviewDecision(root, workflow.workflowId, opened.basis, {
            feedback: "Use radio buttons.",
            globalAttachments: [{ path }, { path: join(root, "missing.png") }],
        });
        const current = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(current.ok);
        const action = current.workflow.nextAction;
        assert.equal(action.kind, "plan");
        assert.deepEqual(action.imagePaths, [path]);
        assert.equal(action.feedback, "Use radio buttons.");
        const prepared = await preparePlanning(root, {
            workflowId: workflow.workflowId,
            actionId: action.actionId,
            expectedRevision: current.workflow.revision,
        });
        const submitted = await runOperation(
            "plan_written",
            root,
            planWrittenInput({ ...prepared, operationId: "another-round" }),
        );
        assert(submitted.ok);
        assert.equal(submitted.workflow.review?.round, 2);
    });
});

for (const accept of [true, false]) {
    test(`an externally edited approved Plan remains ${accept ? "approved after a deviation" : "on hold after decline"}`, async () => {
        await withProject(async (root) => {
            const { planning } = await reachPlanning(root);
            const { plans } = openPlanStore(await projects.open(root));
            const plan = await plans.write({ name: "approved-plan", body: "# Original scope" });
            const approvedHash = approvalHash(plan.body);
            await plans.approve(plan.id, approvedHash);
            await plans.write({ id: plan.id, body: "# New scope" });
            const prepared = await preparePlanning(root, planning, EVIDENCE, { planId: plan.id, planName: plan.name });
            const written = await runOperation(
                "plan_written",
                root,
                planWrittenInput({ ...prepared, planName: plan.name }),
            );
            assert(written.ok);
            const opened = await openAttachedReviewRound(root, planning.workflowId);
            assert.equal(opened.kind, "opened");
            assert(opened.basis.changed);
            assert.equal(opened.basis.previousPlan, undefined);
            await applyAttachedReviewDecision(
                root,
                planning.workflowId,
                opened.basis,
                accept
                    ? { approved: true, approvalAction: "save", deviationReason: "Accept the revised scope." }
                    : { approved: false, feedback: "Decline the new scope." },
            );
            const updated = await plans.get(plan.id);
            assert.equal(updated.state.status, accept ? "ready_for_work" : "on_hold");
            assert.equal(updated.state.approvedHash, accept ? approvalHash(updated.body) : approvedHash);
            assert.equal(updated.state.deviations.length, accept ? 1 : 0);
        });
    });
}

test("a new approved body cannot inherit an older Attached run decision", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        const opened = await openAttachedReviewRound(root, workflow.workflowId);
        assert.equal(opened.kind, "opened");
        await applyAttachedReviewDecision(root, workflow.workflowId, opened.basis, {
            approved: true,
            approvalAction: "run",
        });
        const ready = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(ready.ok);
        const { plans } = openPlanStore(await projects.open(root));
        const planId = workflow.plan!.planId;
        await plans.write({ id: planId, body: "# Different scope" });
        const review = await plans.review(planId);
        await plans.decideDeviation(planId, review.hash, "Accept the outside edit.");
        const rejected = await runOperation("start_execution", root, executionInput(ready.workflow, "previous-run"));
        assert(!rejected.ok);
        assert.equal(rejected.rejection.code, "action_superseded");
        assert.equal((await plans.get(planId)).state.executionId, undefined);
    });
});
