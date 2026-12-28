import assert from "node:assert/strict";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { openRegistry, projectGit, projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import type { ExecutionPreparationHost } from "@runwield/workflow/host-contract";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { defineGitFixture, git } from "../../git-test-fixture.ts";

const template = defineGitFixture(async (cwd) => {
    await writeFile(join(cwd, ".gitignore"), ".wld/\n.setup-log\n");
    await writeFile(join(cwd, "feature.txt"), "before\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "Base"]);
});

function command(source: string) {
    return JSON.stringify(process.execPath) + " -e " + JSON.stringify(source);
}

async function setupFixture(t: TestContext) {
    const root = await template.checkout();
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "new-feature", body: "Change feature.txt." });
    const preparation = await plans.lock(draft.id, "approval");
    await plans.approve(draft.id, approvalHash(draft.body), preparation);
    const plan = await plans.advance(preparation, { type: "set_status", status: "ready_for_work" });
    await plans.unlock(preparation);
    t.after(async () => {
        const tree = await projectGit.worktree(project, plan.id).catch(() => undefined);
        if (tree) await git(root, ["worktree", "remove", "--force", tree.path]).catch(() => undefined);
        await rm(root, { recursive: true, force: true });
    });
    const workflow = await openCheckoutWorkflow({ cwd: root, planId: plan.id, planName: plan.name });
    return { root, workflow, plan, project, plans };
}

function setupHost(cwd: string, answer: string | null): ExecutionPreparationHost {
    let workflow: ActiveExecutionWorkflow | null = null;
    return {
        cwd,
        assertLive() {},
        getActiveWorkflow: () => workflow,
        setActiveWorkflow: (next) => {
            workflow = next;
        },
        setWorkflowContext() {},
        recordPlanAssociation() {},
        emitStatus() {},
        requestInteraction: () => Promise.resolve({ outcome: "canceled" }),
        setupInteraction: {
            requestCommand: () => Promise.resolve(answer),
            emitStatus() {},
            trackCancellation: () => () => {},
        },
    };
}

test("worktree setup makes a dependency available to the real commit hook and runs once", async (t) => {
    const { root, workflow, plan, plans } = await setupFixture(t);
    const hook = join(root, ".git", "hooks", "pre-commit");
    await writeFile(hook, "#!/bin/sh\ntest -s .setup-log\n");
    await chmod(hook, 0o755);
    setExactProjectCustomSetting(
        "worktree_setup_command",
        command("require('node:fs').appendFileSync('.setup-log', 'setup\\n')"),
        root,
    );
    const first = await workflow.startOrResume();
    const cwd = first.state.executionCwd!;
    assert.equal(await readFile(join(cwd, ".setup-log"), "utf8"), "setup\n");
    await writeFile(join(cwd, "feature.txt"), "after\n");
    await first.release();

    const reopened = await openCheckoutWorkflow({ cwd: root, planName: plan.name, planId: plan.id });
    const second = await reopened.startOrResume();
    assert.equal(second.state.executionId, first.state.executionId);
    assert.equal(second.state.executionCwd, cwd);
    assert.equal(await readFile(join(cwd, ".setup-log"), "utf8"), "setup\n");
    await second.acceptCompletion({ executionReport: "Updated feature.txt." });
    assert.equal((await plans.get(plan.id)).state.status, "implemented");
    assert.equal(await git(cwd, ["show", "HEAD:feature.txt"]), "after");
    await second.release();
});

test("setup failure leaves a Plan ready and keeps the checkout for an explicit correction", async (t) => {
    const { project, root, workflow, plan, plans } = await setupFixture(t);
    setExactProjectCustomSetting("worktree_setup_command", command("throw Error('install failed')"), root);
    await assert.rejects(workflow.startOrResume(), /install failed/);
    assert.equal((await plans.get(plan.id)).state.status, "ready_for_work");
    const tree = await projectGit.worktree(project, plan.id);
    assert.ok(tree);

    await assert.rejects(workflow.startOrResume({ executionHost: setupHost(root, null) }), /cancel|did not finish/i);
    assert.equal((await plans.get(plan.id)).state.status, "ready_for_work");
    assert.equal((await openRegistry(project).get(plan.id))?.worktree, `worktrees/${plan.id}`);

    const corrected = command("require('node:fs').writeFileSync('.setup-log', 'installed')");
    const started = await workflow.startOrResume({ executionHost: setupHost(root, corrected) });
    assert.equal(started.state.executionCwd, tree.path);
    assert.equal(await readFile(join(tree.path, ".setup-log"), "utf8"), "installed");
    assert.equal((await plans.get(plan.id)).state.status, "in_progress");
    await started.release();
});

test("CORE-PUB-17: startup accepts and records approved setup changes to a tracked file", async (t) => {
    const { project, root, workflow, plan, plans } = await setupFixture(t);
    setExactProjectCustomSetting(
        "worktree_setup_command",
        command("require('node:fs').writeFileSync('feature.txt', 'unexpected')"),
        root,
    );
    const started = await workflow.startOrResume();
    t.after(() => started.release());
    const tree = await projectGit.worktree(project, plan.id);
    assert.ok(tree);
    assert.equal(await readFile(join(tree.path, "feature.txt"), "utf8"), "unexpected");
    assert.equal(await git(tree.path, ["show", "HEAD:feature.txt"]), "before");
    const saved = (await plans.get(plan.id)).state;
    assert.ok(saved.executionId && saved.execution?.mode === "worktree");
    assert.deepEqual(saved.execution.setupHookAdjustment?.files, ["feature.txt"]);
});
