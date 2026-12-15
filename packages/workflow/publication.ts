import { approvalHash, openPlanStore, planRevision, type Plan, type PlanWriter } from "@runwield/plan-store";
import { captureWorktreeTree, type Project } from "@runwield/projects";
import { executionGit } from "./execution-git.ts";
import { publishExecutionWorktreeIsolated, removeCleanPublicationStage } from "./isolated-publication.ts";
import { effectiveDeliveryBranch, verifyPublication } from "./publication-receipt.ts";
import { publicationUpstream, type PublicationRemote } from "./publication-target.ts";
import { executionLocation } from "./workflow-source.ts";

export { effectiveDeliveryBranch, verifyPublication } from "./publication-receipt.ts";

export interface PublicationOptions {
    signal?: AbortSignal;
    expectedTree?: string;
    expectedHead?: string;
    remote?: PublicationRemote;
}

async function checkedPlan(project: Project, writer: PlanWriter, executionId: string, expectedApprovalHash: string) {
    const { plans } = openPlanStore(project);
    const plan = await plans.checkWriter(writer);
    if (plan.state.executionId !== executionId) throw new Error("The recorded execution attempt changed.");
    if (plan.state.approvedHash !== expectedApprovalHash || approvalHash(plan.body) !== expectedApprovalHash)
        throw new Error("Confirm the changed Plan before publishing it.");
    if (!(
        (plan.state.status === "reviewed" || plan.state.status === "verified") &&
        plan.state.validation.status === "passed"
    ))
        throw new Error("The Plan must pass validation and review before publication.");
    return { plans, plan };
}

async function sealSource(cwd: string, name: string, expectedTree: string) {
    if ((await captureWorktreeTree(cwd)) !== expectedTree)
        throw new Error("The implementation changed after review. Validate the current work before publishing.");
    if ((await executionGit(cwd, "rev-parse", "HEAD^{tree}")) !== expectedTree) {
        await executionGit(cwd, "add", "-A", "--", ".");
        if ((await executionGit(cwd, "write-tree")) !== expectedTree)
            throw new Error("The staged changes differ from the reviewed work.");
        await executionGit(cwd, "commit", "-m", `Complete ${name}`);
    }
    if (
        (await executionGit(cwd, "rev-parse", "HEAD^{tree}")) !== expectedTree ||
        (await executionGit(cwd, "status", "--porcelain", "--untracked-files=all"))
    )
        throw new Error("The implementation changed while sealing it. Validate the current work before publishing.");
    return executionGit(cwd, "rev-parse", "HEAD^{commit}");
}

/** Publish the reviewed candidate while retaining the Plan writer. Verification follows recording. */
export async function publishValidatedPlan(
    project: Project,
    writer: PlanWriter,
    executionId: string,
    expectedApprovalHash: string,
    { signal, expectedTree, expectedHead, remote: explicitRemote }: PublicationOptions = {},
): Promise<Plan> {
    const { plans, plan } = await checkedPlan(project, writer, executionId, expectedApprovalHash);
    if (plan.state.publication.status === "published" || plan.state.publication.status === "in_place") return plan;
    const revision = planRevision(plan);
    const assertCurrent = async () => {
        signal?.throwIfAborted();
        const current = await plans.checkWriter(writer);
        if (planRevision(current) !== revision)
            throw new Error("The Plan changed during publication. Review it before retrying.");
    };
    try {
        const location = await executionLocation(project, plan);
        await assertCurrent();
        if (location.executionMode === "non_git_in_place")
            return await plans.advance(writer, { type: "publication", outcome: { status: "in_place" } }, revision);
        if (!expectedTree) throw new Error("The reviewed Git tree is required before publication.");
        if (expectedHead && (await executionGit(location.executionCwd, "rev-parse", "HEAD^{commit}")) !== expectedHead)
            throw new Error("The execution branch changed after review. Validate the updated work before publishing.");
        const sourceCommit = await sealSource(location.executionCwd, plan.name, expectedTree);
        const { deliveryBranch, targetBranch } = plan.initialSettings;
        const selectedBranch =
            location.landingBranch ??
            effectiveDeliveryBranch({
                deliveryBranch: typeof deliveryBranch === "string" ? deliveryBranch : undefined,
                targetBranch: typeof targetBranch === "string" ? targetBranch : undefined,
            }) ??
            location.worktreeBaseBranch;
        const remote =
            explicitRemote ?? (await publicationUpstream(project.root, selectedBranch, location.worktreeBaseBranch));
        const landingBranch = remote?.ref.slice("refs/heads/".length) ?? selectedBranch;
        const commit = await publishExecutionWorktreeIsolated({
            project,
            planId: plan.id,
            sourceCommit,
            landingBranch: selectedBranch,
            remote,
            signal,
            async assertCurrent() {
                await assertCurrent();
                if (
                    (await executionGit(location.executionCwd, "rev-parse", "HEAD")) !== sourceCommit ||
                    (await executionGit(location.executionCwd, "status", "--porcelain", "--untracked-files=all"))
                )
                    throw new Error(
                        "The worktree changed during publication. Validate the current work before retrying.",
                    );
            },
        });
        return await plans.advance(
            writer,
            { type: "publication", outcome: { status: "published", landingBranch, commit, ...(remote && { remote }) } },
            revision,
        );
    } catch (error) {
        if (!signal?.aborted) {
            const reason = error instanceof Error ? error.message : String(error);
            await plans
                .advance(writer, { type: "publication", outcome: { status: "failed", reason } }, revision)
                .catch(() => {});
        }
        throw error;
    }
}

/** Verify a settled publication after any Work Record has been saved. */
export async function finishPlanPublication(
    project: Project,
    writer: PlanWriter,
    executionId: string,
    expectedApprovalHash: string,
): Promise<Plan> {
    const { plans, plan } = await checkedPlan(project, writer, executionId, expectedApprovalHash);
    if (plan.state.status === "verified") return plan;
    if (!(await verifyPublication(project, plan.state.publication)))
        throw new Error("Confirm publication on the landing branch before verifying this Plan.");
    const verified = await plans.advance(writer, { type: "verify", at: new Date().toISOString() }, planRevision(plan));
    if (verified.state.publication.status === "published")
        await removeCleanPublicationStage(project, verified.id, verified.state.publication.commit).catch(() => {});
    return verified;
}
