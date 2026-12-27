import type { PlanApprovalAction } from "@runwield/session-runtime/interactions";

export const PLAN_APPROVAL_ACTIONS = {
    RUN: "run",
    SAVE: "save",
    DECOMPOSE: "decompose",
    PRODUCT_CONTINUE: "product_continue",
    PRODUCT_SAVE: "product_save",
} as const;

export function readPlanApprovalAction(value: string | undefined): PlanApprovalAction | undefined {
    return value === "run" ||
        value === "save" ||
        value === "decompose" ||
        value === "product_continue" ||
        value === "product_save"
        ? value
        : undefined;
}

export function primaryPlanApprovalActionForClassification(classification: string): PlanApprovalAction {
    return classification === "PROJECT" ? PLAN_APPROVAL_ACTIONS.DECOMPOSE : PLAN_APPROVAL_ACTIONS.RUN;
}
