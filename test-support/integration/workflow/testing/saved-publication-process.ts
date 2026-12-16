import assert from "node:assert/strict";
import process from "node:process";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { captureWorktreeTree, projectGit, projects } from "@runwield/projects";
import { publishExecutionWorktreeIsolated } from "@runwield/workflow/isolated-publication";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import { git } from "../../../git-test-fixture.ts";

const [root, planId, mode, action] = process.argv.slice(2);
const project = projects.inspect(root);
assert.ok(project);
const { plans } = openPlanStore(project);
const plan = await plans.get(planId);
const executionId = plan.state.executionId!;
const tree = await projectGit.worktree(project, planId);
assert.ok(tree);
const remote = mode === "remote" ? { name: "origin", ref: "refs/heads/main" } : undefined;
const writer = await plans.lock(planId, "publication process");
try {
    if (action === "effect") {
        const commit = await publishExecutionWorktreeIsolated({
            project,
            planId,
            landingBranch: "main",
            sourceCommit: await git(tree.path, ["rev-parse", "HEAD"]),
            remote,
            assertCurrent: async () => {
                const current = await plans.checkWriter(writer);
                assert.equal(current.state.executionId, executionId);
            },
        });
        console.log("PUBLICATION=" + JSON.stringify({ commit }));
    } else {
        await publishValidatedPlan(project, writer, executionId, approvalHash(plan.body), {
            remote,
            expectedTree: await captureWorktreeTree(tree.path),
        });
        const verified = await finishPlanPublication(project, writer, executionId, approvalHash(plan.body));
        console.log("PUBLICATION=" + JSON.stringify(verified.state.publication));
    }
} finally {
    await plans.unlock(writer);
}
