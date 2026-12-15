import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import {
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import { runOperation, spawnAttachedCli, submitReview, withProject } from "./attached-test-fixture.ts";
import { completionInput, executionInput, implementing, readyPlan } from "./execution-test-fixture.ts";
import { git } from "../../../../test-support/git-test-fixture.ts";

test("execution rejects a pending review, and completion requires the issued action and revision", async () => {
    await withProject(async (root) => {
        const pending = await submitReview(root);
        const refused = await runOperation("start_execution", root, executionInput(pending, "early"));
        assert(!refused.ok);
        assert.equal(refused.rejection.code, "action_superseded");
    });
    await withProject(async (root) => {
        const started = await implementing(root);
        const wrong = await runOperation(
            "task_completed",
            root,
            executionInput(started.workflow, "wrong", {
                actionId: "stale-action",
                message: "The work is finished.",
            }),
        );
        assert(!wrong.ok);
        assert.equal(wrong.rejection.code, "action_superseded");
        const { plans } = openPlanStore(await projects.open(root));
        assert.equal((await plans.get(started.workflow.plan!.planId)).state.status, "in_progress");
    });
});

test("a saved preparation claim restores the same attempt after a lost worker handoff", async () => {
    await withProject(async (root) => {
        const ready = await readyPlan(root);
        const location = locateAttachedWorkflows(root);
        const before = await loadAttachedWorkflowRecord(location, ready.workflowId);
        assert.equal(before.status, "found");
        const input = executionInput(ready, "start");
        const issued = await runOperation("start_execution", root, input);
        assert(issued.ok);
        const saved = await loadAttachedWorkflowRecord(location, ready.workflowId);
        assert.equal(saved.status, "found");
        assert(saved.record.execution?.writer);
        const interrupted = { ...before.record, executionWriter: saved.record.execution.writer };
        assert.equal(
            (await writeAttachedWorkflowRecord(location, interrupted, saved.record.revision)).status,
            "written",
        );
        const restored = await spawnAttachedCli("start_execution", root, input);
        assert.equal(restored.code, 0, restored.stderr);
        assert(restored.result.ok);
        const restoredRecord = await loadAttachedWorkflowRecord(location, ready.workflowId);
        assert.equal(restoredRecord.status, "found");
        assert.equal(restoredRecord.record.execution?.executionId, issued.workflow.execution?.executionId);
        const planId = ready.plan!.planId;
        const project = await projects.open(root);
        assert.equal((await openRegistry(project).get(planId))?.worktree, `worktrees/${planId}`);
    });
});

test("completion accepts a retry after committing the implementation without recording another commit", async () => {
    await withProject(async (root) => {
        const started = await implementing(root);
        const location = locateAttachedWorkflows(root);
        const workflowId = started.workflow.workflowId;
        const before = await loadAttachedWorkflowRecord(location, workflowId);
        assert.equal(before.status, "found");
        const cwd = started.workflow.execution!.executionCwd!;
        await writeFile(join(cwd, "value.ts"), "export const value = 1;");
        const completion = completionInput(started.workflow);
        const accepted = await runOperation("task_completed", root, completion);
        assert(accepted.ok);
        const head = await git(cwd, ["rev-parse", "HEAD"]);
        assert.equal(
            (await writeAttachedWorkflowRecord(location, before.record, accepted.workflow.revision)).status,
            "written",
        );
        const recovered = await spawnAttachedCli("task_completed", root, completion);
        assert.equal(recovered.code, 0, recovered.stderr);
        assert(recovered.result.ok);
        assert.equal(recovered.result.workflow.state, "implemented");
        assert.equal(await git(cwd, ["rev-parse", "HEAD"]), head);
    });
});
