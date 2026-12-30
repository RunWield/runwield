import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { captureWorktreeTree, projectGit, projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { ensurePlanBranch } from "@runwield/workflow/plan-branch";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import { configureFixtureIdentity, git } from "../../../git-test-fixture.ts";

/** A saved Plan with a real implemented candidate, ready for validation. */
export async function makePublicationOutcomeFixture(
    projectRoot: string,
    remote = false,
    kind: "standalone" | "epic-child" = "standalone",
) {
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
    const parent =
        kind === "epic-child" ? await plans.write({ name: "demo-epic", type: "epic", body: "# Demo Epic" }) : undefined;
    const landingBranch = parent ? "epic/demo-epic" : "main";
    let epicPath: string | undefined;
    if (parent) {
        await projectGit.prepareWorktree(project, parent.id, "main");
        epicPath = (await projectGit.useWorktreeBranch(project, parent.id, landingBranch)).path;
        await plans.approve(parent.id, approvalHash(parent.body));
    }
    const draft = await plans.write({
        name: "demo",
        parentId: parent?.id,
        body: "# Demo\n\nDeliver the feature.",
        settings: parent ? { targetBranch: landingBranch } : undefined,
    });
    const planning =
        parent &&
        (await projectGit.createPlanningCheckout(project, {
            planId: draft.id,
            sessionId: "epic-child-planning",
            targetBranch: landingBranch,
            startCommit: await git(project.root, ["rev-parse", landingBranch]),
        }));
    if (planning) {
        const { branch } = await ensurePlanBranch({
            projectRoot: project.root,
            planId: draft.id,
            planName: draft.name,
            sourceBranch: landingBranch,
        });
        await projectGit.useWorktreeBranch(project, draft.id, branch);
    }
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
        landingBranch,
        epicPath,
        planningBranch: planning?.branch,
        state: attempt.state,
        async confirm() {
            const writer = await plans.lock(plan.id, "publication");
            try {
                await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                await plans.advance(writer, { type: "set_status", status: "reviewed" });
                await publishValidatedPlan(project, writer, executionId, approvalHash(plan.body), {
                    expectedTree: await captureWorktreeTree(executionCwd),
                    remote: upstream ? { name: "origin", ref: `refs/heads/${landingBranch}` } : undefined,
                });
                return await finishPlanPublication(project, writer, executionId, approvalHash(plan.body));
            } finally {
                await plans.unlock(writer);
            }
        },
        async dispose() {
            await git(project.root, ["worktree", "remove", "--force", executionCwd]).catch(() => {});
            if (epicPath) await git(project.root, ["worktree", "remove", "--force", epicPath]).catch(() => {});
            if (upstream) await rm(upstream, { recursive: true, force: true });
        },
    };
}
