import { checkoutPlanLocations, type CheckoutPlanLocation } from "@runwield/plans/checkout-plan-locations";
import {
    canonicalizeStoredPlanName,
    isHiddenPlanName,
    assertNotReservedEpicArtifactPlanName,
} from "@runwield/plans/format";
import { effectiveDeliveryBranch } from "@runwield/workflow/publication";
import { preparePlanningWorktreeForPlan } from "../workflow/planning-worktree.ts";
import { prepareSessionPlanningWorktree } from "../workflow/session-planning-worktree.ts";
import type { ExistingPlanningPlan } from "./operations.ts";

interface ResolvedPlanningSelection {
    plan: Pick<ExistingPlanningPlan, "planName" | "planId">;
    location: CheckoutPlanLocation;
}

/** Validate explicit selection without preparing or modifying its document. */
export async function resolvePlanningSelection(
    projectRoot: string,
    selection: ExistingPlanningPlan,
): Promise<ResolvedPlanningSelection> {
    const planName = canonicalizeStoredPlanName(selection.planName).name;
    assertNotReservedEpicArtifactPlanName(planName);
    if (isHiddenPlanName(planName)) throw new Error(`Plan is archived or hidden: ${planName}`);
    const location = await checkoutPlanLocations.inspect(projectRoot, planName, { loadFromTarget: true });
    if (!location.plan || location.plan.attrs.planId !== selection.planId) {
        throw new Error(`The selected Plan ${planName} is missing or has a different Plan ID. Nothing was changed.`);
    }
    if (selection.targetBranch && effectiveDeliveryBranch(location.plan.attrs) !== selection.targetBranch) {
        throw new Error(`The selected Plan ${planName} has a different target branch. Nothing was changed.`);
    }
    if (
        !["draft", "feedback", "approved", "ready_for_work"].includes(location.plan.attrs.status || "") ||
        location.plan.attrs.classification === "PROJECT"
    ) {
        throw new Error(`The selected Plan ${planName} is not available for FEATURE planning.`);
    }
    return { plan: { planName, planId: selection.planId }, location };
}

/** The same planning boundary used by Core sessions, with explicit identity checks on both sides. */
export async function prepareAttachedPlanning(projectRoot: string, selected: ResolvedPlanningSelection) {
    const preparation = checkoutPlanLocations.planningPreparation(selected.location);
    if (preparation === "workflow") {
        await checkoutPlanLocations.withPlanningWorkflow(
            projectRoot,
            selected.plan.planName,
            selected.location,
            (plan) => preparePlanningWorktreeForPlan(projectRoot, selected.plan.planName, plan.attrs),
        );
    }
    if (preparation !== "session") return selected.plan;
    const prepared = await prepareSessionPlanningWorktree(projectRoot, selected.plan.planName);
    if (!prepared.plan || prepared.plan.attrs.planId !== selected.plan.planId || prepared.planningNotStarted) {
        throw new Error("Core planning preparation did not preserve the selected Plan identity. Retry planning.");
    }
    return selected.plan;
}
