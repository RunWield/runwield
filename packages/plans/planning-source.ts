import { projects } from "@runwield/projects";
import { ensurePlanIdentity } from "./checkout-plan-identity.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { assertIndependentTargetPlan, isPrimaryTargetCheckout, loadTargetPlan } from "./target-plan-read.ts";
import { mergeFrontMatterText } from "./format.ts";
import { effectiveDeliveryBranch } from "@runwield/workflow-publication-format";
import { resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { withPlanCatalogLock } from "./checkout-locks.ts";

import { readCheckoutWorktree, readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";

import { checkoutExecutionDocuments } from "./checkout-execution-documents.ts";
import {
    assertControllerDocumentAvailable,
    inspectControllerDocumentWorktrees,
    writeControllerState,
} from "./workflow-controller.ts";

import { checkoutPlanningTarget, type PlanningPlanAttributes } from "./planning-target.ts";

type LoadedCanonicalPlanSource = {
    kind: "loaded";
    path: string;
    relativePath: string;
    markdown: string;
    attrs: LoadedPlan["attrs"];
};

function loadedCanonicalSource(planName: string, plan: LoadedPlan): LoadedCanonicalPlanSource {
    return {
        kind: "loaded",
        path: plan.path,
        relativePath: `docs/plans/${planName}.md`,
        markdown: plan.markdown,
        attrs: plan.attrs,
    };
}

interface IndependentPlanningDocument {
    checkoutRoot: string;
    plan: LoadedPlan;
}

/** A retained independent child can start from its own saved document and a separate code baseline. */
async function loadIndependentPlanningDocument(
    documentRoot: string,
    planName: string,
    targetBranch: string,
): Promise<IndependentPlanningDocument | undefined> {
    const location = await checkoutPlanLocations.inspect(documentRoot, planName);
    const plan = location.plan;
    const savedTarget = plan && effectiveDeliveryBranch(plan.attrs);
    if (
        plan?.attrs.parentPlan &&
        plan.attrs.inheritEpicTargetBranch === false &&
        !location.publishedSnapshot &&
        !location.missingExecutionCheckout &&
        savedTarget &&
        (await resolveTargetBranchName(location.registryRoot, savedTarget)) === targetBranch
    ) {
        return { checkoutRoot: location.documentRoot, plan };
    }
}

/** Keep document selection separate from the Git baseline for the new worktree. */
export async function loadPlanningSourceForPreparation(
    cwd: string,
    name: string,
    branch: string,
    baseRef: string,
    optsOutOfEpicTarget = false,
) {
    const independent = optsOutOfEpicTarget ? await loadIndependentPlanningDocument(cwd, name, branch) : undefined;
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const localTarget = await isPrimaryTargetCheckout(projectRoot, branch);
    const committed = await loadTargetPlan(projectRoot, name, baseRef);
    if (independent) {
        assertIndependentTargetPlan(name, independent.plan.attrs.planId, committed);
        return { plan: independent.plan, independent };
    }
    const plan = localTarget ? await checkoutPlanDocuments.open(projectRoot).load(name) : committed;
    if (localTarget && committed?.attrs.planId && plan?.attrs.planId && committed.attrs.planId !== plan.attrs.planId) {
        throw new Error(`Target Plan ${name} has a different Plan ID. Your files were not changed.`);
    }
    return { plan };
}

/** Keep identity admission locked until external checkout preparation saves its binding. */
export async function withPlanningPlanIdentity<T>(
    cwd: string,
    name: string,
    attrs: PlanningPlanAttributes,
    prepare: (planId: string) => Promise<T>,
): Promise<T> {
    return await withPlanCatalogLock(cwd, async () => {
        const projectRoot = projects.checkout.primaryRoot(cwd);
        const registered = (await readCheckoutWorktrees(projectRoot)).find(
            (entry) => entry.planName === name && entry.status !== "abandoned",
        );
        let planId = registered?.planId;
        if (!planId) {
            const target = await checkoutPlanningTarget.prepareSnapshot(
                projectRoot,
                checkoutPlanningTarget.branchForPlan(attrs),
            );
            const { plan, independent } = await loadPlanningSourceForPreparation(
                cwd,
                name,
                target.baseBranch,
                target.baseRef,
                attrs.inheritEpicTargetBranch === false,
            );
            if (!plan) throw new Error(`Plan ${name} does not exist on target ${target.baseBranch}.`);
            if (independent) {
                planId = (await ensurePlanIdentity(independent.checkoutRoot, name, { expectedRevision: plan.revision }))
                    .planId;
            } else {
                const committed = plan.attrs.planId ? null : await loadTargetPlan(projectRoot, name, target.baseRef);
                planId = plan.attrs.planId || committed?.attrs.planId || crypto.randomUUID();
            }
        }
        return await prepare(planId);
    });
}

export async function assertPlanningDocumentAvailable(cwd: string, attemptId: string): Promise<void> {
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
    const entry = await readCheckoutWorktree(cwd, attemptId);
    if (!entry || entry.planId !== planId || entry.planName !== name || entry.status !== "planning")
        throw new Error("Planning document execution identity changed.");
    await assertPlanningDocumentAvailable(cwd, attemptId);
    await writeControllerState(cwd, { planName: name, planId }, { documentWorktreeId: attemptId });
}

interface PlanningDocumentCopy {
    projectRoot: string;
    executionCwd: string;
    planName: string;
    planId: string;
    baseBranch: string;
    baseRef: string;
    independent?: IndependentPlanningDocument;
}
/** Select and validate the retained source, then install only its Plan document. */
export async function installPlanningDocument(options: PlanningDocumentCopy) {
    const { projectRoot, executionCwd, planName, planId, baseBranch, baseRef, independent } = options;
    const localTarget = await isPrimaryTargetCheckout(projectRoot, baseBranch);
    const committed = await loadTargetPlan(projectRoot, planName, baseRef);
    const targetPlan = independent
        ? await checkoutPlanDocuments.open(independent.checkoutRoot).load(planName)
        : localTarget
          ? await checkoutPlanDocuments.open(projectRoot).load(planName)
          : committed;
    if (!targetPlan || (targetPlan.attrs.planId && targetPlan.attrs.planId !== planId))
        throw new Error(`Target Plan ${planName} is missing or has a different Plan ID.`);
    if (independent) {
        if (targetPlan.revision !== independent.plan.revision || targetPlan.attrs.planId !== planId)
            throw new Error(`Independent Plan ${planName} changed during preparation. Reload it before continuing.`);
        assertIndependentTargetPlan(planName, targetPlan.attrs.planId, committed);
    } else if (localTarget && committed?.attrs.planId && committed.attrs.planId !== planId) {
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
        replaceFromCanonical: localTarget || Boolean(independent),
    });
}

/** Refuse an identity replacement before checkout creation has any external effects. */
export async function loadPlanningTargetForPreparation(
    cwd: string,
    name: string,
    branch: string,
    baseRef: string,
    optsOutOfEpicTarget: boolean,
) {
    return (await loadPlanningSourceForPreparation(cwd, name, branch, baseRef, optsOutOfEpicTarget)).plan;
}
