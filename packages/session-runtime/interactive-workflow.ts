/**
 * Native planning and execution turns in a live Session. Workflow interprets
 * accepted outcomes, and Plans owns durable Plan state.
 */

import type { PlanWrittenEventPayload } from "@runwield/workflow/events";

export {
    executePlan,
    executePreparedPlanSegmentHandoff,
    type ExecutePlanOptions,
    type PlanExecutionResult,
    type PreparedPlanSegmentHandoffOptions,
} from "./interactive-execution.ts";
export { runPlanningAgent, type RunPlanningAgentOptions } from "./interactive-planning.ts";
export { dispatchPostTriage, type DispatchPostTriageArgs } from "./interactive-routing.ts";

export type PlanOutcomeResult = PlanWrittenEventPayload;
export type PlanOutcome = PlanOutcomeResult["outcome"];
