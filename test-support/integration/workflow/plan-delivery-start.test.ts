import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { assertEquals } from "../../assertions.ts";
import { rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { effectiveDeliveryBranch } from "@runwield/workflow/publication";

const repo = defineCommittedGitFixture();

test("landing selection honors legacy target edits only when no delivery branch is recorded", () => {
    assertEquals(effectiveDeliveryBranch({ targetBranch: " release " }), "release");
    assertEquals(effectiveDeliveryBranch({ targetBranch: "release", deliveryBranch: " plan/saved " }), "plan/saved");
    assertEquals(effectiveDeliveryBranch({ targetBranch: "release", deliveryBranch: " " }), "release");
});

for (const autoMerge of [false, true]) {
    test(`standalone Planned Change records the configured default and resumes its landing (${autoMerge})`, async () => {
        await withRuntimeCommandFixture("delivery-start-", async () => {
            const root = await repo.checkout();
            return await withRetainedPlanFixture(root, async () => {
                const first = new HostedSession({ id: crypto.randomUUID(), cwd: root });
                const resumed = new HostedSession({ id: crypto.randomUUID(), cwd: root });
                try {
                    await git(root, ["branch", "-m", "trunk"]);
                    await git(root, ["config", "init.defaultBranch", "trunk"]);
                    await git(root, ["switch", "-c", "scratch"]);
                    await git(root, ["commit", "--allow-empty", "-m", "Scratch"]);
                    await setCustomSetting("plans", { autoMergeIntoTargetBranch: autoMerge }, "project", root);
                    await seedPlan(root, "legacy", "# Legacy\n", {
                        planId: "legacy",
                        classification: "PLANNED_CHANGE",
                        status: "ready_for_work",
                        affectedPaths: [],
                    });
                    const started = await startActiveExecutionWorkflow({
                        planName: "legacy",
                        triageMeta: {},
                        currentStatus: "ready_for_work",
                        host: sessionExecutionPreparationHost(first),
                    });
                    const landing = autoMerge ? "trunk" : "plan/legacy";
                    assertEquals(started.worktreeBaseBranch, landing);
                    const source = await checkoutPlanDocuments.open(root).load("legacy");
                    assertEquals(source?.attrs.targetBranch, "trunk");
                    assertEquals(source?.attrs.deliveryBranch, landing);
                    await setCustomSetting("plans", { autoMergeIntoTargetBranch: !autoMerge }, "project", root);
                    const continued = await startActiveExecutionWorkflow({
                        planName: "legacy",
                        triageMeta: {},
                        currentStatus: "ready_for_work",
                        host: sessionExecutionPreparationHost(resumed),
                    });
                    assertEquals(continued.worktreeId, started.worktreeId);
                    assertEquals(continued.worktreeBaseBranch, landing);
                    assert(continued.executionCwd);
                    assertEquals(
                        (await checkoutPlanDocuments.open(continued.executionCwd).load("legacy"))?.attrs.targetBranch,
                        "trunk",
                    );
                } finally {
                    first.dispose();
                    resumed.dispose();
                    await fsRm(root, { recursive: true });
                }
            });
        });
    });
}

for (const scenario of ["authored", "child", "quick-fix"] as const) {
    test(`${scenario} retains its explicit target without automatic Plan Branch routing`, async () => {
        await withRuntimeCommandFixture("delivery-exclusions-", async () => {
            const root = await repo.checkout();
            return await withRetainedPlanFixture(root, async () => {
                const session = new HostedSession({ id: crypto.randomUUID(), cwd: root });
                try {
                    const target = scenario === "authored" ? "plan/custom" : "release";
                    if (scenario !== "child") await git(root, ["branch", target]);
                    if (scenario === "child") {
                        await seedPlan(root, "epic", "# Epic\n", {
                            planId: "epic",
                            classification: "PROJECT",
                            status: "ready_for_work",
                            targetBranch: target,
                        });
                    }
                    await seedPlan(root, "p", "# Plan\n", {
                        planId: "p",
                        classification: scenario === "quick-fix" ? "QUICK_FIX" : "PLANNED_CHANGE",
                        status: "ready_for_work",
                        targetBranch: target,
                        ...(scenario === "child" ? { parentPlan: "epic" } : {}),
                    });
                    if (scenario === "child") {
                        await git(root, ["add", "docs/plans"]);
                        await git(root, ["commit", "-m", "Publish child Plan to its target"]);
                        await git(root, ["branch", target]);
                    }
                    const workflow = await startActiveExecutionWorkflow({
                        planName: "p",
                        triageMeta: {},
                        currentStatus: "ready_for_work",
                        host: sessionExecutionPreparationHost(session),
                    });
                    assertEquals(workflow.worktreeBaseBranch, target);
                    assert(workflow.executionCwd);
                    const execution = await checkoutPlanDocuments.open(workflow.executionCwd).load("p");
                    assert(execution);
                    assertEquals(execution.attrs.targetBranch, target);
                    if (scenario !== "authored") assertEquals(execution.attrs.deliveryBranch, undefined);
                    assertEquals(await git(root, ["branch", "--list", "plan/p"]), "");
                } finally {
                    session.dispose();
                    await fsRm(root, { recursive: true });
                }
            });
        });
    });
}
