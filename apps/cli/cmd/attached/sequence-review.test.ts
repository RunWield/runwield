import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import { EVIDENCE, runOperation, withProject } from "./attached-test-fixture.ts";
import { executionInput } from "./execution-test-fixture.ts";

async function family(root: string) {
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "sequence", body: "# Sequence", type: "sequence" });
    const first = await plans.write({
        name: "first",
        body: "# First",
        parentId: parent.id,
        initialSettings: { order: 1 },
    });
    const second = await plans.write({
        name: "second",
        body: "# Second",
        parentId: parent.id,
        initialSettings: { order: 2 },
        dependencies: [first.id],
    });
    const input = { evidence: EVIDENCE, operationId: "review-family", payload: { planId: parent.id } };
    const opened = await runOperation("open_sequence_review", root, input);
    assert(opened.ok);
    assert.deepEqual(await runOperation("open_sequence_review", root, input), opened);
    const workflowId = opened.workflow.workflowId;
    const round = await openAttachedReviewRound(root, workflowId);
    assert.equal(round.kind, "opened");
    assert.deepEqual(
        round.basis.sequenceDocuments?.map(({ planId }) => planId),
        [parent.id, first.id, second.id],
    );
    return { plans, project, parent, first, second, workflowId, basis: round.basis };
}

test("saved Sequence approval covers the displayed children and rejects edited stale text", async () => {
    await withProject(async (root) => {
        const { plans, parent, first, second, workflowId, basis } = await family(root);
        await plans.write({ id: second.id, body: "# Changed second child" });
        await assert.rejects(
            applyAttachedReviewDecision(root, workflowId, basis, { approved: true, approvalAction: "save" }),
            /changed/i,
        );
        for (const id of [parent.id, first.id, second.id]) assert.equal((await plans.get(id)).state.status, "draft");
        const latest = await openAttachedReviewRound(root, workflowId);
        assert.equal(latest.kind, "opened");
        await applyAttachedReviewDecision(root, workflowId, latest.basis, { approved: true, approvalAction: "save" });
        for (const id of [parent.id, first.id, second.id])
            assert.equal((await plans.get(id)).state.status, "ready_for_work");
        const status = await runOperation("status", root, { workflowId });
        assert(status.ok);
        assert.equal(status.workflow.nextAction.kind, "plan_saved");
        assert.equal(status.workflow.plan?.planId, parent.id);
    });
});

test("Approve and Run starts only the first reviewed child", async () => {
    await withProject(async (root) => {
        const { plans, project, first, second, workflowId, basis } = await family(root);
        await applyAttachedReviewDecision(root, workflowId, basis, {
            approved: true,
            approvalAction: "run",
            documents: [{ planId: first.id, plan: "# First reviewed edit" }],
        });
        const status = await runOperation("status", root, { workflowId });
        assert(status.ok);
        assert.equal(status.workflow.plan?.planId, first.id);
        assert.equal(status.workflow.nextAction.kind, "plan_ready");
        const started = await runOperation("start_execution", root, executionInput(status.workflow, "start"));
        assert(started.ok, JSON.stringify(started));
        assert.equal(started.workflow.nextAction.kind, "implementation");
        assert.equal((await plans.get(first.id)).body, "# First reviewed edit");
        assert.equal((await plans.get(first.id)).state.status, "in_progress");
        assert.equal((await plans.get(second.id)).state.status, "ready_for_work");
        assert.equal(await openRegistry(project).get(second.id), undefined);
    });
});

test("a sibling edit invalidates a saved Sequence run before creating an execution", async () => {
    await withProject(async (root) => {
        const { plans, first, second, workflowId, basis } = await family(root);
        await applyAttachedReviewDecision(root, workflowId, basis, { approved: true, approvalAction: "run" });
        const status = await runOperation("status", root, { workflowId });
        assert(status.ok);
        await plans.write({ id: second.id, body: "# Changed after approval" });
        const rejected = await runOperation("start_execution", root, executionInput(status.workflow, "start"));
        assert(!rejected.ok);
        assert.equal(rejected.rejection.code, "action_superseded");
        assert.equal((await plans.get(first.id)).state.executionId, undefined);
    });
});
