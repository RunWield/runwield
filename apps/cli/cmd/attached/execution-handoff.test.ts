import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projectGit, projects } from "@runwield/projects";
import { compactStatus } from "./presentation.ts";
import { readAttachedAction } from "@runwield/connect";
import { captureForegroundProcess } from "@runwield/resources/process";
import { test } from "node:test";
import { writeFile as fsWriteFile, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { ok as assert, notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";

import { EVIDENCE, runOperation, spawnAttachedCli, withProject } from "./attached-test-fixture.ts";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";
import { completionInput, executionInput, implementing, readyPlan } from "./execution-test-fixture.ts";

async function git(root: string, ...args: string[]) {
    const result = await captureForegroundProcess("git", { cwd: root, args });
    assert(result.success, new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
}

test("approved handoff captures baseline, preserves invoking files, and checkpoints only the worker tree", async () => {
    await withProject(async (root) => {
        const ready = await readyPlan(root);
        await fsWriteFile(join(root, "README.md"), "Invoking dirty work\n");
        await fsWriteFile(join(root, "scratch.txt"), "Untracked user work\n");
        const beforeBranch = await git(root, "branch", "--show-current");
        const beforeHead = await git(root, "rev-parse", "HEAD");
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const primaryPlan = await plans.get(ready.plan!.planId);
        const started = await runOperation("start_execution", root, executionInput(ready, "start"));
        assert(started.ok && started.workflow.nextAction.kind === "implementation", JSON.stringify(started));
        const execution = started.workflow.execution;
        assert(execution?.executionCwd && execution.worktreeId && execution.baselineTree);
        assertNotEquals(execution.executionCwd, root);
        const prepared = await plans.get(primaryPlan.id);
        assertEquals(prepared.body, primaryPlan.body);
        assertEquals(prepared.state.status, "in_progress");
        assertEquals(prepared.state.executionId, execution.executionId);
        assertEquals(
            (await projectGit.worktree(project, primaryPlan.id))?.branch,
            await git(execution.executionCwd, "branch", "--show-current"),
        );
        assertEquals(await git(execution.executionCwd, "cat-file", "-t", execution.baselineTree), "tree");
        await assertRejects(() =>
            git(execution.executionCwd!, "show", `${execution.baselineTree}:docs/plans/dark-mode-toggle.md`),
        );
        await fsWriteFile(join(execution.executionCwd, "toggle.ts"), "export const dark = true;\n");
        const completed = await runOperation("task_completed", root, completionInput(started.workflow));
        assert(completed.ok, JSON.stringify(completed));
        assertEquals(completed.workflow.state, "implemented");
        const implemented = await plans.get(primaryPlan.id);
        assertEquals(implemented.state.status, "implemented");
        assertEquals(implemented.body, primaryPlan.body);
        assert(implemented.state.execution?.mode === "worktree");
        assertEquals(
            implemented.state.execution.implementationCommit,
            await git(execution.executionCwd, "rev-parse", "HEAD"),
        );
        assertStringIncludes(implemented.state.progress ?? "", "Added the toggle");
        assertEquals(await git(execution.executionCwd, "show", "HEAD:toggle.ts"), "export const dark = true;");
        assertEquals(await fsReadFile(join(root, "README.md"), "utf8"), "Invoking dirty work\n");
        assertEquals(await fsReadFile(join(root, "scratch.txt"), "utf8"), "Untracked user work\n");
        assertEquals(await git(root, "branch", "--show-current"), beforeBranch);
        assertEquals(await git(root, "rev-parse", "HEAD"), beforeHead);
        assertEquals(await runOperation("task_completed", root, completionInput(started.workflow)), completed);
        const duplicate = await runOperation(
            "task_completed",
            root,
            completionInput(started.workflow, "different-complete"),
        );
        assert(!duplicate.ok && duplicate.rejection.code === "revision_conflict");
    });
});

test("fresh process restores the issued worktree and current implementer instructions without a second attempt", async () => {
    await withProject(async (root) => {
        const started = await implementing(root);
        const fresh = await spawnAttachedCli("status", root, {
            workflowId: started.workflow.workflowId,
            evidence: EVIDENCE,
        });
        assert(fresh.result.ok && fresh.result.workflow.nextAction.kind === "implementation");
        assertEquals(fresh.result, compactStatus(started, null));
        const content = await readAttachedAction({
            evidence: EVIDENCE,
            projectRoot: root,
            workflowId: fresh.result.workflow.workflowId,
            actionId: fresh.result.workflow.nextAction.actionId,
            content: "instructions",
        });
        assert(content.ok && "instructions" in content);
        assertStringIncludes(content.instructions.text, "overrides Core lifecycle instructions");
        assertStringIncludes(content.instructions.text, "Do not call any RunWield lifecycle tool");
        const retry = await runOperation("start_execution", root, executionInput(started.workflow, "new-start"));
        assert(!retry.ok && retry.rejection.code === "action_superseded");
        const planId = started.workflow.plan!.planId;
        const project = await projects.open(root);
        assertEquals((await openRegistry(project).get(planId))?.worktree, `worktrees/${planId}`);
        assertEquals(
            (await openPlanStore(project).plans.get(planId)).state.executionId,
            started.workflow.execution?.executionId,
        );
    });
});

for (const change of ["body", "takeover", "branch", "registry-path", "missing-worktree"] as const) {
    test(`completion rejects changed ${change} without accepting the action`, async () => {
        await withProject(async (root) => {
            const started = await implementing(root);
            const execution = started.workflow.execution;
            assert(execution?.executionCwd && execution.worktreeId);
            const planId = started.workflow.plan!.planId;
            const project = await projects.open(root);
            const { plans } = openPlanStore(project);
            const location = locateAttachedWorkflows(root);
            const record = await loadAttachedWorkflowRecord(location, started.workflow.workflowId);
            assert(record.status === "found" && record.record.execution?.writer);
            const writer = record.record.execution.writer;
            const worktree = execution.executionCwd;
            if (change === "body") {
                const plan = await plans.get(planId);
                await plans.write({ id: planId, body: `${plan.body}\n\nChanged approved scope.` }, writer);
            }
            if (change === "takeover") await plans.lock(planId, "other client", () => Promise.resolve(true));
            if (change === "branch") await git(worktree, "checkout", "-b", "wrong-branch");
            if (change === "registry-path") await openRegistry(project).setWorktree(planId, "worktrees/different");
            if (change === "missing-worktree") await fsRm(worktree, { recursive: true });
            const result = await runOperation("task_completed", root, completionInput(started.workflow));
            assert(!result.ok, JSON.stringify(result));
            assertEquals(result.rejection.code, "invalid_outcome");
            assertEquals((await plans.get(planId)).state.status, "in_progress");
        });
    });
}
