import { equal, deepEqual } from "node:assert/strict";
import { test } from "node:test";
import { openPlanStore, approvalHash } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { reconcileLegacyCompletion } from "./workflow-context-recovery.ts";

const fixture = defineCommittedGitFixture();

test("passive Session status shows the saved outcome while the publishing remote is offline", async () => {
    const cwd = await fixture.checkout();
    const { plans } = openPlanStore(await projects.open(cwd));
    const plan = await plans.write({ name: "delivery", body: "Ship this." });
    const writer = await plans.lock(plan.id, "delivery");
    const context = { planId: plan.id, planName: "former", status: "in_progress" };
    try {
        await plans.approve(plan.id, approvalHash(plan.body), writer);
        await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
        const commit = await git(cwd, ["rev-parse", "HEAD"]);
        await plans.start(writer, undefined, {
            mode: "worktree",
            baseBranch: "main",
            baseCommit: commit,
            baselineTree: await git(cwd, ["rev-parse", "HEAD^{tree}"]),
        });
        await plans.advance(writer, { type: "implement", commit });
        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer, { type: "set_status", status: "reviewed" });
        await plans.advance(writer, {
            type: "publication",
            outcome: {
                status: "published",
                landingBranch: "main",
                commit,
                remote: { name: "unconfigured", ref: "refs/heads/main" },
            },
        });
        deepEqual(await reconcileLegacyCompletion(cwd, context), context);
        const verified = await plans.advance(writer, { type: "verify", at: new Date().toISOString() });
        const display = await reconcileLegacyCompletion(cwd, context);
        equal(display?.status, "verified");
        equal(display?.planName, plan.name);
        deepEqual(await plans.get(plan.id), verified);
    } finally {
        await plans.unlock(writer);
    }
});
