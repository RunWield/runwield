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
