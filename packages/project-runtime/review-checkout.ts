import { dirname, join, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { removeWorktreeGitArtifacts, runGit, resolveWorktreeParent } from "./git-worktree-driver.ts";

/** Directory for temporary standalone reviews created by this host. */
export function reviewCheckoutParent(root: string) {
    return join(dirname(resolveWorktreeParent(root, undefined)), "review-worktrees");
}

/** Remove a clean review checkout after verifying its location and the last head observed by the host. */
export async function removeCleanReviewCheckout(root: string, path: string, observedHead: string) {
    if (
        dirname(await realpath(path)) !== (await realpath(reviewCheckoutParent(root))) ||
        dirname(resolve(path)) !== resolve(reviewCheckoutParent(root)) ||
        (await runGit(path, ["rev-parse", "HEAD"])).trim() !== observedHead
    )
        throw new Error("Review checkout changed. Its files were preserved.");
    await removeWorktreeGitArtifacts({ projectRoot: root, path });
}
