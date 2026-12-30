import { PlanStatuses, type PlanPublication } from "@runwield/plan-lifecycle";
import { approvalHash, openPlanStore, planRevision, type Plan, type PlanWriter } from "@runwield/plan-store";
import { captureWorktreeTree, type Project } from "@runwield/projects";
import {
    commitThroughHooks,
    HookRejected,
    resumeHookCommitFold,
    type HookAdjustment,
    type HookCommitFold,
} from "./hook-commit.ts";
import type { PublicationRepair, SealedSource, StagingMerge } from "./validation-attempt.ts";
import { executionGit } from "./execution-git.ts";
import { SetupMovedHistory, SetupRejected, type ExecutionSetupInteraction } from "./execution-setup.ts";
import {
    inspectPublicationRepair,
    preparePublicationRepair,
    PublicationConflict,
    PublicationReintegrationRequired,
    publishExecutionWorktreeIsolated,
    removeCleanPublicationStage,
    sealPublicationRepair,
    verifyAcceptedPublicationRepair,
    type PublicationRepairEvidence,
    type PublicationRepairReceipt,
} from "./isolated-publication.ts";
import { effectiveDeliveryBranch, verifyPublication } from "./publication-receipt.ts";
import { publicationUpstream, type PublicationRemote } from "./publication-target.ts";
import { executionLocation } from "./workflow-source.ts";

export { effectiveDeliveryBranch, verifyPublication } from "./publication-receipt.ts";

export class PublicationSourceChanged extends Error {}

export interface PublicationOptions {
    signal?: AbortSignal;
    expectedTree?: string;
    expectedHead?: string;
    sealedSource?: SealedSource;
    stagingMerge?: StagingMerge;
    onSourceSealed?(source: SealedSource): Promise<Plan>;
    onStagingMerge?(merge: StagingMerge): Promise<Plan>;
    onPreservedFiles?(path: string): Promise<Plan>;
    remote?: PublicationRemote;
    repair?: PublicationRepairReceipt;
    setupInteraction?: ExecutionSetupInteraction;
}

async function checkedPlan(project: Project, writer: PlanWriter, executionId: string, expectedApprovalHash: string) {
    const { plans } = openPlanStore(project);
    const plan = await plans.checkWriter(writer);
    if (plan.state.executionId !== executionId) throw new Error("The recorded execution attempt changed.");
    if (plan.state.approvedHash !== expectedApprovalHash || approvalHash(plan.body) !== expectedApprovalHash)
        throw new Error("Confirm the changed Plan before publishing it.");
    if (!(
        (plan.state.status === PlanStatuses.REVIEWED || plan.state.status === PlanStatuses.VERIFIED) &&
        plan.state.validation.status === "passed"
    ))
        throw new Error("The Plan must pass validation and review before publication.");
    return { plans, plan };
}

async function sealSource(
    cwd: string,
    name: string,
    expectedTree: string,
    sealed: SealedSource | undefined,
    save: (source: SealedSource) => Promise<void>,
    signal?: AbortSignal,
): Promise<SealedSource> {
    const head = await executionGit(cwd, "rev-parse", "HEAD^{commit}");
    if (sealed && !sealed.fold) {
        await assertSealedSource(cwd, sealed.commit, sealed.adjustment?.committedTree ?? expectedTree);
        return sealed;
    }
    if (sealed?.fold) {
        const result = await resumeHookCommitFold(cwd, sealed.fold, head, signal);
        await assertSealedSource(cwd, result.commit, result.adjustment?.committedTree ?? expectedTree);
        await save(result);
        return result;
    }
    if ((await captureWorktreeTree(cwd)) !== expectedTree)
        throw new PublicationSourceChanged(
            "The implementation changed after review. Validate the current work before publishing.",
        );
    let result: SealedSource = { commit: head };
    if ((await executionGit(cwd, "rev-parse", `${head}^{tree}`)) !== expectedTree) {
        await executionGit(cwd, "add", "-A", "--", ".");
        if ((await executionGit(cwd, "write-tree")) !== expectedTree)
            throw new PublicationSourceChanged("The staged changes differ from the reviewed work.");
        result = await commitThroughHooks(cwd, "source_seal", expectedTree, ["commit", "-m", `Complete ${name}`], {
            signal,
            beforeFold: (fold) => save({ commit: fold.commit, fold }),
        });
    }
    await assertSealedSource(cwd, result.commit, result.adjustment?.committedTree ?? expectedTree);
    await save(result);
    return result;
}

type WorktreeLocation = Extract<Awaited<ReturnType<typeof executionLocation>>, { executionMode: "worktree" }>;

async function publicationDestination(
    project: Project,
    plan: Plan,
    location: WorktreeLocation,
    explicitRemote?: PublicationRemote,
) {
    const { deliveryBranch, targetBranch } = plan.settings;
    const landingBranch =
        location.landingBranch ??
        effectiveDeliveryBranch({
            deliveryBranch: typeof deliveryBranch === "string" ? deliveryBranch : undefined,
            targetBranch: typeof targetBranch === "string" ? targetBranch : undefined,
        }) ??
        location.worktreeBaseBranch;
    const remote =
        explicitRemote ?? (await publicationUpstream(project.root, landingBranch, location.worktreeBaseBranch));
    return { landingBranch, remote };
}

async function assertSealedSource(cwd: string, sourceCommit: string, expectedTree: string) {
    if (
        (await executionGit(cwd, "rev-parse", "HEAD^{commit}")) !== sourceCommit ||
        (await captureWorktreeTree(cwd)) !== expectedTree ||
        (await executionGit(cwd, "status", "--porcelain", "--untracked-files=all"))
    )
        throw new PublicationSourceChanged(
            "The reviewed worktree changed during publication. Its files are preserved.",
        );
}

interface PlanPublicationRepair {
    project: Project;
    plan: Plan;
    evidence: PublicationRepairEvidence;
    repairSetup?: PublicationRepair;
    sealingRepairReport?: boolean;
    expectedTree: string;
    signal?: AbortSignal;
    setupInteraction?: ExecutionSetupInteraction;
    fold?: HookCommitFold;
    beforeFold?(fold: HookCommitFold, setupAdjustment?: HookAdjustment): Promise<void>;
    onPreservedFiles?(path: string): void | Promise<void>;
}

async function publicationRepairInput({
    project,
    plan,
    evidence,
    expectedTree,
    repairSetup,
    sealingRepairReport,
    signal,
    setupInteraction,
    onPreservedFiles,
}: PlanPublicationRepair) {
    const location = await executionLocation(project, plan);
    if (location.executionMode !== "worktree")
        throw new Error("Publication repair requires the reviewed Git worktree.");
    const destination = await publicationDestination(project, plan, location);
    const assertSource = () => assertSealedSource(location.executionCwd, evidence.sourceCommit, expectedTree);
    await assertSource();
    return {
        project,
        planId: plan.id,
        ...destination,
        signal,
        setupInteraction,
        repairSetup,
        sealingRepairReport,
        onPreservedFiles,
        sourceCommit: evidence.sourceCommit,
        assertSource,
    };
}

export async function inspectPlanPublicationRepair(repair: PlanPublicationRepair) {
    return await inspectPublicationRepair(
        await publicationRepairInput(repair),
        repair.evidence,
        repair.repairSetup?.setupPreMerge,
    );
}

async function writableRepairInput(repair: PlanPublicationRepair, assertCurrent: () => Promise<void>) {
    const { assertSource, ...input } = await publicationRepairInput(repair);
    return {
        ...input,
        async assertCurrent() {
            await assertCurrent();
            await assertSource();
        },
    };
}

export async function preparePlanPublicationRepair(repair: PlanPublicationRepair, assertCurrent: () => Promise<void>) {
    return await preparePublicationRepair(
        await writableRepairInput(repair, assertCurrent),
        repair.evidence,
        repair.fold,
        repair.beforeFold,
    );
}

export async function completePlanPublicationRepair(
    repair: PlanPublicationRepair,
    assertCurrent: () => Promise<void>,
    fold?: HookCommitFold,
    beforeFold?: (fold: HookCommitFold, setupAdjustment?: HookAdjustment) => Promise<void>,
) {
    return await sealPublicationRepair(
        await writableRepairInput(repair, assertCurrent),
        repair.evidence,
        fold,
        beforeFold,
    );
}

export function publishedCommitLines(publication: PlanPublication): string | undefined {
    if (publication.status !== "published") return;
    return [
        `Published commit ${publication.commit} on ${publication.landingBranch}.`,
        ...(publication.hookAdjustments ?? []).map(
            ({ site, files, expectedTree, committedTree }) =>
                `${site === "setup" ? "Worktree setup" : "Git hook"} adjusted ${files.join(", ")}. Expected tree: ${expectedTree}. Committed tree: ${committedTree}.`,
        ),
    ].join("\n");
}

/** Publish the reviewed candidate while retaining the Plan writer. Verification follows recording. */
export async function publishValidatedPlan(
    project: Project,
    writer: PlanWriter,
    executionId: string,
    expectedApprovalHash: string,
    {
        signal,
        expectedTree,
        expectedHead,
        remote: explicitRemote,
        repair,
        setupInteraction,
        sealedSource,
        stagingMerge,
        onSourceSealed,
        onStagingMerge,
        onPreservedFiles,
    }: PublicationOptions = {},
): Promise<Plan> {
    const { plans, plan } = await checkedPlan(project, writer, executionId, expectedApprovalHash);
    if (plan.state.publication.status === "published" || plan.state.publication.status === "in_place") return plan;
    let revision = planRevision(plan);
    const assertCurrent = async () => {
        signal?.throwIfAborted();
        const current = await plans.checkWriter(writer);
        if (planRevision(current) !== revision)
            throw new Error("The Plan changed during publication. Review it before retrying.");
    };
    const saveSource = async (source: SealedSource) => {
        await assertCurrent();
        if (onSourceSealed) revision = planRevision(await onSourceSealed(source));
        sealedSource = source;
    };
    const saveStage = async (merge: StagingMerge) => {
        await assertCurrent();
        if (onStagingMerge) revision = planRevision(await onStagingMerge(merge));
        stagingMerge = merge;
    };
    const savePublished = async (branch: string, commit: string, remote?: PublicationRemote) => {
        await assertCurrent();
        const execution = plan.state.execution;
        const implementationAdjustment = execution?.mode === "worktree" && execution.implementationHookAdjustment;
        const setupAdjustment = execution?.mode === "worktree" && execution.setupHookAdjustment;
        const hookAdjustments = [
            ...(setupAdjustment ? [setupAdjustment] : []),
            ...(implementationAdjustment ? [implementationAdjustment] : []),
            ...(sealedSource?.adjustment ? [sealedSource.adjustment] : []),
            ...(repair?.hookAdjustments ?? []),
            ...(stagingMerge?.setupAdjustment ? [stagingMerge.setupAdjustment] : []),
            ...(stagingMerge?.adjustment ? [stagingMerge.adjustment] : []),
        ];
        return await plans.advance(
            writer,
            {
                type: "publication",
                outcome: {
                    status: "published",
                    landingBranch: remote?.ref.slice("refs/heads/".length) ?? branch,
                    commit,
                    ...(remote && { remote }),
                    ...(hookAdjustments.length && { hookAdjustments }),
                },
            },
            revision,
        );
    };
    try {
        if (repair && (await verifyAcceptedPublicationRepair(project, repair, signal))) {
            const { landingBranch, remote } = repair.evidence;
            return await savePublished(landingBranch, repair.commit, remote);
        }
        const location = await executionLocation(project, plan);
        await assertCurrent();
        if (location.executionMode === "non_git_in_place")
            return await plans.advance(writer, { type: "publication", outcome: { status: "in_place" } }, revision);
        if (!expectedTree) throw new Error("The reviewed Git tree is required before publication.");
        if (
            !repair &&
            !sealedSource &&
            expectedHead &&
            (await executionGit(location.executionCwd, "rev-parse", "HEAD^{commit}")) !== expectedHead
        )
            throw new PublicationSourceChanged(
                "The execution branch changed after review. Validate the updated work before publishing.",
            );
        const sourceCommit =
            repair?.evidence.sourceCommit ??
            (await sealSource(location.executionCwd, plan.name, expectedTree, sealedSource, saveSource, signal)).commit;
        const destination = await publicationDestination(project, plan, location, explicitRemote);
        const commit = await publishExecutionWorktreeIsolated({
            project,
            planId: plan.id,
            sourceCommit,
            ...destination,
            signal,
            repair,
            stagingMerge,
            onStagingMerge: saveStage,
            async onPreservedFiles(path) {
                await assertCurrent();
                if (onPreservedFiles) revision = planRevision(await onPreservedFiles(path));
            },
            setupInteraction,
            async assertCurrent() {
                await assertCurrent();
                await assertSealedSource(
                    location.executionCwd,
                    sourceCommit,
                    sealedSource?.adjustment?.committedTree ?? expectedTree,
                );
            },
        });
        return await savePublished(destination.landingBranch, commit, destination.remote);
    } catch (error) {
        if (
            !signal?.aborted &&
            !(
                error instanceof PublicationSourceChanged ||
                error instanceof PublicationConflict ||
                error instanceof HookRejected ||
                error instanceof SetupRejected ||
                error instanceof SetupMovedHistory ||
                error instanceof PublicationReintegrationRequired
            )
        ) {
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
    if (plan.state.status === PlanStatuses.VERIFIED) return plan;
    if (!(await verifyPublication(project, plan.state.publication)))
        throw new Error("Confirm publication on the landing branch before verifying this Plan.");
    const verified = await plans.advance(writer, { type: "verify", at: new Date().toISOString() }, planRevision(plan));
    if (verified.state.publication.status === "published")
        await removeCleanPublicationStage(project, verified.id, verified.state.publication.commit).catch(() => {});
    return verified;
}
