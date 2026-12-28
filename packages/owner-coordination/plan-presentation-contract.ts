import type { WorkflowProgressFact } from "@runwield/workflow/progress-fact";

export type PlanReadAvailability = { kind: "ready" } | { kind: "pending"; message: string };

export interface WorkspacePlanMetadata {
    planId?: string;
    title?: string;
    status?: string;
    classification?: string;
    type?: string;
    summary?: string;
    complexity?: string;
    workKind?: string;
    implementedAt?: string;
    executionMode?: string;
    workRecord?: { recordId: string };
    tickets?: WorkspaceTicketReference[];
    createdAt?: string;
    updatedAt?: string;
    parentPlan?: string;
    parentPlanId?: string;
    dependsOn?: string[];
    dependencies?: string[];
    order?: number;
    worktreeStatus?: string;
    worktreeBranch?: string;
    humanReviewMode?: string;
    closedWithoutVerificationReason?: string;
    closedWithoutVerificationAt?: string;
    userVerifiedAt?: string;
    userVerificationNote?: string;
    verifiedAt?: string;
    heldFromStatus?: string;
    heldAt?: string;
    holdReason?: string;
    failureReason?: string;
    failedAt?: string;
    epicCompletionMode?: string;
    epicDoneEnoughSummary?: string;
    epicDoneEnoughAt?: string;
    executionAgent?: string;
    validationPhase?: "mechanical" | "semantic" | "delivery";
    deliveryEvidence?: { mode: string; landingBranch?: string; commit?: string };
}

export interface WorkspaceTicketReference {
    url: string;
}

export interface WorkspacePlanDocument {
    resource: "plan";
    planId: string;
    planName: string;
    body: string;
    revision: string;
    bodyHash: string;
    writable: boolean;
    documents: { name: "plan"; role: "Plan body" }[];
}

export interface WorkspacePlanDependency {
    dependency: string;
    planId: string;
    name: string;
    status: string | null;
    state: "missing" | "unverified" | "verified";
}

export interface WorkspacePlanDiagnostic {
    kind: "malformed";
    name: string;
    planId: string;
    relativePath: string;
    message: string;
}

export type PlanBodySaveResult =
    | { kind: "saved"; revision: string; bodyHash: string; status: string }
    | { kind: "refused"; code: "stale_revision" | "writer_conflict" | "plan_not_found" | "plan_unavailable" }
    | { kind: "unknown" };

export interface PlanChildProgress {
    verified: number;
    userVerified: number;
    total: number;
    active: number;
    remaining: number;
    failed: number;
    byStatus: Record<string, number>;
}

interface SafeSessionSegment {
    ordinal: number;
    kind: string;
    label: string;
    current: boolean;
}
export interface PlanSessionProjection {
    runwieldSessionId: string;
    displayName: string;
    projectionState: "ok" | "degraded";
    segments: SafeSessionSegment[];
}

export type ProgressOverallState =
    "waiting" | "running" | "repairing" | "paused" | "needs_attention" | "delivering" | "completed" | "degraded";

export type ProgressStageState =
    | "pending"
    | "running"
    | "passed"
    | "needs_attention"
    | "paused"
    | "failed"
    | "not_required"
    | "completed"
    | "unknown";

export type ValidationCheckpointPhase = "mechanical" | "semantic" | "delivery";

export interface PlanLiveDecision {
    kind: "question" | "plan_review" | "code_review";
    sessionId: string;
    operationId: string;
    interactionId: string;
}

interface LifecycleEligibility {
    canPutOnHold: boolean;
    canResumeFromHold: boolean;
    canUserVerify: boolean;
    canCloseWithoutVerification: boolean;
}

export type ProgressStage = {
    id:
        | "review"
        | "decomposition"
        | "child_work"
        | "execution"
        | "mechanical"
        | "semantic"
        | "repair"
        | "delivery"
        | "code_review"
        | "completion";
    label: string;
    state: ProgressStageState;
    detail: string;
    updatedAt: string | null;
};

export type PlanProgress = {
    ok: boolean;
    readAvailability?: PlanReadAvailability;
    readOnly: true;
    projectId: string;
    plan: {
        planId: string;
        planName: string;
        title: string;
        status: string;
        validationPhase?: ValidationCheckpointPhase;
        classification: string;
        executionAgent: string | null;
        updatedAt: string | null;
    };
    overall: {
        state: ProgressOverallState;
        label: string;
        detail: string;
        updatedAt: string | null;
        settled: boolean;
    };
    stages: ProgressStage[];
    progressFacts?: WorkflowProgressFact[];
    session: PlanSessionProjection | null;
    degraded: { code: string; message: string } | null;
    canRecover: boolean;
    canResume: boolean;
    draftActions: boolean;
    draftBlocker: string | null;
    draftSessionId?: string;
    expectedRevision: string;
    workingSessionId?: string;
    navigationSessionId?: string;
    sessionState: "active" | "";
    liveDecision?: PlanLiveDecision;
    lifecycle: LifecycleEligibility;
    nextAction: { kind: string; label: string; detail: string } | null;
};
