import type { PlanDeviationParameters } from "./definitions/plan-deviation.ts";

export function preparePlanDeviation(params: PlanDeviationParameters) {
    const target = params.target ?? "plan";
    const supersededRequirement = params.supersededRequirement?.trim();
    const replacementRequirement = params.replacementRequirement?.trim();
    const reason = params.reason?.trim();
    if (
        (supersededRequirement !== undefined || replacementRequirement !== undefined) &&
        (!supersededRequirement || !replacementRequirement)
    ) {
        throw new Error("Supply both supersededRequirement and replacementRequirement as nonblank text.");
    }
    if (target === "plan" && !supersededRequirement) throw new Error('The "plan" target requires a requirement pair.');
    if (target === "plan" && params.findingDecisions !== undefined)
        throw new Error('The "plan" target does not accept finding decisions.');

    const ids = new Set<string>();
    const findingDecisions = params.findingDecisions?.map(({ findingId, decision, reason }) => {
        findingId = findingId.trim();
        reason = reason.trim();
        if (!findingId) throw new Error("A finding ID is required.");
        if (!reason) throw new Error(`Give a reason for the decision on finding ${findingId}.`);
        if (ids.has(findingId)) throw new Error(`Finding ${findingId} is repeated.`);
        ids.add(findingId);
        return { findingId, decision, reason };
    });
    if (target === "epic" && !supersededRequirement && !findingDecisions?.length)
        throw new Error('The "epic" target requires a requirement pair or at least one finding decision.');
    return {
        target,
        ...(supersededRequirement && replacementRequirement ? { supersededRequirement, replacementRequirement } : {}),
        ...(findingDecisions?.length ? { findingDecisions } : {}),
        ...(reason ? { reason } : {}),
    };
}
