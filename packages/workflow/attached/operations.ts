import type { WorkRecord, WritePlan, PlanSettings, PlanCleanupReceipt } from "@runwield/plan-store";
import type {
    ValidationCheckpointPhase,
    ValidationCheckpointState,
    ValidationRecoveryResult,
} from "../validation-checkpoint.ts";
import type { ValidationInteractionResponse } from "../host-contract.ts";

/**
 * @module @runwield/workflow/attached-operations
 * The bounded operation contract between an External Agent Host carrier and the
 * Attached Workflow Coordinator: input envelopes, results, limits, and strict parsing.
 *
 * Carriers pass raw JSON. Everything a host sends is checked here before the
 * coordinator reads or writes a record, so the CLI and MCP carriers hold no rules.
 */

import { toolRegistry, type TriageOutcome, type TriageOutcomeInput } from "@runwield/tools";
import type { ActiveExecutionWorkflow } from "../state.ts";

const { routingIntents, complexities, workKinds } = toolRegistry.get("triage_report");
const { engineerMessageDescription, implementationReportMinLength, normalizeReport } =
    toolRegistry.get("task_completed");

export interface CompatibilityAssessment {
    status:
        | "unsupported_host"
        | "compatible"
        | "untested_newer"
        | "version_not_reported"
        | "incompatible_adapter"
        | "unsupported_host_version";
    matrixVersion: number;
    message: string;
}

export type CodexRoleDispatch = {
    host: "codex";
    role: AttachedHostRole;
} & ({ status: "ready"; model: string; thinkingLevel: string } | { status: "invalid"; diagnostics: string[] });

export type AntigravityRoleDispatch = {
    host: "antigravity";
    role: AttachedHostRole;
} & ({ status: "ready"; model: string } | { status: "invalid"; diagnostics: string[] });

export type AttachedRoleDispatch = CodexRoleDispatch | AntigravityRoleDispatch;

export type AttachedJsonValue = string | number | boolean | null | AttachedJsonValue[] | AttachedJsonObject;
export type AttachedJsonObject = { [key: string]: AttachedJsonValue };

/** Lifecycle operations keep their Core tool names; `activate`, `status`, and `start_execution` have no Core tool equivalent. */
export type AttachedOperationName =
    | "activate"
    | "open_sequence_review"
    | "get_role_instructions"
    | "triage_report"
    | "status"
    | "write_plan"
    | "start_planning"
    | "start_execution"
    | "task_completed"
    | "start_validation"
    | "review_diff"
    | "review_complete"
    | "review_reply"
    | "validation_decision"
    | "work_record_completed"
    | AttachedReadOperationName;

export type AttachedReadOperationName =
    "get_instructions" | "get_artifact" | "get_pending_chat" | "read_plan" | "work_record_read" | "work_record_search";
export type AttachedLifecycleOperationName = Exclude<
    AttachedOperationName,
    AttachedReadOperationName | "get_role_instructions"
>;

export type AttachedConversationalRole = "ideator" | "guide";
export const ATTACHED_CONVERSATION_CONTRACT_VERSION = "runwield.attached.conversation/1";

export interface AttachedRoleReadEnvelope {
    role: AttachedConversationalRole;
    evidence: HostEvidence;
}

/** Stateless success is distinct from a lifecycle result, which always has a workflow. */
export type AttachedRoleReadResult =
    | {
          ok: true;
          operation: "get_role_instructions";
          instructions: AttachedRoleInstructions;
          compatibility: CompatibilityAssessment;
          workflow?: never;
          reviewReply?: never;
      }
    | Extract<AttachedOperationResult, { ok: false }>;

export interface AttachedActionReadEnvelope extends StatusEnvelope {
    evidence: HostEvidence;
    actionId: string;
    content:
        | "instructions"
        | "chat"
        | "prompt"
        | "execution_report"
        | "repair_report"
        | "read_plan"
        | "work_record_read"
        | "work_record_search";
    resource?: string;
    recordId?: string;
    query?: string;
    documentRevision?: string;
    offsetBytes?: number;
    maxBytes?: number;
}

/** Version of the Triage role and outcome contract the host receives with a Triage action. */
export const ATTACHED_TRIAGE_CONTRACT_VERSION = "runwield.attached.triage/1";
/** Version of the Planner role and `read_plan` and `write_plan` contract the host receives with a planning action. */
export const ATTACHED_PLANNER_CONTRACT_VERSION = "runwield.attached.planner/2";

export const ATTACHED_IMPLEMENTER_CONTRACT_VERSION = "runwield.attached.implementation/1";

export const MAX_ATTACHED_INPUT_BYTES = 64 * 1024;
const MAX_REQUEST_TEXT_LENGTH = 32 * 1024;
const MAX_SUMMARY_LENGTH = 4 * 1024;
const MAX_SHORT_TEXT_LENGTH = 200;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TRANSCRIPT_FIELD_PATTERN = /^(transcript|messages|conversation|history|turns|chat|log)s?$/i;
const PATH_FIELD_PATTERN = /(path|paths|dir|directory|cwd|root|file|files|worktree)$/i;

export type AttachedRejectionCode =
    | "home_unavailable"
    | "invalid_input"
    | "payload_too_large"
    | "unknown_field"
    | "transcript_field"
    | "path_field"
    | "invalid_outcome"
    | "workflow_not_found"
    | "project_moved"
    | "action_superseded"
    | "revision_conflict"
    | "workflow_busy"
    | "incompatible_adapter"
    | "unsupported_host"
    | "unsupported_host_version";

export interface AttachedRejection {
    code: AttachedRejectionCode;
    message: string;
    field?: string;
}

/** What the host and its adapter report about themselves. Core adds its own version. */
export interface HostEvidence {
    host: string;
    hostVersion: string;
    adapterVersion: string;
    adapterContract: number;
}

export interface RecordedEvidence extends HostEvidence {
    compatibility?: CompatibilityAssessment;
    coreVersion: string;
}

export interface AttachedOperationEnvelope<Payload> {
    projectRoot: string;
    operationId: string;
    evidence: HostEvidence;
    payload: Payload;
}

export interface ActivatePayload {
    requestText: string;
    hostRequestId: string;
    existingPlan?: ExistingPlanningPlan;
}

/** User-selected identity; filesystem authority is always resolved by Core. */
export interface ExistingPlanningPlan extends AttachedPlanReference {
    targetBranch?: string;
}

export interface StartPlanningPayload {
    actionId: string;
    existingPlan?: ExistingPlanningPlan;
}
export type StartPlanningEnvelope = WorkflowOperationEnvelope<StartPlanningPayload>;

export interface TriageReportPayload {
    actionId: string;
    outcome: TriageOutcomeInput;
}

export interface WritePlanSubmission extends Pick<WritePlan, "name" | "body" | "expectedHash" | "settings"> {
    actionId: string;
    mode?: "review";
}

export type WritePlanPayload =
    WritePlanSubmission | (NonNullable<ReturnType<typeof prepareCleanup>> & { actionId: string });

export interface StartExecutionPayload {
    actionId?: string;
    consent?: "proceed" | "decline";
}
export interface TaskCompletedPayload {
    actionId: string;
    message: string;
}
/** Durable execution authority returned by shared preparation, plus the issued Plan revision. */
export interface AttachedExecution extends ActiveExecutionWorkflow {
    actionId: string;
    planRevision: string;
    planBodyRevision: string;
}
export interface AttachedPendingConsent {
    actionId: string;
    kind: "non_git_in_place";
    disclosure: string;
}
export type StartExecutionEnvelope = WorkflowOperationEnvelope<StartExecutionPayload>;
export type TaskCompletedEnvelope = WorkflowOperationEnvelope<TaskCompletedPayload>;

export type ActivateEnvelope = AttachedOperationEnvelope<ActivatePayload>;

export interface OpenSequenceReviewPayload {
    planId: string;
}
export type OpenSequenceReviewEnvelope = AttachedOperationEnvelope<OpenSequenceReviewPayload>;

/** An operation on an existing workflow, checked against its saved revision. */
export interface WorkflowOperationEnvelope<Payload> extends AttachedOperationEnvelope<Payload> {
    workflowId: string;
    expectedRevision: number;
}

export type TriageReportEnvelope = WorkflowOperationEnvelope<TriageReportPayload>;
export type WritePlanEnvelope = WorkflowOperationEnvelope<WritePlanPayload>;

export interface StatusEnvelope {
    evidence?: HostEvidence;
    projectRoot: string;
    workflowId?: string;
    inspectOnly?: boolean;
}

export type AttachedWorkflowState =
    | "triaging"
    | "awaiting_planning"
    | "awaiting_review"
    | "plan_ready"
    | "awaiting_consent"
    | "implementing"
    | "implemented"
    | "validating"
    | "reviewed"
    | "closed";

export interface AttachedReviewOutcome {
    kind: "feedback" | "approved" | "canceled";
    feedback?: string;
    imagePaths?: string[];
    approvalAction?: string;
    executionBlocker?: string;
}

export interface AttachedChatTurn {
    turnId: string;
    message: string;
    selections: AttachedJsonValue[];
    reply?: string;
}

/** Temporary text, owned only by an open review round. */
export interface AttachedReviewChat {
    revision: number;
    turns: AttachedChatTurn[];
}

export interface AttachedChatReply {
    turnId: string;
    text: string;
}

export interface ReviewReplyPayload {
    turnId: string;
    text: string;
    change?: { summary: string };
}
export type ReviewReplyEnvelope = WorkflowOperationEnvelope<ReviewReplyPayload>;

/** The durable identity and accepted outcome of the current browser review round. */
export interface AttachedReviewRound {
    chat?: AttachedReviewChat;
    round: number;
    actionId: string;
    planRevision: string;
    controllerRevision: number;
    /** Canonical revision after this round's approval and readiness, not its review basis. */
    approvalControllerRevision?: number;
    waitingReason: "user_decision";
    status: "pending" | "applied" | "revising";
    outcome?: AttachedReviewOutcome;
}

/** The RunWield roles a host plays in Attached Mode. */
export const ATTACHED_HOST_ROLES = [
    "router",
    "ideator",
    "guide",
    "planner",
    "engineer",
    "frontend-engineer",
    "reviewer",
    "reviewer-feedback-engineer",
    "recorder",
] as const;
export type AttachedHostRole = (typeof ATTACHED_HOST_ROLES)[number];

export interface PendingHostAction {
    actionId: string;
    role: AttachedHostRole;
    contractVersion: string;
    note?: string;
    feedback?: string;
    imagePaths?: string[];
}

export interface AttachedPlanningAction extends PendingHostAction {
    kind: "plan";
    projectSetup: string[];
    planningRequired: boolean;
    planningCwd?: string;
    planPath?: string;
    planName?: string;
    planId?: string;
}

export interface AttachedValidationProgress {
    phase: ValidationCheckpointPhase;
    checkpointState: ValidationCheckpointState;
    updatedAt: string;
}

export type AttachedNextAction = (
    | ({ kind: "triage" } & PendingHostAction)
    | AttachedPlanningAction
    | { kind: "role_handoff"; role: AttachedConversationalRole }
    | { kind: "review"; round: number; planName: string; chat?: AttachedChatTurn }
    | { kind: "plan_ready"; planName: string; guidance: string }
    | { kind: "plan_saved"; planName: string; guidance: string }
    | { kind: "consent"; actionId: string; consentKind: "non_git_in_place"; disclosure: string }
    | ({
          kind: "implementation";
          planName: string;
          planPath: string;
          planRevision?: string;
          documentAccess?: string;
          executionCwd: string;
          executionMode: string;
          worktreeBranch?: string;
          disclosure: string;
      } & PendingHostAction)
    | { kind: "implemented"; planName: string; guidance: string }
    | {
          kind: "validation";
          actionId: string;
          request: import("@runwield/workflow/host-contract").ValidationHostRequest;
      }
    | {
          kind: "validation_running";
          operationId?: string;
          operation?: AttachedOperationName;
          startedAt?: string;
          progress?: AttachedValidationProgress;
          guidance: string;
      }
    | {
          kind: "validation_recovery";
          guidance: string;
          retryWith?: "status";
          resultKind?: "paused" | "failed";
          recovery?: ValidationRecoveryResult;
      }
    | {
          kind: "code_review";
          chat?: AttachedChatTurn;
          actionId: string;
          request: Extract<import("@runwield/workflow/host-contract").ValidationHostRequest, { kind: "decision" }>;
      }
    | {
          kind: "recorder";
          actionId: string;
          request: Extract<import("@runwield/workflow/host-contract").ValidationHostRequest, { kind: "recorder" }>;
      }
    | {
          kind: "delivered";
          planName: string;
          guidance: string;
          completionMode?: import("@runwield/workflow/host-contract").HostDeliveryMode;
          workRecord?: WorkRecord;
      }
    | {
          kind: "return_to_host";
          reason: "unsupported_in_preview" | "plan_advanced_in_core" | "sequence_review_finished";
          message?: string;
      }
) & { dispatch?: AttachedRoleDispatch };

/** The Plan a workflow submitted. The workflow references the Plan; it does not own it. */
export interface AttachedPlanReference {
    planId: string;
    planName: string;
}

export interface AttachedSequenceView {
    parent: AttachedPlanReference;
    nextChild?: AttachedPlanReference;
}

/** Effective instructions for a pending action or stateless conversational entry. Never saved. */
export interface AttachedRoleInstructions {
    role: AttachedHostRole;
    contractVersion: string;
    text: string;
    dispatch?: AttachedRoleDispatch;
}

export type AttachedWorkflowClosure =
    | { reason: "role_handoff"; routingIntent: "IDEATION" | "INQUIRY"; role: AttachedConversationalRole }
    | { reason: "unsupported_in_preview"; routingIntent: string }
    | { reason: "sequence_review_finished"; message: string }
    | { reason: "plan_advanced_in_core"; message: string }
    | {
          reason: "delivered";
          completionMode?: import("@runwield/workflow/host-contract").HostDeliveryMode;
          workRecord?: WorkRecord;
          warning?: string;
      };

export interface ProjectMovedRecovery {
    case: "project_moved";
    recordedProjectRoot: string;
    currentProjectRoot: string;
}

export interface AttachedWorkflowView {
    workflowId: string;
    /** Activation host; projected from the record, including for legacy operation replays. */
    originHost?: string;
    /** Bounded preview of the explicitly activated request, never host conversation history. */
    requestSummary?: string;
    revision: number;
    state: AttachedWorkflowState;
    nextAction: AttachedNextAction;
    triageOutcome: TriageOutcome | null;
    plan: AttachedPlanReference | null;
    sequence?: AttachedSequenceView;
    review: AttachedReviewRound | null;
    execution: AttachedExecution | null;
    pendingConsent: AttachedPendingConsent | null;
    closure: AttachedWorkflowClosure | null;
    recovery: ProjectMovedRecovery | null;
}

export type AttachedOperationResult =
    | {
          ok: true;
          /** Transient browser delivery only; never retained in an operation receipt. */
          reviewReply?: AttachedChatReply;
          cleanup?: PlanCleanupReceipt;
          compatibility?: CompatibilityAssessment;
          operation: AttachedOperationName | "plan_written"; // Stored acceptance receipts.
          workflow: AttachedWorkflowView;
          instructions?: AttachedRoleInstructions;
          diff?: import("@runwield/workflow/review").ReviewDiffRead;
      }
    | {
          ok: false;
          operation: AttachedOperationName;
          rejection: AttachedRejection;
          workflow?: AttachedWorkflowView;
          instructions?: AttachedRoleInstructions;
          diff?: import("@runwield/workflow/review").ReviewDiffRead;
      };

export type ParsedInput<Envelope> = { ok: true; envelope: Envelope } | { ok: false; rejection: AttachedRejection };

class InputRejection extends Error {
    constructor(readonly rejection: AttachedRejection) {
        super(rejection.message);
    }
}

function reject(code: AttachedRejectionCode, field: string, message: string): never {
    throw new InputRejection({ code, field, message });
}

function rejectUnknownField(field: string): never {
    const key = field.split(".").at(-1) || field;
    if (TRANSCRIPT_FIELD_PATTERN.test(key)) {
        reject(
            "transcript_field",
            field,
            `${field} looks like host conversation content, which RunWield never stores.`,
        );
    }
    if (PATH_FIELD_PATTERN.test(key)) {
        reject("path_field", field, `${field} names a filesystem location; RunWield resolves paths itself.`);
    }
    reject("unknown_field", field, `${field} is not part of this operation.`);
}

function readObject(value: AttachedJsonValue | undefined, field: string, keys: readonly string[]): AttachedJsonObject {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        reject("invalid_input", field, `${field} must be a JSON object.`);
    }
    for (const key of Object.keys(value)) {
        if (!keys.includes(key)) rejectUnknownField(field ? `${field}.${key}` : key);
    }
    return value;
}

function readText(object: AttachedJsonObject, key: string, field: string, maxLength: number): string {
    const value = object[key];
    if (typeof value !== "string" || !value.trim()) {
        reject("invalid_input", field, `${field} must be a non-empty string.`);
    }
    if (value.length > maxLength) reject("payload_too_large", field, `${field} exceeds ${maxLength} characters.`);
    return value;
}

function readOptionalText(object: AttachedJsonObject, key: string, field: string, maxLength: number) {
    return object[key] === undefined ? undefined : readText(object, key, field, maxLength);
}

function readIdentifier(object: AttachedJsonObject, key: string, field: string): string {
    const value = readText(object, key, field, MAX_SHORT_TEXT_LENGTH);
    if (/[/\\]/.test(value) || value.startsWith(".") || value.includes("..")) {
        reject("path_field", field, `${field} must be an identifier, not a path.`);
    }
    if (!IDENTIFIER_PATTERN.test(value)) {
        reject("invalid_input", field, `${field} must be 1-128 letters, digits, '.', '_', ':', or '-'.`);
    }
    return value;
}

function readRevision(object: AttachedJsonObject, key: string): number {
    const value = object[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        reject("invalid_input", key, `${key} must be a positive integer.`);
    }
    return value;
}

function readEvidence(object: AttachedJsonObject): HostEvidence {
    const evidence = readObject(object.evidence, "evidence", [
        "host",
        "hostVersion",
        "adapterVersion",
        "adapterContract",
    ]);
    const adapterContract = evidence.adapterContract;
    if (typeof adapterContract !== "number" || !Number.isSafeInteger(adapterContract) || adapterContract < 0) {
        reject("invalid_input", "evidence.adapterContract", "evidence.adapterContract must be a non-negative integer.");
    }
    return {
        adapterContract,
        host: readIdentifier(evidence, "host", "evidence.host"),
        hostVersion: readText(evidence, "hostVersion", "evidence.hostVersion", MAX_SHORT_TEXT_LENGTH),
        adapterVersion: readText(evidence, "adapterVersion", "evidence.adapterVersion", MAX_SHORT_TEXT_LENGTH),
    };
}

function readOutcome(value: AttachedJsonValue | undefined): TriageOutcomeInput {
    const field = "payload.outcome";
    const outcome = readObject(value, field, ["routingIntent", "complexity", "summary", "workKind", "sessionName"]);
    return {
        routingIntent: readText(outcome, "routingIntent", `${field}.routingIntent`, MAX_SHORT_TEXT_LENGTH),
        complexity: readText(outcome, "complexity", `${field}.complexity`, MAX_SHORT_TEXT_LENGTH),
        summary: readText(outcome, "summary", `${field}.summary`, MAX_SUMMARY_LENGTH),
        workKind: readOptionalText(outcome, "workKind", `${field}.workKind`, MAX_SHORT_TEXT_LENGTH),
        sessionName: readOptionalText(outcome, "sessionName", `${field}.sessionName`, MAX_SHORT_TEXT_LENGTH),
    };
}

function parse<Envelope>(input: AttachedJsonValue | undefined, read: () => Envelope): ParsedInput<Envelope> {
    if (input === undefined) {
        return { ok: false, rejection: { code: "invalid_input", message: "Input must be one JSON object." } };
    }
    if (new TextEncoder().encode(JSON.stringify(input)).length > MAX_ATTACHED_INPUT_BYTES) {
        return {
            ok: false,
            rejection: { code: "payload_too_large", message: `Input exceeds ${MAX_ATTACHED_INPUT_BYTES} bytes.` },
        };
    }
    try {
        return { ok: true, envelope: read() };
    } catch (error) {
        if (error instanceof InputRejection) return { ok: false, rejection: error.rejection };
        throw error;
    }
}

/** Conversational entry accepts no workflow identity or conversation content. */
export function parseAttachedRoleReadInput(input: AttachedJsonValue | undefined) {
    return parse(input, (): AttachedRoleReadEnvelope => {
        const value = readObject(input, "", ["role", "evidence"]);
        const role = readText(value, "role", "role", MAX_SHORT_TEXT_LENGTH);
        if (role !== "ideator" && role !== "guide") reject("invalid_input", "role", "Use ideator or guide.");
        return { role, evidence: readEvidence(value) };
    });
}

/** Parse evidence once at the common boundary before dispatching any evidence-carrying operation. */
export function parseHostEvidence(input: AttachedJsonValue | undefined) {
    return parse(input, () =>
        readEvidence(readObject(input, "", ["operationId", "workflowId", "expectedRevision", "evidence", "payload"])),
    );
}

export function parseActivateInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): ActivateEnvelope => {
        const object = readObject(input, "", ["operationId", "evidence", "payload"]);
        const payload = readObject(object.payload, "payload", ["requestText", "hostRequestId", "existingPlan"]);
        return {
            projectRoot,
            operationId: readIdentifier(object, "operationId", "operationId"),
            evidence: readEvidence(object),
            payload: {
                requestText: readText(payload, "requestText", "payload.requestText", MAX_REQUEST_TEXT_LENGTH),
                hostRequestId: readIdentifier(payload, "hostRequestId", "payload.hostRequestId"),
                existingPlan: readExistingPlanningPlan(payload.existingPlan),
            },
        };
    });
}

export function parseOpenSequenceReviewInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): OpenSequenceReviewEnvelope => {
        const object = readObject(input, "", ["operationId", "evidence", "payload"]);
        const payload = readObject(object.payload, "payload", ["planId"]);
        return {
            projectRoot,
            operationId: readIdentifier(object, "operationId", "operationId"),
            evidence: readEvidence(object),
            payload: { planId: readIdentifier(payload, "planId", "payload.planId") },
        };
    });
}

function readExistingPlanningPlan(value: AttachedJsonValue | undefined): ExistingPlanningPlan | undefined {
    if (value === undefined) return undefined;
    const plan = readObject(value, "payload.existingPlan", ["planName", "planId", "targetBranch"]);
    return {
        planName: readText(plan, "planName", "payload.existingPlan.planName", MAX_SHORT_TEXT_LENGTH),
        planId: readIdentifier(plan, "planId", "payload.existingPlan.planId"),
        targetBranch: readOptionalText(
            plan,
            "targetBranch",
            "payload.existingPlan.targetBranch",
            MAX_SHORT_TEXT_LENGTH,
        ),
    };
}

export function parseStartPlanningInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): StartPlanningEnvelope =>
        readWorkflowEnvelope(projectRoot, input, ["actionId", "existingPlan"], (payload) => ({
            actionId: readIdentifier(payload, "actionId", "payload.actionId"),
            existingPlan: readExistingPlanningPlan(payload.existingPlan),
        })),
    );
}

function readWorkflowEnvelope<Payload>(
    projectRoot: string,
    input: AttachedJsonValue | undefined,
    payloadKeys: readonly string[],
    readPayload: (payload: AttachedJsonObject) => Payload,
): WorkflowOperationEnvelope<Payload> {
    const object = readObject(input, "", ["operationId", "workflowId", "expectedRevision", "evidence", "payload"]);
    const payload = readObject(object.payload, "payload", payloadKeys);
    return {
        projectRoot,
        operationId: readIdentifier(object, "operationId", "operationId"),
        workflowId: readIdentifier(object, "workflowId", "workflowId"),
        expectedRevision: readRevision(object, "expectedRevision"),
        evidence: readEvidence(object),
        payload: readPayload(payload),
    };
}

export function parseTriageReportInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): TriageReportEnvelope =>
        readWorkflowEnvelope(projectRoot, input, ["actionId", "outcome"], (payload) => ({
            actionId: readIdentifier(payload, "actionId", "payload.actionId"),
            outcome: readOutcome(payload.outcome),
        })),
    );
}

const { executionAgents, collaborationModes, cleanupModes, cleanupIdPattern, userVerificationNote, prepareCleanup } =
    toolRegistry.get("write_plan");
const writePlanSettingValues: Record<string, readonly string[]> = {
    workKind: workKinds,
    complexity: complexities,
    executionAgent: executionAgents,
    collaborationRecommendation: collaborationModes,
};
const attachedPlanSettingsProperties: AttachedJsonObject = {
    summary: { type: "string" },
    targetBranch: { type: "string" },
    affectedPaths: { type: "array", items: { type: "string" } },
    tickets: {
        type: "array",
        items: {
            type: "object",
            required: ["url"],
            additionalProperties: false,
            properties: { url: { type: "string", minLength: 1 } },
        },
    },
    ...Object.fromEntries(
        Object.entries(writePlanSettingValues).map(([key, values]) => [key, { type: "string", enum: [...values, ""] }]),
    ),
};
const planHashPattern = "^[a-f0-9]{64}$";
const planHash = new RegExp(planHashPattern);
const attachedPlanWriteProperties: AttachedJsonObject = {
    mode: { type: "string", enum: ["review", ...cleanupModes] },
    id: { type: "string", pattern: cleanupIdPattern, description: "Stable Plan ID. Use only for cleanup modes." },
    userVerificationNote: { type: "string", ...userVerificationNote },
    name: { type: "string", minLength: 1, maxLength: MAX_SHORT_TEXT_LENGTH },
    body: { type: "string", minLength: 1 },
    expectedHash: { type: "string", pattern: planHashPattern },
    settings: { type: "object", additionalProperties: false, properties: attachedPlanSettingsProperties },
};

function readPlanSettings(value: AttachedJsonValue | undefined): PlanSettings | undefined {
    if (value === undefined) return undefined;
    const field = "payload.settings";
    const input = readObject(value, field, Object.keys(attachedPlanSettingsProperties));
    const settings: PlanSettings = {};
    for (const [key, value] of Object.entries(input)) {
        const path = `${field}.${key}`;
        if (key === "affectedPaths") {
            if (!Array.isArray(value)) reject("invalid_input", path, "affectedPaths must be an array of strings.");
            settings.affectedPaths = value.map((item) => {
                if (typeof item !== "string")
                    reject("invalid_input", path, "affectedPaths must be an array of strings.");
                return item;
            });
        } else if (key === "tickets") {
            if (!Array.isArray(value)) reject("invalid_input", path, "tickets must be an array of URL references.");
            settings.tickets = value.map((item) => ({
                url: readText(readObject(item, path, ["url"]), "url", `${path}.url`, MAX_SUMMARY_LENGTH),
            }));
        } else {
            if (typeof value !== "string") reject("invalid_input", path, `${path} must be a string.`);
            const choices = writePlanSettingValues[key];
            if (value && choices && !choices.some((choice) => choice === value))
                reject("invalid_input", path, `${path} must be one of ${choices.join(", ")}.`);
            settings[key] = value;
        }
    }
    return settings;
}

export function parseWritePlanInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    const keys = ["actionId", ...Object.keys(attachedPlanWriteProperties)];
    return parse(input, (): WritePlanEnvelope =>
        readWorkflowEnvelope(projectRoot, input, keys, (payload) => {
            const { actionId: _actionId, ...fields } = payload;
            const actionId = readIdentifier(payload, "actionId", "payload.actionId");
            try {
                const cleanup = prepareCleanup(fields);
                if (cleanup) return { actionId, ...cleanup };
            } catch (error) {
                reject("invalid_input", "payload", error instanceof Error ? error.message : String(error));
            }
            if (fields.id !== undefined) rejectUnknownField("payload.id");
            const { mode, expectedHash } = fields;
            if (mode !== undefined && mode !== "review")
                reject("invalid_input", "payload.mode", 'Use a cleanup mode, "review", or omit mode.');
            if (expectedHash !== undefined && (typeof expectedHash !== "string" || !planHash.test(expectedHash)))
                reject("invalid_input", "payload.expectedHash", "Copy the exact Plan revision from read_plan.");
            return {
                actionId,
                mode,
                name: readOptionalText(payload, "name", "payload.name", MAX_SHORT_TEXT_LENGTH),
                body: readOptionalText(payload, "body", "payload.body", MAX_ATTACHED_INPUT_BYTES),
                expectedHash,
                settings: readPlanSettings(payload.settings),
            };
        }),
    );
}

export function parseStartExecutionInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): StartExecutionEnvelope =>
        readWorkflowEnvelope(projectRoot, input, ["actionId", "consent"], (payload) => {
            if (payload.consent === undefined && payload.actionId === undefined) return {};
            if (payload.consent !== "proceed" && payload.consent !== "decline") {
                reject("invalid_input", "payload.consent", "Consent must be proceed or decline.");
            }
            return { actionId: readIdentifier(payload, "actionId", "payload.actionId"), consent: payload.consent };
        }),
    );
}

export function parseTaskCompletedInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): TaskCompletedEnvelope =>
        readWorkflowEnvelope(projectRoot, input, ["actionId", "message"], (payload) => {
            if (typeof payload.message !== "string" || payload.message.length < implementationReportMinLength) {
                reject("invalid_input", "payload.message", "task_completed.message must be a non-empty string.");
            }
            return {
                actionId: readIdentifier(payload, "actionId", "payload.actionId"),
                message: normalizeReport(payload.message),
            };
        }),
    );
}

export function parseReviewReplyInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): ReviewReplyEnvelope =>
        readWorkflowEnvelope(projectRoot, input, ["turnId", "text", "change"], (payload) => {
            const change =
                payload.change === undefined ? undefined : readObject(payload.change, "payload.change", ["summary"]);
            return {
                turnId: readIdentifier(payload, "turnId", "payload.turnId"),
                text: readText(payload, "text", "payload.text", MAX_REQUEST_TEXT_LENGTH),
                ...(change && {
                    change: { summary: readText(change, "summary", "payload.change.summary", MAX_SUMMARY_LENGTH) },
                }),
            };
        }),
    );
}

export function parseStatusInput(projectRoot: string, input: AttachedJsonValue | undefined) {
    return parse(input, (): StatusEnvelope => {
        const object = readObject(input, "", ["workflowId", "evidence", "inspectOnly"]);
        if (object.inspectOnly !== undefined && typeof object.inspectOnly !== "boolean") {
            reject("invalid_input", "inspectOnly", "inspectOnly must be a boolean.");
        }
        return {
            projectRoot,
            ...(object.workflowId !== undefined && { workflowId: readIdentifier(object, "workflowId", "workflowId") }),
            ...(object.evidence !== undefined && { evidence: readEvidence(object) }),
            ...(typeof object.inspectOnly === "boolean" && { inspectOnly: object.inspectOnly }),
        };
    });
}

/** Read operations share one strict, evidence-carrying envelope across carriers. */
export function parseAttachedActionReadInput(
    name: AttachedReadOperationName,
    projectRoot: string,
    input: AttachedJsonValue | undefined,
) {
    const parsed = parse(input, (): AttachedActionReadEnvelope => {
        const keys = [
            "evidence",
            "workflowId",
            "actionId",
            ...(name === "get_artifact" ? ["artifact", "offsetBytes", "maxBytes"] : []),
            ...(["read_plan", "work_record_read", "work_record_search"].includes(name)
                ? ["offsetBytes", "maxBytes", "documentRevision"]
                : []),
            ...(name === "read_plan" ? ["resource"] : []),
            ...(name === "work_record_read" ? ["recordId"] : []),
            ...(name === "work_record_search" ? ["query"] : []),
        ];
        const object = readObject(input, "", keys);
        let content: AttachedActionReadEnvelope["content"] = name === "get_instructions" ? "instructions" : "chat";
        if (name === "get_artifact") {
            const artifact = object.artifact;
            if (artifact !== "prompt" && artifact !== "execution_report" && artifact !== "repair_report") {
                reject("invalid_input", "artifact", "Use prompt, execution_report, or repair_report.");
            }
            content = artifact;
        }
        if (name === "read_plan" || name === "work_record_read" || name === "work_record_search") {
            content = name;
            if (
                object.resource !== undefined &&
                (typeof object.resource !== "string" ||
                    !["body.md", "context.md", "validation.md", "manual-qa.md", "integration-report.md"].includes(
                        object.resource,
                    ))
            )
                reject("invalid_input", "resource", "Use a named Plan document.");
            if (name === "work_record_read") readIdentifier(object, "recordId", "recordId");
            if (
                name === "work_record_search" &&
                (typeof object.query !== "string" || !object.query.trim() || object.query.length > 4096)
            )
                reject("invalid_input", "query", "Supply a search query of 1 to 4096 characters.");
            if (
                object.documentRevision !== undefined &&
                (typeof object.documentRevision !== "string" || !/^[a-f0-9]{64}$/.test(object.documentRevision))
            )
                reject("invalid_input", "documentRevision", "Use the returned documentRevision.");
            if (
                typeof object.offsetBytes === "number" &&
                object.offsetBytes > 0 &&
                object.documentRevision === undefined
            )
                reject("invalid_input", "documentRevision", "Continuing a document requires its documentRevision.");
        }
        for (const key of ["offsetBytes", "maxBytes"]) {
            const value = object[key];
            if (
                value !== undefined &&
                (typeof value !== "number" ||
                    !Number.isSafeInteger(value) ||
                    value < (key === "maxBytes" ? 4 : 0) ||
                    (key === "maxBytes" && value > 65536))
            ) {
                reject("invalid_input", key, "Use offsetBytes >= 0 and maxBytes between 4 and 65536.");
            }
        }
        return {
            projectRoot,
            workflowId: readIdentifier(object, "workflowId", "workflowId"),
            actionId: readIdentifier(object, "actionId", "actionId"),
            content,
            ...(typeof object.resource === "string" && { resource: object.resource }),
            ...(typeof object.recordId === "string" && { recordId: object.recordId }),
            ...(typeof object.query === "string" && { query: object.query }),
            ...(typeof object.documentRevision === "string" && { documentRevision: object.documentRevision }),
            evidence: readEvidence(object),
            ...(typeof object.offsetBytes === "number" && { offsetBytes: object.offsetBytes }),
            ...(typeof object.maxBytes === "number" && { maxBytes: object.maxBytes }),
        };
    });
    return parsed.ok ? parsed : { ...parsed, rejection: { ...parsed.rejection, code: "invalid_input" as const } };
}

export function isAttachedReadOperation(name: AttachedOperationName): name is AttachedReadOperationName {
    return (
        name === "get_instructions" ||
        name === "get_artifact" ||
        name === "get_pending_chat" ||
        name === "read_plan" ||
        name === "work_record_read" ||
        name === "work_record_search"
    );
}

const IDENTIFIER_SCHEMA = { type: "string", pattern: IDENTIFIER_PATTERN.source };
const EVIDENCE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["host", "hostVersion", "adapterVersion", "adapterContract"],
    properties: {
        host: { ...IDENTIFIER_SCHEMA, description: "External Agent Host identifier, for example claude-code." },
        hostVersion: { type: "string" },
        adapterVersion: { type: "string" },
        adapterContract: { type: "integer", minimum: 0 },
    },
};

export interface AttachedInputSchema extends AttachedJsonObject {
    type: "object";
    required: string[];
    properties: AttachedJsonObject;
}

function workflowOperationSchema(
    payloadRequired: string[],
    payloadProperties: AttachedJsonObject,
): AttachedInputSchema {
    return {
        type: "object",
        additionalProperties: false,
        required: ["operationId", "workflowId", "expectedRevision", "evidence", "payload"],
        properties: {
            operationId: IDENTIFIER_SCHEMA,
            workflowId: IDENTIFIER_SCHEMA,
            expectedRevision: { type: "integer", minimum: 1 },
            evidence: EVIDENCE_SCHEMA,
            payload: {
                type: "object",
                additionalProperties: false,
                required: payloadRequired,
                properties: payloadProperties,
            },
        },
    };
}

export interface AttachedOperationDescriptor {
    name: AttachedOperationName;
    description: string;
    inputSchema: AttachedInputSchema;
}

/** Host-facing descriptions and JSON Schemas. `parse*Input` above stays the authority. */
const EXISTING_PLANNING_PLAN_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["planName", "planId"],
    properties: {
        planName: {
            type: "string",
            maxLength: MAX_SHORT_TEXT_LENGTH,
            description: "Name of the saved Plan selected by ID.",
        },
        planId: IDENTIFIER_SCHEMA,
        targetBranch: { type: "string", maxLength: MAX_SHORT_TEXT_LENGTH },
    },
};

export const ATTACHED_OPERATIONS: AttachedOperationDescriptor[] = [
    {
        name: "get_role_instructions",
        description:
            "Read current Ideator or Guide instructions without starting or resuming a workflow. The host owns the conversation.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["role", "evidence"],
            properties: { role: { type: "string", enum: ["ideator", "guide"] }, evidence: EVIDENCE_SCHEMA },
        },
    },
    {
        name: "start_planning",
        description:
            "Prepare the pending Planner action through Core before dispatch or edits. For an existing Plan, supply its name and Plan ID (also when continuing an older unbound workflow). Core binds it and prepares its authoritative directory. Retries reuse preparation; passive reads never prepare.",
        inputSchema: workflowOperationSchema(["actionId"], {
            actionId: IDENTIFIER_SCHEMA,
            existingPlan: EXISTING_PLANNING_PLAN_SCHEMA,
        }),
    },
    {
        name: "activate",
        description:
            "Start one Attached Workflow for one explicitly activated user request. Returns the workflow, revision 1, and the pending Triage action.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["operationId", "evidence", "payload"],
            properties: {
                operationId: { ...IDENTIFIER_SCHEMA, description: "Unique per operation; a retry reuses it." },
                evidence: EVIDENCE_SCHEMA,
                payload: {
                    type: "object",
                    additionalProperties: false,
                    required: ["requestText", "hostRequestId"],
                    properties: {
                        requestText: { type: "string", maxLength: MAX_REQUEST_TEXT_LENGTH },
                        hostRequestId: IDENTIFIER_SCHEMA,
                        existingPlan: EXISTING_PLANNING_PLAN_SCHEMA,
                    },
                },
            },
        },
    },
    {
        name: "open_sequence_review",
        description:
            "Open one grouped browser review for an explicitly selected saved Sequence. Use its parent Plan ID. Retry with the same operationId. This does not start execution.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["operationId", "evidence", "payload"],
            properties: {
                operationId: IDENTIFIER_SCHEMA,
                evidence: EVIDENCE_SCHEMA,
                payload: {
                    type: "object",
                    additionalProperties: false,
                    required: ["planId"],
                    properties: { planId: IDENTIFIER_SCHEMA },
                },
            },
        },
    },
    {
        name: "triage_report",
        description:
            "Report the Triage outcome for the pending Router action. Repeating an accepted operationId returns the saved result.",
        inputSchema: workflowOperationSchema(["actionId", "outcome"], {
            actionId: IDENTIFIER_SCHEMA,
            outcome: {
                type: "object",
                additionalProperties: false,
                required: ["routingIntent", "complexity", "summary"],
                properties: {
                    routingIntent: {
                        type: "string",
                        enum: [...routingIntents],
                    },
                    complexity: { type: "string", enum: [...complexities] },
                    summary: { type: "string", maxLength: MAX_SUMMARY_LENGTH },
                    workKind: { type: "string", enum: [...workKinds] },
                    sessionName: { type: "string", maxLength: MAX_SHORT_TEXT_LENGTH },
                },
            },
        }),
    },
    {
        name: "review_reply",
        description:
            "Answer the oldest pending review chat turn. Questions leave the round open. For a change, supply a short change summary, never a quote of the user's message. A Plan change hands back the Planner; a code change requests repair and re-verification.",
        inputSchema: workflowOperationSchema(["turnId", "text"], {
            turnId: IDENTIFIER_SCHEMA,
            text: { type: "string", minLength: 1, maxLength: MAX_REQUEST_TEXT_LENGTH },
            change: {
                type: "object",
                additionalProperties: false,
                required: ["summary"],
                properties: { summary: { type: "string", minLength: 1, maxLength: MAX_SUMMARY_LENGTH } },
            },
        }),
    },
    {
        name: "status",
        description:
            "Read workflow state and recovery. Use inspectOnly to show the saved workflow before continuing it, without reconciliation, validation, publication, or review hosting. Omit workflowId to select the most recent open workflow.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: [],
            properties: { workflowId: IDENTIFIER_SCHEMA, evidence: EVIDENCE_SCHEMA, inspectOnly: { type: "boolean" } },
        },
    },
    {
        name: "write_plan",
        description:
            "Save a draft for the pending Planner action. The workflow selects the Plan. Create with name and full Markdown body, including verification. " +
            "For replacement bodies, pass read_plan's planRevision as expectedHash. Use mode: review to open review after any changes, or to review the linked Plan unchanged. " +
            "For cleanup only, pass the stable Plan id and mode: delete for an obsolete draft with no children, dependents or unpublished work; archive for a non-draft; or verify_and_archive after the user explicitly confirms verification and gives their userVerificationNote. Do not send edit fields with cleanup. " +
            "Repeating an accepted operationId returns the saved result.",
        inputSchema: workflowOperationSchema(["actionId"], {
            actionId: IDENTIFIER_SCHEMA,
            ...attachedPlanWriteProperties,
        }),
    },
    {
        name: "start_execution",
        description:
            "Start the approved ready Plan through Core preparation. For a consent action, ask the user and resubmit actionId and consent: proceed or decline. Use status to restore an implementing handoff.",
        inputSchema: workflowOperationSchema([], {
            actionId: IDENTIFIER_SCHEMA,
            consent: { type: "string", enum: ["proceed", "decline"] },
        }),
    },
    {
        name: "task_completed",
        description:
            "Accept the worker report for the issued implementation or repair action through Core completion guards.",
        inputSchema: workflowOperationSchema(["actionId", "message"], {
            actionId: IDENTIFIER_SCHEMA,
            message: {
                type: "string",
                minLength: implementationReportMinLength,
                description: engineerMessageDescription,
            },
        }),
    },
];

export interface AttachedValidationPayload {
    sections?: string;
    actionId?: string;
    outcome?: import("@runwield/tools").ReviewCompleteParams;
    answer?: ValidationInteractionResponse;
    command?: string;
    scope?: string;
    path?: string;
    offsetBytes?: number;
    maxBytes?: number;
}
export type AttachedValidationEnvelope = WorkflowOperationEnvelope<AttachedValidationPayload>;

export function parseValidationInput(
    projectRoot: string,
    input: AttachedJsonValue | undefined,
    operation: AttachedOperationName,
) {
    const keys =
        operation === "work_record_completed"
            ? [
                  "actionId",
                  "title",
                  "summary",
                  "deviationsFromPlan",
                  "deferredWork",
                  "futurePlanningNotes",
                  "supersessionProposals",
              ]
            : operation === "start_validation"
              ? []
              : operation === "review_diff"
                ? ["actionId", "command", "scope", "path", "offsetBytes", "maxBytes"]
                : operation === "review_complete"
                  ? ["actionId", "approved", "feedback", "findings", "advisories", "integrationNotes"]
                  : ["actionId", "answer"];
    return parse(input, (): AttachedValidationEnvelope =>
        readWorkflowEnvelope(projectRoot, input, keys, (payload) => {
            if (operation === "start_validation") return {};
            const actionId = readIdentifier(payload, "actionId", "payload.actionId");
            if (operation === "work_record_completed") {
                const { actionId: _actionId, ...sections } = payload;
                return { actionId, sections: JSON.stringify(sections) };
            }
            if (operation === "review_diff") {
                const command = readText(payload, "command", "payload.command", 20);
                if (!["list", "show"].includes(command)) {
                    reject("invalid_input", "payload.command", "Use list or show.");
                }
                if (payload.scope !== undefined && payload.scope !== "full" && payload.scope !== "repair") {
                    reject("invalid_input", "payload.scope", "Use full or repair scope.");
                }
                if (typeof payload.maxBytes === "number" && payload.maxBytes > 65536) {
                    reject("payload_too_large", "payload.maxBytes", "Each diff page is at most 65536 bytes.");
                }
                for (const key of ["offsetBytes", "maxBytes"]) {
                    const value = payload[key];
                    if (
                        value !== undefined &&
                        (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
                    ) {
                        reject("invalid_input", key, "Byte ranges must be non-negative integers.");
                    }
                }
                return {
                    actionId,
                    command,
                    scope: readOptionalText(payload, "scope", "payload.scope", 20),
                    path: readOptionalText(payload, "path", "payload.path", 4096),
                    offsetBytes: typeof payload.offsetBytes === "number" ? payload.offsetBytes : undefined,
                    maxBytes: typeof payload.maxBytes === "number" ? payload.maxBytes : undefined,
                };
            }
            if (operation === "validation_decision") {
                const answer = readObject(payload.answer, "payload.answer", [
                    "outcome",
                    "value",
                    "valueLabel",
                    "message",
                ]);
                if (
                    answer.value !== undefined &&
                    typeof answer.value !== "string" &&
                    typeof answer.value !== "boolean"
                ) {
                    reject("invalid_input", "payload.answer.value", "Answer must be text or boolean.");
                }
                return {
                    actionId,
                    answer: {
                        outcome: readText(answer, "outcome", "payload.answer.outcome", 200),
                        value:
                            typeof answer.value === "string" || typeof answer.value === "boolean"
                                ? String(answer.value)
                                : undefined,
                        valueLabel: readOptionalText(answer, "valueLabel", "payload.answer.valueLabel", 200),
                        message: readOptionalText(answer, "message", "payload.answer.message", 4096),
                    },
                };
            }
            const outcome = payload;
            if (typeof outcome.approved !== "boolean") {
                reject("invalid_input", "payload.approved", "approved must be boolean.");
            }
            const findings =
                outcome.findings === undefined
                    ? undefined
                    : readRows(outcome.findings, "findings", (row): import("@runwield/tools").ReviewFindingInput => {
                          readObject(row, "finding", [
                              "id",
                              "resolved",
                              "title",
                              "requirement",
                              "evidence",
                              "status",
                              "rejectionReason",
                              "origin",
                          ]);
                          if (row.resolved !== undefined && typeof row.resolved !== "boolean") {
                              reject("invalid_input", "resolved", "resolved must be boolean.");
                          }
                          const status = row.status;
                          if (
                              status !== undefined &&
                              status !== "new" &&
                              status !== "fix_confirmed" &&
                              status !== "fix_rejected"
                          ) {
                              reject("invalid_input", "status", "Invalid finding status.");
                          }
                          const origin = row.origin;
                          if (origin !== undefined && origin !== "missed_original" && origin !== "repair_regression")
                              reject("invalid_input", "origin", "Invalid finding origin.");
                          return {
                              title: readText(row, "title", "title", 4096),
                              id: readOptionalText(row, "id", "id", 200),
                              resolved: typeof row.resolved === "boolean" ? row.resolved : undefined,
                              status,
                              origin,
                              requirement: readOptionalText(row, "requirement", "requirement", 4096),
                              evidence: readOptionalText(row, "evidence", "evidence", 4096),
                              rejectionReason: readOptionalText(row, "rejectionReason", "rejectionReason", 4096),
                          };
                      });
            const advisories =
                outcome.advisories === undefined
                    ? undefined
                    : readRows(outcome.advisories, "advisories", (row) => {
                          readObject(row, "advisory", ["title", "detail"]);
                          return {
                              title: readText(row, "title", "title", 4096),
                              detail: readOptionalText(row, "detail", "detail", 4096),
                          };
                      });
            const integrationNotes =
                outcome.integrationNotes === undefined
                    ? undefined
                    : readRows(outcome.integrationNotes, "integrationNotes", (row) => {
                          readObject(row, "note", ["check", "where"]);
                          return {
                              check: readText(row, "check", "check", 4096),
                              where: readOptionalText(row, "where", "where", 4096),
                          };
                      });
            return {
                actionId,
                outcome: {
                    approved: outcome.approved,
                    feedback: readOptionalText(outcome, "feedback", "feedback", 32768),
                    findings,
                    advisories,
                    integrationNotes,
                },
            };
        }),
    );
}
function readRows<Row>(value: AttachedJsonValue, field: string, read: (row: AttachedJsonObject) => Row): Row[] {
    if (!Array.isArray(value)) reject("invalid_input", field, "Must be an array.");
    return value.map((row) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) {
            reject("invalid_input", field, "Each row must be an object.");
        }
        return read(row);
    });
}

for (const name of ["start_validation", "review_diff", "review_complete", "validation_decision"] as const) {
    const descriptor: AttachedOperationDescriptor = {
        name,
        description:
            name === "start_validation"
                ? "Continue shared Core validation and publication or recover an interrupted call."
                : name === "review_diff"
                  ? "Read the pending reviewer candidate or the current repair checkout's full diff. Only reviewer show calls record coverage; repair reads and list calls do not."
                  : name === "review_complete"
                    ? "Submit the fresh reviewer's structured outcome. Core checks coverage and candidate identity."
                    : "Submit the user's answer to the pending Core validation decision.",
        inputSchema: workflowOperationSchema(
            name === "start_validation"
                ? []
                : ["actionId", name === "review_diff" ? "command" : name === "review_complete" ? "approved" : "answer"],
            name === "start_validation"
                ? {}
                : name === "review_diff"
                  ? {
                        actionId: IDENTIFIER_SCHEMA,
                        command: { type: "string", enum: ["list", "show"] },
                        scope: { type: "string", enum: ["full", "repair"] },
                        path: { type: "string" },
                        offsetBytes: { type: "integer", minimum: 0 },
                        maxBytes: { type: "integer", minimum: 0 },
                    }
                  : name === "review_complete"
                    ? {
                          actionId: IDENTIFIER_SCHEMA,
                          approved: { type: "boolean" },
                          feedback: { type: "string" },
                          findings: {
                              type: "array",
                              items: {
                                  type: "object",
                                  additionalProperties: false,
                                  required: ["title"],
                                  properties: {
                                      id: { type: "string", minLength: 1, maxLength: 200 },
                                      title: { type: "string", minLength: 1, maxLength: 4096 },
                                      requirement: { type: "string", minLength: 1, maxLength: 4096 },
                                      evidence: { type: "string", minLength: 1, maxLength: 4096 },
                                      status: { type: "string", enum: ["new", "fix_confirmed", "fix_rejected"] },
                                      resolved: { type: "boolean" },
                                      rejectionReason: { type: "string", minLength: 1, maxLength: 4096 },
                                      origin: { type: "string", enum: ["missed_original", "repair_regression"] },
                                  },
                              },
                          },
                          advisories: {
                              type: "array",
                              items: {
                                  type: "object",
                                  additionalProperties: false,
                                  required: ["title"],
                                  properties: {
                                      title: { type: "string", minLength: 1, maxLength: 4096 },
                                      detail: { type: "string", minLength: 1, maxLength: 4096 },
                                  },
                              },
                          },
                          integrationNotes: {
                              type: "array",
                              items: {
                                  type: "object",
                                  additionalProperties: false,
                                  required: ["check"],
                                  properties: {
                                      check: { type: "string", minLength: 1, maxLength: 4096 },
                                      where: { type: "string", minLength: 1, maxLength: 4096 },
                                  },
                              },
                          },
                      }
                    : {
                          actionId: IDENTIFIER_SCHEMA,
                          answer: {
                              type: "object",
                              additionalProperties: false,
                              required: ["outcome"],
                              properties: {
                                  outcome: {
                                      type: "string",
                                      enum: ["text", "selected", "canceled", "approved", "feedback"],
                                      description:
                                          "Match the current interaction type: text for text questions, selected for option choices, canceled for a canceled interaction, and approved or feedback for code-review decisions.",
                                  },
                                  value: { type: ["string", "boolean"] },
                                  valueLabel: { type: "string" },
                                  message: { type: "string" },
                              },
                          },
                      },
        ),
    };
    ATTACHED_OPERATIONS.push(descriptor);
}

ATTACHED_OPERATIONS.push({
    name: "work_record_completed",
    description:
        "Submit the host Recorder worker's sections. Core validates and saves them, then continues publication. An invalid submission gets one retry.",
    inputSchema: workflowOperationSchema(["actionId", "title", "summary"], {
        actionId: IDENTIFIER_SCHEMA,
        title: { type: "string", minLength: 1 },
        summary: { type: "string", minLength: 1 },
        deviationsFromPlan: { type: "string" },
        deferredWork: { type: "string" },
        futurePlanningNotes: { type: "string" },
        supersessionProposals: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                required: ["recordId", "reason"],
                properties: {
                    recordId: { type: "string" },
                    reason: { type: "string", minLength: 1 },
                },
            },
        },
    }),
});

// Append reads after all lifecycle descriptors to keep the published MCP tool order.
ATTACHED_OPERATIONS.push(
    {
        name: "get_instructions",
        description:
            "Fetch complete Core instructions or the exact decision prompt and options for the current action. The action ID must still be current. Call this from the worker that will perform the action, or from the coordinator before presenting a decision to the user.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["workflowId", "actionId", "evidence"],
            properties: { workflowId: IDENTIFIER_SCHEMA, actionId: IDENTIFIER_SCHEMA, evidence: EVIDENCE_SCHEMA },
        },
    },
    {
        name: "get_artifact",
        description:
            "Read a bounded UTF-8 page of the current action's prompt, execution report, or repair report. Continue with nextOffsetBytes until truncated is false. Use review_diff for diff inspection; only reviewer reads record coverage.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["workflowId", "actionId", "artifact", "evidence"],
            properties: {
                workflowId: IDENTIFIER_SCHEMA,
                actionId: IDENTIFIER_SCHEMA,
                evidence: EVIDENCE_SCHEMA,
                artifact: { type: "string", enum: ["prompt", "execution_report", "repair_report"] },
                offsetBytes: { type: "integer", minimum: 0 },
                maxBytes: { type: "integer", minimum: 4, maximum: 65536 },
            },
        },
    },
    {
        name: "get_pending_chat",
        description: "Fetch the oldest pending review chat turn after compact status reports chatPending.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["workflowId", "actionId", "evidence"],
            properties: { workflowId: IDENTIFIER_SCHEMA, actionId: IDENTIFIER_SCHEMA, evidence: EVIDENCE_SCHEMA },
        },
    },
);

for (const name of ["read_plan", "work_record_read", "work_record_search"] as const) {
    ATTACHED_OPERATIONS.push({
        name,
        description:
            name === "read_plan"
                ? "Read the current action's canonical Plan document through Core, without host filesystem access."
                : name === "work_record_read"
                  ? "Read a canonical Work Record by stable recordId in this workflow's Project, with the current role's access mode."
                  : "Search canonical Work Records in this workflow's Project with the current role's access mode. The paged content is JSON containing records and stale index diagnostics.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: [
                "workflowId",
                "actionId",
                "evidence",
                ...(name === "work_record_read" ? ["recordId"] : name === "work_record_search" ? ["query"] : []),
            ],
            properties: {
                workflowId: IDENTIFIER_SCHEMA,
                actionId: IDENTIFIER_SCHEMA,
                evidence: EVIDENCE_SCHEMA,
                ...(name === "read_plan"
                    ? {
                          resource: {
                              type: "string",
                              enum: ["body.md", "context.md", "validation.md", "manual-qa.md", "integration-report.md"],
                          },
                      }
                    : {}),
                ...(name === "work_record_read" ? { recordId: IDENTIFIER_SCHEMA } : {}),
                ...(name === "work_record_search" ? { query: { type: "string", minLength: 1, maxLength: 4096 } } : {}),
                documentRevision: {
                    type: "string",
                    pattern: "^[a-f0-9]{64}$",
                    description:
                        "Return this token on every continuation page. A changed document rejects the read; restart at offset zero.",
                },
                offsetBytes: { type: "integer", minimum: 0 },
                maxBytes: { type: "integer", minimum: 4, maximum: 65536 },
            },
        },
    });
}
