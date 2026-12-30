import type { PlanStatus } from "@runwield/plan-lifecycle";
import type { ProjectId } from "@runwield/projects";
import type { WorkflowActivity } from "./activity.ts";
import type { ResumeAttemptOptions, SavedResumeAttemptOptions, WorkflowAttempt } from "./attempt.ts";
import { openHostProjectWorkflows } from "./project-host.ts";
import type { ReadWorkflowProgressOptions, WorkflowProgress } from "./progress.ts";

export type { WorkflowActivity } from "./activity.ts";
export type { ActiveExecutionWorkflow } from "./state.ts";
export { SavedExecutionOriginError } from "./attempt.ts";
export type {
    ImplementationCompletion,
    WorkflowAttempt,
    ResumeAttemptOptions,
    SavedResumeAttemptOptions,
} from "./attempt.ts";
export type { PlanImplementationResult } from "./implementation-checkpoint.ts";
export type { ReadWorkflowProgressOptions, WorkflowProgress, WorkflowValidationProgress } from "./progress.ts";
export { WorkflowAttemptChangedError } from "./progress.ts";

/** Carries the host's checkout and collaboration preferences into execution. */
export interface StartWorkflowOptions {
    signal?: AbortSignal;
    executionCheckout?: string;
    expectedRevision?: string;
    retryAfterRepair?: boolean;
    repairLocalCommandBaseline?: string | null;
    collaborationStyle?: "autonomous" | "pair";
    collaborationRecommendation?: "autonomous" | "pair";
}

/** Reports the Plan status, when available, and whether execution can start or resume. */
export interface WorkflowPreparation {
    status?: PlanStatus;
    admission: "ready" | "resume" | "unavailable";
}

/** Selects a workflow by Project and stable Plan ID. */
export interface Workflow {
    /** Inspect readiness and resume availability without starting execution. */
    reconcilePreparation(): Promise<WorkflowPreparation>;
    /** Reuse a recorded attempt or start fresh on the host-supplied checkout. */
    startOrResume(options?: StartWorkflowOptions): Promise<WorkflowAttempt>;
    /** Reopen the current attempt or a matching recorded attempt by ID. */
    resumeAttempt(options?: ResumeAttemptOptions): Promise<WorkflowAttempt>;
    /** Reopen only the independently recorded attempt that produced this saved handoff. */
    resumeSavedAttempt(options: SavedResumeAttemptOptions): Promise<WorkflowAttempt>;
    /** Read the Plan, attempt, validation, and delivery evidence without starting execution. */
    readProgress(options?: ReadWorkflowProgressOptions): Promise<WorkflowProgress | undefined>;
}

export interface ProjectWorkflows {
    forPlan(planId: string): Workflow;
    /** Snapshot registry activity for the requested Plans and reachable execution checkouts. */
    readActivity(planIds: readonly string[]): Promise<ReadonlyMap<string, WorkflowActivity>>;
}

/** Open Workflows for a saved Project. */
export function openProjectWorkflows(projectId: ProjectId): ProjectWorkflows {
    return openHostProjectWorkflows(projectId);
}

export { workflowExecutionPreferences } from "./execution-preferences.ts";
