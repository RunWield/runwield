import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { importUnfinishedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { compactStatus } from "./presentation.ts";
import { stat as fsStat, mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";

import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { RUNWIELD_GITIGNORE_BLOCK } from "@runwield/project-runtime/owned-paths";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";
import {
    activateInput,
    EVIDENCE,
    type PendingPlanning,
    pendingTriage,
    planWrittenInput,
    type PlanWrittenInputOptions,
    reachPlanning,
    readRecordBytes,
    rejectionCode,
    runOperation,
    spawnAttachedCli,
    triageReportInput,
    withProject,
} from "./attached-test-fixture.ts";

import process from "node:process";

const PLAN_MARKDOWN = "# Dark mode toggle\n\n## Implementation Steps\n\n1. Add the toggle.\n";

async function writePlan(projectRoot: string, planName = "dark-mode-toggle", markdown = PLAN_MARKDOWN) {
    return await seedPlan(projectRoot, planName, markdown);
}

async function exists(path: string): Promise<boolean> {
    return await fsStat(path).then(
        () => true,
        () => false,
    );
}

function submit(projectRoot: string, options: PlanWrittenInputOptions) {
    return runOperation("plan_written", projectRoot, planWrittenInput(options));
}

test("plan_written turns the written Plan into a draft RunWield Plan and records its reference", async () => {
    await withProcessGlobalTestLock(async () => {
        const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
        const home = process.env["HOME"];
        const temporaryHome = await fsMkdtemp(join(tmpdir(), "runwield-plan-home-"));
        process.env["HOME"] = temporaryHome;
        delete process.env["WLD_TEST_SANDBOX_HOME"];
        try {
            await withProject(async (projectRoot) => {
                assertEquals(await exists(join(projectRoot, ".wld")), false);
                const { result: triaged, planning } = await reachPlanning(projectRoot);
                assert(triaged.ok && triaged.workflow.nextAction.kind === "plan");
                assertEquals(triaged.workflow.nextAction.projectSetup, [".wld/internal/", ".gitignore"]);
                await writePlan(projectRoot);

                const result = await submit(projectRoot, {
                    ...planning,
                    executionAgent: "engineer",
                    collaborationRecommendation: "pair",
                });
                assert(result.ok, JSON.stringify(result));
                assertEquals(result.workflow.state, "awaiting_review");
                assertEquals(result.workflow.revision, planning.expectedRevision + 1);
                assertEquals(result.workflow.nextAction, { kind: "review", round: 1, planName: "dark-mode-toggle" });
                assertEquals(result.instructions, undefined);

                const plan = await checkoutPlanDocuments.open(projectRoot).load("dark-mode-toggle");
                assert(plan, "Core must find the submitted Plan.");
                assertEquals(result.workflow.plan, { planId: plan.attrs.planId, planName: "dark-mode-toggle" });
                assertEquals(plan.attrs.status, "draft");
                assertEquals(plan.attrs.classification, "PLANNED_CHANGE");
                assertEquals(plan.attrs.workKind, "FEATURE");
                assertEquals(plan.attrs.complexity, "MEDIUM");
                assertEquals(plan.attrs.executionAgent, "engineer");
                assertEquals(plan.attrs.collaborationRecommendation, "pair");
                assertStringIncludes(plan.body, "1. Add the toggle.");

                assert(await exists(resolveProjectRuntimeLayout(projectRoot).primary.internalRoot));
                assertStringIncludes(
                    await fsReadFile(join(projectRoot, ".gitignore"), "utf8"),
                    RUNWIELD_GITIGNORE_BLOCK,
                );
                const another = pendingTriage(
                    await runOperation("activate", projectRoot, activateInput("op-next-request")),
                );
                const next = await runOperation("triage_report", projectRoot, triageReportInput(another));
                assert(next.ok && next.workflow.nextAction.kind === "plan");
                assertEquals(next.workflow.nextAction.projectSetup, []);
            });
        } finally {
            if (sandboxHome !== undefined) process.env["WLD_TEST_SANDBOX_HOME"] = sandboxHome;
            if (home === undefined) delete process.env["HOME"];
            else process.env["HOME"] = home;
            await fsRm(temporaryHome, { recursive: true });
        }
    });
});

test("a fresh process retrieves the durable pending review before a browser is opened", async () => {
    await withProject(async (projectRoot) => {
        const { planning } = await reachPlanning(projectRoot);
        await writePlan(projectRoot);
        const submitted = await submit(projectRoot, planning);
        assert(submitted.ok);
        const plan = await checkoutPlanDocuments.open(projectRoot).load("dark-mode-toggle");
        assert(plan);
        const loaded = await loadAttachedWorkflowRecord(locateAttachedWorkflows(projectRoot), planning.workflowId);
        assert(loaded.status === "found");
        const review = loaded.record.review;
        assert(review);
        assertEquals(loaded.record.state, "awaiting_review");
        assertEquals(loaded.record.pendingAction, null);
        assertEquals(review.round, 1);
        assert(review.actionId.length > 0);
        assertEquals(review.planRevision, plan.revision);
        assertEquals(review.waitingReason, "user_decision");
        assertEquals(review.status, "pending");
        assertEquals(review.outcome, undefined);

        const recordBeforeStatus = await readRecordBytes(projectRoot, planning.workflowId);
        const fresh = await spawnAttachedCli("status", projectRoot, {
            workflowId: planning.workflowId,
            evidence: EVIDENCE,
        });
        assertEquals(fresh.code, 0, fresh.stderr);
        assert(fresh.result.ok);
        assertEquals(fresh.result, compactStatus(submitted, null));
        assertEquals(await readRecordBytes(projectRoot, planning.workflowId), recordBeforeStatus);
    });
});

test("plan_written saves policy and review revisions in the unfinished import without editing its checkout", async () => {
    await withProject(async (projectRoot) => {
        const { planning } = await reachPlanning(projectRoot);
        const fixture = await importUnfinishedPlanFixture(projectRoot, "dark-mode-toggle");
        const retained = await fsReadFile(fixture.checkoutPath);
        const documents = checkoutPlanDocuments.open(projectRoot);
        const before = await documents.evidenceById(fixture.planId);
        assertEquals(before.attrs.collaborationRecommendation, "autonomous");
        const submitted = await submit(projectRoot, { ...planning, collaborationRecommendation: "pair" });
        assert(submitted.ok, JSON.stringify(submitted));
        assertEquals(submitted.workflow.plan, { planId: fixture.planId, planName: "dark-mode-toggle" });
        const plan = await documents.evidenceById(fixture.planId);
        assertEquals(plan.path, join(dirname(fixture.packagePath), "context.md"));
        assertEquals(plan.attrs.collaborationRecommendation, "pair");
        assertEquals(plan.body, before.body);
        assert(plan.revision !== before.revision);
        const loaded = await loadAttachedWorkflowRecord(locateAttachedWorkflows(projectRoot), planning.workflowId);
        assert(loaded.status === "found" && loaded.record.review);
        assertEquals(loaded.record.review.planRevision, plan.revision);
        assertEquals(loaded.record.review.controllerRevision, plan.controllerRevision);
        assertEquals(await fsReadFile(fixture.checkoutPath), retained);
    });
});

interface RejectionCase {
    name: string;
    code: string;
    arrange: (projectRoot: string, planning: PendingPlanning) => Promise<PlanWrittenInputOptions>;
}

const REJECTIONS: RejectionCase[] = [
    {
        name: "a missing Plan file",
        code: "invalid_outcome",
        arrange: (_root, planning) => Promise.resolve({ ...planning, planName: "never-written" }),
    },
    {
        name: "a reserved Epic artifact name",
        code: "invalid_outcome",
        arrange: (_root, planning) => Promise.resolve({ ...planning, planName: "epic/manual-qa" }),
    },
    {
        name: "an archived Plan name",
        code: "invalid_outcome",
        arrange: (_root, planning) => Promise.resolve({ ...planning, planName: "archived/dark-mode-toggle" }),
    },
    {
        name: "an invalid execution policy",
        code: "invalid_outcome",
        arrange: async (root, planning) => {
            await writePlan(root);
            return { ...planning, executionAgent: "wizard" };
        },
    },
    {
        name: "an action that is not pending",
        code: "action_superseded",
        arrange: async (root, planning) => {
            await writePlan(root);
            return { ...planning, actionId: "not-the-pending-action" };
        },
    },
    {
        name: "a stale revision",
        code: "revision_conflict",
        arrange: async (root, planning) => {
            await writePlan(root);
            return { ...planning, expectedRevision: planning.expectedRevision - 1 };
        },
    },
];

for (const rejectionCase of REJECTIONS) {
    test(`plan_written rejects ${rejectionCase.name} and changes neither the record nor the Plan`, async () => {
        await withProject(async (projectRoot) => {
            const { planning } = await reachPlanning(projectRoot);
            const options = await rejectionCase.arrange(projectRoot, planning);
            const planPath =
                (await checkoutPlanDocuments.open(projectRoot).load(options.planName ?? "dark-mode-toggle"))?.path ||
                join(projectRoot, "docs", "plans", `${options.planName ?? "dark-mode-toggle"}.md`);
            const planBefore = await fsReadFile(planPath, "utf8").catch(() => null);
            const recordBefore = await readRecordBytes(projectRoot, planning.workflowId);

            const result = await submit(projectRoot, options);
            assertEquals(rejectionCode(result), rejectionCase.code, JSON.stringify(result));
            assertEquals(await readRecordBytes(projectRoot, planning.workflowId), recordBefore);
            assertEquals(await fsReadFile(planPath, "utf8").catch(() => null), planBefore);

            const status = await runOperation("status", projectRoot, { workflowId: planning.workflowId });
            assert(status.ok);
            assertEquals(status.workflow.nextAction.kind, "plan", "The planning action stays pending.");
        });
    });
}

test("after a rejected submission, the Planner fixes the Plan and submits again", async () => {
    await withProject(async (projectRoot) => {
        const { planning } = await reachPlanning(projectRoot);
        const missing = await submit(projectRoot, { ...planning, operationId: "op-plan-written-1" });
        assertEquals(rejectionCode(missing), "invalid_outcome");
        assertStringIncludes(missing.ok ? "" : missing.rejection.message, "not found");

        await writePlan(projectRoot);
        const accepted = await submit(projectRoot, { ...planning, operationId: "op-plan-written-2" });
        assert(accepted.ok, JSON.stringify(accepted));
        assertEquals(accepted.workflow.state, "awaiting_review");
    });
});

test("a repeated plan_written returns the saved result and leaves the Plan file unchanged", async () => {
    await withProject(async (projectRoot) => {
        const { planning } = await reachPlanning(projectRoot);
        const planPath = await writePlan(projectRoot);
        const first = await submit(projectRoot, planning);
        assert(first.ok, JSON.stringify(first));
        const planAfterFirst = await fsReadFile(planPath, "utf8");
        const recordAfterFirst = await readRecordBytes(projectRoot, planning.workflowId);

        const repeated = await submit(projectRoot, planning);
        assertEquals(repeated, first);
        assertEquals(await fsReadFile(planPath, "utf8"), planAfterFirst);
        assertEquals(await readRecordBytes(projectRoot, planning.workflowId), recordAfterFirst);
    });
});

test("concurrent Plan submissions change only the winning Plan", async () => {
    await withProject(async (projectRoot) => {
        const { planning } = await reachPlanning(projectRoot);
        const names = ["first-toggle", "second-toggle"];
        const paths = await Promise.all(names.map((name) => writePlan(projectRoot, name)));
        const results = await Promise.all(
            names.map((planName, index) =>
                submit(projectRoot, {
                    ...planning,
                    planName,
                    operationId: `op-plan-race-${index}`,
                }),
            ),
        );
        assertEquals(results.filter((result) => result.ok).length, 1);
        const loser = results.findIndex((result) => !result.ok);
        assertEquals(rejectionCode(results[loser]), "revision_conflict");
        assertEquals(await fsReadFile(paths[loser], "utf8"), PLAN_MARKDOWN);
        const winner = results.findIndex((result) => result.ok);
        assertEquals(await fsReadFile(paths[winner], "utf8"), PLAN_MARKDOWN);
        assert(Boolean((await checkoutPlanDocuments.open(projectRoot).load(names[winner]))?.attrs.planId));
        const replay = await submit(projectRoot, {
            ...planning,
            planName: names[winner],
            operationId: `op-plan-race-${winner}`,
        });
        assertEquals(replay, results[winner]);
    });
});

test("Connect plan_written uses the explicitly admitted home Plan and preserves identity across fresh calls", async () => {
    const { packageFixture, create } =
        await import("../../../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const f = await packageFixture();
    try {
        await create(f.identity, {
            name: "dark-mode-toggle",
            documents: { "context.md": PLAN_MARKDOWN, "validation.md": "# Validation\n" },
        });
        const { planning } = await reachPlanning(f.root);
        const result = await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, "plan-one"))!,
            () =>
                submit(f.root, {
                    ...planning,
                    executionAgent: "engineer",
                    collaborationRecommendation: "pair",
                }),
        );
        assert(result.ok, JSON.stringify(result));
        assertEquals(result.workflow.plan?.planId, "plan-one");
        await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, "plan-one"))!,
            async () => {
                const core = (await checkoutPlanDocuments.open(f.root).load("dark-mode-toggle"))!;
                assertEquals(core.body, PLAN_MARKDOWN);
                assertEquals(core.attrs.planId, result.workflow.plan?.planId);
                const stored = await checkoutPlanDocuments.open(f.root).load("dark-mode-toggle");
                assertEquals(stored?.revision, core.revision);
            },
        );
        assertEquals(await exists(join(f.root, "docs/plans/dark-mode-toggle.md")), false);
    } finally {
        await f.cleanup();
    }
});
