import type { PlanDelivery } from "@runwield/plan-lifecycle";
import { openPlanStore, type Plan } from "@runwield/plan-store";
import { projectGit, type Project } from "@runwield/projects";
import { getExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { executionGit, isGitCheckout } from "./execution-git.ts";
import { readLegacyDefaultBranch, readRepositoryDefaultBranch, shouldAdoptPlanBranch } from "./plan-branch.ts";
import { planTriage } from "./state.ts";

type ResolvedPlanDelivery = PlanDelivery & {
    /** An existing or explicitly selected landing branch. */
    landingBranch?: string;
    /** Legacy standalone execution may need to create the local branch from upstream. */
    legacyDefault?: boolean;
};

export function defaultEpicBranch(name: string) {
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/\.{2,}/g, "-")
        .replace(/\.lock$/, "-lock")
        .replace(/^[.-]+|[.-]+$/g, "");
    if (!slug) throw new Error(`Cannot name an Epic branch for ${name}.`);
    return `epic/${slug}`;
}

export function epicIntegrationBranch(plan: Plan) {
    const named = plan.settings.deliveryBranch;
    return (typeof named === "string" && named.trim()) || defaultEpicBranch(plan.name);
}

// Older Architect Sessions saved the integration branch as the merge target.
function savedEpicBranchAsTarget(plan: Plan) {
    const target = plan.settings.targetBranch;
    return plan.type === "epic" && typeof target === "string" && target.trim() === epicIntegrationBranch(plan);
}

/** The Project's explicitly configured target branch. */
export function configuredTargetBranch(projectRoot: string) {
    const configured = getExactProjectCustomSetting("targetBranch", projectRoot);
    return typeof configured === "string" && configured.trim() ? configured.trim() : undefined;
}

function planParent(project: Project, plan: Plan) {
    return plan.parentId ? openPlanStore(project).plans.get(plan.parentId) : undefined;
}

async function unstartedPlanTarget(project: Project, plan: Plan, parent?: Plan): Promise<string | undefined> {
    if (parent?.type === "epic") {
        const branch = await projectGit.registeredWorktreeBranch(project, parent.id);
        if (!branch) throw new Error(`Epic ${parent.name} has no registered integration branch.`);
        return branch;
    }
    const saved = plan.settings.targetBranch;
    if (typeof saved === "string" && saved.trim() && !savedEpicBranchAsTarget(plan)) return saved.trim();
    if (plan.type === "epic") return configuredTargetBranch(project.root) ?? readRepositoryDefaultBranch(project.root);
    if (parent) {
        const family = await resolvePlanTarget(project, parent);
        if (family) return family;
    }
    return (
        (await projectGit.planningCheckoutFor(project, plan.id))?.targetBranch ?? configuredTargetBranch(project.root)
    );
}

/** Resolve the intended target without changing Git refs or a started attempt. */
export async function resolvePlanTarget(project: Project, plan: Plan): Promise<string | undefined> {
    const execution = plan.state.execution;
    if (execution?.mode === "worktree") return execution.baseBranch;
    return unstartedPlanTarget(project, plan, await planParent(project, plan));
}

export async function resolvePlanDelivery(project: Project, plan: Plan): Promise<ResolvedPlanDelivery> {
    const execution = plan.state.execution;
    if (execution?.mode === "worktree") {
        const landingBranch = execution.landingBranch ?? execution.baseBranch;
        return {
            kind: "git",
            target: execution.baseBranch,
            landingBranch,
            merge: plan.type === "epic" || landingBranch !== execution.baseBranch ? "user" : "runwield",
        };
    }
    if (execution?.mode === "non_git_in_place" || !(await isGitCheckout(project.root))) return { kind: "in_place" };
    const parent = await planParent(project, plan);
    const savedTarget = await unstartedPlanTarget(project, plan, parent);
    const legacyDefault = !savedTarget && !plan.parentId && plan.type === "change";
    const target =
        savedTarget ??
        (legacyDefault
            ? await readLegacyDefaultBranch(project.root)
            : await executionGit(project.root, "symbolic-ref", "--short", "HEAD"));
    if (parent?.type === "epic") return { kind: "git", target, landingBranch: target, merge: "runwield" };
    const triage = planTriage(plan);
    const adopt = shouldAdoptPlanBranch(project.root, { ...triage, targetBranch: target });
    const landingBranch = triage.deliveryBranch?.trim() || (adopt ? undefined : target);
    return {
        kind: "git",
        target,
        ...(landingBranch && { landingBranch }),
        ...(legacyDefault && { legacyDefault: true }),
        merge: plan.type === "epic" || adopt || landingBranch !== target ? "user" : "runwield",
    };
}

export async function resolveExecutionDelivery(project: Project, plan: Plan): Promise<ResolvedPlanDelivery> {
    const delivery = await resolvePlanDelivery(project, plan);
    const approved = plan.state.approvedDelivery;
    if (
        !plan.state.execution &&
        approved &&
        (approved.kind !== delivery.kind ||
            (approved.kind === "git" &&
                delivery.kind === "git" &&
                ((approved.target !== delivery.target &&
                    !(savedEpicBranchAsTarget(plan) && approved.target === plan.settings.targetBranch)) ||
                    approved.merge !== delivery.merge)))
    )
        throw new Error(
            "Plan delivery changed after approval. Review the current target and merge policy before starting execution.",
        );
    return delivery;
}
