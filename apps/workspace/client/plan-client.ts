import type {
    WorkspacePlanBoardView,
    WorkspacePlanDraftReviewRequest,
    WorkspacePlanReviewAddress,
    WorkspacePlanReviewDecisionRequest,
    WorkspacePlanSaveRequest,
} from "@runwield/acp/workspace-contract";
import type {
    PlanBodySaveResult,
    PlanChildProgress,
    PlanReadAvailability,
    WorkspacePlanDiagnostic,
    WorkspacePlanDocument,
    WorkspacePlanMetadata,
} from "@runwield/owner-coordination/plan-presentation-contract";

export interface PlanTarget {
    projectId: string;
    planId: string;
}
export type PlanReviewAddress = Omit<WorkspacePlanReviewAddress, "context"> & PlanTarget;
interface PlanCard {
    planId: string;
    planName: string;
    title: string;
    status: string;
    statusLabel: string;
    attrs: WorkspacePlanMetadata;
    isEpic: boolean;
    hierarchyRole: string;
    summary: string;
    complexity: string;
    blockedByDependencies: boolean;
    missingDependencyCount: number;
    unverifiedDependencyCount: number;
    parentPlanId: string;
    parentPlan: string;
    readAvailability: PlanReadAvailability;
    childProgress?: PlanChildProgress;
    childCount?: number;
}
interface PlanBoardColumn {
    status: string;
    label: string;
    description: string;
    count: number;
    cards: PlanCard[];
    orphanChildren: PlanCard[];
}
export interface PlanBoardResult {
    projectId: string;
    view: WorkspacePlanBoardView;
    board: { title: string; columns: PlanBoardColumn[]; orphanChildren: PlanCard[] };
    diagnostics: WorkspacePlanDiagnostic[];
}
interface PlanAssociatedSession {
    runwieldSessionId: string;
    displayName: string;
    current: boolean;
}
interface PlanDetailView extends PlanCard {
    revision: string;
    packageDocument?: WorkspacePlanDocument;
    capabilities: { bodyEditing?: boolean };
    children?: PlanCard[];
}
export interface PlanDetailResult {
    projectId: string;
    plan: PlanDetailView;
    sessions: PlanAssociatedSession[];
    review: Omit<PlanReviewAddress, "projectId"> | null;
}
interface ReviewDocument {
    planId: string;
    planName: string;
    plan?: string;
    previousPlan?: string;
    changed?: boolean;
}
interface ReviewPresentation extends ReviewDocument {
    documentRevision: string;
    agentLabel: string;
    classification: string;
    sequenceDocuments?: ReviewDocument[];
}
export interface PlanReviewResult extends PlanReviewAddress {
    stateRevision: string;
    discussionReply?: string;
    review: ReviewPresentation;
}
export type PlanReviewDestination =
    | ({ kind: "review" } & Omit<PlanReviewAddress, "projectId">)
    | { kind: "session"; sessionId: string; operationId: string };
export type PlanSave = PlanTarget & Omit<WorkspacePlanSaveRequest, "context">;
export type PlanDraftReview = PlanTarget & Omit<WorkspacePlanDraftReviewRequest, "context">;
export type PlanDecision = PlanReviewAddress & Omit<WorkspacePlanReviewDecisionRequest, "context">;
export interface PlanReviewResourceRequest extends PlanReviewAddress {
    stateRevision: string;
    documentRevision: string;
    memberId: string;
    path: string;
    resourceKind?: "image";
}
export interface PlanReviewResource {
    filepath: string;
    contents?: string;
    imageSource?: string;
    line?: number;
    lineEnd?: number;
}
export interface DesktopPlanClient {
    board(projectId: string, view: WorkspacePlanBoardView): Promise<PlanBoardResult>;
    detail(target: PlanTarget): Promise<PlanDetailResult>;
    saveBody(request: PlanSave): Promise<PlanBodySaveResult>;
    resolveSave(request: PlanTarget & { requestId: string }): Promise<PlanBodySaveResult | { kind: "missing" }>;
    openDraftReview(request: PlanDraftReview): Promise<PlanReviewDestination>;
    readReview(address: PlanReviewAddress): Promise<PlanReviewResult>;
    readReviewResource(request: PlanReviewResourceRequest): Promise<PlanReviewResource>;
    refreshReview(address: PlanReviewAddress & { afterRequestId?: string }): Promise<PlanReviewResult>;
    decideReview(request: PlanDecision): Promise<{ status: string; message?: string }>;
    resolveDecision(request: PlanReviewAddress & { requestId: string }): Promise<{ status: string }>;
    reopenReview(request: { projectId: string; sessionId: string; requestId: string }): Promise<PlanReviewDestination>;
}

export interface PlanOperationResults {
    board: PlanBoardResult;
    detail: PlanDetailResult;
    saveBody: PlanBodySaveResult;
    resolveSave: PlanBodySaveResult | { kind: "missing" };
    openDraftReview: PlanReviewDestination;
    readReview: PlanReviewResult;
    refreshReview: PlanReviewResult;
    readReviewResource: PlanReviewResource;
    decideReview: { status: string; message?: string };
    resolveDecision: { status: string };
    reopenReview: PlanReviewDestination;
}
