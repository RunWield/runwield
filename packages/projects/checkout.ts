import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function checkoutGitDirectory(root: string): string | undefined {
    const gitPath = join(root, ".git");
    const stat = statSync(gitPath, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return realpathSync(gitPath);
    if (!stat?.isFile()) return;
    const locator = /^gitdir:\s*(.+)$/i.exec(readFileSync(gitPath, "utf8").trim())?.[1];
    if (locator) return realpathSync(resolve(root, locator));
}

/** Resolve the main checkout through Git's shared administrative directory for linked worktrees. */
export function resolvePrimaryCheckoutRoot(root: string): string {
    try {
        if (!statSync(join(root, ".git"), { throwIfNoEntry: false })?.isFile()) return root;
        const admin = checkoutGitDirectory(root);
        if (!admin) return root;
        const commonPath = join(admin, "commondir");
        if (!statSync(commonPath, { throwIfNoEntry: false })?.isFile()) return root;
        const common = realpathSync(resolve(admin, readFileSync(commonPath, "utf8").trim()));
        if (dirname(admin) !== join(common, "worktrees")) return root;
        if (basename(common) === ".git" && checkoutGitDirectory(dirname(common)) === common) return dirname(common);

        return configuredMainCheckout(common) ?? root;
    } catch {
        return root;
    }
}

// Git lists a separate administrative directory as the main worktree for submodules.
// Accept core.worktree only when the actual checkout points back to that directory.
function configuredMainCheckout(common: string): string | undefined {
    const config = join(common, "config");
    if (!statSync(config, { throwIfNoEntry: false })?.isFile()) return;
    const worktree = spawnSync("git", ["config", "--file", config, "--null", "--get", "core.worktree"], {
        encoding: "utf8",
        timeout: 10000,
    });
    if (worktree.status !== 0 || !worktree.stdout.endsWith("\0")) return;
    const primary = realpathSync(resolve(common, worktree.stdout.slice(0, -1)));
    return checkoutGitDirectory(primary) === common ? primary : undefined;
}

/** Resolve Git's first porcelain record to the actual main checkout when Git lists its admin directory. */
export function normalizeGitWorktreeList(records: string): string {
    const end = records.indexOf("\0");
    const prefix = "worktree ";
    if (end === -1 || !records.startsWith(prefix)) return records;
    try {
        const listed = records.slice(prefix.length, end);
        const primary = configuredMainCheckout(realpathSync(listed));
        return primary ? prefix + primary + records.slice(end) : records;
    } catch {
        return records;
    }
}
