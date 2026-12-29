import assert from "node:assert/strict";
import { stat, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects, projectGit } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { parseDeliveryReport } from "@runwield/workflow/delivery-report";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import type {
    HostTurnValidationResult,
    ValidationHostRequest,
    ValidationHostResume,
} from "@runwield/workflow/host-contract";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";

const repository = defineCommittedGitFixture({ "README.md": "# Test Project\n", ".gitignore": ".wld/\n" });
const report = "Updated the shipping instructions in the external handbook. Check the Shipping page.";

interface FixtureOptions {
    autoRecord?: boolean;
    classification?: "QUICK_FIX";
}

async function fixture(t: TestContext, { autoRecord = false, classification }: FixtureOptions = {}) {
    const root = await repository.checkout();
    const project = await projects.open(root);
    const store = openPlanStore(project);
    const plan = await store.plans.write({
        name: "external-update",
        body: "# Plan\n\nUpdate the handbook.",
        ...(classification && { settings: { classification } }),
    });
    t.after(async () => {
        const tree = await projectGit.worktree(project, plan.id);
        if (tree) await git(root, ["worktree", "remove", "--force", tree.path]);
        await rm(root, { recursive: true, force: true });
    });
    await store.plans.approve(plan.id, approvalHash(plan.body));
    const head = await git(root, ["rev-parse", "HEAD"]);
    const marker = join(root, "checks-ran");
    const workflow = await openCheckoutWorkflow({ cwd: root, planName: plan.name, planId: plan.id });
    const attempt = await workflow.startOrResume();
    const { executionCwd: cwd, worktreeBranch: branch, executionId } = attempt.state;
    assert.ok(cwd && branch && executionId);
    await attempt.acceptCompletion({ executionReport: report });
    setExactProjectCustomSetting("codereview", "always", root);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: autoRecord });
    await workflowValidationCommand.save(root, `touch '${marker}'`, "exact-project");
    return {
        ...store,
        root,
        cwd,
        branch,
        head,
        marker,
        attempt,
        plan: () => store.plans.get(plan.id),
        reopen: async () => {
            await attempt.release();
            const reopened = await openCheckoutWorkflow({ cwd: root, planName: plan.name, planId: plan.id });
            return reopened.resumeAttempt({ attemptId: executionId });
        },
    };
}

function request<K extends ValidationHostRequest["kind"]>(result: HostTurnValidationResult, kind: K) {
    assert.equal(result.kind, "host_request", JSON.stringify(result));
    assert.equal(result.request.kind, kind);
    return result.request as Extract<ValidationHostRequest, { kind: K }>;
}

function answer(decision: Extract<ValidationHostRequest, { kind: "decision" }>, value = "verify") {
    return { kind: "decision" as const, identity: decision.identity, answer: { outcome: "selected" as const, value } };
}

test("CORE-VAL-12: owner confirms a Plan with no repository changes", async (t) => {
    const f = await fixture(t, { autoRecord: true });
    const decision = request(await f.attempt.advanceHostValidation(), "decision");
    assert.equal(decision.interaction.type, "select");
    assert.ok(decision.interaction.prompt?.includes(report));
    assert.match(decision.interaction.prompt ?? "", /No repository files changed/);
    assert.deepEqual(
        decision.interaction.options?.map(({ label }) => label),
        ["Mark verified", "Send follow-up to Engineer", "Come back later"],
    );
    const recorder = request(await f.attempt.answerInteraction(answer(decision)), "recorder");
    const result = await f.attempt.continueHostValidation({
        kind: "recorder",
        identity: recorder.identity,
        sections: JSON.stringify({ title: "External handbook", summary: report }),
    });
    assert.equal(result.kind, "verified");
    assert.equal(result.completionMode, "user_verified");
    assert.equal(result.warning, undefined);
    const saved = await f.plan();
    assert.equal(saved.state.status, "user_verified");
    assert.equal(saved.state.completion?.kind, "user");
    assert.ok(saved.state.completion.note.includes(report));
    assert.match(saved.state.completion.note, /confirmed completion without repository changes/);
    assert.equal(saved.state.publication.status, "pending");
    assert.equal(saved.state.validation.status, "pending");
    assert.equal((await f.workRecords.list()).length, 1);
    assert.equal(result.workRecord?.completionMode, "user_verified");
    assert.equal(await git(f.root, ["rev-parse", "HEAD"]), f.head);
    await assert.rejects(stat(f.marker), { code: "ENOENT" });
    await assert.rejects(stat(f.cwd), { code: "ENOENT" });
    assert.equal(await git(f.root, ["branch", "--list", f.branch]), "");
    assert.equal(saved.validationCheckpoint, undefined);
    const json = await f.plans.deliveryReport(saved.id);
    assert.ok(json);
    const delivery = parseDeliveryReport(json);
    assert.equal(delivery.heading, "User Verified");
    assert.equal(delivery.checkedCommit, undefined);
    assert.equal(delivery.deliveredCommit, undefined);
    assert.equal(
        delivery.rows.filter(
            ({ outcome, detail }) => outcome === "Not run" && /no repository files changed/i.test(detail),
        ).length,
        4,
    );
    assert.ok(delivery.rows.find(({ label }) => label === "User verification")?.detail.includes(report));
});

test("CORE-VAL-13: the no-change question survives a restart", async (t) => {
    const f = await fixture(t, { autoRecord: true });
    const original = request(await f.attempt.advanceHostValidation(), "decision");
    const cancel: ValidationHostResume = {
        kind: "decision",
        identity: original.identity,
        answer: { outcome: "canceled" },
    };
    assert.equal((await f.attempt.answerInteraction(cancel)).kind, "paused");
    assert.deepEqual(request(await f.attempt.advanceHostValidation(), "decision"), original);
    assert.equal((await f.attempt.answerInteraction(answer(original, "stop"))).kind, "paused");
    const reopened = await f.reopen();
    const restored = request(await reopened.advanceHostValidation(), "decision");
    assert.deepEqual(restored, original);
    assert.equal((await f.plan()).state.status, "implemented");
    await assert.rejects(stat(f.marker), { code: "ENOENT" });
    assert.equal((await f.workRecords.list()).length, 0);

    const decision = answer(restored);
    const recorder = request(await reopened.answerInteraction(decision), "recorder");
    const completed = (await f.plan()).state.completion;
    const restarted = await f.reopen();
    assert.deepEqual(request(await restarted.answerInteraction(decision), "recorder"), recorder);
    const submission = {
        kind: "recorder" as const,
        identity: recorder.identity,
        sections: JSON.stringify({ title: "External handbook", summary: report }),
    };
    assert.equal((await restarted.continueHostValidation(submission)).kind, "verified");
    assert.equal((await (await f.reopen()).answerInteraction(decision)).kind, "verified");
    assert.deepEqual((await f.plan()).state.completion, completed);
    assert.equal((await f.workRecords.list()).length, 1);
});

test("CORE-VAL-14: new changes void a no-change confirmation", async (t) => {
    const f = await fixture(t);
    const question = request(await f.attempt.advanceHostValidation(), "decision");
    await writeFile(join(f.cwd, "added.txt"), "New repository work\n");
    const response = answer(question);
    await f.attempt.preflightHostValidation(response);
    const review = request(await f.attempt.answerInteraction(response), "reviewer");
    assert.match(review.fullDiff, /New repository work/);
    assert.equal((await f.plan()).state.status, "implemented");
    await stat(f.marker);
    const approval = request(
        await f.attempt.continueHostValidation({
            kind: "reviewer",
            identity: review.identity,
            outcome: { approved: true },
            coverage: [{ scope: "full", path: "added.txt", start: 0, end: Buffer.byteLength(review.fullDiff) }],
        }),
        "decision",
    );
    assert.equal(approval.interaction.type, "code_review");
    const result = await f.attempt.answerInteraction({
        kind: "decision",
        identity: approval.identity,
        answer: { outcome: "approved" },
    });
    assert.equal(result.kind, "verified", JSON.stringify(result));
    assert.equal(result.completionMode, "publication");
    assert.equal((await f.plan()).state.publication.status, "published");
});

test("CORE-VAL-14: Core checks for changes after the owner answers an open prompt", async (t) => {
    await withRuntimeCommandFixture("no-change-core-stale-", async ({ setModelResponseFactories }) => {
        const f = await fixture(t);
        await f.attempt.release();
        setModelResponseFactories([
            () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "new-work.txt" })),
            () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
        ]);
        const plan = await f.plan();
        const store = openFileSessionStore();
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        try {
            const { sessionId } = await runtime.createSession({ cwd: f.root });
            let reviewed = false;
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: () => true,
                async requestInteraction(request) {
                    if (request.type === "select") {
                        assert.ok(request.prompt?.includes(report));
                        await writeFile(join(f.cwd, "new-work.txt"), "File added while the owner was deciding.");
                        return { outcome: "selected", value: "verify" };
                    }
                    assert.equal(request.type, "code_review");
                    reviewed = true;
                    return { outcome: "canceled" };
                },
            });
            const result = await runtime.runValidation(sessionId, {
                planName: plan.name,
                triageMeta: { planId: plan.id },
            });
            assert.equal(result?.kind, "paused", JSON.stringify(result));
            assert.equal((await f.plan()).state.completion, null);
            assert.ok(reviewed);
            await stat(f.marker);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});

for (const addsFile of [false, true]) {
    test(`owner follow-up ${addsFile ? "with new files starts checks" : "without new files asks again"}`, async (t) => {
        const f = await fixture(t);
        const before = await f.plan();
        const question = request(await f.attempt.advanceHostValidation(), "decision");
        const prompt = request(await f.attempt.answerInteraction(answer(question, "engineer_follow_up")), "decision");
        const instruction = "Check whether the handbook needs another note.";
        const repair = request(
            await f.attempt.answerInteraction({
                kind: "decision",
                identity: prompt.identity,
                answer: { outcome: "text", value: instruction },
            }),
            "repair",
        );
        assert.ok(repair.prompt.includes(instruction));
        assert.equal((await f.plan()).state.validation.status, "pending");
        if (addsFile) await writeFile(join(f.cwd, "added.txt"), "New files from follow-up.\n");
        const followUp = "Checked the note in the external handbook.";
        const response: ValidationHostResume = { kind: "task_completed", identity: repair.identity, report: followUp };
        const resumed = await f.attempt.continueHostValidation(response);
        const after = await f.plan();
        assert.equal(after.validationCounts?.ciRepairs ?? 0, before.validationCounts?.ciRepairs ?? 0);
        assert.equal(after.validationCounts?.aiRepairs ?? 0, before.validationCounts?.aiRepairs ?? 0);
        assert.equal(after.validationCounts?.fullReviews ?? 0, before.validationCounts?.fullReviews ?? 0);
        if (addsFile) {
            request(resumed, "reviewer");
            await stat(f.marker);
        } else {
            const next = request(resumed, "decision");
            assert.notDeepEqual(next.identity, question.identity);
            assert.ok(next.interaction.prompt?.includes(followUp));
            await assert.rejects(stat(f.marker), { code: "ENOENT" });
        }
    });
}

test("a Core host that cannot ask pauses without verifying or running checks", async (t) => {
    await withRuntimeCommandFixture("no-change-core-", async ({ setModelResponseFactory }) => {
        setModelResponseFactory(() => assert.fail("Validation must not start an Agent."));
        const f = await fixture(t);
        await f.attempt.release();
        const plan = await f.plan();
        const store = openFileSessionStore();
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        try {
            const { sessionId } = await runtime.createSession({ cwd: f.root });
            const validate = () =>
                runtime.runValidation(sessionId, { planName: plan.name, triageMeta: { planId: plan.id } });
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: () => false,
                requestInteraction: () => assert.fail("The host cannot display an interaction."),
            });
            const result = await validate();
            assert.equal(result?.kind, "paused", JSON.stringify(result));
            assert.equal((await f.plan()).state.status, "implemented");
            await assert.rejects(stat(f.marker), { code: "ENOENT" });

            let questions = 0;
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: (type) => type === "select",
                requestInteraction(request) {
                    questions++;
                    assert.ok(request.prompt?.includes(report));
                    return Promise.resolve({ outcome: "selected", value: "verify" });
                },
            });
            assert.equal((await validate())?.kind, "verified");
            assert.equal(questions, 1);
            assert.equal((await f.plan()).state.status, "user_verified");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});

test("cleanup preserves ignored files and reports why the User Verified worktree remains", async (t) => {
    const f = await fixture(t);
    const decision = request(await f.attempt.advanceHostValidation(), "decision");
    const ignored = join(f.cwd, ".wld", "my-private-note.txt");
    await Bun.write(ignored, "Keep this note.\n");
    const result = await f.attempt.answerInteraction(answer(decision));
    assert.equal(result.kind, "verified");
    assert.match(result.warning ?? "", /Could not clean up.*Preserved at/);
    assert.equal(await readFile(ignored, "utf8"), "Keep this note.\n");
    assert.equal((await f.plan()).state.status, "user_verified");
    assert.equal(await git(f.root, ["branch", "--list", f.branch, "--format=%(refname:short)"]), f.branch);
});

test("a saved Quick Fix with no diff still runs Project checks", async (t) => {
    const f = await fixture(t, { classification: "QUICK_FIX" });
    const approval = request(await f.attempt.advanceHostValidation(), "decision");
    assert.equal(approval.interaction.type, "code_review");
    await stat(f.marker);
    assert.equal((await f.plan()).state.completion, null);
});
