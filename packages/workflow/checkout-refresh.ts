import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { captureWorktreeTree, openRegistry, projectGit, type PlanningCheckout, type Project } from "@runwield/projects";
import { atomicWriteTextFile } from "@runwield/resources/fs";
import { captureForegroundProcess } from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";
import { gitContains } from "./publication-receipt.ts";
import { branchUpstream } from "./publication-target.ts";

/** Saved before the planning branch or files change, so an interrupted refresh can finish or be inspected. */
interface RefreshReceipt {
    branch: string;
    oldHead: string;
    oldWorktreeTree: string;
    oldIndexTree: string;
    head: string;
    worktreeTree: string;
    indexTree: string;
    base: string;
}

interface RefreshCheckout {
    id: string;
    path: string;
    branch: string;
    checkout?: PlanningCheckout;
}

const snapshotIdentity = {
    GIT_AUTHOR_NAME: "RunWield",
    GIT_AUTHOR_EMAIL: "runwield@localhost",
    GIT_COMMITTER_NAME: "RunWield",
    GIT_COMMITTER_EMAIL: "runwield@localhost",
};

class RefreshConflict extends Error {}

async function gitResult(cwd: string, args: string[], env?: Record<string, string>) {
    const result = await captureForegroundProcess("git", { cwd, args, env: { LC_ALL: "C", ...env } });
    const decoder = new TextDecoder();
    return {
        code: result.code,
        stdout: decoder.decode(result.stdout).trimEnd(),
        stderr: decoder.decode(result.stderr).trim(),
    };
}

/**
 * The newest committed state of a target branch. A configured upstream is fetched without moving the
 * local branch; local-only and local-ahead commits are kept.
 */
export async function readTargetTip(project: Project, target: string, scratchRef: string) {
    const local = await projectGit.branchHead(project.root, target).catch(() => {
        throw new Error(`The target branch ${target} does not exist. Create it or choose another target.`);
    });
    const remote = await branchUpstream(project.root, target);
    if (!remote) return { commit: local };
    let fetched;
    try {
        await executionGit(
            project.root,
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--refmap=",
            "--",
            remote.name,
            `+${remote.ref}:${scratchRef}`,
        );
        fetched = await executionGit(project.root, "rev-parse", "--verify", `${scratchRef}^{commit}`);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
            `Could not read ${remote.name}/${remote.ref.slice("refs/heads/".length)}, so the target could not be refreshed. Nothing was changed. Reconnect and try again. ${detail}`,
            { cause: error },
        );
    } finally {
        await executionGit(project.root, "update-ref", "-d", scratchRef);
    }
    if (fetched === local || (await gitContains(project.root, fetched, local))) return { commit: local };
    if (await gitContains(project.root, local, fetched)) return { commit: fetched, upstreamCommit: fetched };
    throw new Error(
        `The local ${target} and ${remote.name}/${remote.ref.slice("refs/heads/".length)} have diverged. Reconcile them, then try again. Nothing was changed.`,
    );
}

export async function targetTip(project: Project, target: string, scratchRef: string) {
    return (await readTargetTip(project, target, scratchRef)).commit;
}

async function snapshotCommit(cwd: string, tree: string, parent?: string) {
    const args = ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "RunWield refresh snapshot"];
    const result = await gitResult(cwd, args, snapshotIdentity);
    if (result.code !== 0) throw new Error(result.stderr || "Could not save the planning checkout state.");
    return result.stdout;
}

/** Three-way merge of commits without touching any index or files. */
async function mergeTree(cwd: string, base: string, ours: string, theirs: string) {
    const result = await gitResult(cwd, ["merge-tree", "--write-tree", `--merge-base=${base}`, ours, theirs]);
    if (result.code === 1) throw new RefreshConflict(result.stdout.split("\n").slice(1).join("\n").trim());
    if (result.code !== 0) throw new Error(result.stderr || "Git could not combine the planning work with the target.");
    return result.stdout.split("\n")[0];
}

/** Replay commits made since the planning base onto the refreshed target, keeping their authors and messages. */
async function replay(cwd: string, base: string, head: string, onto: string) {
    if (!(await gitContains(cwd, base, head)))
        throw new Error("The planning branch no longer contains its recorded starting commit. Nothing was changed.");
    const commits = [head, "--not", base, onto];
    if (await executionGit(cwd, "rev-list", "--merges", ...commits))
        throw new Error("The planning branch contains merge commits. Rebase them by hand, then try again.");
    let next = onto;
    for (const commit of (await executionGit(cwd, "rev-list", "--reverse", "--topo-order", ...commits))
        .split("\n")
        .filter(Boolean)) {
        const tree = await mergeTree(cwd, `${commit}^`, next, commit);
        const [name, email, date, ...message] = (
            await executionGit(cwd, "show", "-s", "--format=%an%x00%ae%x00%aI%x00%B", commit)
        ).split("\0");
        const result = await gitResult(cwd, ["commit-tree", tree, "-p", next, "-m", message.join("\0")], {
            GIT_AUTHOR_NAME: name,
            GIT_AUTHOR_EMAIL: email,
            GIT_AUTHOR_DATE: date,
        });
        if (result.code !== 0) throw new Error(result.stderr || "Could not replay a planning commit.");
        next = result.stdout;
    }
    return next;
}

async function exists(path: string) {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

async function readReceipt(file: string): Promise<RefreshReceipt | undefined> {
    try {
        return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
}

function protectionRefs(checkoutId: string) {
    const root = `refs/runwield/refresh/${checkoutId}`;
    return { head: `${root}/head`, worktree: `${root}/worktree`, index: `${root}/index` };
}

async function protectIgnoredPaths(cwd: string, tree: string) {
    const gitPaths = (output: string) => output.split("\0").filter(Boolean);
    const ignored = gitPaths(
        await executionGit(
            cwd,
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "--no-empty-directory",
            "-z",
        ),
    );
    if (!ignored.length) return;
    const normalize = (path: string) => path.normalize("NFD").toLowerCase();
    const tracked = gitPaths(await executionGit(cwd, "ls-tree", "-r", "--name-only", "-z", tree)).map(normalize);
    const blocked = ignored.find((path) => {
        const name = normalize(path.replace(/\/$/, ""));
        return tracked.some(
            (target) => target === name || target.startsWith(name + "/") || name.startsWith(target + "/"),
        );
    });
    if (blocked)
        throw new Error(`Move the ignored path ${blocked} out of ${cwd} before refreshing the planning checkout.`);
}

/** Move the branch, files and index to the saved result. Repeating it after an interruption is safe. */
async function applyRefresh(project: Project, tree: RefreshCheckout, file: string, receipt: RefreshReceipt) {
    const { path: cwd, checkout } = tree;
    const ref = `refs/heads/${receipt.branch}`;
    if ((await executionGit(cwd, "symbolic-ref", "HEAD")) !== ref)
        throw new Error(`The planning checkout at ${cwd} switched branches. Restore ${receipt.branch} to continue.`);
    const current = await executionGit(cwd, "rev-parse", ref);
    const files = await captureWorktreeTree(cwd);
    const index = await executionGit(cwd, "write-tree");
    const before = files === receipt.oldWorktreeTree && index === receipt.oldIndexTree;
    const after = files === receipt.worktreeTree && (index === receipt.worktreeTree || index === receipt.indexTree);
    if ((!before && !after) || (current !== receipt.oldHead && current !== receipt.head))
        throw new Error(`The planning checkout at ${cwd} changed during the refresh. Inspect it before retrying.`);
    if (files !== receipt.worktreeTree) await protectIgnoredPaths(cwd, receipt.worktreeTree);
    if (current === receipt.oldHead && current !== receipt.head)
        await executionGit(
            cwd,
            "update-ref",
            "-m",
            "RunWield refresh planning checkout",
            ref,
            receipt.head,
            receipt.oldHead,
        );
    if (files !== receipt.worktreeTree)
        await executionGit(cwd, "read-tree", "--reset", "-u", "--no-recurse-submodules", receipt.worktreeTree);
    if (index !== receipt.indexTree || files !== receipt.worktreeTree)
        await executionGit(cwd, "read-tree", "--no-recurse-submodules", receipt.indexTree);
    if (
        (await captureWorktreeTree(cwd)) !== receipt.worktreeTree ||
        (await executionGit(cwd, "write-tree")) !== receipt.indexTree
    )
        throw new Error(`The planning checkout at ${cwd} changed during the refresh. Inspect it before retrying.`);
    if (checkout) await openRegistry(project).setCheckoutBase(checkout.id, receipt.head, receipt.base);
    await rm(file, { force: true });
    for (const protection of Object.values(protectionRefs(tree.id)))
        await executionGit(cwd, "update-ref", "-d", protection);
}

/**
 * Bring a planning checkout up to date with its target before execution records a baseline.
 * Commits made since the planning base move onto the target; staged, unstaged and untracked edits keep
 * their staging state. A conflict changes nothing. Returns the upstream commit only if it was ahead of the local target.
 */
export async function refreshPlanningCheckout(
    project: Project,
    tree: RefreshCheckout,
    target: string,
    targetSnapshot?: Awaited<ReturnType<typeof readTargetTip>>,
) {
    const cwd = tree.path;
    const gitDir = await executionGit(cwd, "rev-parse", "--absolute-git-dir");
    const file = join(gitDir, "runwield-refresh.json");
    const saved = await readReceipt(file);
    if (saved) await applyRefresh(project, tree, file, saved);
    for (const name of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]) {
        if (await exists(join(gitDir, name)))
            throw new Error(`Finish or abort the Git operation in ${cwd}, then try again.`);
    }
    if ((await executionGit(cwd, "symbolic-ref", "HEAD")) !== `refs/heads/${tree.branch}`)
        throw new Error(`The planning checkout at ${cwd} is not on ${tree.branch}. Restore it to continue.`);
    const oldHead = await executionGit(cwd, "rev-parse", "HEAD^{commit}");
    if (await executionGit(cwd, "ls-files", "--unmerged"))
        throw new Error(`Resolve the unmerged files in ${cwd}, then try again.`);
    const { commit: tip, upstreamCommit } =
        targetSnapshot ?? (await readTargetTip(project, target, `refs/runwield/refresh-target/${tree.id}`));
    const base =
        saved?.base ??
        tree.checkout?.replayBaseCommit ??
        tree.checkout?.baseCommit ??
        (await executionGit(cwd, "merge-base", tip, oldHead));
    if ((await gitContains(cwd, base, tip)) && (await gitContains(cwd, tip, oldHead))) return upstreamCommit;

    const oldIndexTree = await executionGit(cwd, "write-tree");
    const headTree = await executionGit(cwd, "rev-parse", "HEAD^{tree}");
    const oldWorktreeTree = await captureWorktreeTree(cwd);
    const [indexCommit, worktreeCommit] = await Promise.all([
        snapshotCommit(cwd, oldIndexTree, oldHead),
        snapshotCommit(cwd, oldWorktreeTree, oldHead),
    ]);
    try {
        const head = (await gitContains(cwd, oldHead, tip)) ? tip : await replay(cwd, base, oldHead, tip);
        const pending = async (snapshot: string) =>
            (await executionGit(cwd, "rev-parse", `${snapshot}^{tree}`)) === headTree
                ? await executionGit(cwd, "rev-parse", `${head}^{tree}`)
                : await mergeTree(cwd, oldHead, head, snapshot);
        const receipt: RefreshReceipt = {
            branch: tree.branch,
            oldHead,
            oldWorktreeTree,
            oldIndexTree,
            head,
            indexTree: await pending(indexCommit),
            worktreeTree: await pending(worktreeCommit),
            base: tip,
        };
        await protectIgnoredPaths(cwd, receipt.worktreeTree);
        const protection = protectionRefs(tree.id);
        await executionGit(cwd, "update-ref", protection.head, head);
        await executionGit(
            cwd,
            "update-ref",
            protection.worktree,
            await snapshotCommit(cwd, receipt.worktreeTree, head),
        );
        await executionGit(cwd, "update-ref", protection.index, await snapshotCommit(cwd, receipt.indexTree, head));
        await atomicWriteTextFile(file, JSON.stringify(receipt));
        await applyRefresh(project, tree, file, receipt);
        return upstreamCommit;
    } catch (error) {
        if (!(error instanceof RefreshConflict)) throw error;
        throw new Error(
            `The planning work in ${cwd} conflicts with the latest ${target}. Nothing was changed. Resolve the overlap in the planning checkout, then try again.${error.message ? `\n${error.message}` : ""}`,
            { cause: error },
        );
    }
}
