import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { approvalHash, openPlanStore, planRevision, type Plan, type PlanSettings } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { finalizePlanImplementation } from "./implementation-checkpoint.ts";
import { executePlanAction, loadPlanActionEvidence, preparePlanWorktreeReset } from "./plan-actions.ts";
import { parseDeliveryReport } from "./delivery-report.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import {
    ValidationHostRejected,
    ValidationHostShutdown,
    type IsolatedAgentSessionOutcome,
    type IsolatedAgentSessionRequest,
    type ValidationHostRequest,
    type ValidationHostResume,
    type WorkflowValidationResult,
} from "./host-contract.ts";
import { workflowMetrics } from "./metrics.ts";
import { readValidationCheckpoint, type ValidationAttemptCheckpoint } from "./validation-attempt.ts";
import {
    preflightValidationHostResponse,
    readValidationHostRepairDiff,
    readValidationHostRequest,
    runValidationAttempt,
} from "./validation-supervisor.ts";
import { buildValidationUserMessage } from "./validation-user-messages.ts";
import { CI_REPAIR_CYCLES } from "./validation-policy.ts";
import { workflowSegmentHandoffs } from "./segment-handoff.ts";
import { planTriage, type ActiveExecutionWorkflow } from "./state.ts";
import type { ValidationLoopPorts } from "./validation-types.ts";
import { createReviewDiffReader } from "./review-diff.ts";
import {
    inheritedReviewComparison,
    inheritedReviewFixture,
    inheritedReviewPath,
    inheritedReviewRename,
    requiredReviewPaths,
} from "../../test-support/fixtures/inherited-review.ts";
import { git } from "../../test-support/git-test-fixture.ts";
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
    return { root, project, store, plan, writer, ref, advance };
}

function request<K extends ValidationHostRequest["kind"]>(result: WorkflowValidationResult, kind: K) {
    assert.equal(result.kind, "host_request", result.reason ?? "Expected a pending request.");
    assert.equal(result.hostRequest?.kind, kind);
    return result.hostRequest as Extract<ValidationHostRequest, { kind: K }>;
}

function stopAfterRecorderRequest(metadataPath: string): AbortSignal {
    const cancellation = new AbortController();
    let interrupted = false;
    // Stop at the first liveness check after the Recorder request reaches disk.
    Object.defineProperty(cancellation.signal, "aborted", {
        get() {
            if (interrupted) return true;
            const saved: Pick<Plan, "state" | "validationCheckpoint"> = JSON.parse(readFileSync(metadataPath, "utf8"));
            const checkpoint: ValidationAttemptCheckpoint | undefined = saved.validationCheckpoint
                ? JSON.parse(saved.validationCheckpoint)
                : undefined;
            if (saved.state.status === "verified") {
                assert.equal(checkpoint?.pending?.kind, "recorder", "Verification must preserve the Recorder request.");
            }
            if (checkpoint?.pending?.kind === "recorder") {
                interrupted = true;
                cancellation.abort();
            }
            return interrupted;
        },
    });
    return cancellation.signal;
}

test("in-place validation finishes both reviews and a single Work Record before verification", async (t) => {
    const { root, project, store, plan, advance, ref } = await fixture(t, "test -f implemented.txt");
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
        await advance({ kind: "decision", identity: human.identity, answer: { outcome: "approved" } }),
        "recorder",
    );
    assert.deepEqual(await readValidationHostRequest(ref), recorder);
    assert.equal((await store.plans.get(plan.id)).state.status, "reviewed");
    assert.equal((await store.workRecords.list()).length, 0);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    assert.equal(workflowExecutionPreferences.read(root).publication.autoGenerateRecords, false);
    const submission = {
        kind: "recorder" as const,
        identity: recorder.identity,
        sections: JSON.stringify({ title: "Feature", summary: "Shipped the feature." }),
    };
    const recordDirectory = join(project.path, "work-records");
    await writeFile(recordDirectory, "Block Work Record storage.\n", { flag: "wx" });
    try {
        const result = await advance(submission);
        assert.equal(result.kind, "paused");
        assert.match(result.reason ?? "", /ENOTDIR|not a directory/i);
        assert.equal((await store.plans.get(plan.id)).state.status, "reviewed");
        assert.deepEqual(await readValidationHostRequest(ref), recorder);
    } finally {
        await rm(recordDirectory);
    }
    const recorded = await advance(submission);
    assert.equal(recorded.kind, "verified", recorded.reason ?? "Expected verified delivery.");
    assert.equal(recorded.workRecord?.planIds[0], plan.id);
    assert.equal((await store.plans.get(plan.id)).state.status, "verified");
    assert.equal((await advance()).kind, "verified");
    assert.equal((await store.workRecords.list()).length, 1);
});

test("failed CI requires a matching repair completion and a passing rerun before review", async (t) => {
    const { root, store, plan, advance } = await fixture(t, "test -f fixed.txt");
    const repair = request(await advance(), "repair");
    assert.equal((await store.plans.get(plan.id)).state.validation.status, "failed");
    assert.deepEqual(request(await advance(), "repair"), repair);
    const stale = await advance({
        kind: "task_completed",
        identity: { ...repair.identity, repairGeneration: "old" },
        report: "Fixed.",
    });
    assert.equal(stale.kind, "failed");
    assert.deepEqual(request(await advance(), "repair"), repair);
    const retry = request(
        await advance({ kind: "task_completed", identity: repair.identity, report: "Fixed." }),
        "repair",
    );
    assert.notEqual(retry.identity.repairGeneration, repair.identity.repairGeneration);
    assert.equal((await store.plans.get(plan.id)).state.validation.status, "failed");
    await writeFile(join(root, "fixed.txt"), "repair\n");
    assert.deepEqual(request(await advance(), "repair"), retry);
    request(await advance({ kind: "task_completed", identity: retry.identity, report: "Fixed." }), "reviewer");
});

test("a replaced writer and an answer to changed Plan text leave publication pending", async (t) => {
    const { project, store, plan, advance } = await fixture(t, "true");
    const reviewer = request(await advance(), "reviewer");
    const newer = await store.plans.lock(plan.id, "replacement", () => Promise.resolve(true));
    const approval = {
        kind: "reviewer" as const,
        identity: reviewer.identity,
        coverage: [],
        outcome: { approved: true },
    };
    assert.equal((await advance(approval)).kind, "paused");
    await writeFile(join(project.path, "plans", plan.name, "body.md"), "# Plan\n\nChanged requirements.");
    assert.equal((await advance(approval, newer)).kind, "paused");
    const saved = await store.plans.get(plan.id);
    assert.equal(saved.state.validation.status, "pending");
    assert.equal(saved.state.publication.status, "pending");
    assert.equal((await store.workRecords.list()).length, 0);
});

async function gitExecutionFixture(
    t: TestContext,
    body = "# Plan\n\nUpdate source.txt.",
    notes?: string,
    settings?: PlanSettings,
) {
    const root = await mkdtemp(join(tmpdir(), "runwield-validation-worktree-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Validation test");
    await writeFile(join(root, "source.txt"), "before\n");
    await writeFile(join(root, ".gitignore"), ".ci-cache/\n.wld/\n");
    if (notes) await writeFile(join(root, "notes.txt"), notes);
    git(root, "add", "--all");
    git(root, "commit", "-qm", "Base");
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "changes", body, settings });
    const writer = await plans.lock(plan.id, "test");
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    const workspace = await projectGit.prepareWorktree(project, plan.id, "main");
    const started = await plans.start(writer, planRevision(approved), {
        mode: "worktree",
        baseBranch: "main",
        baseCommit: git(root, "rev-parse", "HEAD"),
        baselineTree: git(root, "rev-parse", "HEAD^{tree}"),
    });
    setExactProjectCustomSetting("codereview", "none", root);
    const args = {
        projectRoot: root,
        planName: plan.name,
        writer,
        expectedExecutionId: started.state.executionId,
        runtime: { kind: "host" as const },
    };
    const complete = (expectedPlanRevision?: string) =>
        finalizePlanImplementation({
            expectedPlanRevision,
            executionReport: "Updated source.txt.",
            executionContext: {
                project,
                writer,
                executionId: started.state.executionId,
                triageMeta: planTriage(plan),
            },
        });
    return { root, git, project, plans, plan, workspace, args, complete };
}

async function gitValidationFixture(
    t: TestContext,
    body?: string,
    implementation = "after\n",
    settings?: PlanSettings,
) {
    const fixture = await gitExecutionFixture(t, body, undefined, settings);
    const {
        workspace,
        git,
        plans,
        args: { writer },
    } = fixture;
    await writeFile(join(workspace.path, "source.txt"), implementation);
    git(workspace.path, "commit", "-qam", "Implementation");
    await plans.advance(writer, { type: "implement", commit: git(workspace.path, "rev-parse", "HEAD") });
    return fixture;
}

test("CORE-VAL-8: validation resumes a saved CI repair when the target branch exists only on its remote", async (t) => {
    const { root, git, plans, plan, workspace, args } = await gitValidationFixture(t);
    const remote = await mkdtemp(join(tmpdir(), "runwield-validation-remote-"));
    t.after(() => rm(remote, { recursive: true, force: true }));
    git(remote, "init", "-q", "--bare");
    git(root, "remote", "add", "origin", relative(root, remote));
    git(root, "push", "-qu", "origin", "main");
    await workflowValidationCommand.save(root, "grep -qx fixed source.txt");
    const repair = request(await runValidationAttempt(args), "repair");
    const head = git(workspace.path, "rev-parse", "HEAD");
    git(root, "branch", "-m", "main", "primary");
    git(root, "commit", "--allow-empty", "-qm", "Advance the remote target after the last fetch");
    git(root, "push", "-q", remote, "HEAD:refs/heads/main");

    assert.deepEqual(request(await runValidationAttempt(args), "repair").identity, repair.identity);
    assert.equal(git(root, "rev-parse", "main@{upstream}"), git(remote, "rev-parse", "refs/heads/main"));
    assert.equal((await plans.get(plan.id)).state.status, "implemented");
    assert.equal(git(workspace.path, "rev-parse", "HEAD"), head);
});

test("CORE-VAL-8: validation pauses with a stale tracking ref and resumes after the target is restored", async (t) => {
    const { root, git, plans, plan, workspace, args } = await gitValidationFixture(t);
    await workflowValidationCommand.save(root, "grep -qx fixed source.txt");
    const repair = request(await runValidationAttempt(args), "repair");
    const head = git(workspace.path, "rev-parse", "HEAD");
    git(root, "remote", "add", "origin", root);
    git(root, "update-ref", "refs/remotes/origin/main", "refs/heads/main");
    git(root, "branch", "-m", "main", "primary");

    const paused = await runValidationAttempt(args);
    assert.equal(paused.kind, "paused");
    assert.match(paused.reason ?? "", /Review target is unavailable: refs\/heads\/main\. Restore the recorded target/);
    assert.equal(git(root, "branch", "--list", "main"), "");
    assert.equal((await plans.get(plan.id)).state.status, "implemented");
    assert.equal(git(workspace.path, "rev-parse", "HEAD"), head);

    git(root, "branch", "main", "refs/remotes/origin/main");
    assert.deepEqual(request(await runValidationAttempt(args), "repair").identity, repair.identity);
});

test("CORE-VAL-8: validation refuses to restore a target that lost the recorded base", async (t) => {
    const { root, git, plans, plan, args } = await gitValidationFixture(t);
    const remote = await mkdtemp(join(tmpdir(), "runwield-rewritten-remote-"));
    t.after(() => rm(remote, { recursive: true, force: true }));
    git(remote, "init", "-q", "--bare");
    git(root, "remote", "add", "origin", remote);
    const rewritten = git(root, "commit-tree", "HEAD^{tree}", "-m", "Replacement history");
    git(root, "push", "-q", "origin", `${rewritten}:refs/heads/main`);
    git(root, "branch", "-m", "main", "primary");
    await workflowValidationCommand.save(root, "true");

    const paused = await runValidationAttempt(args);
    assert.equal(paused.kind, "paused");
    assert.match(paused.reason ?? "", /Review target is unavailable: refs\/heads\/main/);
    assert.equal(git(root, "branch", "--list", "main"), "");
    const saved = await plans.get(plan.id);
    assert.equal(saved.state.status, "implemented");
    assert.equal(saved.state.validation.status, "pending");
});

test("CORE-VAL-6: publication and archive preserve matching Plan and Delivery Report counts", async (t) => {
    const { root, git, project, plans, plan, workspace, args } = await gitValidationFixture(t);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    setExactProjectCustomSetting("codereview", "ask", root);
    await workflowValidationCommand.save(root, "grep -qx fixed source.txt");
    const repair = request(await runValidationAttempt(args), "repair");
    await writeFile(join(workspace.path, "source.txt"), "fixed\n");
    git(workspace.path, "commit", "-qam", "Fix implementation");
    const reviewer = request(
        await runValidationAttempt({
            ...args,
            hostResume: { kind: "task_completed", identity: repair.identity, report: "Fixed the implementation." },
        }),
        "reviewer",
    );
    const offer = request(
        await runValidationAttempt({
            ...args,
            hostResume: {
                kind: "reviewer",
                identity: reviewer.identity,
                outcome: { approved: true },
                coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
            },
        }),
        "decision",
    );
    const result = await runValidationAttempt({
        ...args,
        hostResume: { kind: "decision", identity: offer.identity, answer: { outcome: "selected", value: "skip" } },
    });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    const json = await plans.deliveryReport(plan.id);
    assert.ok(json, "Confirmed delivery did not save a report.");
    const report = parseDeliveryReport(json);
    const row = (label: string) => report.rows.find((entry) => entry.label === label);
    assert.equal(row("Mechanical tests / CI")?.outcome, "Passed");
    assert.match(row("Mechanical tests / CI")?.detail ?? "", /2 \/ 1 recorded runs \/ repair cycles started\./);
    const logDirectory = join(project.path, "validation-logs");
    const logs = await readdir(logDirectory);
    assert.equal(logs.length, 2);
    for (const log of logs) assert.ok(row("Mechanical tests / CI")?.detail.includes(join(logDirectory, log)));
    assert.equal(row("AI Code Review")?.outcome, "Passed");
    assert.equal(row("Code Review")?.outcome, "Skipped");
    assert.equal(row("Work Record")?.outcome, "Disabled");
    assert.equal(report.deliveredCommit, git(root, "rev-parse", "main"));
    const verified = await plans.get(plan.id);
    assert.equal(verified.validationCheckpoint, undefined);
    assert.deepEqual(report.validationCounts, verified.validationCounts);
    assert.match(row("AI Code Review")?.detail ?? "", /1 full, 0 short; 0 AI repairs started/);
    assert.match(
        row("AI review rounds")?.detail ?? "",
        /#1 full: 0 findings \(0 new, 0 still failing, 0 reopened\), 0 recurring/,
    );
    await plans.unlock(args.writer);
    await plans.archive(plan.id);
    assert.deepEqual((await openPlanStore(project).plans.get(plan.id)).validationCounts, verified.validationCounts);
    await plans.restore(plan.id);
    assert.deepEqual((await plans.get(plan.id)).validationCounts, verified.validationCounts);
    assert.equal(await plans.deliveryReport(plan.id), json);
});

test("CORE-REV-9: validation and review recover when local target diverges from the recorded upstream base", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-validation-diverged-"));
    const remote = await mkdtemp(join(tmpdir(), "runwield-validation-diverged-remote-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    t.after(() => rm(remote, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Validation test");
    await writeFile(join(root, "source.txt"), "before\n");
    await writeFile(join(root, ".gitignore"), ".ci-cache/\n.wld/\n");
    git(root, "add", "source.txt", ".gitignore");
    git(root, "commit", "-qm", "Base");
    git(remote, "init", "-q", "--bare");
    git(root, "remote", "add", "origin", remote);
    git(root, "push", "-qu", "origin", "main");

    // Advance origin/main ahead of local main so execution starts at targetCommit (B) while local main stays at A.
    git(root, "checkout", "-q", "--detach", "HEAD");
    await writeFile(join(root, "upstream.txt"), "Upstream only\n");
    git(root, "add", "upstream.txt");
    git(root, "commit", "-qm", "Upstream base");
    const targetCommit = git(root, "rev-parse", "HEAD");
    git(root, "push", "-q", "origin", "HEAD:refs/heads/main");
    git(root, "fetch", "-q", "origin");
    git(root, "switch", "-q", "main");

    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "diverged-target", body: "# Plan\n\nUpdate source.txt." });
    const writer = await plans.lock(plan.id, "test");
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    const workspace = await projectGit.prepareWorktree(project, plan.id, "main", targetCommit);
    await plans.start(writer, planRevision(approved), {
        mode: "worktree",
        baseBranch: "main",
        baseCommit: git(workspace.path, "rev-parse", "HEAD"),
        baselineTree: git(workspace.path, "rev-parse", "HEAD^{tree}"),
        targetCommit,
    });
    await writeFile(join(workspace.path, "source.txt"), "after\n");
    git(workspace.path, "commit", "-qam", "Implementation");
    const implemented = await plans.advance(writer, {
        type: "implement",
        commit: git(workspace.path, "rev-parse", "HEAD"),
    });
    setExactProjectCustomSetting("codereview", "none", root);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    await workflowValidationCommand.save(root, "grep -qx fixed source.txt");
    const args = {
        projectRoot: root,
        planName: plan.name,
        writer,
        expectedExecutionId: implemented.state.executionId,
        runtime: { kind: "host" as const },
    };

    const repair = request(await runValidationAttempt(args), "repair");

    // Diverge local main from targetCommit while validation repair runs.
    await writeFile(join(root, "local.txt"), "Local only\n");
    git(root, "add", "local.txt");
    git(root, "commit", "-qm", "Local commit during repair");
    const localMain = git(root, "rev-parse", "HEAD");

    await writeFile(join(workspace.path, "source.txt"), "fixed\n");
    git(workspace.path, "commit", "-qam", "Fix implementation");
    const reviewer = request(
        await runValidationAttempt({
            ...args,
            hostResume: { kind: "task_completed", identity: repair.identity, report: "Fixed the implementation." },
        }),
        "reviewer",
    );
    assert.ok(reviewer.fullDiff.includes("+fixed"), "Reviewer diff did not include the branch fix.");
    assert.equal(reviewer.fullDiff.includes("Upstream only"), false);
    assert.equal(reviewer.fullDiff.includes("Local only"), false);

    const result = await runValidationAttempt({
        ...args,
        hostResume: {
            kind: "reviewer",
            identity: reviewer.identity,
            outcome: { approved: true },
            coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
        },
    });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(git(root, "rev-parse", "main"), localMain);
    assert.equal(git(remote, "show", "refs/heads/main:source.txt"), "fixed");
    assert.equal(git(remote, "show", "refs/heads/main:upstream.txt"), "Upstream only");
});

test("CORE-VAL-1 and CORE-VAL-3: publication reports fresh per-test results and a missing tag after resume", async (t) => {
    const { root, git, plans, plan, workspace, args } = await gitValidationFixture(
        t,
        `# Plan

## Verification Plan
### Scenarios
- **CORE-VAL-1** Report a passing test.
- **CORE-VAL-3** Report the missing tag.
`,
    );
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    await workflowValidationCommand.save(
        workspace.path,
        `mkdir -p .ci-cache && printf '<testsuite><testcase name="CORE-VAL-1: %s" /><testcase name="CORE-VAL-1: deferred"><skipped /></testcase></testsuite>\\n' "$(cat source.txt)" > .ci-cache/results.xml`,
        "exact-project",
    );
    setExactProjectCustomSetting("test_results_path", ".ci-cache/results.xml", workspace.path);
    setExactProjectCustomSetting("test_results_path", "missing.xml", root);
    const paused = await runValidationAttempt({ ...args, singleStep: true });
    assert.equal(paused.continueValidation, true);
    await rm(join(workspace.path, ".ci-cache", "results.xml"));
    const reviewer = request(await runValidationAttempt(args), "reviewer");
    assert.match(reviewer.prompt, /^## Scenario evidence$/m);
    assert.match(
        reviewer.prompt,
        /CORE-VAL-1: test passed.*"name":"CORE-VAL-1: after","className":"","status":"passed"/,
    );
    assert.match(reviewer.prompt, /"name":"CORE-VAL-1: deferred","className":"","status":"skipped"/);
    assert.match(reviewer.prompt, /CORE-VAL-3: no tagged test/);
    const repair = request(
        await runValidationAttempt({
            ...args,
            hostResume: {
                kind: "reviewer",
                identity: reviewer.identity,
                outcome: { approved: false, findings: [{ title: "Update the test name in the result." }] },
                coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
            },
        }),
        "repair",
    );
    await writeFile(join(workspace.path, "source.txt"), "named test\n");
    git(workspace.path, "commit", "-qam", "Repair scenario test name");
    const recheck = request(
        await runValidationAttempt({
            ...args,
            hostResume: { kind: "task_completed", identity: repair.identity, report: "Updated the test name." },
        }),
        "reviewer",
    );
    assert.match(recheck.prompt, /CORE-VAL-1: test passed.*CORE-VAL-1: named test/);
    assert.doesNotMatch(recheck.prompt, /CORE-VAL-1: after/);
    const result = await runValidationAttempt({
        ...args,
        hostResume: {
            kind: "reviewer",
            identity: recheck.identity,
            outcome: {
                approved: true,
                findings: [{ id: "R1-1", title: "Update the test name in the result.", status: "fix_confirmed" }],
            },
            coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(recheck.fullDiff) }],
        },
    });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    const saved = await plans.get(plan.id);
    assert.equal(saved.state.publication.status, "published");
    const json = await plans.deliveryReport(plan.id);
    assert.ok(json);
    const report = parseDeliveryReport(json);
    assert.equal(report.validationCounts?.ciRuns, 2);
    assert.equal(report.validationCounts?.aiRepairs, 1);
    assert.equal(
        report.rows.find(({ label }) => label === "Scenarios")?.outcome,
        "2 claimed: 1 test passed, 1 no tagged test",
    );
    assert.deepEqual(report.scenarios, [
        {
            id: "CORE-VAL-1",
            sources: [plan.name],
            result: "test passed",
            matches: [
                { name: "CORE-VAL-1: named test", className: "", status: "passed" },
                { name: "CORE-VAL-1: deferred", className: "", status: "skipped" },
            ],
        },
        { id: "CORE-VAL-3", sources: [plan.name], result: "no tagged test", matches: [] },
    ]);
});

test("CORE-VAL-2: without a results setting in the execution checkout, a tracked tag only proves suite pass", async (t) => {
    const { root, plans, plan, workspace, args } = await gitValidationFixture(
        t,
        "# Plan\n\n## Verification Plan\n### Scenarios\n- **CORE-VAL-2** Report the suite pass.",
        "test('CORE-VAL-2: tagged test');\n",
    );
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    await workflowValidationCommand.save(
        workspace.path,
        `mkdir -p .ci-cache && printf '%s\\n' \
'<testsuite><testcase name="CORE-VAL-2: named test" /></testsuite>' > .ci-cache/results.xml`,
        "exact-project",
    );
    setExactProjectCustomSetting("test_results_path", ".ci-cache/results.xml", root);
    const reviewer = request(await runValidationAttempt(args), "reviewer");
    const result = await runValidationAttempt({
        ...args,
        hostResume: {
            kind: "reviewer",
            identity: reviewer.identity,
            outcome: { approved: true },
            coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
        },
    });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    const json = await plans.deliveryReport(plan.id);
    assert.ok(json);
    assert.deepEqual(parseDeliveryReport(json).scenarios, [
        { id: "CORE-VAL-2", sources: [plan.name], result: "tagged; suite passed", matches: ["source.txt"] },
    ]);
});

test("resuming just after CI preserves the first run in the report", async (t) => {
    const { project, store, plan, ref, writer } = await fixture(t, "test -f ci-input.txt");
    const ciInput = join(project.root, "ci-input.txt");
    await writeFile(ciInput, "Only available to the first run.\n");
    await workflowExecutionPreferences.update(project.root, "project", {
        key: "autoGenerateWorkRecords",
        enabled: false,
    });
    setExactProjectCustomSetting("codereview", "none", project.root);
    const paused = await runValidationAttempt({ ...ref, writer, runtime: { kind: "host" }, singleStep: true });
    assert.equal(paused.continueValidation, true);
    const logDirectory = join(project.path, "validation-logs");
    const [firstLog] = await readdir(logDirectory);
    assert.ok(firstLog);
    await rm(ciInput);
    await store.plans.unlock(writer);
    const resumedStore = openPlanStore(project);
    const nextWriter = await resumedStore.plans.lock(plan.id, "resumed");
    const resume = (hostResume?: ValidationHostResume) =>
        runValidationAttempt({ ...ref, writer: nextWriter, runtime: { kind: "host" }, hostResume });
    const review = request(await resume(), "reviewer");
    assert.doesNotMatch(review.prompt, /^## Scenario evidence$/m);
    const result = await resume({
        kind: "reviewer",
        identity: review.identity,
        outcome: { approved: true },
        coverage: [],
    });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    const json = await resumedStore.plans.deliveryReport(plan.id);
    assert.ok(json);
    const report = parseDeliveryReport(json);
    assert.ok(!report.rows.some(({ label }) => label === "Scenarios"));
    assert.equal(report.scenarios, undefined);
    const ci = report.rows.find(({ label }) => label === "Mechanical tests / CI");
    assert.equal(ci?.outcome, "Passed");
    assert.match(ci?.detail ?? "", /1 \/ 0 recorded runs \/ repair cycles started\./);
    assert.ok(ci?.detail.includes(join(logDirectory, firstLog)));
});

test("the report shows when Code Review takes over from AI review", async (t) => {
    const { root, store, plan, advance } = await fixture(t, "true");
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    let next = await advance();
    for (let round = 1; round <= 3; round++) {
        const review = request(next, "reviewer");
        const repair = request(
            await advance({
                kind: "reviewer",
                identity: review.identity,
                coverage: [],
                outcome: {
                    approved: false,
                    findings: [
                        {
                            title: "The requested content is missing",
                            ...(round > 1 && {
                                id: "R1-1",
                                status: "fix_rejected" as const,
                                rejectionReason: "Content is still missing.",
                            }),
                        },
                    ],
                },
            }),
            "repair",
        );
        next = await advance({ kind: "task_completed", identity: repair.identity, report: "Updated the content." });
    }
    const limit = request(next, "decision");
    assert.equal(limit.identity.key, "semantic_limit");
    const human = request(
        await advance({
            kind: "decision",
            identity: limit.identity,
            answer: { outcome: "selected", value: "code_review" },
        }),
        "decision",
    );
    const result = await advance({ kind: "decision", identity: human.identity, answer: { outcome: "approved" } });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    const json = await store.plans.deliveryReport(plan.id);
    assert.ok(json);
    const report = parseDeliveryReport(json);
    const review = report.rows.find(({ label }) => label === "AI Code Review");
    assert.equal(review?.outcome, "Handed to user");
    assert.deepEqual(report.validationCounts, (await store.plans.get(plan.id)).validationCounts);
    assert.match(review.detail, /3 full, 0 short; 3 AI repairs started/);
    assert.match(review.detail, /3 findings \(1 new, 2 still failing, 0 reopened\), 2 recurring/);
});

test("CORE-VAL-6: a report storage failure leaves confirmed delivery and counts intact", async (t) => {
    const { root, project, plans, plan, args, git } = await gitValidationFixture(t);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    await workflowValidationCommand.save(root, "true");
    const review = request(await runValidationAttempt(args), "reviewer");
    await writeFile(join(project.path, "plans", plan.name, "attachments"), "Block report attachment storage.");
    const result = await runValidationAttempt({
        ...args,
        hostResume: {
            kind: "reviewer",
            identity: review.identity,
            outcome: { approved: true },
            coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(review.fullDiff) }],
        },
    });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(result.reason, "Delivery Report unavailable.");
    assert.equal((await plans.get(plan.id)).state.status, "verified");
    assert.equal(await plans.deliveryReport(plan.id), undefined);
    const saved = await plans.get(plan.id);
    assert.equal(saved.validationCheckpoint, undefined);
    assert.equal(saved.validationCounts?.ciRuns, 1);
    assert.equal(saved.validationCounts?.fullReviews, 1);
    assert.equal(git(root, "show", "main:source.txt"), "after");
});

test("CORE-VAL-24: Git validation rejects incomplete reviews and restarts after execution changes", async (t) => {
    const { root, git, project, plans, plan, workspace, args } = await gitValidationFixture(t);
    await workflowValidationCommand.save(root, "grep -qxE 'after|edited after review' source.txt");
    const reviewer = request(await runValidationAttempt(args), "reviewer");
    const approval = { kind: "reviewer" as const, identity: reviewer.identity, outcome: { approved: true } };
    const rejected = await runValidationAttempt({ ...args, hostResume: { ...approval, coverage: [] } });
    assert.equal(rejected.kind, "failed");
    const span = (end: number) => ({ scope: "full" as const, path: "source.txt", start: 0, end });
    const partial = await runValidationAttempt({
        ...args,
        hostResume: { ...approval, coverage: [span(1)] },
    });
    assert.equal(partial.kind, "failed");
    assert.match(partial.reason ?? "", /unread bytes/);
    assert.equal((await plans.get(plan.id)).state.publication.status, "pending");

    const reviewedTree = git(workspace.path, "rev-parse", "HEAD^{tree}");
    git(workspace.path, "commit", "--allow-empty", "-qm", "Change execution history");
    assert.equal(git(workspace.path, "rev-parse", "HEAD^{tree}"), reviewedTree);
    const outdated = await runValidationAttempt({
        ...args,
        hostResume: { ...approval, coverage: [span(Buffer.byteLength(reviewer.fullDiff))] },
    });
    assert.equal((await plans.get(plan.id)).state.publication.status, "pending");
    const afterCommit = request(outdated, "reviewer");
    assert.equal(afterCommit.fullDiff, reviewer.fullDiff);
    assert.notEqual(afterCommit.identity.generation, reviewer.identity.generation);

    await writeFile(join(workspace.path, "source.txt"), "edited after review\n");
    const stale = await runValidationAttempt({
        ...args,
        hostResume: {
            ...approval,
            identity: afterCommit.identity,
            coverage: [span(Buffer.byteLength(afterCommit.fullDiff))],
        },
    });
    assert.equal((await plans.get(plan.id)).state.publication.status, "pending");
    const updated = request(stale, "reviewer");
    assert.notEqual(updated.identity.generation, afterCommit.identity.generation);
    const signal = stopAfterRecorderRequest(join(project.path, "plans", plan.name, plan.id + ".json"));
    const firstRecorderWait = await runValidationAttempt({
        ...args,
        runtime: { kind: "host", signal },
        hostResume: {
            ...approval,
            identity: updated.identity,
            coverage: [span(Buffer.byteLength(updated.fullDiff))],
        },
    }).catch((error: Error) => {
        if (!(error instanceof ValidationHostShutdown)) throw error;
        return undefined;
    });
    const savedRequest = await readValidationHostRequest(args);
    assert.equal(savedRequest?.kind, "recorder");
    const recorder = request(await runValidationAttempt(args), "recorder");
    assert.deepEqual(recorder, savedRequest);
    if (firstRecorderWait) assert.deepEqual(request(firstRecorderWait, "recorder"), recorder);
    assert.match(recorder.prompt, /Published commit/);
    assert.equal(git(root, "show", "main:source.txt"), "edited after review");
    assert.equal((await plans.get(plan.id)).state.status, "verified");
});

test("CORE-REV-11: host reviewer resume rejects merge coverage that misses the conflict resolution", async (t) => {
    const root = await inheritedReviewFixture.checkout();
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "merge-review", body: "# Plan\n\nMerge main and resolve conflicts." });
    const writer = await plans.lock(plan.id, "test");
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    const workspace = await projectGit.prepareWorktree(project, plan.id, "feature-base");
    const base = inheritedReviewComparison.baseRef;
    await plans.start(writer, planRevision(approved), {
        mode: "worktree",
        baseBranch: "feature-base",
        baseCommit: await git(root, ["rev-parse", base]),
        baselineTree: await git(root, ["rev-parse", `${base}^{tree}`]),
    });
    await git(workspace.path, ["merge", "--ff-only", "feature"]);
    await writeFile(join(workspace.path, "main-only.ts"), await readFile(join(root, "main-only.ts")));
    const implemented = await plans.advance(writer, {
        type: "implement",
        commit: await git(workspace.path, ["rev-parse", "HEAD"]),
    });
    await workflowValidationCommand.save(root, "true");
    const args = {
        projectRoot: root,
        planName: plan.name,
        writer,
        expectedExecutionId: implemented.state.executionId,
        runtime: { kind: "host" as const },
    };
    const review = request(await runValidationAttempt(args), "reviewer");
    assert.deepEqual(
        review.inherited.map(({ path }) => path),
        [inheritedReviewRename.path, inheritedReviewPath],
    );
    const read = createReviewDiffReader({ full: review.fullDiff, inherited: review.inherited });
    const span = (path: string) => {
        const { coverage } = read({ command: "show", path });
        assert.ok(coverage, `Expected read coverage for ${path}`);
        return coverage;
    };
    const preflight = (paths: string[]) =>
        preflightValidationHostResponse({
            ...args,
            hostResume: {
                kind: "reviewer",
                identity: review.identity,
                outcome: { approved: true },
                coverage: paths.map(span),
            },
        });
    await assert.rejects(preflight(["feature.ts", "main-only.ts"]), /shared\.ts \(full\), unread bytes.*review_diff/);
    await preflight(requiredReviewPaths);
    await preflight([...requiredReviewPaths, inheritedReviewPath]);

    // The tracking ref takes precedence over local main. Moving it changes the required reads, not the patch or the round.
    const tracking = inheritedReviewComparison.landedRef;
    await git(root, ["update-ref", tracking, base]);
    const moved = await readValidationHostRequest(args);
    assert.equal(moved?.kind, "reviewer");
    assert.deepEqual(moved.identity, review.identity);
    assert.ok(moved.fullDiff === review.fullDiff, "The full patch changed with the tracking ref");
    assert.deepEqual(moved.inherited, []);
    await assert.rejects(preflight(requiredReviewPaths), /snapshots\/big\.snap \(full\), unread bytes/);

    await git(root, ["update-ref", "-d", tracking]);
    await preflight(requiredReviewPaths); // Local main supplies the proof when the tracking ref is absent.
});

test("CORE-PUB-23: source sealing publishes hook edits without another validation round", async (t) => {
    const { root, git, plans, plan, workspace, args } = await gitValidationFixture(t);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    setExactProjectCustomSetting("codereview", "always", root);
    const gitDir = git(workspace.path, "rev-parse", "--absolute-git-dir");
    await workflowValidationCommand.save(root, 'cat source.txt >> "$(git rev-parse --absolute-git-dir)/checked"');
    const hooks = join(root, ".git", "hooks");
    git(root, "config", "core.hooksPath", hooks);
    await writeFile(
        join(hooks, "pre-commit"),
        "#!/bin/sh\nset -e\nprintf 'formatted\\n' > source.txt\ngit add source.txt\n",
        {
            mode: 0o755,
        },
    );
    await writeFile(join(workspace.path, "source.txt"), "unformatted\n");
    const first = request(await runValidationAttempt(args), "reviewer");
    const expectedTree = readValidationCheckpoint(await plans.get(plan.id))?.tree;
    const approve = (review: typeof first) =>
        runValidationAttempt({
            ...args,
            hostResume: {
                kind: "reviewer",
                identity: review.identity,
                outcome: { approved: true },
                coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(review.fullDiff) }],
            },
        });
    const approveCodeReview = async (review: typeof first) => {
        const decision = request(await approve(review), "decision");
        assert.equal(decision.interaction.type, "code_review");
        return runValidationAttempt({
            ...args,
            hostResume: { kind: "decision", identity: decision.identity, answer: { outcome: "approved" } },
        });
    };
    assert.match(first.fullDiff, /\+unformatted/);
    const published = await approveCodeReview(first);
    assert.equal(published.kind, "verified", published.reason ?? "Expected verified delivery.");
    const saved = await plans.get(plan.id);
    assert.equal(saved.validationCounts?.ciRuns, 1);
    assert.equal(saved.validationCounts?.fullReviews, 1);
    assert.equal(readFileSync(join(gitDir, "checked"), "utf8"), "unformatted\n");
    const delivery = saved.state.publication;
    assert.ok(delivery.status === "published");
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.deepEqual(delivery.hookAdjustments, [
        {
            site: "source_seal",
            files: ["source.txt"],
            expectedTree,
            committedTree: git(root, "rev-parse", `${delivery.commit}^{tree}`),
        },
    ]);
});

function publicationHooks(root: string, git: (cwd: string, ...args: string[]) => string) {
    const hooks = join(root, ".git", "hooks");
    git(root, "config", "core.hooksPath", hooks);
    return (name: string, body: string) =>
        writeFile(join(hooks, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
}

test("CORE-VAL-23: a rejected implementation checkpoint preserves the attempt and hook output", async (t) => {
    const { root, git, workspace, plans, plan, complete } = await gitExecutionFixture(t);
    await publicationHooks(root, git)("pre-commit", "echo 'fix source.txt' >&2; exit 1");
    await writeFile(join(workspace.path, "source.txt"), "rejected\n");
    const head = git(workspace.path, "rev-parse", "HEAD");
    const outcome = await complete();
    assert.match(JSON.stringify(outcome), /fix source\.txt/);
    assert.equal(git(workspace.path, "rev-parse", "HEAD"), head);
    const saved = await plans.get(plan.id);
    assert.equal(saved.state.status, "in_progress");
    assert.equal(readValidationCheckpoint(saved)?.step, "checkpoint");
    assert.equal(readValidationCheckpoint(saved)?.nextPhase, "mechanical");
});

for (const restage of [true, false]) {
    test(`implementation checkpoint hook adjustment reaches a fast-forward publication receipt (${restage ? "re-staged" : "unstaged"})`, async (t) => {
        const { root, git, workspace, plans, plan, args, complete } = await gitExecutionFixture(t);
        await workflowExecutionPreferences.update(root, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: true });
        await workflowValidationCommand.save(root, "grep -qx formatted source.txt");
        const counter = join(root, ".git", "hook-count");
        await publicationHooks(root, git)(
            "pre-commit",
            `echo run >> '${counter}'; printf 'formatted\\n' > source.txt${restage ? "; git add source.txt" : ""}`,
        );
        await writeFile(join(workspace.path, "source.txt"), "unformatted\n");
        git(workspace.path, "add", "source.txt");
        const expectedTree = git(workspace.path, "write-tree");
        const implementation = await complete();
        assert.ok(implementation.implementationCommit);
        const adjustment = {
            site: "implementation_checkpoint",
            files: ["source.txt"],
            expectedTree,
            committedTree: git(workspace.path, "rev-parse", "HEAD^{tree}"),
        };
        assert.deepEqual(implementation.adjustment, adjustment);
        assert.deepEqual(await complete(), implementation);
        assert.equal(git(workspace.path, "rev-parse", "HEAD"), implementation.implementationCommit);
        const reviewer = request(await runValidationAttempt(args), "reviewer");
        const recorder = request(
            await runValidationAttempt({ ...args, hostResume: verdict(reviewer, { approved: true }) }),
            "recorder",
        );
        assert.match(recorder.prompt, new RegExp(`source\\.txt[^\n]*${expectedTree}[^\n]*${adjustment.committedTree}`));
        const saved = await plans.get(plan.id);
        assert.equal(saved.validationCounts?.ciRuns, 1);
        assert.equal(saved.validationCounts?.fullReviews, 1);
        assert.equal(git(root, "show", "main:source.txt"), "formatted");
        assert.equal(git(root, "rev-parse", "main"), implementation.implementationCommit);
        assert.equal(await readFile(counter, "utf8"), "run\n");
        assert.ok(saved.state.publication.status === "published");
        assert.deepEqual(saved.state.publication.hookAdjustments, [adjustment]);
    });
}

test("implementation checkpoint resumes an interrupted fold without running the hook twice", async (t) => {
    const { root, git, workspace, plans, plan, complete } = await gitExecutionFixture(t);
    const install = publicationHooks(root, git);
    const counter = join(root, ".git", "hook-count");
    await install("pre-commit", `echo run >> '${counter}'; printf 'formatted\\n' > source.txt`);
    await install(
        "reference-transaction",
        `
        [ "$1" = prepared ] || exit 0
        while read -r old new ref; do
            if [ "$(git show "$new:source.txt" 2>/dev/null || true)" = formatted ]; then
                echo 'interrupted fold' >&2
                exit 1
            fi
        done`,
    );
    await writeFile(join(workspace.path, "source.txt"), "unformatted\n");
    const issuedRevision = planRevision(await plans.get(plan.id));
    await assert.rejects(complete(issuedRevision), /interrupted fold/);
    const saved = await plans.get(plan.id);
    const checkpoint = readValidationCheckpoint(saved);
    assert.equal(saved.state.status, "in_progress");
    assert.equal(checkpoint?.step, "checkpoint");
    assert.equal(checkpoint?.nextPhase, "mechanical");
    assert.equal(checkpoint?.implementationCheckpoint?.fold?.commit, git(workspace.path, "rev-parse", "HEAD"));
    await install("reference-transaction", "exit 0");
    const resumed = await complete(issuedRevision);
    assert.equal(resumed.adjustment?.committedTree, git(workspace.path, "rev-parse", "HEAD^{tree}"));
    assert.equal(git(workspace.path, "show", "HEAD:source.txt"), "formatted");
    assert.equal(await readFile(counter, "utf8"), "run\n");
    assert.equal(readValidationCheckpoint(await plans.get(plan.id))?.implementationCheckpoint, undefined);
});

test("CORE-VAL-23: pending repair does not rerun hooks and drift re-enters the checkpoint before CI", async (t) => {
    const { root, git, workspace, plans, plan, args, complete } = await gitExecutionFixture(t);
    const counter = join(root, ".git", "hook-count");
    await publicationHooks(root, git)(
        "pre-commit",
        `echo run >> '${counter}'; grep -qx fixed source.txt || { echo 'fix source.txt' >&2; exit 1; }`,
    );
    await workflowValidationCommand.save(root, 'test "$(git show HEAD:source.txt)" = fixed');
    await writeFile(join(workspace.path, "source.txt"), "rejected\n");
    assert.ok((await complete()).hookRejected);
    let result = await runValidationAttempt(args);
    for (let index = 0; index < CI_REPAIR_CYCLES; index++) {
        const repair = request(result, "repair");
        const before = await plans.get(plan.id);
        const runs = await readFile(counter, "utf8");
        assert.match((await complete()).hookRejected?.output ?? "", /fix source/);
        assert.equal(await readFile(counter, "utf8"), runs);
        assert.deepEqual((await plans.get(plan.id)).validationCounts, before.validationCounts);
        result = await runValidationAttempt({
            ...args,
            hostResume: { kind: "task_completed", identity: repair.identity, report: "Retry." },
        });
    }
    assert.equal(request(result, "decision").identity.key, "ci_limit");
    const exhausted = await plans.get(plan.id);
    assert.equal(exhausted.state.status, "in_progress");
    assert.equal(exhausted.validationCounts?.ciRepairs, CI_REPAIR_CYCLES);
    assert.equal(exhausted.validationCounts?.ciRuns, 0);
    assert.ok((await complete()).hookRejected);
    assert.equal(await readFile(counter, "utf8"), "run\n".repeat(CI_REPAIR_CYCLES + 1));
    await writeFile(join(workspace.path, "source.txt"), "fixed\n");
    request(await runValidationAttempt(args), "reviewer");
    const checked = await plans.get(plan.id);
    assert.equal(checked.state.status, "implemented");
    assert.equal(checked.validationCounts?.ciRuns, 1);
    assert.equal(git(workspace.path, "show", "HEAD:source.txt"), "fixed");
});

test("publication Git errors report a pause without asking users to repair a hook", () => {
    for (const stage of ["candidate_checkpoint", "candidate_sealing"] as const) {
        const message = buildValidationUserMessage({ kind: "publication_blocked", stage, planName: "Example" });
        assert.match(message, /Example.*Git error/);
        assert.doesNotMatch(message, /fix|retry|hook/i);
    }
    assert.doesNotMatch(
        readFileSync(new URL("../session-runtime/active-agent-handler.ts", import.meta.url), "utf8"),
        /Workflow halted before validation because the implementation checkpoint failed/,
    );
});

async function conflictRepairWithHook(t: TestContext, hook: string, sourceHook?: string, bare?: string) {
    const fixture = await gitValidationFixture(t);
    const { root, git, plans, plan, workspace, args } = fixture;
    setExactProjectCustomSetting("codereview", "always", root);
    await workflowExecutionPreferences.update(root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    await workflowValidationCommand.save(root, "true");
    await writeFile(join(root, "source.txt"), "landing\n");
    git(root, "commit", "-qam", "Advance landing");
    const target = git(root, "rev-parse", "HEAD");
    if (bare) {
        await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
        git(root, "clone", "--bare", ".", bare);
        git(root, "remote", "add", "origin", bare);
        git(root, "fetch", "origin");
        git(root, "branch", "--set-upstream-to=origin/main", "main");
    }
    const install = publicationHooks(root, git);
    setExactProjectCustomSetting("worktree_setup_command", "true", root);
    if (sourceHook) {
        await writeFile(join(workspace.path, "source.txt"), "pending source seal\n");
        await install("pre-commit", sourceHook);
    }
    const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    const reviewer = request(await advance(), "reviewer");
    const review = request(
        await advance({
            kind: "reviewer",
            identity: reviewer.identity,
            outcome: { approved: true },
            coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
        }),
        "decision",
    );
    const repair = request(
        await advance({ kind: "decision", identity: review.identity, answer: { outcome: "approved" } }),
        "repair",
    );
    const complete = (task: typeof repair) =>
        advance({ kind: "task_completed", identity: task.identity, report: "Staged the resolution." });
    await writeFile(join(repair.cwd, "source.txt"), "resolved\n");
    git(repair.cwd, "add", "source.txt");
    const expectedTree = git(repair.cwd, "write-tree");
    const source = git(workspace.path, "rev-parse", "HEAD");
    await install("pre-commit", hook);
    const saved = () => plans.get(plan.id);
    return { ...fixture, repair, source, target, expectedTree, advance, complete, saved, install };
}

test("a re-staging hook does not block publication of a conflict repair", async (t) => {
    const { root, git, repair, source, target, expectedTree, complete, saved } = await conflictRepairWithHook(
        t,
        "printf 'formatted\\n' > source.txt\ngit add source.txt",
    );
    const before = (await saved()).validationCounts;
    assert.equal(before?.ciRuns, 1);
    assert.equal(before?.fullReviews, 1);
    const recorder = request(await complete(repair), "recorder");
    const delivered = await saved();
    assert.equal(delivered.state.status, "verified");
    assert.equal(delivered.validationCounts?.ciRuns, before.ciRuns);
    assert.equal(delivered.validationCounts?.fullReviews, before.fullReviews);
    const commit = git(root, "rev-parse", "main");
    const committedTree = git(root, "rev-parse", "main^{tree}");
    assert.equal(git(root, "show", "-s", "--format=%P", commit), `${target} ${source}`);
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.deepEqual(delivered.state.publication, {
        status: "published",
        landingBranch: "main",
        commit,
        hookAdjustments: [{ site: "repair_seal", files: ["source.txt"], expectedTree, committedTree }],
    });
    assert.match(
        recorder.prompt,
        new RegExp(`Published commit .*\\n[^\\n]*source\\.txt[^\\n]*${expectedTree}[^\\n]*${committedTree}`),
    );
});

for (const rejectAgain of [false, true]) {
    test(`CORE-PUB-25: a rejected repair seal ${rejectAgain ? "shares the publication repair limit" : "gives the Engineer the hook output"}`, async (t) => {
        const { root, git, repair, source, target, expectedTree, advance, complete, saved } =
            await conflictRepairWithHook(
                t,
                `
            ${rejectAgain ? "" : "test ! -f .wld/rejected || exit 0\nmkdir -p .wld\ntouch .wld/rejected"}
            printf 'formatter stdout\\n'
            printf 'lint failed on source.txt\\n' >&2
            printf 'hook touched the staged file\\n' > source.txt
            git add source.txt
            exit 1
        `,
            );
        const retry = request(await complete(repair), "repair");
        assert.equal(retry.cwd, repair.cwd);
        assert.notEqual(retry.repairGeneration, repair.repairGeneration);
        assert.match(retry.prompt, /formatter stdout/);
        assert.match(retry.prompt, /lint failed on source\.txt/);
        assert.doesNotMatch(retry.prompt, /conflict|remaining resolutions/i);
        const json = (await saved()).validationCheckpoint;
        assert.ok(json);
        const checkpoint: ValidationAttemptCheckpoint = JSON.parse(json);
        assert.equal(checkpoint.publicationRepair?.unresolvedCompletions, 1);
        assert.equal(git(retry.cwd, "write-tree"), expectedTree);
        assert.equal(git(retry.cwd, "rev-parse", "HEAD"), target);
        assert.equal(git(retry.cwd, "rev-parse", "MERGE_HEAD"), source);
        await writeFile(join(retry.cwd, "source.txt"), "fixed\n");
        git(retry.cwd, "add", "source.txt");
        const result = await complete(retry);
        if (rejectAgain) {
            assert.equal(result.kind, "paused");
            assert.match(result.reason ?? "", /Two publication repairs/);
            assert.equal((await advance()).reason, result.reason);
            assert.equal(git(root, "rev-parse", "main"), target);
        } else {
            request(result, "recorder");
            assert.equal((await saved()).state.status, "verified");
            assert.equal(git(root, "show", "main:source.txt"), "fixed");
        }
    });
}

async function reviewedPublication(t: TestContext, site: "source_seal" | "staging_merge", notes?: string) {
    const fixture = notes ? await gitExecutionFixture(t, undefined, notes) : await gitValidationFixture(t);
    if (notes) {
        const { git, workspace, plans, args } = fixture;
        await writeFile(join(workspace.path, "notes.txt"), notes.replace("before", "after"));
        git(workspace.path, "commit", "-qam", "Implementation");
        await plans.advance(args.writer, { type: "implement", commit: git(workspace.path, "rev-parse", "HEAD") });
    }
    const { root, git, workspace, plan, plans, args } = fixture;
    await workflowExecutionPreferences.update(root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    setExactProjectCustomSetting("codereview", "always", root);
    setExactProjectCustomSetting("worktree_setup_command", "true", root);
    await workflowValidationCommand.save(root, "true");
    const source = git(workspace.path, "rev-parse", "HEAD");
    if (site === "source_seal") await writeFile(join(workspace.path, "source.txt"), "pending seal\n");
    else git(root, "commit", "--allow-empty", "-qm", "Advance landing without a conflict");
    const target = git(root, "rev-parse", "HEAD");
    const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    const approveCode = (decision: Extract<ValidationHostRequest, { kind: "decision" }>) => {
        assert.equal(decision.interaction.type, "code_review");
        return advance({ kind: "decision", identity: decision.identity, answer: { outcome: "approved" } });
    };
    const approve = async (review: Extract<ValidationHostRequest, { kind: "reviewer" }>) =>
        approveCode(
            request(await advance(verdict(review, { approved: true }, notes ? "notes.txt" : "source.txt")), "decision"),
        );
    const review = request(await advance(), "reviewer");
    const saved = () => plans.get(plan.id);
    return {
        ...fixture,
        source,
        target,
        advance,
        approve,
        approveCode,
        review,
        saved,
        install: publicationHooks(root, git),
    };
}

test("CORE-PUB-23: a clean staging merge runs a pre-commit-only hook", async (t) => {
    const { root, git, target, source, install, approve, review, saved } = await reviewedPublication(
        t,
        "staging_merge",
    );
    const counter = join(root, ".git", "hook-runs");
    await install(
        "pre-commit",
        `printf 'run\\n' >> '${counter}'
printf 'formatted\\n' > source.txt
git add source.txt`,
    );
    request(await approve(review), "recorder");
    assert.equal(await readFile(counter, "utf8"), "run\n");
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${target} ${source}`);
    const publication = (await saved()).state.publication;
    assert.equal(publication.status, "published");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "staging_merge", files: ["source.txt"] }],
    );
});

test("CORE-PUB-22: a clean staging merge runs pre-merge-commit and pre-commit once each", async (t) => {
    const { root, git, target, source, install, approve, review, saved } = await reviewedPublication(
        t,
        "staging_merge",
    );
    const hookNames = ["pre-merge-commit", "pre-commit"];
    for (const hook of hookNames) {
        const counter = join(root, ".git", `${hook}-runs`);
        await install(hook, `printf '1\\n' >> '${counter}'\nprintf '${hook}\\n' >> source.txt\ngit add source.txt`);
    }

    request(await approve(review), "recorder");
    assert.match(git(root, "show", "main:source.txt"), /\npre-merge-commit\npre-commit$/);
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${target} ${source}`);
    const { publication } = (await saved()).state;
    assert.equal(publication.status, "published");
    assert.deepEqual(publication.hookAdjustments, [
        {
            site: "staging_merge",
            files: ["source.txt"],
            expectedTree: git(root, "merge-tree", "--write-tree", "--no-messages", target, source),
            committedTree: git(root, "rev-parse", "main^{tree}"),
        },
    ]);
    for (const hook of hookNames) assert.equal(await readFile(join(root, ".git", `${hook}-runs`), "utf8"), "1\n");
});

test("CORE-PUB-27: overlapping setup and hook edits publish in one commit", async (t) => {
    const { root, git, review, approve, install, saved } = await reviewedPublication(
        t,
        "staging_merge",
        "before\ntwo\nthree\nfour\nfive\nsix\n",
    );
    setExactProjectCustomSetting("worktree_setup_command", "printf 'setup-edit\\n' >> notes.txt", root);
    await install(
        "pre-commit",
        "grep -qx setup-edit notes.txt && printf 'hook-edit\\n' >> notes.txt && git add notes.txt",
    );
    request(await approve(review), "recorder");
    assert.match(git(root, "show", "main:notes.txt"), /^after\n[\s\S]*\nsetup-edit\nhook-edit$/);
    const publication = (await saved()).state.publication;
    assert.equal(publication.status, "published");
    const adjustments = publication.hookAdjustments;
    assert.deepEqual(
        adjustments?.map(({ site, files }) => ({ site, files })),
        [
            { site: "setup", files: ["notes.txt"] },
            { site: "staging_merge", files: ["notes.txt"] },
        ],
    );
    assert.equal(adjustments?.[0]?.committedTree, adjustments?.[1]?.expectedTree);
});

test("CORE-PUB-29: a moved landing branch after a failed publish merges again", async (t) => {
    const { root, git, target, source, review, approve, advance, install, saved } = await reviewedPublication(
        t,
        "staging_merge",
    );
    await directDelivery(root);
    const next = git(root, "commit-tree", `${target}^{tree}`, "-p", target, "-m", "New landing tip");
    await install(
        "pre-commit",
        `if test "$(git rev-parse main)" = ${target}; then git update-ref refs/heads/main ${next} ${target}; fi`,
    );
    const first = await approve(review);
    assert.equal(first.kind, "paused", first.reason ?? "Expected publication to stop at the moved ref.");
    assert.equal(git(root, "rev-parse", "main"), next);
    const staged = readValidationCheckpoint(await saved())?.stagingMerge;
    assert.ok(staged?.commit);
    const result = await advance();
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${next} ${source}`);
});

test("CORE-PUB-27: approved setup edits are recorded in the next commit", async (t) => {
    const { root, git, approve, review, saved, install } = await reviewedPublication(t, "staging_merge");
    setExactProjectCustomSetting("worktree_setup_command", "printf 'installed.txt\\n' >> .gitignore", root);
    await install("pre-commit", "grep -qx installed.txt .gitignore || exit 1\nprintf 'formatted\\n' > source.txt");
    const result = await approve(review);
    const plan = await saved();
    const publication = plan.state.publication;
    assert.ok(publication.status === "published", JSON.stringify(result));
    assert.match(git(root, "show", "main:.gitignore"), /installed\.txt/);
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [
            { site: "setup", files: [".gitignore"] },
            { site: "staging_merge", files: ["source.txt"] },
        ],
    );
    assert.equal(publication.hookAdjustments?.[0].committedTree, publication.hookAdjustments?.[1].expectedTree);
    assert.equal(plan.validationCounts?.ciRuns, 1);
    assert.equal(plan.validationCounts?.fullReviews, 1);
});

test("CORE-PUB-27: failed staging setup gives the repair turn the command output", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    const command = "test -f setup-fixed || { echo setup-out; echo setup-err >&2; exit 7; }";
    setExactProjectCustomSetting("worktree_setup_command", command, root);
    const repair = request(await approve(review), "repair");
    assert.ok(repair.prompt.includes(command));
    assert.match(repair.prompt, /^Setup output:\nsetup-out\n+setup-err$/m);
    assert.doesNotMatch(repair.prompt, /merge conflict/i);
    await writeFile(join(repair.cwd, "setup-fixed"), "repair landed\n");
    await advance({ kind: "task_completed", identity: repair.identity, report: "Added the file needed by setup." });
    assert.equal(git(root, "show", "main:setup-fixed"), "repair landed");
    const plan = await saved();
    assert.ok(plan.state.publication.status === "published");
    assert.deepEqual(
        plan.state.publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "setup", files: ["setup-fixed"] }],
    );
    assert.equal(plan.validationCounts?.ciRuns, 1);
    assert.equal(plan.validationCounts?.fullReviews, 1);
});

test("CORE-PUB-27: a setup-only repair checkpoint resumes after Git starts the merge", async (t) => {
    const { root, git, approve, review, saved, advance, args, source, target } = await reviewedPublication(
        t,
        "staging_merge",
    );
    setExactProjectCustomSetting("worktree_setup_command", "test -f setup-fixed", root);
    const repair = request(await approve(review), "repair");
    await writeFile(join(repair.cwd, "setup-fixed"), "repaired setup\n");
    const sealed = await runValidationAttempt({
        ...args,
        hostResume: finishRepair(repair),
        singleStep: true,
    });
    assert.equal(sealed.continueValidation, true);
    const before = readValidationCheckpoint(await saved())?.stagingMerge;
    assert.equal(before?.setupAdjustment?.expectedTree, git(root, "rev-parse", `${target}^{tree}`));
    assert.deepEqual(before?.setupAdjustment?.files, ["setup-fixed"]);

    // Recreate the Git state after merge --no-commit but before RunWield applied the setup tree.
    git(repair.cwd, "restore", "--source=HEAD", "--staged", "--worktree", "--", "setup-fixed");
    git(repair.cwd, "merge", "--no-ff", "--no-commit", source);
    assert.notEqual(git(repair.cwd, "write-tree"), before?.setupAdjustment?.committedTree);
    request(await advance(), "recorder");
    assert.equal(git(root, "show", "main:source.txt"), "after");
    assert.equal(git(root, "show", "main:setup-fixed"), "repaired setup");
    const { publication } = (await saved()).state;
    assert.ok(publication.status === "published");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "setup", files: ["setup-fixed"] }],
    );
});

test("CORE-PUB-27: staging setup retries use a repair-edited command", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    setExactProjectCustomSetting("worktree_setup_command", "echo broken setup >&2; exit 7", root);
    const first = request(await approve(review), "repair");
    const finish = (repair: typeof first) =>
        advance({ kind: "task_completed", identity: repair.identity, report: "Retry the setup command." });
    const second = request(await finish(first), "repair");
    assert.notEqual(second.repairGeneration, first.repairGeneration);
    assert.equal(second.cwd, first.cwd);
    assert.match(second.prompt, /broken setup/);
    const fixed = "printf 'local repair\\n' > installed.txt";
    setExactProjectCustomSetting("worktree_setup_command", fixed, second.cwd);
    await finish(second);
    assert.equal(git(root, "show", "main:installed.txt"), "local repair");
    assert.ok((await saved()).state.publication.status === "published");
});

test("CORE-PUB-27: repeated staging setup failures pause at the publication repair limit", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    const target = git(root, "rev-parse", "HEAD");
    setExactProjectCustomSetting("worktree_setup_command", "echo still broken >&2; exit 9", root);
    const first = request(await approve(review), "repair");
    const finish = (repair: typeof first) =>
        advance({ kind: "task_completed", identity: repair.identity, report: "Retry setup without edits." });
    const second = request(await finish(first), "repair");
    const stopped = await finish(second);
    assert.equal(stopped.kind, "paused");
    assert.equal(readValidationCheckpoint(await saved())?.publicationRepair?.unresolvedCompletions, 2);
    assert.equal(git(root, "rev-parse", "HEAD"), target);
    assert.equal(git(second.cwd, "rev-parse", "HEAD"), target);
});

async function reintegrationHook(
    t: TestContext,
    hook: string,
    hookName: "pre-commit" | "pre-merge-commit" = "pre-commit",
) {
    const fixture = await conflictRepairWithHook(t, "true");
    const { git, root, target, install } = fixture;
    // Move the landing tip during the repair commit, without changing the landing working files.
    const next = git(root, "commit-tree", `${target}^{tree}`, "-p", target, "-m", "New landing tip");
    // Only the hook under test should remain installed for the clean reintegration.
    await install(
        "pre-commit",
        `if test "$(git rev-parse HEAD)" = ${target}; then
            git update-ref refs/heads/main ${next} ${target}
            printf 'repair formatted\\n' > source.txt
            git add source.txt
            ${hookName === "pre-merge-commit" ? 'unlink "$0"' : ""}
        else
            ${hookName === "pre-commit" ? hook : "true"}
        fi`,
    );
    if (hookName === "pre-merge-commit") await install(hookName, hook);
    return { ...fixture, next };
}

test("CORE-PUB-26: a stray file does not block a saved reintegration commit", async (t) => {
    const { root, git, project, plan, args, repair, saved, advance } = await reintegrationHook(t, "true");
    const cancellation = new AbortController();
    const metadata = join(project.path, "plans", plan.name, plan.id + ".json");
    Object.defineProperty(cancellation.signal, "aborted", {
        get() {
            const savedPlan: Plan = JSON.parse(readFileSync(metadata, "utf8"));
            const checkpoint = readValidationCheckpoint(savedPlan);
            return checkpoint?.step === "publication_repair" && Boolean(checkpoint.publicationRepair?.commit);
        },
    });
    await assert.rejects(
        runValidationAttempt({
            ...args,
            runtime: { kind: "host", signal: cancellation.signal },
            hostResume: finishRepair(repair),
        }),
        ValidationHostShutdown,
    );
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.commit);
    assert.equal(git(root, "rev-parse", "main"), pending.evidence.targetHead);
    await writeFile(join(repair.cwd, "stray.txt"), "reintegration stray\n");
    const result = await runValidationAttempt({ ...args, singleStep: true });
    assert.equal(result.continueValidation, true, result.reason ?? "Expected the seal to continue publication.");
    assert.equal(readValidationCheckpoint(await saved())?.publicationRepair?.unresolvedCompletions ?? 0, 0);
    const recorder = request(await advance(), "recorder");
    const verified = await advance({
        kind: "recorder",
        identity: recorder.identity,
        sections: JSON.stringify({ title: "Reintegrated publication", summary: "Landed the recorded resolution." }),
    });
    assert.equal(verified.kind, "verified", verified.reason ?? "Expected verified delivery.");
    assert.equal(verified.preservedFiles?.length, 1);
    assert.equal(await readFile(join(verified.preservedFiles![0]!, "stray.txt"), "utf8"), "reintegration stray\n");
    assert.equal(git(root, "rev-parse", "main"), pending.commit);
    assert.equal(git(root, "ls-tree", "main", "stray.txt"), "");
});

test("CORE-PUB-27: reintegration rebuilds after setup moves HEAD and records the retried setup edit", async (t) => {
    const integration = await reintegrationHook(
        t,
        "printf 'hook formatted\\n' > reformatted.txt; git add reformatted.txt",
    );
    const { root, git, complete, repair, saved, next } = integration;
    setExactProjectCustomSetting("worktree_setup_command", "git update-ref --no-deref HEAD HEAD^", root);
    const setupRepair = request(await complete(repair), "repair");
    assert.match(setupRepair.prompt, /moved Git HEAD/);
    assert.match(setupRepair.prompt, /staging-preserved/);
    assert.doesNotMatch(setupRepair.prompt, /merge conflict/i);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(git(setupRepair.cwd, "rev-parse", "HEAD"), pending.evidence.previousRepairCommit);
    setExactProjectCustomSetting(
        "worktree_setup_command",
        "printf 'reintegrated\\n' > reintegration-lock.txt",
        setupRepair.cwd,
    );
    const recorder = request(await complete(setupRepair), "recorder");
    assert.equal(recorder.prompt.match(/Worktree setup adjusted reintegration-lock\.txt/g)?.length, 1);
    const { publication } = (await saved()).state;
    assert.ok(publication.status === "published");
    const adjustments = publication.hookAdjustments?.filter(
        ({ site }) => site === "setup" || site === "repair_reintegration",
    );
    assert.deepEqual(
        adjustments?.map(({ site, files }) => ({ site, files })),
        [
            { site: "setup", files: ["reintegration-lock.txt"] },
            { site: "repair_reintegration", files: ["reformatted.txt"] },
        ],
    );
    assert.equal(adjustments?.[0]?.committedTree, adjustments?.[1]?.expectedTree);
    assert.equal(git(root, "show", "main:reintegration-lock.txt"), "reintegrated");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${pending.evidence.previousRepairCommit} ${next}`);
});

test("a clean reintegration resumes between Git merge and commit", async (t) => {
    const { root, git, repair, saved, args, advance, next } = await reintegrationHook(t, "true");
    const sealed = await runValidationAttempt({
        ...args,
        hostResume: finishRepair(repair),
        singleStep: true,
    });
    assert.equal(sealed.continueValidation, true);
    const publish = await runValidationAttempt({ ...args, singleStep: true });
    assert.equal(publish.continueValidation, true);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(pending.commit, undefined);
    // The next Git operation would start merging the new landing tip into the accepted repair.
    git(repair.cwd, "merge", "--no-ff", "--no-commit", next);
    request(await advance(), "recorder");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${pending.evidence.previousRepairCommit} ${next}`);
    assert.equal(git(root, "show", "main:source.txt"), "repair formatted");
});

test("CORE-PUB-23: interrupted reintegration records re-staged hook edits when setup is a no-op", async (t) => {
    const { root, git, repair, complete, advance, saved, install, next } = await reintegrationHook(
        t,
        "printf 'reintegration hook edit\\n' > source.txt; git add source.txt",
    );
    await install("post-commit", `if test "$(git rev-parse HEAD^2)" = ${next}; then kill -TERM "$PPID"; fi`);
    await complete(repair);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(pending.commit, undefined);
    const committed = git(repair.cwd, "rev-parse", "HEAD");
    assert.equal(
        git(repair.cwd, "show", "-s", "--format=%P", committed),
        `${pending.evidence.previousRepairCommit} ${next}`,
    );

    const recorder = request(await advance(), "recorder");
    const { publication, adjustment } = assertPublishedHook(await saved(), "repair_reintegration");
    assert.equal(publication.commit, committed);
    assert.equal(adjustment.expectedTree, git(root, "rev-parse", `${pending.evidence.previousRepairCommit}^{tree}`));
    assert.equal(adjustment.committedTree, git(root, "rev-parse", "main^{tree}"));
    assert.match(
        recorder.prompt,
        new RegExp(`source\\.txt[^\n]*${adjustment.expectedTree}[^\n]*${adjustment.committedTree}`),
    );
    assert.equal(git(root, "show", "main:source.txt"), "reintegration hook edit");
});

test("CORE-PUB-27: reintegration recovers overlapping setup after Git commits", async (t) => {
    const { root, git, repair, complete, advance, saved, install } = await conflictRepairWithHook(t, "true");
    await writeFile(join(root, ".gitignore"), "landing-edit\n.ci-cache/\n.wld/\n");
    git(root, "commit", "-qam", "Advance landing before reintegration");
    const target = git(root, "rev-parse", "main");
    setExactProjectCustomSetting(
        "worktree_setup_command",
        "git rev-parse -q --verify MERGE_HEAD >/dev/null || printf 'setup-edit\\n' >> .gitignore",
        root,
    );
    await install(
        "post-commit",
        'if test "$(git rev-parse --abbrev-ref HEAD)" = HEAD && test "$(git rev-parse HEAD^2)" = "$(git rev-parse main)"; then kill -TERM "$PPID"; fi',
    );
    await complete(repair);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(
        git(repair.cwd, "show", "-s", "--format=%P", "HEAD"),
        `${pending.evidence.previousRepairCommit} ${target}`,
    );
    assert.match(git(repair.cwd, "show", "HEAD:.gitignore"), /setup-edit/);
    assert.equal(git(root, "rev-parse", "main"), target);

    request(await advance(), "recorder");
    const { publication } = (await saved()).state;
    assert.ok(publication.status === "published");
    assert.equal(git(root, "show", "main:.gitignore"), "landing-edit\n.ci-cache/\n.wld/\nsetup-edit");
    assert.equal(git(root, "show", "main:source.txt"), "resolved");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "setup", files: [".gitignore"] }],
    );
    assert.equal(publication.hookAdjustments?.[0]?.committedTree, git(root, "rev-parse", "main^{tree}"));
});

test("CORE-PUB-27: a second setup history move pauses after conflict repair enters reintegration", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    await writeFile(join(root, "source.txt"), "conflicting landing edit\n");
    git(root, "commit", "-qam", "Add landing conflict");
    setExactProjectCustomSetting(
        "worktree_setup_command",
        `if git rev-parse -q --verify MERGE_HEAD >/dev/null; then exit 0; fi
        if ! test -f setup-fixed || git rev-parse -q --verify HEAD^2 >/dev/null; then
            printf 'preserved\\n' > history-proof.txt
            git update-ref --no-deref HEAD HEAD^
        fi`,
        root,
    );
    const setup = request(await approve(review), "repair");
    assert.match(setup.prompt, /moved Git HEAD/);
    await writeFile(join(setup.cwd, "setup-fixed"), "fixed\n");
    const conflict = request(await advance(finishRepair(setup)), "repair");
    assert.match(conflict.prompt, /merge conflicts/);
    await writeFile(join(conflict.cwd, "source.txt"), "resolved\n");
    git(conflict.cwd, "add", "source.txt");
    git(root, "commit", "--allow-empty", "-qm", "Advance landing during conflict repair");
    const target = git(root, "rev-parse", "main");

    const stopped = await advance(finishRepair(conflict));
    assert.equal(stopped.kind, "paused");
    assert.match(stopped.reason ?? "", /moved Git history again.*staging-preserved/);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.equal(pending?.setupHistoryRebuilds, 2);
    assert.ok(pending?.setupPreservedPath);
    assert.ok(stopped.reason?.includes(pending.setupPreservedPath));
    assert.equal(await readFile(join(pending.setupPreservedPath, "history-proof.txt"), "utf8"), "preserved\n");
    assert.equal(git(root, "rev-parse", "main"), target);
});

function assertPublishedHook(plan: Plan, site: string, files = ["source.txt"]) {
    assert.equal(plan.state.status, "verified");
    const publication = plan.state.publication;
    assert.ok(publication.status === "published");
    const adjustment = publication.hookAdjustments?.find((entry) => entry.site === site);
    assert.ok(adjustment);
    assert.notEqual(adjustment.expectedTree, adjustment.committedTree);
    assert.deepEqual(adjustment.files, files);
    assert.equal(plan.validationCounts?.ciRuns, 1);
    assert.equal(plan.validationCounts?.fullReviews, 1);
    return { publication, adjustment };
}

for (const site of ["staging_merge", "repair_reintegration"] as const) {
    test(`CORE-PUB-23: ${site} publishes re-staged hook edits with evidence`, async (t) => {
        const hook = "printf 'merge formatted\\n' > source.txt; git add source.txt";
        const integration = site === "repair_reintegration" ? await reintegrationHook(t, hook) : undefined;
        const staging = site === "staging_merge" ? await reviewedPublication(t, site) : undefined;
        if (staging) await staging.install("pre-commit", hook);
        const fixture = integration ?? staging;
        assert.ok(fixture);
        const recorder = request(
            integration ? await integration.complete(integration.repair) : await staging!.approve(staging!.review),
            "recorder",
        );
        const { root, git, saved, target, source } = fixture;
        const { publication, adjustment } = assertPublishedHook(await saved(), site);
        assert.equal(git(root, "show", "main:source.txt"), "merge formatted");
        assert.equal(adjustment.committedTree, git(root, "rev-parse", "main^{tree}"));
        assert.match(
            recorder.prompt,
            new RegExp(`source\\.txt[^\n]*${adjustment.expectedTree}[^\n]*${adjustment.committedTree}`),
        );
        const parents = git(root, "show", "-s", "--format=%P", "main").split(" ");
        if (integration) {
            assert.deepEqual(
                publication.hookAdjustments?.map(({ site }) => site),
                ["repair_seal", "repair_reintegration"],
            );
            assert.equal(parents[1], integration.next);
            assert.equal(git(root, "show", "-s", "--format=%P", parents[0]), `${target} ${source}`);
            assert.equal(git(root, "show", `${parents[0]}:source.txt`), "repair formatted");
        } else assert.deepEqual(parents, [target, source]);
    });
}

test("CORE-PUB-23: the source hook adjustment survives conflict repair and delivery confirmation", async (t) => {
    const { root, git, workspace, plan, saved, repair, args } = await conflictRepairWithHook(
        t,
        "true",
        "printf 'sealed by source hook\\n' > source.txt; git add source.txt",
    );
    assert.equal(git(workspace.path, "show", "HEAD:source.txt"), "sealed by source hook");
    assert.deepEqual(await readValidationHostRequest(args), repair);
    assert.match(await readValidationHostRepairDiff({ ...args, identity: repair.identity }), /\+resolved/);
    const evidence = await loadPlanActionEvidence(root, plan.id);
    assert.ok(evidence.kind === "success");
    const current = await saved();
    const continuation = workflowSegmentHandoffs.prepareValidationRepair({
        runwieldSessionId: "repair-session",
        planId: plan.id,
        planName: plan.name,
        approvedRevision: planRevision(current),
        approvedStatus: current.state.status,
        approvedMarkdown: current.body,
        preparedEvidence: evidence.evidence,
        activeWorkflow: {
            planName: plan.name,
            triageMeta: planTriage(current),
            executionAgent: "engineer",
            executionCwd: workspace.path,
            worktreeId: workspace.id,
        },
        executionOwner: "plan-engineer",
        repairGeneration: repair.repairGeneration,
        cwd: repair.cwd,
        step: "publication_repair",
    });
    assert.equal(
        await workflowSegmentHandoffs.prepareRepairTurn(root, continuation, args.writer, {
            assertLive() {},
            setupInteraction: {
                requestCommand: () => Promise.resolve(null),
                emitStatus() {},
                trackCancellation: () => () => {},
            },
        }),
        repair.cwd,
    );

    const sealed = await runValidationAttempt({ ...args, hostResume: finishRepair(repair), singleStep: true });
    assert.equal(sealed.continueValidation, true);
    const accepted = readValidationCheckpoint(await saved())?.publicationRepair?.commit;
    assert.ok(accepted);
    // Simulate the landing update succeeding before the publication receipt is written.
    git(root, "merge", "--ff-only", accepted);
    request(await runValidationAttempt(args), "recorder");
    const { publication, adjustment } = assertPublishedHook(await saved(), "source_seal");
    assert.equal(publication.commit, accepted);
    assert.equal(adjustment.committedTree, git(workspace.path, "rev-parse", "HEAD^{tree}"));
});

const unstagedHook = `printf '1\n' >> "$(git rev-parse --path-format=absolute --git-common-dir)/hook-counter"
printf 'hook changed\n' > source.txt`;

for (const site of ["source_seal", "staging_merge", "repair_reintegration", "repair_seal"] as const) {
    test(`CORE-PUB-24: ${site} folds unstaged hook edits without a second hook run`, async (t) => {
        let fixture;
        let parent;
        let secondParent;
        if (site === "source_seal" || site === "staging_merge") {
            const reviewed = await reviewedPublication(t, site);
            fixture = reviewed;
            await reviewed.install("pre-commit", unstagedHook);
            if (site === "staging_merge")
                await reviewed.install("post-commit", "printf 'post-commit file\\n' > post-commit.txt");
            request(await reviewed.approve(reviewed.review), "recorder");
            parent = site === "source_seal" ? reviewed.source : reviewed.target;
            secondParent = site === "source_seal" ? undefined : reviewed.source;
        } else if (site === "repair_reintegration") {
            const integration = await reintegrationHook(t, unstagedHook);
            fixture = integration;
            request(await integration.complete(integration.repair), "recorder");
            parent = integration.git(integration.root, "rev-parse", "main^1");
            assert.equal(
                integration.git(integration.root, "show", "-s", "--format=%P", parent),
                `${integration.target} ${integration.source}`,
            );
            assert.equal(integration.git(integration.root, "show", `${parent}:source.txt`), "repair formatted");
            secondParent = integration.next;
        } else {
            const repair = await conflictRepairWithHook(t, unstagedHook);
            fixture = repair;
            request(await repair.complete(repair.repair), "recorder");
            parent = repair.target;
            secondParent = repair.source;
        }
        const { git, root, saved } = fixture;
        const files = site === "staging_merge" ? ["post-commit.txt", "source.txt"] : ["source.txt"];
        assertPublishedHook(await saved(), site, files);
        if (site === "staging_merge") assert.equal(git(root, "show", "main:post-commit.txt"), "post-commit file");
        assert.equal(git(root, "show", "main:source.txt"), "hook changed");
        assert.equal(git(root, "show", "-s", "--format=%P", "main"), [parent, secondParent].filter(Boolean).join(" "));
        assert.equal(await readFile(join(root, ".git", "hook-counter"), "utf8"), "1\n");
    });
}

const rejectingHook = `printf 'hook stdout\n'; printf 'hook stderr\n' >&2
printf 'rejected change\n' > source.txt
git add source.txt
exit 1`;

function assertHookRepair(repair: Extract<ValidationHostRequest, { kind: "repair" }>, cwd: string) {
    assert.equal(repair.cwd, cwd);
    assert.match(repair.prompt, /hook stdout/);
    assert.match(repair.prompt, /hook stderr/);
    assert.doesNotMatch(repair.prompt, /conflict|remaining resolutions/i);
}

for (const exhaust of [false, true]) {
    test(`CORE-PUB-25: rejected source seal ${exhaust ? "honors the CI repair limit" : "starts CI repair in execution"}`, async (t) => {
        const { root, git, workspace, install, approve, approveCode, advance, review, saved } =
            await reviewedPublication(t, "source_seal");
        await install("pre-commit", rejectingHook);
        let outcome = await approve(review);
        for (let count = 0; ; count++) {
            const repair = request(outcome, "repair");
            assertHookRepair(repair, workspace.path);
            assert.equal(git(workspace.path, "show", ":source.txt"), "rejected change");
            if (!exhaust) await install("pre-commit", "true");
            await writeFile(join(workspace.path, "source.txt"), `fixed ${count}\n`);
            const checked = await advance(finishRepair(repair));
            if (exhaust && checked.hostRequest?.kind === "decision") {
                assert.equal(checked.hostRequest.identity.key, "semantic_limit");
                outcome = await approveCode(
                    request(await advance(choose(checked.hostRequest, "code_review")), "decision"),
                );
            } else {
                const newReview = request(checked, "reviewer");
                assert.match(newReview.fullDiff, new RegExp(`\\+fixed ${count}`));
                outcome = await approve(newReview);
            }
            if (!exhaust) {
                request(outcome, "recorder");
                assert.equal(git(root, "show", "main:source.txt"), "fixed 0");
                const plan = await saved();
                assert.equal(plan.state.status, "verified");
                assert.equal(plan.validationCounts?.ciRuns, 2);
                assert.equal(plan.validationCounts?.fullReviews, 2);
                break;
            }
            if (count === CI_REPAIR_CYCLES - 1) {
                assert.equal(request(outcome, "decision").identity.key, "ci_limit");
                assert.equal((await saved()).validationCounts?.ciRepairs, CI_REPAIR_CYCLES);
                break;
            }
        }
    });
}

for (const site of ["staging_merge", "repair_reintegration"] as const) {
    for (const hookName of ["pre-commit", "pre-merge-commit"] as const) {
        const rejection =
            hookName === "pre-commit"
                ? `CORE-PUB-25: rejected ${site}`
                : `CORE-PUB-22: rejected ${hookName} at ${site}`;
        test(`${rejection} gives staging repair the Git output and original index`, async (t) => {
            const integration =
                site === "repair_reintegration" ? await reintegrationHook(t, rejectingHook, hookName) : undefined;
            const staging = site === "staging_merge" ? await reviewedPublication(t, site) : undefined;
            if (staging) await staging.install(hookName, rejectingHook);
            const fixture = integration ?? staging;
            assert.ok(fixture);
            const { git, root, project, plan, advance, saved, install } = fixture;
            const repair = request(
                integration ? await integration.complete(integration.repair) : await staging!.approve(staging!.review),
                "repair",
            );
            const cwd = join(project.path, "staging", plan.id);
            assertHookRepair(repair, cwd);
            assert.equal(git(root, "rev-parse", "main"), integration?.next ?? fixture.target);
            const checkpoint = readValidationCheckpoint(await saved());
            assert.equal(checkpoint?.publicationRepair?.unresolvedCompletions ?? 0, 0);
            assert.equal(git(cwd, "ls-files", "-u"), "");
            assert.equal(await readFile(join(cwd, "source.txt"), "utf8"), "rejected change\n");
            const head = git(cwd, "rev-parse", "HEAD");
            const mergeHead = git(cwd, "rev-parse", "MERGE_HEAD");
            assert.equal(mergeHead, integration?.next ?? fixture.source);
            assert.equal(
                git(cwd, "write-tree"),
                git(cwd, "merge-tree", "--write-tree", "--no-messages", head, mergeHead),
            );
            await install(hookName, "true");
            await writeFile(join(cwd, "source.txt"), "repaired\n");
            git(cwd, "add", "source.txt");
            request(await advance(finishRepair(repair)), "recorder");
            assert.equal(git(root, "show", "main:source.txt"), "repaired");
            assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${head} ${mergeHead}`);
            const published = await saved();
            assert.equal(published.state.status, "verified");
            assert.equal(published.validationCounts?.ciRuns, 1);
            assert.equal(published.validationCounts?.fullReviews, 1);
        });
    }
}

test("ordinary validation cannot publish a reviewed Epic", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "epic-validation-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const epic = await plans.write({ name: "feature", type: "epic", body: "Integrate children" });
    const writer = await plans.lock(epic.id, "review");
    await plans.approve(epic.id, approvalHash(epic.body), writer);
    await plans.start(writer, undefined, {
        mode: "worktree",
        baseBranch: "main",
        baseCommit: "base",
        baselineTree: "tree",
    });
    await plans.advance(writer, { type: "implement", commit: "merged" });
    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
    const reviewed = await plans.advance(writer, { type: "review_epic", commit: "merged" });
    const result = await runValidationAttempt({
        projectRoot: project.root,
        planName: epic.name,
        expectedPlanId: epic.id,
        expectedExecutionId: reviewed.state.executionId,
        writer,
        runtime: { kind: "host" },
    });
    assert.equal(result.kind, "paused");
    assert.match(result.reason ?? "", /Epic integration review/);
    assert.deepEqual(await plans.checkWriter(writer), reviewed);
});

function finishRepair(repair: Extract<ValidationHostRequest, { kind: "repair" }>): ValidationHostResume {
    return { kind: "task_completed", identity: repair.identity, report: "Updated the implementation." };
}

function choose(decision: Extract<ValidationHostRequest, { kind: "decision" }>, value: string): ValidationHostResume {
    return { kind: "decision", identity: decision.identity, answer: { outcome: "selected", value } };
}

function verdict(
    review: Extract<ValidationHostRequest, { kind: "reviewer" }>,
    outcome: NonNullable<Extract<ValidationHostResume, { kind: "reviewer" }>["outcome"]>,
    path = "source.txt",
): ValidationHostResume {
    const diff = review.requiredScope === "full" ? review.fullDiff : review.repairDiff;
    return {
        kind: "reviewer",
        identity: review.identity,
        outcome,
        coverage: diff ? [{ scope: review.requiredScope, path, start: 0, end: Buffer.byteLength(diff) }] : [],
    };
}

async function countCheckRuns(project: { path: string; root: string }) {
    const path = join(project.path, "runs.txt");
    const pass = join(project.path, "pass");
    await writeFile(path, "");
    await workflowValidationCommand.save(
        project.root,
        `echo run >> '${path}'; echo FAILURE-$(wc -l < '${path}' | tr -d ' '); test -f '${pass}'`,
    );
    return {
        pass: () => writeFile(pass, "pass"),
        fail: () => rm(pass, { force: true }),
        checks: async () => (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).length,
    };
}

for (const passing of [false, true]) {
    test(`CORE-VAL-7: checks repair three before asking for repair four (${passing ? "pass" : "failure"} after restart)`, async (t) => {
        const { project, store, plan, ref, writer, advance } = await fixture(t, "false");
        const { pass, checks } = await countCheckRuns(project);
        let repair = request(await advance(), "repair");
        for (let n = 1; n < 3; n++) repair = request(await advance(finishRepair(repair)), "repair");
        const due = await runValidationAttempt({
            ...ref,
            writer,
            singleStep: true,
            runtime: { kind: "host" },
            hostResume: finishRepair(repair),
        });
        assert.equal(due.continueValidation, true);
        assert.equal(await checks(), 3);
        assert.equal((await store.plans.get(plan.id)).state.validation.status, "failed");
        await store.plans.unlock(writer);
        const reopened = openPlanStore(project).plans;
        const nextWriter = await reopened.lock(plan.id, "restarted host");
        if (passing) await pass();
        const result = await advance(undefined, nextWriter);
        if (passing) request(result, "reviewer");
        else assert.equal(request(result, "decision").identity.key, "ci_limit");
        const counts = (await reopened.get(plan.id)).validationCounts;
        assert.equal(counts?.ciRuns, 4);
        assert.equal(counts?.ciRepairs, 3);
        assert.equal(await checks(), 4);
    });
}

test("CORE-VAL-5: one selection authorizes one extra repair and its check", async (t) => {
    const { root, project, plans, plan, workspace, args } = await gitValidationFixture(t);
    const { checks } = await countCheckRuns(project);
    let advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    let result = await advance();
    for (let n = 1; n <= 3; n++) result = await advance(finishRepair(request(result, "repair")));
    const first = request(result, "decision");
    assert.equal(first.identity.key, "ci_limit");
    assert.deepEqual(
        first.interaction.options?.map(({ value }) => value),
        ["continue", "engineer_follow_up", "stop"],
    );
    assert.equal((await advance(choose(first, "invalid"))).kind, "paused");
    assert.equal(
        (await advance({ kind: "decision", identity: first.identity, answer: { outcome: "canceled" } })).kind,
        "paused",
    );
    const followUp = request(await advance(choose(first, "engineer_follow_up")), "decision");
    assert.equal(followUp.interaction.type, "text");
    assert.equal(
        (await advance({ kind: "decision", identity: followUp.identity, answer: { outcome: "text", value: "  " } }))
            .kind,
        "paused",
    );
    assert.equal(await checks(), 4);
    const beforeRestart = request(await advance(), "decision");
    await plans.unlock(args.writer);
    const restartedWriter = await openPlanStore(project).plans.lock(plan.id, "restarted host");
    advance = (hostResume) => runValidationAttempt({ ...args, writer: restartedWriter, hostResume });
    assert.deepEqual(request(await advance(), "decision"), beforeRestart);
    const continueValidation = choose(beforeRestart, "continue");
    const repair = request(await advance(continueValidation), "repair");
    assert.match(repair.prompt, /FAILURE-4/);
    assert.doesNotMatch(repair.prompt, /FAILURE-3/);
    assert.match(repair.prompt, /Run ID: .+\nCandidate: /);
    assert.deepEqual(request(await advance(continueValidation), "repair"), repair);
    assert.equal(await checks(), 4);
    const second = request(await advance(finishRepair(repair)), "decision");
    assert.equal(await checks(), 5);
    assert.notEqual(second.identity.generation, beforeRestart.identity.generation);
    assert.equal((await advance(continueValidation)).kind, "failed");

    await writeFile(join(workspace.path, "source.txt"), "edited while waiting\n");
    const outdated = choose(second, "continue");
    const updated = request(await advance(outdated), "decision");
    assert.notEqual(updated.identity.generation, second.identity.generation);
    assert.deepEqual(request(await advance(outdated), "decision"), updated);
    assert.equal(await checks(), 6);
    assert.equal((await plans.get(plan.id)).validationCounts?.ciRepairs, 4);
    const textStep = request(await advance(choose(updated, "engineer_follow_up")), "decision");
    const answer = {
        kind: "decision" as const,
        identity: textStep.identity,
        answer: { outcome: "text" as const, value: "Investigate the latest failure." },
    };
    const guided = request(await advance(answer), "repair");
    assert.match(guided.prompt, /FAILURE-6/);
    assert.doesNotMatch(guided.prompt, /FAILURE-5/);
    assert.match(guided.prompt, /Investigate the latest failure/);
    assert.deepEqual(request(await advance(answer), "repair"), guided);
    request(await advance(finishRepair(guided)), "decision");
    assert.equal(await checks(), 7);
    const counts = (await openPlanStore(await projects.open(root)).plans.get(plan.id)).validationCounts;
    assert.equal(counts?.ciRepairs, 5);
    assert.equal(counts?.ciRuns, 7);
});

test("CORE-VAL-5: a candidate change after answer admission requires a fresh choice", async (t) => {
    const { project, workspace, args } = await gitValidationFixture(t);
    const { checks } = await countCheckRuns(project);
    const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    let result = await advance();
    for (let n = 0; n < 3; n++) result = await advance(finishRepair(request(result, "repair")));
    const limit = request(result, "decision");
    let reads = 0;
    const updated = request(
        await advance({
            kind: "decision",
            get identity() {
                // The first read serializes the answer; admission reads it after checking the candidate.
                if (++reads === 2) writeFileSync(join(workspace.path, "source.txt"), "edited during admission\n");
                return limit.identity;
            },
            answer: { outcome: "selected", value: "continue" },
        }),
        "decision",
    );
    assert.notEqual(updated.identity.generation, limit.identity.generation);
    assert.equal(await checks(), 5);
    assert.match(request(await advance(choose(updated, "continue")), "repair").prompt, /FAILURE-5/);
});

for (const started of [2, 3]) {
    const scenario = started === 2 ? "CORE-VAL-7" : "CORE-VAL-5";
    test(`${scenario}: restart discards an unissued ${started === 2 ? "automatic" : "extra"} repair without counting it`, async (t) => {
        const { root, project, plans, plan, workspace, args } = await gitValidationFixture(t);
        setExactProjectCustomSetting("workflowMetrics", true, root);
        const { checks } = await countCheckRuns(project);
        const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
        let repair = request(await advance(), "repair");
        for (let n = 1; n < started; n++) repair = request(await advance(finishRepair(repair)), "repair");
        const step = (hostResume?: ValidationHostResume) =>
            runValidationAttempt({ ...args, singleStep: true, hostResume });
        if (started === 2) {
            assert.equal((await step(finishRepair(repair))).continueValidation, true);
            assert.equal((await step()).continueValidation, true); // Check after repair two fails.
            assert.equal((await step()).continueValidation, true); // Save repair three without issuing it.
        } else {
            const limit = request(await advance(finishRepair(repair)), "decision");
            assert.equal((await step(choose(limit, "continue"))).continueValidation, true);
        }
        assert.equal(await checks(), started + 1);
        const beforeRestart = await plans.get(plan.id);
        const journal = workflowMetrics.projects.journalPath(root);
        const startedFacts = async () => {
            const rows = await readFile(journal, "utf8");
            return ["validation_repair_started", "repair_round"].map(
                (event) => rows.split(`"event":"${event}"`).length - 1,
            );
        };
        const factsBeforeRestart = await startedFacts();
        await plans.unlock(args.writer);
        await writeFile(join(workspace.path, "source.txt"), "edited before dispatch\n");
        const writer = await openPlanStore(project).plans.lock(plan.id, "restarted before dispatch");
        const resume = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, writer, hostResume });
        const updated = await resume();
        assert.equal(await checks(), started + 2);
        const fresh =
            started === 2
                ? request(updated, "repair")
                : request(await resume(choose(request(updated, "decision"), "continue")), "repair");
        assert.match(fresh.prompt, new RegExp(`FAILURE-${started + 2}`));
        assert.deepEqual(request(await resume(), "repair"), fresh);

        assert.equal(beforeRestart.validationCounts?.ciRepairs, started);
        const checkpoint: ValidationAttemptCheckpoint = JSON.parse(beforeRestart.validationCheckpoint ?? "{}");
        assert.equal(
            checkpoint.deliveryEvidence.filter(({ kind, outcome }) => kind === "ci-repair" && outcome === "Started")
                .length,
            started,
        );
        assert.deepEqual(factsBeforeRestart, [started, started]);
        assert.equal((await plans.get(plan.id)).validationCounts?.ciRepairs, started + 1);
        assert.deepEqual(await startedFacts(), [started + 1, started + 1]);
    });
}

test("CORE-USAGE-9: a completed check survives loss of the Git target after the command", async (t) => {
    const { root, git, plans, plan, args } = await gitValidationFixture(t);
    setExactProjectCustomSetting("workflowMetrics", true, root);
    await workflowValidationCommand.save(root, `git -C '${root}' branch -m main primary && exit 7`);
    const paused = await runValidationAttempt(args);
    assert.equal(paused.kind, "paused");
    assert.match(paused.reason ?? "", /Review target is unavailable/);
    const saved = await plans.get(plan.id);
    assert.equal(saved.validationCounts?.ciRuns, 1);
    const checkpoint: ValidationAttemptCheckpoint = JSON.parse(saved.validationCheckpoint ?? "{}");
    const entry = checkpoint.deliveryEvidence.find(({ kind }) => kind === "ci");
    assert.equal(entry?.outcome, "Exit 7");
    assert.ok(entry?.detail);
    const journalPath = workflowMetrics.projects.journalPath(root);
    const checkFacts = async () =>
        (await readFile(journalPath, "utf8")).match(/"event":"verification_command_completed"/g)?.length;
    assert.equal(await checkFacts(), 1);
    git(root, "branch", "main", "primary");
    await workflowValidationCommand.save(root, "true");
    request(await runValidationAttempt(args), "reviewer");
    assert.equal((await plans.get(plan.id)).validationCounts?.ciRuns, 2);
    assert.equal(await checkFacts(), 2);
});

test("CORE-REV-7: CI and AI keep independent allowances across extra cycles", async (t) => {
    const { project, store, plan, advance, writer } = await fixture(t, "false");
    const { pass, fail, checks } = await countCheckRuns(project);
    const reject = (round: number) => ({
        approved: false,
        findings:
            round === 1
                ? [{ title: "Missing requested behavior" }]
                : [
                      {
                          id: "R1-1",
                          title: "Missing requested behavior",
                          status: "fix_rejected" as const,
                          rejectionReason: "Still missing",
                      },
                  ],
    });
    let result = await advance();
    for (let n = 1; n <= 3; n++) result = await advance(finishRepair(request(result, "repair")));
    const ciLimit = request(result, "decision");
    const extraCi = request(await advance(choose(ciLimit, "continue")), "repair");
    await pass();
    result = await advance(finishRepair(extraCi));
    for (let n = 1; n <= 3; n++) {
        assert.equal(request(result, "reviewer").identity.semanticRound, n);
        const repair = request(await advance(verdict(request(result, "reviewer"), reject(n))), "repair");
        result = await advance(finishRepair(repair));
    }
    const roundFour = request(result, "reviewer");
    const extraAi = request(await advance(verdict(roundFour, reject(4))), "repair");
    await fail();
    const bothExhausted = request(await advance(finishRepair(extraAi)), "decision");
    assert.equal(bothExhausted.identity.key, "ci_limit");
    const nextCi = request(await advance(choose(bothExhausted, "continue")), "repair");
    await store.plans.unlock(writer);
    const restarted = await openPlanStore(project).plans.lock(plan.id, "restarted extra cycle");
    assert.deepEqual(request(await advance(undefined, restarted), "repair"), nextCi);
    await pass();
    const nextReview = request(await advance(finishRepair(nextCi), restarted), "reviewer");
    const nextAi = request(await advance(verdict(nextReview, reject(5)), restarted), "repair");
    const semanticLimit = request(await advance(finishRepair(nextAi), restarted), "decision");
    assert.equal(semanticLimit.identity.key, "semantic_limit");
    assert.equal(await checks(), 11);
    const counts = (await store.plans.get(plan.id)).validationCounts;
    assert.equal(counts?.ciRepairs, 5);
    assert.equal(counts?.fullReviews, 5);
    assert.equal(counts?.aiRepairs, 5);
});

test("CORE-VAL-19: turning checks off retains permission for the next AI review", async (t) => {
    const { root, project, advance } = await fixture(t, "false");
    const { pass, fail, checks } = await countCheckRuns(project);
    let result = await advance();
    for (let round = 0; round < 3; round++) result = await advance(finishRepair(request(result, "repair")));
    const firstExtra = request(await advance(choose(request(result, "decision"), "continue")), "repair");
    await pass();
    result = await advance(finishRepair(firstExtra));
    for (let round = 1; round <= 4; round++) {
        const review = request(result, "reviewer");
        assert.equal(review.identity.semanticRound, round);
        const repair = request(
            await advance(
                verdict(review, {
                    approved: false,
                    findings:
                        round === 1
                            ? [{ title: "Fix the missing behavior" }]
                            : [
                                  {
                                      id: "R1-1",
                                      title: "Fix the missing behavior",
                                      status: "fix_rejected",
                                      rejectionReason: "Still missing",
                                  },
                              ],
                }),
            ),
            "repair",
        );
        if (round === 4) await fail();
        result = await advance(finishRepair(repair));
    }
    const limit = request(result, "decision");
    assert.equal(limit.identity.key, "ci_limit");
    const extraCI = request(await advance(choose(limit, "continue")), "repair");
    const failed = request(await advance(finishRepair(extraCI)), "decision");
    assert.equal(failed.identity.key, "ci_limit");
    const count = await checks();
    setExactProjectCustomSetting("mechanicalValidation", "off", root);
    assert.equal(request(await advance(), "reviewer").identity.semanticRound, 5);
    assert.equal(await checks(), count);
});

test("CORE-REV-7: exhausting AI review leaves three automatic CI repairs", async (t) => {
    const { project, plan, store, advance } = await fixture(t, "true");
    const command = await countCheckRuns(project);
    await command.pass();
    let result = await advance();
    for (let n = 1; n <= 3; n++) {
        const review = request(result, "reviewer");
        const repair = request(
            await advance(verdict(review, { approved: false, feedback: "Needs revision." })),
            "repair",
        );
        result = await advance(finishRepair(repair));
    }
    const aiLimit = request(result, "decision");
    assert.equal(aiLimit.identity.key, "semantic_limit");
    const text = request(await advance(choose(aiLimit, "engineer_follow_up")), "decision");
    const guided = request(
        await advance({
            kind: "decision",
            identity: text.identity,
            answer: { outcome: "text", value: "Check the documented behavior." },
        }),
        "repair",
    );
    await command.fail();
    result = await advance(finishRepair(guided));
    for (let n = 1; n <= 3; n++) result = await advance(finishRepair(request(result, "repair")));
    assert.equal(request(result, "decision").identity.key, "ci_limit");
    const counts = (await store.plans.get(plan.id)).validationCounts;
    assert.equal(counts?.ciRepairs, 3);
    assert.equal(counts?.aiRepairs, 4);
    assert.equal(counts?.fullReviews, 3);
    assert.equal(await command.checks(), 8);
});

test("CORE-REV-8: review scope and recurring issues follow accepted evidence", async (t) => {
    const { root, plans, plan, workspace, args } = await gitValidationFixture(t);
    await workflowValidationCommand.save(root, "true");
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    const reject = (id: string) => ({
        id,
        title: `Issue ${id}`,
        status: "fix_rejected" as const,
        rejectionReason: "Still fails.",
    });
    const confirm = (id: string) => ({ id, title: `Issue ${id}`, status: "fix_confirmed" as const });
    const first = request(await advance(), "reviewer");
    assert.equal(first.requiredScope, "full");
    const initial = verdict(first, { approved: false, findings: [{ title: "Issue A" }, { title: "Issue B" }] });
    const repair = request(await advance(initial), "repair");
    assert.deepEqual(request(await advance(initial), "repair"), repair);
    await writeFile(join(workspace.path, "source.txt"), "fixed B only\n");
    const second = request(await advance(finishRepair(repair)), "reviewer");
    assert.equal(second.requiredScope, "full");
    const invalid = verdict(second, { approved: true, findings: [confirm("R1-2")] });
    assert.equal((await advance(invalid)).kind, "failed");
    assert.equal((await plans.get(plan.id)).validationCounts?.reviewRounds.length, 1);
    const secondRepair = request(
        await advance(
            verdict(second, {
                approved: false,
                findings: [reject("R1-1"), confirm("R1-2")],
            }),
        ),
        "repair",
    );
    await writeFile(join(workspace.path, "source.txt"), "both issues fail\n");
    const third = request(await advance(finishRepair(secondRepair)), "reviewer");
    assert.equal(third.requiredScope, "repair");
    assert.equal(third.reviewMode, "verify");
    assert.match(third.repairDiff, /-fixed B only\n\+both issues fail/);
    const thirdRepair = request(
        await advance(verdict(third, { approved: false, findings: [reject("R1-1"), reject("R1-2")] })),
        "repair",
    );
    const limit = request(await advance(finishRepair(thirdRepair)), "decision");
    assert.equal(limit.identity.key, "semantic_limit");
    await writeFile(join(workspace.path, "source.txt"), "both issues fixed\n");
    const currentLimit = request(await advance(choose(limit, "continue")), "decision");
    assert.notEqual(currentLimit.identity.generation, limit.identity.generation);
    const finalReview = request(await advance(choose(currentLimit, "continue")), "reviewer");
    assert.equal(finalReview.requiredScope, "full");
    assert.equal(finalReview.reviewMode, "discovery");
    assert.equal(finalReview.identity.reviewMode, "discovery");
    const approval = verdict(finalReview, {
        approved: true,
        findings: [confirm("R1-1"), confirm("R1-2")],
        advisories: [{ title: "Optional improvement", detail: "Rename for clarity." }],
    });
    assert.equal((await advance(approval)).kind, "verified");
    assert.equal((await advance(approval)).kind, "verified");
    const counts = (await plans.get(plan.id)).validationCounts;
    assert.ok(counts);
    assert.deepEqual(
        counts.reviewRounds.map(({ id, ...round }) => [id, round]),
        [
            [
                first.identity.generation,
                { round: 1, scope: "full", newIssues: 2, stillFailing: 0, reopened: 0, findings: 2, recurring: 0 },
            ],
            [
                second.identity.generation,
                { round: 2, scope: "full", newIssues: 0, stillFailing: 1, reopened: 0, findings: 1, recurring: 1 },
            ],
            [
                third.identity.generation,
                { round: 3, scope: "repair", newIssues: 0, stillFailing: 1, reopened: 1, findings: 2, recurring: 2 },
            ],
            [
                finalReview.identity.generation,
                { round: 4, scope: "full", newIssues: 0, stillFailing: 0, reopened: 0, findings: 0, recurring: 0 },
            ],
        ],
    );
    assert.deepEqual(
        [
            counts.fullReviews,
            counts.shortReviews,
            counts.newIssues,
            counts.stillFailing,
            counts.reopened,
            counts.findings,
            counts.recurring,
        ],
        [3, 1, 2, 2, 1, 5, 3],
    );
});

for (const interrupted of [false, true]) {
    test(`CORE-VAL-6: retained work keeps validation totals until destructive reset finishes (${interrupted ? "interrupted" : "complete"})`, async (t) => {
        const { root, project, plans, plan, workspace, args, git } = await gitValidationFixture(t);
        await workflowValidationCommand.save(root, "false");
        request(await runValidationAttempt(args), "repair");
        const before = await plans.get(plan.id);
        assert.equal(before.validationCounts?.ciRepairs, 1);
        const draft = await plans.advance(args.writer, { type: "return_to_planning" }, planRevision(before));
        assert.equal(draft.state.status, "draft");
        assert.equal(draft.validationCheckpoint, undefined);
        assert.deepEqual(draft.validationCounts, before.validationCounts);
        const approved = await plans.approve(plan.id, approvalHash(draft.body), args.writer);
        assert.deepEqual(approved.validationCounts, before.validationCounts);
        await plans.start(args.writer, planRevision(approved), approved.state.execution);
        await plans.advance(args.writer, { type: "implement", commit: git(workspace.path, "rev-parse", "HEAD") });
        const current = await plans.get(plan.id);
        assert.equal(current.state.status, "implemented");
        const reopened = openPlanStore(project).plans;
        if (interrupted) {
            await assert.rejects(
                reopened.resetExecution(args.writer, planRevision(current), () =>
                    Promise.resolve(() => Promise.reject(new Error("Fixture Git reset interrupted."))),
                ),
                /Fixture Git reset interrupted/,
            );
            const pending = await reopened.get(plan.id);
            assert.equal(pending.state.executionResetPending, true);
            assert.deepEqual(pending.validationCounts, before.validationCounts);
            assert.equal(await readFile(join(workspace.path, "source.txt"), "utf8"), "after\n");
        } else {
            await plans.unlock(args.writer);
            const observed = await loadPlanActionEvidence(root, plan.id);
            assert.equal(observed.kind, "success");
            const confirmed = await preparePlanWorktreeReset(project, current);
            const result = await executePlanAction(root, {
                planId: plan.id,
                action: "reset_worktree",
                expectedRevision: observed.evidence.revision,
                expectedStatus: observed.evidence.status,
                expectedWorktree: observed.evidence.worktree,
                confirmedWorktreeRevision: confirmed.revision,
            });
            assert.equal(result.kind, "success", result.message);
            const reset = await reopened.get(plan.id);
            assert.equal(reset.state.status, "draft");
            assert.equal(reset.validationCounts, undefined);
            assert.equal(await readFile(join(workspace.path, "source.txt"), "utf8"), "before\n");
        }
    });
}

function coreValidation(cwd: string) {
    const statuses: string[] = [];
    const reviewed: string[] = [];
    let active: ActiveExecutionWorkflow | null = null;
    const onReview = { run: () => {} };
    function runReviewer<K extends IsolatedAgentSessionRequest["kind"]>(
        request: Extract<IsolatedAgentSessionRequest, { kind: K }>,
    ): Promise<Extract<IsolatedAgentSessionOutcome, { kind: K }>>;
    function runReviewer(request: IsolatedAgentSessionRequest): Promise<IsolatedAgentSessionOutcome> {
        assert.equal(request.kind, "reviewer");
        reviewed.push(request.review.fullDiff);
        onReview.run();
        return Promise.resolve({
            kind: "reviewer",
            outcome: "completed",
            usedDiffTool: false,
            trustedOpaqueMcpReview: true,
            reviewOutcome: { outcome: "approved", approved: true, feedback: "", findings: [], advisories: [] },
        });
    }
    const ports: ValidationLoopPorts = {
        git: projectGit,
        localCI: {
            run: () => Promise.resolve({ kind: "completed", exitCode: 0, check: { coverage: "full" }, output: "" }),
        },
        session: {
            cwd,
            assertLive() {},
            getActiveWorkflow: () => active,
            setActiveWorkflow(next) {
                active = next;
            },
            releaseActiveAgent() {},
            rememberPosition() {},
            clearPosition() {},
            getCurrentProgress: () => undefined,
            setCurrentProgress() {},
            emitStatus(message) {
                statuses.push(message);
            },
            emitAssistantMessage() {},
            requestInteraction: () => Promise.resolve({ outcome: "approved" }),
            registerActiveInteraction() {},
            unregisterActiveInteraction() {},
            runIndependentRepairTurn: () => assert.fail("Unexpected repair"),
            continueLastRepairTurn: () => assert.fail("Unexpected repair continuation"),
            runIsolatedAgentSession: runReviewer,
            getAgentDisplayName: (name) => name,
            handoffVerifiedPublication: async () => {},
            runPostVerificationHandoffs: async () => {},
        },
    };
    const runtime = { kind: "core" as const, session: ports.session, bindPorts: () => ports };
    return { ports, runtime, statuses, reviewed, onReview };
}

async function directDelivery(root: string) {
    await workflowExecutionPreferences.update(root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
}

test("CORE-PUB-25: Core independent repair retries a rejected seal without a pause", async (t) => {
    const { root, git, args } = await gitValidationFixture(t);
    await directDelivery(root);
    await writeFile(join(root, "source.txt"), "landing\n");
    git(root, "commit", "-qam", "Advance landing");
    setExactProjectCustomSetting("worktree_setup_command", "true", root);
    await publicationHooks(root, git)(
        "pre-commit",
        "grep -qx fixed source.txt || { echo formatter-out; echo formatter-err >&2; exit 1; }",
    );
    const { runtime, ports } = coreValidation(root);
    const prompts: string[] = [];
    ports.session.runIndependentRepairTurn = async ({ cwd, kind, userRequest }) => {
        assert.equal(kind, "publication");
        const text = prompts.length === 0 ? "resolved" : "fixed";
        prompts.push(userRequest);
        await writeFile(join(cwd, "source.txt"), `${text}\n`);
        git(cwd, "add", "source.txt");
        return { completed: true, report: "Staged the fix." };
    };
    const result = await runValidationAttempt({ ...args, runtime });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /formatter-out[\s\S]*formatter-err/);
    assert.equal(git(root, "show", "main:source.txt"), "fixed");
});

test("CORE-PUB-28: a fast-forward post-merge stray is saved and staging is removed", async (t) => {
    const { root, project, git, plan, args } = await gitValidationFixture(t);
    await directDelivery(root);
    await publicationHooks(root, git)(
        "post-merge",
        'if test "$(git rev-parse --abbrev-ref HEAD)" = HEAD; then printf "stray\\n" > stray.txt; fi',
    );
    const { runtime, statuses } = coreValidation(root);
    const result = await runValidationAttempt({ ...args, runtime });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(result.preservedFiles?.length, 1);
    const path = result.preservedFiles![0]!;
    assert.ok(statuses.includes(`Leftover files were saved at ${path}.`));
    assert.equal(await readFile(join(path, "stray.txt"), "utf8"), "stray\n");
    assert.equal(git(root, "ls-tree", "main", "stray.txt"), "");
    await assert.rejects(readdir(join(project.path, "staging", plan.id)), { code: "ENOENT" });
});

test("CORE-PUB-26: Staging preserves hook strays and proceeds on the same attempt", async (t) => {
    const { root, project, git, plans, plan, args } = await gitValidationFixture(t);
    await directDelivery(root);
    const { runtime, statuses } = coreValidation(root);
    await publicationHooks(root, git)(
        "post-checkout",
        `printf 'stray tracked\n' > source.txt
printf 'stray untracked\n' > stray.txt`,
    );
    const result = await runValidationAttempt({ ...args, runtime });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(result.preservedFiles?.length, 1);
    const path = result.preservedFiles![0]!;
    assert.ok(path.startsWith(join(project.path, "staging-preserved", plan.id) + "/"));
    assert.ok(statuses.includes(`Leftover files were saved at ${path}.`));
    const saved = await plans.get(plan.id);
    const json = await plans.deliveryReport(plan.id);
    assert.ok(json);
    const report = parseDeliveryReport(json);
    assert.ok(report?.rows.find(({ label }) => label === "Merge")?.detail.includes(path));
    assert.equal(await readFile(join(path, "source.txt"), "utf8"), "stray tracked\n");
    assert.equal(await readFile(join(path, "stray.txt"), "utf8"), "stray untracked\n");
    assert.equal(git(root, "show", "main:source.txt"), "after");
    assert.equal(git(root, "ls-tree", "main", "stray.txt"), "");
    assert.equal(saved.validationCounts?.ciRuns, 1);
});

for (const driftAt of [
    "code review",
    "offer",
    "CI limit",
    "reviewer",
    "repair dispatch",
    "CI",
    "repeated CI",
    "publish",
    "publish HEAD",
] as const) {
    test(`An edit after Code Review re-enters validation in the same run: ${driftAt}`, async (t) => {
        const { root, git, plans, workspace, plan, args } = await gitValidationFixture(t);
        await directDelivery(root);
        setExactProjectCustomSetting("codereview", driftAt === "offer" ? "ask" : "always", root);
        const { ports, runtime, reviewed, onReview } = coreValidation(root);
        const before = git(root, "rev-parse", "main");
        const codeReviews: string[] = [];
        let ciRuns = 0;
        let changed = false;
        let staleOffer = false;
        function drift() {
            assert.equal(git(root, "rev-parse", "main"), before);
            if (driftAt === "publish HEAD") git(workspace.path, "commit", "--allow-empty", "-qm", "Concurrent commit");
            else writeFileSync(join(workspace.path, "source.txt"), `new candidate ${ciRuns}\n`);
            changed = true;
        }
        if (driftAt === "repeated CI") await workflowValidationCommand.save(root, "printf 'again\\n' >> source.txt");
        ports.localCI.run = async () => {
            ciRuns++;
            if (driftAt === "repeated CI") {
                const checked = await workflowValidationCommand.run({
                    cwd: workspace.path,
                    settingsPolicy: "exact-project",
                });
                assert.notEqual(checked.kind, "command_missing");
                if (checked.kind === "command_missing") throw new Error("Missing test verification command.");
                changed = true;
                return checked;
            }
            if (driftAt === "CI" && !changed) drift();
            return {
                kind: "completed",
                check: { coverage: "full" },
                output: "",
                exitCode: !changed && (driftAt === "CI limit" || driftAt === "repair dispatch") ? 1 : 0,
            };
        };
        onReview.run = () => {
            if (driftAt === "reviewer" && !changed) drift();
        };
        ports.session.requestInteraction = (interaction) => {
            if (interaction.type === "code_review") {
                codeReviews.push(interaction._meta?.diffText ?? "");
                if (driftAt === "code review" && !changed) drift();
                return Promise.resolve({ outcome: "approved" });
            }
            if (driftAt === "CI limit" && !changed) {
                drift();
                return Promise.resolve({ outcome: "selected", value: "stop" });
            }
            assert.equal(driftAt, "offer");
            if (!changed) {
                drift();
                staleOffer = true;
                return Promise.resolve({ outcome: "selected", value: "skip" });
            }
            return Promise.resolve({ outcome: "selected", value: "open" });
        };
        ports.session.runSavedRepairTurn = async (request) => {
            if (driftAt === "repair dispatch") drift();
            await request.prepareDispatch?.();
            await request.recordDispatch?.();
            assert.notEqual(driftAt, "repair dispatch", "Stale repair dispatched");
            return { completed: true, report: "Attempted the CI repair." };
        };
        ports.session.emitStatus = (message) => {
            if (
                (driftAt === "publish" || driftAt === "publish HEAD") &&
                !changed &&
                message.startsWith("Publishing the validated")
            )
                drift();
        };
        const result = await runValidationAttempt({ ...args, runtime });
        assert.ok(changed);
        const saved = await plans.get(plan.id);
        assert.equal(saved.validationCounts?.ciRuns, driftAt === "CI limit" ? CI_REPAIR_CYCLES + 2 : 2);
        if (driftAt === "repeated CI") {
            assert.equal(result.kind, "paused");
            assert.match(result.reason ?? "", /changed while the validation command ran/);
            assert.equal(reviewed.length, 0);
            assert.equal(git(root, "rev-parse", "main"), before);
        } else {
            assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
            assert.equal(codeReviews.length, ["code review", "publish", "publish HEAD"].includes(driftAt) ? 2 : 1);
            assert.equal(
                reviewed.length,
                ["offer", "code review", "publish", "publish HEAD", "reviewer"].includes(driftAt) ? 2 : 1,
            );
            assert.equal(staleOffer, driftAt === "offer");
            const landed = git(root, "show", "main:source.txt");
            assert.equal(landed, driftAt === "publish HEAD" ? "after" : `new candidate ${ciRuns - 1}`);
            assert.ok(reviewed.at(-1)?.includes(`+${landed}`));
            assert.ok(codeReviews.at(-1)?.includes(`+${landed}`));
        }
        if (driftAt === "repair dispatch") assert.equal(saved.validationCounts?.ciRepairs ?? 0, 0);
    });
}

test("CORE-VAL-24: a repair report after drift starts review of the new candidate", async (t) => {
    const { repair, complete, git, root, workspace, args, project, plan, target, source } =
        await conflictRepairWithHook(t, "true");
    await writeFile(join(workspace.path, "source.txt"), "landing\n");
    await assert.rejects(readValidationHostRepairDiff({ ...args, identity: repair.identity }), ValidationHostRejected);
    const reviewer = request(await complete(repair), "reviewer");
    assert.match(reviewer.fullDiff, /\+landing/);
    assert.deepEqual(request(await complete(repair), "reviewer").identity, reviewer.identity);
    assert.equal(git(root, "rev-parse", "main"), target);
    const parent = join(project.path, "staging-preserved", plan.id);
    const [saved] = await readdir(parent);
    assert.ok(saved);
    const preserved = join(parent, saved, "checkout");
    assert.equal(git(preserved, "rev-parse", "MERGE_HEAD"), source);
    assert.equal(git(preserved, "show", ":source.txt"), "resolved");
});

for (const mode of ["before checkpoint on restart", "after checkpoint on restart", "during publication"] as const) {
    const sameCall = mode === "during publication";
    const checkpointSaved = mode !== "before checkpoint on restart";
    test(`${sameCall ? "R3-9" : "CORE-VAL-24"}: source drift ${mode} revalidates and publishes`, async (t) => {
        const { root, git, target, source, workspace, project, plan, args, advance, approve, review, saved } =
            await reviewedPublication(t, "staging_merge");
        const decision = request(await advance(verdict(review, { approved: true })), "decision");
        const stage = join(project.path, "staging", plan.id);
        const metadata = join(project.path, "plans", plan.name, plan.id + ".json");
        const cancellation = new AbortController();
        let reachedMerge = false;
        Object.defineProperty(cancellation.signal, "throwIfAborted", {
            value() {
                if (reachedMerge) return;
                const current: Plan = JSON.parse(readFileSync(metadata, "utf8"));
                const checkpoint = readValidationCheckpoint(current);
                if (
                    Boolean(checkpoint?.stagingMerge) !== checkpointSaved ||
                    !existsSync(join(stage, ".git")) ||
                    !existsSync(join(git(stage, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"))
                )
                    return;

                assert.equal(checkpoint?.sealedSource?.commit, source);
                assert.equal(checkpoint?.stagingMerge?.commit, undefined);
                assert.equal(git(stage, "rev-parse", "MERGE_HEAD"), source);
                reachedMerge = true;
                if (sameCall) {
                    writeFileSync(join(workspace.path, "source.txt"), "updated during staging\n");
                } else {
                    cancellation.abort();
                    throw cancellation.signal.reason;
                }
            },
        });
        const publication = runValidationAttempt({
            ...args,
            runtime: { kind: "host", signal: cancellation.signal },
            hostResume: {
                kind: "decision",
                identity: decision.identity,
                answer: { outcome: "approved" },
            },
        });
        if (!sameCall) {
            await assert.rejects(publication, ValidationHostShutdown);
            const oldCheckpoint = readValidationCheckpoint(await saved());
            assert.equal(oldCheckpoint?.sealedSource?.commit, source);
            assert.equal(Boolean(oldCheckpoint?.stagingMerge), checkpointSaved);
            assert.equal(oldCheckpoint?.stagingMerge?.commit, undefined);
            assert.equal(git(stage, "rev-parse", "MERGE_HEAD"), source);
            await writeFile(join(workspace.path, "source.txt"), "updated during staging\n");
        }
        const next = request(await (sameCall ? publication : advance()), "reviewer");
        assert.equal(reachedMerge, true);
        assert.match(next.fullDiff, /\+updated during staging/);
        assert.equal(git(root, "rev-parse", "main"), target);
        request(await approve(next), "recorder");
        assert.equal(git(root, "show", "main:source.txt"), "updated during staging");
        assert.equal((await saved()).validationCounts?.ciRuns, 2);
        const preserved = join(project.path, "staging-preserved", plan.id);
        const [old] = await readdir(preserved);
        assert.ok(old);
        assert.equal(git(join(preserved, old, "checkout"), "rev-parse", "MERGE_HEAD"), source);
    });
}

test("CORE-VAL-24: a reviewer response for a changed candidate starts validation again", async (t) => {
    const { workspace, advance, review, saved } = await reviewedPublication(t, "source_seal");
    await writeFile(join(workspace.path, "source.txt"), "changed candidate\n");
    const next = request(await advance(verdict(review, { approved: true })), "reviewer");
    assert.notDeepEqual(next.identity, review.identity);
    assert.match(next.fullDiff, /\+changed candidate/);
    assert.equal((await saved()).validationCounts?.ciRuns, 2);
});

test("CORE-VAL-24: a Code Review answer for a changed candidate cannot approve publication", async (t) => {
    const { root, git, target, workspace, approveCode, advance, review, saved } = await reviewedPublication(
        t,
        "staging_merge",
    );
    const decision = request(await advance(verdict(review, { approved: true })), "decision");
    await writeFile(join(workspace.path, "source.txt"), "unreviewed change\n");
    const next = request(await approveCode(decision), "reviewer");
    assert.match(next.fullDiff, /\+unreviewed change/);
    assert.equal(git(root, "rev-parse", "main"), target);
    assert.equal((await saved()).validationCounts?.ciRuns, 2);
});

test("live publication repair settles completion and revalidates before publishing a new candidate", async (t) => {
    const { git, root, workspace, args, source, plans, plan } = await conflictRepairWithHook(t, "true");
    await directDelivery(root);
    const { runtime, ports, reviewed } = coreValidation(root);
    const operations: string[] = [];
    ports.session.restoreExecutionAgentAfterRepair = () => {
        operations.push("restore");
        return Promise.resolve();
    };
    ports.session.runIndependentRepairTurn = async () => {
        await writeFile(join(workspace.path, "source.txt"), "landing\n");
        return {
            completed: true,
            report: "Staged the resolution.",
            completionClaim: { settle: () => operations.push("settle"), release: () => operations.push("release") },
        };
    };
    const result = await runValidationAttempt({ ...args, runtime });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.deepEqual(operations, ["settle", "restore"]);
    assert.equal(ports.session.getActiveWorkflow()?.validationRepairGeneration, undefined);
    assert.equal((await plans.get(plan.id)).validationCounts?.ciRuns, 2);
    assert.match(reviewed[0] ?? "", /\+landing/);
    const preserved = result.preservedFiles?.[0];
    assert.ok(preserved);
    assert.equal(git(preserved, "rev-parse", "MERGE_HEAD"), source);
    assert.equal(git(preserved, "show", ":source.txt"), "resolved");
    assert.equal(git(root, "show", "main:source.txt"), "landing");
});

test("CORE-PUB-26: a push retry preserves staging strays and delivers the accepted resolution", async (t) => {
    const remote = await mkdtemp(join(tmpdir(), "runwield-staging-remote-"));
    t.after(() => rm(remote, { recursive: true, force: true }));
    const bare = join(remote, "origin.git");
    const { git, repair, complete, advance, target, source, saved } = await conflictRepairWithHook(
        t,
        "true",
        undefined,
        bare,
    );
    const hook = join(bare, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.equal(git(repair.cwd, "rev-parse", "MERGE_HEAD"), source);
    assert.equal(git(repair.cwd, "show", ":source.txt"), "resolved");
    const failed = await complete(repair);
    assert.equal(failed.kind, "paused");
    assert.match(failed.reason ?? "", /pre-receive hook declined/);
    const accepted = git(repair.cwd, "rev-parse", "HEAD");
    await mkdir(join(repair.cwd, ".wld"), { recursive: true });
    await writeFile(join(repair.cwd, ".wld", "dependency"), "installed\n");
    await writeFile(join(repair.cwd, "source.txt"), "stray after rejection\n");
    await rm(hook);
    const retried = await advance();
    assert.equal(retried.kind, "verified", retried.reason ?? "Expected verified delivery.");
    const preserved = retried.preservedFiles?.[0];
    assert.ok(preserved);
    assert.equal(await readFile(join(preserved, "source.txt"), "utf8"), "stray after rejection\n");
    assert.equal(existsSync(repair.cwd), false);
    assert.equal(git(bare, "rev-parse", "main"), accepted);
    assert.equal(git(bare, "show", "-s", "--format=%P", "main"), `${target} ${source}`);
    assert.equal(git(bare, "show", "main:source.txt"), "resolved");
    assert.equal((await saved()).validationCounts?.ciRuns, 1);
});

test("CORE-PUB-26: an unavailable preservation path leaves staging unchanged", async (t) => {
    const { root, project, git, plan, args } = await gitValidationFixture(t);
    await directDelivery(root);
    const { runtime, statuses } = coreValidation(root);
    const target = git(root, "rev-parse", "main");
    const stage = join(project.path, "staging", plan.id);
    const parent = join(project.path, "staging-preserved");
    await mkdir(parent);
    await writeFile(join(parent, plan.id), "cannot create directory\n");
    await publicationHooks(root, git)(
        "post-checkout",
        `printf 'stray tracked\n' > source.txt
printf 'stray untracked\n' > stray.txt`,
    );
    const paused = await runValidationAttempt({ ...args, runtime });
    assert.equal(paused.kind, "paused");
    assert.ok(!statuses.some((message) => message.startsWith("Leftover files were saved")));
    assert.equal(git(root, "rev-parse", "main"), target);
    assert.equal(git(stage, "rev-parse", "HEAD"), target);
    assert.equal(await readFile(join(stage, "source.txt"), "utf8"), "stray tracked\n");
    assert.equal(await readFile(join(stage, "stray.txt"), "utf8"), "stray untracked\n");
});

const reviewTestFiles = ["alpha.test.ts", "beta.test.ts", "claimed.test.ts", "detached.test.ts"];

async function affectedPlanFixture(t: TestContext, settings?: PlanSettings) {
    const repo = await gitValidationFixture(
        t,
        "# Plan\n\n## Verification Plan\n### Scenarios\n- **CLAIM-1** Verify the recorded outcome.\n",
        undefined,
        settings,
    );
    const { root, project, workspace, git, args } = repo;
    const log = join(project.path, "arguments.log");
    const failFull = join(project.path, "fail-full");
    const failAffected = join(project.path, "fail-affected");
    const script = `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
for test in "$@"; do
  if [ "$test" = detached.test.ts ] && [ -e '${failFull}' ]; then exit 1; fi
  if [ "$test" = alpha.test.ts ] && [ -e '${failAffected}' ]; then exit 1; fi
done
`;
    await Promise.all([
        writeFile(join(workspace.path, "check.sh"), script),
        writeFile(join(workspace.path, "alpha.ts"), "export function onlyAlphaAffected() { return 1; }\n"),
        writeFile(join(workspace.path, "beta.ts"), "export function onlyBetaAffected() { return 1; }\n"),
        writeFile(
            join(workspace.path, "alpha.test.ts"),
            'import { onlyAlphaAffected } from "./alpha";\ntest("alpha", () => onlyAlphaAffected());\n',
        ),
        writeFile(
            join(workspace.path, "beta.test.ts"),
            'import { onlyBetaAffected } from "./beta";\ntest("beta", () => onlyBetaAffected());\n',
        ),
        writeFile(join(workspace.path, "claimed.test.ts"), 'test("CLAIM-1: check the outcome", () => true);\n'),
        writeFile(join(workspace.path, "detached.test.ts"), 'test("detached", () => true);\n'),
    ]);
    git(workspace.path, "add", ".");
    git(workspace.path, "commit", "-qm", "Add tests and implementation");
    await workflowValidationCommand.save(root, `sh check.sh ${reviewTestFiles.join(" ")}`);
    setExactProjectCustomSetting("affected_tests_command", "sh check.sh {tests}", root);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    return {
        ...repo,
        failFull,
        failAffected,
        advance: (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume }),
        readRuns: async () =>
            (await readFile(log, "utf8"))
                .trim()
                .split("\n")
                .map((line) => line.split(" ").sort()),
        change: (name: "alpha" | "beta", value: number) =>
            writeFile(
                join(workspace.path, `${name}.ts`),
                `export function only${name === "alpha" ? "Alpha" : "Beta"}Affected() { return ${value}; }\n`,
            ),
    };
}

function affectedReviewVerdict(
    review: Extract<ValidationHostRequest, { kind: "reviewer" }>,
    outcome: NonNullable<Extract<ValidationHostResume, { kind: "reviewer" }>["outcome"]>,
): ValidationHostResume {
    const read = createReviewDiffReader({
        full: review.fullDiff,
        repair: review.repairDiff,
        inherited: review.inherited,
    });
    const diff = review.requiredScope === "full" ? review.fullDiff : review.repairDiff;
    const paths = [...diff.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)].map(([, path]) => path);
    return {
        kind: "reviewer",
        identity: review.identity,
        outcome,
        coverage: paths.map((path) => {
            const { coverage } = read({ command: "show", path, scope: review.requiredScope });
            assert.ok(coverage, `No review coverage for ${path}`);
            return coverage;
        }),
    };
}

test("a source-seal hook repair reruns the full Verification Command", async (t) => {
    const repo = await affectedPlanFixture(t);
    await workflowExecutionPreferences.update(repo.root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    await repo.change("alpha", 2);
    const first = request(await repo.advance(), "reviewer");
    const install = publicationHooks(repo.root, repo.git);
    await install("pre-commit", "echo 'Fix alpha before sealing' >&2; exit 1");
    const repair = request(await repo.advance(affectedReviewVerdict(first, { approved: true })), "repair");
    assert.match(repair.prompt, /Fix alpha before sealing/);
    await repo.change("alpha", 3);
    await install("pre-commit", "true");
    request(await repo.advance(finishRepair(repair)), "reviewer");
    assert.deepEqual(await repo.readRuns(), [reviewTestFiles, reviewTestFiles]);
});

test("CORE-VAL-12: a review repair runs affected tests", async (t) => {
    const repo = await affectedPlanFixture(t);
    setExactProjectCustomSetting("codereview", "always", repo.root);
    const first = request(await repo.advance(), "reviewer");
    assert.match(first.prompt, /tagged; suite passed/);
    const repair1 = request(
        await repo.advance(affectedReviewVerdict(first, { approved: false, findings: [{ title: "Fix alpha" }] })),
        "repair",
    );
    await repo.change("alpha", 2);
    const second = request(await repo.advance(finishRepair(repair1)), "reviewer");
    assert.match(second.prompt, /tagged; no test result/);
    assert.doesNotMatch(second.prompt, /tagged; suite passed/);
    const repair2 = request(
        await repo.advance(
            affectedReviewVerdict(second, {
                approved: false,
                findings: [
                    {
                        id: "R1-1",
                        title: "Still fix alpha",
                        status: "fix_rejected",
                        rejectionReason: "Regression remains.",
                    },
                ],
            }),
        ),
        "repair",
    );
    await repo.change("beta", 2);
    const third = request(await repo.advance(finishRepair(repair2)), "reviewer");
    const owner = request(
        await repo.advance(
            affectedReviewVerdict(third, {
                approved: true,
                findings: [{ id: "R1-1", title: "Fixed", status: "fix_confirmed" }],
            }),
        ),
        "decision",
    );
    const ownerRepair = request(
        await repo.advance({
            kind: "decision",
            identity: owner.identity,
            answer: { outcome: "feedback", message: "Make the final adjustment." },
        }),
        "repair",
    );
    await repo.change("beta", 3);
    const nextOwner = request(await repo.advance(finishRepair(ownerRepair)), "decision");
    assert.equal(
        (await repo.advance({ kind: "decision", identity: nextOwner.identity, answer: { outcome: "approved" } })).kind,
        "verified",
    );
    assert.deepEqual(await repo.readRuns(), [
        reviewTestFiles,
        ["alpha.test.ts", "claimed.test.ts"],
        ["alpha.test.ts", "beta.test.ts", "claimed.test.ts"],
        ["alpha.test.ts", "beta.test.ts", "claimed.test.ts"],
    ]);
    const report = parseDeliveryReport((await repo.plans.deliveryReport(repo.plan.id))!);
    const row = report.rows.find(({ label }) => label === "Mechanical tests / CI");
    assert.equal(row?.outcome, "Passed (affected tests)");
    assert.match(row.detail, /3 affected test files.*An earlier full run passed/);
    assert.equal(report.validationCounts?.ciRuns, 4);
});

for (const firstFailure of ["full", "affected"] as const) {
    test(`CORE-VAL-13: a failed check requires a full run (${firstFailure} failure)`, async (t) => {
        const repo = await affectedPlanFixture(t);
        await writeFile(repo.failFull, "The suite-only test must fail.");
        let firstRepair;
        if (firstFailure === "affected") {
            await rm(repo.failFull);
            const reviewer = request(await repo.advance(), "reviewer");
            const reviewRepair = request(
                await repo.advance(
                    affectedReviewVerdict(reviewer, { approved: false, findings: [{ title: "Fix alpha" }] }),
                ),
                "repair",
            );
            await repo.change("alpha", 2);
            await writeFile(repo.failAffected, "Only the affected run should see this.");
            firstRepair = request(await repo.advance(finishRepair(reviewRepair)), "repair");
            await rm(repo.failAffected);
            await writeFile(repo.failFull, "The suite-only test must fail.");
        } else {
            firstRepair = request(await repo.advance(), "repair");
        }
        await repo.change("beta", 3);
        const due = await runValidationAttempt({
            ...repo.args,
            hostResume: finishRepair(firstRepair),
            singleStep: true,
        });
        assert.equal(due.continueValidation, true);
        await repo.plans.unlock(repo.args.writer);
        const writer = await openPlanStore(repo.project).plans.lock(repo.plan.id, "restart for full check");
        const repair = request(await runValidationAttempt({ ...repo.args, writer }), "repair");
        assert.notEqual(repair.identity.repairGeneration, firstRepair.identity.repairGeneration);
        assert.deepEqual(
            await repo.readRuns(),
            firstFailure === "affected"
                ? [reviewTestFiles, ["alpha.test.ts", "claimed.test.ts"], reviewTestFiles]
                : [reviewTestFiles, reviewTestFiles],
        );
    });
}

for (const legacyStep of ["repair", "ci"] as const) {
    test(`CORE-VAL-13: a saved legacy Quick Fix at ${legacyStep} reruns the failed full check`, async (t) => {
        const repo = await affectedPlanFixture(t, { classification: "QUICK_FIX" });
        repo.git(repo.root, "merge", "--ff-only", repo.git(repo.workspace.path, "rev-parse", "HEAD"));
        await repo.change("alpha", 2);
        setExactProjectCustomSetting("mechanicalValidation", "full", repo.root);
        await writeFile(repo.failFull, "Only the full check can catch the failure.");
        const firstRepair = request(await repo.advance(), "repair");
        await repo.change("beta", 3);
        if (legacyStep === "ci") {
            const due = await runValidationAttempt({
                ...repo.args,
                hostResume: finishRepair(firstRepair),
                singleStep: true,
            });
            assert.equal(due.continueValidation, true);
        }
        const plan = await repo.plans.get(repo.plan.id);
        const checkpoint = readValidationCheckpoint(plan);
        assert.equal(checkpoint?.step, legacyStep);
        assert.equal(checkpoint.ciFailure, undefined);
        checkpoint.quickFixRequiresFull = undefined;
        for (const entry of checkpoint.deliveryEvidence) entry.coverage = undefined;
        await repo.plans.saveValidationCheckpoint(repo.args.writer, JSON.stringify(checkpoint), planRevision(plan));
        setExactProjectCustomSetting("mechanicalValidation", "auto", repo.root);
        await repo.plans.unlock(repo.args.writer);
        const writer = await openPlanStore(repo.project).plans.lock(repo.plan.id, "resume legacy Quick Fix");
        const next = await runValidationAttempt({
            ...repo.args,
            writer,
            hostResume: legacyStep === "repair" ? finishRepair(firstRepair) : undefined,
        });
        request(next, "repair");
        assert.deepEqual(await repo.readRuns(), [reviewTestFiles, reviewTestFiles]);
    });
}

test("the CI limit names the affected failure after a passing full check", async (t) => {
    const repo = await affectedPlanFixture(t);
    await writeFile(repo.failFull, "Fail the first full checks.");
    let result = await repo.advance();
    for (let round = 1; round <= 3; round++) {
        if (round === 3) await rm(repo.failFull);
        result = await repo.advance(finishRepair(request(result, "repair")));
    }
    const review = request(result, "reviewer");
    const repair = request(
        await repo.advance(affectedReviewVerdict(review, { approved: false, findings: [{ title: "Fix alpha" }] })),
        "repair",
    );
    await repo.change("alpha", 2);
    await writeFile(repo.failAffected, "Fail the affected check.");
    const limit = request(await repo.advance(finishRepair(repair)), "decision");
    assert.equal(limit.identity.key, "ci_limit");
    const prompt = limit.interaction.prompt;
    assert.ok(prompt);
    assert.match(prompt, /affected tests failed/i);
    assert.doesNotMatch(prompt, /Verification Command/);
    assert.deepEqual((await repo.readRuns()).slice(-2), [reviewTestFiles, ["alpha.test.ts", "claimed.test.ts"]]);
});

test("CORE-VAL-16: a Plan is delivered with checks off", async (t) => {
    const { root, project, plans, plan, args } = await gitValidationFixture(t);
    setExactProjectCustomSetting("mechanicalValidation", "off", root);
    setExactProjectCustomSetting("workflowMetrics", true, root);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    const reviewer = request(await runValidationAttempt(args), "reviewer");
    assert.equal((await plans.get(plan.id)).validationCounts?.ciRuns ?? 0, 0);
    const delivered = await runValidationAttempt({ ...args, hostResume: verdict(reviewer, { approved: true }) });
    assert.equal(delivered.kind, "verified", delivered.reason ?? "Expected delivery.");
    const report = parseDeliveryReport((await plans.deliveryReport(plan.id))!);
    const row = report.rows.find(({ label }) => label === "Mechanical tests / CI");
    assert.equal(row?.outcome, "Skipped");
    assert.equal(row.tone, "neutral");
    assert.equal(report.validationCounts?.ciRuns ?? 0, 0);
    assert.ok(!report.validationEvidence?.some(({ kind }) => kind === "ci"));
    const journal = await readFile(workflowMetrics.projects.journalPath(project.root), "utf8");
    assert.doesNotMatch(journal, /"event":"verification_command_completed"/);
});

test("CORE-VAL-19: turning checks off releases a failed check", async (t) => {
    const { root, project, workspace, plans, plan, args } = await gitValidationFixture(t);
    const { checks } = await countCheckRuns(project);
    setExactProjectCustomSetting("mechanicalValidation", "off", workspace.path);
    const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    let result = await advance();
    for (let n = 0; n < 3; n++) result = await advance(finishRepair(request(result, "repair")));
    assert.equal(request(result, "decision").identity.key, "ci_limit");
    assert.equal(await checks(), 4);
    const previous = (await plans.get(plan.id)).validationCounts;
    setExactProjectCustomSetting("mechanicalValidation", "off", root);
    await plans.unlock(args.writer);
    const reopened = openPlanStore(project).plans;
    const writer = await reopened.lock(plan.id, "resume with checks off");
    request(await runValidationAttempt({ ...args, writer }), "reviewer");
    assert.equal(await checks(), 4);
    const saved = await reopened.get(plan.id);
    assert.deepEqual(saved.validationCounts, previous);
    const checkpoint = readValidationCheckpoint(saved);
    assert.equal(checkpoint?.deliveryEvidence.at(-1)?.kind, "ci-skip");
    assert.equal(checkpoint?.ciFailure, undefined);
});

test("an independent edit after a review repair forces a full Plan check", async (t) => {
    const repo = await affectedPlanFixture(t);
    const review = request(await repo.advance(), "reviewer");
    const repair = request(
        await repo.advance(affectedReviewVerdict(review, { approved: false, findings: [{ title: "Fix alpha" }] })),
        "repair",
    );
    await repo.change("alpha", 2);
    const due = await runValidationAttempt({ ...repo.args, hostResume: finishRepair(repair), singleStep: true });
    assert.equal(due.continueValidation, true);
    await repo.change("beta", 3);
    request(await repo.advance(), "reviewer");
    assert.deepEqual(await repo.readRuns(), [reviewTestFiles, reviewTestFiles]);
});
