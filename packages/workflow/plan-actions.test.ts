import { equal, deepEqual, notEqual, ok, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { projects, projectGit, openRegistry, planWorkspace } from "@runwield/projects";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import {
    checkPlanResume,
    executePlanAction,
    loadPlanActionEvidence,
    planActionEvidenceMismatch,
    preparePlanWorktreeReset,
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

test("a confirmed reset restores the recorded execution baseline and retires only the selected attempt", async () => {
    const root = await mkdtemp(join(tmpdir(), "workflow-reset-"));
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    try {
        git(root, "init", "-b", "main");
        git(root, "config", "user.name", "Fixture");
        git(root, "config", "user.email", "fixture@example.test");
        await writeFile(join(root, "tracked.txt"), "baseline\n");
        await writeFile(join(root, "retired.txt"), "baseline file that will be restored\n");
        await writeFile(join(root, ".gitignore"), "retired.txt\nignored.txt\n");
        git(root, "add", "--force", "tracked.txt", "retired.txt", ".gitignore");
        git(root, "commit", "-m", "Base");
        const base = git(root, "rev-parse", "HEAD");
        const baselineTree = git(root, "rev-parse", "HEAD^{tree}");
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "reset", body: "Reset this Plan" });
        const other = await plans.write({ name: "other", body: "Keep this work" });
        const target = await projectGit.prepareWorktree(project, plan.id, "main");
        const neighbor = await projectGit.prepareWorktree(project, other.id, "main");
        await plans.approve(plan.id, approvalHash(plan.body));
        const writer = await plans.lock(plan.id, "Implementation");
        await plans.start(writer, undefined, { mode: "worktree", baseBranch: "main", baseCommit: base, baselineTree });
        await writeFile(join(target.path, "tracked.txt"), "committed work\n");
        git(target.path, "rm", "retired.txt");
        git(target.path, "commit", "-am", "Implementation");
        await plans.advance(writer, {
            type: "implement",
            commit: git(target.path, "rev-parse", "HEAD"),
        });
        await plans.advance(writer, { type: "set_status", status: "reviewed" });
        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        const failedPublication = await plans.advance(writer, {
            type: "publication",
            outcome: { status: "failed", reason: "The test target rejected publication." },
        });
        const checked = await plans.saveValidationCheckpoint(
            writer,
            '{"step":"publish"}',
            planRevision(failedPublication),
        );
        await plans.unlock(writer);
        await writeFile(join(root, "tracked.txt"), "unrelated primary edit\n");
        await writeFile(join(neighbor.path, "untracked.txt"), "other Plan's work\n");
        await writeFile(join(target.path, "ignored.txt"), "ignored data must survive\n");
        await writeFile(join(target.path, "untracked.txt"), "untracked work\n");
        const observed = await loadPlanActionEvidence(root, plan.id);
        ok(observed.kind === "success");
        const request = { ...expected(observed.evidence), action: "reset_worktree" as const };
        equal((await executePlanAction(root, request)).kind, "invalid_action");

        await writeFile(join(target.path, "retired.txt"), "untracked ignored replacement\n");
        await rejects(preparePlanWorktreeReset(project, checked), /ignored path retired.txt/);
        equal(await readFile(join(target.path, "retired.txt"), "utf8"), "untracked ignored replacement\n");
        await rm(join(target.path, "retired.txt"));
        const stale = await preparePlanWorktreeReset(project, checked);
        await writeFile(join(target.path, "tracked.txt"), "new staged text\n");
        git(target.path, "add", "tracked.txt");
        await writeFile(join(target.path, "tracked.txt"), "committed work\n");
        equal(
            (await executePlanAction(root, { ...request, confirmedWorktreeRevision: stale.revision })).kind,
            "invalid_action",
        );
        equal(git(target.path, "show", ":tracked.txt"), "new staged text");

        const confirmed = await preparePlanWorktreeReset(project, checked);
        git(target.path, "switch", "-c", "outside-plan");
        equal(
            (await executePlanAction(root, { ...request, confirmedWorktreeRevision: confirmed.revision })).kind,
            "refresh_required",
        );
        git(target.path, "switch", target.branch);
        const fresh = await preparePlanWorktreeReset(project, checked);
        const hooks = join(root, ".git", "reset-test-hooks");
        await mkdir(hooks);
        await writeFile(
            join(hooks, "reference-transaction"),
            '#!/bin/sh\nif [ "$1" = committed ]; then\n  lock=$(git rev-parse --git-path index.lock) || exit 1\n  : > "$lock"\nfi\n',
            { mode: 0o755 },
        );
        git(root, "config", "core.hooksPath", hooks);
        const interrupted = await executePlanAction(root, { ...request, confirmedWorktreeRevision: fresh.revision });
        equal(interrupted.kind, "invalid_action");
        ok(interrupted.message.includes("The worktree reset is unfinished."));
        equal(git(target.path, "rev-parse", "HEAD"), base);
        equal(git(target.path, "show", ":tracked.txt"), "new staged text");
        equal(await readFile(join(target.path, "untracked.txt"), "utf8"), "untracked work\n");
        const reopened = openPlanStore(project).plans;
        const pending = await reopened.get(plan.id);
        notEqual(pending.state.executionId, checked.state.executionId);
        equal(pending.state.status, "on_hold");
        equal(pending.state.validation.status, "pending");
        equal(pending.state.publication.status, "pending");
        equal(pending.validationCheckpoint, undefined);
        const resume = await checkPlanResume(project, plan.id);
        equal(resume.ok, false);
        ok(resume.message.includes("Confirm the unfinished worktree reset"));
        const resumeWriter = await reopened.lock(plan.id, "Resume execution");
        try {
            await rejects(reopened.checkStart(resumeWriter), /Confirm the unfinished worktree reset/);
        } finally {
            await reopened.unlock(resumeWriter);
        }

        git(root, "config", "--unset", "core.hooksPath");
        await rm(join(git(target.path, "rev-parse", "--absolute-git-dir"), "index.lock"));
        const retryEvidence = await loadPlanActionEvidence(root, plan.id);
        ok(retryEvidence.kind === "success");
        const retry = await preparePlanWorktreeReset(project, pending);
        const reset = await executePlanAction(root, {
            ...expected(retryEvidence.evidence),
            action: "reset_worktree",
            confirmedWorktreeRevision: retry.revision,
        });
        ok(reset.kind === "success", reset.message);
        equal(git(target.path, "rev-parse", "HEAD"), base);
        equal(git(target.path, "status", "--porcelain=v1"), "");
        equal(git(root, "rev-parse", "HEAD"), base);
        equal(await readFile(join(root, "tracked.txt"), "utf8"), "unrelated primary edit\n");
        equal(await readFile(join(neighbor.path, "untracked.txt"), "utf8"), "other Plan's work\n");
        equal(await readFile(join(target.path, "ignored.txt"), "utf8"), "ignored data must survive\n");
        const saved = await plans.get(plan.id);
        equal(saved.state.executionId, pending.state.executionId);
        equal(saved.state.status, "in_progress");
        equal(saved.state.executionResetPending, undefined);
        equal(saved.state.approvedHash, checked.state.approvedHash);
        deepEqual(saved.state.execution, { mode: "worktree", baseBranch: "main", baseCommit: base, baselineTree });
        equal(saved.validationCheckpoint, undefined);
        equal(
            (await executePlanAction(root, { ...request, confirmedWorktreeRevision: fresh.revision })).kind,
            "refresh_required",
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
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
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    for (const action of ["reset_to_draft", "close_without_verification"] as const) {
        const plan = await plans.write({ name: action, body: "before" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const observed = await loadPlanActionEvidence(root, plan.id);
        ok(observed.kind === "success");
        await writeFile(join(project.path, "plans", plan.name, "body.md"), "edited");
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
