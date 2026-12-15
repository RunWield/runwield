import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import type { ValidationHostRequest, ValidationHostResume, WorkflowValidationResult } from "./host-contract.ts";
import { readValidationHostRequest, runValidationAttempt } from "./validation-supervisor.ts";
import { requiredReviewDiffFiles } from "./review-diff.ts";
import { workflowValidationCommand } from "./validation-command.ts";

async function fixture(t: TestContext, command: string) {
    const root = await mkdtemp(join(tmpdir(), "runwield-store-validation-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const store = openPlanStore(project);
    const plan = await store.plans.write({ name: "feature", body: "# Plan\n\nWrite the new content." });
    const writer = await store.plans.lock(plan.id, "first");
    const approved = await store.plans.approve(plan.id, approvalHash(plan.body), writer);
    const started = await store.plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
    const saved = await store.plans.advance(writer, { type: "implement" }, planRevision(started));
    setExactProjectCustomSetting("codereview", "always", root);
    await workflowValidationCommand.save(root, command, "exact-project");
    const ref = {
        projectRoot: project.root,
        planName: plan.name,
        expectedPlanId: plan.id,
        expectedExecutionId: saved.state.executionId,
    };
    const advance = (hostResume?: ValidationHostResume, currentWriter = writer) =>
        runValidationAttempt({ ...ref, writer: currentWriter, hostResume, runtime: { kind: "host" } });
    return { root, store, plan, writer, ref, advance };
}

function request<K extends ValidationHostRequest["kind"]>(result: WorkflowValidationResult, kind: K) {
    assert.equal(result.kind, "host_request", result.reason ?? "Expected a pending request.");
    assert.equal(result.hostRequest?.kind, kind);
    return result.hostRequest as Extract<ValidationHostRequest, { kind: K }>;
}

test("real CI and both reviews precede verification and a single Work Record", async (t) => {
    const { root, store, plan, advance, ref } = await fixture(t, "test -f implemented.txt");
    await writeFile(join(root, "implemented.txt"), "implemented\n");
    const reviewer = request(await advance(), "reviewer");
    assert.deepEqual(await readValidationHostRequest(ref), reviewer);
    assert.equal((await store.plans.get(plan.id)).state.validation.status, "pending");
    const approvedReview = {
        kind: "reviewer" as const,
        identity: reviewer.identity,
        outcome: { approved: true },
        coverage: [],
    };
    const human = request(await advance(approvedReview), "decision");
    assert.equal((await store.plans.get(plan.id)).state.publication.status, "pending");
    assert.deepEqual(request(await advance(approvedReview), "decision"), human);
    const recorder = request(
        await advance({
            kind: "decision",
            identity: human.identity,
            answer: { outcome: "approved" },
        }),
        "recorder",
    );
    assert.equal((await store.plans.get(plan.id)).state.status, "verified");
    assert.deepEqual(await readValidationHostRequest(ref), recorder);
    const recorded = await advance({
        kind: "recorder",
        identity: recorder.identity,
        sections: JSON.stringify({ title: "Feature", summary: "Shipped the feature." }),
    });
    assert.equal(recorded.kind, "verified", recorded.reason ?? "Expected verified delivery.");
    assert.equal(recorded.workRecord?.planIds[0], plan.id);
    assert.equal((await advance()).kind, "verified");
    assert.equal((await store.workRecords.list()).length, 1);
});

test("failed CI waits for the matching repair completion before requesting a Reviewer", async (t) => {
    const { root, store, plan, advance } = await fixture(t, "test -f fixed.txt");
    const repair = request(await advance(), "repair");
    assert.equal((await store.plans.get(plan.id)).state.validation.status, "failed");
    await writeFile(join(root, "fixed.txt"), "repair\n");
    assert.deepEqual(request(await advance(), "repair"), repair);
    const stale = await advance({
        kind: "task_completed",
        identity: { ...repair.identity, repairGeneration: "old" },
        report: "Fixed.",
    });
    assert.equal(stale.kind, "failed");
    assert.deepEqual(request(await advance(), "repair"), repair);
    request(await advance({ kind: "task_completed", identity: repair.identity, report: "Fixed." }), "reviewer");
});

test("a replaced writer and an answer to changed Plan text leave publication pending", async (t) => {
    const { store, plan, advance } = await fixture(t, "true");
    const reviewer = request(await advance(), "reviewer");
    const newer = await store.plans.lock(plan.id, "replacement", async () => true);
    const approval = {
        kind: "reviewer" as const,
        identity: reviewer.identity,
        coverage: [],
        outcome: { approved: true },
    };
    assert.equal((await advance(approval)).kind, "paused");
    await store.plans.write({ id: plan.id, body: "# Plan\n\nChanged requirements." }, newer);
    assert.equal((await advance(approval, newer)).kind, "paused");
    const saved = await store.plans.get(plan.id);
    assert.equal(saved.state.validation.status, "pending");
    assert.equal(saved.state.publication.status, "pending");
    assert.equal((await store.workRecords.list()).length, 0);
});

test("Git validation requires diff coverage and rejects a verdict for an edited worktree", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-validation-worktree-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Validation test");
    await writeFile(join(root, "source.txt"), "before\n");
    git(root, "add", "source.txt");
    git(root, "commit", "-qm", "Base");
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "changes", body: "# Plan\n\nUpdate source.txt." });
    const writer = await plans.lock(plan.id, "test");
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    const workspace = await projectGit.prepareWorktree(project, plan.id, "main");
    await plans.start(writer, planRevision(approved), {
        mode: "worktree",
        baseBranch: "main",
        baseCommit: git(root, "rev-parse", "HEAD"),
        baselineTree: git(root, "rev-parse", "HEAD^{tree}"),
    });
    await writeFile(join(workspace.path, "source.txt"), "after\n");
    git(workspace.path, "commit", "-qam", "Implementation");
    const implemented = await plans.advance(writer, {
        type: "implement",
        commit: git(workspace.path, "rev-parse", "HEAD"),
    });
    await workflowValidationCommand.save(root, "test -s source.txt");
    setExactProjectCustomSetting("codereview", "none", root);
    const args = {
        projectRoot: root,
        planName: plan.name,
        writer,
        expectedExecutionId: implemented.state.executionId,
        runtime: { kind: "host" as const },
    };
    const reviewer = request(await runValidationAttempt(args), "reviewer");
    const approval = { kind: "reviewer" as const, identity: reviewer.identity, outcome: { approved: true } };
    const rejected = await runValidationAttempt({ ...args, hostResume: { ...approval, coverage: [] } });
    assert.equal(rejected.kind, "failed");
    const coverage = (diff: string) =>
        requiredReviewDiffFiles(diff).map(({ path, byteLength }) => ({
            scope: "full" as const,
            path,
            start: 0,
            end: byteLength,
        }));
    await writeFile(join(workspace.path, "source.txt"), "edited after review\n");
    const stale = await runValidationAttempt({
        ...args,
        hostResume: { ...approval, coverage: coverage(reviewer.fullDiff) },
    });
    assert.equal(stale.kind, "failed");
    assert.equal((await plans.get(plan.id)).state.publication.status, "pending");
    const updated = request(await runValidationAttempt(args), "reviewer");
    assert.notEqual(updated.identity.generation, reviewer.identity.generation);
    const recorded = request(
        await runValidationAttempt({
            ...args,
            hostResume: { ...approval, identity: updated.identity, coverage: coverage(updated.fullDiff) },
        }),
        "recorder",
    );
    assert.match(recorded.prompt, /Published commit/);
    assert.equal(git(root, "show", "main:source.txt"), "edited after review");
    assert.equal((await plans.get(plan.id)).state.status, "verified");
});
