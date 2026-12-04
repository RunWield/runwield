import { lstat, realpath } from "node:fs/promises";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import { gitResult, parseGitWorktreeLocations } from "./worktree-binding.ts";
export { inspectAttachedWorktreeHead, inspectEntryGit, listGitWorktreeLocations } from "./worktree-binding.ts";
/** Git observations and branch preparation used by retained execution hosts. */
export {
    slugify,
    hasExecutionChangesSince,
    hasOnlyExecutionPreparationChangesSince,
    resolveRepositoryDefaultBranch,
    resolveTargetBranchName,
    resolveCurrentCheckoutBranch,
    prepareTargetBranchRef,
    ensureTargetBranchRef,
    getBranchHead,
    isCommitAncestorOfBranch,
    validateWorktreeRecreation,
    getWorktreeStatus,
    type MergeRepairError,
    inspectExecutionWorktreeMergeRisk,
} from "./git-worktree-driver.ts";

/** Return accessible checkout roots currently attached to the repository. */
export async function attachedCheckoutPaths(root: string): Promise<ReadonlySet<string>> {
    const result = await gitResult(root, ["worktree", "list", "--porcelain", "-z"]);
    const paths = new Set<string>();
    if (result.code === 0) {
        for (const checkout of parseGitWorktreeLocations(result.stdout)) {
            const path = await realpath(checkout.path).catch(() => undefined);
            if (path) paths.add(path);
        }
    }
    return paths;
}

/** Read the base Plan of a missing checkout only while its recorded branch still points to that commit. */
export async function readRolledBackCreationDocument(root: string, entry: WorktreeRegistryEntry) {
    try {
        await lstat(entry.path);
        return undefined;
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const head = await gitResult(root, ["rev-parse", "--verify", `refs/heads/${entry.branch}`]);
    if (head.code !== 0 || head.stdout.trim() !== entry.baseCommit) return undefined;
    const document = await gitResult(root, ["show", `${entry.baseCommit}:docs/plans/${entry.planName}.md`]);
    return document.code === 0 ? document.stdout : undefined;
}
