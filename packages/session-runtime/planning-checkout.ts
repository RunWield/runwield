/**
 * @module session-runtime/planning-checkout
 * Select the managed Git checkout a planning turn reads and edits, so primary-checkout branch switches
 * and pending edits do not change what Planner or Architect sees.
 */

import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, join, sep } from "node:path";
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
import { deliveredWorktreePublication } from "@runwield/workflow/delivered-cleanup";
import { executionGit, isGitCheckout } from "@runwield/workflow/execution-git";
import { verifyPublication } from "@runwield/workflow/publication";
import { ensurePlanBranch, readRepositoryDefaultBranch, repositoryDefaultBranch } from "@runwield/workflow/plan-branch";
import { configuredTargetBranch, epicIntegrationBranch, resolvePlanTarget } from "@runwield/workflow/plan-target";
import { withReviewWriter } from "./plan-review.ts";
import { selectLaunchCheckout, SessionCheckoutUnavailable } from "./persistence/session-checkout.ts";
import type { SessionTranscriptReader } from "./transcript-records.ts";
import type { HostedSession, ManagedSessionMetadata } from "./hosted-session.ts";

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

function withDraftWriter<T>(hostedSession: HostedSession, project: Project, plan: Plan, activate: () => Promise<T>) {
    const { plans } = openPlanStore(project);
    const existing = hostedSession.getPlanningWriter(project.id, plan.id);
    return withReviewWriter(
        plans,
        plan,
        `Planning ${plan.name}`,
        () => Promise.resolve(false),
        async (writer, retain) => {
            const current = await plans.checkWriter(writer);
            if (executionStarted(current))
                throw new Error("Execution has started. This checkout is no longer open for planning.");
            const lease = { projectId: project.id, writer, retain };
            const result = await hostedSession.withPlanningWriter(lease, activate);
            if (writer.token !== existing?.token) await hostedSession.keepDraftOpen(project, lease);
            return result;
        },
        existing,
    );
}

async function resumeSessionCheckout(
    hostedSession: HostedSession,
    project: Project,
    checkout: Pick<PlanningCheckout, "id" | "planId" | "pendingPlanId">,
    open: (plan?: Plan) => Promise<{ path: string } | undefined>,
    activate: (path: string) => Promise<void>,
) {
    const planId = checkout.planId ?? checkout.pendingPlanId;
    const plan = planId ? await reservedPlan(project, planId) : undefined;
    if ((checkout.planId && !plan) || (plan && (plan.archived || executionStarted(plan)))) return false;
    const activateCheckout = async () => {
        const tree = await open(plan);
        if (!tree) return false;
        if (plan && checkout.pendingPlanId && !(await openRegistry(project).bindCheckout(checkout.id, plan.id)))
            throw new Error("The Plan’s worktree registration conflicts with its planning checkout.");
        await activate(tree.path);
        return true;
    };
    if (!plan) return activateCheckout();
    let activating = false;
    try {
        return await withDraftWriter(hostedSession, project, plan, () => {
            activating = true;
            return activateCheckout();
        });
    } catch (error) {
        if (
            activating ||
            (!(error instanceof PlanInUse) && !(error instanceof Error && error.message === "Plan lock lost"))
        )
            throw error;
        return false;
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

async function selectExplicitPlanCheckout(
    hostedSession: HostedSession,
    project: Project,
    sessionId: string,
    planId: string,
) {
    const { plans } = openPlanStore(project);
    const plan = await plans.get(planId);
    // An archived or started Plan keeps the directory its execution or recovery selected.
    if (plan.archived || executionStarted(plan)) return;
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
    let startCommit = await targetTip(project, target, `refs/runwield/refresh-target/${randomUUID()}`);
    let branch: string | undefined;
    if (plan.type === "change") {
        const reservation = await ensurePlanBranch({
            projectRoot: project.root,
            planId: plan.id,
            planName: plan.name,
            sourceCommit: startCommit,
        });
        branch = reservation.branch;
        if (!reservation.created) startCommit = await projectGit.branchHead(project.root, branch);
    } else if (plan.type === "epic") {
        branch = epicIntegrationBranch(plan);
        if (branch === target) throw new Error("The Epic integration branch and final merge target must be different.");
        const ref = `refs/heads/${branch}`;
        if (
            (await executionGit(project.root, "for-each-ref", "--format=%(refname)", "--", ref))
                .split("\n")
                .includes(ref)
        )
            startCommit = await projectGit.branchHead(project.root, branch);
    }
    const tree = await projectGit.createPlanningCheckout(project, {
        sessionId,
        targetBranch: target,
        startCommit,
        planId: plan.id,
        branch,
    });
    return { path: tree.path, checkoutId: tree.checkout.id };
}

async function architectStartingSource(project: Project) {
    const configured = configuredTargetBranch(project.root);
    const branch = configured ?? (await readRepositoryDefaultBranch(project.root));
    await repositoryDefaultBranch(project.root, branch);
    return { branch, commit: await projectGit.branchHead(project.root, branch) };
}

async function createSessionPlanningCheckout(
    hostedSession: HostedSession,
    project: Project,
    sessionId: string,
    agentName: string,
) {
    const source =
        agentRegistry.normalizeName(agentName) === agentRegistry.ids.primary.ARCHITECT
            ? await architectStartingSource(project)
            : await startingSource(project, selectLaunchCheckout(hostedSession) ?? hostedSession.cwd);
    const tree = await projectGit.createPlanningCheckout(project, {
        sessionId,
        sourceBranch: source.branch,
        targetBranch: configuredTargetBranch(project.root) ?? source.branch,
        startCommit: source.commit,
    });
    return { path: tree.path, checkoutId: tree.checkout.id };
}

async function savedPlanningCheckouts(
    project: Project,
    sessionId: string,
    manager: SessionTranscriptReader | null,
    checkoutOwnerId = sessionId,
) {
    const registry = openRegistry(project);
    const checkouts = await registry.checkouts();
    const marker = recordedCheckout(manager);
    const recorded = checkouts.find(
        ({ id, sessionId: owner, planId }) => id === marker?.checkoutId && (owner === checkoutOwnerId || planId),
    );
    const missingRecord = marker && !checkouts.some(({ id }) => id === marker.checkoutId);
    if (missingRecord) {
        const release = await registry.releasedPlanningCheckout(marker.checkoutId);
        if (release) {
            const path = projectGit.planningCheckoutPath(project, marker.checkoutId);
            const matches = marker.planId ? release.planId === marker.planId : release.sessionId === checkoutOwnerId;
            if (matches && !(await lstat(path, { throwIfNoEntry: false }))) {
                const plan = await reservedPlan(project, release.planId);
                const publication = plan && deliveredWorktreePublication(plan);
                if (publication && (await verifyPublication(project, publication)))
                    return { released: true, candidates: [] };
            }
            throw new SessionCheckoutUnavailable(sessionId, path);
        }
    }
    if (marker && !recorded && (!marker.planId || !missingRecord))
        throw new SessionCheckoutUnavailable(sessionId, projectGit.planningCheckoutPath(project, marker.checkoutId));
    const recent = checkouts
        .filter(({ id, sessionId: owner }) => id !== recorded?.id && owner === checkoutOwnerId)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    // Execution can create a Plan's worktree without a planning checkout record.
    const planWorktree = marker?.planId && missingRecord ? { id: marker.checkoutId, planId: marker.planId } : undefined;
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

async function verifySavedPlanningCheckout(
    project: Project,
    sessionId: string,
    manager: SessionTranscriptReader | null,
    checkoutOwnerId?: string,
) {
    const { planWorktree, candidates, released } = await savedPlanningCheckouts(
        project,
        sessionId,
        manager,
        checkoutOwnerId,
    );
    if (released) return { released: true } as const;
    if (planWorktree) {
        const plan = await reservedPlan(project, planWorktree.planId);
        if (plan && !plan.archived && !executionStarted(plan)) {
            const tree = await verifyRecordedPlanWorktree(project, sessionId, plan, planWorktree.id);
            return { path: tree.path, checkoutId: planWorktree.id, plan };
        }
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
        return { path: selected.path, checkoutId: checkout.id, plan };
    }
}

/** Verify the Session's saved planning destination without taking a writer. */
export async function savedPlanningDirectory(
    project: Project,
    sessionId: string,
    manager: SessionTranscriptReader,
    checkoutOwnerId?: string,
) {
    const saved = await verifySavedPlanningCheckout(project, sessionId, manager, checkoutOwnerId);
    return saved?.released ? project.root : saved?.path;
}

function requirePlanningProject(cwd: string, managed: ManagedSessionMetadata) {
    try {
        const project = projects.inspect(cwd);
        if (project?.id === managed.projectId) return project;
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new SessionCheckoutUnavailable(managed.runwieldSessionId, cwd, error);
    }
    throw new SessionCheckoutUnavailable(managed.runwieldSessionId, cwd);
}

function recordPlanningCheckout(hostedSession: HostedSession, checkoutId: string, planId?: string) {
    const manager = hostedSession.getRootSessionManager();
    if (manager?.appendCustomEntry && recordedCheckout(manager)?.checkoutId !== checkoutId)
        manager.appendCustomEntry(PLANNING_CHECKOUT_CUSTOM_TYPE, { checkoutId, planId });
}

/** Acquire a claimed checkout's writer before an explicit selection can install write tools. */
export async function withSelectedPlanningCheckout<T>(
    hostedSession: HostedSession,
    agentName: string,
    activate: (cwd?: string) => Promise<T>,
): Promise<T> {
    const managed = hostedSession.getManagedMetadata();
    if (!managed || hostedSession.independentOperation) return activate();
    const project = requirePlanningProject(hostedSession.cwd, managed);
    if (!(await isGitCheckout(project.root))) return activate();
    const { runwieldSessionId } = managed;
    const verified = await verifySavedPlanningCheckout(
        project,
        runwieldSessionId,
        hostedSession.getRootSessionManager(),
    );
    const saved = verified?.released ? undefined : verified;
    const selected =
        saved ?? (await createSessionPlanningCheckout(hostedSession, project, runwieldSessionId, agentName));
    const open = () => {
        recordPlanningCheckout(hostedSession, selected.checkoutId, saved?.plan?.id);
        return activate(selected.path);
    };
    return saved?.plan ? withDraftWriter(hostedSession, project, saved.plan, open) : open();
}

/** Hold a resumed draft writer through activation; retain it only after the Agent is ready. */
export async function withPlanningTurnCheckout(
    hostedSession: HostedSession,
    agentName: string,
    planId: string | undefined,
    activate: (cwd?: string) => Promise<void>,
): Promise<void> {
    const managed = hostedSession.getManagedMetadata();
    if (!managed || hostedSession.independentOperation || hostedSession.getActiveExecutionWorkflow()) return activate();
    const project = requirePlanningProject(hostedSession.cwd, managed);
    if (!(await isGitCheckout(project.root))) return activate();
    const { runwieldSessionId } = managed;
    const open = (path: string, checkoutId: string, owner?: string) => {
        recordPlanningCheckout(hostedSession, checkoutId, owner);
        return activate(path);
    };
    if (planId) {
        const selected = await selectExplicitPlanCheckout(hostedSession, project, runwieldSessionId, planId);
        return selected ? open(selected.path, selected.checkoutId, planId) : activate();
    }
    const { planWorktree, candidates } = await savedPlanningCheckouts(
        project,
        runwieldSessionId,
        hostedSession.getRootSessionManager(),
    );
    if (planWorktree) {
        const opened = await resumeSessionCheckout(
            hostedSession,
            project,
            planWorktree,
            (draft) =>
                draft
                    ? verifyRecordedPlanWorktree(project, runwieldSessionId, draft, planWorktree.id)
                    : Promise.resolve(undefined),
            (path) => open(path, planWorktree.id, planWorktree.planId),
        );
        if (opened) return;
    }
    for (const checkout of candidates) {
        const opened = await resumeSessionCheckout(
            hostedSession,
            project,
            checkout,
            () => projectGit.openPlanningCheckout(project, checkout, { requireExisting: true }),
            (path) => open(path, checkout.id, checkout.planId ?? checkout.pendingPlanId),
        );
        if (opened) return;
    }
    const { path, checkoutId } = await createSessionPlanningCheckout(
        hostedSession,
        project,
        runwieldSessionId,
        agentName,
    );
    return open(path, checkoutId);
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

async function planningToolCheckout(hostedSession: HostedSession, cwd: string) {
    const managed = hostedSession.getManagedMetadata();
    if (!managed || hostedSession.independentOperation || hostedSession.getActiveExecutionWorkflow()) return;
    const project = requirePlanningProject(cwd, managed);
    const checkout = await projectGit.planningCheckoutAt(project, cwd);
    if (checkout)
        return {
            project,
            planId:
                checkout.planId ??
                (checkout.pendingPlanId && (await reservedPlan(project, checkout.pendingPlanId))?.id),
        };
    // A symlink at the managed path must still go through the registration check.
    let path = projectGit.planningCheckoutPath(project, basename(cwd));
    if (!(await isSameFilesystemPath(path, cwd))) {
        path = projectGit.planningCheckoutPath(project, basename(await realpath(cwd)));
        if (!(await isSameFilesystemPath(path, cwd))) return;
    }
    // A managed worktree needs a registration even when resume selected an older checkout.
    const checkoutId = basename(path);
    const recorded = recordedCheckout(hostedSession.getRootSessionManager());
    if (recorded?.checkoutId === checkoutId && recorded.planId) {
        const tree = await projectGit.worktree(project, recorded.planId);
        if (tree?.id === checkoutId) return { project, planId: recorded.planId };
    }
    throw new SessionCheckoutUnavailable(managed.runwieldSessionId, path);
}

/** Check at tool dispatch, including when the checkout became Plan-owned during this turn. */
export async function checkPlanningCheckoutWriter(hostedSession: HostedSession, cwd: string, agentName?: string) {
    const rootAgent = hostedSession.rootAgentState.readSelection()?.agentName;
    if (agentName && !isPlanningAgent(agentName) && !(rootAgent && isPlanningAgent(rootAgent))) return;
    const selected = await planningToolCheckout(hostedSession, cwd);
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
