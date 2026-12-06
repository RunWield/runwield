/**
 * @module cmd/load-plan/plan-session-types
 * Shapes shared across the load-plan modules.
 *
 * These live apart from the modules that use them so a split of load-plan does
 * not have to choose one owner for a type several parts need.
 */

import type { PlanReviewRequest, PlanReviewOutcome } from "@runwield/session-runtime/plan-review";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type {
    InteractiveSessionRuntime,
    RuntimeExecutePlanOptions,
    RuntimePlanningOptions,
    RuntimeSlicerOptions,
    RuntimeValidationOptions,
} from "@runwield/session-runtime/services";
import type { PlanActionRequest, PlanActionResult } from "@runwield/workflow/plan-actions";
import type { EpicIntegrationGateResult } from "../../shared/workflow/epic-integration.ts";

/** Options accepted when switching the active agent. */
export interface SwitchAgentOptions {
    model?: string;
    cwd?: string;
    forceRebuild?: boolean;
}

/**
 * The command-local view of the public SessionRuntime surface.
 *
 * No core session object or persistence manager crosses this boundary.
 */
export interface PlanSessionSurface {
    managedRunwieldSessionId?: string;
    id: string;
    cwd: string;
    getActiveAgentName: () => string | null;
    /**
     * The Agent the Session will have if no switch runs: the runtime-active
     * Agent, or the persisted Agent of a dormant managed Session. Restore uses
     * this to skip a switch that would change nothing, because even a no-op
     * switch hydrates and publishes a new Session generation.
     */
    getEffectiveAgentName: () => string | null;
    switchAgent: (agentName: string, options?: SwitchAgentOptions) => Promise<void>;
    executePlan: (options: RuntimeExecutePlanOptions) => ReturnType<InteractiveSessionRuntime["executePlan"]>;
    runPlanningAgent: (options: RuntimePlanningOptions) => ReturnType<InteractiveSessionRuntime["runPlanningAgent"]>;
    runValidation: (options: RuntimeValidationOptions) => ReturnType<InteractiveSessionRuntime["runValidation"]>;
    runSlicerAgent: (options: RuntimeSlicerOptions) => ReturnType<InteractiveSessionRuntime["runSlicerAgent"]>;
    runPlanAction?: (request: PlanActionRequest) => Promise<PlanActionResult>;
    getActiveExecutionWorkflow: () => ActiveExecutionWorkflow | null;
    setActiveExecutionWorkflow: (workflow: ActiveExecutionWorkflow) => Promise<void>;
    replaceWithExecutionSession: (workflow: ActiveExecutionWorkflow) => Promise<void>;
    clearActiveExecutionWorkflow: () => Promise<void>;
    reviewPlan: (meta: PlanReviewRequest) => Promise<PlanReviewOutcome>;
    /**
     * Claim the Session for continued work on a Plan: set the terminal title and
     * durably rename the Session, once. Menus may loop many times before the user
     * chooses to continue; only the first continuation action pays this cost.
     */
    activateForPlan: (planName: string) => Promise<void>;
    /** Run the integration gate on an Epic branch; absent where no live Session can run checks and review. */
    runEpicIntegrationGate?: (epicPlanName: string) => Promise<EpicIntegrationGateResult>;
}

/**
 * The worktree generation a Plan is recorded against, as recovery sees it.
 *
 * Every field is optional because recovery's whole job is handling Plans whose
 * recorded metadata is partial or stale.
 */
