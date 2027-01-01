import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { approvalHash, openPlanStore, PlanInUse, planBodyHash, planRevision, type Plan } from "@runwield/plan-store";
import { captureWorktreeTree, planWorkspace, projectGit, projects } from "@runwield/projects";
import { RuntimeEventTypes, type RuntimeSystemStatusEvent } from "@runwield/session-runtime/events";
import { readSessionArtifact } from "@runwield/session-runtime/read-session-artifact";
import { cleanDeliveredPlan } from "@runwield/workflow/delivered-cleanup";
import { resolvePlanTarget } from "@runwield/workflow/plan-target";
import { ensurePlanBranch } from "@runwield/workflow/plan-branch";
import { parseDeliveryReport } from "@runwield/workflow/delivery-report";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { openNativeWorkRecordRecording } from "@runwield/session-runtime/host/work-records";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createSlicerFinalizeTool } from "@runwield/session-runtime/slicer";
import { toolRegistry, type ReviewFindingInput, type ToolParameters } from "@runwield/tools";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import {
    confirmReviewedEpicDelivery,
    reconcileEpicDelivery,
    runEpicIntegrationGate,
    type EpicGateHost,
} from "@runwield/workflow/epic-integration";
import { isEpicRepair } from "@runwield/workflow/epic-child-policy";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import type { ValidationLocalCIOptions } from "@runwield/workflow/host-contract";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { configureFixtureIdentity, defineGitFixture, git } from "../../git-test-fixture.ts";

const context = {} as ExtensionToolContext;
const gitFixture = defineGitFixture(async (cwd) => {
    await writeFile(join(cwd, ".gitignore"), ".wld/\n");
    await writeFile(join(cwd, "feature.txt"), "base\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "Base"]);
});
const draft = {
    executionAgent: "engineer" as const,
    collaborationRecommendation: "autonomous" as const,
    affectedPaths: ["feature.txt"],
    content: "# Scope\n\nChange feature.txt.",
};

async function fixture(t: TestContext, body = "# Integration Plan") {
    const root = await gitFixture.checkout();
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const epic = await plans.write({ name: "project", type: "epic", body });
    const writer = await plans.lock(epic.id, "review");
    try {
        await plans.approve(epic.id, approvalHash(epic.body), writer);
        await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
    } finally {
        await plans.unlock(writer);
    }
    const slicer = createSlicerFinalizeTool({ cwd: root, planName: epic.name });
    t.after(async () => {
        for (const entry of await plans.list()) {
            const tree = await projectGit.worktree(project, entry.id).catch(() => undefined);
            if (tree) await git(root, ["worktree", "remove", "--force", tree.path]).catch(() => undefined);
        }
        await rm(root, { recursive: true, force: true });
    });
    return { root, project, plans, epic, slicer };
}

function withClaims(body: string, ...ids: string[]): string {
    return [body, "", "## Verification Plan", "### Scenarios", ...ids.map((id) => `- **${id}** Check ${id}.`)].join(
        "\n",
    );
}

async function decompose(
    slicer: Awaited<ReturnType<typeof fixture>>["slicer"],
    children: { name: string; body: string }[],
) {
    const result = await slicer.execute(
        "finalize",
        {
            confirmation: "The user approved these slices.",
            children: children.map(({ name, body }, index) => ({
                ...draft,
                title: name,
                summary: `Deliver ${name}`,
                order: index + 1,
                dependencies: [],
                content: body,
            })),
        },
        undefined,
        undefined,
        context,
    );
    assert.equal(result.details.error, "");
}

async function verifyChildByUser(plans: Awaited<ReturnType<typeof fixture>>["plans"], name: string) {
    const child = await plans.get(name);
    const writer = await plans.lock(child.id, "user verification");
    try {
        await plans.advance(writer, {
            type: "user_verify",
            at: new Date().toISOString(),
            note: "Verified on the Epic.",
        });
    } finally {
        await plans.unlock(writer);
    }
}

type EpicReviewerRequest = Parameters<EpicGateHost["runReviewer"]>[0];
type EpicReviewerAnswer = ToolParameters<"review_complete">;

function gateHost(review: (request: EpicReviewerRequest) => EpicReviewerAnswer | void): EpicGateHost {
    return {
        emitStatus() {},
        registerActiveInteraction() {},
        unregisterActiveInteraction() {},
        requestInteraction: () => Promise.resolve({ outcome: "canceled" }),
        runReviewer(request) {
            const { report } = toolRegistry.get("review_complete").prepare(review(request) ?? { approved: true });
            assert.ok(report.accepted);
            return Promise.resolve({
                kind: "reviewer",
                outcome: "completed",
                reviewOutcome: report.details,
                usedDiffTool: false,
                trustedOpaqueMcpReview: false,
            });
        },
    };
}

const gateChecks = {
    async run(options: ValidationLocalCIOptions) {
        assert.equal(options.affectedSince, undefined, "The Epic gate must request the full command.");
        const result = await workflowValidationCommand.run({ ...options, settingsPolicy: "exact-project" });
        if (result.kind === "command_missing") throw new Error("The Epic check command is missing.");
        return result;
    },
};

test("CORE-EPIC-1: saves scenario results at the Epic head with every claim source", async (t) => {
    const { root, project, plans, epic, slicer } = await fixture(t, withClaims("# Integration Plan", "EPIC-1"));
    await decompose(slicer, [
        { name: "child-a", body: withClaims("# Child A", "EPIC-1", "A-1") },
        { name: "child-b", body: withClaims("# Child B", "B-1") },
    ]);
    for (const name of ["child-a", "child-b"]) {
        const child = await plans.get(name);
        await plans.approve(child.id, approvalHash(child.body));
        const workflow = await openCheckoutWorkflow({ cwd: root, planId: child.id, planName: child.name });
        const attempt = await workflow.startOrResume();
        try {
            const { executionCwd, executionId, writer } = attempt.state;
            assert.ok(executionCwd && executionId && writer);
            await writeFile(join(executionCwd, `${name}.txt`), `${name} delivered\n`);
            if (name === "child-a") {
                setExactProjectCustomSetting("test_results_path", "gate-results.xml", executionCwd);
                await git(executionCwd, ["add", "-f", ".wld/settings.json"]);
            }
            await attempt.acceptCompletion({});
            await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
            await plans.advance(writer, { type: "set_status", status: "reviewed" });
            await publishValidatedPlan(project, writer, executionId, approvalHash(child.body), {
                expectedTree: await captureWorktreeTree(executionCwd),
            });
            await finishPlanPublication(project, writer, executionId, approvalHash(child.body));
        } finally {
            await attempt.release();
        }
    }
    const tree = await projectGit.worktree(project, epic.id);
    assert.ok(tree);
    const head = await git(tree.path, ["rev-parse", "HEAD"]);
    setExactProjectCustomSetting("codereview", "none", root);
    setExactProjectCustomSetting("test_results_path", "wrong-results.xml", root);
    // Give the filesystem clock time to advance past the command's start timestamp before writing the report.
    await workflowValidationCommand.save(
        root,
        `test -f child-a.txt && test -f child-b.txt && sleep 0.1 && printf '%s\n' '<testsuite><testcase name="EPIC-1: combined" /><testcase name="A-1: delivered" /></testsuite>' > gate-results.xml`,
    );
    let reviewerRequest = "";
    const result = await runEpicIntegrationGate({
        projectRoot: root,
        epicPlanName: epic.id,
        host: gateHost((request) => {
            reviewerRequest = request.userRequest;
        }),
        localCI: gateChecks,
    });
    assert.equal(result.kind, "passed", JSON.stringify(result));
    const json = await plans.deliveryReport(epic.id);
    assert.ok(json);
    const report = parseDeliveryReport(json);
    assert.equal(report.checkedCommit, head);
    assert.deepEqual(
        report.scenarios?.toSorted((a, b) => a.id.localeCompare(b.id)),
        [
            {
                id: "A-1",
                result: "test passed",
                sources: ["child-a"],
                matches: [{ name: "A-1: delivered", className: "", status: "passed" }],
            },
            { id: "B-1", result: "no tagged test", sources: ["child-b"], matches: [] },
            {
                id: "EPIC-1",
                result: "test passed",
                sources: ["Epic", "child-a"],
                matches: [{ name: "EPIC-1: combined", className: "", status: "passed" }],
            },
        ],
    );
    const table = reviewerRequest.split("## Scenario evidence\n")[1] ?? "";
    assert.match(table, /EPIC-1 \| test passed \| EPIC-1: combined \(passed\) \| Epic, child-a/);
    assert.match(table, /A-1 \| test passed \| A-1: delivered \(passed\) \| child-a/);
    assert.match(table, /B-1 \| no tagged test \| — \| child-b/);
});

test("the Epic gate runs again at the same commit after a confirmed no-change repair child", async (t) => {
    const { root, project, plans, epic, slicer } = await fixture(t);
    await decompose(slicer, [{ name: "child", body: draft.content }]);
    await verifyChildByUser(plans, "child");
    const tree = await projectGit.worktree(project, epic.id);
    assert.ok(tree);
    const head = await git(tree.path, ["rev-parse", "HEAD"]);
    const transcript = join(root, "gate-runs");
    const external = join(project.path, "operations-note.md");
    setExactProjectCustomSetting("codereview", "none", root);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    await workflowValidationCommand.save(root, `git rev-parse HEAD >> '${transcript}'; test -f '${external}'`);
    const gate = () =>
        runEpicIntegrationGate({
            projectRoot: root,
            epicPlanName: epic.id,
            host: gateHost(() => {}),
            localCI: gateChecks,
        });
    const first = await gate();
    assert.equal(first.kind, "findings");
    const child = await plans.get(first.repairChild.childPlanName!);
    await plans.approve(child.id, approvalHash(child.body));
    const attempt = await (
        await openCheckoutWorkflow({ cwd: root, planId: child.id, planName: child.name })
    ).startOrResume();
    try {
        await writeFile(external, "The external prerequisite is now ready.\n");
        await attempt.acceptCompletion({ executionReport: `Check the note at ${external}.` });
        const requested = await attempt.advanceHostValidation();
        assert.equal(requested.kind, "host_request");
        assert.equal(requested.request.kind, "decision");
        assert.equal((await gate()).kind, "not_ready");
        const confirmed = await attempt.answerInteraction({
            kind: "decision",
            identity: requested.request.identity,
            answer: { outcome: "selected", value: "verify" },
        });
        assert.equal(confirmed.kind, "verified");
        assert.equal(confirmed.completionMode, "user_verified");
        assert.equal((await plans.get(child.id)).state.status, "user_verified");
    } finally {
        await attempt.release();
    }
    const next = await gate();
    assert.equal(next.kind, "passed", JSON.stringify(next));
    assert.equal(next.commit, head);
    assert.equal(await readFile(transcript, "utf8"), `${head}\n${head}\n`);
});

test("a gate setup failure saves no report or repair draft", async (t) => {
    const { root, plans, epic, slicer } = await fixture(t);
    await decompose(slicer, [{ name: "child", body: draft.content }]);
    await verifyChildByUser(plans, "child");
    setExactProjectCustomSetting("codereview", "none", root);
    setExactProjectCustomSetting("worktree_setup_command", "exit 23", root);
    await workflowValidationCommand.save(root, "true");
    const run = (host: EpicGateHost) =>
        runEpicIntegrationGate({
            projectRoot: root,
            epicPlanName: epic.id,
            host,
            localCI: gateChecks,
        });
    const result = await run(gateHost(() => assert.fail("The gate must pause before review.")));
    assert.equal(result.kind, "paused");
    assert.match(result.reason, /setup did not complete \(exit 23\)/);
    assert.equal(await plans.deliveryReport(epic.id), undefined);
    assert.deepEqual(
        (await plans.list()).filter((entry) => entry.parentId === epic.id).map(({ name }) => name),
        ["child"],
    );
    setExactProjectCustomSetting("worktree_setup_command", "true", root);
    assert.equal((await run(gateHost(() => undefined))).kind, "passed");
    assert.ok(await plans.deliveryReport(epic.id));
});

test("Slicer resolves forward child dependencies and publishes a child to the Epic branch", async (t) => {
    const { root, project, plans, epic, slicer } = await fixture(t);
    const rejected = await slicer.execute(
        "empty-confirmation",
        { confirmation: "", children: [{ ...draft, title: "first", summary: "First", order: 1, dependencies: [] }] },
        undefined,
        undefined,
        context,
    );
    assert.match(rejected.details.error, /confirmation/);
    assert.equal((await plans.list()).length, 1);
    const submitted = {
        confirmation: "The user approved these slices.",
        children: [
            { ...draft, title: "second", summary: "Second", order: 2, dependencies: ["first"] },
            { ...draft, title: "first", summary: "First", order: 1, dependencies: [] },
        ],
    };
    const finalized = await slicer.execute("finalize", submitted, undefined, undefined, context);
    assert.equal(finalized.details.error, "");
    const originalHead = await git(root, ["rev-parse", "main"]);
    const tree = await projectGit.worktree(project, epic.id);
    assert.ok(tree);
    const first = await plans.get("first");
    const second = await plans.get("second");
    assert.equal(first.parentId, epic.id);
    assert.deepEqual(second.dependencies, [first.id]);
    assert.equal(first.settings.targetBranch, undefined);
    assert.equal(await resolvePlanTarget(project, first), tree.branch);
    assert.equal((await plans.get(epic.id)).state.status, "in_progress");
    assert.equal((await reconcileEpicDelivery(root, epic.id)).gateReady, false);
    assert.equal((await slicer.execute("retry", submitted, undefined, undefined, context)).details.error, "");
    assert.equal((await plans.get("first")).id, first.id);

    await plans.approve(first.id, approvalHash(first.body));
    const workflow = await openCheckoutWorkflow({ cwd: root, planId: first.id, planName: first.name });
    const attempt = await workflow.startOrResume();
    const { executionCwd, executionId, writer } = attempt.state;
    assert.ok(executionCwd && executionId && writer);
    await writeFile(join(executionCwd, "feature.txt"), "delivered to Epic\n");
    await attempt.acceptCompletion({ executionReport: "Updated the Epic feature." });
    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
    await plans.advance(writer, { type: "set_status", status: "reviewed" });
    const candidate = await captureWorktreeTree(executionCwd);
    await publishValidatedPlan(project, writer, executionId, approvalHash(first.body), { expectedTree: candidate });
    await finishPlanPublication(project, writer, executionId, approvalHash(first.body));
    await attempt.release();
    assert.equal(await git(root, ["show", tree.branch + ":feature.txt"]), "delivered to Epic");
    assert.equal(await git(root, ["rev-parse", "main"]), originalHead);
    assert.equal((await reconcileEpicDelivery(root, epic.id)).gateReady, false);

    const user = await plans.lock(second.id, "user verifies");
    await plans.advance(user, {
        type: "user_verify",
        at: new Date().toISOString(),
        note: "Verified the remaining slice.",
    });
    await plans.unlock(user);
    assert.equal((await reconcileEpicDelivery(root, epic.id)).gateReady, true);
    setExactProjectCustomSetting("codereview", "none", root);
    await workflowValidationCommand.save(root, "grep -q 'delivered to Epic' feature.txt");
    let inspected = false;
    const host: EpicGateHost = {
        emitStatus() {},
        registerActiveInteraction() {},
        unregisterActiveInteraction() {},
        requestInteraction: () => Promise.resolve({ outcome: "canceled" }),
        runReviewer(request) {
            assert.equal(request.reviewerMode, "integration");
            assert.match(request.review?.fullDiff ?? "", /delivered to Epic/);
            inspected = true;
            const { report } = toolRegistry.get("review_complete").prepare({ approved: true });
            assert.ok(report.accepted);
            return Promise.resolve({
                kind: "reviewer",
                outcome: "completed",
                reviewOutcome: report.details,
                usedDiffTool: false,
                trustedOpaqueMcpReview: false,
            });
        },
    };
    const gate = await runEpicIntegrationGate({
        projectRoot: root,
        epicPlanName: epic.id,
        host,
        localCI: {
            async run({ cwd }) {
                const result = await workflowValidationCommand.run({ cwd, settingsPolicy: "exact-project" });
                if (result.kind === "command_missing") throw new Error("The Epic check command is missing.");
                return result;
            },
        },
    });
    assert.equal(gate.kind, "passed", JSON.stringify(gate));
    assert.equal(inspected, true);
    assert.equal((await plans.get(epic.id)).state.status, "reviewed");
    assert.equal(await confirmReviewedEpicDelivery(root, epic.id), false);
    await git(root, ["merge", "--ff-only", tree.branch]);
    const reviewed = await plans.get(epic.id);
    const reviewer = await plans.lock(epic.id, "Other Session");
    await assert.rejects(
        confirmReviewedEpicDelivery(root, epic.id, (owner) => {
            assert.equal(owner, "Other Session");
            return Promise.resolve(false);
        }),
        PlanInUse,
    );
    assert.deepEqual(await plans.checkWriter(reviewer), reviewed);

    assert.equal(
        await confirmReviewedEpicDelivery(root, epic.id, async (owner) => {
            assert.equal(owner, "Other Session");
            await git(root, ["reset", "--hard", originalHead]);
            return true;
        }),
        false,
    );
    assert.deepEqual(await plans.get(epic.id), reviewed);
    await git(root, ["merge", "--ff-only", tree.branch]);
    assert.equal(await confirmReviewedEpicDelivery(root, epic.id), true);
    assert.equal((await plans.get(epic.id)).state.status, "verified");
});

test("the Epic gate retains findings across repair and refuses a verdict that omits an open finding", async (t) => {
    const { root, project, plans, epic, slicer } = await fixture(t);
    const finalized = await slicer.execute(
        "finalize",
        {
            confirmation: "The user approved this slice.",
            children: [{ ...draft, title: "child", summary: "Implement the feature", order: 1, dependencies: [] }],
        },
        undefined,
        undefined,
        context,
    );
    assert.equal(finalized.details.error, "");
    const child = await plans.get("child");
    const finishChild = async (id: string) => {
        const writer = await plans.lock(id, "user verification");
        await plans.advance(writer, {
            type: "user_verify",
            at: new Date().toISOString(),
            note: "Verified on the Epic.",
        });
        await plans.unlock(writer);
    };
    await finishChild(child.id);
    const tree = await projectGit.worktree(project, epic.id);
    assert.ok(tree);
    await writeFile(join(tree.path, "feature.txt"), "broken integration\n");
    await git(tree.path, ["commit", "-am", "Child integration"]);
    setExactProjectCustomSetting("codereview", "none", root);
    await workflowValidationCommand.save(root, "true");

    const reviewItem = {
        title: "First seam",
        requirement: "Ship together",
        evidence: "The integration is broken.",
        status: "new" as const,
    };
    type ReviewerRequest = Parameters<EpicGateHost["runReviewer"]>[0];
    interface ReviewerAnswer {
        approved: boolean;
        findings?: ReviewFindingInput[];
    }
    const gate = (review: (request: ReviewerRequest) => Promise<ReviewerAnswer | undefined>) =>
        runEpicIntegrationGate({
            projectRoot: root,
            epicPlanName: epic.id,
            host: {
                emitStatus() {},
                registerActiveInteraction() {},
                unregisterActiveInteraction() {},
                requestInteraction: () => Promise.resolve({ outcome: "canceled" }),
                async runReviewer(request) {
                    const answer = await review(request);
                    const report = answer && toolRegistry.get("review_complete").prepare(answer).report;
                    if (report) assert.ok(report.accepted);
                    return {
                        kind: "reviewer",
                        outcome: "completed",
                        reviewOutcome: report ? report.details : null,
                        usedDiffTool: false,
                        trustedOpaqueMcpReview: false,
                    };
                },
            },
            localCI: {
                async run({ cwd }) {
                    const result = await workflowValidationCommand.run({ cwd, settingsPolicy: "exact-project" });
                    if (result.kind === "command_missing") throw new Error("The Epic check command is missing.");
                    return result;
                },
            },
        });
    const unanswered = await gate(() => Promise.resolve(undefined));
    assert.equal(unanswered.kind, "paused");
    assert.equal((await plans.get(epic.id)).validationCheckpoint, undefined);
    const stale = await gate(async () => {
        await git(tree.path, ["commit", "--allow-empty", "-m", "Move the Epic branch during review"]);
        return { approved: true };
    });
    assert.equal(stale.kind, "paused");
    assert.match(stale.reason, /changed during review/);
    assert.equal((await plans.get(epic.id)).validationCheckpoint, undefined);
    const oldHead = await git(tree.path, ["rev-parse", "HEAD"]);
    const first = await gate((request) => {
        assert.equal(request.reviewerMode, "integration");
        assert.match(request.review?.fullDiff ?? "", /broken integration/);
        return Promise.resolve({ approved: false, findings: [reviewItem] });
    });
    assert.equal(first.kind, "findings", JSON.stringify(first));
    const checkpoint = (await plans.get(epic.id)).validationCheckpoint;
    assert.ok(checkpoint);
    assert.equal(JSON.parse(checkpoint).checkedCommit, oldHead);
    assert.deepEqual(
        JSON.parse(checkpoint).ledger.items.map(({ id }: { id: string }) => id),
        ["R1-1"],
    );
    const repair = await plans.get(first.repairChild.childPlanName!);
    assert.equal(repair.parentId, epic.id);
    assert.equal(repair.settings.targetBranch, undefined);
    assert.equal(await resolvePlanTarget(project, repair), tree.branch);
    assert.equal(isEpicRepair(repair), true);
    assert.equal(isEpicRepair(child), false);
    assert.match(repair.body, /### R1-1[.:] First seam/);
    const firstReport = await plans.deliveryReport(epic.id);
    assert.ok(firstReport);
    const report = parseDeliveryReport(firstReport);
    assert.equal(report.checkedCommit, oldHead);
    assert.deepEqual(
        report.rows.map(({ label, outcome }) => [label, outcome]),
        [
            ["Project checks", "Passed"],
            ["Integration review (round 1)", "Findings"],
            ["Code Review", "Not run"],
            ["Scenarios", "None claimed"],
        ],
    );
    assert.match(report.rows[1].detail, /R1-1.*First seam/);
    assert.deepEqual(report.scenarios, []);
    await writeFile(join(tree.path, "repair.txt"), "fixed integration\n");
    await git(tree.path, ["add", "repair.txt"]);
    await git(tree.path, ["commit", "-m", "Deliver the repair"]);
    await finishChild(repair.id);
    let calls = 0;
    const second = await gate((request) => {
        assert.equal(request.reviewerMode, "integration_verify");
        assert.match(request.userRequest, /R1-1/);
        assert.match(request.review?.repairDiff ?? "", /repair.txt/);
        assert.doesNotMatch(request.review?.repairDiff ?? "", /diff --git a\/feature.txt/);
        calls++;
        return Promise.resolve(
            calls === 1
                ? { approved: true }
                : {
                      approved: true,
                      findings: [
                          { ...reviewItem, id: "R1-1", status: "fix_confirmed", evidence: "The repair connects it." },
                      ],
                  },
        );
    });
    assert.equal(second.kind, "passed", JSON.stringify(second));
    assert.equal(calls, 2);
    const completed = (await plans.get(epic.id)).validationCheckpoint;
    assert.ok(completed);
    assert.equal(JSON.parse(completed).ledger.items[0].status, "fix_confirmed");
    const secondReport = await plans.deliveryReport(epic.id);
    assert.ok(secondReport);
    const retried = parseDeliveryReport(secondReport);
    assert.equal(retried.checkedCommit, await git(tree.path, ["rev-parse", "HEAD"]));
    assert.equal(retried.rows.find(({ label }) => label === "Integration review (round 2)")?.outcome, "Passed");
});

for (const automatic of [false, true]) {
    test(`CORE-EPIC-3: ${automatic ? "automatic" : "manual"} gate pass links to the saved report in the Session`, async (t) => {
        await withRuntimeCommandFixture("epic-gate-report-", async ({ setModelResponseFactories }) => {
            const { root, plans, epic, slicer } = await fixture(t, withClaims("# Integration Plan", "EPIC-2"));
            await decompose(slicer, [{ name: "child", body: draft.content }]);
            setExactProjectCustomSetting("codereview", "none", root);
            await workflowExecutionPreferences.update(root, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            await workflowValidationCommand.save(root, "true");
            const store = openFileSessionStore();
            const runtime = createInteractiveSessionRuntime({ sessionStore: store });
            try {
                const { sessionId } = await runtime.createSession({ cwd: root });
                const statuses: RuntimeSystemStatusEvent[] = [];
                runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.SYSTEM_STATUS) statuses.push(event);
                });
                setModelResponseFactories([
                    ...(automatic
                        ? [
                              () =>
                                  fauxAssistantMessage(
                                      fauxToolCall("review_diff", { command: "show", path: "feature.txt" }),
                                  ),
                              () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                          ]
                        : []),
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                ]);
                if (automatic) {
                    const child = await plans.get("child");
                    await plans.approve(child.id, approvalHash(child.body));
                    const workflow = await openCheckoutWorkflow({ cwd: root, planId: child.id, planName: child.name });
                    const attempt = await workflow.startOrResume();
                    const { executionCwd } = attempt.state;
                    assert.ok(executionCwd);
                    await writeFile(join(executionCwd, "feature.txt"), "delivered to Epic\n");
                    await attempt.acceptCompletion({});
                    await attempt.release();
                    const result = await runtime.runValidation(sessionId, {
                        planName: child.name,
                        triageMeta: { planId: child.id },
                    });
                    assert.equal(result?.kind, "verified", JSON.stringify(result));
                } else {
                    await verifyChildByUser(plans, "child");
                    const result = await runtime.runEpicIntegrationGate(sessionId, { epicPlanName: epic.id });
                    assert.equal(result.kind, "passed", JSON.stringify(result));
                }
                const status = statuses.find(
                    ({ message }) => message === `Integration review passed for ${epic.name}.`,
                );
                assert.equal(status?.level, "success");
                assert.ok(status.artifactLink);
                const session = runtime.getSessionSnapshot(sessionId);
                assert.ok(session?.managed);
                const artifact = session.artifacts.find(
                    ({ artifactId }) => artifactId === status.artifactLink?.artifactId,
                );
                assert.ok(artifact);
                const opened = await readSessionArtifact(root, artifact, { projectId: session.managed.projectId });
                assert.match(opened.markdown, /Integration Gate Report/);
                assert.match(opened.markdown, /EPIC-2 \| no tagged test \| — \| Epic/);
                assert.equal((await plans.get(epic.id)).state.status, "reviewed");
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
}

test("opening a named Epic draft uses its integration branch from the first planning turn", async () => {
    await withRuntimeCommandFixture("named-epic-draft-", async (fixture) => {
        const { projectRoot: root, alternateRoot, setModelResponseFactories } = fixture;
        await git(root, ["init", "-b", "main"]);
        await configureFixtureIdentity(root);
        await git(root, ["commit", "--allow-empty", "-m", "Main"]);
        const main = await git(root, ["rev-parse", "HEAD"]);
        await git(root, ["clone", "--bare", root, alternateRoot]);
        await git(root, ["remote", "add", "origin", alternateRoot]);
        await git(root, ["fetch", "origin"]);
        await git(root, ["remote", "set-head", "origin", "main"]);
        await git(root, ["switch", "-c", "feature"]);
        await git(root, ["commit", "--allow-empty", "-m", "Feature"]);
        await git(root, ["branch", "-D", "main"]);
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const store = openFileSessionStore();
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        try {
            for (const [name, deliveryBranch, expected] of [
                ["default", undefined, "epic/default"],
                ["custom", "work/custom", "work/custom"],
            ] as const) {
                const epic = await plans.write({
                    name,
                    type: "epic",
                    body: "# Draft Epic",
                    settings: deliveryBranch ? { deliveryBranch } : {},
                });
                const { sessionId } = await runtime.createSession({ cwd: root });
                setModelResponseFactories([
                    async () => {
                        const tree = await projectGit.worktree(project, epic.id);
                        assert.ok(tree);
                        assert.equal(tree.branch, expected);
                        assert.equal(await git(tree.path, ["rev-parse", "HEAD"]), main);
                        assert.equal(await git(root, ["branch", "--list", "wld/*"]), "");
                        return fauxAssistantMessage(fauxText("Opened the Epic draft."));
                    },
                ]);
                const planned = await runtime.runPlanningAgent(sessionId, {
                    agentName: "architect",
                    intent: "resume",
                    planName: epic.name,
                    triageMeta: { planId: epic.id, classification: "PROJECT" },
                    initialRequest: "Inspect the draft.",
                });
                assert.equal(planned.outcome, "no_call");
                assert.equal(await runtime.getLastAssistantText(sessionId), "Opened the Epic draft.");
                await runtime.closeSession(sessionId);
            }
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});

for (const type of ["epic", "change"] as const) {
    test(`refreshing a reused ${type} branch keeps commits made before the draft was opened`, async () => {
        await withRuntimeCommandFixture(
            "reuse-named-draft-",
            async ({ projectRoot: root, setModelResponseFactories }) => {
                await git(root, ["init", "-b", "main"]);
                await configureFixtureIdentity(root);
                await git(root, ["commit", "--allow-empty", "-m", "Main"]);
                const project = await projects.open(root);
                const { plans } = openPlanStore(project);
                const plan = await plans.write({
                    name: "reused",
                    type,
                    body: "# Draft",
                    settings: { targetBranch: "main" },
                });
                const branch =
                    type === "epic"
                        ? "epic/reused"
                        : (
                              await ensurePlanBranch({
                                  projectRoot: root,
                                  planId: plan.id,
                                  planName: plan.name,
                                  sourceBranch: "main",
                              })
                          ).branch;
                await git(root, type === "epic" ? ["switch", "-c", branch] : ["switch", branch]);
                await writeFile(join(root, "saved.txt"), "Work already on the branch.\n");
                await git(root, ["add", "saved.txt"]);
                await git(root, ["commit", "-m", "Save draft work"]);
                const savedHead = await git(root, ["rev-parse", "HEAD"]);
                await git(root, ["switch", "main"]);
                const store = openFileSessionStore();
                const runtime = createInteractiveSessionRuntime({ sessionStore: store });
                try {
                    const { sessionId } = await runtime.createSession({ cwd: root });
                    setModelResponseFactories([() => fauxAssistantMessage(fauxText("Opened the draft."))]);
                    const planned = await runtime.runPlanningAgent(sessionId, {
                        agentName: type === "epic" ? "architect" : "planner",
                        intent: "resume",
                        planName: plan.name,
                        triageMeta: { planId: plan.id, classification: type === "epic" ? "PROJECT" : "PLANNED_CHANGE" },
                        initialRequest: "Inspect the draft.",
                    });
                    assert.equal(planned.outcome, "no_call");
                    await runtime.closeSession(sessionId);
                    const tree = await projectGit.worktree(project, plan.id);
                    assert.ok(tree);
                    assert.equal(tree.branch, branch);
                    assert.equal(await git(tree.path, ["rev-parse", "HEAD"]), savedHead);
                    await plans.approve(plan.id, approvalHash(plan.body));
                    if (type === "epic") {
                        const writer = await plans.lock(plan.id, "review");
                        try {
                            await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
                        } finally {
                            await plans.unlock(writer);
                        }
                        await decompose(createSlicerFinalizeTool({ cwd: root, planName: plan.name }), [
                            { name: "child", body: "Work" },
                        ]);
                        assert.equal(await git(tree.path, ["rev-parse", "HEAD"]), savedHead);
                    } else {
                        await git(root, ["commit", "--allow-empty", "-m", "Advance the target"]);
                        const targetHead = await git(root, ["rev-parse", "HEAD"]);
                        const workflow = await openCheckoutWorkflow({
                            cwd: root,
                            planId: plan.id,
                            planName: plan.name,
                        });
                        const attempt = await workflow.startOrResume();
                        try {
                            assert.equal(attempt.state.executionCwd, tree.path);
                            assert.equal(await git(tree.path, ["rev-parse", "HEAD^"]), targetHead);
                            assert.equal(await git(tree.path, ["log", "-1", "--format=%s"]), "Save draft work");
                        } finally {
                            await attempt.release();
                        }
                    }
                    assert.equal(await readFile(join(tree.path, "saved.txt"), "utf8"), "Work already on the branch.\n");
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                }
            },
        );
    });
}

for (const { family, automatic } of [
    { family: "epic", automatic: false },
    { family: "epic", automatic: true },
    { family: "sequence", automatic: false },
] as const) {
    test(`${family === "epic" && !automatic ? "CORE-EPIC-9: " : ""}the next ${family} child reads published sibling code after ${automatic ? "automatic continuation" : "manual load"} and reuses its checkout`, async () => {
        await withRuntimeCommandFixture(
            `planning-${family}-child-`,
            async ({ projectRoot: root, setModelResponseFactories }) => {
                await git(root, ["init", "-b", "main"]);
                await configureFixtureIdentity(root);
                await git(root, ["commit", "--allow-empty", "-m", "Initial"]);
                await git(root, ["switch", "-c", "feature/family"]);
                const project = await projects.open(root);
                const { plans } = openPlanStore(project);
                const parent = await plans.write({
                    name: "family",
                    type: family,
                    body: "# Family",
                    settings: { targetBranch: "feature/family" },
                });
                const author = await projectGit.createPlanningCheckout(project, {
                    sessionId: "planning-author",
                    targetBranch: "feature/family",
                    startCommit: await git(root, ["rev-parse", "HEAD"]),
                    planId: parent.id,
                });
                await plans.approve(parent.id, approvalHash(parent.body));
                if (family === "epic") {
                    const owner = await plans.lock(parent.id, "reviewer");
                    await plans.advance(owner, { type: "set_status", status: "ready_for_decomposition" });
                    await plans.unlock(owner);
                    const slicer = createSlicerFinalizeTool({ cwd: root, planName: parent.name });
                    const result = await slicer.execute(
                        "finalize",
                        {
                            confirmation: "Use these slices.",
                            children: [
                                {
                                    ...draft,
                                    title: "first",
                                    summary: "Publish the shared file",
                                    order: 1,
                                    dependencies: [],
                                },
                                {
                                    ...draft,
                                    title: "second",
                                    summary: "Use the shared file",
                                    order: 2,
                                    dependencies: ["first"],
                                },
                            ],
                        },
                        undefined,
                        undefined,
                        context,
                    );
                    assert.equal(result.details.error, "");
                    assert.equal((await projectGit.worktree(project, parent.id))?.path, author.path);
                    assert.equal((await plans.get(parent.id)).state.execution?.mode, "worktree");
                } else {
                    const first = await plans.write({
                        name: "first",
                        parentId: parent.id,
                        body: "Publish the shared file",
                    });
                    await plans.write({
                        name: "second",
                        parentId: parent.id,
                        body: "Use the shared file",
                        dependencies: [first.id],
                    });
                }
                const first = await plans.get("first");
                const second = await plans.get("second");
                if (family === "epic" && !automatic)
                    await plans.write({ id: second.id, settings: { targetBranch: `wld/${parent.id}` } });
                await plans.approve(first.id, approvalHash(first.body));
                const attempt = await (
                    await openCheckoutWorkflow({ cwd: root, planId: first.id, planName: first.name })
                ).startOrResume();
                const { executionCwd, writer, executionId } = attempt.state;
                assert.ok(executionCwd && writer && executionId);
                await writeFile(join(executionCwd, "sibling-output.txt"), "Only child A published this.\n");
                await attempt.acceptCompletion({});
                if (!automatic) {
                    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                    await plans.advance(writer, { type: "set_status", status: "reviewed" });
                    await publishValidatedPlan(project, writer, executionId, approvalHash(first.body), {
                        expectedTree: await captureWorktreeTree(executionCwd),
                    });
                    await finishPlanPublication(project, writer, executionId, approvalHash(first.body));
                }
                await attempt.release();
                const cleanUpFirst = async () => {
                    const publication = (await plans.get(first.id)).state.publication;
                    assert.ok(publication.status === "published");
                    assert.equal(await planWorkspace(project).hasUnpublishedWork(first.id, publication.commit), false);
                    await planWorkspace(project).discard(first.id);
                };
                if (!automatic) await cleanUpFirst();
                await git(root, ["switch", "main"]);

                const store = openFileSessionStore();
                const runtime = createInteractiveSessionRuntime({ sessionStore: store });
                try {
                    const { sessionId } = await runtime.createSession({ cwd: root });
                    let readPublishedCode = false;
                    const submitChild = family === "epic" && !automatic;
                    if (submitChild) {
                        runtime.setInteractionAdapter(sessionId, {
                            supportsInteraction: () => true,
                            async requestInteraction(request) {
                                assert.equal(request.type, "plan_review");
                                const tree = await projectGit.worktree(project, second.id);
                                assert.ok(tree);
                                assert.equal(tree.branch, "plan/second");
                                assert.equal(
                                    await git(tree.path, ["rev-parse", "HEAD"]),
                                    await git(root, ["rev-parse", "epic/family"]),
                                );
                                return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
                            },
                        });
                    }
                    setModelResponseFactories([
                        ...(automatic
                            ? [
                                  () =>
                                      fauxAssistantMessage(
                                          fauxToolCall("review_diff", { command: "show", path: "sibling-output.txt" }),
                                      ),
                                  () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                                  () =>
                                      fauxAssistantMessage(
                                          fauxToolCall("qa_checklist_generated", {
                                              checklistMarkdown:
                                                  "Manual verification steps for first\n- [ ] Read the shared file.",
                                          }),
                                      ),
                              ]
                            : []),
                        async () => {
                            if (automatic) await cleanUpFirst();
                            if (family === "epic") {
                                const tree = await projectGit.worktree(project, second.id);
                                assert.ok(tree);
                                assert.equal(tree.branch, "plan/second");
                                assert.equal(
                                    await git(tree.path, ["rev-parse", "HEAD"]),
                                    await git(root, ["rev-parse", "epic/family"]),
                                );
                                assert.equal(await git(root, ["branch", "--list", "wld/*"]), "");
                            }
                            return fauxAssistantMessage(fauxToolCall("read", { path: "sibling-output.txt" }));
                        },
                        ({ messages }) => {
                            const last = messages.at(-1);
                            assert.equal(last?.role, "toolResult", JSON.stringify(last));
                            assert.equal(last.toolName, "read", JSON.stringify(last));
                            assert.equal(last.isError, false, JSON.stringify(last));
                            assert.match(JSON.stringify(last.content), /Only child A published this\./);
                            readPublishedCode = true;
                            return submitChild
                                ? fauxAssistantMessage(fauxToolCall("write_plan", { id: second.id, mode: "review" }))
                                : fauxAssistantMessage(fauxText("The sibling code is here."));
                        },
                    ]);
                    if (automatic) {
                        setExactProjectCustomSetting("codereview", "none", root);
                        setExactProjectCustomSetting("generateManualQaChecklist", true, root);
                        await workflowExecutionPreferences.update(root, "project", {
                            key: "autoGenerateWorkRecords",
                            enabled: false,
                        });
                        await workflowValidationCommand.save(root, "true");
                        const completed = await runtime.runValidation(sessionId, {
                            planName: first.name,
                            triageMeta: { planId: first.id },
                        });
                        assert.equal(completed?.kind, "verified", JSON.stringify(completed));
                        assert.ok(completed?.epicContinuation);
                    } else {
                        const planned = await runtime.runPlanningAgent(sessionId, {
                            agentName: "planner",
                            intent: "resume",
                            planName: second.name,
                            triageMeta: { planId: second.id, classification: "PLANNED_CHANGE" },
                            initialRequest: "Read the shared file.",
                        });
                        assert.equal(planned.outcome, submitChild ? "saved" : "no_call");
                    }
                    assert.equal(readPublishedCode, true);
                    const plannedTree = await projectGit.worktree(project, second.id);
                    assert.ok(plannedTree && plannedTree.path !== author.path && plannedTree.path !== executionCwd);
                    if (!submitChild) await plans.approve(second.id, approvalHash(second.body));
                    const next = await (
                        await openCheckoutWorkflow({ cwd: root, planId: second.id, planName: second.name })
                    ).startOrResume();
                    assert.equal(next.state.executionCwd, plannedTree.path);
                    assert.equal(next.state.worktreeBaseBranch, family === "epic" ? "epic/family" : "feature/family");
                    if (submitChild) {
                        assert.equal(next.state.worktreeBranch, "plan/second");
                        const execution = (await plans.get(second.id)).state.execution;
                        assert.ok(execution?.mode === "worktree");
                        assert.equal(execution.landingBranch, "epic/family");
                        const { executionCwd, writer, executionId } = next.state;
                        assert.ok(executionCwd && writer && executionId);
                        await writeFile(join(executionCwd, "second-output.txt"), "Second child delivered.\n");
                        await next.acceptCompletion({});
                        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                        await plans.advance(writer, { type: "set_status", status: "reviewed" });
                        await publishValidatedPlan(project, writer, executionId, approvalHash(second.body), {
                            expectedTree: await captureWorktreeTree(executionCwd),
                        });
                        await finishPlanPublication(project, writer, executionId, approvalHash(second.body));
                        assert.equal((await cleanDeliveredPlan(project, writer)).kind, "removed");
                        assert.equal(await projectGit.worktree(project, second.id), undefined);
                        assert.equal(await git(root, ["branch", "--list", "plan/second", "wld/*"]), "");
                        assert.equal(
                            await git(root, ["show", "epic/family:second-output.txt"]),
                            "Second child delivered.",
                        );
                    }
                    assert.equal((await projectGit.worktree(project, parent.id))?.path, author.path);
                    await next.release();
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                }
            },
        );
    });
}

for (const mode of ["auto", "off"] as const) {
    test(`CORE-VAL-18: the Epic gate follows the validation mode (${mode})`, async (t) => {
        const { root, project, plans, epic, slicer } = await fixture(t, withClaims("# Integration Plan", "GATE-1"));
        await decompose(slicer, [{ name: "child", body: draft.content }]);
        await verifyChildByUser(plans, "child");
        const tree = await projectGit.worktree(project, epic.id);
        assert.ok(tree);
        await writeFile(join(tree.path, "gate.test.ts"), 'test("GATE-1: integration", () => true);\n');
        await git(tree.path, ["add", "."]);
        await git(tree.path, ["commit", "-m", "Add an integration test"]);
        setExactProjectCustomSetting("codereview", "none", root);
        setExactProjectCustomSetting("affected_tests_command", "false {tests}", root);
        const runsPath = join(project.path, "gate-runs");
        await workflowValidationCommand.save(root, `echo full >> '${runsPath}'`);
        setExactProjectCustomSetting("mechanicalValidation", mode, root);
        let prompt = "";
        const result = await runEpicIntegrationGate({
            projectRoot: root,
            epicPlanName: epic.id,
            localCI: gateChecks,
            host: gateHost(({ userRequest }) => {
                prompt = userRequest;
            }),
        });
        assert.equal(result.kind, "passed", JSON.stringify(result));
        const report = parseDeliveryReport((await plans.deliveryReport(epic.id))!);
        const row = report.rows.find(({ label }) => label === "Project checks");
        assert.equal(row?.outcome, mode === "auto" ? "Passed" : "Skipped");
        assert.equal(
            report.scenarios?.[0]?.result,
            mode === "auto" ? "tagged; suite passed" : "tagged; no test result",
        );
        if (mode === "off") {
            assert.match(prompt, /Project checks did not run/);
            assert.match(row.detail, /Project checks did not run/);
            assert.doesNotMatch(prompt, /Project checks passed/);
        } else {
            assert.match(prompt, /Project checks passed/);
        }
        if (mode === "off") await assert.rejects(readFile(runsPath, "utf8"), { code: "ENOENT" });
        else assert.equal(await readFile(runsPath, "utf8"), "full\n");
    });
}

test("a delivered Epic records its ordinary work and the lasting lesson from its integration repair", async (t) => {
    await withRuntimeCommandFixture(
        "epic-recording-journey-",
        async ({ setModelResponseFactories, setModelResponseFactory }) => {
            const { root, project, plans, epic, slicer } = await fixture(t);
            const { workRecords } = openPlanStore(project);
            await decompose(slicer, [{ name: "account", body: "# Account\n\nAdd saved account sign-in." }]);
            setExactProjectCustomSetting("codereview", "none", root);
            setExactProjectCustomSetting("generateManualQaChecklist", true, root);
            await workflowExecutionPreferences.update(root, "project", {
                key: "autoGenerateWorkRecords",
                enabled: true,
            });
            await workflowValidationCommand.save(root, "test -s feature.txt");
            const store = openFileSessionStore();
            const runtime = createInteractiveSessionRuntime({ sessionStore: store });
            try {
                const { sessionId } = await runtime.createSession({ cwd: root });
                const implement = async (plan: Plan, text: string) => {
                    await plans.approve(plan.id, approvalHash(plan.body));
                    const workflow = await openCheckoutWorkflow({ cwd: root, planId: plan.id, planName: plan.name });
                    const attempt = await workflow.startOrResume();
                    try {
                        const { executionCwd } = attempt.state;
                        assert.ok(executionCwd);
                        await writeFile(join(executionCwd, "feature.txt"), text);
                        await attempt.acceptCompletion({});
                    } finally {
                        await attempt.release();
                    }
                };
                const inspect = () =>
                    fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" }));
                const approve = () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true }));
                const child = await plans.get("account");
                await implement(child, "Redirect to the saved account.\n");
                const finding = {
                    title: "Redirect before session restore",
                    requirement: "Restore the session before redirect.",
                    evidence: "The redirect does not wait for the session.",
                    status: "new",
                };
                setModelResponseFactories([
                    inspect,
                    approve,
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("qa_checklist_generated", {
                                checklistMarkdown: "- [ ] Sign in with a saved account.",
                            }),
                        ),
                    () =>
                        fauxAssistantMessage(fauxToolCall("review_complete", { approved: false, findings: [finding] })),
                ]);
                assert.equal(
                    (await runtime.runValidation(sessionId, { planName: child.name, suppressEpicContinuation: true }))
                        ?.kind,
                    "verified",
                );
                assert.match((await plans.manualQa(child.id)) ?? "", /Sign in with a saved account/);
                const childReport = await plans.deliveryReport(child.id);
                assert.ok(childReport);
                const recordingRow = parseDeliveryReport(childReport).rows.find(({ label }) => label === "Work Record");
                assert.equal(recordingRow?.outcome, "Skipped");
                assert.match(recordingRow.detail, /the parent Epic's Work Record covers this Plan/);

                const firstGate = await runtime.runEpicIntegrationGate(sessionId, { epicPlanName: epic.id });
                assert.equal(firstGate.kind, "findings", JSON.stringify(firstGate));
                if (firstGate.kind !== "findings") throw new Error("Expected an integration repair Plan.");
                const repair = await plans.get(firstGate.repairChild.childPlanName!);
                await implement(repair, "Restore the session, then redirect to the saved account.\n");
                setModelResponseFactories([
                    inspect,
                    approve,
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("review_complete", {
                                approved: true,
                                findings: [
                                    {
                                        ...finding,
                                        id: "R1-1",
                                        status: "fix_confirmed",
                                        evidence: "Session restore now precedes the redirect.",
                                    },
                                ],
                            }),
                        ),
                ]);
                const repairSession = await runtime.createSession({ cwd: root });
                const repairDelivery = await runtime.runValidation(repairSession.sessionId, { planName: repair.name });
                assert.equal(repairDelivery?.kind, "verified", JSON.stringify(repairDelivery));
                assert.equal(await plans.manualQa(repair.id), undefined);
                assert.deepEqual(await workRecords.list(), []);
                assert.equal((await plans.get(epic.id)).state.status, "reviewed");

                const tree = await projectGit.worktree(project, epic.id);
                assert.ok(tree);
                await git(root, ["merge", "--ff-only", tree.branch]);
                assert.equal(await confirmReviewedEpicDelivery(root, epic.id), true);
                let recorderInput = "";
                setModelResponseFactory((modelContext) => {
                    recorderInput = JSON.stringify(modelContext);
                    return fauxAssistantMessage(
                        fauxToolCall("work_record_completed", {
                            title: "Saved account sign-in",
                            summary: "Sign-in restores the session before redirecting to the saved account.",
                            futurePlanningNotes: "Restore the session before any account redirect.",
                        }),
                    );
                });
                const recorded = await openNativeWorkRecordRecording(root).automatic(epic.id);
                assert.equal(recorded.status, "generated", recorded.message);
                assert.match(recorderInput, /Deliver account/);
                assert.match(recorderInput, /The redirect does not wait for the session/);
                const [record, ...otherRecords] = await workRecords.list();
                assert.deepEqual(otherRecords, []);
                assert.deepEqual(record.planIds, [epic.id]);
                assert.match(record.body, /Sign-in restores the session before redirecting/);
                assert.match(record.body, /Restore the session before any account redirect/);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

for (const decideAll of [false, true]) {
    test(
        decideAll
            ? "the gate passes after a no-change repair when the reviewer rejects only owner-closed findings"
            : "CORE-EPIC-4: the gate asks only for undecided findings",
        (t) =>
            withRuntimeCommandFixture("epic-finding-decisions-", async ({ setModelResponseFactories }) => {
                const { root, project, plans, epic, slicer } = await fixture(t);
                await decompose(slicer, [{ name: "child", body: draft.content }]);
                await verifyChildByUser(plans, "child");
                const tree = await projectGit.worktree(project, epic.id);
                assert.ok(tree);
                const head = await git(tree.path, ["rev-parse", "HEAD"]);
                setExactProjectCustomSetting("codereview", "none", root);
                await workflowExecutionPreferences.update(root, "project", {
                    key: "autoGenerateWorkRecords",
                    enabled: false,
                });
                await workflowValidationCommand.save(root, "true");
                const gate = (review: Parameters<typeof gateHost>[0]) =>
                    runEpicIntegrationGate({
                        projectRoot: root,
                        epicPlanName: epic.id,
                        host: gateHost(review),
                        localCI: gateChecks,
                    });
                const preview = {
                    title: "Missing preview",
                    requirement: "Show a preview",
                    evidence: "There is no preview.",
                };
                const report = {
                    title: "Missing report",
                    requirement: "Show a report",
                    evidence: "There is no report.",
                };
                const first = await gate(() => ({ approved: false, findings: [preview, report] }));
                assert.equal(first.kind, "findings", JSON.stringify(first));
                const repair = await plans.get(first.repairChild.childPlanName!);
                assert.match(repair.body, /R1-1.*Missing preview/);
                assert.match(repair.body, /R1-2.*Missing report/);

                const prompts: string[] = [];
                const decisions = [
                    { findingId: "R1-2", decision: "deferred" as const, reason: "Wait for reporting redesign." },
                    ...(decideAll
                        ? [
                              {
                                  findingId: "R1-1",
                                  decision: "wont_fix" as const,
                                  reason: "Keep the current preview behavior.",
                              },
                          ]
                        : []),
                ];
                const sessionStore = openFileSessionStore();
                const runtime = createInteractiveSessionRuntime({ sessionStore });
                try {
                    const { sessionId } = await runtime.createSession({ cwd: root });
                    runtime.setInteractionAdapter(sessionId, {
                        supportsInteraction: (type) => type === "plan_deviation_confirmation" || type === "plan_review",
                        requestInteraction(request) {
                            if (request.type === "plan_review")
                                return Promise.resolve({
                                    outcome: "accepted",
                                    _meta: { approved: true, approvalAction: "save" },
                                });
                            prompts.push(request.prompt);
                            return Promise.resolve({ outcome: "selected", value: "confirm" });
                        },
                    });
                    setModelResponseFactories([
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("record_plan_deviation", { target: "epic", findingDecisions: decisions }),
                            ),
                        ({ messages }) => {
                            const result = messages.at(-1);
                            assert.equal(result?.role, "toolResult");
                            assert.equal(result.toolName, "record_plan_deviation");
                            assert.equal(result.isError, false);
                            assert.match(JSON.stringify(result), /Plan Deviation recorded on Epic/);
                            return decideAll
                                ? fauxAssistantMessage(
                                      fauxToolCall("write_plan", {
                                          id: repair.id,
                                          mode: "review",
                                          expectedHash: planBodyHash(repair.body),
                                          body: "# Integration repair\n\nNo repository change is needed. The owner decided both findings.",
                                      }),
                                  )
                                : fauxAssistantMessage(fauxText("The finding decision is saved."));
                        },
                    ]);
                    const planned = await runtime.runPlanningAgent(sessionId, {
                        agentName: "planner",
                        intent: "resume",
                        planName: repair.name,
                        triageMeta: { planId: repair.id, classification: "PLANNED_CHANGE" },
                        initialRequest: decideAll
                            ? "Defer R1-2 and do not fix R1-1. Submit the no-change repair Plan."
                            : "Defer R1-2.",
                    });
                    assert.equal(planned.outcome, decideAll ? "saved" : "no_call");
                    assert.equal(prompts.length, 1);
                    assert.match(prompts[0], /R1-2.*Defer.*Wait for reporting redesign/);
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    sessionStore.close();
                }
                const beforeRepair = await plans.getById(epic.id);
                assert.equal(beforeRepair.body, epic.body);
                assert.deepEqual(beforeRepair.state.deviations, []);
                assert.equal(
                    (await gate(() => assert.fail("The repair child still needs to finish."))).kind,
                    "not_ready",
                );

                if (decideAll) {
                    assert.match(prompts[0], /R1-1.*Won't fix.*Keep the current preview behavior/);
                    const revised = await plans.getById(repair.id);
                    assert.match(revised.body, /No repository change is needed/);
                    assert.equal(revised.state.approvedHash, approvalHash(revised.body));
                    const attempt = await (
                        await openCheckoutWorkflow({ cwd: root, planId: revised.id, planName: revised.name })
                    ).startOrResume();
                    try {
                        await attempt.acceptCompletion({
                            executionReport: "Both findings have owner decisions on the Epic.",
                        });
                        const requested = await attempt.advanceHostValidation();
                        assert.equal(requested.kind, "host_request");
                        assert.equal(requested.request.kind, "decision");
                        const finished = await attempt.answerInteraction({
                            kind: "decision",
                            identity: requested.request.identity,
                            answer: { outcome: "selected", value: "verify" },
                        });
                        assert.equal(finished.kind, "verified");
                        assert.deepEqual((await plans.getById(revised.id)).state.publication, { status: "pending" });
                        const { completion } = (await plans.getById(revised.id)).state;
                        assert.ok(completion?.kind === "user" && completion.withoutRepositoryChanges);
                    } finally {
                        await attempt.release();
                    }
                } else {
                    await writeFile(join(tree.path, "feature.txt"), "Show a preview.\n");
                    await git(tree.path, ["commit", "-am", "Fix the preview"]);
                    await verifyChildByUser(plans, repair.id);
                }

                let reviewed = 0;
                const next = await gate((request) => {
                    reviewed++;
                    assert.equal(request.reviewerMode, "integration_verify");
                    assert.match(
                        request.userRequest,
                        /### Owner Finding Decisions[\s\S]*R1-2.*Missing report.*Deferred.*Wait for reporting redesign/,
                    );
                    assert.doesNotMatch(request.userRequest, /### Plan Deviations|### Child Plan Deviations/);
                    assert.deepEqual(
                        request.ledger?.items
                            .filter(({ resolvedInRound }) => resolvedInRound === null)
                            .map(({ id }) => id),
                        decideAll ? [] : ["R1-1"],
                    );
                    if (decideAll) assert.equal(request.review?.repairDiff, "");
                    return {
                        approved: false,
                        findings: [
                            {
                                ...report,
                                id: "R1-2",
                                status: "fix_rejected",
                                rejectionReason: "There is still no report.",
                            },
                            ...(decideAll
                                ? []
                                : [
                                      {
                                          ...preview,
                                          id: "R1-1",
                                          status: "fix_confirmed" as const,
                                          evidence: "The repair shows a preview.",
                                      },
                                  ]),
                        ],
                    };
                });
                assert.equal(next.kind, "passed", JSON.stringify(next));
                assert.equal(reviewed, 1);
                assert.equal((await plans.list()).filter(({ parentId }) => parentId === epic.id).length, 2);
                const saved = await plans.getById(epic.id);
                assert.equal(saved.state.status, "reviewed");
                assert.ok(saved.validationCheckpoint);
                const { ledger } = JSON.parse(saved.validationCheckpoint);
                assert.deepEqual(
                    ledger.items.map(({ id, status }: { id: string; status: string }) => [id, status]),
                    [
                        ["R1-1", decideAll ? "wont_fix" : "fix_confirmed"],
                        ["R1-2", "deferred"],
                    ],
                );
                const savedReport = await plans.deliveryReport(epic.id);
                assert.ok(savedReport);
                const ownerRow = parseDeliveryReport(savedReport).rows.find(
                    ({ label }) => label === "Owner Finding Decisions",
                );
                assert.match(ownerRow?.detail ?? "", /R1-2.*Deferred.*Wait for reporting redesign/);
                if (decideAll) {
                    assert.equal(next.commit, head);
                    assert.match(ownerRow?.detail ?? "", /R1-1.*Won't fix.*Keep the current preview behavior/);
                    assert.equal(await confirmReviewedEpicDelivery(root, epic.id), true);
                    const recording = openWorkRecordRecording(root, {
                        runRecorder() {
                            return Promise.resolve({
                                kind: "submitted",
                                sections: { title: "Epic complete", summary: "Shipped the Epic." },
                            });
                        },
                    });
                    const recorded = await recording.retry(epic.id);
                    assert.equal(recorded.status, "generated", recorded.message);
                    const record = await openPlanStore(project).workRecords.get(recorded.recordId);
                    assert.match(
                        record.body,
                        /## Deferred findings[\s\S]*R1-2.*Deferred.*Wait for reporting redesign[\s\S]*R1-1.*Won't fix.*Keep the current preview behavior/,
                    );
                }
            }),
    );
}

test("CORE-EPIC-4 and CORE-EPIC-5: a changed Epic still needs a verdict on each undecided finding", async (t) => {
    const { root, plans, epic, slicer } = await fixture(t, "Support CSV.");
    await decompose(slicer, [{ name: "child", body: draft.content }]);
    await verifyChildByUser(plans, "child");
    setExactProjectCustomSetting("codereview", "none", root);
    await workflowValidationCommand.save(root, "true");
    const gate = (review: Parameters<typeof gateHost>[0]) =>
        runEpicIntegrationGate({
            projectRoot: root,
            epicPlanName: epic.id,
            host: gateHost(review),
            localCI: gateChecks,
        });
    const preview = { title: "Missing preview", requirement: "Show a preview", evidence: "No preview." };
    const report = { title: "Missing report", requirement: "Show a report", evidence: "No report." };
    const first = await gate(() => ({ approved: false, findings: [preview, report] }));
    assert.equal(first.kind, "findings", JSON.stringify(first));
    const writer = await plans.lock(epic.id, "Plan Deviation");
    try {
        const current = await plans.getById(epic.id);
        const changed = await plans.saveConfirmedDeviation(
            writer,
            planRevision(current),
            "Support JSON.",
            "Switch export formats.",
            { supersededRequirement: "Support CSV.", replacementRequirement: "Support JSON." },
        );
        await plans.saveFindingDecisions(writer, planRevision(changed), [
            {
                findingId: "R1-2",
                title: report.title,
                decision: "deferred",
                reason: "Wait for reporting redesign.",
                decidedAt: new Date().toISOString(),
            },
        ]);
    } finally {
        await plans.unlock(writer);
    }
    await verifyChildByUser(plans, first.repairChild.childPlanName!);

    let reviews = 0;
    const next = await gate(({ reviewerMode, userRequest, ledger }) => {
        assert.equal(reviewerMode, "integration");
        assert.match(userRequest, /Replacement requirement: Support JSON\./);
        assert.deepEqual(
            ledger?.items.filter(({ resolvedInRound }) => resolvedInRound === null).map(({ id }) => id),
            ["R1-1"],
        );
        if (++reviews === 1) return { approved: true };
        assert.match(userRequest, /Account for every open finding: R1-1\./);
        return {
            approved: true,
            findings: [{ ...preview, id: "R1-1", status: "fix_confirmed", evidence: "The preview is present." }],
        };
    });
    assert.equal(next.kind, "passed", JSON.stringify(next));
    assert.equal(reviews, 2);
});

test("R1-2: a reviewed Epic must pass a new gate after its requirements change", async (t) => {
    const { root, plans, epic, slicer } = await fixture(t, "Support CSV.");
    await decompose(slicer, [{ name: "child", body: draft.content }]);
    await verifyChildByUser(plans, "child");
    setExactProjectCustomSetting("codereview", "none", root);
    await workflowValidationCommand.save(root, "true");
    const gate = (review: Parameters<typeof gateHost>[0]) =>
        runEpicIntegrationGate({
            projectRoot: root,
            epicPlanName: epic.id,
            host: gateHost(review),
            localCI: gateChecks,
        });
    const first = await gate(({ userRequest }) => assert.match(userRequest, /Support CSV/));
    assert.equal(first.kind, "passed", JSON.stringify(first));

    const writer = await plans.lock(epic.id, "Plan Deviation");
    try {
        const current = await plans.getById(epic.id);
        await plans.saveConfirmedDeviation(writer, planRevision(current), "Support JSON.", "Switch export formats.", {
            supersededRequirement: "Support CSV.",
            replacementRequirement: "Support JSON.",
        });
    } finally {
        await plans.unlock(writer);
    }
    assert.equal(await confirmReviewedEpicDelivery(root, epic.id), false);
    const changed = await plans.getById(epic.id);
    assert.equal(changed.state.approvedHash, approvalHash(changed.body));
    assert.equal(changed.state.validation.status, "pending");

    const next = await gate(({ userRequest, reviewerMode }) => {
        assert.equal(reviewerMode, "integration");
        assert.match(userRequest, /Replacement requirement: Support JSON\./);
    });
    assert.equal(next.kind, "passed", JSON.stringify(next));
    assert.equal(next.commit, first.commit);
    assert.equal(await confirmReviewedEpicDelivery(root, epic.id), true);
});

for (const source of ["epic", "child"] as const) {
    test(
        source === "epic"
            ? "CORE-EPIC-5: the gate receives the Epic replacement"
            : "CORE-EPIC-6: child deviations reach the review and report",
        async (t) => {
            const superseded = "Support both export formats.";
            const replacement = "Support CSV export.";
            const reason = "Users do not need JSON for this release.";
            const { root, project, plans, epic, slicer } = await fixture(t, `# Epic\n\n${superseded}`);
            await decompose(slicer, [{ name: "child", body: `# Child\n\n${superseded}` }]);
            const child = await plans.get("child");
            const tree = await projectGit.worktree(project, epic.id);
            assert.ok(tree);
            setExactProjectCustomSetting("codereview", "none", root);
            await workflowValidationCommand.save(root, "true");
            const plan = source === "epic" ? await plans.getById(epic.id) : child;
            const changedBody = plan.body.replace(superseded, replacement);
            const writer = await plans.lock(plan.id, "deviation confirmation");
            try {
                const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
                await plans.saveConfirmedDeviation(writer, planRevision(approved), changedBody, reason, {
                    supersededRequirement: superseded,
                    replacementRequirement: replacement,
                });
            } finally {
                await plans.unlock(writer);
            }
            if (source === "child") {
                const attempt = await (
                    await openCheckoutWorkflow({ cwd: root, planId: child.id, planName: child.name })
                ).startOrResume();
                try {
                    const { executionCwd, writer, executionId } = attempt.state;
                    assert.ok(executionCwd && writer && executionId);
                    await writeFile(join(executionCwd, "feature.txt"), "Support CSV export.\n");
                    await attempt.acceptCompletion({});
                    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                    await plans.advance(writer, { type: "set_status", status: "reviewed" });
                    await publishValidatedPlan(project, writer, executionId, approvalHash(changedBody), {
                        expectedTree: await captureWorktreeTree(executionCwd),
                    });
                    await finishPlanPublication(project, writer, executionId, approvalHash(changedBody));
                    assert.equal((await plans.getById(child.id)).state.publication.status, "published");
                } finally {
                    await attempt.release();
                }
            } else {
                await verifyChildByUser(plans, child.id);
            }
            const display = new RegExp(
                `- ${plan.name}\\s+Superseded requirement: ${superseded}\\s+Replacement requirement: ${replacement}\\s+Reason: ${reason}`,
            );
            const result = await runEpicIntegrationGate({
                projectRoot: root,
                epicPlanName: epic.id,
                localCI: gateChecks,
                host: gateHost((request) => {
                    assert.match(request.userRequest, /### Plan Deviations/);
                    assert.match(request.userRequest, display);
                    assert.doesNotMatch(request.userRequest, /### Child Plan Deviations|### Owner Finding Decisions/);
                }),
            });
            assert.equal(result.kind, "passed", JSON.stringify(result));
            const saved = await plans.getById(epic.id);
            assert.equal(saved.body, source === "epic" ? changedBody : epic.body);
            assert.equal(saved.state.approvedHash, approvalHash(saved.body));
            const gateReport = await plans.deliveryReport(epic.id);
            assert.ok(gateReport);
            const row = parseDeliveryReport(gateReport).rows.find(({ label }) => label === "Plan Deviations");
            assert.match(row?.detail ?? "", display);
        },
    );
}
