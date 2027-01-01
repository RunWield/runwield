import { assertContainedPath, openNativeFileLock } from "@runwield/resources/fs";
import { randomUUID } from "node:crypto";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { join, basename, relative, resolve } from "node:path";
import type { Project } from "./index.ts";
import { applyPlanningSetup, capturePlanningSetup } from "./planning-setup.ts";
import {
    openRegistry,
    planningCheckoutBranch,
    planningCheckoutWorktree,
    resolveWorktreeRegistration,
    type PlanningCheckout,
} from "./registry.ts";
import {
    assertCompleteWorktree,
    branchHead,
    folderState,
    git,
    inspectWorktree,
    isSameFilesystemPath,
    verifyWorktreeBranch,
} from "./worktree-git.ts";

export { isSameFilesystemPath } from "./worktree-git.ts";

async function withWorktreeCreationLock<T>(project: Project, create: () => Promise<T>): Promise<T> {
    await mkdir(join(project.path, "worktrees"), { recursive: true, mode: 0o700 });
    // Git can read another worktree's metadata before its creation finishes.
    const lock = openNativeFileLock(join(project.path, "worktree-add.lock"));
    try {
        await lock.lock(true);
        return await create();
    } finally {
        lock.close();
    }
}

function addWorktree(project: Project, ...args: string[]) {
    return withWorktreeCreationLock(project, () => git(project.root, "worktree", "add", ...args));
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

async function worktreeRegistration(project: Project, planId: string) {
    const registry = openRegistry(project);
    const registered = await registry.get(planId);
    if (!registered?.worktree) return;
    return {
        worktree: registered.worktree,
        ...resolveWorktreeRegistration(
            project,
            planId,
            registered.worktree,
            registered.branch,
            registered.branch ? [] : await registry.checkouts(),
        ),
    };
}

interface SavedWorktreeBaseline {
    baseCommit: string;
    baselineTree: string;
    implementationCommit?: string;
}

function commitIfPresent(root: string, commit: string) {
    return git(
        root,
        "--no-replace-objects",
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${commit}^{commit}`,
    )
        .then((resolved) => resolved === commit)
        .catch((error) => {
            if (error instanceof Error && "code" in error && error.code === 1) return false;
            throw error;
        });
}

async function containsBase(root: string, baseCommit: string, commit: string) {
    try {
        await git(root, "--no-replace-objects", "merge-base", "--is-ancestor", baseCommit, commit);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === 1) return false;
        throw error;
    }
}

/** Inspect the saved destination and Git history without claiming a folder or moving a branch. */
async function inspectMissingWorktree(
    project: Project,
    planId: string,
    execution: SavedWorktreeBaseline,
    reservedBranch?: string,
) {
    const registry = openRegistry(project);
    const registration = await registry.get(planId);
    if (registration?.worktree && (await folderState(join(project.path, registration.worktree)))) return;

    const planning = await planningCheckoutFor(project, planId);
    const worktree = registration?.worktree ?? planningCheckoutWorktree(planning?.id ?? planId);
    const path = join(project.path, worktree);
    await assertContainedPath(project.path, path);
    if (planning && worktree !== planningCheckoutWorktree(planning.id))
        throw new Error(`The Plan's worktree at ${path} conflicts with planning checkout ${planning.id}.`);
    for (const [owner, entry] of await registry.registrations()) {
        if (owner !== planId && entry.worktree?.toLowerCase() === worktree.toLowerCase())
            throw new Error(`The worktree at ${path} is already registered to Plan ${owner}.`);
    }
    if (!planning && (await registry.checkouts()).some(({ id }) => planningCheckoutWorktree(id) === worktree))
        throw new Error(`The destination ${path} belongs to another planning checkout.`);
    const present = Boolean(await folderState(path));
    const canonicalPath = join(await realpath(project.path), relative(project.path, path));
    const listing = await git(project.root, "worktree", "list", "--porcelain", "-z");
    if (!listing.startsWith("worktree ")) throw new Error(`Could not verify Git worktrees for ${path}.`);
    const records = listing.split("\0\0");
    // A reservation can also name a legacy attempt's landing branch. Only recover it as the worktree
    // branch when Git still links it to this exact destination.
    const reservedHere =
        reservedBranch &&
        !registration?.worktree &&
        records.some((record) => {
            const [location, ...fields] = record.split("\0");
            return (
                (location === `worktree ${canonicalPath}` || location === `worktree ${path}`) &&
                fields.includes(`branch refs/heads/${reservedBranch}`)
            );
        });
    const branch =
        registration?.branch ?? (reservedHere ? reservedBranch : planningCheckoutBranch(planning?.id ?? planId));
    const ref = `refs/heads/${branch}`;
    await git(project.root, "check-ref-format", ref);
    let listedPath: string | undefined;
    for (const record of records) {
        const [location, ...fields] = record.split("\0");
        if (!location?.startsWith("worktree ")) continue;
        const listed = location.slice("worktree ".length);
        if (resolve(listed) === canonicalPath || resolve(listed) === path) {
            if (!present && fields.some((field) => field === "locked" || field.startsWith("locked ")))
                throw new Error(`Git worktree ${path} is locked.`);
            listedPath = listed;
        } else if (fields.includes(`branch ${ref}`)) {
            throw new Error(`Branch ${branch} is already checked out at ${listed}, not ${path}.`);
        }
    }
    if (present) {
        try {
            if (!listedPath || (await inspectWorktree(project, path)).branch !== branch)
                throw new Error(`Git does not list ${path} as a Project worktree on ${branch}.`);
        } catch (cause) {
            throw new Error(
                `The destination ${path} is not a verified Project worktree on ${branch}. Its files were preserved.`,
                { cause },
            );
        }
    }

    const { baseCommit, baselineTree, implementationCommit } = execution;
    if (!(await commitIfPresent(project.root, baseCommit)))
        throw new Error(`Saved base commit ${baseCommit} is missing for ${path}.`);
    const tree = await git(project.root, "--no-replace-objects", "rev-parse", "--verify", `${baseCommit}^{tree}`);
    if (tree !== baselineTree)
        throw new Error(`Saved base commit ${baseCommit} does not match baseline tree ${baselineTree} for ${path}.`);
    const refs = await git(project.root, "for-each-ref", "--format=%(refname)", "--", ref);
    const branchExists = refs.split("\n").includes(ref);
    let startCommit = baseCommit;
    if (branchExists) {
        startCommit = await branchHead(project.root, branch);
        if (!(await containsBase(project.root, baseCommit, startCommit)))
            throw new Error(`Branch ${branch} does not contain saved base commit ${baseCommit}.`);
    } else if (
        implementationCommit &&
        (await commitIfPresent(project.root, implementationCommit)) &&
        (await containsBase(project.root, baseCommit, implementationCommit))
    ) {
        startCommit = implementationCommit;
    }
    return {
        path,
        worktree,
        branch,
        startCommit,
        keepsCommits: startCommit !== baseCommit,
        branchExists,
        present,
        listedPath,
        planning,
    };
}

type MissingWorktree = NonNullable<Awaited<ReturnType<typeof inspectMissingWorktree>>>;

/** Call with the Plan writer, after the user confirms the inspected destination and start commit. */
async function recreateWorktree(
    project: Project,
    planId: string,
    execution: SavedWorktreeBaseline,
    confirmed: MissingWorktree,
    reservedBranch?: string,
) {
    await withWorktreeCreationLock(project, async () => {
        const current = await inspectMissingWorktree(project, planId, execution, reservedBranch);
        if (
            !current ||
            current.path !== confirmed.path ||
            current.branch !== confirmed.branch ||
            current.startCommit !== confirmed.startCommit ||
            current.present !== confirmed.present
        )
            throw new Error(
                `The worktree at ${confirmed.path} changed after confirmation. Resume execution to check it again.`,
            );
        const { path, worktree, branch, startCommit, present, listedPath, branchExists, planning } = current;
        const registry = openRegistry(project);
        const setup = (await registry.get(planId))?.pendingRecreationSetup;
        const files =
            setup?.startCommit === startCommit
                ? setup.files
                : await capturePlanningSetup(project.root, startCommit, ["--no-replace-objects"]);
        // A surviving checkout can already contain user edits. A new checkout needs its own proof of completion.
        await registry.setRecreationSetup(planId, { startCommit, files, checkoutComplete: present });
        if (planning) {
            if (!(await registry.bindCheckout(planning.id, planId, branch)))
                throw new Error(`Could not bind planning checkout ${planning.id} at ${path} to Plan ${planId}.`);
        } else {
            await registry.setWorktree(planId, worktree, branch);
        }
        if (!present) {
            if (await folderState(path)) throw new Error(`The destination ${path} appeared after confirmation.`);
            if (listedPath) await git(project.root, "worktree", "remove", "--", listedPath);
            const args = branchExists ? ["--", path, branch] : ["-b", branch, "--", path, startCommit];
            await git(project.root, "--no-replace-objects", "worktree", "add", ...args);
            // A successful Git checkout can intentionally omit files in a sparse worktree.
            await registry.setRecreationSetup(planId, { startCommit, files, checkoutComplete: true });
        }
        await finishRecreationSetup(project, planId, path, branch, startCommit);
    });
}

async function verifyRecreatedWorktreeHead(project: Project, path: string, branch: string, startCommit: string) {
    const checkout = await inspectWorktree(project, path);
    if (checkout.branch !== branch)
        throw new Error(`The worktree at ${path} is on ${checkout.branch}. Restore ${branch} to continue.`);
    if ((await git(path, "--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}")) !== startCommit)
        throw new Error(`The worktree at ${path} changed after confirmation. Its files were preserved.`);
}

/** Verify the confirmed checkout and finish copying the captured Project files. */
async function finishRecreationSetup(
    project: Project,
    planId: string,
    path: string,
    branch: string,
    startCommit: string,
) {
    await verifyRecreatedWorktreeHead(project, path, branch, startCommit);
    const registry = openRegistry(project);
    const setup = (await registry.get(planId))?.pendingRecreationSetup;
    if (!setup) return;
    if (setup.startCommit !== startCommit) throw new Error(`Project setup at ${path} belongs to a different commit.`);
    if (!setup.checkoutComplete) {
        await assertCompleteWorktree(path, startCommit);
        // Record completion before applying setup, which can itself delete a tracked setup file.
        await registry.setRecreationSetup(planId, { ...setup, checkoutComplete: true });
    }
    await applyPlanningSetup(path, setup.files);
    await registry.finishRecreationSetup(planId);
}

async function registeredWorktreeBranch(project: Project, planId: string) {
    return (await worktreeRegistration(project, planId))?.branch;
}

async function worktree(project: Project, planId: string) {
    const registration = await worktreeRegistration(project, planId);
    if (!registration) return;
    const { path, branch, missingPlanningBranch } = registration;
    if (!(await folderState(path))) return;
    try {
        return {
            ...(await inspectWorktree(project, path)),
            planId,
            ownedBranch: branch,
            ...(missingPlanningBranch && { missingPlanningBranch }),
        };
    } catch {
        throw new Error("The saved worktree and its branch could not be verified.");
    }
}

/** Record a missing branch only after validation has resolved the saved attempt's checkout. */
async function recoverWorktreeBranch(project: Project, planId: string, path: string, branch: string) {
    const tree = await worktree(project, planId);
    if (
        !tree ||
        tree.branch !== branch ||
        tree.ownedBranch !== branch ||
        !(await isSameFilesystemPath(tree.path, path))
    )
        throw new Error("The saved worktree changed while RunWield was recovering its branch registration.");
    if (tree.missingPlanningBranch)
        await openRegistry(project).recoverPlanningBranch(tree.missingPlanningBranch, planId);
}

/** Call while holding the Plan writer. Never overwrite files from a moved Project. */
async function prepareWorktree(
    project: Project,
    planId: string,
    baseBranch: string,
    startCommit?: string,
    branch?: string,
) {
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
    const namedBranch = branch !== undefined;
    branch ??= planningCheckoutBranch(planId);
    const attach = namedBranch && (await verifyWorktreeBranch(project, path, branch));
    const present = await lstat(path).catch((error: Error & { code?: string }) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
    });
    if (present) {
        // A crash can leave a Git worktree in place before the registry update.
        if (!present.isDirectory() || (await inspectWorktree(project, path)).branch !== branch)
            throw new Error("The Plan worktree folder contains unrelated files. Inspect the folder before retrying.");
    }
    const start =
        present || attach
            ? await branchHead(project.root, branch)
            : (startCommit ?? (await branchHead(project.root, baseBranch)));
    const pendingSetup = await capturePlanningSetup(project.root, start);
    if (!present) await addWorktree(project, ...(attach ? ["--", path, branch] : ["-b", branch, "--", path, start]));
    await applyPlanningSetup(path, pendingSetup);
    await openRegistry(project).setWorktree(planId, `worktrees/${planId}`, namedBranch ? branch : undefined);
    return { id: planId, planId, branch, path, ownedBranch: branch };
}

/** Assign a branch to a worktree without changing the launch checkout. Call with the Plan writer. */
async function useWorktreeBranch(project: Project, planId: string, branch: string) {
    const tree = await worktree(project, planId);
    if (!tree) throw new Error("The Plan worktree is unavailable.");
    if (tree.branch !== tree.ownedBranch && tree.branch !== branch)
        throw new Error(`The Plan worktree is on ${tree.branch}. Restore ${tree.ownedBranch} to continue.`);
    if (tree.ownedBranch === branch && tree.branch === branch) return tree;
    if (branch.startsWith("-")) throw new Error(`Invalid worktree branch: ${branch}`);
    const ref = `refs/heads/${branch}`;
    await git(project.root, "check-ref-format", ref);
    const oldBranch = tree.branch;
    const temporary =
        oldBranch !== branch &&
        (oldBranch === planningCheckoutBranch(tree.id) || oldBranch === planningCheckoutBranch(planId));
    const oldHead = temporary ? await git(tree.path, "rev-parse", "--verify", "HEAD^{commit}") : undefined;
    if (tree.branch !== branch) {
        const refs = await git(project.root, "for-each-ref", "--format=%(refname)", ref);
        if (refs.split("\n").includes(ref)) {
            await git(tree.path, "merge-base", "--is-ancestor", "HEAD", ref).catch((cause) => {
                throw new Error(`Branch ${branch} does not contain the planning checkout's commits.`, { cause });
            });
            await git(tree.path, "switch", "--no-guess", "--no-overwrite-ignore", "--", branch);
        } else {
            await git(tree.path, "switch", "--no-track", "--no-overwrite-ignore", "-c", branch);
        }
    }
    await openRegistry(project).setWorktreeBranch(planId, planningCheckoutWorktree(tree.id), branch);
    if (oldHead) await git(project.root, "update-ref", "-d", `refs/heads/${oldBranch}`, oldHead);
    return { ...tree, branch, ownedBranch: branch };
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
    let branch = checkout.pendingBranch ?? planningCheckoutBranch(checkout.id);
    try {
        await assertContainedPath(project.path, path);
        const owner = checkout.planId ?? checkout.pendingPlanId;
        if (owner) {
            const registration = await openRegistry(project).get(owner);
            if (registration?.worktree === planningCheckoutWorktree(checkout.id))
                branch = registration.branch ?? branch;
            else if (checkout.planId || registration?.worktree)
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
        const existingBranch = await branchHead(project.root, branch).catch(() => "");
        if (existingBranch) await addWorktree(project, "--", path, branch);
        else await addWorktree(project, "-b", branch, "--", path, checkout.baseCommit);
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
    /** The committed source for a new branch. An existing branch keeps its own tip. */
    startCommit: string;
    /** Bind the checkout to an existing Plan immediately. */
    planId?: string;
    branch?: string;
}

/** Create a planning checkout at a committed source. The primary checkout's files and index stay untouched. */
async function createPlanningCheckout(project: Project, options: NewPlanningCheckout) {
    const registry = openRegistry(project);
    const { planId, branch } = options;
    const id = randomUUID();
    if (branch !== undefined && !planId) throw new Error("An explicit planning branch requires a Plan ID.");
    const reuse =
        branch !== undefined && (await verifyWorktreeBranch(project, planningCheckoutPath(project, id), branch));
    const targetCommit = await git(
        project.root,
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${options.startCommit}^{commit}`,
    );
    const baseCommit = reuse ? await branchHead(project.root, branch) : targetCommit;
    const replayBaseCommit = reuse ? await git(project.root, "merge-base", targetCommit, baseCommit) : baseCommit;
    const pendingSetup = await capturePlanningSetup(project.root, baseCommit);
    const checkout: PlanningCheckout = {
        id,
        sessionId: options.sessionId,
        sourceBranch: options.sourceBranch ?? options.targetBranch,
        targetBranch: options.targetBranch,
        baseCommit,
        ...(replayBaseCommit !== baseCommit && { replayBaseCommit }),
        ...(pendingSetup.length > 0 && { pendingSetup }),
        createdAt: new Date().toISOString(),
    };
    await registry.addCheckout(planId ? { ...checkout, pendingPlanId: planId, pendingBranch: branch } : checkout);
    if (planId && !(await registry.bindCheckout(checkout.id, planId, branch)))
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
    const interrupted = checkouts.find(
        ({ id, planId: owner, pendingPlanId }) =>
            !owner && !pendingPlanId && registered?.worktree === planningCheckoutWorktree(id),
    );
    return interrupted && { ...interrupted, pendingPlanId: planId };
}

/** Call with the Plan writer after confirmation. Remove only a clean checkout with no unique commits. */
function cleanupUnchangedWorktree(project: Project, planId: string, baseBranch: string, expectedHead: string) {
    return openRegistry(project).cleanupWorktree(planId, baseBranch, expectedHead);
}

export const projectGit = {
    branchHead,
    startingBranch,
    worktree,
    worktreeRegistration,
    registeredWorktreeBranch,
    recoverWorktreeBranch,
    cleanupUnchangedWorktree,
    prepareWorktree,
    inspectMissingWorktree,
    recreateWorktree,
    finishRecreationSetup,
    verifyRecreatedWorktreeHead,
    useWorktreeBranch,
    createPlanningCheckout,
    planningCheckoutPath,
    verifyPlanningCheckout,
    openPlanningCheckout,
    planningCheckoutAt,
    planningCheckoutFor,
};
