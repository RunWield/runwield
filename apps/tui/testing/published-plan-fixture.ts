import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { observeGoldenPlan, type GoldenPlanMetadata } from "./scenario-plans.ts";

async function remoteGit(root: string, remote: string, args: string[]) {
    const result = await captureForegroundProcess("git", { cwd: root, args: ["--git-dir", remote, ...args] });
    if (result.code !== 0) {
        const stderr = new TextDecoder().decode(result.stderr).trim();
        throw new Error(
            `Golden publication Git ${args[0]} failed (exit ${result.code})${stderr ? `: ${stderr}` : ""}.`,
        );
    }
    return new TextDecoder().decode(result.stdout);
}

export async function readGoldenPublishedPlan(root: string, name: string, remote: string, head: string) {
    const project = projects.inspect(root);
    if (!project) throw new Error("The saved Project is missing.");
    const { plans } = openPlanStore(project);
    const plan = await plans.get(name);
    const { publication } = plan.state;
    if (publication.status !== "published") throw new Error("Expected a confirmed Git publication receipt.");
    await remoteGit(root, remote, ["merge-base", "--is-ancestor", publication.commit, head]);
    return await observeGoldenPlan(project, plan);
}

export async function captureGoldenDeliveryEvidence(
    root: string,
    remote: string,
    remoteHead: string,
    plan: GoldenPlanMetadata,
    artifactPath: string,
) {
    if (!plan.validatedCommit || !plan.planId || !artifactPath)
        throw new Error("The published Plan must identify the validated commit and artifact.");
    const project = projects.inspect(root);
    if (!project) throw new Error("The saved Project is missing.");
    const { workRecords } = openPlanStore(project);
    const validatedArtifact = await remoteGit(root, remote, ["show", `${plan.validatedCommit}:${artifactPath}`]);
    const deliveredArtifact = await remoteGit(root, remote, ["show", `${remoteHead}:${artifactPath}`]);
    if (validatedArtifact !== deliveredArtifact) throw new Error("The delivered artifact differs from validation.");
    for (const { id } of [...(await workRecords.list()), ...(await workRecords.list(true))]) {
        const record = await workRecords.get(id);
        if (record.planIds.includes(plan.planId)) return { validatedArtifact, workRecord: record };
    }
    throw new Error("The published Plan has no Work Record.");
}
