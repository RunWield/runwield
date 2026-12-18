/**
 * @module session-runtime/planning-checkout
 * Select the managed Git checkout a planning turn reads and edits, so primary-checkout branch switches
 * and pending edits do not change what Planner or Architect sees.
 */

import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projectGit, projects, type PlanningCheckout, type Project } from "@runwield/projects";
import { targetTip } from "@runwield/workflow/checkout-refresh";
import { isGitCheckout } from "@runwield/workflow/execution-git";
import { configuredTargetBranch, resolvePlanTarget } from "@runwield/workflow/plan-target";
import type { HostedSession } from "./hosted-session.ts";

export const PLANNING_CHECKOUT_CUSTOM_TYPE = "runwield.planning_checkout";

const planningAgents = new Set<string>([agentRegistry.ids.primary.PLANNER, agentRegistry.ids.primary.ARCHITECT]);

export function isPlanningAgent(agentName: string) {
    return planningAgents.has(agentRegistry.normalizeName(agentName));
}

export interface PlanningCheckoutSelection {
    /** Use the Plan's checkout, creating one at its target when it has none. */
    planId?: string;
    /** False for review: use an existing checkout, never create one. */
    create: boolean;
}

function recordedCheckoutId(hostedSession: HostedSession) {
    const manager = hostedSession.getRootSessionManager();
    const entries = manager?.getBranch?.() ?? manager?.getEntries?.() ?? [];
    const marker = entries.findLast(
        (entry) =>
            entry.type === "custom" && "customType" in entry && entry.customType === PLANNING_CHECKOUT_CUSTOM_TYPE,
    );
    const data = marker && "data" in marker ? marker.data : undefined;
    return data && typeof data === "object" && "checkoutId" in data && typeof data.checkoutId === "string"
        ? data.checkoutId
        : undefined;
}

/** A checkout can host planning until its Plan starts execution or leaves the active list. */
async function usable(project: Project, checkout: PlanningCheckout | undefined) {
    if (!checkout) return false;
    if (!checkout.planId) return true;
    const plan = await openPlanStore(project).plans.get(checkout.planId);
    return !plan.archived && !plan.state.execution;
}

/** The committed source for new planning: the branch checked out where the user started. */
async function startingSource(project: Project, cwd: string) {
    const checkoutRoot = projects.identify(cwd).checkoutRoot;
    const managed = await projectGit.planningCheckoutAt(project, checkoutRoot);
    let branch = managed?.targetBranch;
    if (!branch) {
        // A RunWield execution worktree is not where the user started; use the primary checkout instead.
        const managedRoot = await realpath(join(project.path, "worktrees")).catch(() => undefined);
        const root = managedRoot && checkoutRoot.startsWith(managedRoot + sep) ? project.root : checkoutRoot;
        try {
            branch = await projectGit.startingBranch(root);
        } catch (error) {
            branch = configuredTargetBranch(project.root);
            if (!branch) throw error;
        }
    }
    return { branch, commit: await projectGit.branchHead(project.root, branch) };
}

async function selectCheckout(
    hostedSession: HostedSession,
    project: Project,
    sessionId: string,
    { planId, create }: PlanningCheckoutSelection,
) {
    const { plans } = openPlanStore(project);
    const plan = planId ? await plans.get(planId) : undefined;
    // An archived or started Plan keeps the directory its execution or recovery selected.
    if (plan && (plan.archived || plan.state.execution)) return;
    if (plan) {
        const saved = await projectGit.planningCheckoutFor(project, plan.id);
        if (saved && create) {
            const tree = await projectGit.openPlanningCheckout(project, saved);
            if (!(await openRegistry(project).bindCheckout(saved.id, plan.id)))
                throw new Error("The Plan’s worktree registration conflicts with its planning checkout.");
            return { path: tree.path, checkoutId: saved.id };
        }
        const owned = await projectGit.worktree(project, plan.id);
        if (owned) {
            if (owned.branch !== owned.ownedBranch)
                throw new Error(
                    `The Plan checkout at ${owned.path} is on ${owned.branch}. Restore ${owned.ownedBranch} to continue.`,
                );
            return { path: owned.path, checkoutId: owned.id };
        }
        if (!create) return;
        // Children and older drafts get their own checkout at the target their work lands on.
        const target =
            (await resolvePlanTarget(project, plan)) ?? (await startingSource(project, hostedSession.cwd)).branch;
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId,
            targetBranch: target,
            startCommit: await targetTip(project, target, `refs/runwield/refresh-target/${randomUUID()}`),
            planId: plan.id,
        });
        return { path: tree.path, checkoutId: tree.checkout.id };
    }

    if (!create) return;
    const registry = await openRegistry(project).checkouts();
    const recorded = recordedCheckoutId(hostedSession);
    const candidates = [
        registry.find(({ id, sessionId: owner }) => id === recorded && owner === sessionId),
        ...registry
            .filter((checkout) => checkout.sessionId === sessionId && checkout.id !== recorded)
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
    ];
    for (const checkout of candidates) {
        if (!checkout || !(await usable(project, checkout))) continue;
        const tree = await projectGit.openPlanningCheckout(project, checkout);
        return { path: tree.path, checkoutId: checkout.id };
    }
    const source = await startingSource(project, hostedSession.cwd);
    const tree = await projectGit.createPlanningCheckout(project, {
        sessionId,
        sourceBranch: source.branch,
        targetBranch: configuredTargetBranch(project.root) ?? source.branch,
        startCommit: source.commit,
    });
    return { path: tree.path, checkoutId: tree.checkout.id };
}

/**
 * Return the checkout a planning turn should use, or undefined when the Session keeps its current files:
 * unsaved Sessions, independent live operations, active executions and non-Git Projects.
 * A new Session's first planning turn captures its starting branch and committed tip; later turns,
 * restarts and new runtimes for the same saved Session find the same checkout again.
 */
export async function selectPlanningCheckout(
    hostedSession: HostedSession,
    selection: PlanningCheckoutSelection,
): Promise<string | undefined> {
    const managed = hostedSession.getManagedMetadata();
    if (!managed || hostedSession.independentOperation || hostedSession.getActiveExecutionWorkflow()) return;
    const project = projects.inspect(hostedSession.cwd);
    if (!project || project.id !== managed.projectId || !(await isGitCheckout(project.root))) return;
    const selected = await selectCheckout(hostedSession, project, managed.runwieldSessionId, selection);
    if (!selected) return;
    const manager = hostedSession.getRootSessionManager();
    if (manager?.appendCustomEntry && recordedCheckoutId(hostedSession) !== selected.checkoutId)
        manager.appendCustomEntry(PLANNING_CHECKOUT_CUSTOM_TYPE, { checkoutId: selected.checkoutId });
    return selected.path;
}

/** The target recorded for the planning checkout at `cwd`, used as a new Plan's implicit target. */
export async function planningCheckoutTarget(project: Project, cwd: string) {
    return (await projectGit.planningCheckoutAt(project, cwd))?.targetBranch;
}

/**
 * Give the unclaimed planning checkout at `cwd` to a draft saved from it. A checkout that already belongs
 * to another Plan, such as a Sequence container, stays with that Plan. Repeating the call is safe.
 */
export async function claimPlanningCheckout(project: Project, cwd: string, planId: string) {
    const checkout = await projectGit.planningCheckoutAt(project, cwd);
    if (!checkout || (checkout.planId && checkout.planId !== planId)) return;
    const plan = await openPlanStore(project).plans.get(planId);
    if (plan.state.execution || (plan.parentId && !checkout.planId)) return;
    await projectGit.openPlanningCheckout(project, checkout);
    if (!(await openRegistry(project).bindCheckout(checkout.id, planId)))
        throw new Error("The Plan already uses a different checkout.");
}
