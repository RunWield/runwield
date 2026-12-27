import {
    appendWorkflowMetric,
    hasWorkflowMetricsEnablementOverride,
    isWorkflowMetricsEnabled,
    resolveCollectionEpoch,
    type JournalAppendResult,
} from "./metrics-journal.ts";
import { admitMeasurementProject, hashMetricCwd, inspectMeasurementProject } from "./metrics-measurement-project.ts";
import { normalizeObservedTime } from "./metrics-export-record.ts";
import { projects } from "@runwield/projects";
import { isAbsolute } from "node:path";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";

export type WorkflowMetricCategory =
    | "routing"
    | "planning"
    | "execution"
    | "validation"
    | "recovery"
    | "model_selection"
    | "tool_usage"
    | "command"
    | "model_usage"
    | "context";

type MetricValue = string | boolean | number | null | MetricFields | MetricValue[] | undefined;
type MetricFields = { [key: string]: MetricValue };
type FrontendMetricDetails = Record<string, string | number | boolean>;

export type WorkflowMetricRecord = {
    v: 1;
    ts: string;
    /** Legacy records preserve the category string provided by the caller. */
    category: string;
    event: string;
    cwdHash: string;
    sessionId?: string;
    planName?: string;
    agentName?: string;
    details?: JsonValue;
};

interface WorkflowMetricV2Record extends WorkflowMetricV2Input {
    ts: string;
    eventId: string;
    cwdHash: string;
    details?: never;
}

interface WorkflowMetricCapture {
    collectionEnabledAtCall?: boolean;
    collectionEpoch?: string;
    historyEpoch?: string;
    persistenceDeadline?: number;
}

export interface WorkflowMetricV1Input<Details = MetricValue> extends WorkflowMetricCapture {
    v?: 1;
    category?: string;
    event: string;
    sessionId?: string | null;
    planName?: string;
    agentName?: string;
    details?: Details;
}

interface ReviewCounts {
    standards?: number;
    spec?: number;
    tests?: number;
}

interface ExecutionCoverage {
    tools?: string;
    usage?: string;
    context?: string;
}

interface StaticCategoryCounts {
    systemTokens?: number;
    toolsTokens?: number;
    messagesTokens?: number;
}

interface WorkflowMetricV2Fields {
    startedAt?: string | null;
    endedAt?: string | null;
    costAmount?: number | null;
    isError?: boolean | null;
    truncated?: boolean | null;
    userInitiated?: boolean | null;
    counts?: ReviewCounts;
    coverage?: ExecutionCoverage;
    staticCategoryCounts?: StaticCategoryCounts | null;
    unavailableReason?: string | null;
    estimatorVersion?: string;
    command?: string;
    alias?: string;
    agent?: string;
    provider?: string;
    model?: string;
    backend?: string;
    dispatchKind?: string;
    toolName?: string;
    subUsage?: string;
}

export type WorkflowMetricV2Input = WorkflowMetricCapture &
    WorkflowMetricV2Fields &
    Partial<Record<(typeof V2_LINK_FIELDS)[number] | keyof typeof V2_ENUMS, string | null>> &
    Partial<Record<(typeof V2_NUMBER_FIELDS)[number], number | null>> & {
        v: 2;
        ts?: string;
        eventId?: string;
        recorderId: string;
        seq: number;
        category: (typeof V2_EVENT_CATEGORIES)[keyof typeof V2_EVENT_CATEGORIES];
        event: keyof typeof V2_EVENTS;
    };

export type WorkflowMetricInput<Details = MetricValue> = WorkflowMetricV1Input<Details> | WorkflowMetricV2Input;

const MAX_STRING_LENGTH = 240;
const MAX_ARRAY_LENGTH = 40;
const MAX_OBJECT_KEYS = 80;
const REDACTED = "[redacted]";
const PATH_REDACTED = "[path-redacted]";
const SENSITIVE_KEY_PATTERN =
    /(prompt|request|content|diff|output|apikey|api_key|token|secret|authorization|password|credential|privatekey|private_key)/i;
const PATH_KEY_PATTERN = /(^|_)(path|paths|cwd|dir|directory|file|files|root|worktreepath|executioncwd|projectroot)$/i;
const ALLOWED_PLAN_RELATIVE_PATH_KEYS = new Set(["affectedPaths"]);
const DEDICATED_FRONTEND_EVENTS = new Set([
    "frontend_runtime_style_resolved",
    "pair_checkpoint_decided",
    "frontend_execution_completed",
]);
const FRONTEND_POLICY_SOURCES = new Set(["canonical", "legacy_frontend"]);
const COLLABORATION_VALUES = new Set(["autonomous", "pair"]);
const RUNTIME_RESOLUTION_REASONS = new Set([
    "canonical_pair_capable",
    "canonical_pair_unavailable",
    "canonical_autonomous",
    "legacy_autonomous",
]);
const PAIR_CHECKPOINT_DECISIONS = new Set(["continue", "revise", "switch_to_autonomous", "stop", "canceled"]);
const PAIR_CHECKPOINT_REASONS = new Set([
    "checkpoint_interaction_canceled",
    "revision_feedback_required",
    "pair_capability_lost",
    "invalid_checkpoint_response",
]);
const FRONTEND_COMPLETION_PHASES = new Set(["implementation", "validation_repair"]);
const BROWSER_PREFLIGHT_OUTCOMES = new Set(["succeeded", "failed", "externally_blocked"]);

function hasField<Value, Key extends PropertyKey>(record: Value, key: Key): key is Key & keyof Value {
    return record !== null && typeof record === "object" && key in record;
}

function readField<Value>(record: Value, key: string) {
    return hasField(record, key) ? record[key] : undefined;
}

function isPlainObject<Value>(value: Value): value is Value & MetricFields {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function looksLikeAbsolutePath(value: string): boolean {
    if (!value) return false;
    if (isAbsolute(value)) return true;
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("file://");
}

function looksLikeRelativePath(value: string): boolean {
    if (!value || looksLikeAbsolutePath(value)) return false;
    return value.startsWith("./") || value.startsWith("../") || value.includes("/") || value.includes("\\");
}

function sanitizeMetricValue<Value>(key: string, value: Value): JsonValue | undefined {
    if (value === undefined) return undefined;
    if (SENSITIVE_KEY_PATTERN.test(key)) return REDACTED;
    if (value == null) return null;
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string") {
        if (looksLikeAbsolutePath(value)) return PATH_REDACTED;
        if (PATH_KEY_PATTERN.test(key) && !ALLOWED_PLAN_RELATIVE_PATH_KEYS.has(key)) return PATH_REDACTED;
        if (looksLikeRelativePath(value) && !ALLOWED_PLAN_RELATIVE_PATH_KEYS.has(key)) return PATH_REDACTED;
        return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
    }
    if (Array.isArray(value)) {
        return value
            .slice(0, MAX_ARRAY_LENGTH)
            .map((item) => sanitizeMetricValue(key, item))
            .filter((item) => item !== undefined);
    }
    if (isPlainObject(value)) {
        const output: JsonRecord = {};
        for (const [entryKey, entryValue] of Object.entries(value).slice(0, MAX_OBJECT_KEYS)) {
            const sanitized = sanitizeMetricValue(entryKey, entryValue);
            if (sanitized !== undefined) output[entryKey] = sanitized;
        }
        return output;
    }
    return undefined;
}

function allowEnum<Value>(value: Value, allowed: Set<string>): string | undefined {
    return typeof value === "string" && allowed.has(value) ? value : undefined;
}

function allowNonNegativeInteger<Value>(value: Value): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function allowPositiveInteger<Value>(value: Value): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function setAllowedEnum(output: FrontendMetricDetails, key: string, value: MetricValue, allowed: Set<string>) {
    const normalized = allowEnum(value, allowed);
    if (normalized !== undefined) output[key] = normalized;
}

function sanitizeDedicatedFrontendMetricDetails<Details>(
    event: string,
    details: Details,
): FrontendMetricDetails | undefined {
    if (!isPlainObject(details)) return undefined;
    const output: FrontendMetricDetails = {};
    if (event === "frontend_runtime_style_resolved") {
        setAllowedEnum(output, "policySource", details.policySource, FRONTEND_POLICY_SOURCES);
        setAllowedEnum(output, "recommendation", details.recommendation, COLLABORATION_VALUES);
        setAllowedEnum(output, "runtimeStyle", details.runtimeStyle, COLLABORATION_VALUES);
        if (typeof details.pairCapable === "boolean") output.pairCapable = details.pairCapable;
        setAllowedEnum(output, "resolutionReason", details.resolutionReason, RUNTIME_RESOLUTION_REASONS);
    } else if (event === "pair_checkpoint_decided") {
        const checkpointNumber = allowPositiveInteger(details.checkpointNumber);
        if (checkpointNumber !== undefined) output.checkpointNumber = checkpointNumber;
        setAllowedEnum(output, "decision", details.decision, PAIR_CHECKPOINT_DECISIONS);
        setAllowedEnum(output, "reason", details.reason, PAIR_CHECKPOINT_REASONS);
    } else if (event === "frontend_execution_completed") {
        setAllowedEnum(output, "phase", details.phase, FRONTEND_COMPLETION_PHASES);
        setAllowedEnum(output, "runtimeStyle", details.runtimeStyle, COLLABORATION_VALUES);
        const checkpointCount = allowNonNegativeInteger(details.checkpointCount);
        if (checkpointCount !== undefined) output.checkpointCount = checkpointCount;
        if (typeof details.switchedToAutonomous === "boolean") {
            output.switchedToAutonomous = details.switchedToAutonomous;
        }
        if (typeof details.capabilityLost === "boolean") output.capabilityLost = details.capabilityLost;
        setAllowedEnum(output, "browserPreflightOutcome", details.browserPreflightOutcome, BROWSER_PREFLIGHT_OUTCOMES);
        const elapsedMs = allowNonNegativeInteger(details.elapsedMs);
        if (elapsedMs !== undefined) output.elapsedMs = elapsedMs;
    }
    return Object.keys(output).length ? output : undefined;
}

// Each event owns its fields. Nothing from an unrecognized event is persisted.
const V2_EVENTS = {
    mechanical_validation_finished: ["outcome"],
    operation_completed_observed: ["outcome"],
    quick_fix_completed_observed: ["outcome"],
    operational_recovery: ["outcome"],
    validation_attempt: [
        "attempt",
        "outcome",
        "phase",
        "findingCount",
        "advisoryCount",
        "initialFindingCount",
        "missedOriginalCount",
        "repairRegressionCount",
        "unclassifiedNewCount",
        "existingStillOpenCount",
        "fixConfirmedCount",
    ],
    repair_round: ["round", "outcome", "phase"],
    repair_round_finished: ["outcome", "phase"],
    publication_confirmed: ["outcome", "planKind"],
    workflow_abandoned: ["outcome"],
    workflow_transition_committed: ["outcome", "operation"],
    implementation_finished: ["outcome"],
    plan_execution_result: ["outcome"],
    implementation_checkpoint_failed: ["outcome"],
    execution_context_resolution: ["outcome"],
    feature_project_outcome: ["outcome", "phase"],
    verification_command_completed: ["outcome"],
    validation_repair_started: ["outcome", "phase"],
    validation_review_accepted: [
        "outcome",
        "round",
        "reviewScope",
        "newIssueCount",
        "stillFailingCount",
        "reopenedCount",
        "advisoryCount",
    ],
    review_call_rejected: ["outcome"],
    guided_review_generation_result: ["outcome", "elapsedMs", "sectionCount", "failureKind"],
    ai_review_generation_result: [
        "outcome",
        "elapsedMs",
        "annotationCount",
        "counts",
        "costAvailability",
        "failureKind",
    ],
    execution_started: ["sourceSurface", "userInitiated"],
    execution_finished: ["outcome", "reason", "elapsedMs", "callCount", "coverage"],
    model_request_limit_reached: ["modelRequestCount", "maxModelRequests"],
    retry_started: ["retrySource", "attempt", "maxAttempts", "delayMs"],
    retry_finished: ["retrySource", "attempt", "outcome", "reason"],
    response_latency: [
        "requestStartedAt",
        "firstResponseAt",
        "firstVisibleTextAt",
        "completedAt",
        "firstResponseLatencyMs",
        "firstVisibleTextLatencyMs",
        "totalLatencyMs",
        "basis",
        "availability",
    ],
    tool_exposure_summary: [
        "exposureId",
        "toolCount",
        "estimatorVersion",
        "inventoryCoverage",
        "totalSchemaTokens",
        "totalResidentTokens",
    ],
    tool_exposure: ["exposureId", "toolIndex", "toolName", "schemaTokens", "residentTokens", "totalCount"],
    tool_call_started: ["callId", "exposureId", "toolName", "subUsage"],
    tool_call_finished: [
        "callId",
        "exposureId",
        "toolName",
        "subUsage",
        "outcome",
        "reason",
        "durationMs",
        "resultBytes",
        "resultTokens",
        "imageCount",
        "truncated",
        "isError",
    ],
    tool_operation: [
        "parentCallId",
        "operationIndex",
        "operationKind",
        "commandLabel",
        "action",
        "scope",
        "batchKind",
        "status",
        "truncated",
    ],
    native_tool_observed: ["callId", "stepIndex", "toolName", "status"],
    model_usage: [
        "sourceId",
        "startedAt",
        "endedAt",
        "reasoningTokens",
        "usageKind",
        "provider",
        "model",
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
        "costAmount",
        "costCurrency",
        "costSource",
        "costAvailability",
        "measurementAvailability",
        "unavailableReason",
        "aggregationBasis",
        "inputCacheBasis",
        "turnId",
        "requestId",
    ],
    context_snapshot: ["capacity", "currentUsage", "staticCategoryCounts", "usageState", "samplingPoint"],
    compaction_started: ["reason", "beforeTokens"],
    compaction_finished: ["outcome", "beforeTokens", "afterTokens", "durationMs"],
    command_started: [
        "commandId",
        "command",
        "alias",
        "kind",
        "sourceSurface",
        "sessionId",
        "requestId",
        "executionId",
        "phase",
    ],
    command_dispatched: [
        "commandId",
        "command",
        "alias",
        "kind",
        "sourceSurface",
        "sessionId",
        "requestId",
        "executionId",
        "phase",
    ],
    command_finished: [
        "commandId",
        "command",
        "alias",
        "kind",
        "sourceSurface",
        "sessionId",
        "requestId",
        "executionId",
        "outcome",
        "durationMs",
        "errorReason",
        "phase",
    ],
};
const V2_EVENT_CATEGORIES = {
    mechanical_validation_finished: "validation",
    operation_completed_observed: "execution",
    quick_fix_completed_observed: "execution",
    operational_recovery: "recovery",
    validation_attempt: "validation",
    repair_round: "recovery",
    repair_round_finished: "recovery",
    publication_confirmed: "recovery",
    workflow_abandoned: "recovery",
    workflow_transition_committed: "recovery",
    implementation_finished: "execution",
    plan_execution_result: "execution",
    implementation_checkpoint_failed: "execution",
    execution_context_resolution: "validation",
    feature_project_outcome: "execution",
    verification_command_completed: "validation",
    validation_repair_started: "recovery",
    validation_review_accepted: "validation",
    review_call_rejected: "validation",
    guided_review_generation_result: "validation",
    ai_review_generation_result: "validation",
    execution_started: "execution",
    execution_finished: "execution",
    model_request_limit_reached: "execution",
    retry_started: "execution",
    retry_finished: "execution",
    response_latency: "execution",
    tool_exposure_summary: "tool_usage",
    tool_exposure: "tool_usage",
    tool_call_started: "tool_usage",
    tool_call_finished: "tool_usage",
    tool_operation: "tool_usage",
    native_tool_observed: "tool_usage",
    model_usage: "model_usage",
    context_snapshot: "context",
    compaction_started: "context",
    compaction_finished: "context",
    command_started: "command",
    command_dispatched: "command",
    command_finished: "command",
} as const;
const CONTEXT_SNAPSHOT_USAGE_STATES = [
    "estimated",
    "reported",
    "unknown_after_compaction",
    "normal",
    "approaching_limit",
    "clean",
    "overflow",
] as const;

/** Context usage states accepted by the measurement journal. */
export type ContextSnapshotUsageState = (typeof CONTEXT_SNAPSHOT_USAGE_STATES)[number];

const V2_ENUMS = {
    planKind: new Set(["PLANNED_CHANGE", "PROJECT", "QUICK_FIX", "OPERATION"]),
    outcome: new Set([
        "succeeded",
        "failed",
        "canceled",
        "rejected",
        "timed_out",
        "interrupted",
        "success",
        "error",
        "incomplete",
        "ongoing",
        "approved",
        "feedback",
    ]),
    reason: new Set([
        "completed",
        "returned_error",
        "execution_error",
        "execution_canceled",
        "execution_settled",
        "runaway_loop_guard",
        "canceled",
        "failed",
        "aborted",
        "rejected",
        "unknown",
        "manual",
        "threshold",
        "overflow",
        "auth_failed",
        "non_zero_exit",
        "malformed_stream",
        "bridge_startup_failed",
        "empty_result",
        "invalid_arguments",
        "gate_closed",
        "unavailable",
        "not_found",
    ]),
    failureKind: new Set(["invalid_json", "empty_output", "schema_invalid", "aborted", "provider_failed"]),
    errorReason: new Set(["failed", "canceled", "rejected", "unknown", "unavailable", "unknown_command"]),
    executionKind: new Set(["root", "isolated", "delegated"]),
    mode: new Set(["foreground", "background"]),
    inventoryCoverage: new Set(["complete", "partial", "unavailable"]),
    operationKind: new Set(["bash_command", "memory", "code_batch"]),
    commandLabel: new Set([
        "unknown",
        "other",
        "git other",
        "npm other",
        "npm run other",
        "pnpm other",
        "pnpm run other",
        "yarn other",
        "yarn run other",
        "bun other",
        "bun run other",
        "cargo other",
        "go other",
        "python other",
        "pytest",
        "git status",
        "git diff",
        "git log",
        "git show",
        "git add",
        "git commit",
        "git checkout",
        "git switch",
        "git branch",
        "git worktree",
        "git fetch",
        "git pull",
        "git push",
        "git stash",
        "git rebase",
        "git merge",
        "git reset",
        "git restore",
        "git remote",
        "git rev-parse",
        "git tag",
        "git clean",
        "git rm",
        "npm test",
        "npm ci",
        "npm install",
        "npm build",
        "pnpm test",
        "pnpm ci",
        "pnpm install",
        "pnpm build",
        "yarn test",
        "yarn ci",
        "yarn install",
        "yarn build",
        "bun test",
        "bun ci",
        "bun install",
        "bun build",
        "cargo test",
        "cargo check",
        "cargo build",
        "cargo clippy",
        "go test",
        "go build",
        "go vet",
        "ls",
        "find",
        "grep",
        "rg",
        "cat",
        "head",
        "tail",
        "sed",
        "awk",
        "pwd",
        "cd",
        "mkdir",
        "rm",
        "cp",
        "mv",
        "touch",
        "chmod",
        "wc",
        "diff",
        "curl",
        "jq",
        "sleep",
        "echo",
        "cmake",
    ]),
    action: new Set(["recall", "store", "delete"]),
    scope: new Set(["project", "global", "unified"]),
    batchKind: new Set(["show", "outline"]),
    status: new Set(["success", "error", "truncated", "unavailable"]),
    usageKind: new Set(["turn", "request", "compaction", "summary", "standalone"]),
    costCurrency: new Set(["USD"]),
    costSource: new Set(["calculated", "reported", "unavailable"]),
    costAvailability: new Set(["complete", "partial", "unavailable"]),
    measurementAvailability: new Set(["complete", "partial", "unavailable"]),
    aggregationBasis: new Set(["turn", "request", "alternative"]),
    inputCacheBasis: new Set(["includes_cache", "excludes_cache", "unknown"]),
    usageState: new Set<string>(CONTEXT_SNAPSHOT_USAGE_STATES),
    samplingPoint: new Set([
        "execution_start",
        "execution_end",
        "turn_start",
        "turn_end",
        "before_compaction",
        "after_compaction",
    ]),
    reviewScope: new Set(["full", "repair"]),
    retrySource: new Set(["auto_retry", "summarization_retry"]),
    basis: new Set(["backend_turn", "model_request"]),
    availability: new Set(["complete", "partial", "unavailable"]),
    kind: new Set(["builtin", "template", "skill"]),
    phase: new Set([
        "start",
        "finish",
        "opened",
        "dispatched",
        "rejected",
        "mechanical",
        "semantic",
        "delivery",
        "planning",
    ]),
    sourceSurface: new Set(["tui", "workspace", "acp", "cli", "headless"]),
    operation: new Set([
        "plan_event:review_feedback",
        "plan_event:review_approved",
        "plan_event:readiness_passed",
        "plan_event:epic_readiness_passed",
        "plan_event:decomposition_finalized",
        "plan_event:execution_started",
        "plan_event:execution_failed",
        "plan_event:implementation_finished",
        "plan_event:mechanical_validation_failed",
        "plan_event:mechanical_validation_passed",
        "plan_event:semantic_review_feedback",
        "plan_event:semantic_review_passed",
        "plan_event:validation_failed",
        "plan_event:validation_passed",
        "plan_event:recovery_continue",
        "plan_event:recovery_reset",
        "plan_event:review_reopened",
        "plan_event:epic_done_enough",
        "plan_event:epic_children_delivered",
        "plan_event:epic_integration_passed",
        "plan_event:epic_integration_failed",
        "plan_event:epic_integration_stale",
        "plan_event:epic_publication_confirmed",
        "plan_event:manual_status_change",
        "plan_event:manual_closed_without_verification",
        "plan_event:manual_user_verified",
        "plan_event:plan_held",
        "plan_event:hold_resumed",
        "plan_event:hold_reset_to_draft",
        "plan_review_feedback",
        "plan_review_approved",
        "sequence_review_feedback",
        "sequence_review_approved",
        "review_reopened",
        "collaboration_update",
        "collaboration_clear",
        "plan_review_write",
        "implementation_checkpoint",
        "epic_decomposition_finalize",
    ]),
};
for (const manager of ["npm", "pnpm", "yarn", "bun"]) {
    for (const task of ["test", "check", "lint", "fmt", "ci", "build"]) {
        V2_ENUMS.commandLabel.add(`${manager} run ${task}`);
    }
}
const V2_LINK_FIELDS = [
    "planId",
    "transitionId",
    "roundId",
    "operationId",
    "sessionId",
    "managedSessionId",
    "segmentId",
    "executionId",
    "requestId",
    "attemptId",
    "turnId",
    "modelRequestId",
    "commandId",
    "parentExecutionId",
    "parentToolCallId",
    "taskId",
    "exposureId",
    "callId",
    "parentCallId",
    "sourceId",
] as const;
const V2_NUMBER_FIELDS = [
    "modelRequestCount",
    "maxModelRequests",
    "reasoningTokens",
    "sectionCount",
    "annotationCount",
    "round",
    "initialFindingCount",
    "missedOriginalCount",
    "repairRegressionCount",
    "unclassifiedNewCount",
    "existingStillOpenCount",
    "fixConfirmedCount",
    "findingCount",
    "advisoryCount",
    "newIssueCount",
    "stillFailingCount",
    "reopenedCount",
    "elapsedMs",
    "callCount",
    "toolCount",
    "totalCount",
    "toolIndex",
    "schemaTokens",
    "residentTokens",
    "totalSchemaTokens",
    "totalResidentTokens",
    "durationMs",
    "resultBytes",
    "resultTokens",
    "imageCount",
    "operationIndex",
    "stepIndex",
    "attempt",
    "maxAttempts",
    "delayMs",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "capacity",
    "currentUsage",
    "beforeTokens",
    "afterTokens",
    "requestStartedAt",
    "firstResponseAt",
    "firstVisibleTextAt",
    "completedAt",
    "firstResponseLatencyMs",
    "firstVisibleTextLatencyMs",
    "totalLatencyMs",
] as const;
const V2_LINKS = new Set<string>(V2_LINK_FIELDS);
const V2_NUMBERS = new Set<string>(V2_NUMBER_FIELDS);
const V2_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const V2_NAME = /^[A-Za-z][A-Za-z0-9_.:/-]{0,127}$/;
let metricsWriteQueue = Promise.resolve();

function waitForMetrics(pending: Promise<void>, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        void pending.then(
            () => {
                clearTimeout(timer);
                resolve();
            },
            () => {
                clearTimeout(timer);
                resolve();
            },
        );
    });
}

export function drainWorkflowMetrics(timeoutMs: number = 5000) {
    return waitForMetrics(metricsWriteQueue, timeoutMs);
}

function sanitizeV2MetricRecord(metric: WorkflowMetricV2Input, cwdHash: string): WorkflowMetricV2Record | null {
    const event = metric.event;
    if (typeof event !== "string" || !Object.hasOwn(V2_EVENTS, event) || metric.category !== V2_EVENT_CATEGORIES[event])
        return null;
    if (typeof metric.recorderId !== "string" || !V2_IDENTIFIER.test(metric.recorderId)) return null;
    const seq = allowNonNegativeInteger(metric.seq);
    if (seq === undefined) return null;
    const record: WorkflowMetricV2Record = {
        v: 2,
        ts:
            typeof metric.ts === "string" && Number.isFinite(Date.parse(metric.ts))
                ? new Date(metric.ts).toISOString()
                : new Date().toISOString(),
        eventId:
            typeof metric.eventId === "string" && V2_IDENTIFIER.test(metric.eventId)
                ? metric.eventId
                : crypto.randomUUID(),
        recorderId: metric.recorderId,
        seq,
        event,
        category: metric.category,
        cwdHash,
    };
    const measurements: MetricFields = {};
    const fields = [
        ...V2_EVENTS[event],
        ...V2_LINKS,
        "agent",
        "provider",
        "model",
        "backend",
        "dispatchKind",
        "executionKind",
        "mode",
    ];
    for (const key of fields) {
        const value = readField(metric, key);
        if (key === "startedAt" || key === "endedAt") {
            // Observed UTC ISO instants only. Invalid or missing edges are unavailable, not write time.
            measurements[key] = typeof value === "string" ? normalizeObservedTime(value) : null;
        } else if (V2_LINKS.has(key)) {
            if (typeof value === "string" && V2_IDENTIFIER.test(value)) measurements[key] = value;
            else if (value === null) measurements[key] = null;
        } else if (Object.hasOwn(V2_ENUMS, key)) {
            const allowed = readField(V2_ENUMS, key);
            if (typeof value === "string" && allowed instanceof Set && allowed.has(value)) measurements[key] = value;
            else if (value === null) measurements[key] = null;
        } else if (V2_NUMBERS.has(key)) {
            if (value === null) measurements[key] = null;
            else if (key === "costAmount" && typeof value === "number" && Number.isFinite(value) && value >= 0) {
                measurements[key] = value;
            } else {
                const number = allowNonNegativeInteger(value);
                if (number !== undefined) measurements[key] = number;
            }
        } else if (key === "costAmount") {
            if (value === null) measurements[key] = null;
            else if (typeof value === "number" && Number.isFinite(value) && value >= 0) measurements[key] = value;
        } else if (key === "isError" || key === "truncated" || key === "userInitiated") {
            if (value === null) measurements[key] = null;
            else if (typeof value === "boolean") measurements[key] = value;
        } else if (key === "counts" && isPlainObject(value)) {
            measurements.counts = Object.fromEntries(
                ["standards", "spec", "tests"]
                    .filter((axis) => allowNonNegativeInteger(value[axis]) !== undefined)
                    .map((axis) => [axis, value[axis]]),
            );
        } else if (key === "coverage" && isPlainObject(value)) {
            measurements.coverage = Object.fromEntries(
                ["tools", "usage", "context"]
                    .filter((part) => typeof value[part] === "string" && V2_ENUMS.availability.has(value[part]))
                    .map((part) => [part, value[part]]),
            );
        } else if (key === "staticCategoryCounts" && isPlainObject(value)) {
            measurements.staticCategoryCounts = Object.fromEntries(
                ["systemTokens", "toolsTokens", "messagesTokens"]
                    .filter((part) => allowNonNegativeInteger(value[part]) !== undefined)
                    .map((part) => [part, value[part]]),
            );
        } else if (key === "unavailableReason") {
            if (value === null) measurements[key] = null;
            else if (typeof value === "string" && (value === "not_reported" || value === "source_unavailable"))
                measurements[key] = value;
        } else if (key === "estimatorVersion") {
            if (value === "1") measurements[key] = "1";
        } else if (key === "command" || key === "alias") {
            if (typeof value === "string" && V2_NAME.test(value)) measurements[key] = value;
            else if (value !== undefined) measurements[key] = "unknown";
        } else if (["agent", "provider", "model", "backend", "dispatchKind", "toolName", "subUsage"].includes(key)) {
            if (typeof value === "string" && V2_NAME.test(value)) measurements[key] = value;
        }
    }
    return { ...record, ...measurements };
}

/** A journal settlement carries the sanitized observation and its original replay fields. */
export type WorkflowMetricReplayResult = JournalAppendResult<WorkflowMetricRecord | WorkflowMetricV2Record>;

interface WorkflowMetricFailure {
    persisted: false;
    reason: "disabled" | "invalid_record" | "storage_failure";
    v?: never;
    eventId?: never;
    collectionEpoch?: never;
    historyEpoch?: never;
    collectionEnabledAtCall?: never;
    coverageGap?: never;
    deliveryInFlight?: never;
    details?: never;
}

export type WorkflowMetricResult = WorkflowMetricReplayResult | WorkflowMetricFailure;

export function recordWorkflowMetric(metric: WorkflowMetricV2Input, cwd: string): Promise<WorkflowMetricResult>;
export function recordWorkflowMetric<Details>(
    metric: WorkflowMetricV1Input<Details>,
    cwd: string,
): Promise<WorkflowMetricResult>;
export function recordWorkflowMetric<Details>(
    metric: WorkflowMetricInput<Details>,
    cwd: string,
): Promise<WorkflowMetricResult>;
export async function recordWorkflowMetric<Details>(
    metric: WorkflowMetricInput<Details>,
    cwd: string,
): Promise<WorkflowMetricResult> {
    try {
        if (!cwd) throw new Error("recordWorkflowMetric: cwd is required");
        // Git and Plan storage can load without booting the agent package.
        // Actual metric writes still read the real settings and honor opt-out.
        const { getCustomSetting, getMergedCustomSetting } = await import("@runwield/pi-ai/settings");
        const inspected = inspectMeasurementProject(cwd);
        const candidateRoot = inspected?.root ?? projects.primaryRoot(cwd);
        if (
            !inspected &&
            metric.collectionEnabledAtCall !== true &&
            !isWorkflowMetricsEnabled(getMergedCustomSetting("workflowMetrics", candidateRoot))
        )
            return { persisted: false, reason: "disabled" };
        const project = inspected ?? (await admitMeasurementProject(cwd));
        const projectRoot = project.root;
        const resolvedSetting = getMergedCustomSetting("workflowMetrics", projectRoot);
        const filePath = project.journalPath;
        const epochState = resolveCollectionEpoch(
            filePath,
            isWorkflowMetricsEnabled(resolvedSetting),
            hasWorkflowMetricsEnablementOverride(getCustomSetting("workflowMetrics", "project", projectRoot)),
        );
        const invocation = {
            enabled:
                typeof metric.collectionEnabledAtCall === "boolean"
                    ? metric.collectionEnabledAtCall
                    : isWorkflowMetricsEnabled(resolvedSetting),
            epoch: typeof metric.collectionEpoch === "string" ? metric.collectionEpoch : epochState.collectionEpoch.id,
            historyEpoch: typeof metric.historyEpoch === "string" ? metric.historyEpoch : epochState.historyEpoch,
            deadline:
                typeof metric.persistenceDeadline === "number"
                    ? Math.min(Date.now() + 1000, metric.persistenceDeadline)
                    : Date.now() + 1000,
        };
        const cwdHash = await hashMetricCwd(projectRoot);

        let record: WorkflowMetricRecord | WorkflowMetricV2Record | null;
        if (metric.v === 2) {
            record = sanitizeV2MetricRecord(metric, cwdHash);
            if (!record) return { persisted: false, reason: "invalid_record" };
        } else {
            const eventName = typeof metric.event === "string" ? metric.event : "";
            const categoryName = typeof metric.category === "string" ? metric.category : "execution";
            const dedicatedFrontendEvent = DEDICATED_FRONTEND_EVENTS.has(eventName);
            const dedicatedDetails = dedicatedFrontendEvent
                ? sanitizeDedicatedFrontendMetricDetails(eventName, metric.details)
                : undefined;
            record = {
                v: 1,
                ts: new Date().toISOString(),
                category: categoryName,
                event: eventName,
                cwdHash,
                ...(!dedicatedFrontendEvent && metric.sessionId ? { sessionId: String(metric.sessionId) } : {}),
                ...(!dedicatedFrontendEvent && metric.planName ? { planName: String(metric.planName) } : {}),
                ...(!dedicatedFrontendEvent && metric.agentName ? { agentName: String(metric.agentName) } : {}),
                ...(dedicatedFrontendEvent
                    ? dedicatedDetails !== undefined
                        ? { details: dedicatedDetails }
                        : {}
                    : metric.details !== undefined
                      ? { details: sanitizeMetricValue("details", metric.details) }
                      : {}),
            };
        }

        const pending = metricsWriteQueue.then(() => appendWorkflowMetric(filePath, projectRoot, record, invocation));
        metricsWriteQueue = pending.then(
            () => {},
            () => {},
        );
        return await pending;
    } catch {
        return { persisted: false, reason: "storage_failure" };
    }
}

export type LegacyWorkflowMetricInput = Pick<WorkflowMetricRecord, "ts" | "event"> & { v: number };

export interface LegacyWorkflowMetricReport {
    timestamp: string;
    event: string;
    availability: "legacy/partial";
}

/**
 * Read only understood v1 fields. Generic details and mutable Plan names are never report joins.
 */
export function readLegacyWorkflowMetric(record: LegacyWorkflowMetricInput): LegacyWorkflowMetricReport | null {
    if (
        record.v !== 1 ||
        !Number.isFinite(Date.parse(record.ts)) ||
        ["collection_epoch", "history_epoch", "measurement_gap"].includes(record.event)
    )
        return null;
    return {
        timestamp: record.ts,
        event: /^[a-z][a-z0-9_]{0,80}$/.test(record.event) ? record.event : "legacy",
        availability: "legacy/partial",
    };
}
