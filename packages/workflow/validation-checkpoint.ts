import type { ValidationRecoveryClass, ValidationOperation } from "./validation-operational-errors.ts";
import type { ReviewFeedbackImage, ValidationInteractionRequest } from "./host-contract.ts";
export const VALIDATION_CHECKPOINT_VERSION = 2;

export type ValidationCheckpointPhase = "mechanical" | "semantic" | "delivery";
export type ValidationCheckpointState = "ready" | "running" | "awaiting_repair" | "paused" | "failed" | "completed";
export interface ValidationHostIdentity {
    attemptId: string;
    generation: string;
}
export interface ValidationRepairIdentity extends ValidationHostIdentity {
    repairGeneration: string;
}
export interface ValidationDecisionIdentity extends ValidationHostIdentity {
    key: string;
    kind: "decision";
}
export interface PendingHostDecision {
    kind: "decision";
    identity: ValidationDecisionIdentity;
    interaction: ValidationInteractionRequest;
}
export interface PendingHostRepair {
    kind: "repair";
    identity: ValidationRepairIdentity;
    repairGeneration: string;
    prompt: string;
    images?: ReviewFeedbackImage[];
    cwd: string;
    role: "reviewer-feedback-engineer";
}
export interface PendingHostRecorder {
    kind: "recorder";
    identity: ValidationHostIdentity;
    cwd: string;
    prompt: string;
}
export interface ValidationHostReportReceipt {
    request: string;
    reportHash: string;
}
export interface ValidationRecoveryResult {
    kind: string;
    message?: string;
    reason?: string;
    code?: string;
    operation?: ValidationOperation;
    recoveryClass?: ValidationRecoveryClass;
    action?: "retry_later" | "retry_now" | "correct_agent_output" | "choose" | "none";
    nextPhase?: ValidationCheckpointPhase;
    attempt?: number;
    maxAttempts?: number;
    delayMs?: number;
}
export interface SettledHostOutcome {
    kind: "paused" | "failed";
    reason: string;
    recovery?: ValidationRecoveryResult;
}
interface ValidationCheckpointInput {
    attemptId: string;
    generation: string;
    status: string;
    phase: ValidationCheckpointPhase;
    state: ValidationCheckpointState;
    repairKind?: string;
    repairGeneration?: string;
    repairCompletedOperationId?: string;
    lastSettledOperationId?: string;
}

export interface ValidationCheckpoint extends Omit<ValidationCheckpointInput, "phase" | "status"> {
    version: number;
    nextPhase: ValidationCheckpointPhase;
    expectedStatus: string;
    updatedAt: string;
}
export function makeValidationCheckpoint(args: ValidationCheckpointInput): ValidationCheckpoint {
    return {
        version: VALIDATION_CHECKPOINT_VERSION,
        attemptId: args.attemptId,
        generation: args.generation,
        expectedStatus: args.status,
        nextPhase: args.phase,
        state: args.state,
        ...(args.repairKind !== undefined ? { repairKind: args.repairKind } : {}),
        ...(args.repairGeneration !== undefined ? { repairGeneration: args.repairGeneration } : {}),
        ...(args.repairCompletedOperationId !== undefined
            ? { repairCompletedOperationId: args.repairCompletedOperationId }
            : {}),
        ...(args.lastSettledOperationId !== undefined ? { lastSettledOperationId: args.lastSettledOperationId } : {}),
        updatedAt: new Date().toISOString(),
    };
}
