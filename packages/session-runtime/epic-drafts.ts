import { PlanStatuses } from "@runwield/plan-lifecycle";
import { approvalHash, openPlanStore, planBodyHash, planRevision, type Plan } from "@runwield/plan-store";
import { executionGit } from "@runwield/workflow/execution-git";
import { projectGit, projects, type Project } from "@runwield/projects";
import { refreshPlanningCheckout } from "@runwield/workflow/checkout-refresh";
import { epicIntegrationBranch, resolveExecutionDelivery } from "@runwield/workflow/plan-target";
import { toolRegistry } from "@runwield/tools";
import type { Static } from "typebox";

const _parameters = toolRegistry.get("slicer_finalize_decomposition").definition.parameters;
type Draft = NonNullable<Static<typeof _parameters>["children"]>[number];

export interface EpicIdentity {
    projectId: string;
    planId: string;
    planName: string;
    revision?: string;
}

export async function observeEpic(cwd: string, name: string) {
    const project = projects.inspect(cwd);
    if (!project) throw new Error("The Epic Project is unavailable.");
    const { plans } = openPlanStore(project);
    const epic = await plans.get(name);
    if (epic.type !== "epic" || epic.archived || approvalHash(epic.body) !== epic.state.approvedHash)
        throw new Error("Choose an active, approved Epic.");
    const eligibility = await plans.productEligibility(epic.id, "decompose");
    if (!eligibility.eligible) throw new Error(eligibility.message);
    const entries = (await plans.list()).filter((entry) => entry.parentId === epic.id);
    const children = await Promise.all(entries.map((entry) => plans.get(entry.id)));
    const identity: EpicIdentity = {
        projectId: project.id,
        planId: epic.id,
        planName: epic.name,
        revision: planRevision(epic),
    };
    return { identity, project, plans, epic, children };
}

export async function identifyEpic(cwd: string, name: string) {
    return (await observeEpic(cwd, name)).identity;
}

/** Resolve titles before writing anything. Dependencies in the store always use stable IDs. */
function orderedDrafts(drafts: Draft[], children: Plan[]) {
    const byName = new Map(drafts.map((d) => [d.title, d]));
    if (byName.size !== drafts.length) throw new Error("Child titles must be unique.");
    const saved = new Set(children.flatMap((child) => [child.name, child.id]));
    const ordered: Draft[] = [];
    const visiting = new Set<string>();
    function visit(draft: Draft) {
        if (ordered.includes(draft)) return;
        if (visiting.has(draft.title)) throw new Error("Child dependencies form a cycle.");
        if (!draft.title.trim() || !draft.content.trim() || !Number.isSafeInteger(draft.order) || draft.order < 1)
            throw new Error("Each child needs a title, Markdown, and a positive integer position.");
        visiting.add(draft.title);
        for (const name of draft.dependencies) {
            const dependency = byName.get(name);
            if (dependency) visit(dependency);
            else if (!saved.has(name)) throw new Error(`Missing child dependency: ${name}`);
        }
        ordered.push(draft);
        visiting.delete(draft.title);
    }
    for (const draft of drafts) visit(draft);
    return ordered;
}

export async function prepareEpicCheckout(project: Project, epic: Plan, base: string) {
    const branch = epicIntegrationBranch(epic);
    if (branch === base) throw new Error("The Epic integration branch and final merge target must be different.");
    const tree = await projectGit.prepareWorktree(project, epic.id, base);
    if (tree.branch !== tree.ownedBranch)
        throw new Error(`The Epic worktree is on ${tree.branch}. Restore ${tree.ownedBranch} to continue.`);
    // A named draft can already be on the Epic branch when Architect changes the target.
    const planning = await projectGit.planningCheckoutFor(project, epic.id);
    if (planning) await refreshPlanningCheckout(project, { ...tree, checkout: planning }, base);
    return { base, tree: await projectGit.useWorktreeBranch(project, epic.id, branch) };
}

export async function prepareEpicForSlicer({
    identity,
    project,
    plans,
    epic,
}: Awaited<ReturnType<typeof observeEpic>>) {
    if (epic.state.status !== PlanStatuses.READY_FOR_DECOMPOSITION) return;
    const writer = await plans.lock(epic.id, "Slicer");
    try {
        const current = await plans.checkWriter(writer);
        if (planRevision(current) !== identity.revision) throw new Error("The Epic changed. Reopen it.");
        const delivery = await resolveExecutionDelivery(project, current);
        if (delivery.kind === "git") await prepareEpicCheckout(project, current, delivery.target);
    } finally {
        await plans.unlock(writer);
    }
}

export async function finalizeEpic(cwd: string, name: string, drafts: Draft[], expected: EpicIdentity) {
    const { identity, epic, project, plans, children } = await observeEpic(cwd, name);
    if (identity.projectId !== expected.projectId || identity.planId !== expected.planId)
        throw new Error("The Epic identity changed. Reopen the Epic.");
    const alreadyReady =
        epic.state.status === PlanStatuses.READY_FOR_WORK || epic.state.status === PlanStatuses.IN_PROGRESS;
    const writeResults: Array<{ name: string; action: string }> = [];
    const childNames = children.map((child) => child.name);
    if (alreadyReady) return { alreadyReady, status: epic.state.status, childNames, writeResults };
    if (
        epic.state.status !== PlanStatuses.READY_FOR_DECOMPOSITION ||
        (expected.revision && identity.revision !== expected.revision)
    )
        throw new Error("The Epic changed. Reopen it before continuing.");
    if (!children.length && !drafts.length) throw new Error("Provide at least one child Plan.");
    const writer = await plans.lock(epic.id, "Slicer");
    try {
        const current = await plans.checkWriter(writer);
        if (planRevision(current) !== identity.revision) throw new Error("The Epic changed. Reopen it.");
        const lockedEligibility = await plans.productEligibility(current.id, "decompose");
        if (!lockedEligibility.eligible) throw new Error(lockedEligibility.message);
        const ordered = orderedDrafts(drafts, children);
        const delivery = await resolveExecutionDelivery(project, current);
        const checkout =
            delivery.kind === "git" ? await prepareEpicCheckout(project, current, delivery.target) : undefined;
        const ids = new Map<string, string>();
        for (const child of children) {
            ids.set(child.name, child.id);
            ids.set(child.id, child.id);
        }
        for (const draft of ordered) {
            const saved = children.find((child) => child.name === draft.title);
            if (saved && saved.state.status !== PlanStatuses.DRAFT)
                throw new Error("Only child drafts can be changed by Slicer.");
            const dependencies = draft.dependencies.map((dep) => ids.get(dep)!);
            const settings: Plan["settings"] = {
                order: draft.order,
                summary: draft.summary,
                affectedPaths: draft.affectedPaths,
                executionAgent: draft.executionAgent,
                collaborationRecommendation: draft.collaborationRecommendation,
            };
            if (draft.tickets) settings.tickets = draft.tickets;
            if (draft.workKind) settings.workKind = draft.workKind;
            if (draft.devServerCommand) settings.devServerCommand = draft.devServerCommand;
            if (draft.devServerUrl) settings.devServerUrl = draft.devServerUrl;
            if (draft.devServerHmr !== undefined) settings.devServerHmr = draft.devServerHmr;
            const child = await plans.write(
                saved
                    ? {
                          id: saved.id,
                          expectedHash: planBodyHash(saved.body),
                          body: draft.content,
                          dependencies,
                          settings: { ...settings, targetBranch: "" },
                      }
                    : {
                          parentId: epic.id,
                          name: draft.title,
                          body: draft.content,
                          settings,
                          dependencies,
                      },
            );
            ids.set(draft.title, child.id);
            if (!saved) childNames.push(child.name);
            writeResults.push({ name: child.name, action: saved ? "updated" : "created" });
        }
        for (const child of children) {
            if (
                child.state.status === PlanStatuses.DRAFT &&
                child.settings.targetBranch !== undefined &&
                !ordered.some((draft) => draft.title === child.name)
            )
                await plans.write({ id: child.id, settings: { targetBranch: "" } });
        }
        const ready = await plans.advance(
            writer,
            { type: "set_status", status: PlanStatuses.READY_FOR_WORK },
            identity.revision,
        );
        if (checkout) {
            const { tree, base } = checkout;
            const baseCommit = await executionGit(tree.path, "rev-parse", "HEAD");
            const baselineTree = await executionGit(tree.path, "rev-parse", "HEAD^{tree}");
            const started = await plans.start(writer, planRevision(ready), {
                mode: "worktree",
                baseCommit,
                baseBranch: base,
                baselineTree,
            });
            return { alreadyReady, status: started.state.status, childNames, writeResults };
        }
        return { alreadyReady, status: ready.state.status, childNames, writeResults };
    } finally {
        await plans.unlock(writer);
    }
}
