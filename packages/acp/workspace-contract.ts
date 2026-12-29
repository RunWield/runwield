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
    codeReview?: { version: 1 };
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

export const WORKSPACE_CODE_REVIEW_PREFIX = "_dev.runwield/workspace/code-review/";
export const WORKSPACE_CODE_REVIEW_OPERATIONS = ["read", "readFile", "readImage", "decide", "resolveDecision"] as const;
export type WorkspaceCodeReviewOperation = (typeof WORKSPACE_CODE_REVIEW_OPERATIONS)[number];

export interface WorkspaceCodeReviewAddress {
    context: WorkspaceProjectContext;
    sessionId: string;
    operationId: string;
    interactionId: string;
}

export interface WorkspaceCodeReviewRead extends WorkspaceCodeReviewAddress {
    afterRequestId?: string;
}

export interface WorkspaceCodeReviewSource extends WorkspaceCodeReviewAddress {
    documentRevision: string;
    path: string;
    side?: "old" | "new";
}

export interface WorkspaceCodeReviewFile extends WorkspaceCodeReviewSource {
    oldPath?: string;
    definition?: string;
    language?: string;
}

export interface WorkspaceCodeReviewReceipt extends WorkspaceCodeReviewAddress {
    requestId: string;
}

export interface WorkspaceCodeReviewAnnotation {
    file?: string;
    line?: number;
    endLine?: number;
    side?: "old" | "new";
    text: string;
    originalCode?: string;
    suggestedCode?: string;
    imageIndexes?: number[];
}

export interface WorkspaceCodeReviewImage {
    base64: string;
    mimeType: string;
    name: string;
}

export interface WorkspaceCodeReviewDecision extends WorkspaceCodeReviewReceipt {
    documentRevision: string;
    kind: "approved" | "feedback" | "conversationTurn";
    message?: string;
    annotations?: WorkspaceCodeReviewAnnotation[];
    editSuggestions?: WorkspaceCodeReviewAnnotation[];
    images?: WorkspaceCodeReviewImage[];
}

export interface WorkspaceCodeReviewRequests {
    read: WorkspaceCodeReviewRead;
    readFile: WorkspaceCodeReviewFile;
    readImage: WorkspaceCodeReviewSource & { side: "old" | "new" };
    decide: WorkspaceCodeReviewDecision;
    resolveDecision: WorkspaceCodeReviewReceipt;
}

export type WorkspaceCodeReviewRefusalCode = "code_review_not_negotiated" | "invalid_params" | "review_unavailable" |
    "wrong_review_context" | "stale_review" | "outside_review" | "too_large" | "receipt_conflict";

export interface WorkspaceCodeReviewRefusal {
    code: WorkspaceCodeReviewRefusalCode;
    changedFiles?: string[];
}

export interface WorkspaceCodeReviewStatus {
    stagedFiles: string[];
    unstagedFiles: string[];
    untrackedFiles: string[];
}

export interface WorkspaceCodeReviewEvent {
    type: "assistant_text_delta";
    messageId: string;
    agentName?: string;
    delta: string;
}

export interface WorkspaceCodeReviewTurn {
    turnId: string;
    message: string;
    reply?: string;
    sentContext?: { annotations: number; attachments: number; suggestions: number };
}

export interface WorkspaceCodeReviewDisplay {
    interactionId: string;
    documentRevision: string;
    rawPatch: string;
    gitRef: string;
    planName: string;
    planTitle: string;
    planContent?: string;
    sourceReadable: boolean;
    reviewStatus?: WorkspaceCodeReviewStatus;
    conversationEvents: WorkspaceCodeReviewEvent[];
    conversationTurns?: WorkspaceCodeReviewTurn[];
    agentLabel: string;
    targetBranch?: string;
}

export interface WorkspaceCodeReviewFileContent {
    oldContent: string | null;
    newContent: string | null;
    filepath: string;
    contents: string | null;
    codeFile: boolean;
}

export interface WorkspaceCodeReviewDefinitions {
    definitions: {
        kind: "definition" | "reference";
        confidence: "likely" | "possible";
        filePath: string;
        line: number;
        column: number;
        snippet: string;
    }[];
}

export interface WorkspaceCodeReviewResults {
    read: WorkspaceCodeReviewDisplay | { status: "pending" };
    readFile: WorkspaceCodeReviewFileContent | WorkspaceCodeReviewDefinitions;
    readImage: { mimeType: string; base64: string; headers: Record<string, string> };
    decide: { status: "accepted" | "unknown" };
    resolveDecision: { status: "accepted" | "unknown" };
}

export const CODE_REVIEW_IMAGE_LIMIT = 5 * 1024 * 1024;
export const CODE_REVIEW_TEXT_LIMIT = 256 * 1024;
const codeReviewContextKeys = ["connectionId", "projectId", "canonicalRoot"];
const codeReviewAddressKeys = ["context", "sessionId", "operationId", "interactionId"];
const codeReviewSourceKeys = ["documentRevision", "path", "side"];
const codeReviewRequestKeys = {
    read: ["afterRequestId"],
    readFile: [...codeReviewSourceKeys, "oldPath", "definition", "language"],
    readImage: codeReviewSourceKeys,
    decide: ["requestId", "documentRevision", "kind", "message", "annotations", "editSuggestions", "images"],
    resolveDecision: ["requestId"],
} satisfies Record<WorkspaceCodeReviewOperation, readonly string[]>;

function codeReviewExact(value: WorkspaceJson | undefined, keys: readonly string[]): value is WorkspaceJsonRecord {
    return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}

function codeReviewText(value: WorkspaceJson | undefined, bytes: number, empty = false): value is string {
    return typeof value === "string" && (empty || !!value.trim()) && !value.includes("\0") &&
        value.length <= bytes && new TextEncoder().encode(value).byteLength <= bytes;
}

export function validCodeReviewRequest(operation: WorkspaceCodeReviewOperation, value: WorkspaceJson | undefined): boolean {
    if (!codeReviewExact(value, [...codeReviewAddressKeys, ...codeReviewRequestKeys[operation]]) ||
        !codeReviewExact(value.context, codeReviewContextKeys) ||
        !codeReviewText(value.context.connectionId, 128) || !codeReviewText(value.context.projectId, 128) ||
        !codeReviewText(value.context.canonicalRoot, 1024) ||
        ![value.sessionId, value.operationId, value.interactionId].every((id) => codeReviewText(id, 128))) return false;
    if (operation === "read") return value.afterRequestId === undefined || codeReviewText(value.afterRequestId, 128);
    if (operation === "decide" || operation === "resolveDecision") {
        if (!codeReviewText(value.requestId, 128)) return false;
        if (operation === "resolveDecision") return true;
    }
    if (typeof value.documentRevision !== "string" || !/^[0-9a-f]{64}$/.test(value.documentRevision)) return false;
    if (operation !== "decide") return codeReviewText(value.path, 1024) &&
        (value.side === "old" || value.side === "new" || (operation === "readFile" && value.side === undefined)) &&
        (value.oldPath === undefined || codeReviewText(value.oldPath, 1024)) &&
        (value.definition === undefined || codeReviewText(value.definition, 128)) &&
        (value.language === undefined || codeReviewText(value.language, 128));
    if (value.kind !== "approved" && value.kind !== "feedback" && value.kind !== "conversationTurn") return false;
    if (value.message !== undefined && !codeReviewText(value.message, CODE_REVIEW_TEXT_LIMIT, true)) return false;
    const utf8 = new TextEncoder();
    let textBytes = typeof value.message === "string" ? utf8.encode(value.message).byteLength : 0;
    const imageCount = Array.isArray(value.images) ? value.images.length : 0;
    for (const notes of [value.annotations, value.editSuggestions]) {
        if (notes === undefined) continue;
        if (!Array.isArray(notes) || notes.length > 2000) return false;
        for (const note of notes) {
            if (!codeReviewExact(note, ["file", "line", "endLine", "side", "text", "originalCode", "suggestedCode", "imageIndexes"]) ||
                !codeReviewText(note.text, CODE_REVIEW_TEXT_LIMIT, true) ||
                (note.file !== undefined && !codeReviewText(note.file, 1024)) ||
                (note.line !== undefined && (typeof note.line !== "number" || !Number.isSafeInteger(note.line) || note.line < 1)) ||
                (note.endLine !== undefined && (typeof note.line !== "number" || typeof note.endLine !== "number" ||
                    !Number.isSafeInteger(note.endLine) || note.endLine < note.line)) ||
                (note.side !== undefined && note.side !== "old" && note.side !== "new") ||
                (note.imageIndexes !== undefined && (!Array.isArray(note.imageIndexes) || note.imageIndexes.length > imageCount ||
                    !note.imageIndexes.every((index) => typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && index < imageCount)))) return false;
            for (const text of [note.text, note.originalCode, note.suggestedCode]) {
                if (text === undefined) continue;
                if (!codeReviewText(text, CODE_REVIEW_TEXT_LIMIT, true)) return false;
                textBytes += utf8.encode(text).byteLength;
            }
            if (textBytes > CODE_REVIEW_TEXT_LIMIT) return false;
        }
    }
    return value.images === undefined || (Array.isArray(value.images) && value.images.length <= 10 && value.images.every((image) => {
        if (!codeReviewExact(image, ["name", "mimeType", "base64"]) || !codeReviewText(image.name, 1024) ||
            typeof image.mimeType !== "string" || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.mimeType) ||
            typeof image.base64 !== "string") return false;
        const length = image.base64.length;
        const padding = image.base64.endsWith("==") ? 2 : image.base64.endsWith("=") ? 1 : 0;
        return length > 0 && length % 4 === 0 && length * 3 / 4 - padding <= CODE_REVIEW_IMAGE_LIMIT &&
            /^[A-Za-z0-9+/]+={0,2}$/.test(image.base64);
    }));
}
