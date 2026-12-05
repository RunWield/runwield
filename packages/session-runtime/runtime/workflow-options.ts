/**
 * @module session-runtime/runtime/workflow-options
 * The option shapes Session runtime workflow operations accept.
 */

import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { PlanAccess } from "@runwield/plans/checkout-access";
import type { PlanActionEvidence } from "@runwield/plans/workflow-observations";
import type { EpicContinuation, SemanticRepairHandoff } from "@runwield/workflow/host-contract";

export interface RuntimeTriageFields {
    status?: string | null;
    classification?: string | null;
    planId?: string | null;
    planName?: string | null;
    revision?: string | null;
    executionAgent?: string | null;
    parentPlan?: string | null;
    routingIntent?: string | null;
    complexity?: string | null;
    validationCiAttempts?: number;
    validationSemanticRounds?: number;
    worktree?: import("@runwield/plans/lifecycle").PlanWorktreeExpectation;
}
export type RuntimePersistedTriageInput = Omit<
    import("@runwield/plans").PlanFrontMatter,
    "status" | "executionAgent"
> & {
    status?: string;
    worktree?: import("@runwield/plans/lifecycle").PlanWorktreeExpectation;
};
/** Plan and routing metadata supplied from memory or read from a persisted Plan. */
export type RuntimeTriageInput =
    | RuntimeTriageFields
    | RuntimePersistedTriageInput
    | import("@runwield/workflow/state").TriageMeta
    | import("@runwield/plans").PlanFrontMatter;
/** Plan execution inputs, including the expected Session generation and optional initial request. */
export interface RuntimeExecutePlanOptions {
    packageSelection?: PlanAccess;
    planName?: string;
    triageMeta?: RuntimeTriageInput;
    sessionManager?: SessionManager;
    routerMessage?: string;
    reviewFeedback?: string;
    reviewImages?: Array<{ base64: string; mimeType: string }>;
    approvalImageSegmentId?: string;
    approvalEvidence?: PlanActionEvidence;
    prepareSegmentHandoff?: boolean;
    resumePreviousRequest?: boolean;
    expectedGeneration?: number;
    initialRequest?: string;
    planContent?: string;
}
/** Accepted execution intent returned to the runtime before its planning writer is released. */
export interface DeferredPlanExecution {
    kind: "approved_execution";
    executionToStart: RuntimeExecutePlanOptions;
}

export interface SemanticRepairHandoffResult {
    kind: "semantic_repair_handoff";
    planName?: string;
    projectRoot?: string;
    semanticRepairHandoff: SemanticRepairHandoff;
}
export type SemanticRepairContinuation = Omit<
    import("@runwield/workflow/segment-handoff").SemanticRepairSegmentContinuation,
    "activeWorkflow"
> & { activeWorkflow: import("@runwield/workflow/state").ActiveExecutionWorkflow };
export interface RuntimeSemanticRepairOptions {
    suppressEpicContinuation?: boolean;
    planName: string;
    planContent?: string;
    triageMeta?: import("@runwield/workflow/state").TriageMeta;
}

export interface RuntimeValidationResult {
    kind?: string;
    ok?: boolean;
    error?: string;
    planName?: string;
    projectRoot?: string;
    reason?: string;
    executionComplete?: boolean;
    executionContext?: import("@runwield/workflow/state").ActiveExecutionWorkflow;
    executionSegmentHandoff?: import("@runwield/workflow/segment-handoff").ExecutionSegmentContinuation;
    epicContinuation?: EpicContinuation;
    semanticRepairHandoff?: SemanticRepairHandoff;
}

export function isValidationTriageMeta(
    value: RuntimeTriageInput,
): value is import("@runwield/workflow/state").TriageMeta {
    const classifications = new Set(["QUICK_FIX", "PLANNED_CHANGE", "PROJECT"]);
    const complexities = new Set(["LOW", "MEDIUM", "HIGH"]);
    const statuses = new Set([
        "approved",
        "draft",
        "ready_for_decomposition",
        "ready_for_work",
        "in_progress",
        "failed",
        "implemented",
        "validated_ci",
        "reviewed",
        "validated",
        "blocked",
        "canceled",
        "abandoned",
        "superseded",
    ]);
    const executionAgents = new Set(["engineer", "frontend-engineer"]);
    return (
        value.planId !== null &&
        value.parentPlan !== null &&
        (value.classification === undefined ||
            (value.classification !== null && classifications.has(value.classification))) &&
        (value.complexity === undefined || (value.complexity !== null && complexities.has(value.complexity))) &&
        (value.status === undefined || (value.status !== null && statuses.has(value.status))) &&
        (!("executionAgent" in value) ||
            value.executionAgent === undefined ||
            (typeof value.executionAgent === "string" && executionAgents.has(value.executionAgent)))
    );
}
