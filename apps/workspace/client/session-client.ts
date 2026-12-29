/** Serializable, host-independent Session operations. No transport or storage authority lives here. */
export interface SessionBinding {
    connectionId: string;
    project: string;
    sessionId: string;
}

export interface SessionQuestionChoice {
    value: string;
    label: string;
    description?: string;
}

export interface SessionClientQuestion {
    requestId: string;
    interactionId: string;
    prompt: string;
    mode: "text" | "select" | "approval";
    required: boolean;
    placeholder: string;
    defaultValue?: string;
    choices: SessionQuestionChoice[];
    allowOther: boolean;
    otherOptionValue?: string;
}

export interface SessionQuestionFields {
    action: "accept" | "decline" | "cancel";
    answer?: string;
    otherAnswer?: string;
}

export interface SessionQuestionAnswer extends SessionQuestionFields {
    requestId: string;
}

export interface SessionClientItem {
    id: string;
    kind: "user" | "assistant" | "thinking" | "tool" | "system";
    text: string;
    title?: string;
    images?: import("@runwield/session-runtime/session-input-contract").SessionImageTransfer[];
    status?: "in_progress" | "completed" | "failed";
}

/** Lightweight navigation evidence. Does not contain transcripts or nested views. */
export interface SessionBindingSummary {
    sessionId: string;
    durableSessionId: string;
    projectId: string;
    project: string;
    phase: SessionClientView["phase"];
    hasQuestion: boolean;
}

export interface SessionClientView {
    connectionId: string;
    project: string;
    connection: "connecting" | "ready" | "incompatible" | "disconnected";
    phase: "empty" | "loading" | "idle" | "streaming" | "awaiting_answer" | "canceling" | "interrupted";
    sessionId: string;
    durableSessionId: string;
    title?: string;
    items: SessionClientItem[];
    question: SessionClientQuestion | null;
    error: string;
    /** Main recovery evidence remains visible until a deliberate continuation. */
    recoveryNotice?: string;
    draftNotice?: string;
    generation?: number | null;
    archivedAt?: string | null;
    configuration?: import("@runwield/acp/workspace-contract").WorkspaceConfiguration;
    queued?: SessionQueuedDraft[];
    operationId?: string;
    codeReview?: import("./code-review-client.ts").CodeReviewReference;
    codeReviewAvailable?: boolean;
    planReview?: import("./plan-client.ts").PlanReviewAddress;
    bindings?: SessionBindingSummary[];
    /** Canonical live evidence, separate from unsent client drafts. */
    sessionInfo?: import("@runwield/acp/workspace-contract").WorkspaceJsonRecord | null;
    pendingConfiguration?: import("@runwield/acp/workspace-contract").WorkspaceJsonRecord | null;
    coreQueuedMessages?: import("@runwield/acp/workspace-contract").WorkspaceJsonRecord[];
}

export interface WorkspaceSessionClient {
    create(): Promise<void>;
    load(sessionId: string): Promise<void>;
    send(binding: SessionBinding, text: string): Promise<void>;
    answer(binding: SessionBinding, response: SessionQuestionAnswer): Promise<void>;
    cancel(binding: SessionBinding): Promise<void>;
    close(binding: SessionBinding): Promise<void>;
    observe(listener: (view: SessionClientView) => void): () => void;
}

export interface SessionQueuedDraft {
    /** Restored intent must wait for a deliberate Send with its saved request ID. */
    restored?: boolean;
    requestId: string;
    text: string;
    images: import("@runwield/session-runtime/session-input-contract").SessionImageTransfer[];
}
/** Optional full-workbench capability. The queue is unsent client intent, not accepted Core work. */
export interface WorkspaceSavedSessionClient extends WorkspaceSessionClient {
    stageConfiguration(
        binding: SessionBinding,
        selection: import("@runwield/acp/workspace-contract").WorkspaceConfigurationSelection,
    ): Promise<void>;
    sessionOptions(
        context: import("@runwield/acp/workspace-contract").WorkspaceProjectContext,
    ): Promise<import("@runwield/acp/workspace-contract").WorkspaceOptionsResult>;
    readProject(
        request: import("@runwield/acp/workspace-contract").WorkspaceProjectRequest,
    ): Promise<import("@runwield/acp/workspace-contract").WorkspaceOpenProjectResult>;
    listSessions(
        request: import("@runwield/acp/workspace-contract").WorkspaceSessionListRequest,
    ): Promise<import("@runwield/acp/workspace-contract").WorkspaceSessionListResult>;
    history(
        request: import("@runwield/acp/workspace-contract").WorkspaceHistoryRequest,
    ): Promise<import("@runwield/acp/workspace-contract").WorkspaceHistoryResult>;
    snapshot(
        request: import("@runwield/acp/workspace-contract").WorkspaceSnapshotRequest,
    ): Promise<import("@runwield/acp/workspace-contract").WorkspaceSnapshotResult>;
    command(
        binding: SessionBinding,
        text: string,
    ): Promise<import("@runwield/session-runtime/session-input-contract").SessionCommandResult>;
    configure(request: import("@runwield/acp/workspace-contract").WorkspaceConfigureRequest): Promise<void>;
    unarchive(request: import("@runwield/acp/workspace-contract").WorkspaceUnarchiveRequest): Promise<void>;
    archive(
        request: import("@runwield/acp/workspace-contract").WorkspaceSessionRequest,
        confirmed?: boolean,
    ): Promise<void>;
    sendImages(
        binding: SessionBinding,
        text: string,
        images: import("@runwield/session-runtime/session-input-contract").SessionImageTransfer[],
        requestId?: string,
        expectedGeneration?: number,
    ): Promise<void>;
    queue(binding: SessionBinding, draft: SessionQueuedDraft): void;
    removeQueued(binding: SessionBinding, requestId: string): void;
}
