export type HostDeliveryMode = "publication" | "in_place" | "user_verified";
/** Typed process-independent waits. Outcomes are claims; the engine checks them. */
import type { ReviewCompleteParams, ReviewOutcomeDetails } from "@runwield/tools";
import type { WorkRecord } from "@runwield/plan-store";
import type { InheritedReviewChange, projectGit, ReviewTrees } from "@runwield/projects";
import { canonicalJson } from "@runwield/resources/canonical-json";
import type { ReviewDiffScope, ReviewDiffSpan, ReviewInspection } from "./review-inspection.ts";
import type { ValidationOperationalFailure } from "./validation-operational-errors.ts";
import type {
    PendingHostDecision,
    PendingHostRecorder,
    PendingHostRepair,
    SettledHostOutcome,
    ValidationCheckpoint,
    ValidationCheckpointPhase,
    ValidationDecisionIdentity,
    ValidationHostIdentity,
    ValidationHostReportReceipt,
    ValidationRepairIdentity,
    ValidationRecoveryResult,
} from "./validation-checkpoint.ts";
import type { ReviewLedger } from "./review-ledger.ts";
import type { WorkRecordResult } from "./work-record-recording.ts";

import type { ExecutionSetupInteraction } from "./execution-setup.ts";
import type {
    ActiveExecutionWorkflow,
    TriageMeta,
    ValidationPosition,
    ValidationProgressRecord,
    ValidationWorkflowState,
} from "./state.ts";
import type { ValidationInteractionType } from "./validation-policy.ts";

export const VALIDATION_OWNER_RESUME_REQUIRED = "owner_resume_required";

export type ValidationReviewerIdentity = ValidationHostIdentity & {
    semanticRound: number;
    reviewMode: "discovery" | "verify";
    correctionCount: number;
    retryCount?: number;
    diffHash: string;
};
/** Describes the review, repair, decision, or recording work validation needs from the host. */
export type ValidationHostRequest =
    | {
          kind: "reviewer";
          identity: ValidationReviewerIdentity;
          prompt: string;
          cwd: string;
          reviewMode: "discovery" | "verify";
          requiredScope: ReviewDiffScope;
          fullDiff: string;
          repairDiff: string;
          inherited: InheritedReviewChange[];
      }
    | PendingHostRepair
    | PendingHostDecision
    | PendingHostRecorder;
/** The Workflow's selected action after an Epic child finishes. */
export interface EpicContinuationResolution {
    kind: "none" | "blocked" | "plan" | "readiness_execute" | "execute";
    completedPlanName: string;
    parentPlanName?: string;
    childPlanName?: string;
    childStatus?: string;
    childSummary?: string;
    childAttrs?: TriageMeta;
    reason?: string;
}

/** The completed child and the Project where its Epic can continue. */
export interface EpicContinuation {
    completedPlanName: string;
    completedPlanId?: string;
    projectRoot: string;
    resolution?: EpicContinuationResolution;
}

/** The result of a Workflow validation run, including any work the host can continue. */
export type WorkflowValidationResult = {
    kind: "verified" | "paused" | "failed" | "validation_repair_handoff" | "host_request";
    hostRequest?: ValidationHostRequest;
    preservedFiles?: string[];
    workRecord?: WorkRecord;
    planName: string;
    projectRoot: string;
    classification?: string;
    completionMode?: HostDeliveryMode;
    reason?: string;
    epicContinuation?: EpicContinuation;
    validationRepairHandoff?: ValidationRepairHandoff;
    recovery?: ValidationRecoveryResult;
    retainTaskCompletionClaim?: true;
    /** Set only after a completed check, accepted tool call, or explicit user decision. */
    continueValidation?: true;
};

/** Pairs a host response with the request identity that validation must check before continuing. */
export type ValidationHostResume =
    | {
          kind: "reviewer";
          identity: ValidationReviewerIdentity;
          outcome: ReviewCompleteParams | null;
          coverage: ReviewDiffSpan[];
          failure?: ValidationOperationalFailure;
      }
    | { kind: "decision"; identity: ValidationDecisionIdentity; answer: ValidationInteractionResponse }
    | { kind: "task_completed"; identity: ValidationRepairIdentity; report: string }
    | { kind: "recorder"; identity: ValidationHostIdentity; sections: string };

/** The user answer and the identity displayed with the interaction. */
export type HostValidationAnswer = Extract<ValidationHostResume, { kind: "decision" }>;

/** Evidence returned by a host turn for the corresponding saved request. */
export type HostValidationReport = Exclude<ValidationHostResume, HostValidationAnswer>;

/** Hash host evidence independently of JSON object key order. */
export async function hostResponseDigest(json: string): Promise<string> {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(json)));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Identify the exact reviewer or Recorder report without duplicating its content in the checkpoint. */
export async function hostReportReceipt(
    report: Exclude<HostValidationReport, { kind: "task_completed" }>,
): Promise<ValidationHostReportReceipt> {
    const evidence = report.kind === "reviewer" ? [report.outcome, report.coverage, report.failure] : report.sections;
    const [request, reportHash] = await Promise.all([
        hostResponseDigest(JSON.stringify([report.kind, report.identity])),
        hostResponseDigest(JSON.stringify(evidence)),
    ]);
    return { request, reportHash };
}

export interface HostValidationOptions {
    signal?: AbortSignal;
    /** Allow a current response to restart validation if its candidate changed. */
    submittingResponse?: boolean;
    /** The carrier saved this response before a previous process lost its acknowledgement. */
    recover?: boolean;
}
/** Confirmed delivery and the Work Record linked to it. */
export interface VerifiedHostValidationResult {
    kind: "verified";
    planName: string;
    completionMode?: HostDeliveryMode;
    workRecord?: WorkRecord;
    warning?: string;
}

/** Reports the next host request or the outcome of this validation turn. */
export type HostTurnValidationResult =
    { kind: "host_request"; request: ValidationHostRequest } | VerifiedHostValidationResult | SettledHostOutcome;

export function hostValidationPause(
    kind: SettledHostOutcome["kind"],
    reason?: string,
    recovery?: ValidationRecoveryResult,
): SettledHostOutcome {
    return { kind, reason: reason || "Validation paused.", recovery };
}

/** Drives host validation for one recorded execution attempt. */
export interface HostValidationAttempt {
    /** Continue from the saved checkpoint until the next host request or outcome. */
    advanceHostValidation(options?: HostValidationOptions): Promise<HostTurnValidationResult>;
    /** Check and apply a report to the corresponding host request. */
    continueHostValidation(
        report: HostValidationReport,
        options?: HostValidationOptions,
    ): Promise<HostTurnValidationResult>;
    /** Check and apply the user answer for the displayed interaction. */
    answerInteraction(answer: HostValidationAnswer, options?: HostValidationOptions): Promise<HostTurnValidationResult>;
    /** Check reviewer evidence before claiming external work. The acceptance path checks it again. */
    preflightHostValidation(response: ValidationHostResume, options?: HostValidationOptions): Promise<void>;
    /** Read the current repair diff for the matching pending request. */
    readHostRepairDiff(identity: ValidationRepairIdentity): Promise<string>;
}
export type ValidationHostTurn = { resume?: ValidationHostResume; consumed?: boolean; signal?: AbortSignal };

/** Inputs to a validation phase after the host and saved Plan have been selected. */
export interface ValidationPhaseInput<
    Metadata extends ValidationInteractionRequestMetadata = ValidationInteractionRequestMetadata,
> {
    planName: string;
    planContent: string;
    triageMeta: TriageMeta;
    session: ValidationSessionPort<Metadata>;
    git: typeof projectGit;
    localCI: ValidationLocalCIPort;
    hostTurn?: ValidationHostTurn;
    executionContext?: ValidationWorkflowState;
    /** Durable phase claimed by the validation supervisor. */
    continuationPhase?: ValidationCheckpointPhase;
    /** Durable attempt record claimed by the validation supervisor. */
    validationCheckpoint?: ValidationCheckpoint;
}

/** Check that both host requests carry the same identity fields and values. */
export function sameHostIdentity(
    left: ValidationHostIdentity | ValidationReviewerIdentity | ValidationDecisionIdentity | ValidationRepairIdentity,
    right: ValidationHostIdentity | ValidationReviewerIdentity | ValidationDecisionIdentity | ValidationRepairIdentity,
): boolean {
    const canonical = (value: typeof left) =>
        JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
    return canonical(left) === canonical(right);
}

/** A typed suspension, not an operational error. Only the shared attempt owner settles it. */
export class ValidationHostWait extends Error {
    constructor(readonly request: ValidationHostRequest) {
        super("Validation is waiting for the host.");
    }
}
export class ValidationHostRejected extends Error {
    constructor(message = "The supplied outcome does not match the current validation request.") {
        super(message);
    }
}

/** Host shutdown leaves the canonical validation checkpoint resumable. */
export class ValidationHostShutdown extends Error {
    constructor() {
        super("The validation host stopped.");
    }
}

/** Stop before starting another validation effect after host shutdown. */
export function assertHostValidationLive(signal?: AbortSignal): void {
    if (signal?.aborted) throw new ValidationHostShutdown();
}

/** The accepted verdict supplied to validation by a review host. */
export type ValidationReviewOutcome = Omit<ReviewOutcomeDetails, "integrationNotes"> &
    Partial<Pick<ReviewOutcomeDetails, "integrationNotes">>;

export type ReviewFeedbackImage = { base64: string; mimeType: string };

/** Prompt evidence for a repair requested by Semantic Review or Code Review. */
export type ReviewFeedbackRepairPacket = {
    diffText: string;
    findingsSection: string;
    repairKind: "semantic" | "human_feedback";
    reason: string;
    images?: ReviewFeedbackImage[];
    activeWorkflow?: Partial<ValidationWorkflowState>;
};

/** A repair that needs a saved successor in its interactive Session. */
export type ValidationRepairHandoff = {
    repairGeneration: string;
    cwd: string;
} & (
    { kind: "semantic_repair"; diffText: string } | { kind: "validation_repair"; step: "repair" | "publication_repair" }
);

/**
 * Outcome of a completion-gated active Agent repair turn.
 *
 * A repair Agent that hits a blocker stops in plain text instead of calling
 * `task_completed`, so `blockerText` carries that closing text. Without it the
 * pause would tell the user only that the turn ended, not what stopped it.
 */
interface RepairCompletionClaim {
    settle(): void;
    release(): void;
}

export type AgentTurnOutcome = {
    completed: boolean;
    report: string;
    blockerText?: string;
    completionClaim?: RepairCompletionClaim;
};

/** What the engine asks for when it dispatches an independent completion-gated repair turn. */
export type IndependentRepairTurnRequest = {
    kind: "validation" | "publication";
    agentName: string;
    userRequest: string;
    cwd: string;
    repairGeneration?: string;
};

/** Run or recover an accepted repair turn in the current Session segment. */
export interface SavedRepairTurnRequest {
    userRequest: string;
    cwd: string;
    repairGeneration: string;
    dispatched?: boolean;
    prepareDispatch?(): Promise<void>;
    recordDispatch?(): Promise<void>;
}

/** Which reviewer prompt runs: a Plan's discovery or verification round, or the Epic integration gate. */
export type ReviewerRoundMode = "discovery" | "verify" | "integration" | "integration_verify";

/** Diff data and observed reads for one round. The inspection also identifies its Session context. */
export type ValidationReviewData = {
    fullDiff: string;
    repairDiff: string;
    inherited?: InheritedReviewChange[];
    /** A repair can make no changes and still supply a valid empty repair scope. */
    hasRepairScope?: boolean;
    requiredScope: ReviewDiffScope;
    inspection: ReviewInspection;
};

/** Manual QA artifact destination. The adapter owns the recording tool. */
export type ValidationManualQaData = {
    projectRoot: string;
    epicPlanName: string;
    childPlanName: string;
    childHeading: string;
};

/** Isolated Agent requests carry data, never executable tools or session handles. */
export type IsolatedAgentSessionRequest =
    | {
          kind: "reviewer";
          agentName: string;
          userRequest: string;
          cwd: string;
          reviewerMode: ReviewerRoundMode;
          /** Review round within the durable validation generation. */
          round?: number;
          review: ValidationReviewData;
          ledger: ReviewLedger;
          /** Identity reused for retries of one unfinished review. */
          controllerRequestId?: string;
      }
    | {
          kind: "feedback_engineer";
          /** Plain-text replies keep the review open when the candidate is unchanged. */
          conversationTurn?: boolean;
          agentName: string;
          userRequest: string;
          cwd: string;
          images?: ReviewFeedbackImage[];
          review: ValidationReviewData;
      }
    | {
          kind: "manual_qa";
          agentName: string;
          userRequest: string;
          cwd: string;
          manualQa: ValidationManualQaData;
      };

/**
 * Typed outcome of an isolated Agent session.
 *
 * The host inspects its Agent results and returns the review, repair, or QA outcome.
 */
export type IsolatedAgentSessionOutcome =
    | {
          kind: "reviewer";
          outcome: "completed";
          reviewOutcome: ValidationReviewOutcome | null;
          usedDiffTool: boolean;
          trustedOpaqueMcpReview: boolean;
      }
    | {
          kind: "feedback_engineer";
          outcome: "completed";
          taskReport: AgentTurnOutcome;
      }
    | {
          kind: "manual_qa";
          outcome: "recorded" | "already_present" | "missing_tool_call" | "rejected";
          relativePath?: string;
          warning?: string;
      }
    | {
          kind: "reviewer";
          outcome: "operational_failure";
          failure: ValidationOperationalFailure;
      }
    | {
          kind: "feedback_engineer";
          outcome: "operational_failure";
          failure: ValidationOperationalFailure;
      }
    | {
          kind: "manual_qa";
          outcome: "operational_failure";
          failure: ValidationOperationalFailure;
      };

/** Time and Plan facts captured by Workflow for the Session to check. */
export interface WorkflowOutcomeScope {
    ts: string;
    planName?: string;
    planId?: string;
}

/** Attribution from the managed Session and its committed transcript evidence. */
export type WorkflowOutcomeAttribution =
    | { managedSessionId: string; segmentId: string; planId?: string }
    | { managedSessionId: string; segmentId?: never; planId?: never };

/** Native host operation used to attribute content-free workflow metrics. */
export interface WorkflowOutcomeSession {
    resolveWorkflowOutcomeAttribution(scope: WorkflowOutcomeScope): WorkflowOutcomeAttribution | undefined;
}

/** Checkout and checkpoint facts required to save a host wait. */
export interface ValidationCheckpointContext {
    planName: string;
    validationCheckpoint?: ValidationCheckpoint;
    session: {
        readonly cwd: string;
        getActiveWorkflow(): Pick<ValidationWorkflowState, "executionCwd"> | null;
    };
}

/** Request metadata used to identify a replayable validation decision. */
export interface ValidationInteractionRequestMetadata {
    presentation?: "code_review_offer";
    planName?: string;
    planContent?: string;
    planTitle?: string;
    executionCwd?: string;
    diffText?: string;
    sourceTrees?: ReviewTrees;
    targetBranch?: string;
    targetBaseRef?: string;
    initialTargetCommit?: string;
}

type ValidationInteractionOption = { label: string; value: string; description?: string };

/** The decision data read by validation. Hosts can add live presentation metadata when composing the port. */
export type ValidationInteractionRequest<
    Metadata extends ValidationInteractionRequestMetadata = ValidationInteractionRequestMetadata,
> = {
    id?: string;
    title?: string;
    message?: string;
    prompt?: string;
    _meta?: Metadata;
    type: ValidationInteractionType;
    options?: ValidationInteractionOption[];
    allowEmpty?: boolean;
    defaultValue?: string;
};

/** Review attachments may carry image bytes or a reference to the saved image. */
type ReviewFeedbackAttachment = ReviewFeedbackImage | { path: string; name: string };

/** Validation reads these decision fields from a live Code Review answer. */
export interface ValidationInteractionResponseMetadata {
    approved?: boolean;
    canceled?: boolean;
    exit?: boolean;
    conversationTurn?: boolean;
    feedback?: string;
    annotations?: readonly CodeReviewAnnotation[];
    images?: readonly ReviewFeedbackAttachment[];
}

/** The fields validation uses to render or record a Code Review comment. */
export interface CodeReviewAnnotation {
    file?: string;
    line?: number;
    text?: string;
    body?: string;
}

export interface ValidationInteractionResponse {
    outcome: string;
    message?: string;
    value?: string;
    canceled?: boolean;
    _meta?: ValidationInteractionResponseMetadata;
}

/** Post-verification handoffs the engine requests once a Plan is verified. */
export type PostVerificationHandoffParams = {
    pendingPublication?: boolean;
    recordOnly?: boolean;
    planId?: string;
    planName: string;
    planContent: string;
    projectRoot: string;
};

export type ValidationCheck = { coverage: "full"; fallbackReason?: string } | { coverage: "affected"; tests: number };

/** Local CI result shape the engine consumes. */
export type ValidationLocalCIResult =
    | {
          kind: "completed";
          exitCode: number;
          check: ValidationCheck;
          output: string;
          timedOut?: boolean;
          logPath?: string;
          runStartedAt?: number;
      }
    | { kind: "skipped" }
    | { kind: "canceled"; output: string }
    | { kind: "operational_failure"; failure: ValidationOperationalFailure; output: string };

/** The checkout where validation runs the project's CI command. */
export interface ValidationLocalCIOptions {
    cwd: string;
    affectedSince?: string;
    scenarioTests?: string[];
    onCommandStart?(command: string, check: ValidationCheck): void | Promise<void>;
    afterCommandSaved?(): Promise<void>;
}

/** Execute the CI command and report its outcome. */
export interface ValidationLocalCIPort<Options extends ValidationLocalCIOptions = ValidationLocalCIOptions> {
    run(args: Options): Promise<ValidationLocalCIResult>;
}

/** Host presentation and managed Session evidence for checkout execution preparation. */
export interface ExecutionPreparationHost {
    readonly cwd: string;
    readonly setupInteraction: ExecutionSetupInteraction;
    assertLive(): void;
    getActiveWorkflow(): ActiveExecutionWorkflow | null;
    setActiveWorkflow(workflow: ActiveExecutionWorkflow): void;
    setWorkflowContext(details: { planName: string; triageMeta: TriageMeta }): void;
    recordPlanAssociation(details: {
        planId: string;
        planName: string;
        purpose: "execution";
        reviewOperationId?: string;
        reviewAttemptId?: string;
    }): void;
    emitStatus(message: string, level: "info" | "warning"): void;
    requestInteraction(request: ExecutionPreparationDecision): Promise<ValidationInteractionResponse>;
}

interface ExecutionPreparationDecision {
    type: "select";
    prompt: string;
    options: { value: string; label: string }[];
}

/** Severity of status published by validation. */
export type ValidationStatusLevel = "info" | "success" | "warning" | "error";

export interface ValidationStatusOptions {
    messageId?: string;
    /** The corresponding interaction can show this message instead of the transcript. */
    interactionPresentation?: "code_review";
}

/**
 * Host operations used while driving a validation run. The interactive adapter
 * binds these to a Session, and the process host advances through saved requests.
 */
export type ValidationSessionPort<
    Metadata extends ValidationInteractionRequestMetadata = ValidationInteractionRequestMetadata,
> = {
    /** Refuse new effects after the active operation can no longer save its results. */
    assertLive(): void;
    /** The session's working directory. */
    readonly cwd: string;
    readonly operationStopSignal?: AbortSignal;
    readonly setupInteraction?: ExecutionSetupInteraction;
    readonly metricsSession?: WorkflowOutcomeSession | null;
    /** The active attempt’s working validation state. */
    getActiveWorkflow(): ValidationWorkflowState | null;
    setActiveWorkflow(workflow: ValidationWorkflowState): void;
    /** Release the selected Agent before RunWield-owned publication work. */
    releaseActiveAgent(): void;
    /** Remember the validation phase when status cannot describe the pending repair. */
    rememberPosition(planName: string, position: ValidationPosition): void;
    /** Clear legacy process-local display state after a terminal result. */
    clearPosition(planName: string): void;
    /** Progress panel + status lines. */
    getCurrentProgress(): ValidationProgressRecord | undefined;
    setCurrentProgress(progress: ValidationProgressRecord): void;
    emitStatus(
        message: string,
        level: ValidationStatusLevel,
        progress?: ValidationProgressRecord,
        options?: ValidationStatusOptions,
    ): void;
    emitAssistantMessage(
        agentName: string,
        text: string,
        options?: {
            messageKind?: "assistant" | "workflow" | "review_result";
            workflowMessage?: string;
            approved?: boolean;
        },
    ): void;
    /** Ask the user for a validation decision. */
    requestInteraction(request: ValidationInteractionRequest<Metadata>): Promise<ValidationInteractionResponse>;
    /** Escape-cancel registration for retry waits and other active validation work. */
    registerActiveInteraction(id: string, abortController: AbortController): void;
    unregisterActiveInteraction(id: string): void;
    /** Completion-gated validation repair in a fresh Agent session. */
    runIndependentRepairTurn(request: IndependentRepairTurnRequest): Promise<AgentTurnOutcome>;
    /** Stable identity for a Session that can roll to a persisted repair segment. */
    readonly segmentSessionId?: string;
    /** Whether the matching saved repair segment contains an accepted prompt. */
    hasSavedRepairDispatch?(repairGeneration: string): boolean;
    /** Return null until the Session has opened the matching repair segment. */
    runSavedRepairTurn?(request: SavedRepairTurnRequest): Promise<AgentTurnOutcome | null>;
    restoreExecutionAgentAfterRepair?(): Promise<void>;
    /** Continue the most recent focused repair session with its existing context. */
    continueLastRepairTurn(userRequest: string): Promise<AgentTurnOutcome | null>;
    /** Isolated Agent sessions: Semantic Reviewer and Reviewer-Feedback Engineer. */
    runIsolatedAgentSession<K extends IsolatedAgentSessionRequest["kind"]>(
        request: Extract<IsolatedAgentSessionRequest, { kind: K }>,
    ): Promise<Extract<IsolatedAgentSessionOutcome, { kind: K }>>;
    /** Resolve an Agent’s display name for the current Project. */
    getAgentDisplayName(agentName: string, projectRoot: string): string;
    /** Terminal publication handoff back to the primary checkout. */
    handoffVerifiedPublication(projectRoot: string): Promise<void>;
    /** Carry out handoffs once verification reaches the delivery stage. */
    runPostVerificationHandoffs(params: PostVerificationHandoffParams): Promise<WorkRecordResult | void>;
};
