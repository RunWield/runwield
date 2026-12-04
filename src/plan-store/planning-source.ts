import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { LoadedPlan } from "@runwield/plans/project-plan-catalog";
import { projects } from "@runwield/projects";
import {
    isPrimaryTargetCheckout,
    loadTargetPlan,
    readTargetBranchPlansByParent,
} from "@runwield/plans/project-plan-catalog";
import { mergeFrontMatterText } from "@runwield/plans/format";
import { withPlanCatalogLock } from "@runwield/plans/checkout-locks";

import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";

import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import {
    assertControllerDocumentAvailable,
    inspectControllerDocumentWorktrees,
    writeControllerState,
} from "@runwield/plans/workflow-controller";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";

import {
    type PlanningPlanAttributes,
    targetBranchForPlan,
    prepareExistingTargetSnapshot,
} from "../shared/workflow/planning-target.ts";

export type LoadedCanonicalPlanSource = {
    kind: "loaded";
    path: string;
    relativePath: string;
    markdown: string;
    attrs: LoadedPlan["attrs"];
};

export function loadedCanonicalSource(planName: string, plan: LoadedPlan): LoadedCanonicalPlanSource {
    return {
        kind: "loaded",
        path: plan.path,
        relativePath: `docs/plans/${planName}.md`,
        markdown: plan.markdown,
        attrs: plan.attrs,
    };
}

export async function prepareTargetBranchPlansByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    await enterProjectRuntime(projectRoot);
    const target = (await isPrimaryTargetCheckout(projectRoot, targetBranch))
        ? undefined
        : await prepareExistingTargetSnapshot(projectRoot, targetBranch);
    return (await readTargetBranchPlansByParent(projectRoot, targetBranch, parentPlanName, target)).plans;
}

/** Document authority is independent of the committed code baseline used for a new worktree. */
export async function loadPlanningTargetPlan(
    projectRoot: string,
    planName: string,
    targetBranch: string,
    baseRef: string,
) {
    return (await isPrimaryTargetCheckout(projectRoot, targetBranch))
        ? await checkoutPlanDocuments.open(projectRoot).load(planName)
        : await loadTargetPlan(projectRoot, planName, baseRef);
}

/** Keep identity admission locked until external checkout preparation saves its binding. */
export async function withPlanningPlanIdentity<T>(
    cwd: string,
    name: string,
    attrs: PlanningPlanAttributes,
    prepare: (planId: string) => Promise<T>,
): Promise<T> {
    return await withPlanCatalogLock(cwd, async () => {
        const registered = (await readCheckoutWorktrees(cwd)).find(
            (entry) => entry.planName === name && entry.status !== "abandoned",
        );
        let planId = registered?.planId;
        if (!planId) {
            const target = await prepareExistingTargetSnapshot(cwd, targetBranchForPlan(attrs));
            const plan = await loadPlanningTargetPlan(cwd, name, target.baseBranch, target.baseRef);
            if (!plan) throw new Error(`Plan ${name} does not exist on target ${target.baseBranch}.`);
            const committed = plan.attrs.planId ? null : await loadTargetPlan(cwd, name, target.baseRef);
            planId = plan.attrs.planId || committed?.attrs.planId || crypto.randomUUID();
        }
        return await prepare(planId);
    });
}

export async function assertPlanningDocumentAvailable(cwd: string, attemptId: string): Promise<void> {
    const { readCheckoutWorktree } = await import("@runwield/project-runtime/retained-worktrees");
    const entry = await readCheckoutWorktree(cwd, attemptId);
    if (!entry) throw new Error("Planning execution is no longer registered.");
    const [checked] = await inspectControllerDocumentWorktrees(cwd, [entry]);
    assertControllerDocumentAvailable(checked);
}

export async function bindPlanningDocument(
    cwd: string,
    name: string,
    planId: string,
    attemptId: string,
): Promise<void> {
    const { readCheckoutWorktree } = await import("@runwield/project-runtime/retained-worktrees");
    const entry = await readCheckoutWorktree(cwd, attemptId);
    if (!entry || entry.planId !== planId || entry.planName !== name || entry.status !== "planning")
        throw new Error("Planning document execution identity changed.");
    await assertPlanningDocumentAvailable(cwd, attemptId);
    await writeControllerState(cwd, { planName: name, planId }, { documentWorktreeId: attemptId });
}

export interface PlanningDocumentCopy {
    projectRoot: string;
    executionCwd: string;
    planName: string;
    planId: string;
    baseBranch: string;
    baseRef: string;
}
/** Select and validate the retained source, then install only its Plan document. */
export async function installPlanningDocument(options: PlanningDocumentCopy) {
    const { projectRoot, executionCwd, planName, planId, baseBranch, baseRef } = options;
    const targetPlan = await loadPlanningTargetPlan(projectRoot, planName, baseBranch, baseRef);
    if (!targetPlan || (targetPlan.attrs.planId && targetPlan.attrs.planId !== planId))
        throw new Error(`Target Plan ${planName} is missing or has a different Plan ID.`);
    const localTarget = await isPrimaryTargetCheckout(projectRoot, baseBranch);
    if (localTarget) {
        const committed = await loadTargetPlan(projectRoot, planName, baseRef);
        if (committed?.attrs.planId && committed.attrs.planId !== planId)
            throw new Error(`Target Plan ${planName} has a different Plan ID. Your files were not changed.`);
    }
    const canonical = targetPlan.attrs.planId
        ? targetPlan
        : {
              ...targetPlan,
              attrs: { ...targetPlan.attrs, planId },
              markdown: mergeFrontMatterText(targetPlan.markdown, { planId }),
          };
    return await checkoutExecutionDocuments.materialize({
        executionCwd,
        planName,
        canonicalSource: loadedCanonicalSource(planName, canonical),
        reconcileFromCanonical: !targetPlan.attrs.planId,
        replaceFromCanonical: localTarget,
    });
}

/** Refuse an identity replacement before checkout creation has any external effects. */
export async function loadPlanningTargetForPreparation(cwd: string, name: string, branch: string, baseRef: string) {
    const plan = await loadPlanningTargetPlan(cwd, name, branch, baseRef);
    if (plan && (await isPrimaryTargetCheckout(cwd, branch))) {
        const committed = await loadTargetPlan(cwd, name, baseRef);
        if (committed?.attrs.planId && plan.attrs.planId && committed.attrs.planId !== plan.attrs.planId)
            throw new Error(`Target Plan ${name} has a different Plan ID. Your files were not changed.`);
    }
    return plan;
}
