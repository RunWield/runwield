import type { Plan, PlanStore } from "@runwield/plan-store";

const repairPrefix = "epic-repair:";

export const epicChildRecordingSkipReason = "the parent Epic's Work Record covers this Plan";

export function epicRepairSourceKey(epicId: string, commit: string, reportHash: string): string {
    return `${repairPrefix}${epicId}:${commit}:${reportHash}`;
}

export function isEpicRepair(plan: Plan): boolean {
    return plan.sourceKey?.startsWith(repairPrefix) === true;
}

export async function isEpicChild({ parentId }: Pick<Plan, "parentId">, plans: PlanStore["plans"]): Promise<boolean> {
    if (!parentId) return false;
    try {
        return (await plans.readSavedById(parentId)).type === "epic";
    } catch (error) {
        if (error instanceof Error && error.message === `Document not found: ${parentId}`) return false;
        throw error;
    }
}
