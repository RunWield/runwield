import { captureWorktreeTree, diffTrees, getWorkflowDiff } from "./git-snapshot.ts";
import { getBranchHead, isCommitAncestorOfBranch } from "./git-worktree-driver.ts";

/**
 * Each method asks Git for a branch or working tree fact. Tests can substitute
 * the Git subprocess through this port. RunWield's checkout, repair and
 * publication decisions stay with their owners.
 */
export interface GitPort {
    // Local branch evidence.

    /** Resolve refs/heads/<branch> to its current commit. */
    branchHead(projectRoot: string, branch: string): Promise<string>;
    /**
     * Ask Git whether the local branch contains the commit. The commit is the
     * ancestor and the branch tip is the descendant.
     */
    isAncestor(projectRoot: string, commit: string, branch: string): Promise<boolean>;

    // Working tree evidence.

    /** Capture tracked changes and untracked, non-ignored files without changing the checkout's Git index. */
    captureTree(cwd: string): Promise<string>;
    /** Return the patch from the baseline tree to the later tree. */
    diffTrees(cwd: string, fromTree: string, toTree: string): Promise<string>;
    /** Capture the current working tree and return the patch from the supplied baseline. */
    diffAgainstTree(cwd: string, baselineTree: string): Promise<string>;
}

/** Create the subprocess-backed Git port for a host to pass to Workflow. */
export function createGitPort(): GitPort {
    return {
        branchHead: (projectRoot, branch) => getBranchHead(projectRoot, branch),
        isAncestor: (projectRoot, commit, branch) => isCommitAncestorOfBranch(projectRoot, commit, branch),
        captureTree: (cwd) => captureWorktreeTree(cwd),
        diffTrees: (cwd, fromTree, toTree) => diffTrees(cwd, fromTree, toTree),
        diffAgainstTree: (cwd, baselineTree) => getWorkflowDiff(cwd, baselineTree),
    };
}
