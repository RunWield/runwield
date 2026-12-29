import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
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
import { executionGit } from "./execution-git.ts";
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
        if (tree && !(await gitContains(path, "HEAD", commit)))
            return kept(registered, "The worktree has commits that are not in the published commit.");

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
        const checkout: CheckoutCleanup | undefined = tree
            ? await inspectCheckoutCleanup(path)
            : listed
              ? { kind: "clean" }
              : undefined;
        if (checkout?.kind === "keep") return kept(registered, checkout.reason);
        return {
            kind: "ready",
            path,
            branch,
            worktree,
            checkout,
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

/** Call after the using Session has moved out of the delivered checkout. */
export async function cleanDeliveredPlan(project: Project, writer: PlanWriter): Promise<DeliveredCleanupResult> {
    const { plans } = openPlanStore(project);
    const saved = await plans.readSavedById(writer.id);
    const publication = deliveredWorktreePublication(saved);
    if (!publication) return { kind: "nothing_to_do" };
    if (!cleanupEnabled(project)) return { kind: "disabled" };
    const registered = await projectGit.worktreeRegistration(project, writer.id);
    if (!registered) return { kind: "nothing_to_do" };
    const removed: RemovedLeftovers = {
        path: registered.path,
        branch: registered.branch,
        worktreeRemoved: false,
        branches: [],
    };
    let action: CleanupLocation = registered;
    try {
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
            if (result.checkout) {
                await removeInspectedCheckout(project, result.path, result.checkout);
                removed.worktreeRemoved = true;
            }
            for (const branch of result.branches) {
                action = { path: result.path, branch: branch.branch };
                await deletePlanBranch(project.root, current.id, branch.branch, branch.tip);
                removed.branches.push(branch.branch);
            }
            action = registered;
            await openRegistry(project).releaseWorktree(current.id, result.worktree);
            return result.leftovers.length
                ? { kind: "kept", leftovers: result.leftovers, removed }
                : { kind: "removed", removed };
        });
    } catch (error) {
        return { ...kept(action, error instanceof Error ? error.message : String(error)), removed };
    }
}
