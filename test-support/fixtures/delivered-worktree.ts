import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { openRegistry, projectGit, type Project } from "@runwield/projects";
import { ensurePlanBranch } from "@runwield/workflow/plan-branch";
import { git } from "../git-test-fixture.ts";

/** Create a delivered Change whose planning and execution checkout is still registered. */
export async function deliveredWorktreeFixture(project: Project, name: string, parentId?: string) {
    const { root } = project;
    const { plans } = openPlanStore(project);
    const registry = openRegistry(project);
    const sessionId = "delivery-session";
    const targetBranch = "main";
    const baseCommit = await git(root, ["rev-parse", targetBranch]);
    const plan = await plans.write({ name, parentId, body: `# Deliver ${name}`, settings: { targetBranch } });
    const planning = await projectGit.createPlanningCheckout(project, {
        sessionId,
        targetBranch,
        startCommit: baseCommit,
        planId: plan.id,
    });
    const { branch } = await ensurePlanBranch({
        projectRoot: root,
        planId: plan.id,
        planName: name,
        sourceBranch: targetBranch,
    });
    const { path } = await projectGit.useWorktreeBranch(project, plan.id, branch);
    await registry.linkSession(plan.id, sessionId);
    const writer = await plans.lock(plan.id, "delivery fixture");
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    await plans.start(writer, planRevision(approved), {
        mode: "worktree",
        baseBranch: targetBranch,
        baseCommit,
        baselineTree: await git(root, ["rev-parse", "HEAD^{tree}"]),
    });
    await writeFile(join(path, `${name}.txt`), "delivered\n");
    await git(path, ["add", "--", `${name}.txt`]);
    await git(path, ["commit", "-m", `Implement ${name}`]);
    const commit = await git(path, ["rev-parse", "HEAD"]);
    await plans.advance(writer, { type: "implement", commit });
    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
    await plans.advance(writer, { type: "set_status", status: "reviewed" });
    await git(root, ["merge", "--ff-only", branch]);
    await plans.advance(writer, {
        type: "publication",
        outcome: { status: "published", commit, landingBranch: targetBranch },
    });
    const delivered = await plans.advance(writer, { type: "verify", at: new Date().toISOString() });
    return {
        plans,
        registry,
        delivered,
        writer,
        path,
        branch,
        planningBranch: planning.branch,
        checkoutId: planning.checkout.id,
        sessionId,
        baseCommit,
        commit,
    };
}
