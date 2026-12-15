import type { ValidationRecoveryClass, ValidationOperation } from "./validation-operational-errors.ts";
import type { ProcessIdentity } from "./process-identity.ts";
import type { ValidationInteractionRequest, ValidationInteractionResponse } from "./host-contract.ts";
import type { ReviewLedger } from "./review-ledger.ts";
export type ValidationCheckpointPhase = "mechanical" | "semantic" | "delivery";
export interface ValidationReviewState {
    semanticRound: number;
    reviewLedger: ReviewLedger;
    repairBaselineTree: string;
    lastRepairReport?: string;
}
const VALIDATION_CHECKPOINT_VERSION = 1;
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
export interface CiRunEvidence {
    runId: string;
    candidateIdentity?: string;
}
interface HostReview {
    semanticRound: number;
    correctionCount: number;
    correction?: string;
    planTextHash?: string;
    retryCount?: number;
}
interface HostRecorder {
    recordId: string;
    invalidSubmissions: number;
    request: PendingHostRecorder;
    sections?: string;
    failure?: string;
}
interface CiDecision {
    ciAttempts: number;
    failureReason: string;
    evidence?: CiRunEvidence;
}
interface ValidationCheckpointInput {
    attemptId: string;
    generation: string;
    status: string;
    phase: ValidationCheckpointPhase;
    state: ValidationCheckpointState;
    ownerPid?: number;
    ownerHostname?: string;
    ownerIdentity?: ProcessIdentity;
    repairKind?: string;
    repairGeneration?: string;
    repairCompletedOperationId?: string;
    lastSettledOperationId?: string;
    reviewState?: ValidationReviewState;
    pendingHostDecision?: PendingHostDecision;
    hostDecisionChoices?: Record<string, ValidationInteractionResponse>;
    hostDecisionResponses?: Record<string, string>;
    hostDecisionOutcomes?: Record<string, SettledHostOutcome>;
    hostDecisionSequence?: number;
    pendingRepair?: PendingHostRepair;
    pendingCiDecision?: CiDecision;
    hostReview?: HostReview;
    lastHostReport?: ValidationHostReportReceipt;
    operationalAttempts?: number;
    publicationRepairs?: number;
    hostRecorder?: HostRecorder;
    candidateIdentity?: string;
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
