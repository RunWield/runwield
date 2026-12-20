import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { captureWorktreeTree, projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import { configureFixtureIdentity, git } from "../../../git-test-fixture.ts";

/** A saved Plan with a real implemented candidate, ready for validation. */
export async function makePublicationOutcomeFixture(projectRoot: string, remote = false) {
    await git(projectRoot, ["init", "-b", "main"]);
    await configureFixtureIdentity(projectRoot);
    await writeFile(join(projectRoot, ".gitignore"), ".wld/\nrepair-done\n");
    await writeFile(join(projectRoot, "feature.txt"), "base\n");
    await git(projectRoot, ["add", ".gitignore", "feature.txt"]);
    await git(projectRoot, ["commit", "-m", "Base"]);
    const project = await projects.open(projectRoot);
    const { plans } = openPlanStore(project);
    await workflowExecutionPreferences.update(project.root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    const draft = await plans.write({ name: "demo", body: "# Demo\n\nDeliver the feature." });
    const plan = await plans.approve(draft.id, approvalHash(draft.body));
    const workflow = await openCheckoutWorkflow({ cwd: project.root, planName: plan.name, planId: plan.id });
    const attempt = await workflow.startOrResume();
    const executionCwd = attempt.state.executionCwd!;
    const executionId = attempt.state.executionId!;
    await writeFile(join(executionCwd, "feature.txt"), "delivered feature\n");
    await attempt.acceptCompletion({ executionReport: "Delivered the fixture feature." });
    await attempt.release();
    const upstream = remote ? await mkdtemp(join(tmpdir(), "workflow-outcome-upstream-")) : undefined;
    if (upstream) {
        await git(project.root, ["clone", "--bare", ".", upstream]);
        await git(project.root, ["remote", "add", "origin", upstream]);
    }
    return {
        project,
        plans,
        planId: plan.id,
        attemptId: executionId,
        executionCwd,
        state: attempt.state,
        async confirm() {
            const writer = await plans.lock(plan.id, "publication");
            try {
                await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                await plans.advance(writer, { type: "set_status", status: "reviewed" });
                await publishValidatedPlan(project, writer, executionId, approvalHash(plan.body), {
                    expectedTree: await captureWorktreeTree(executionCwd),
                    remote: upstream ? { name: "origin", ref: "refs/heads/main" } : undefined,
                });
                return await finishPlanPublication(project, writer, executionId, approvalHash(plan.body));
            } finally {
                await plans.unlock(writer);
            }
        },
        async dispose() {
            await git(project.root, ["worktree", "remove", "--force", executionCwd]).catch(() => {});
            if (upstream) await rm(upstream, { recursive: true, force: true });
        },
    };
}
