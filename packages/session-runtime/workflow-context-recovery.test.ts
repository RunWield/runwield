import { realpath, mkdtemp, symlink } from "node:fs/promises";
import { getHomeDir } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalFileSessionStore } from "./persistence.ts";
import { createInteractiveSessionRuntime } from "./services.ts";
import { liveExecutionCheckout } from "./runtime/cataloged-checkout.ts";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { ok, equal, deepEqual, match } from "node:assert/strict";
import { test } from "node:test";
import { openPlanStore, approvalHash, planRevision } from "@runwield/plan-store";
import { projects, projectGit } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { executePlan } from "./interactive-execution.ts";
import { runSlicerAgent } from "./slicer.ts";
import { HostedSession } from "./hosted-session.ts";
import { reconcileLegacyCompletion } from "./workflow-context-recovery.ts";

const fixture = defineCommittedGitFixture();

test("passive Session status shows the saved outcome while the publishing remote is offline", async () => {
    const cwd = await fixture.checkout();
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "delivery", body: "Ship this." });
    const writer = await plans.lock(plan.id, "delivery");
    const context = { planId: plan.id, planName: "former", status: "in_progress" };
    try {
        await plans.approve(plan.id, approvalHash(plan.body), writer);
        await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
        const commit = await git(cwd, ["rev-parse", "HEAD"]);
        const execution = await plans.start(writer, undefined, {
            mode: "worktree",
            baseBranch: "main",
            baseCommit: commit,
            baselineTree: await git(cwd, ["rev-parse", "HEAD^{tree}"]),
        });
        const workflow: ActiveExecutionWorkflow = {
            planName: plan.name,
            triageMeta: { planId: plan.id },
            executionId: execution.state.executionId,
            executionAgent: "engineer",
        };
        await plans.advance(writer, { type: "implement", commit });
        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer, { type: "set_status", status: "reviewed" });
        await plans.advance(writer, {
            type: "publication",
            outcome: {
                status: "published",
                landingBranch: "main",
                commit,
                remote: { name: "unconfigured", ref: "refs/heads/main" },
            },
        });
        deepEqual(await reconcileLegacyCompletion(cwd, project.id, context, workflow), context);
        const verified = await plans.advance(writer, { type: "verify", at: new Date().toISOString() });
        const display = await reconcileLegacyCompletion(cwd, project.id, context, workflow);
        equal(display?.status, "verified");
        equal(display?.planName, plan.name);
        deepEqual(await plans.get(plan.id), verified);
    } finally {
        await plans.unlock(writer);
    }
});

test("a Session recognizes a registered worktree through a directory alias and rejects another checkout", () =>
    withProcessGlobalTestLock(async () => {
        const home = getHomeDir();
        const alias = join(await mkdtemp(join(tmpdir(), "session-alias-")), "home");
        await symlink(home, alias, "junction");
        process.env.HOME = alias;
        try {
            const sessionStore = openLocalFileSessionStore();
            const runtime = createInteractiveSessionRuntime({ sessionStore });
            try {
                const cwd = await fixture.checkout();
                const project = await projects.open(cwd);
                const { plans } = openPlanStore(project);
                const plan = await plans.write({ name: "alias", body: "Resume this worktree." });
                const tree = await projectGit.prepareWorktree(
                    project,
                    plan.id,
                    await git(cwd, ["branch", "--show-current"]),
                );
                ok(tree.path !== (await realpath(tree.path)));
                const created = await runtime.createSession({ cwd });
                const managed = runtime.getSessionSnapshot(created.sessionId)?.managed;
                ok(managed);
                const manifest = sessionStore.readSessionManifest(managed.runwieldSessionId, project.id);
                ok(manifest);
                const workflow: ActiveExecutionWorkflow = {
                    planName: plan.name,
                    triageMeta: { planId: plan.id },
                    executionAgent: "engineer",
                    worktreeId: tree.id,
                    worktreeBranch: tree.branch,
                    executionCwd: await realpath(tree.path),
                };
                const checkout = (active: ActiveExecutionWorkflow) =>
                    liveExecutionCheckout(sessionStore.path, manifest, manifest.segments[0], active, undefined);
                deepEqual(await checkout(workflow), { cwd: workflow.executionCwd, kind: "execution" });
                equal(await checkout({ ...workflow, executionCwd: cwd }), null);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                sessionStore.close();
            }
        } finally {
            process.env.HOME = home;
        }
    }));

test("ACP-WORKSPACE-2: execution admission refuses a stale displayed revision with unchanged Plan text", async (t) => {
    const cwd = await fixture.checkout();
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "resume-revision", body: "# Resume this work" });
    await plans.approve(draft.id, approvalHash(draft.body));
    const execution = await startActiveExecutionWorkflow({ project, planId: draft.id });
    ok(execution.writer);
    const shown = await plans.readById(draft.id);
    const changed = await plans.advance(execution.writer, { type: "progress", description: "A competing checkpoint" });
    await plans.unlock(execution.writer);
    equal(changed.body, shown.body);
    ok(planRevision(changed) !== planRevision(shown));

    const session = new HostedSession({ id: crypto.randomUUID(), cwd });
    t.after(() => session.dispose());
    const result = await executePlan({
        hostedSession: session,
        planName: shown.name,
        triageMeta: { planId: shown.id },
        expectedRevision: planRevision(shown),
    });
    match(result.error || "", /Plan or its worktree changed/);
    equal(planRevision(await plans.readById(shown.id)), planRevision(changed));
});

test("ACP-WORKSPACE-2: decomposition refuses a stale displayed Epic revision", async (t) => {
    const cwd = await fixture.checkout();
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "resume-decomposition", body: "# Split this Epic", type: "epic" });
    const writer = await plans.lock(draft.id, "fixture");
    await plans.approve(draft.id, approvalHash(draft.body), writer);
    const shown = await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
    const changed = await plans.write({ id: shown.id, settings: { summary: "Updated Epic summary" } }, writer);
    await plans.unlock(writer);
    equal(changed.body, shown.body);
    ok(planRevision(changed) !== planRevision(shown));
    const session = new HostedSession({ id: crypto.randomUUID(), cwd });
    t.after(() => session.dispose());
    const result = await runSlicerAgent({
        hostedSession: session, planName: shown.name, expectedRevision: planRevision(shown),
    });
    equal(result.ok, false);
    match(result.error || "", /Epic changed.*Refresh/);
    equal(planRevision(await plans.readById(shown.id)), planRevision(changed));
});
