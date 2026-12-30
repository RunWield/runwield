import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, planRevision, type Plan, type PlanWriter } from "@runwield/plan-store";
import {
    isSameFilesystemPath,
    openRegistry,
    planningCheckoutBranch,
    planningCheckoutWorktree,
    projectGit,
    type Project,
} from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { executionGit, inspectExecutionGit } from "./execution-git.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { inspectCheckoutCleanup, removeInspectedCheckout, type CheckoutCleanup } from "./isolated-publication.ts";
import { deletePlanBranch, inspectPlanBranch } from "./plan-branch.ts";
import { gitContains, verifyPublication } from "./publication-receipt.ts";

interface CleanupLocation {
    path: string;
    branch: string;
}

interface KeptLeftover extends CleanupLocation {
    reason: string;
}

interface RemovedLeftovers extends CleanupLocation {
    worktreeRemoved: boolean;
    branches: string[];
}

type NoCleanup = { kind: "nothing_to_do" } | { kind: "disabled" };
type KeptCleanup = { kind: "kept"; leftovers: KeptLeftover[]; removed?: RemovedLeftovers };
export type DeliveredCleanupResult = NoCleanup | KeptCleanup | { kind: "removed"; removed: RemovedLeftovers };

interface BranchRemoval {
    branch: string;
    tip?: string;
}

interface PreparedCleanup extends CleanupLocation {
    kind: "ready";
    worktree: string;
    checkout?: Exclude<CheckoutCleanup, { kind: "keep" }>;
    prunable?: string;
    branches: BranchRemoval[];
    leftovers: KeptLeftover[];
    needsRemoteConfirmation: boolean;
}

type Assessment = NoCleanup | KeptCleanup | PreparedCleanup;

type Inspection =
    | NoCleanup
    | KeptCleanup
    | ({ kind: "ready"; leftovers: KeptLeftover[]; needsRemoteConfirmation: boolean } & CleanupLocation);

export function deliveredWorktreePublication(plan: Plan) {
    const { status, execution, publication } = plan.state;
    if (
        plan.type === "change" &&
        status === PlanStatuses.VERIFIED &&
        execution?.mode === "worktree" &&
        publication.status === "published"
    )
        return publication;
}

function cleanupEnabled(project: Project) {
    return workflowExecutionPreferences.read(project.root, { skipMigration: true, strict: true })
        .cleanupMergedWorktrees;
}

function kept(location: CleanupLocation, reason: string): KeptCleanup {
    return { kind: "kept", leftovers: [{ path: location.path, branch: location.branch, reason }] };
}

async function otherPlanBranches(project: Project, planId: string, worktree: string) {
    const registry = openRegistry(project);
    const branches = new Set<string>();
    const add = (branch?: Plan["settings"][string]) => {
        if (typeof branch === "string" && branch.trim()) branches.add(branch.trim().toLowerCase());
    };
    for (const [id, entry] of await registry.registrations()) {
        if (id === planId || !entry.worktree) continue;
        if (entry.worktree.toLowerCase() === worktree.toLowerCase())
            throw new Error(`The worktree is also registered to Plan ${id}.`);
        add(entry.branch);
        add(planningCheckoutBranch(basename(entry.worktree)));
    }
    for (const checkout of await registry.checkouts()) {
        const owner = checkout.planId ?? checkout.pendingPlanId;
        if (owner === planId) continue;
        if (planningCheckoutWorktree(checkout.id).toLowerCase() === worktree.toLowerCase())
            throw new Error("A different planning checkout owns the worktree.");
        add(planningCheckoutBranch(checkout.id));
        add(checkout.targetBranch);
    }
    for await (const other of openPlanStore(project).plans.readSavedPlans()) {
        if (other.id === planId) continue;
        add(other.settings.targetBranch);
        add(other.settings.deliveryBranch);
        const { execution, publication, approvedDelivery } = other.state;
        if (publication.status === "published") add(publication.landingBranch);
        if (approvedDelivery?.kind === "git") add(approvedDelivery.target);
        if (execution?.mode === "worktree") {
            add(execution.baseBranch);
            add(execution.landingBranch);
        }
    }
    return branches;
}

async function checkoutPath(path: string) {
    try {
        return await realpath(path);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        const parent = await realpath(dirname(path)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return dirname(path);
        });
        return join(parent, basename(path));
    }
}

// Git skips the cleanliness check when the folder is absent. Inspect the remaining index first.
async function verifyPrunableWorktree(project: Project, path: string, branch: string) {
    if (await lstat(path, { throwIfNoEntry: false })) throw new Error("The missing worktree path is occupied.");
    const worktrees = await inspectExecutionGit(project.root, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "worktrees",
    ]);
    const matches: string[] = [];
    for (const entry of await readdir(worktrees, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const gitDir = join(worktrees, entry.name);
        const pointer = await readFile(join(gitDir, "gitdir"), "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
        });
        if (pointer && relative(resolve(gitDir, pointer.replace(/\r?\n$/, "")), join(path, ".git")) === "")
            matches.push(gitDir);
    }
    const [gitDir] = matches;
    if (!gitDir || matches.length !== 1) throw new Error("Could not identify the missing worktree's Git directory.");
    const expected = new Set([
        "commondir",
        "gitdir",
        "HEAD",
        "index",
        "logs",
        "ORIG_HEAD",
        "COMMIT_EDITMSG",
        "config.worktree",
    ]);
    const entries = await readdir(gitDir);
    const unexpected = entries.find((entry) => entry !== "refs" && !expected.has(entry));
    if (unexpected || (entries.includes("refs") && (await readdir(join(gitDir, "refs"))).length))
        throw new Error(`The missing worktree still has Git data that needs inspection (${unexpected ?? "refs"}).`);
    const git = (args: string[]) => inspectExecutionGit(project.root, [`--git-dir=${gitDir}`, ...args]);
    if (
        (await git(["symbolic-ref", "HEAD"])) !== `refs/heads/${branch}` ||
        (await git([
            "diff",
            "--cached",
            "--raw",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=none",
            "--ita-visible-in-index",
            "HEAD",
            "--",
        ]))
    )
        throw new Error("The missing worktree's Git branch or index could not be verified.");
}

async function assess(project: Project, plan: Plan): Promise<Assessment> {
    const publication = deliveredWorktreePublication(plan);
    if (!publication) return { kind: "nothing_to_do" };
    if (!cleanupEnabled(project)) return { kind: "disabled" };
    const registered = await projectGit.worktreeRegistration(project, plan.id);
    if (!registered) return { kind: "nothing_to_do" };
    const { path, branch, worktree } = registered;
    if (plan.validationCheckpoint) return kept(registered, "The Plan has a pending validation or recording step.");
    try {
        const { commit, landingBranch, remote } = publication;
        if (!remote && !(await gitContains(project.root, commit, `refs/heads/${landingBranch}`)))
            return kept(registered, `The landing branch ${landingBranch} no longer contains the published commit.`);

        const resolved = await checkoutPath(path);
        const checkouts = await executionGit(project.root, "worktree", "list", "--porcelain", "-z");
        const entries = checkouts.split("\0\0").map((entry) => entry.split("\0"));
        if (!entries[0]?.[0]?.startsWith("worktree ")) throw new Error("Git did not report the primary checkout.");
        const listed = entries.find(([folder]) => {
            if (!folder?.startsWith("worktree ")) return false;
            const location = folder.slice("worktree ".length);
            return relative(resolved, location) === "" || relative(path, location) === "";
        });
        if (listed === entries[0] || (await isSameFilesystemPath(project.root, path)))
            return kept(registered, "The registered path is the primary checkout.");
        const fromWorktree = relative(resolved, await realpath(getCwd()));
        if (!isAbsolute(fromWorktree) && fromWorktree !== ".." && !fromWorktree.startsWith(`..${sep}`))
            return kept(registered, "The current process is running inside the worktree.");

        const tree = await projectGit.worktree(project, plan.id);
        if (
            (tree && !listed) ||
            (listed &&
                (!listed.includes(`branch refs/heads/${branch}`) ||
                    listed.some((fact) => fact === "locked" || fact.startsWith("locked "))))
        )
            return kept(registered, "Git does not list the expected unlocked worktree and branch.");
        if (tree && (tree.branch !== branch || tree.path !== path))
            return kept(registered, `The registered worktree is on ${tree.branch}, expected ${branch}.`);
        const prunable = !tree && listed?.some((fact) => fact === "prunable" || fact.startsWith("prunable "));
        if (!tree && listed && !prunable)
            return kept(registered, "Git lists a worktree whose files could not be inspected.");
        if (prunable) await verifyPrunableWorktree(project, resolved, branch);

        const candidates = [...new Set([branch, planningCheckoutBranch(basename(worktree))])].filter(
            (name) => name.toLowerCase() !== landingBranch.toLowerCase(),
        );
        const branches: BranchRemoval[] = [];
        const leftovers: KeptLeftover[] = [];
        const otherBranches = await otherPlanBranches(project, plan.id, worktree);
        for (const name of candidates) {
            const ref = await inspectPlanBranch(project.root, plan.id, name);
            if (!ref.tip && !ref.ownReservation && !ref.protectedRef) continue;
            let reason;
            if (ref.protectedRef) reason = "The branch has a symbolic ref or a reservation for another Plan.";
            else if (otherBranches.has(name.toLowerCase())) reason = "Another Plan uses the branch.";
            else if (ref.checkout && relative(resolved, ref.checkout) !== "" && relative(path, ref.checkout) !== "")
                reason = `The branch is checked out at ${ref.checkout}.`;
            else if (ref.tip && !(await gitContains(project.root, ref.tip, commit)))
                reason = "The branch has commits that are not in the published commit.";
            if (reason) leftovers.push({ path, branch: name, reason });
            else branches.push({ branch: name, tip: ref.tip });
        }
        const checkout = tree ? await inspectCheckoutCleanup(path) : undefined;
        if (checkout?.kind === "keep") return kept(registered, checkout.reason);
        if (checkout && checkout.head.ref !== `refs/heads/${branch}`)
            return kept(registered, "The worktree is no longer on the registered branch.");
        if (checkout && !(await gitContains(path, checkout.head.commit, commit)))
            return kept(registered, "The worktree has commits that are not in the published commit.");
        return {
            kind: "ready",
            path,
            branch,
            worktree,
            checkout,
            prunable: prunable ? resolved : undefined,
            branches,
            leftovers,
            needsRemoteConfirmation: Boolean(remote),
        };
    } catch (error) {
        return kept(registered, error instanceof Error ? error.message : String(error));
    }
}

/** Inspect leftovers without touching the network, the Plan, or the repository. */
export async function inspectDeliveredPlanCleanup(project: Project, plan: Plan): Promise<Inspection> {
    const result = await assess(project, plan);
    if (result.kind !== "ready") return result;
    const { path, branch, leftovers, needsRemoteConfirmation } = result;
    return { kind: "ready", path, branch, leftovers, needsRemoteConfirmation };
}

async function verifyLocalLanding(
    project: Project,
    publication: NonNullable<ReturnType<typeof deliveredWorktreePublication>>,
) {
    const ref = `refs/heads/${publication.landingBranch}`;
    const tip = await inspectExecutionGit(project.root, ["rev-parse", "--verify", ref]);
    if (!(await gitContains(project.root, publication.commit, tip)))
        throw new Error(`The landing branch ${publication.landingBranch} no longer contains the published commit.`);
    return { ref, tip };
}

/** Call after the using Session has moved out of the delivered checkout. */
export async function cleanDeliveredPlan(project: Project, writer: PlanWriter): Promise<DeliveredCleanupResult> {
    const { plans } = openPlanStore(project);
    const registry = openRegistry(project);
    let action: CleanupLocation | undefined;
    let partial: RemovedLeftovers | undefined;
    try {
        const saved = await plans.readSavedById(writer.id);
        const publication = deliveredWorktreePublication(saved);
        if (!publication) return { kind: "nothing_to_do" };
        if (!cleanupEnabled(project)) return { kind: "disabled" };
        const registered = await projectGit.worktreeRegistration(project, writer.id);
        if (!registered) return { kind: "nothing_to_do" };
        action = registered;
        const removed: RemovedLeftovers = {
            path: registered.path,
            branch: registered.branch,
            worktreeRemoved: false,
            branches: [],
        };
        partial = removed;
        if (publication.remote && !(await verifyPublication(project, publication)))
            return kept(
                registered,
                `The landing branch ${publication.landingBranch} no longer contains the published commit.`,
            );
        return await plans.withMaintenanceWriter(writer, async (current) => {
            if (planRevision(current) !== planRevision(saved))
                throw new Error("The delivered Plan changed during cleanup.");
            const result = await assess(project, current);
            if (result.kind !== "ready") return result;
            if (result.worktree !== registered.worktree || result.branch !== registered.branch)
                throw new Error("The Plan's worktree registration changed during cleanup.");
            if (result.prunable) await verifyPrunableWorktree(project, result.prunable, result.branch);
            const landing = publication.remote ? undefined : await verifyLocalLanding(project, publication);
            if (result.checkout) {
                await removeInspectedCheckout(project, result.path, result.checkout, landing);
                removed.worktreeRemoved = true;
            } else if (result.prunable) {
                if (await lstat(result.path, { throwIfNoEntry: false }))
                    throw new Error("The missing worktree path is occupied.");
                await executionGit(project.root, "worktree", "remove", "--", result.path);
            }
            for (const branch of result.branches) {
                action = { path: result.path, branch: branch.branch };
                await deletePlanBranch(project.root, current.id, branch.branch, branch.tip, landing);
                removed.branches.push(branch.branch);
            }
            action = registered;
            if (landing) await verifyLocalLanding(project, publication);
            await registry.releaseWorktree(current.id, result.worktree);
            return result.leftovers.length
                ? { kind: "kept", leftovers: result.leftovers, removed }
                : { kind: "removed", removed };
        });
    } catch (error) {
        if (!action) {
            // A failed settings read or path check does not erase the recorded worktree location.
            const entry = (await registry.registrations()).get(writer.id);
            if (!entry?.worktree) throw error;
            action = {
                path: join(project.path, entry.worktree),
                branch: entry.branch ?? planningCheckoutBranch(basename(entry.worktree)),
            };
        }
        return { ...kept(action, error instanceof Error ? error.message : String(error)), removed: partial };
    }
}
