import { test } from "node:test";
import assert from "node:assert/strict";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import {
    EVIDENCE,
    planWrittenInput,
    preparePlanning,
    reachPlanning,
    runOperation,
    spawnAttachedCli,
    withProject,
} from "./attached-test-fixture.ts";

test("a selected Epic child is handed to the Planner by stable ID without creating a worktree", async () => {
    await withProject(async (root) => {
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
        const child = await plans.write({ name: "child", parentId: epic.id, body: "# Child" });
        const { planning } = await reachPlanning(root);
        const selected = { planName: child.name, planId: child.id };
        const prepared = await preparePlanning(root, planning, EVIDENCE, selected);
        const status = await spawnAttachedCli("status", root, { workflowId: planning.workflowId });
        assert(status.result.ok);
        assert.deepEqual(status.result.workflow.plan, selected);
        assert.equal(status.result.workflow.nextAction.kind, "plan");
        assert.equal(status.result.workflow.nextAction.planningRequired, false);
        assert.equal(await openRegistry(project).get(child.id), undefined);
        const submitted = await runOperation(
            "plan_written",
            root,
            planWrittenInput({ ...prepared, planName: child.id }),
        );
        assert(submitted.ok);
        assert.deepEqual(submitted.workflow.plan, selected);
    });
});

test("stale or mismatched selection cannot authorize a different Plan", async () => {
    await withProject(async (root) => {
        const { plans } = openPlanStore(await projects.open(root));
        const plan = await plans.write({ name: "selected", body: "# Original" });
        const { planning } = await reachPlanning(root);
        await plans.rename(plan.id, "renamed");
        const replacement = await plans.write({ name: "selected", body: "# Replacement" });
        await assert.rejects(
            preparePlanning(root, planning, EVIDENCE, { planName: plan.name, planId: plan.id }),
            /different Plan ID/,
        );
        const start = await runOperation("start_planning", root, {
            workflowId: planning.workflowId,
            expectedRevision: planning.expectedRevision,
            operationId: "wrong-action",
            evidence: EVIDENCE,
            payload: { actionId: "stale", existingPlan: { planName: replacement.name, planId: replacement.id } },
        });
        assert(!start.ok);
        assert.equal(start.rejection.code, "action_superseded");
        const denied = await runOperation(
            "plan_written",
            root,
            planWrittenInput({ ...planning, contextMarkdown: "Wrong" }),
        );
        assert(!denied.ok);
        assert.equal((await plans.get(plan.id)).body, plan.body);
        assert.equal((await plans.get(replacement.id)).body, replacement.body);
    });
});
