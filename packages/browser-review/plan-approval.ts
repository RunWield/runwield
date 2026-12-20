import type { PlanApprovalAction } from "@runwield/session-runtime/interactions";

export const PLAN_APPROVAL_ACTIONS = {
    RUN: "run",
    SAVE: "save",
    DECOMPOSE: "decompose",
} as const;

export function readPlanApprovalAction(value: string | undefined): PlanApprovalAction | undefined {
    return value === "run" || value === "save" || value === "decompose" ? value : undefined;
}

export function primaryPlanApprovalActionForClassification(classification: string): PlanApprovalAction {
    return classification === "PROJECT" ? PLAN_APPROVAL_ACTIONS.DECOMPOSE : PLAN_APPROVAL_ACTIONS.RUN;
}
