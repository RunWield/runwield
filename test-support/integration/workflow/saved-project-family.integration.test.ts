import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planBodyHash, approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { defineGitFixture, git } from "../../git-test-fixture.ts";

const template = defineGitFixture(async (cwd) => {
    await writeFile(join(cwd, ".gitignore"), ".wld/\n");
    await writeFile(join(cwd, "before.txt"), "base\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "Base"]);
});

test("a fresh matching clone opens the saved family, Session and records while preserving the old attempt", async (t) => {
    const root = await template.checkout();
    const other = await mkdtemp(join(tmpdir(), "runwield-project-move-"));
    const clone = join(other, "clone");
    const sessionStore = openLocalFileSessionStore();
    const runtime = createInteractiveSessionRuntime({ sessionStore });
    const origin = "https://example.com/runwield/saved-project.git";
    await git(root, ["remote", "add", "origin", origin]);
    const project = await projects.open(root);
    const { plans, workRecords } = openPlanStore(project);
    const epic = await plans.write({ name: "epic", type: "epic", body: "Deliver the family." });
    const draft = await plans.write({ name: "child", body: "Update the product.", parentId: epic.id });
    const plan = await plans.approve(draft.id, approvalHash(draft.body));
    t.after(async () => {
        await runtime.closeAllSessions();
        sessionStore.close();
        for (const id of [plan.id, epic.id]) {
            const worktree = await projectGit.worktree(project, id).catch(() => undefined);
            if (worktree) await git(root, ["worktree", "remove", "--force", worktree.path]).catch(() => undefined);
        }
        await rm(root, { recursive: true, force: true });
        await rm(other, { recursive: true, force: true });
    });
    await projectGit.prepareWorktree(project, epic.id, "main", undefined, "epic/epic");
    const older = await plans.write({ name: "completed", body: "Completed work." });
    const record = await workRecords.write({
        name: "system notes",
        body: "# Notes\n\nPrevious delivery.",
        planIds: [older.id],
    });
    await plans.archive(older.id);
    const model = await runtime.createSession({ cwd: root });
    const session = runtime.getSessionSnapshot(model.sessionId)?.managed;
    assert.ok(session);
    await runtime.closeSessionWhenIdle(model.sessionId);

    const workflow = await openCheckoutWorkflow({ cwd: root, planName: plan.name, planId: plan.id });
    const first = await workflow.startOrResume();
    assert.equal(first.state.worktreeBaseBranch, "epic/epic");
    const cwd = first.state.executionCwd!;
    await writeFile(join(cwd, "before.txt"), "pending work\n");
    await first.release();
    await git(other, ["clone", root, clone]);
    await git(clone, ["remote", "set-url", "origin", origin]);

    const restored = await projects.open(clone);
    assert.equal(restored.id, project.id);
    assert.equal(restored.path, project.path);
    const reopened = openPlanStore(restored);
    assert.equal((await reopened.plans.get(plan.id)).state.executionId, first.state.executionId);
    assert.equal((await reopened.plans.get(plan.id)).state.status, "in_progress");
    assert.equal((await reopened.plans.get(plan.id)).parentId, epic.id);
    assert.equal((await reopened.plans.get(older.id)).archived, true);
    assert.deepEqual((await reopened.workRecords.get(record.id)).planIds, [older.id]);
    assert.equal(sessionStore.listSessionTranscriptSegments(session.runwieldSessionId).length, 1);
    assert.equal(await readFile(join(cwd, "before.txt"), "utf8"), "pending work\n");
    const resumed = await openCheckoutWorkflow({ cwd: clone, planName: plan.name, planId: plan.id });
    assert.equal((await resumed.reconcilePreparation()).admission, "unavailable");
    await assert.rejects(resumed.startOrResume(), /worktree/i);
    assert.equal(await readFile(join(cwd, "before.txt"), "utf8"), "pending work\n");

    const another = await reopened.plans.write({ name: "another", body: "New Draft." });
    assert.deepEqual(
        (await openPlanStore(await projects.open(clone)).plans.list()).map(({ id }) => id).sort(),
        [plan.id, epic.id, another.id].sort(),
    );
});

test("Epic continuation uses saved child IDs, waits for delivery and keeps independent child ownership", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "runwield-family-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const project = await projects.open(dir);
    const { plans } = openPlanStore(project);
    const epic = await plans.write({ name: "epic", type: "epic", body: "Ship children." });
    const early = await plans.write({ name: "first", parentId: epic.id, body: "First." });
    const earlyWriter = await plans.lock(early.id, "first client");
    const approved = await plans.approve(early.id, approvalHash(early.body), earlyWriter);
    const started = await plans.start(earlyWriter, planRevision(approved), { mode: "non_git_in_place" });
    const implemented = await plans.advance(earlyWriter, { type: "implement" }, planRevision(started));
    await plans.advance(earlyWriter, { type: "validation", outcome: { status: "passed" } }, planRevision(implemented));

    const next = await plans.write({
        name: "second",
        parentId: epic.id,
        body: "Second.",
        dependencies: [early.id],
        settings: { order: 0 },
    });
    const later = await plans.write({
        name: "third",
        parentId: epic.id,
        body: "Third.",
        settings: { order: 1 },
    });
    const laterWriter = await plans.lock(later.id, "second client");
    const firstContinuation = await resolveEpicContinuation({
        cwd: project.root,
        completedPlanName: early.name,
        completedPlanId: early.id,
    });
    assert.equal(firstContinuation.kind, "none");

    await plans.unlock(earlyWriter);
    await plans.rename(early.id, "renamed-first");
    const verifier = await plans.lock(early.id, "verification");
    await plans.advance(verifier, { type: "user_verify", at: new Date().toISOString(), note: "Verified." });
    await plans.unlock(verifier);
    const continuation = await resolveEpicContinuation({
        cwd: project.root,
        completedPlanName: early.name,
        completedPlanId: early.id,
    });
    assert.equal(continuation.kind, "plan");
    assert.equal(continuation.childPlanName, next.name);
    assert.deepEqual((await plans.get(next.id)).dependencies, [early.id]);
    await plans.write(
        { id: later.id, expectedHash: planBodyHash((await plans.get(later.id)).body), body: "Saved independently." },
        laterWriter,
    );
    assert.equal((await plans.get(later.id)).body, "Saved independently.");
});
