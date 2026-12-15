import { equal, deepEqual, ok } from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { projects, projectGit, openRegistry, planWorkspace } from "@runwield/projects";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import {
    executePlanAction,
    loadPlanActionEvidence,
    planActionEvidenceMismatch,
    type PlanActionEvidence,
} from "./plan-actions.ts";

function expected(evidence: PlanActionEvidence) {
    return {
        planId: evidence.planId,
        expectedRevision: evidence.revision,
        expectedStatus: evidence.status,
        expectedWorktree: evidence.worktree,
    };
}
test("holding, resuming and attesting to a Plan preserves decisions and refuses stale requests", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-"));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "job", body: "first" });
    await plans.approve(plan.id, approvalHash(plan.body));
    const observed = await loadPlanActionEvidence(root, plan.id);
    ok(observed.kind === "success");
    const hold = { ...expected(observed.evidence), action: "put_on_hold" as const, holdReason: "waiting for feedback" };
    const writer = await plans.lock(plan.id, "another app");
    equal((await executePlanAction(root, hold)).kind, "activation_unavailable");
    await plans.unlock(writer);
    const held = await executePlanAction(root, hold);
    ok(held.kind === "success");
    equal((await plans.get(plan.id)).state.holdReason, hold.holdReason);
    equal((await executePlanAction(root, hold)).kind, "refresh_required");
    const resumed = await executePlanAction(root, { ...expected(held.evidence), action: "resume_from_hold" });
    ok(resumed.kind === "success");
    equal(resumed.evidence.status, "approved");
    const verified = await executePlanAction(root, {
        ...expected(resumed.evidence),
        action: "user_verify",
        userVerificationNote: "Checked on device",
    });
    ok(verified.kind === "success");
    const saved = await openPlanStore(project).plans.get(plan.id);
    equal(saved.state.status, "user_verified");
    equal(saved.state.completion?.kind, "user");
    if (saved.state.completion?.kind === "user") equal(saved.state.completion.note, "Checked on device");
    equal(saved.state.publication.status, "pending");
});

test("different Plans can run in different Git worktrees and branch changes invalidate pending work", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-git-"));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
    git(root, "init", "-b", "main");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base");
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const results = await Promise.all(
        ["first", "second"].map(async (name) => {
            const plan = await plans.write({ name, body: name });
            await plans.approve(plan.id, approvalHash(name));
            const writer = await plans.lock(plan.id, "test");
            try {
                const started = await plans.start(writer);
                const tree = await projectGit.prepareWorktree(project, plan.id, "main");
                equal((await projects.open(tree.path)).id, project.id);
                equal((await openRegistry(project).get(plan.id))?.worktree, "worktrees/" + plan.id);
                deepEqual(await projectGit.worktree(project, plan.id), tree);
                ok(started.state.executionId);
                return tree;
            } finally {
                await plans.unlock(writer);
            }
        }),
    );
    const [first, second] = results;
    ok(first.path !== second.path);
    await openRegistry(project).remove(first.planId);
    deepEqual(await projectGit.prepareWorktree(project, first.planId, "main"), first);
    const before = await loadPlanActionEvidence(root, first.planId);
    ok(before.kind === "success");
    git(first.path, "switch", "-c", "another-branch");
    const after = await loadPlanActionEvidence(root, first.planId);
    ok(after.kind === "success");
    equal(planActionEvidenceMismatch(after.evidence, before.evidence), "worktree");
    equal(
        (await executePlanAction(root, { ...expected(before.evidence), action: "put_on_hold" })).kind,
        "refresh_required",
    );
    equal((await plans.get(second.planId)).state.status, "in_progress");
    const held = await executePlanAction(root, { ...expected(after.evidence), action: "put_on_hold" });
    ok(held.kind === "success");
    await writeFile(join(first.path, "edited.txt"), "new work");
    const resume = { ...expected(held.evidence), action: "resume_from_hold" as const };
    equal((await executePlanAction(root, resume)).kind, "invalid_action");
    equal((await plans.get(first.planId)).state.status, "on_hold");
    equal((await executePlanAction(root, { ...resume, acceptResumeWarnings: true })).kind, "success");
    await planWorkspace(project).discard(first.planId);
    const listed = git(root, "worktree", "list", "--porcelain").toString();
    ok(!listed.includes(first.path));
    ok(listed.includes(second.path));
    equal(await projectGit.worktree(project, first.planId), undefined);
});

test("changing only the body invalidates a pending action and a declined edit can be reset or closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-action-"));
    const { plans } = openPlanStore(await projects.open(root));
    for (const action of ["reset_to_draft", "close_without_verification"] as const) {
        const plan = await plans.write({ name: action, body: "before" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const observed = await loadPlanActionEvidence(root, plan.id);
        ok(observed.kind === "success");
        await plans.write({ id: plan.id, body: "edited" });
        equal(
            (await executePlanAction(root, { ...expected(observed.evidence), action: "put_on_hold" })).kind,
            "refresh_required",
        );
        await plans.decideDeviation(plan.id, approvalHash("edited"), null);
        const current = await loadPlanActionEvidence(root, plan.id);
        ok(current.kind === "success");
        const result = await executePlanAction(root, {
            ...expected(current.evidence),
            action,
            closedWithoutVerificationReason: "stopped",
        });
        ok(result.kind === "success");
        equal(result.evidence.status, action === "reset_to_draft" ? "draft" : "closed_without_verification");
        equal((await plans.get(plan.id)).body, "edited");
    }
});
