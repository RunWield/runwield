import type { PlanStatus } from "@runwield/plan-lifecycle";

/** The recorded execution and current Plan status. */
export interface WorkflowActivity {
    attemptId: string;
    status: PlanStatus;
}
