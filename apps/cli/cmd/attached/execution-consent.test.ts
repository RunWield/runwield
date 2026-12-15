import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { runOperation, spawnAttachedCli } from "./attached-test-fixture.ts";
import { completionInput, executionInput, readyPlan } from "./execution-test-fixture.ts";

for (const consent of ["proceed", "decline"] as const) {
    test(`a fresh process respects ${consent} for execution in a folder without Git`, async () => {
        const root = await mkdtemp(join(tmpdir(), "attached-in-place-"));
        try {
            const ready = await readyPlan(root);
            const pending = await runOperation("start_execution", root, executionInput(ready, "prepare"));
            assert(pending.ok);
            assert.equal(pending.workflow.nextAction.kind, "consent");
            const actionId = pending.workflow.nextAction.actionId;
            const result = await spawnAttachedCli(
                "start_execution",
                root,
                executionInput(pending.workflow, "answer", { actionId, consent }),
            );
            assert.equal(result.code, 0, result.stderr);
            assert(result.result.ok);
            const view = result.result.workflow;
            const project = await projects.open(root);
            const planId = ready.plan!.planId;
            const { plans } = openPlanStore(project);
            assert.equal(await openRegistry(project).get(planId), undefined);
            assert.equal(workflowExecutionPreferences.hasNonGitConsent(root, "featurePlan"), consent === "proceed");
            if (consent === "decline") {
                assert.equal((await plans.get(planId)).state.executionId, undefined);
                assert.equal(view.state, "plan_ready");
                return;
            }
            assert.equal(view.nextAction.kind, "implementation");
            assert.equal((await plans.get(planId)).state.execution?.mode, "non_git_in_place");

            const full = await runOperation("status", root, { workflowId: view.workflowId });
            assert(full.ok);
            const completed = await runOperation("task_completed", root, completionInput(full.workflow));
            assert(completed.ok, JSON.stringify(completed));
            assert.equal((await plans.get(planId)).state.status, "implemented");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}
