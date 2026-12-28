export const WORKSPACE_EXTENSION = "dev.runwield/workspace";
export const WORKSPACE_PROJECT_PREFIX = "_dev.runwield/workspace/projects/";
export const WORKSPACE_PROJECT_OPERATIONS = [
    "list",
    "open",
    "register",
    "relink",
    "setEnabled",
    "remove",
    "rescan",
] as const;
export type WorkspaceProjectOperation = (typeof WORKSPACE_PROJECT_OPERATIONS)[number];
export interface WorkspaceProjectView {
    projectId: string;
    displayName?: string;
    rootLabel: string;
    lifecycle?: string;
    healthStatus: string;
    healthEvidence: string[];
    enabled: boolean;
}
export interface WorkspaceProjectContext {
    connectionId: string;
    projectId: string;
    canonicalRoot: string;
}
export interface WorkspaceProjectCapability {
    version: 1;
}
export interface WorkspaceCapability {
    version: 1;
    connectionId: string;
    projects: WorkspaceProjectCapability;
    sessions?: WorkspaceSessionCapability;
    plans?: { version: 1 };
    workflow?: { version: 1 };
}

export const WORKSPACE_PLAN_PREFIX = "_dev.runwield/workspace/plans/";
export const WORKSPACE_PLAN_OPERATIONS = [
    "board", "detail", "saveBody", "resolveSave", "openDraftReview", "readReview", "refreshReview",
    "readReviewResource", "decideReview", "reopenReview", "resolveDecision",
] as const;
export type WorkspacePlanOperation = (typeof WORKSPACE_PLAN_OPERATIONS)[number];
export type WorkspacePlanBoardView = "active" | "closed" | "onHold";
export interface WorkspacePlanBoardRequest {
    context: WorkspaceProjectContext;
    view: WorkspacePlanBoardView;
}
export interface WorkspacePlanDetailRequest {
    context: WorkspaceProjectContext;
    planId: string;
}
export interface WorkspacePlanSaveIdentity extends WorkspacePlanDetailRequest {
    requestId: string;
}
export interface WorkspacePlanSaveRequest extends WorkspacePlanSaveIdentity {
    body: string;
    expectedBodyHash: string;
    expectedRevision: string;
}
export interface WorkspacePlanDraftReviewRequest extends WorkspacePlanSaveIdentity {
    expectedRevision: string;
}
export interface WorkspacePlanReviewAddress extends WorkspacePlanDetailRequest {
    sessionId: string;
    operationId: string;
    interactionId: string;
}
export interface WorkspacePlanReviewDecisionDocument {
    planId: string;
    plan?: string;
    feedback?: string;
}
export interface WorkspacePlanReviewDecision {
    approved?: boolean;
    approvalAction?: "save" | "run" | "decompose";
    conversationTurn?: boolean;
    feedback?: string;
    plan?: string;
    deviationReason?: string;
    documents?: WorkspacePlanReviewDecisionDocument[];
}
export interface WorkspacePlanReviewDecisionRequest extends WorkspacePlanReviewAddress {
    requestId: string;
    stateRevision: string;
    documentRevision: string;
    memberId: string;
    decision: WorkspacePlanReviewDecision;
}
export type WorkspaceListProjectsRequest = Record<string, never>;
export interface WorkspaceProjectRequest {
    projectId: string;
}
export interface WorkspaceOpenProjectRequest extends WorkspaceProjectRequest {}
export interface WorkspaceRemoveProjectRequest extends WorkspaceProjectRequest {}
export interface WorkspaceRescanProjectRequest extends WorkspaceProjectRequest {}
export interface WorkspaceRegisterProjectRequest {
    root: string;
    displayName?: string;
    directoryConfirmation?: string;
}
export interface WorkspaceRelinkProjectRequest extends WorkspaceProjectRequest {
    newRoot: string;
    displayName?: string;
    directoryConfirmation?: string;
}
export interface WorkspaceSetProjectEnabledRequest extends WorkspaceProjectRequest {
    enabled: boolean;
}
export interface WorkspaceListProjectsResult {
    projects: WorkspaceProjectView[];
}
export interface WorkspaceOpenProjectResult {
    context: WorkspaceProjectContext;
}
export interface WorkspaceProjectResult {
    project: WorkspaceProjectView;
}
export interface WorkspaceRemoveProjectResult {
    removed: true;
}
export interface WorkspaceRescanProjectResult {
    cataloged: number;
    diagnostics: string[];
}
export interface WorkspaceProjectWrittenResult extends WorkspaceProjectResult {
    status: "ok";
}
export interface WorkspaceProjectConfirmationResult {
    status: "confirmation_required";
    confirmation: string;
    message: string;
}
export type WorkspaceProjectWriteResult = WorkspaceProjectWrittenResult | WorkspaceProjectConfirmationResult;
export type WorkspaceProjectResponse =
    | WorkspaceListProjectsResult
    | WorkspaceOpenProjectResult
    | WorkspaceProjectResult
    | WorkspaceRemoveProjectResult
    | WorkspaceRescanProjectResult
    | WorkspaceProjectWriteResult;
export type WorkspaceErrorCode =
    | "invalid_params"
    | "workspace_version_unsupported"
    | "workspace_not_negotiated"
    | "workspace_already_initialized"
    | "project_not_found"
    | "project_unavailable"
    | "project_conflict"
    | "project_directory_invalid"
    | "workspace_binding_invalid"
    | "session_project_mismatch";
export interface WorkspaceErrorData {
    code: WorkspaceErrorCode;
}
export type WorkspaceJson = string | number | boolean | null | WorkspaceJson[] | WorkspaceJsonRecord;
export interface WorkspaceJsonRecord {
    [key: string]: WorkspaceJson | undefined;
}

export type WorkspacePrerequisiteErrorCode = "default_model_required" | "provider_prerequisite";
export interface WorkspacePrerequisiteErrorData {
    cwd: string;
    code: WorkspacePrerequisiteErrorCode;
    prerequisite: string;
    guidance: string;
}

export const WORKSPACE_SESSION_PREFIX = "_dev.runwield/workspace/sessions/";
export const WORKSPACE_SESSION_OPERATIONS = [
    "history",
    "snapshot",
    "options",
    "command",
    "configure",
    "answer",
    "unarchive",
    "drain",
    "resolveSubmission",
] as const;
export type WorkspaceSessionOperation = (typeof WORKSPACE_SESSION_OPERATIONS)[number];
export const WORKSPACE_HISTORY_PAGE_LIMIT = 200;
export const WORKSPACE_OBSERVATION_EVENT_LIMIT = 500;
export const WORKSPACE_OBSERVATION_BYTE_LIMIT = 2 * 1024 * 1024;
export interface WorkspaceSessionCapability {
    version: 1;
    historyPageLimit: number;
    observationEventLimit: number;
}
export interface WorkspaceSessionRequest {
    context: WorkspaceProjectContext;
    sessionId: string;
}
export interface WorkspaceMutationIdentity {
    requestId: string;
    expectedGeneration: number;
}
export interface WorkspaceHistoryRequest extends WorkspaceSessionRequest {
    cursor?: string;
    limit?: number;
}
export interface WorkspaceConfiguration {
    agentName: string;
    model: string;
    provider: string;
    thinkingLevel: string;
}
export interface WorkspaceHistoryEvent extends WorkspaceJsonRecord {
    type: string;
    eventId: string;
}
export interface WorkspaceHistoryResult {
    sessionId: string;
    title?: string;
    generation: number;
    archivedAt: string | null;
    events: WorkspaceHistoryEvent[];
    configuration: WorkspaceConfiguration;
    previousCursor: string | null;
    complete: boolean;
}
export interface WorkspaceSnapshotRequest extends WorkspaceSessionRequest {
    /** Required only while the new composer has no durable Session ID. */
    wireSessionId?: string;
    cursor?: string;
}
export interface WorkspaceSnapshotResult {
    sessionId: string;
    generation: number | null;
    state: string;
    cursor: string;
    gap: boolean;
    operation: WorkspaceJsonRecord | null;
}
export interface WorkspaceConfigureRequest extends WorkspaceSessionRequest, WorkspaceMutationIdentity {
    agentName?: string;
    model?: string;
    provider?: string;
    thinkingLevel?: string;
}
export interface WorkspaceAnswerRequest extends WorkspaceSessionRequest {
    operationId: string;
    interactionId: string;
    requestId: string;
    response: WorkspaceAnswerFields;
}
export interface WorkspaceUnarchiveRequest extends WorkspaceSessionRequest {}
export interface WorkspaceSessionListRequest {
    context: WorkspaceProjectContext;
    archiveState?: "active" | "archived" | "all";
    cursor?: string;
    limit?: number;
}
export interface WorkspaceSavedSession {
    sessionId: string;
    title: string;
    cwd: string;
    updatedAt: string;
    archivedAt: string | null;
    generation: number | null;
}
export interface WorkspaceSessionListResult {
    sessions: WorkspaceSavedSession[];
    nextCursor: string | null;
}

/** Metadata on standard negotiated mutation methods. Correlation IDs are not receipt IDs. */
export interface WorkspaceSessionMutationMetadata extends WorkspaceProjectContext, WorkspaceMutationIdentity {
    confirmed?: boolean;
    configuration?: WorkspaceConfigurationSelection;
}
export interface WorkspaceOptionsRequest {
    context: WorkspaceProjectContext;
}
export interface WorkspaceAgentOption {
    name: string;
    displayName: string;
    description: string;
    defaults: WorkspaceModelConfiguration;
}
export interface WorkspaceModelConfiguration {
    model: string;
    provider: string;
    thinkingLevel: string;
}
export interface WorkspaceModelOption {
    id: string;
    name: string;
    provider: string;
    providerName: string;
    executionBackend: string;
    reasoning: boolean;
    contextWindow: number;
}
export interface WorkspaceCommandOption {
    name: string;
    description: string;
    kind: string;
}
export interface WorkspaceOptionsResult {
    mascot: boolean;
    defaults: WorkspaceConfiguration;
    agents: WorkspaceAgentOption[];
    models: WorkspaceModelOption[];
    commands: WorkspaceCommandOption[];
    thinkingLevels: string[];
}
export interface WorkspaceConfigureResult {
    ok: boolean;
    status: string;
    generation: number;
    operationId?: string;
    pendingConfiguration?: WorkspacePendingConfiguration | null;
}
export interface WorkspaceConfigurationSelection extends WorkspacePendingConfiguration {
    thinkingLevel?: string;
}
export interface WorkspacePendingConfiguration {
    agentName?: string;
    model?: string;
    provider?: string;
}
export interface WorkspaceAnswerFields {
    action: "accept" | "decline" | "cancel";
    answer?: string;
    otherAnswer?: string;
}
export interface WorkspaceAnswerResult {
    status: string;
}
export interface WorkspaceArchiveResult {
    runwieldSessionId: string;
    archivedAt: string | null;
}

export interface WorkspaceSessionListMetadata extends WorkspaceProjectContext {
    archiveState?: "active" | "archived" | "all";
    limit?: number;
}

export interface WorkspaceCommandRequest {
    context: WorkspaceProjectContext;
    wireSessionId: string;
    text: string;
}

/** Evidence about this connection's work, not a cancellation notification acknowledgement. */
export type WorkspaceSettlementResult =
    import("@runwield/session-runtime/session-submission-contract").OwnedWorkSettlement;
export type WorkspaceSessionSettlement =
    import("@runwield/session-runtime/session-submission-contract").OwnedSessionSettlement;
export type WorkspaceSubmissionKind = import("@runwield/session-runtime/session-submission-contract").SubmissionKind;
export interface WorkspaceSubmissionMetadata {
    context: WorkspaceProjectContext;
    wireSessionId: string;
    sessionId: string;
    requestId: string;
    kind: WorkspaceSubmissionKind;
    expectedGeneration: number;
    text: string;
    images: import("@runwield/session-runtime/session-input-contract").SessionImageTransfer[];
}
export interface WorkspaceResolveSubmissionRequest {
    context: WorkspaceProjectContext;
    sessionId?: string;
    requestId: string;
    kind: WorkspaceSubmissionKind;
    expectedGeneration: number;
}
export type WorkspaceSubmissionResolution =
    import("@runwield/session-runtime/session-submission-contract").SubmissionResolution;

export const WORKSPACE_WORKFLOW_PREFIX = "_dev.runwield/workspace/workflow/";
export const WORKSPACE_WORKFLOW_OPERATIONS = ["progress", "act", "resolveAction"] as const;
export type WorkspaceWorkflowOperation = (typeof WORKSPACE_WORKFLOW_OPERATIONS)[number];
export const WORKSPACE_WORKFLOW_ACTIONS = [
    "resume_planning", "review_draft", "review_plan", "resume", "recover",
    "put_on_hold", "resume_from_hold", "user_verify", "close_without_verification",
] as const;
export type WorkspaceWorkflowAction = (typeof WORKSPACE_WORKFLOW_ACTIONS)[number];

export interface WorkflowPlanIdentity {
    planId: string;
    sessionId?: string;
}
export interface WorkflowActionIdentity extends WorkflowPlanIdentity {
    requestId: string;
}
export interface WorkflowActionInput extends WorkflowActionIdentity {
    action: WorkspaceWorkflowAction;
    expectedRevision: string;
    holdReason?: string;
    acceptResumeWarnings?: boolean;
    userVerificationNote?: string;
    closedWithoutVerificationReason?: string;
}
export interface WorkspaceWorkflowRequests {
    progress: WorkflowPlanIdentity & { context: WorkspaceProjectContext };
    act: WorkflowActionInput & { context: WorkspaceProjectContext };
    resolveAction: WorkflowActionIdentity & { context: WorkspaceProjectContext };
}
export type WorkspaceWorkflowRefusalCode =
    | "invalid_params" | "workflow_not_negotiated" | "plan_not_found" | "plan_unavailable"
    | "stale_revision" | "wrong_context" | "writer_conflict" | "session_conflict" | "review_pending"
    | "worktree_missing" | "requires_confirmation" | "receipt_conflict" | "action_unavailable";
export type WorkspaceWorkflowProgress = import("@runwield/owner-coordination/plan-presentation-contract").PlanProgress;
export type WorkspaceWorkflowDecision = import("@runwield/owner-coordination/plan-presentation-contract").PlanLiveDecision;
export interface WorkspaceWorkflowRefusal {
    kind: "refused";
    code: WorkspaceWorkflowRefusalCode;
    message: string;
}
export type WorkspaceWorkflowActionResult =
    | { kind: "session"; sessionId: string; operationId?: string; decision?: WorkspaceWorkflowDecision }
    | ({ kind: "review" } & Omit<WorkspacePlanReviewAddress, "context">)
    | { kind: "progress"; progress: WorkspaceWorkflowProgress }
    | { kind: "requires_confirmation"; code: "requires_confirmation"; warnings: string[]; message: string }
    | WorkspaceWorkflowRefusal
    | { kind: "unknown" };
export type WorkspaceWorkflowResolution =
    | { kind: "recorded"; result: WorkspaceWorkflowActionResult }
    | { kind: "missing" }
    | { kind: "unknown" };
export interface WorkspaceWorkflowResults {
    progress: WorkspaceWorkflowProgress;
    act: WorkspaceWorkflowActionResult;
    resolveAction: WorkspaceWorkflowResolution;
}

const workflowIdentity = ["planId", "sessionId"];
const workflowReceipt = [...workflowIdentity, "requestId"];
const workflowActionFields = {
    put_on_hold: "holdReason", resume_from_hold: "acceptResumeWarnings",
    user_verify: "userVerificationNote", close_without_verification: "closedWithoutVerificationReason",
} as const;

export function isWorkflowText(value: WorkspaceJson | undefined, limit: number, allowEmpty = false): value is string {
    // Check length first so a bad IPC argument does not require a large allocation.
    return typeof value === "string" && value.length <= limit && !value.includes("\0") &&
        (allowEmpty || Boolean(value.trim())) && new TextEncoder().encode(value).byteLength <= limit;
}

/** Validate the shared fields before either transport admits the Project. */
export function validateWorkflowFields(
    operation: WorkspaceWorkflowOperation,
    input: WorkspaceJsonRecord,
    envelopeKeys: string[],
) {
    if (!isWorkflowText(input.planId, 128) ||
        (input.sessionId !== undefined && !isWorkflowText(input.sessionId, 128))) return false;
    const keys = operation === "progress" ? workflowIdentity : workflowReceipt;
    if (operation !== "progress" && !isWorkflowText(input.requestId, 128)) return false;
    if (operation !== "act") return Object.keys(input).every((key) => keys.includes(key) || envelopeKeys.includes(key));
    if (!WORKSPACE_WORKFLOW_ACTIONS.some((action) => action === input.action) ||
        typeof input.expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedRevision)) return false;
    let extra: string | undefined;
    switch (input.action) {
        case "put_on_hold":
            extra = workflowActionFields.put_on_hold;
            if (input.holdReason !== undefined && !isWorkflowText(input.holdReason, 4096, true)) return false;
            break;
        case "resume_from_hold":
            extra = workflowActionFields.resume_from_hold;
            if (input.acceptResumeWarnings !== undefined && typeof input.acceptResumeWarnings !== "boolean") return false;
            break;
        case "user_verify":
            extra = workflowActionFields.user_verify;
            if (!isWorkflowText(input.userVerificationNote, 4096)) return false;
            break;
        case "close_without_verification":
            extra = workflowActionFields.close_without_verification;
            if (!isWorkflowText(input.closedWithoutVerificationReason, 4096)) return false;
            break;
    }
    return Object.keys(input).every((key) =>
        key === "action" || key === "expectedRevision" || key === extra || keys.includes(key) || envelopeKeys.includes(key),
    );
}
