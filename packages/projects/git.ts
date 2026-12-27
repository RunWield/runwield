import { assertContainedPath } from "@runwield/resources/fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, lstat } from "node:fs/promises";
import { join, basename } from "node:path";
import { promisify } from "node:util";
import type { Project } from "./index.ts";
import { applyPlanningSetup, capturePlanningSetup } from "./planning-setup.ts";
import { openRegistry, planningCheckoutBranch, planningCheckoutWorktree, type PlanningCheckout } from "./registry.ts";

async function git(folder: string, ...args: string[]) {
    const result = await promisify(execFile)("git", ["-C", folder, ...args], { windowsHide: true });
    return result.stdout.trim();
}

export async function isSameFilesystemPath(left: string, right: string) {
    try {
        return (await realpath(left)) === (await realpath(right));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

function branchHead(root: string, branch: string) {
    return git(root, "rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}^{commit}`);
}

/** The branch checked out in a user's checkout. Planning needs a branch with at least one commit. */
async function startingBranch(checkoutRoot: string) {
    const ref = await git(checkoutRoot, "symbolic-ref", "--quiet", "HEAD").catch(() => "");
    if (!ref.startsWith("refs/heads/"))
        throw new Error(
            `The checkout at ${checkoutRoot} has a detached HEAD. Check out the branch the Plan should target, or set the Project's targetBranch setting, then try again.`,
        );
    const branch = ref.slice("refs/heads/".length);
    await branchHead(checkoutRoot, branch).catch(() => {
        throw new Error(
            `The branch ${branch} in ${checkoutRoot} has no commits yet. Commit the starting code, or set the Project's targetBranch setting, then try again.`,
        );
    });
    return branch;
}

async function folderState(path: string) {
    const folder = await lstat(path).catch((error: Error & { code?: string }) => {
        if (error.code === "ENOENT") return undefined;
        throw new Error("The saved worktree folder could not be read.");
    });
    if (folder && !folder.isDirectory()) throw new Error("The saved worktree is not a directory.");
    return folder;
}

async function registeredWorktreeBranch(project: Project, planId: string) {
    const registered = await openRegistry(project).get(planId);
    if (registered?.worktree) return registered.branch ?? planningCheckoutBranch(planId);
}

async function worktree(project: Project, planId: string) {
    const registered = await openRegistry(project).get(planId);
    if (!registered?.worktree) return;
    const path = join(project.path, registered.worktree);
    if (!(await folderState(path))) return;
    try {
        return {
            ...(await inspectWorktree(project, path)),
            planId,
            ownedBranch: registered.branch ?? planningCheckoutBranch(planId),
        };
    } catch {
        throw new Error("The saved worktree and its branch could not be verified.");
    }
}

async function inspectWorktree(project: Project, path: string) {
    const common = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (
        !(await isSameFilesystemPath(path, await git(path, "rev-parse", "--show-toplevel"))) ||
        !(await isSameFilesystemPath(await common(project.root), await common(path)))
    )
        throw new Error("The saved worktree does not belong to this checkout.");
    const branch = await git(path, "symbolic-ref", "--short", "HEAD");
    return { id: basename(path), path, branch };
}

/** Call while holding the Plan writer. Never overwrite files from a moved Project. */
async function prepareWorktree(project: Project, planId: string, baseBranch: string, startCommit?: string) {
    const planning = await planningCheckoutFor(project, planId);
    if (planning) {
        const tree = await openPlanningCheckout(project, planning);
        if (!(await openRegistry(project).bindCheckout(planning.id, planId)))
            throw new Error("The Plan's worktree registration conflicts with its planning checkout.");
        return { id: planning.id, path: tree.path, branch: tree.branch, planId, ownedBranch: tree.branch };
    }
    const existing = await worktree(project, planId);
    if (existing) return existing;
    const path = join(project.path, "worktrees", planId);
    await assertContainedPath(project.path, path);
    const branch = planningCheckoutBranch(planId);
    const present = await lstat(path).catch((error: Error & { code?: string }) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
    });
    if (present) {
        // A crash can leave a Git worktree in place before the registry update.
        if (!present.isDirectory() || (await inspectWorktree(project, path)).branch !== branch)
            throw new Error("The Plan worktree folder contains unrelated files. Inspect the folder before retrying.");
    }
    const start = present
        ? await branchHead(project.root, branch)
        : (startCommit ?? (await branchHead(project.root, baseBranch)));
    const pendingSetup = await capturePlanningSetup(project.root, start);
    if (!present) {
        await mkdir(join(project.path, "worktrees"), { recursive: true, mode: 0o700 });
        await git(project.root, "worktree", "add", "-b", branch, "--", path, start);
    }
    await applyPlanningSetup(path, pendingSetup);
    await openRegistry(project).setWorktree(planId, `worktrees/${planId}`);
    return { id: planId, planId, branch, path, ownedBranch: branch };
}

export interface PlanningCheckoutTree {
    path: string;
    branch: string;
    checkout: PlanningCheckout;
}

function planningCheckoutPath(project: Project, id: string) {
    return join(project.path, planningCheckoutWorktree(id));
}

async function verifyPlanningCheckout(project: Project, checkout: PlanningCheckout) {
    const path = planningCheckoutPath(project, checkout.id);
    const branch = planningCheckoutBranch(checkout.id);
    try {
        await assertContainedPath(project.path, path);
        if (checkout.planId) {
            const registration = await openRegistry(project).get(checkout.planId);
            if (registration?.worktree !== planningCheckoutWorktree(checkout.id) || registration.branch !== branch)
                throw new Error("The Plan's worktree registration conflicts with its planning checkout.");
        }
        if (!(await folderState(path))) return { path, branch, present: false };
        const actual = await inspectWorktree(project, path);
        if (actual.branch !== branch) throw new Error(`Restore ${branch}; the current branch is ${actual.branch}.`);
        return { path, branch, present: true };
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new Error(`The planning checkout at ${path} could not be verified. ${error.message}`, { cause: error });
    }
}

/** Open a recorded planning checkout. Only explicit Plan work may restore a missing checkout. */
async function openPlanningCheckout(
    project: Project,
    checkout: PlanningCheckout,
    options?: { requireExisting: true },
): Promise<PlanningCheckoutTree> {
    const { path, branch, present } = await verifyPlanningCheckout(project, checkout);
    if (!present) {
        if (options?.requireExisting) throw new Error(`The planning checkout at ${path} is unavailable.`);
        await mkdir(join(project.path, "worktrees"), { recursive: true, mode: 0o700 });
        const existingBranch = await branchHead(project.root, branch).catch(() => "");
        if (existingBranch) await git(project.root, "worktree", "add", "--", path, branch);
        else await git(project.root, "worktree", "add", "-b", branch, "--", path, checkout.baseCommit);
    }
    const { pendingSetup, ...ready } = checkout;
    if (pendingSetup) {
        await applyPlanningSetup(path, pendingSetup);
        await openRegistry(project).finishCheckoutSetup(checkout.id);
    }
    return { path, branch, checkout: ready };
}

export interface NewPlanningCheckout {
    sessionId: string;
    sourceBranch?: string;
    targetBranch: string;
    startCommit: string;
    /** Bind the checkout to an existing Plan immediately. */
    planId?: string;
}

/** Create a planning checkout at a committed source. The primary checkout's files and index stay untouched. */
async function createPlanningCheckout(project: Project, options: NewPlanningCheckout) {
    const registry = openRegistry(project);
    const { planId } = options;
    const baseCommit = await git(
        project.root,
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${options.startCommit}^{commit}`,
    );
    const pendingSetup = await capturePlanningSetup(project.root, baseCommit);
    const checkout: PlanningCheckout = {
        id: randomUUID(),
        sessionId: options.sessionId,
        sourceBranch: options.sourceBranch ?? options.targetBranch,
        targetBranch: options.targetBranch,
        baseCommit,
        ...(pendingSetup.length > 0 && { pendingSetup }),
        createdAt: new Date().toISOString(),
    };
    await registry.addCheckout(planId ? { ...checkout, pendingPlanId: planId } : checkout);
    if (planId && !(await registry.bindCheckout(checkout.id, planId)))
        throw new Error("The Plan already has a worktree. Open the Plan again to use it.");
    return await openPlanningCheckout(project, planId ? { ...checkout, planId } : checkout);
}

/** Find the planning checkout whose folder is `path`, if any. */
async function planningCheckoutAt(project: Project, path: string) {
    const checkout = (await openRegistry(project).checkouts()).find(({ id }) => id === basename(path));
    if (checkout && (await isSameFilesystemPath(join(project.path, planningCheckoutWorktree(checkout.id)), path)))
        return checkout;
}

/** The planning checkout a Plan owns, if it was created for planning. */
async function planningCheckoutFor(project: Project, planId: string) {
    const registry = openRegistry(project);
    const checkouts = await registry.checkouts();
    const owned = checkouts.find((checkout) => (checkout.planId ?? checkout.pendingPlanId) === planId);
    if (owned) return owned;
    const registered = await registry.get(planId);
    // The registry link is written first. Recover a binding interrupted before the checkout record changed.
    return checkouts.find(
        ({ id, planId: owner }) =>
            !owner &&
            registered?.worktree === planningCheckoutWorktree(id) &&
            registered.branch === planningCheckoutBranch(id),
    );
}

export const projectGit = {
    branchHead,
    startingBranch,
    worktree,
    registeredWorktreeBranch,
    prepareWorktree,
    createPlanningCheckout,
    planningCheckoutPath,
    verifyPlanningCheckout,
    openPlanningCheckout,
    planningCheckoutAt,
    planningCheckoutFor,
};
