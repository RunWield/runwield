/**
 * @module session-runtime/runtime/workflow-options
 * The option shapes Session runtime workflow operations accept.
 */

import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { PlanAccess } from "@runwield/plans/checkout-access";
import { canonicalPlanStatus } from "@runwield/plans/format";
import type { PlanActionEvidence } from "@runwield/plans/workflow-observations";
import type { ValidationCheckpoint, ValidationCheckpointPhase } from "@runwield/plans/controller-state";
import type { EpicContinuation, SemanticRepairHandoff, ValidationTrigger } from "@runwield/workflow/host-contract";
import type { PlanDecompositionApproval } from "@runwield/workflow/events";
import type { ActiveExecutionWorkflow, TriageMeta } from "@runwield/workflow/state";
import type { ImageAttachment } from "../image-attachment.ts";
import type { AssociationPurpose } from "../plan-association.ts";
import type { ReviewerInput } from "../hosted-reviewer.ts";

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
    expectedWorktree?: import("@runwield/plans/lifecycle").PlanWorktreeExpectation;
}
export type RuntimePersistedTriageInput = Omit<
    import("@runwield/plans").PlanFrontMatter,
    "status" | "executionAgent"
> & {
    status?: string;
    worktree?: import("@runwield/plans/lifecycle").PlanWorktreeExpectation;
    expectedWorktree?: import("@runwield/plans/lifecycle").PlanWorktreeExpectation;
};
/** Plan and routing metadata supplied from memory or read from a persisted Plan. */
export type RuntimeTriageInput =
    | RuntimeTriageFields
    | RuntimePersistedTriageInput
    | import("@runwield/workflow/state").TriageMeta
    | import("@runwield/plans").PlanFrontMatter;
/** The action requested of a Planner or Architect. Only resume can consume a saved Sequence Run. */
export type PlanningRequestIntent = "plan" | "review" | "resume";

/** Inputs for a Planner or Architect turn in an existing Session. */
export interface RuntimePlanningOptions {
    agentName?: string;
    initialRequest?: string;
    triageMeta?: RuntimeTriageInput;
    images?: Pick<ImageAttachment, "base64" | "mimeType">[];
    /** The Plan already known to a resume, re-review, or Epic child continuation. */
    planName?: string;
    /** Plan and review start a planning turn. Resume may recover a Run for the named Plan. */
    intent?: PlanningRequestIntent;
    associationPurpose?: AssociationPurpose;
    cwd?: string;
    signal?: AbortSignal;
}

/** Inputs for the Slicer turn that decomposes an Epic into child Plans. */
export interface RuntimeSlicerOptions {
    planName?: string;
    triageMeta?: TriageMeta;
    decompositionApproval?: PlanDecompositionApproval;
    reviewFeedback?: string;
    reviewImages?: Pick<ImageAttachment, "base64" | "mimeType">[];
}

/** Inputs for starting or resuming validation in an existing Session. */
export interface RuntimeValidationOptions {
    planName?: string;
    planContent?: string;
    triageMeta?: RuntimeTriageInput;
    finalAgentName?: string;
    executionContext?: ActiveExecutionWorkflow;
    reviewerInput?: ReviewerInput;
    continuationPhase?: ValidationCheckpointPhase;
    validationCheckpoint?: ValidationCheckpoint;
    trigger?: ValidationTrigger;
    taskCompletionId?: string;
    expectedGeneration?: number;
    skipPendingSegmentResume?: boolean;
    /** The enclosing prompt owns Epic continuation after validation settles. */
    suppressEpicContinuation?: boolean;
}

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

/** Keep saved Plan identity and supported metadata when a historical report contains an old status. */
export function nativePlanningTriage(input?: RuntimeTriageInput): TriageMeta | undefined {
    if (!input) return;
    const { classification, complexity } = input;
    return {
        ...input,
        classification:
            classification === "QUICK_FIX" || classification === "PLANNED_CHANGE" || classification === "PROJECT"
                ? classification
                : undefined,
        complexity: complexity === "LOW" || complexity === "MEDIUM" || complexity === "HIGH" ? complexity : undefined,
        status: canonicalPlanStatus(input.status ?? undefined),
        planId: input.planId ?? undefined,
        parentPlan: input.parentPlan ?? undefined,
        revision: "revision" in input ? (input.revision ?? undefined) : undefined,
    };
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
