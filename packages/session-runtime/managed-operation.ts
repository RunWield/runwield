import type { AgentSession, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type {
    LastPlanReviewReference,
    PlanReviewImages,
    RegisterSessionArtifactOptions,
    SessionArtifactReference,
} from "@runwield/session-runtime/persistence";
import type { ImageAttachment } from "./events.ts";
import type { ManifestPlanAssociation, PlanAssociation } from "./plan-association.ts";
import type { TutorialContext } from "./tutorial-context-session.ts";

type ManagedTurnStarted = (context: { turnId: string }) => void | (() => void);

export type ManagedOperationName =
    | "prompt"
    | "rename"
    | "switch_agent"
    | "set_model"
    | "set_thinking_level"
    | "reload"
    | "compact"
    | "local_shell"
    | "submit_user_turn"
    | "initialize"
    | "workflow_operation";

export type ManagedOperationDescriptor = {
    name: ManagedOperationName;
    options?: {
        expectedGeneration?: number | null;
        initialRequest?: string;
        generatedTaskId?: string;
        initialImages?: ImageAttachment[];
        initialTutorialContext?: TutorialContext;
        turnId?: string;
        agentName?: string;
        toolNames?: string[];
        customTools?: ToolDefinition[];
        includeEditFallback?: boolean;
        onTurnStarted?: ManagedTurnStarted;
        emitBusyEvents?: boolean;
    };
    /** Command selection depends on the generation observed before the writer lease. */
    pinRemoteGeneration?: boolean;
    hydrate?: boolean;
    activateAgent?: boolean;
    emitPromptEvents?: boolean;
};

export type ManagedOperationInternalFacade = {
    readonly capability: ManagedOperationCapability;
    getRootSessionManager(): SessionManager | null;
    getRootAgentSession(): AgentSession | null;
};

export type ManagedOperationResult<T> =
    | {
          ok: true;
          value: T;
      }
    | {
          ok: false;
          error: "refresh_required" | "reconcile_required" | "managed_operation_in_progress";
      };

export type ManagedOperationCapability = {
    readonly runtimeSessionId: string;
    readonly runwieldSessionId: string;
    readonly operationId: string;
    readonly settled: boolean;
    readonly signal?: AbortSignal;
    registerArtifact(options: RegisterSessionArtifactOptions): SessionArtifactReference;
    recordLastPlanReview?(
        review: Pick<
            LastPlanReviewReference,
            | "planId"
            | "planName"
            | "planningAgentName"
            | "submission"
            | "handledOperationId"
            | "workspaceSubmission"
            | "approvalImages"
        >,
    ): LastPlanReviewReference;
    getLastPlanReview?(): LastPlanReviewReference | null;
    readPlanReviewImages?(source: PlanReviewImages): Promise<ImageAttachment[]>;
    stagePlanAssociation?(entry: PlanAssociation): ManifestPlanAssociation;
    getCurrentSegmentKind?(): string;
    cancel?(): void;
    assertLive(): void;
    settle(): void;
};
