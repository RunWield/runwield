import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlanState } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { compactStatus } from "./presentation.ts";
import { readAttachedAction } from "@runwield/connect";
import { captureForegroundProcess } from "@runwield/resources/process";
import { test } from "node:test";
import { mkdir, writeFile as fsWriteFile, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { ok as assert, notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";

import { addEntry, findById, listEntries } from "@runwield/project-runtime/test-fixtures";
import { EVIDENCE, readRecordBytes, runOperation, spawnAttachedCli, withProject } from "./attached-test-fixture.ts";
import { locateAttachedWorkflows, type AttachedWorkflowRecord } from "@runwield/workflow/attached-record-store";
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
        const primaryPlanPath = (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))!.path;
        const primaryPlan = (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))!;
        const started = await runOperation("start_execution", root, executionInput(ready, "start"));
        assert(started.ok && started.workflow.nextAction.kind === "implementation", JSON.stringify(started));
        const execution = started.workflow.execution;
        assert(execution?.executionCwd && execution.worktreeId && execution.baselineTree);
        assertNotEquals(execution.executionCwd, root);
        // Core records delivery identity before handing authority to the worker.
        // This is the only permitted change to the invoking Plan.
        const preparedPrimaryBytes = await fsReadFile(primaryPlanPath, "utf8");
        const preparedPrimaryPlan = (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))!;
        assertEquals(preparedPrimaryPlan.body, primaryPlan.body);
        assertEquals(preparedPrimaryPlan.attrs.createdAt, primaryPlan.attrs.createdAt);
        assertEquals(preparedPrimaryBytes, primaryPlan.markdown);
        assertEquals((await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.attrs.targetBranch, "main");
        // Canonical attempts record their landing in the execution owner; no checkout Plan branch is created.
        assertEquals((await findById(root, execution.worktreeId))?.baseBranch, "main");
        assertEquals(
            (await findById(root, execution.worktreeId))?.branch,
            await git(execution.executionCwd, "branch", "--show-current"),
        );
        assertEquals(
            (await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle"))?.attrs.status,
            "in_progress",
        );
        assertEquals((await findById(root, execution.worktreeId))?.executionBaselineTree, execution.baselineTree);
        assertEquals(await git(execution.executionCwd, "cat-file", "-t", execution.baselineTree), "tree");
        assertStringIncludes(await fsReadFile(primaryPlanPath, "utf8"), "# Toggle");
        await assertRejects(() =>
            git(execution.executionCwd!, "show", `${execution.baselineTree}:docs/plans/dark-mode-toggle.md`),
        );
        await fsWriteFile(join(execution.executionCwd, "toggle.ts"), "export const dark = true;\n");
        const completed = await runOperation("task_completed", root, completionInput(started.workflow));
        assert(completed.ok, JSON.stringify(completed));
        assertEquals(completed.workflow.state, "implemented");
        assertEquals(
            (await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle"))?.attrs.status,
            "implemented",
        );
        assertEquals((await findById(root, execution.worktreeId))?.status, "completed");
        assertEquals(await git(execution.executionCwd, "show", "HEAD:toggle.ts"), "export const dark = true;");
        assertEquals(await fsReadFile(join(root, "README.md"), "utf8"), "Invoking dirty work\n");
        assertEquals(await fsReadFile(join(root, "scratch.txt"), "utf8"), "Untracked user work\n");
        assertEquals(await fsReadFile(primaryPlanPath, "utf8"), preparedPrimaryBytes);
        assertEquals(await git(root, "branch", "--show-current"), beforeBranch);
        assertEquals(await git(root, "rev-parse", "HEAD"), beforeHead);
        assertStringIncludes(await fsReadFile(join(root, ".gitignore"), "utf8"), "RunWield");
        assertEquals(await runOperation("task_completed", root, completionInput(started.workflow)), completed);
        const duplicate = await runOperation(
            "task_completed",
            root,
            completionInput(started.workflow, "different-complete"),
        );
        assert(!duplicate.ok && duplicate.rejection.code === "revision_conflict");
        assertEquals((await listEntries(root)).length, 1);
        const events = (await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle"))?.attrs;
        assertEquals(events?.executionMode, "worktree");
        assert(events?.implementedAt, "Canonical implementation_finished evidence must be present.");
        assertStringIncludes(events?.executionReport || "", "Added the toggle");
    });
});

test("Connect reads the saved Plan for an implementation action after its execution checkout is removed", async () => {
    await withProject(async (root) => {
        const { workflow } = await implementing(root);
        const action = workflow.nextAction;
        assert(action.kind === "implementation" && workflow.plan);
        const saved = await checkoutPlanDocuments.open(root).evidenceById(workflow.plan.planId);
        assertEquals(action.planPath, saved.path);
        await git(root, "worktree", "remove", "--force", action.executionCwd);
        const record = await readRecordBytes(root, workflow.workflowId);
        const registry = await listEntries(root);
        const result = await runOperation("read_plan", root, {
            evidence: EVIDENCE,
            workflowId: workflow.workflowId,
            actionId: action.actionId,
        });
        assert(result.ok && "content" in result && "planRevision" in result, JSON.stringify(result));
        assertEquals(result.content, saved.body);
        assertEquals(result.planRevision, action.planRevision);
        assertEquals(await readRecordBytes(root, workflow.workflowId), record);
        assertEquals(await listEntries(root), registry);
    });
});

test("Attached status sees Core advance the exact saved Plan after its execution checkout is removed", async () => {
    await withProject(async (root) => {
        const { workflow } = await implementing(root);
        const action = workflow.nextAction;
        assert(action.kind === "implementation" && workflow.plan);
        await git(root, "worktree", "remove", "--force", action.executionCwd);
        const { revision } = await checkoutPlanDocuments.open(root).evidenceById(workflow.plan.planId);
        await seedPlanState(
            root,
            workflow.plan.planName,
            { status: "closed_without_verification" },
            {},
            {
                expectedRevision: revision,
            },
        );
        const record = await readRecordBytes(root, workflow.workflowId);
        const registry = await listEntries(root);
        const result = await runOperation("status", root, { evidence: EVIDENCE, workflowId: workflow.workflowId });
        assert(result.ok && "workflow" in result && result.workflow, JSON.stringify(result));
        assertEquals(result.workflow.state, "closed");
        assert(result.workflow.nextAction.kind === "return_to_host");
        assertEquals(result.workflow.nextAction.reason, "plan_advanced_in_core");
        assertEquals(await readRecordBytes(root, workflow.workflowId), record);
        assertEquals(await listEntries(root), registry);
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
        const entry = (await listEntries(root))[0];
        await assertRejects(
            () => addEntry(root, { ...entry, id: "competing", path: join(root, "other-worktree") }),
            Error,
        );
        assertEquals((await listEntries(root)).length, 1);
    });
});

for (const change of ["body", "identity", "status", "branch", "registry-path", "missing-worktree"] as const) {
    test(`completion rejects changed ${change} without accepting the action`, async () => {
        await withProject(async (root) => {
            const started = await implementing(root);
            const execution = started.workflow.execution;
            assert(execution?.executionCwd && execution.worktreeId);
            const worktree = execution.executionCwd;
            const planPath = (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))!.path;
            if (change === "body") {
                await fsWriteFile(planPath, (await fsReadFile(planPath, "utf8")) + "\nChanged approved scope\n");
            }
            if (change === "identity") {
                await seedPlanState(
                    worktree,
                    "dark-mode-toggle",
                    { planId: crypto.randomUUID() },
                    {},
                    {
                        expectedRevision: (await checkoutPlanDocuments.open(worktree).load("dark-mode-toggle"))
                            ?.revision,
                    },
                );
            }
            if (change === "status") {
                await seedPlanState(
                    worktree,
                    "dark-mode-toggle",
                    { status: "on_hold" },
                    {},
                    {
                        expectedRevision: (await checkoutPlanDocuments.open(worktree).load("dark-mode-toggle"))
                            ?.revision,
                    },
                );
            }
            if (change === "branch") await git(worktree, "checkout", "-b", "wrong-branch");
            if (change === "status") {
                // Seed a matching issued revision at a Core-invalid position. Only shared finalization guards it.
                const path = join(locateAttachedWorkflows(root).workflowsDir, `${started.workflow.workflowId}.json`);
                const record: AttachedWorkflowRecord = JSON.parse(await fsReadFile(path, "utf8"));
                const invalidPlan = await checkoutPlanDocuments.open(worktree).load("dark-mode-toggle");
                assert(record.execution && invalidPlan);
                record.execution.planRevision = invalidPlan.revision;
                await fsWriteFile(path, JSON.stringify(record));
            }
            if (change === "registry-path") {
                const path = join(locateAttachedWorkflows(root).workflowsDir, `${started.workflow.workflowId}.json`);
                const record: AttachedWorkflowRecord = JSON.parse(await fsReadFile(path, "utf8"));
                assert(record.execution);
                record.execution.executionCwd = root;
                await fsWriteFile(path, JSON.stringify(record));
            }
            if (change === "missing-worktree") await fsRm(worktree, { recursive: true });
            const result = await runOperation("task_completed", root, completionInput(started.workflow));
            assert(!result.ok, JSON.stringify(result));
            assertEquals(result.rejection.code, "invalid_outcome");
            if (change === "registry-path") assertStringIncludes(result.rejection.message, "live execution registry");
            if (change === "status") assertStringIncludes(result.rejection.message, 'Plan status is "on_hold"');
            assertEquals((await findById(root, execution.worktreeId))?.status, "active");
        });
    });
}

test("completion uses the admitted Plan and leaves a conflicting execution copy unchanged", async () => {
    await withProject(async (root) => {
        const started = await implementing(root);
        const execution = started.workflow.execution;
        const planId = started.workflow.plan?.planId;
        assert(execution?.executionCwd && execution.worktreeId && execution.baselineTree && planId);
        const directory = join(execution.executionCwd, "docs/plans");
        const copy = join(directory, "dark-mode-toggle.md");
        const other = "---\nplanId: different-plan\nstatus: draft\n---\n# Conflicting scope\n";
        await mkdir(directory, { recursive: true });
        await fsWriteFile(copy, other);
        const result = await runOperation("task_completed", root, completionInput(started.workflow));
        assert(result.ok, JSON.stringify(result));
        const selected = await checkoutPlanDocuments.open(root).evidenceById(planId);
        assertEquals(selected.attrs.status, "implemented");
        assertEquals(selected.body, "# Toggle\n\nAdd a toggle.\n");
        assertEquals(await fsReadFile(copy, "utf8"), other);
        assertEquals((await findById(root, execution.worktreeId))?.status, "completed");
    });
});
