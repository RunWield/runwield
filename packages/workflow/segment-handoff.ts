/** Workflow state persisted for execution and repair segment handoffs. */
import type { JsonValue } from "@runwield/parsing/jsonc";
import type { PlanWorktreeExpectation } from "@runwield/plans/lifecycle";
import type { ReviewLedger } from "@runwield/plans/controller-state";
import type { PlanRuntimeAgent } from "./execution-roles.ts";
import type { ActiveExecutionWorkflow } from "./state.ts";

export type PlanActionEvidence = {
    planId: string;
    planName: string;
    revision: string;
    status: string;
    worktree: PlanWorktreeExpectation;
    reviewOperationId?: string;
    controllerEvidence?: string;
};

export type HandoffImage = { base64: string; mimeType: string };

type SegmentExecutionState = { executionCwd?: string; baselineTree?: string };

/**
 * Who resumes a handed-off segment. New markers name a runtime Plan executor;
 * `engineer` is accepted so a marker written before the split still resumes.
 */
export type HandoffExecutionOwner = PlanRuntimeAgent | "engineer";

export type ExecutionSegmentContinuation = {
    version: 1;
    kind: "execution";
    session: { runwieldSessionId: string; stableSessionId?: string };
    plan: { planId: string; planName: string; approvedRevision: string; approvedStatus: string; markdown: string };
    approval: { feedback?: string; images: HandoffImage[]; imageSegmentId?: string };
    reviewOperationId?: string;
    preparedEvidence: PlanActionEvidence;
    activeWorkflow: ActiveExecutionWorkflow;
    /** Runtime Agent that resumes the segment. `engineer` only appears in markers written before the Plan Engineer split. */
    executionOwner: HandoffExecutionOwner;
    collaboration: { style: "autonomous" | "pair"; recommendation: "autonomous" | "pair" };
};

export type SemanticRepairSegmentContinuation = {
    version: 1;
    kind: "semantic_repair";
    session: { runwieldSessionId: string; stableSessionId?: string };
    plan: { planId: string; planName: string; approvedRevision: string; approvedStatus: string; markdown: string };
    preparedEvidence: PlanActionEvidence;
    activeWorkflow: ActiveExecutionWorkflow;
    /** Runtime Agent that resumes the segment. `engineer` only appears in markers written before the Plan Engineer split. */
    executionOwner: HandoffExecutionOwner;
    repair: {
        semanticRound: number;
        repairGeneration: string;
        reviewLedger: JsonValue | ReviewLedger;
        repairBaselineTree?: string;
        lastRepairReport?: string;
        executionState: JsonValue | SegmentExecutionState;
        ciState: JsonValue;
        priorRepairClaims: string[];
        diffText: string;
        findingsSection: string;
    };
};

export type SegmentHandoffContinuation = ExecutionSegmentContinuation | SemanticRepairSegmentContinuation;

export type SegmentHandoffPayload = JsonValue | SegmentHandoffContinuation;
