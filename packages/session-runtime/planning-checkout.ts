/**
 * @module session-runtime/planning-checkout
 * Select the managed Git checkout a planning turn reads and edits, so primary-checkout branch switches
 * and pending edits do not change what Planner or Architect sees.
 */

import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, PlanInUse, type Plan } from "@runwield/plan-store";
import {
    isSameFilesystemPath,
    openRegistry,
    projectGit,
    projects,
    type PlanningCheckout,
    type Project,
} from "@runwield/projects";
import { targetTip } from "@runwield/workflow/checkout-refresh";
import { isGitCheckout } from "@runwield/workflow/execution-git";
import { configuredTargetBranch, resolvePlanTarget } from "@runwield/workflow/plan-target";
import { withReviewWriter } from "./plan-review.ts";
import { selectLaunchCheckout, SessionCheckoutUnavailable } from "./persistence/session-checkout.ts";
import type { SessionTranscriptReader } from "./transcript-records.ts";
import type { HostedSession } from "./hosted-session.ts";

export const PLANNING_CHECKOUT_CUSTOM_TYPE = "runwield.planning_checkout";

const planningAgents = new Set<string>([agentRegistry.ids.primary.PLANNER, agentRegistry.ids.primary.ARCHITECT]);

export function isPlanningAgent(agentName: string) {
    return planningAgents.has(agentRegistry.normalizeName(agentName));
}

function recordedCheckout(manager: SessionTranscriptReader | null) {
    const entries = manager?.getBranch?.() ?? manager?.getEntries?.() ?? [];
    const marker = entries.findLast(
        (entry) =>
            entry.type === "custom" && "customType" in entry && entry.customType === PLANNING_CHECKOUT_CUSTOM_TYPE,
    );
    const data = marker && "data" in marker ? marker.data : undefined;
    return data && typeof data === "object" && "checkoutId" in data && typeof data.checkoutId === "string"
        ? {
              checkoutId: data.checkoutId,
              planId: "planId" in data && typeof data.planId === "string" ? data.planId : undefined,
          }
        : undefined;
}

async function reservedPlan(project: Project, id: string) {
    try {
        const plan = await openPlanStore(project).plans.get(id);
        return plan.id === id ? plan : undefined;
    } catch (error) {
        if (!(error instanceof Error && error.message === `Document not found: ${id}`)) throw error;
    }
}

/** A Plan returned to draft keeps its execution record, and its worktree is open for planning again. */
function executionStarted({ state }: Plan) {
    return Boolean(state.execution) && state.status !== PlanStatuses.DRAFT;
}

/** The worktree a draft already owns, whether planning or execution created it. */
async function ownedWorktree(project: Project, plan: Plan) {
    const owned = await projectGit.worktree(project, plan.id);
    if (!owned && plan.state.execution?.mode === "worktree")
        throw new Error(`The saved worktree for ${plan.name} is unavailable. Restore it to continue planning.`);
    if (owned && owned.branch !== owned.ownedBranch)
        throw new Error(
            `The Plan checkout at ${owned.path} is on ${owned.branch}. Restore ${owned.ownedBranch} to continue.`,
        );
    return owned;
}

async function resumeSessionCheckout(
    hostedSession: HostedSession,
    project: Project,
    checkout: Pick<PlanningCheckout, "id" | "planId" | "pendingPlanId">,
    open: (plan?: Plan) => Promise<{ path: string } | undefined>,
) {
    const planId = checkout.planId ?? checkout.pendingPlanId;
    const plan = planId ? await reservedPlan(project, planId) : undefined;
    if (!plan) return checkout.planId ? undefined : open();
    if (plan.archived || executionStarted(plan)) return;
    const { plans } = openPlanStore(project);
    const existing = hostedSession.getPlanningWriter(project.id, plan.id);
    try {
        return await withReviewWriter(
            plans,
            plan,
            `Planning ${plan.name}`,
            () => Promise.resolve(false),
            async (writer, retain) => {
                if (executionStarted(await plans.checkWriter(writer))) return;
                const tree = await open(plan);
                if (!tree) return;
                if (checkout.pendingPlanId && !(await openRegistry(project).bindCheckout(checkout.id, plan.id)))
                    throw new Error("The Plan’s worktree registration conflicts with its planning checkout.");
                if (writer.token !== existing?.token)
                    await hostedSession.keepDraftOpen(project, { projectId: project.id, writer, retain });
                return tree;
            },
            existing,
        );
    } catch (error) {
        if (!(error instanceof PlanInUse) && !(error instanceof Error && error.message === "Plan lock lost"))
            throw error;
    }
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

async function selectCheckout(hostedSession: HostedSession, project: Project, sessionId: string, planId?: string) {
    const { plans } = openPlanStore(project);
    const plan = planId ? await plans.get(planId) : undefined;
    // An archived or started Plan keeps the directory its execution or recovery selected.
    if (plan && (plan.archived || executionStarted(plan))) return;
    if (plan) {
        const writer = hostedSession.getPlanningWriter(project.id, plan.id);
        if (!writer) throw new Error(`Open ${plan.name} for planning before editing its checkout.`);
        await plans.checkWriter(writer);
        const saved = await projectGit.planningCheckoutFor(project, plan.id);
        if (saved) {
            const tree = await projectGit.openPlanningCheckout(project, saved);
            if (!(await openRegistry(project).bindCheckout(saved.id, plan.id)))
                throw new Error("The Plan’s worktree registration conflicts with its planning checkout.");
            return { path: tree.path, checkoutId: saved.id };
        }
        const owned = await ownedWorktree(project, plan);
        if (owned) return { path: owned.path, checkoutId: owned.id };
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

    const { planWorktree, candidates } = await savedPlanningCheckouts(
        project,
        sessionId,
        hostedSession.getRootSessionManager(),
    );
    if (planWorktree) {
        const tree = await resumeSessionCheckout(hostedSession, project, planWorktree, (draft) =>
            draft ? verifyRecordedPlanWorktree(project, sessionId, draft, planWorktree.id) : Promise.resolve(undefined),
        );
        if (tree) return { path: tree.path, checkoutId: planWorktree.id };
    }
    for (const checkout of candidates) {
        const tree = await resumeSessionCheckout(hostedSession, project, checkout, () =>
            projectGit.openPlanningCheckout(project, checkout, { requireExisting: true }),
        );
        if (tree) return { path: tree.path, checkoutId: checkout.id };
    }
    const source = await startingSource(project, selectLaunchCheckout(hostedSession) ?? hostedSession.cwd);
    const tree = await projectGit.createPlanningCheckout(project, {
        sessionId,
        sourceBranch: source.branch,
        targetBranch: configuredTargetBranch(project.root) ?? source.branch,
        startCommit: source.commit,
    });
    return { path: tree.path, checkoutId: tree.checkout.id };
}

async function savedPlanningCheckouts(project: Project, sessionId: string, manager: SessionTranscriptReader | null) {
    const registry = await openRegistry(project).checkouts();
    const marker = recordedCheckout(manager);
    const recorded = registry.find(
        ({ id, sessionId: owner, planId }) => id === marker?.checkoutId && (owner === sessionId || planId),
    );
    const recent = registry
        .filter(({ id, sessionId: owner }) => id !== recorded?.id && owner === sessionId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    // Execution can create a Plan's worktree without a planning checkout record.
    const planWorktree =
        marker?.planId && !registry.some(({ id }) => id === marker.checkoutId)
            ? { id: marker.checkoutId, planId: marker.planId }
            : undefined;
    return { planWorktree, candidates: recorded ? [recorded, ...recent] : recent };
}

async function verifyRecordedPlanWorktree(project: Project, sessionId: string, plan: Plan, checkoutId: string) {
    try {
        const tree = await ownedWorktree(project, plan);
        if (tree?.id === checkoutId) return tree;
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new SessionCheckoutUnavailable(sessionId, projectGit.planningCheckoutPath(project, checkoutId), error);
    }
    throw new SessionCheckoutUnavailable(sessionId, projectGit.planningCheckoutPath(project, checkoutId));
}

/** Verify a saved planning destination without creating a worktree or acquiring a writer. */
export async function savedPlanningDirectory(project: Project, sessionId: string, manager: SessionTranscriptReader) {
    const { planWorktree, candidates } = await savedPlanningCheckouts(project, sessionId, manager);
    if (planWorktree) {
        const plan = await reservedPlan(project, planWorktree.planId);
        if (plan && !plan.archived && !executionStarted(plan))
            return (await verifyRecordedPlanWorktree(project, sessionId, plan, planWorktree.id)).path;
    }
    for (const checkout of candidates) {
        const owner = checkout.planId ?? checkout.pendingPlanId;
        const plan = owner ? await reservedPlan(project, owner) : undefined;
        if ((checkout.planId && !plan) || (plan && (plan.archived || executionStarted(plan)))) continue;
        const selected = await projectGit.verifyPlanningCheckout(project, checkout).catch((error: Error) => {
            throw new SessionCheckoutUnavailable(
                sessionId,
                projectGit.planningCheckoutPath(project, checkout.id),
                error,
            );
        });
        if (!selected.present) throw new SessionCheckoutUnavailable(sessionId, selected.path);
        return selected.path;
    }
}

/**
 * Return the checkout a planning turn should use, or undefined when the Session keeps its current files:
 * unsaved Sessions, independent live operations, active executions and non-Git Projects.
 * A new Session's first planning turn captures its starting branch and committed tip; later turns,
 * restarts and new runtimes for the same saved Session find the same checkout again.
 */
export async function selectPlanningCheckout(
    hostedSession: HostedSession,
    planId?: string,
    options?: { leavingExecution: true },
): Promise<string | undefined> {
    const managed = hostedSession.getManagedMetadata();
    if (
        !managed ||
        hostedSession.independentOperation ||
        (hostedSession.getActiveExecutionWorkflow() && !options?.leavingExecution)
    )
        return;
    const project = projects.inspect(hostedSession.cwd);
    if (!project || project.id !== managed.projectId || !(await isGitCheckout(project.root))) return;
    const selected = await selectCheckout(hostedSession, project, managed.runwieldSessionId, planId);
    if (!selected) return;
    const manager = hostedSession.getRootSessionManager();
    if (manager?.appendCustomEntry && recordedCheckout(manager)?.checkoutId !== selected.checkoutId)
        manager.appendCustomEntry(PLANNING_CHECKOUT_CUSTOM_TYPE, { checkoutId: selected.checkoutId, planId });
    return selected.path;
}

const checkoutMutationTools = new Set([
    "write",
    "edit",
    "multi_file_edit",
    "write_docs",
    "edit_docs",
    "bash",
    "background_task",
    "create_image",
    "artifact_written",
    "delegate_agent",
]);

export function isPlanningCheckoutMutation(toolName: string) {
    return checkoutMutationTools.has(toolName);
}

async function planningToolCheckout(hostedSession: HostedSession, cwd: string, agentName: string) {
    const rootAgent = hostedSession.rootAgentState.readSelection()?.agentName;
    if (!isPlanningAgent(agentName) && !(rootAgent && isPlanningAgent(rootAgent))) return;
    const managed = hostedSession.getManagedMetadata();
    if (!managed || hostedSession.independentOperation || hostedSession.getActiveExecutionWorkflow()) return;
    const project = projects.inspect(cwd);
    if (!project || project.id !== managed.projectId) return;
    const checkout = await projectGit.planningCheckoutAt(project, cwd);
    if (checkout)
        return {
            project,
            planId:
                checkout.planId ??
                (checkout.pendingPlanId && (await reservedPlan(project, checkout.pendingPlanId))?.id),
        };
    const recorded = recordedCheckout(hostedSession.getRootSessionManager());
    if (!recorded?.planId) return;
    const tree = await projectGit.worktree(project, recorded.planId);
    if (tree && (await isSameFilesystemPath(tree.path, cwd))) return { project, planId: recorded.planId };
}

/** Check at tool dispatch, including when the checkout became Plan-owned during this turn. */
export async function checkPlanningCheckoutWriter(hostedSession: HostedSession, cwd: string, agentName: string) {
    const selected = await planningToolCheckout(hostedSession, cwd, agentName);
    if (!selected?.planId) return;
    const { project, planId } = selected;
    const plans = openPlanStore(project).plans;
    const writer = hostedSession.getPlanningWriter(project.id, planId);
    if (!writer) throw new Error("Open the saved draft for planning before editing its checkout.");
    if (executionStarted(await plans.checkWriter(writer)))
        throw new Error("Execution has started. This checkout is no longer open for planning.");
}

/** Finish or verify a binding made by a first save. Editing another draft cannot select an owner. */
export async function claimPlanningCheckout(project: Project, cwd: string, planId: string) {
    const checkout = await projectGit.planningCheckoutAt(project, cwd);
    if (!checkout || (checkout.planId ?? checkout.pendingPlanId) !== planId) return false;
    await projectGit.openPlanningCheckout(project, checkout);
    if (!checkout.planId && !(await openRegistry(project).bindCheckout(checkout.id, planId)))
        throw new Error("The Plan already uses a different checkout.");
    return true;
}
