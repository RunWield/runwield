import { PlanStatuses, type PlanStatus } from "@runwield/plan-lifecycle";
import { openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { ExistingPlanningPlan } from "./operations.ts";

interface ResolvedPlanningSelection {
    plan: ExistingPlanningPlan;
    location: Plan;
}

/** A name alone cannot identify a Plan a host selected before a rename or deletion. */
export async function resolvePlanningSelection(
    projectRoot: string,
    selection: ExistingPlanningPlan,
): Promise<ResolvedPlanningSelection> {
    const project = projects.inspect(projectRoot);
    if (!project) throw new Error("This Project has no saved Plans.");
    const { planName, planId, targetBranch } = selection;
    const location = await openPlanStore(project).plans.get(planId);
    if (location.id !== planId || location.name !== planName || location.archived) {
        throw new Error(`The selected Plan ${planName} is missing or has a different Plan ID. Nothing was changed.`);
    }
    const settings = location.settings;
    if (targetBranch && (settings.deliveryBranch || settings.targetBranch) !== targetBranch) {
        throw new Error(`The selected Plan ${planName} has a different target branch. Nothing was changed.`);
    }
    if (
        !([PlanStatuses.DRAFT, PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK] as PlanStatus[]).includes(
            location.state.status,
        ) ||
        location.type !== "change"
    ) {
        throw new Error(`The selected Plan ${planName} is not available for FEATURE planning.`);
    }
    return { plan: selection, location };
}

export async function prepareAttachedPlanning(projectRoot: string, selected: ResolvedPlanningSelection) {
    const current = await resolvePlanningSelection(projectRoot, selected.plan);
    if (planRevision(current.location) !== planRevision(selected.location))
        throw new Error("The selected Plan changed. Select it again.");
    return { planName: current.plan.planName, planId: current.plan.planId };
}
