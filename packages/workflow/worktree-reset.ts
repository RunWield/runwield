import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { approvalHash, canResetPlanExecution, planRevision, type Plan } from "@runwield/plan-store";
import { captureWorktreeTree, isSameFilesystemPath, type Project } from "@runwield/projects";
import { executionGit } from "./execution-git.ts";
import { gitContains } from "./publication-receipt.ts";
import { executionLocation } from "./workflow-source.ts";

async function exists(path: string) {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

function gitPaths(output: string) {
    return output.split("\0").filter(Boolean);
}

function overlaps(left: string, right: string) {
    const a = left.replace(/\/$/, "").normalize("NFD").toLowerCase();
    const b = right.replace(/\/$/, "").normalize("NFD").toLowerCase();
    return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

async function fileFacts(path: string) {
    const { dev, ino, mode, size, mtimeNs, ctimeNs } = await lstat(path, { bigint: true });
    return [dev, ino, mode, size, mtimeNs, ctimeNs].join(":");
}

async function inspectWorktreeReset(project: Project, plan: Plan) {
    if (!canResetPlanExecution(plan)) throw new Error("This Plan cannot reset its execution worktree.");
    if (approvalHash(plan.body) !== plan.state.approvedHash)
        throw new Error("Confirm the changed Plan text before resetting execution.");
    if (await exists(join(project.path, "staging", plan.id)))
        throw new Error("This Plan has a saved publication checkout. Continue publication recovery before resetting.");

    const location = await executionLocation(project, plan);
    if (location.executionMode !== "worktree") throw new Error("This Plan has no execution worktree.");
    const { executionCwd: cwd, worktreeBaseCommit: base, worktreeBranch: branch, baselineTree } = location;
    // executionLocation has matched the registry's Plan-to-worktree record, repository and branch.
    if (await isSameFilesystemPath(cwd, project.root))
        throw new Error("The saved worktree is not this Plan’s dedicated checkout.");
    if (
        (await executionGit(cwd, "rev-parse", "--verify", "--end-of-options", `${base}^{commit}`)) !== base ||
        (await executionGit(cwd, "rev-parse", `${base}^{tree}`)) !== baselineTree
    )
        throw new Error("The saved execution baseline could not be verified.");
    const gitDir = await executionGit(cwd, "rev-parse", "--absolute-git-dir");
    for (const name of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]) {
        if (await exists(join(gitDir, name)))
            throw new Error("Finish or abort the Git operation in the execution worktree before resetting it.");
    }
    const head = await executionGit(cwd, "rev-parse", "HEAD");
    if (!(await gitContains(cwd, base, head)))
        throw new Error("The execution branch no longer descends from its saved baseline.");
    const status = await executionGit(
        cwd,
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--ignored=matching",
    );
    const paths = gitPaths(status);
    const untrackedPaths = paths.filter((path) => path.startsWith("?? ")).map((path) => path.slice(3));
    if (untrackedPaths.some((path) => path.endsWith("/")))
        throw new Error("Move the nested Git checkout out of the execution worktree before resetting it.");
    const untracked = await Promise.all(
        untrackedPaths.map(async (path) => ({ path, facts: await fileFacts(join(cwd, path)) })),
    );
    const ignored = paths.filter((path) => path.startsWith("!! ")).map((path) => path.slice(3));
    if (ignored.length) {
        const tracked = gitPaths(await executionGit(cwd, "ls-tree", "-r", "--name-only", "-z", base));
        const blocked = ignored.find((path) => tracked.some((target) => overlaps(path, target)));
        if (blocked)
            throw new Error(`Move the ignored path ${blocked} out of the execution worktree before resetting it.`);
    }
    const folders = await Promise.all([cwd, gitDir].map((path) => lstat(path, { bigint: true })));
    const identity = JSON.stringify([cwd, gitDir, folders.map(({ dev, ino }) => [String(dev), String(ino)])]);
    const revision = createHash("sha256")
        .update(
            JSON.stringify([
                planRevision(plan),
                identity,
                head,
                status,
                untracked,
                await executionGit(cwd, "write-tree"),
                await captureWorktreeTree(cwd),
            ]),
        )
        .digest("hex");
    return { cwd, base, baselineTree, branch, head, identity, revision, untracked };
}

export async function preparePlanWorktreeReset(project: Project, plan: Plan) {
    const { cwd, revision } = await inspectWorktreeReset(project, plan);
    return { cwd, revision };
}

/** Check the confirmation before retiring the old execution attempt. */
export async function confirmPlanWorktreeReset(project: Project, plan: Plan, confirmedRevision: string) {
    const reset = await inspectWorktreeReset(project, plan);
    if (reset.revision !== confirmedRevision)
        throw new Error("The execution worktree changed. Inspect it and confirm the reset again.");
    return async () => {
        const current = await inspectWorktreeReset(project, plan);
        if (current.revision !== confirmedRevision) throw new Error("The worktree changed before the reset began.");
        await restoreBaseline(project, plan, current);
    };
}

async function restoreBaseline(project: Project, plan: Plan, reset: Awaited<ReturnType<typeof inspectWorktreeReset>>) {
    const ref = `refs/heads/${reset.branch}`;
    const assertBranch = async () => {
        if ((await executionGit(reset.cwd, "symbolic-ref", "HEAD")) !== ref)
            throw new Error("The execution worktree switched branches. Inspect it before retrying the reset.");
    };
    // Compare the old tip and update only this Plan's ref. Restoring the files cannot move a different branch.
    await assertBranch();
    await executionGit(reset.cwd, "update-ref", "-m", "RunWield reset execution", ref, reset.base, reset.head);
    await assertBranch();
    await executionGit(reset.cwd, "read-tree", "--reset", "-u", "--no-recurse-submodules", reset.base);
    const afterReset = await inspectWorktreeReset(project, plan);
    const confirmed = new Map(reset.untracked.map(({ path, facts }) => [path, facts]));
    if (
        afterReset.identity !== reset.identity ||
        afterReset.untracked.some(({ path, facts }) => confirmed.get(path) !== facts)
    )
        throw new Error("The execution worktree changed during reset. New changes were preserved.");
    if (afterReset.untracked.length)
        await executionGit(
            reset.cwd,
            "--literal-pathspecs",
            "clean",
            "-fd",
            "--",
            ...afterReset.untracked.map(({ path }) => path),
        );
    if (
        (await executionGit(reset.cwd, "rev-parse", "HEAD")) !== reset.base ||
        (await captureWorktreeTree(reset.cwd)) !== reset.baselineTree ||
        (await executionGit(reset.cwd, "status", "--porcelain=v1", "--untracked-files=all"))
    )
        throw new Error("The execution worktree did not return to its saved baseline. Inspect it before retrying.");
}
