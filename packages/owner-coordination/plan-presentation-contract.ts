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
