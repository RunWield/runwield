import { projects } from "@runwield/projects";
import { openPlanStore, type PlanStatus } from "@runwield/plan-store";
import { isComplete, PlanStatuses } from "@runwield/plan-lifecycle";
import { planTriage } from "./state.ts";
import type { EpicContinuationResolution } from "./host-contract.ts";

export interface ResolveEpicContinuationOptions {
    cwd: string;
    completedPlanName: string;
    completedPlanId?: string;
    completedStatus?: PlanStatus;
}

/** Only saved completion evidence may release a dependent. */
export async function resolveEpicContinuation({
    cwd,
    completedPlanName,
    completedPlanId,
}: ResolveEpicContinuationOptions): Promise<EpicContinuationResolution> {
    const project = projects.inspect(cwd);
    const none = { kind: "none" as const, completedPlanName };
    if (!project) return none;
    const { plans } = openPlanStore(project);
    const completed = await plans.get(completedPlanId ?? completedPlanName);
    if (!completed.parentId || completed.archived || !isComplete(completed.state.status)) return none;
    const parent = await plans.get(completed.parentId);
    const context = { completedPlanName: completed.name, parentPlanName: parent.name };
    if (
        parent.archived ||
        isComplete(parent.state.status) ||
        parent.state.status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION
    )
        return none;
    if (parent.state.status === PlanStatuses.ON_HOLD) return { ...context, kind: "blocked", reason: "parent_on_hold" };
    const family = (await plans.list()).filter((entry) => entry.parentId === parent.id);
    const children = await Promise.all(family.map((entry) => plans.get(entry.id)));
    const remaining = children.filter(
        (child) => !isComplete(child.state.status) && child.state.status !== PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
    );
    if (!remaining.length) return { ...context, kind: "none", reason: "no_remaining_children" };
    remaining.sort((a, b) => (planTriage(a).order ?? Infinity) - (planTriage(b).order ?? Infinity));
    for (const child of remaining) {
        const status = child.state.status;
        const kind =
            status === PlanStatuses.DRAFT
                ? "plan"
                : status === PlanStatuses.APPROVED
                  ? "readiness_execute"
                  : status === PlanStatuses.READY_FOR_WORK
                    ? "execute"
                    : null;
        if (!kind) continue;
        const dependencies = await Promise.all(child.dependencies.map((id) => plans.get(id)));
        if (!dependencies.every((dep) => isComplete(dep.state.status))) continue;
        const childAttrs = planTriage(child);
        return {
            ...context,
            kind,
            childPlanName: child.name,
            childStatus: status,
            childSummary: childAttrs.summary,
            childAttrs,
        };
    }
    return {
        ...context,
        kind: "blocked",
        reason: "No remaining child is ready. Check dependencies, holds and existing executions.",
    };
}
