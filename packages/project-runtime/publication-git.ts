import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
    assertPreMergeCandidateUnchanged,
    findCheckoutPathForBranch,
    getBranchHead,
    isSameFilesystemPath,
    mergeExecutionWorktree,
    runGit,
} from "./git-worktree-driver.ts";
import { withWorktreeRegistryLock } from "./registry-driver.ts";
import { checkoutWorktreeForPublication } from "./retained-worktrees.ts";

export async function assertPublicationSourceCandidate(executionCwd: string, sealedExecutionCommit: string) {
    await assertPreMergeCandidateUnchanged({
        worktreePath: executionCwd,
        sealedExecutionCommit,
        allowedPlanPaths: [],
    });
    if ((await runGit(executionCwd, ["rev-parse", "HEAD"])).trimEnd() !== sealedExecutionCommit)
        throw new Error("The execution worktree changed after the validated candidate was sealed.");
}

interface ExternalPublicationTarget {
    projectRoot: string;
    executionBranch: string;
    targetBranch: string;
    preservePlanPaths: string[];
}

interface IsolatedPublicationStaging extends ExternalPublicationTarget {
    kind: "staging_clone";
    sourceRoot: string;
    sealedExecutionCommit: string;
}

interface UnregisteredPublicationCheckout extends ExternalPublicationTarget {
    kind: "unregistered_checkout";
    executionCwd: string;
    planName: string;
    planDescription?: string;
    sealedExecutionCommit: string;
    targetCommit: string;
}

/** Merge in an independent publication clone or a source with no Runtime reservation. */
export async function mergeExternalPublicationCheckout(
    request: IsolatedPublicationStaging | UnregisteredPublicationCheckout,
): Promise<void> {
    if (request.kind === "staging_clone") {
        const configuredSource = (
            await runGit(request.projectRoot, ["remote", "get-url", "runwield-source"])
        ).trimEnd();
        const checkoutRoot = (await runGit(request.projectRoot, ["rev-parse", "--show-toplevel"])).trimEnd();
        const branch = (await runGit(request.projectRoot, ["symbolic-ref", "--short", "HEAD"])).trimEnd();
        if (
            !isAbsolute(configuredSource) ||
            !(await isSameFilesystemPath(request.sourceRoot, configuredSource)) ||
            !(await isSameFilesystemPath(request.projectRoot, checkoutRoot)) ||
            (await isSameFilesystemPath(request.sourceRoot, request.projectRoot)) ||
            branch !== request.targetBranch
        )
            throw new Error("The isolated publication clone does not match its source and target.");
        const [source, stage] = await Promise.all([
            runGit(request.sourceRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
            runGit(request.projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        ]);
        if ((await realpath(source.trimEnd())) === (await realpath(stage.trimEnd())))
            throw new Error("Publication staging must be an independent Git repository.");
        if ((await getBranchHead(request.projectRoot, request.executionBranch)) !== request.sealedExecutionCommit)
            throw new Error("The staged execution branch changed after the validated candidate was sealed.");
        await mergeExecutionWorktree({
            projectRoot: request.projectRoot,
            branch: request.executionBranch,
            targetBranch: request.targetBranch,
            preservePlanPaths: request.preservePlanPaths,
        });
        return;
    }

    await withWorktreeRegistryLock(request.projectRoot, async () => {
        if (await checkoutWorktreeForPublication(request))
            throw new Error("The publication source now belongs to a registered execution worktree.");
        const checkoutPath = await findCheckoutPathForBranch(request.projectRoot, request.executionBranch);
        if (
            !checkoutPath ||
            !(await isSameFilesystemPath(checkoutPath, request.executionCwd)) ||
            (await isSameFilesystemPath(checkoutPath, request.projectRoot)) ||
            (await runGit(checkoutPath, ["rev-parse", "HEAD"])).trimEnd() !== request.sealedExecutionCommit
        )
            throw new Error("The unregistered publication source is not the sealed execution checkout.");
        await mergeExecutionWorktree({
            projectRoot: request.projectRoot,
            branch: request.executionBranch,
            targetBranch: request.targetBranch,
            worktreePath: request.executionCwd,
            preservePlanPaths: request.preservePlanPaths,
            expectedTargetHead: request.targetCommit,
            sealedExecutionCommit: request.sealedExecutionCommit,
            planName: request.planName,
            planDescription: request.planDescription,
        });
    });
}
