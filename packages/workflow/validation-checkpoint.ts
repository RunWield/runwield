import {
    VALIDATION_CHECKPOINT_VERSION,
    type ValidationCheckpoint,
    type ValidationCheckpointPhase,
    type ValidationCheckpointState,
    type ValidationReviewState,
} from "@runwield/plans/controller-state";
import { normalizeLedger } from "./review-ledger.ts";

/** Normalize durable review state before it is projected into a Session. */
export function readValidationReviewState(
    checkpoint: ValidationCheckpoint | null | undefined,
): ValidationReviewState | undefined {
    const state = checkpoint?.reviewState;
    if (!state || !Number.isInteger(state.semanticRound) || state.semanticRound < 1) return undefined;
    return {
        semanticRound: state.semanticRound,
        reviewLedger: normalizeLedger(state.reviewLedger),
        repairBaselineTree: typeof state.repairBaselineTree === "string" ? state.repairBaselineTree : "",
        ...(typeof state.lastRepairReport === "string" ? { lastRepairReport: state.lastRepairReport } : {}),
    };
}

interface ValidationCheckpointInput {
    attemptId: string;
    generation: string;
    status: string;
    phase: ValidationCheckpointPhase;
    state: ValidationCheckpointState;
    ownerPid?: number;
    ownerHostname?: string;
    ownerIdentity?: ValidationCheckpoint["ownerIdentity"];
    repairKind?: string;
    repairGeneration?: string;
    repairCompletedOperationId?: string;
    lastSettledOperationId?: string;
    reviewState?: ValidationReviewState;
    pendingHostDecision?: ValidationCheckpoint["pendingHostDecision"];
    hostDecisionChoices?: ValidationCheckpoint["hostDecisionChoices"];
    hostDecisionResponses?: ValidationCheckpoint["hostDecisionResponses"];
    hostDecisionOutcomes?: ValidationCheckpoint["hostDecisionOutcomes"];
    hostDecisionSequence?: number;
    pendingRepair?: ValidationCheckpoint["pendingRepair"];
    pendingCiDecision?: ValidationCheckpoint["pendingCiDecision"];
    hostReview?: ValidationCheckpoint["hostReview"];
    lastHostReport?: ValidationCheckpoint["lastHostReport"];
    operationalAttempts?: number;
    publicationRepairs?: number;
    hostRecorder?: ValidationCheckpoint["hostRecorder"];
    candidateIdentity?: string;
}

export function makeValidationCheckpoint(args: ValidationCheckpointInput): ValidationCheckpoint {
    return {
        version: VALIDATION_CHECKPOINT_VERSION,
        attemptId: args.attemptId,
        generation: args.generation,
        expectedStatus: args.status,
        nextPhase: args.phase,
        state: args.state,
        ...(args.ownerPid !== undefined ? { ownerPid: args.ownerPid } : {}),
        ...(args.ownerHostname !== undefined ? { ownerHostname: args.ownerHostname } : {}),
        ...(args.ownerIdentity !== undefined ? { ownerIdentity: args.ownerIdentity } : {}),
        ...(args.repairKind !== undefined ? { repairKind: args.repairKind } : {}),
        ...(args.repairGeneration !== undefined ? { repairGeneration: args.repairGeneration } : {}),
        ...(args.repairCompletedOperationId !== undefined
            ? { repairCompletedOperationId: args.repairCompletedOperationId }
            : {}),
        ...(args.lastSettledOperationId !== undefined ? { lastSettledOperationId: args.lastSettledOperationId } : {}),
        ...(args.reviewState !== undefined ? { reviewState: args.reviewState } : {}),
        ...(args.pendingHostDecision ? { pendingHostDecision: args.pendingHostDecision } : {}),
        ...(args.hostDecisionChoices ? { hostDecisionChoices: args.hostDecisionChoices } : {}),
        ...(args.hostDecisionResponses ? { hostDecisionResponses: args.hostDecisionResponses } : {}),
        ...(args.hostDecisionOutcomes ? { hostDecisionOutcomes: args.hostDecisionOutcomes } : {}),
        ...(args.hostDecisionSequence !== undefined ? { hostDecisionSequence: args.hostDecisionSequence } : {}),
        ...(args.pendingRepair ? { pendingRepair: args.pendingRepair } : {}),
        ...(args.pendingCiDecision ? { pendingCiDecision: args.pendingCiDecision } : {}),
        ...(args.hostReview ? { hostReview: args.hostReview } : {}),
        ...(args.lastHostReport ? { lastHostReport: args.lastHostReport } : {}),
        ...(args.operationalAttempts !== undefined ? { operationalAttempts: args.operationalAttempts } : {}),
        ...(args.publicationRepairs !== undefined ? { publicationRepairs: args.publicationRepairs } : {}),
        ...(args.hostRecorder ? { hostRecorder: args.hostRecorder } : {}),
        ...(args.candidateIdentity !== undefined ? { candidateIdentity: args.candidateIdentity } : {}),
        updatedAt: new Date().toISOString(),
    };
}
