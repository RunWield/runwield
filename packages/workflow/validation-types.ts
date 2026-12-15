/**
 * @module workflow/validation-types
 * Inputs and results shared by the validation attempt and its phases. */

import type { ResolvedValidationContext } from "./validation-execution-context.ts";
import type {
    ValidationInteractionRequestMetadata,
    ValidationPhaseInput,
    ValidationSessionPort,
    WorkflowValidationResult,
} from "./host-contract.ts";
import type { ValidationWorkflowState } from "./state.ts";
import type { PlanFrontMatter } from "@runwield/plans";
import type { GuidedReviewPolicy } from "./review.ts";

export type ValidationPhaseResult = WorkflowValidationResult & {
    awaitingTaskCompletion?: true;
    awaitingUserAction?: true;
    retainTaskCompletionClaim?: true;
};

export type PlanStatus = "implemented" | "validated_ci" | "reviewed" | "validated";

/** The live Code Review surface enriches the workflow's decision request. */
export interface LiveValidationInteractionMetadata extends ValidationInteractionRequestMetadata {
    planTitle?: string;
    planAttrs?: Partial<PlanFrontMatter>;
    executionCwd?: string;
    reviewConversation?: CodeReviewConversation;
    guidedReview?: ValidationGuidedReview;
    agentLabel?: string;
    onSurfaceReady?(surface: { url: string }): void | Promise<void>;
}

type ValidationGuidedReview = Omit<GuidedReviewPolicy, "manualAvailable" | "stats"> &
    Partial<Pick<GuidedReviewPolicy, "manualAvailable">> & { stats: Partial<GuidedReviewPolicy["stats"]> };

export type LiveValidationSessionPort = ValidationSessionPort<LiveValidationInteractionMetadata>;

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
export interface ValidationLoopArgs extends ValidationPhaseInput<LiveValidationInteractionMetadata> {
    /** Verified input for an imported attempt. Phase reloads update metadata only. */
    frozenImportedPlan?: string;
    /** Presentation continuity across repair and CI; never validation authority. */
    codeReviewConversation?: CodeReviewConversationState;
    finalAgentName?: string;
}

/** Operations supplied by the host after Workflow selects the canonical Plan. */
export type ValidationLoopPorts = Omit<
    ValidationLoopArgs,
    | "planName"
    | "planContent"
    | "triageMeta"
    | "continuationPhase"
    | "validationCheckpoint"
    | "hostTurn"
    | "frozenImportedPlan"
>;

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
