import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { approvalHash, openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { parseDeliveryReport } from "./delivery-report.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import {
    ValidationHostShutdown,
    type ValidationHostRequest,
    type ValidationHostResume,
    type WorkflowValidationResult,
} from "./host-contract.ts";
import type { ValidationAttemptCheckpoint } from "./validation-attempt.ts";
import { readValidationHostRequest, runValidationAttempt } from "./validation-supervisor.ts";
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

async function gitValidationFixture(t: TestContext, body = "# Plan\n\nUpdate source.txt.", implementation = "after\n") {
    const root = await mkdtemp(join(tmpdir(), "runwield-validation-worktree-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Validation test");
    await writeFile(join(root, "source.txt"), "before\n");
    await writeFile(join(root, ".gitignore"), ".ci-cache/\n.wld/\n");
    git(root, "add", "source.txt", ".gitignore");
    git(root, "commit", "-qm", "Base");
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "changes", body });
    const writer = await plans.lock(plan.id, "test");
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    const workspace = await projectGit.prepareWorktree(project, plan.id, "main");
    await plans.start(writer, planRevision(approved), {
        mode: "worktree",
        baseBranch: "main",
        baseCommit: git(root, "rev-parse", "HEAD"),
        baselineTree: git(root, "rev-parse", "HEAD^{tree}"),
    });
    await writeFile(join(workspace.path, "source.txt"), implementation);
    git(workspace.path, "commit", "-qam", "Implementation");
    const implemented = await plans.advance(writer, {
        type: "implement",
        commit: git(workspace.path, "rev-parse", "HEAD"),
    });
    setExactProjectCustomSetting("codereview", "none", root);
    const args = {
        projectRoot: root,
        planName: plan.name,
        writer,
        expectedExecutionId: implemented.state.executionId,
        runtime: { kind: "host" as const },
    };
    return { root, git, project, plans, plan, workspace, args };
}

test("validation tells the user to restore a missing local target and resumes the saved CI repair", async (t) => {
    const { root, git, plans, plan, workspace, args } = await gitValidationFixture(t);
    await workflowValidationCommand.save(root, "grep -qx fixed source.txt");
    const repair = request(await runValidationAttempt(args), "repair");
    const head = git(workspace.path, "rev-parse", "HEAD");
    git(root, "update-ref", "refs/remotes/origin/main", "refs/heads/main");
    git(root, "branch", "-m", "main", "primary");

    const paused = await runValidationAttempt(args);
    assert.equal(paused.kind, "paused");
    assert.match(paused.reason ?? "", /Review target is unavailable: refs\/heads\/main\. Restore the recorded target/);
    assert.equal((await plans.get(plan.id)).state.status, "implemented");
    assert.equal(git(workspace.path, "rev-parse", "HEAD"), head);

    git(root, "branch", "main", "refs/remotes/origin/main");
    assert.deepEqual(request(await runValidationAttempt(args), "repair").identity, repair.identity);
});

test("confirmed delivery records failed and passing CI, the repair, and both review outcomes", async (t) => {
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
    const review = parseDeliveryReport(json).rows.find(({ label }) => label === "AI Code Review");
    assert.equal(review?.outcome, "Handed to user");
});

test("a report storage failure leaves confirmed delivery verified", async (t) => {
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
    assert.equal(git(root, "show", "main:source.txt"), "after");
});

test("Git validation checks the execution worktree and rejects incomplete or stale reviews", async (t) => {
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
    assert.equal(outdated.kind, "failed");
    assert.equal((await plans.get(plan.id)).state.publication.status, "pending");
    const afterCommit = request(await runValidationAttempt(args), "reviewer");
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
    assert.equal(stale.kind, "failed");
    assert.equal((await plans.get(plan.id)).state.publication.status, "pending");
    const updated = request(await runValidationAttempt(args), "reviewer");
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

test("validation checks and reviews the files again when a publication commit hook changes them", async (t) => {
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
    const second = request(await approveCodeReview(first), "reviewer");
    assert.match(second.fullDiff, /\+formatted/);
    assert.equal(readFileSync(join(gitDir, "checked"), "utf8"), "unformatted\nformatted\n");
    assert.equal((await plans.get(plan.id)).state.publication.status, "pending");
    assert.equal(git(root, "show", "main:source.txt"), "before");
    const published = await approveCodeReview(second);
    assert.equal(published.kind, "verified", published.reason ?? "Expected verified delivery.");
    const delivery = (await plans.get(plan.id)).state.publication;
    assert.ok(delivery.status === "published");
    assert.equal(git(root, "show", `${delivery.commit}:source.txt`), "formatted");
});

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
