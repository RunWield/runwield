/**
 * @module shared/workflow/validation-types
 * Application composition for validation, including execution context, Plan writes,
 * the interactive Code Review conversation, and publication continuation. */

import type { GitPort } from "@runwield/project-runtime/git-port";
import type { ResolvedValidationContext } from "./execution-context.ts";
import type {
    ValidationInteractionRequestMetadata,
    ValidationLocalCIPort,
    ValidationSessionPort as WorkflowSessionPort,
    WorkflowValidationResult,
} from "@runwield/workflow/host-contract";
import type { TriageMeta, ValidationWorkflowState } from "@runwield/workflow/state";
import type { RuntimeInteractionRequestMetadata } from "@runwield/session-runtime/interactions";
import type { ValidationCheckpoint, ValidationCheckpointPhase } from "@runwield/plans/controller-state";

type PlanFrontMatter = import("@runwield/plans").PlanFrontMatter;
type WorkRecordMnemotecaPort = import("@runwield/plans/work-record-mnemoteca").WorkRecordMnemotecaPort;
type RecordPlanEventArgs = Parameters<typeof import("../../plan-store/project-lifecycle.ts").applyWorkflowPlanEvent>[0];
type RecordPlanEventResult = Awaited<
    ReturnType<typeof import("../../plan-store/project-lifecycle.ts").applyWorkflowPlanEvent>
>;

export type ValidationPhaseResult = WorkflowValidationResult & {
    awaitingTaskCompletion?: true;
    awaitingUserAction?: true;
    retainTaskCompletionClaim?: true;
};

type PlanStatus = "implemented" | "validated_ci" | "reviewed" | "validated";
type PlanEvent = RecordPlanEventArgs["event"];
type PlanEventStatus = RecordPlanEventArgs["currentStatus"];

/** The live Code Review surface enriches the workflow's decision request. */
type LiveValidationInteractionMetadata = ValidationInteractionRequestMetadata &
    Pick<
        RuntimeInteractionRequestMetadata,
        | "planTitle"
        | "planAttrs"
        | "executionCwd"
        | "reviewConversation"
        | "guidedReview"
        | "agentLabel"
        | "onSurfaceReady"
    >;

export type ValidationSessionPort = WorkflowSessionPort<LiveValidationInteractionMetadata>;

export interface CodeReviewConversationEvent {
    type: "assistant_text_delta";
    delta: string;
    messageId: string;
    agentName: string;
}

export interface CodeReviewConversation {
    error?: string;
    id: string;
    agentLabel: string;
    revision: number;
    events: CodeReviewConversationEvent[];
}

export interface CodeReviewConversationMessage {
    role: "user" | "agent";
    text: string;
}

export interface CodeReviewConversationState {
    conversation?: CodeReviewConversation;
    history: CodeReviewConversationMessage[];
}

/**
 * Everything one validation phase needs, assembled by the engine and the phase
 * modules. The session surface is the port; Plan Lifecycle, transitions, registry
 * and locks stay direct imports per the ownership heuristic.
 */
export type ValidationLoopArgs = {
    planName: string;
    planContent: string;
    triageMeta: TriageMeta;
    /** Presentation continuity across repair and CI; never validation authority. */
    codeReviewConversation?: CodeReviewConversationState;
    session: ValidationSessionPort;
    finalAgentName?: string;
    executionContext?: ValidationWorkflowState;
    git: GitPort;
    localCI: ValidationLocalCIPort;
    workRecordMnemotecaPort: WorkRecordMnemotecaPort;
    supportsSemanticRepairHandoff?: boolean;
    hostTurn?: import("@runwield/workflow/host-contract").ValidationHostTurn;
    /** Durable phase claimed by the validation supervisor. */
    continuationPhase?: ValidationCheckpointPhase;
    /** Durable attempt record claimed by the validation supervisor. */
    validationCheckpoint?: ValidationCheckpoint;
};

/** The resolved execution facts a phase runs against. */
export type PhaseContext = {
    args: ValidationLoopArgs;
    projectRoot: string;
    executionContext: ResolvedValidationContext;
    baselineTree?: string;
    executionCwd: string;
    executionAgent: "engineer" | "frontend-engineer";
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    worktreeBaseRef?: string;
    nonGitInPlace: boolean;
    workflowBase: ValidationWorkflowState;
};

export type PublicationOutcome = {
    result: ValidationPhaseResult;
    recorded: boolean;
};

export type { PlanEvent, PlanEventStatus, PlanFrontMatter, PlanStatus, RecordPlanEventArgs, RecordPlanEventResult };
