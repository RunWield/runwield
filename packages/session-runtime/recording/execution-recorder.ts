import {
    workflowMetrics,
    type ContextSnapshotUsageState,
    type WorkflowMetricV2Input,
} from "@runwield/workflow/metrics";
import type { HostedSession } from "../hosted-session.ts";
import { readCommittedSessionPlanIdAtTime } from "../persistence.ts";
import type { AssociationTimeScope } from "../plan-association.ts";

import { getCustomSetting, getMergedCustomSetting } from "@runwield/pi-ai/settings";
import type { AssistantMessage, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import {
    classifyMemoryOperation,
    classifyToolSubUsage,
    estimateToolSchemaTokens,
    evaluateToolResultMetrics,
    extractCodeBatchOperations,
    normalizeBashCommand,
    type ToolExposureObservation,
    type ToolResultObservation,
} from "./tool-measurements.ts";

/** Whether the operation belongs to the root, an isolated Agent, or a delegate. */
export type ExecutionKind = "root" | "isolated" | "delegated";
/** Whether the operation runs in the foreground or background. */
export type ExecutionMode = "foreground" | "background";
/** The observed result of an individual tool call. */
export type ToolCallOutcome = "success" | "error" | "canceled" | "rejected" | "incomplete";
/** The terminal result supplied by the execution host. */
export type ExecutionOutcome = "succeeded" | "failed" | "canceled" | "rejected" | "interrupted";
/** The operation that produced a model usage observation. */
export type UsageKind = "turn" | "request" | "compaction" | "summary" | "standalone";
/** How much of the expected measurement data the source supplied. */
export type MeasurementAvailability = "complete" | "partial" | "unavailable";

/** Known execution links and capture settings supplied by the host. */
export interface ExecutionRecorderOptions {
    projectRoot: string;
    /** Owned workflow context supplies a known Plan name, never association history alone. */
    hostedSession?: HostedSession;
    sessionId?: string;
    managedSessionId?: string;
    segmentId?: string;
    executionId?: string;
    requestId?: string;
    attemptId?: string;
    turnId?: string;
    commandId?: string;
    parentExecutionId?: string;
    parentToolCallId?: string;
    taskId?: string;
    agent?: string;
    agentName?: string;
    provider?: string;
    model?: string;
    backend?: string;
    dispatchKind?: string;
    executionKind?: ExecutionKind;
    mode?: ExecutionMode;
    sourceSurface?: string;
    userInitiated?: boolean;
}

interface ModelUsageTiming {
    startedAt: string | null;
    endedAt: string | null;
    scope: AssociationTimeScope | null;
}

/** Measured model usage, including source timing and aggregation basis when available. */
export interface ModelUsageObservation {
    /** Original source observation instant, when available; never inferred from settlement. */
    observedAt?: string | null;
    sourceId?: string;
    usageKind?: UsageKind;
    provider?: string;
    model?: string;
    inputTokens: number | null;
    outputTokens: number | null;
    /** Reasoning is a subset of outputTokens, not an additional bucket. */
    reasoningTokens?: number | null;
    startedAt?: string | null;
    endedAt?: string | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
    costAmount?: number | null;
    costUsd?: number | null;
    costCurrency?: "USD";
    costSource?: "calculated" | "reported" | "unavailable";
    costAvailability?: MeasurementAvailability;
    measurementAvailability?: MeasurementAvailability;
    unavailableReason?: string | null;
    aggregationBasis?: "turn" | "request" | "alternative";
    inputCacheBasis?: "includes_cache" | "excludes_cache" | "unknown";
    turnId?: string | null;
    requestId?: string;
}

/** Observed context size and capacity at a named point in the execution. */
export interface ContextSnapshotObservation {
    capacity?: number | null;
    currentUsage?: number | null;
    staticCategoryCounts?: {
        systemTokens?: number;
        toolsTokens?: number;
        messagesTokens?: number;
    } | null;
    usageState?: ContextSnapshotUsageState;
    samplingPoint:
        "execution_start" | "execution_end" | "turn_start" | "turn_end" | "before_compaction" | "after_compaction";
}

/** Observed response milestones or duration measurements for one turn or request. */
export interface ResponseLatencyObservation {
    requestStartedAt?: number | null;
    firstResponseAt?: number | null;
    firstVisibleTextAt?: number | null;
    completedAt?: number | null;
    firstResponseLatencyMs?: number | null;
    firstVisibleTextLatencyMs?: number | null;
    totalLatencyMs?: number | null;
    basis?: "backend_turn" | "model_request";
    availability?: MeasurementAvailability;
}

/** Context fields supplied with a separate sampling point, including legacy field names. */
interface ContextSnapshotFields {
    capacityTokens?: number | null;
    currentTokens?: number | null;
    capacity?: number | null;
    currentUsage?: number | null;
    usageState?: ContextSnapshotUsageState;
    staticCategoryCounts?: Record<string, number> | null;
}

type CompactionReason = "manual" | "threshold" | "overflow";
type RetrySource = "auto_retry" | "summarization_retry";

interface OpenToolCall {
    callId: string;
    toolName: string;
    subUsage: string;
    startedAt: number;
    seq: number;
    exposureId?: string;
    args?: ToolCall["arguments"];
}

/** Captures ordered usage and tool observations for one native execution. */
export class ExecutionMetricsRecorder {
    /** Identity shared by this recorder’s observations. */
    readonly recorderId: string;
    /** Identity used to link observations to this execution. */
    readonly executionId: string;
    private readonly projectRoot: string;
    private readonly sessionId?: string;
    private readonly managedSessionId?: string;
    private readonly segmentId?: string;
    private readonly requestId?: string;
    private readonly attemptId?: string;
    private readonly turnId?: string;
    private readonly commandId?: string;
    private readonly parentExecutionId?: string;
    private readonly parentToolCallId?: string;
    private readonly taskId?: string;
    private readonly agent: string;
    private readonly provider?: string;
    private readonly model?: string;
    private readonly backend: string;
    private readonly dispatchKind: string;
    private readonly executionKind: ExecutionKind;
    private readonly mode: ExecutionMode;
    private readonly sourceSurface: string;
    private readonly userInitiated: boolean;
    private historyEpoch: string;
    private collectionEpoch: string;
    private readonly collectionEnabledAtCall: boolean;
    private readonly hostedSession?: HostedSession;

    private seq = 0;
    private startedAt: number;
    private requestStartedAt?: number;
    private currentTurnId?: string;
    private firstResponseAt?: number;
    private firstVisibleTextAt?: number;
    private completedAt?: number;
    private activeExposureId?: string;
    private observedCallCount = 0;
    private missingToolEnds = false;
    private observedContext = false;
    private usageCoverage: MeasurementAvailability = "unavailable";
    private usageIncomplete = false;
    private inventoryCoverage: MeasurementAvailability = "unavailable";
    private openToolCalls = new Map<string, OpenToolCall>();
    private completedToolCallIds = new Set<string>();
    private nativeObservationIds = new Set<string>();
    private reconciledUsageEntryIds = new Set<string>();
    private pendingUsageEntryIds = new Set<string>();
    private piEntryTurnIds = new Map<string, string>();
    private piMessageTiming = new WeakMap<AssistantMessage, ModelUsageTiming>();
    private settled = false;

    /** Capture the current measurement boundary and establish the execution identity. */
    constructor(options: ExecutionRecorderOptions) {
        this.recorderId = `rec_${crypto.randomUUID()}`;
        this.executionId = options.executionId || `exec_${crypto.randomUUID()}`;
        this.projectRoot = options.projectRoot;
        this.hostedSession = options.hostedSession;
        this.sessionId = options.sessionId;
        this.managedSessionId = options.managedSessionId;
        this.segmentId = options.segmentId;
        this.requestId = options.requestId;
        this.attemptId = options.attemptId;
        this.turnId = options.turnId;
        this.commandId = options.commandId;
        this.parentExecutionId = options.parentExecutionId;
        this.parentToolCallId = options.parentToolCallId;
        this.taskId = options.taskId;
        this.agent = options.agent || options.agentName || "unknown";
        this.provider = options.provider;
        this.model = options.model;
        this.backend = options.backend || "pi";
        this.dispatchKind = options.dispatchKind || "interactive";
        this.executionKind = options.executionKind || "root";
        this.mode = options.mode || "foreground";
        this.sourceSurface = options.sourceSurface || "cli";
        this.userInitiated = options.userInitiated === true;
        try {
            this.collectionEnabledAtCall = workflowMetrics.journal.isEnabled(
                getMergedCustomSetting("workflowMetrics", options.projectRoot),
            );
            const state = workflowMetrics.journal.resolveEpoch(
                workflowMetrics.projects.capturePath(options.projectRoot),
                this.collectionEnabledAtCall,
                workflowMetrics.journal.hasEnablementOverride(
                    getCustomSetting("workflowMetrics", "project", options.projectRoot),
                ),
            );
            this.historyEpoch = state.historyEpoch;
            this.collectionEpoch = state.collectionEpoch.id;
        } catch {
            this.historyEpoch = "unavailable";
            this.collectionEpoch = "unavailable";
            this.collectionEnabledAtCall = false;
        }
        this.startedAt = Date.now();
    }

    private nextSeq(): number {
        return this.seq++;
    }

    /** Shared by execution rows and the Session context recorder's own observations. */
    measurementBoundary() {
        return {
            historyEpoch: this.historyEpoch,
            collectionEpoch: this.collectionEpoch,
            collectionEnabledAtCall: this.collectionEnabledAtCall,
        };
    }

    private baseLinks(): Omit<WorkflowMetricV2Input, "category" | "event" | "seq"> {
        return {
            v: 2 as const,
            recorderId: this.recorderId,
            ...this.measurementBoundary(),
            executionId: this.executionId,
            sessionId: this.sessionId ?? null,
            managedSessionId: this.managedSessionId ?? null,
            segmentId: this.segmentId ?? null,
            requestId: this.requestId ?? null,
            attemptId: this.attemptId ?? null,
            turnId: this.currentTurnId ?? this.turnId ?? null,
            commandId: this.commandId ?? null,
            parentExecutionId: this.parentExecutionId ?? null,
            parentToolCallId: this.parentToolCallId ?? null,
            taskId: this.taskId ?? null,
            agent: this.agent,
            ...(this.provider ? { provider: this.provider } : {}),
            ...(this.model ? { model: this.model } : {}),
            backend: this.backend,
            dispatchKind: this.dispatchKind,
            executionKind: this.executionKind,
            mode: this.mode,
        };
    }

    /** Record execution start and adopt the persisted measurement boundary. */
    async recordExecutionStart(): Promise<void> {
        this.startedAt = Date.now();
        const result = await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "execution",
                event: "execution_started",
                seq: this.nextSeq(),
                sourceSurface: this.sourceSurface,
                userInitiated: this.userInitiated,
            },
            this.projectRoot,
        );
        if (result.persisted) {
            if (result.historyEpoch) this.historyEpoch = result.historyEpoch;
            if (result.collectionEpoch) this.collectionEpoch = result.collectionEpoch;
        }
    }

    /** Record the available tool inventory and return its exposure ID. */
    async recordToolExposure(
        tools: readonly ToolExposureObservation[],
        inventoryCoverage: MeasurementAvailability = "complete",
    ): Promise<string> {
        const exposureId = `exp_${crypto.randomUUID()}`;
        this.activeExposureId = exposureId;
        this.inventoryCoverage = inventoryCoverage;
        const totalCount = tools.length;
        let totalSchemaTokens = 0;
        let totalResidentTokens = 0;

        const evaluatedTools = tools.map((tool, index) => {
            const estimates = estimateToolSchemaTokens(tool);
            totalSchemaTokens += estimates.schemaTokens;
            totalResidentTokens += estimates.residentTokens;
            return {
                toolIndex: index,
                toolName: tool.name,
                schemaTokens: estimates.schemaTokens,
                residentTokens: estimates.residentTokens,
            };
        });

        const summarySeq = this.nextSeq();
        const itemSeqs = evaluatedTools.map(() => this.nextSeq());
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "tool_usage",
                event: "tool_exposure_summary",
                seq: summarySeq,
                exposureId,
                toolCount: totalCount,
                estimatorVersion: "1",
                inventoryCoverage,
                totalSchemaTokens,
                totalResidentTokens,
            },
            this.projectRoot,
        );

        // One row per tool keeps inventories larger than 40 complete.
        for (const [index, item] of evaluatedTools.entries()) {
            await workflowMetrics.recording.record(
                {
                    ...this.baseLinks(),
                    category: "tool_usage",
                    event: "tool_exposure",
                    seq: itemSeqs[index],
                    exposureId,
                    toolIndex: item.toolIndex,
                    toolName: item.toolName,
                    schemaTokens: item.schemaTokens,
                    residentTokens: item.residentTokens,
                    totalCount,
                },
                this.projectRoot,
            );
        }

        return exposureId;
    }

    /** The bridge's committed messages are its authoritative call observations. */
    async recordBridgeMessage(message: SessionMessageEntry["message"]): Promise<void> {
        if (message.role === "assistant") {
            for (const part of message.content) {
                if (part.type === "toolCall") await this.recordToolStart(part.id, part.name, part.arguments);
            }
        } else if (message.role === "toolResult") {
            const reason =
                message.details &&
                typeof message.details === "object" &&
                "reason" in message.details &&
                typeof message.details.reason === "string"
                    ? message.details.reason
                    : null;
            const outcome =
                reason === "aborted"
                    ? "canceled"
                    : reason && reason !== "execution_error"
                      ? "rejected"
                      : message.isError
                        ? "error"
                        : "success";
            await this.recordToolFinish(message.toolCallId, message.toolName, {
                outcome,
                isError: message.isError,
                reason:
                    reason === "aborted"
                        ? "aborted"
                        : reason === "execution_error"
                          ? "execution_error"
                          : reason?.startsWith("invalid arguments")
                            ? "invalid_arguments"
                            : reason?.includes("closed the gate")
                              ? "gate_closed"
                              : reason
                                ? "rejected"
                                : undefined,
                result: message,
            });
        }
    }

    /** Record an unpaired native observation once for a known call or step. */
    async recordNativeToolInfo(observation: {
        toolName?: string;
        callId?: string;
        stepIndex?: number;
        status?: "success" | "error";
    }): Promise<void> {
        const identity =
            observation.callId ?? (observation.stepIndex !== undefined ? `step_${observation.stepIndex}` : null);
        if (
            identity &&
            (this.nativeObservationIds.has(identity) ||
                this.openToolCalls.has(identity) ||
                this.completedToolCallIds.has(identity))
        )
            return;
        if (identity) this.nativeObservationIds.add(identity);
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "tool_usage",
                event: "native_tool_observed",
                seq: this.nextSeq(),
                callId: observation.callId ?? null,
                stepIndex: observation.stepIndex ?? null,
                toolName: observation.toolName ?? "unknown",
                status: observation.status ?? null,
            },
            this.projectRoot,
        );
    }

    /** Begin a tool call and reserve sequence positions for its safe operation labels. */
    async recordToolStart(callId: string, toolName: string, args?: ToolCall["arguments"]): Promise<void> {
        if (!callId || this.settled || this.openToolCalls.has(callId) || this.completedToolCallIds.has(callId)) return;
        const subUsage = classifyToolSubUsage(toolName, args);
        const seq = this.nextSeq();
        const exposureId = this.activeExposureId;

        this.openToolCalls.set(callId, {
            callId,
            toolName,
            subUsage,
            startedAt: Date.now(),
            seq,
            exposureId,
            args,
        });
        this.observedCallCount++;

        // Capture child observations before any asynchronous write can interleave with this call.
        const command =
            toolName === "bash" && args && typeof args === "object" && typeof args.command === "string"
                ? args.command
                : "";
        const labels = toolName === "bash" ? normalizeBashCommand(command) : [];
        const memoryOp = toolName.startsWith("memory") ? classifyMemoryOperation(toolName, args) : null;
        const operationSeqs = Array.from({ length: labels.length + (memoryOp ? 1 : 0) }, () => this.nextSeq());

        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "tool_usage",
                event: "tool_call_started",
                seq,
                callId,
                exposureId,
                toolName,
                subUsage,
            },
            this.projectRoot,
        );

        if (toolName === "bash") {
            for (let i = 0; i < labels.length; i++) {
                await workflowMetrics.recording.record(
                    {
                        ...this.baseLinks(),
                        category: "tool_usage",
                        event: "tool_operation",
                        seq: operationSeqs[i],
                        parentCallId: callId,
                        operationIndex: i,
                        operationKind: "bash_command",
                        commandLabel: labels[i],
                    },
                    this.projectRoot,
                );
            }
        } else if (memoryOp) {
            await workflowMetrics.recording.record(
                {
                    ...this.baseLinks(),
                    category: "tool_usage",
                    event: "tool_operation",
                    seq: operationSeqs[0],
                    parentCallId: callId,
                    operationIndex: 0,
                    operationKind: "memory",
                    action: memoryOp.action,
                    scope: memoryOp.scope,
                },
                this.projectRoot,
            );
        }
    }

    /** Close a recorded tool call with its outcome, result sizes, and observed batch child statuses. */
    async recordToolFinish(
        callId: string,
        toolName: string,
        options: {
            outcome?: ToolCallOutcome;
            reason?: string;
            isError?: boolean;
            durationMs?: number | null;
            result?: ToolResultObservation;
            truncated?: boolean | null;
            args?: ToolCall["arguments"];
        } = {},
    ): Promise<void> {
        if (!callId || this.settled || this.completedToolCallIds.has(callId)) return;
        const open = this.openToolCalls.get(callId);
        if (!open) return;
        this.openToolCalls.delete(callId);
        this.completedToolCallIds.add(callId);

        const now = Date.now();
        const durationMs =
            options.durationMs !== undefined ? options.durationMs : open ? Math.max(0, now - open.startedAt) : null;

        const subUsage = open?.subUsage || classifyToolSubUsage(toolName, options.args);
        const exposureId = open?.exposureId || this.activeExposureId;

        let outcome: ToolCallOutcome = options.outcome || (options.isError ? "error" : "success");
        if (options.isError && outcome !== "rejected" && outcome !== "canceled") {
            outcome = "error";
        }

        const effectiveToolName = toolName || open?.toolName || "unknown";

        // Calculate result sizes
        const { resultBytes, resultTokens, imageCount, truncated } = evaluateToolResultMetrics(
            options.result,
            options.truncated,
        );

        const batchOps =
            effectiveToolName === "code_batch"
                ? extractCodeBatchOperations(options.args ?? open.args, options.result)
                : [];
        const operationSeqs = batchOps.map(() => this.nextSeq());
        const finishSeq = this.nextSeq();
        if (batchOps.length > 0) {
            for (let i = 0; i < batchOps.length; i++) {
                const op = batchOps[i];
                await workflowMetrics.recording.record(
                    {
                        ...this.baseLinks(),
                        category: "tool_usage",
                        event: "tool_operation",
                        seq: operationSeqs[i],
                        parentCallId: callId,
                        operationIndex: i,
                        operationKind: "code_batch",
                        batchKind: op.batchKind,
                        status: op.status,
                        truncated: op.truncated,
                    },
                    this.projectRoot,
                );
            }
        }

        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "tool_usage",
                event: "tool_call_finished",
                seq: finishSeq,
                callId,
                exposureId,
                toolName: effectiveToolName,
                subUsage,
                outcome,
                reason: options.reason || (outcome === "error" ? "returned_error" : "completed"),
                durationMs,
                resultBytes,
                resultTokens,
                imageCount,
                truncated,
                isError: outcome === "error" || outcome === "rejected",
            },
            this.projectRoot,
        );
    }

    /** The start observed for the active turn, never an execution or settlement fallback. */
    getObservedTurnStartedAt(): string | null {
        return this.currentTurnId && this.requestStartedAt !== undefined
            ? new Date(this.requestStartedAt).toISOString()
            : null;
    }

    /** Pi persists this same message object after message_end. Keep its own observed edges. */
    recordPiAssistantMessageEnd(message: AssistantMessage): void {
        const startedAt = this.getObservedTurnStartedAt();
        this.piMessageTiming.set(message, {
            startedAt,
            endedAt: new Date().toISOString(),
            scope: this.modelUsageScope(
                startedAt ?? (Number.isFinite(message.timestamp) ? (new Date(message.timestamp).toJSON() ?? "") : ""),
            ),
        });
    }

    /** Associate persisted Pi entries with the turn that produced them before settlement. */
    associatePiTurnEntries(entries: SessionEntry[], priorIds: Set<string>): void {
        if (!this.currentTurnId) return;
        for (const entry of entries) {
            if (!priorIds.has(entry.id)) this.piEntryTurnIds.set(entry.id, this.currentTurnId);
        }
    }

    /** Reconcile only entries appended during this operation, including failed turns. */
    async reconcilePiEntries(entries: SessionEntry[], priorIds: Set<string>): Promise<void> {
        for (const entry of entries) {
            if (priorIds.has(entry.id)) continue;
            let usage: Usage | undefined;
            let usageKind: UsageKind = "turn";
            let provider = this.provider;
            let model = this.model;
            if (entry.type === "usage") {
                usage = entry.usage;
                usageKind = "standalone";
                provider = entry.provider;
                model = entry.model;
            } else if (entry.type === "compaction" || entry.type === "branch_summary") {
                usage = entry.usage;
                usageKind = entry.type === "compaction" ? "compaction" : "summary";
            } else if (
                entry.type === "message" &&
                (entry.message.role === "assistant" || entry.message.role === "toolResult")
            ) {
                usage = entry.message.usage;
                usageKind = entry.message.role === "assistant" ? "turn" : "request";
                if (entry.message.role === "assistant") {
                    provider = entry.message.provider;
                    model = entry.message.model;
                }
            }
            if (!usage) continue;
            const timing =
                entry.type === "message" && entry.message.role === "assistant"
                    ? this.piMessageTiming.get(entry.message)
                    : undefined;
            // Pi's message timestamp is request start. The persisted entry is written at completion.
            const observedAt = workflowMetrics.export.normalizeObservedTime(timing?.endedAt ?? entry.timestamp);
            await this.recordModelUsage(
                {
                    observedAt,
                    startedAt: timing?.startedAt ?? null,
                    endedAt: timing?.endedAt ?? null,
                    sourceId: entry.id,
                    usageKind,
                    provider,
                    model,
                    inputTokens: typeof usage.input === "number" ? usage.input : null,
                    outputTokens: typeof usage.output === "number" ? usage.output : null,
                    reasoningTokens: typeof usage.reasoning === "number" ? usage.reasoning : null,
                    cacheReadTokens: typeof usage.cacheRead === "number" ? usage.cacheRead : null,
                    cacheWriteTokens: typeof usage.cacheWrite === "number" ? usage.cacheWrite : null,
                    costAmount: typeof usage.cost?.total === "number" ? usage.cost.total : null,
                    costSource: typeof usage.cost?.total === "number" ? "calculated" : "unavailable",
                    costAvailability: typeof usage.cost?.total === "number" ? "complete" : "unavailable",
                    inputCacheBasis: "excludes_cache",
                    aggregationBasis: usageKind === "request" ? "request" : "turn",
                    turnId: this.piEntryTurnIds.get(entry.id) ?? null,
                },
                timing
                    ? timing.scope
                    : this.modelUsageScope(
                          entry.type === "message" && entry.message.role === "assistant"
                              ? Number.isFinite(entry.message.timestamp)
                                  ? (new Date(entry.message.timestamp).toJSON() ?? "")
                                  : ""
                              : (observedAt ?? ""),
                      ),
            );
        }
    }

    /** Snapshot only useful model boundaries; tool events do not read Session manifests. */
    private modelUsageScope(ts: string): AssociationTimeScope | null {
        const planName =
            this.hostedSession?.getActiveExecutionWorkflow()?.planName ||
            this.hostedSession?.getWorkflowContext()?.planName;
        return this.segmentId && planName ? { segmentId: this.segmentId, ts, planName } : null;
    }

    /** Record measured usage once for its source and link it to the committed Plan when available. */
    async recordModelUsage(
        usage: ModelUsageObservation,
        scope: AssociationTimeScope | null = this.modelUsageScope(
            usage.startedAt ??
                (usage.observedAt === undefined
                    ? undefined
                    : (workflowMetrics.export.normalizeObservedTime(usage.observedAt ?? "") ?? "")) ??
                this.getObservedTurnStartedAt() ??
                usage.endedAt ??
                new Date().toISOString(),
        ),
    ): Promise<void> {
        const sourceId = usage.sourceId || `usage_${crypto.randomUUID()}`;
        const availability =
            usage.measurementAvailability ||
            (usage.inputTokens === null && usage.outputTokens === null
                ? "unavailable"
                : usage.inputTokens === null ||
                    usage.outputTokens === null ||
                    usage.cacheReadTokens == null ||
                    usage.cacheWriteTokens == null
                  ? "partial"
                  : "complete");
        if (this.reconciledUsageEntryIds.has(sourceId) || this.pendingUsageEntryIds.has(sourceId)) return;
        this.pendingUsageEntryIds.add(sourceId);

        let planId: string | undefined;
        const managed = this.hostedSession?.getManagedMetadata();
        if (
            scope &&
            scope.segmentId === this.segmentId &&
            managed?.projectId &&
            managed.runwieldSessionId === this.managedSessionId
        ) {
            planId = readCommittedSessionPlanIdAtTime(managed.runwieldSessionId, scope, managed.projectId);
        }
        const costAmount = usage.costAmount ?? usage.costUsd ?? null;
        const result = await workflowMetrics.recording
            .record(
                {
                    ...this.baseLinks(),
                    category: "model_usage",
                    event: "model_usage",
                    ts:
                        workflowMetrics.export.normalizeObservedTime(usage.observedAt ?? usage.endedAt ?? "") ??
                        undefined,
                    ...(planId ? { planId } : {}),
                    seq: this.nextSeq(),
                    sourceId,
                    usageKind: usage.usageKind || "turn",
                    provider: usage.provider || this.provider,
                    model: usage.model || this.model,
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                    reasoningTokens: usage.reasoningTokens ?? null,
                    startedAt: usage.startedAt ?? null,
                    endedAt: usage.endedAt ?? null,
                    cacheReadTokens: usage.cacheReadTokens ?? null,
                    cacheWriteTokens: usage.cacheWriteTokens ?? null,
                    costAmount,
                    costCurrency: usage.costCurrency || "USD",
                    costSource: usage.costSource || (costAmount != null ? "calculated" : "unavailable"),
                    costAvailability: usage.costAvailability,
                    measurementAvailability: availability,
                    unavailableReason: usage.unavailableReason ?? null,
                    aggregationBasis: usage.aggregationBasis || "turn",
                    inputCacheBasis: usage.inputCacheBasis || "unknown",
                    turnId: usage.turnId !== undefined ? usage.turnId : (this.currentTurnId ?? this.turnId ?? null),
                    requestId: usage.requestId || this.requestId,
                },
                this.projectRoot,
            )
            .finally(() => this.pendingUsageEntryIds.delete(sourceId));
        if (result.persisted) {
            this.reconciledUsageEntryIds.add(sourceId);
            if (availability !== "complete") this.usageIncomplete = true;
            if (availability !== "unavailable") this.usageCoverage = this.usageIncomplete ? "partial" : "complete";
            else if (this.usageCoverage === "complete") this.usageCoverage = "partial";
        } else {
            // A lost observation stays visible even if a later retry succeeds.
            this.usageIncomplete = true;
            if (this.usageCoverage !== "unavailable") this.usageCoverage = "partial";
        }
    }

    /** Record measured or estimated context without retaining its content. */
    async recordContextSnapshot(
        samplingPointOrSnapshot: ContextSnapshotObservation | ContextSnapshotObservation["samplingPoint"],
        maybeSnapshot?: ContextSnapshotFields,
    ): Promise<void> {
        let samplingPoint: ContextSnapshotObservation["samplingPoint"] = "turn_end";
        let capacity: number | null = null;
        let currentUsage: number | null = null;
        let usageState: ContextSnapshotUsageState = "normal";
        let staticCategoryCounts: Record<string, number> | null = null;

        if (typeof samplingPointOrSnapshot === "string") {
            samplingPoint = samplingPointOrSnapshot;
            if (maybeSnapshot) {
                capacity = maybeSnapshot.capacity ?? maybeSnapshot.capacityTokens ?? null;
                currentUsage = maybeSnapshot.currentUsage ?? maybeSnapshot.currentTokens ?? null;
                usageState = maybeSnapshot.usageState || "normal";
                staticCategoryCounts = maybeSnapshot.staticCategoryCounts ?? null;
            }
        } else {
            const snap = samplingPointOrSnapshot;
            samplingPoint = snap.samplingPoint;
            capacity = snap.capacity ?? null;
            currentUsage = snap.currentUsage ?? null;
            usageState = snap.usageState || "normal";
            staticCategoryCounts = snap.staticCategoryCounts ?? null;
        }

        if (currentUsage !== null && capacity !== null) this.observedContext = true;
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "context",
                event: "context_snapshot",
                seq: this.nextSeq(),
                capacity,
                currentUsage,
                staticCategoryCounts,
                usageState,
                samplingPoint,
            },
            this.projectRoot,
        );
    }

    private async recordCompactionStart(options: {
        reason: CompactionReason;
        beforeTokens?: number | null;
    }): Promise<void> {
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "context",
                event: "compaction_started",
                seq: this.nextSeq(),
                reason: options.reason,
                beforeTokens: options.beforeTokens ?? null,
            },
            this.projectRoot,
        );
    }

    private async recordCompactionFinish(options: {
        outcome: "succeeded" | "failed" | "canceled";
        beforeTokens?: number | null;
        afterTokens?: number | null;
        durationMs?: number | null;
    }): Promise<void> {
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "context",
                event: "compaction_finished",
                seq: this.nextSeq(),
                outcome: options.outcome,
                beforeTokens: options.beforeTokens ?? null,
                afterTokens: options.afterTokens ?? null,
                durationMs: options.durationMs ?? null,
            },
            this.projectRoot,
        );
    }

    /** Record the start or outcome of a context compaction. */
    async recordCompaction(options: {
        reason?: CompactionReason;
        phase?: "start" | "end" | "finish";
        outcome?: "succeeded" | "failed" | "canceled" | "error" | "success";
        tokensBefore?: number | null;
        tokensAfter?: number | null;
        beforeTokens?: number | null;
        afterTokens?: number | null;
        durationMs?: number;
    }): Promise<void> {
        if (options.phase === "start") {
            const reason = options.reason === "manual" || options.reason === "overflow" ? options.reason : "threshold";
            await this.recordCompactionStart({
                reason,
                beforeTokens: options.tokensBefore ?? options.beforeTokens ?? null,
            });
            return;
        }

        let outcome: "succeeded" | "failed" | "canceled" = "succeeded";
        if (options.outcome === "canceled") outcome = "canceled";
        else if (options.outcome === "failed" || options.outcome === "error") outcome = "failed";

        await this.recordCompactionFinish({
            outcome,
            beforeTokens: options.tokensBefore ?? options.beforeTokens ?? null,
            afterTokens: options.tokensAfter ?? options.afterTokens ?? null,
            durationMs: options.durationMs ?? null,
        });
    }

    /** Record the attempt number, limit, and delay before a retry. */
    async recordRetryStart(options: {
        retrySource: RetrySource;
        attempt: number;
        maxAttempts: number;
        delayMs: number;
    }): Promise<void> {
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "execution",
                event: "retry_started",
                seq: this.nextSeq(),
                retrySource: options.retrySource,
                attempt: options.attempt,
                maxAttempts: options.maxAttempts,
                delayMs: options.delayMs,
            },
            this.projectRoot,
        );
    }

    /** Record the observed outcome of a retry attempt. */
    async recordRetryFinish(options: {
        retrySource: RetrySource;
        attempt: number;
        outcome: "succeeded" | "failed" | "canceled";
        reason?: string | null;
    }): Promise<void> {
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "execution",
                event: "retry_finished",
                seq: this.nextSeq(),
                retrySource: options.retrySource,
                attempt: options.attempt,
                outcome: options.outcome,
                reason: options.reason ?? null,
            },
            this.projectRoot,
        );
    }

    /** Record a retry start or outcome and map model retries to the journal source. */
    async recordRetry(options: {
        retrySource?: "model" | RetrySource;
        attempt: number;
        maxAttempts?: number;
        delayMs?: number;
        outcome?: "succeeded" | "failed" | "canceled" | "success";
        reason?: string | null;
        finalError?: string | null;
    }): Promise<void> {
        const source = options.retrySource === "summarization_retry" ? "summarization_retry" : "auto_retry";
        if (options.outcome) {
            const outcome =
                options.outcome === "canceled"
                    ? "canceled"
                    : options.outcome === "success" || options.outcome === "succeeded"
                      ? "succeeded"
                      : "failed";
            await this.recordRetryFinish({
                retrySource: source,
                attempt: options.attempt,
                outcome,
                reason: options.reason || options.finalError || null,
            });
        } else {
            await this.recordRetryStart({
                retrySource: source,
                attempt: options.attempt,
                maxAttempts: options.maxAttempts || 3,
                delayMs: options.delayMs || 0,
            });
        }
    }

    /** Track live turn milestones or record an explicit latency measurement. */
    async recordResponseLatency(
        latencyOrPhase: ResponseLatencyObservation | "turn_start" | "first_response" | "first_text" | "turn_finish",
    ): Promise<void> {
        if (typeof latencyOrPhase === "string") {
            const now = Date.now();
            if (latencyOrPhase === "turn_start") {
                this.currentTurnId = this.turnId ?? `turn_${crypto.randomUUID()}`;
                this.requestStartedAt = now;
                this.firstResponseAt = undefined;
                this.firstVisibleTextAt = undefined;
                this.completedAt = undefined;
                return;
            }
            if (latencyOrPhase === "first_response") {
                if (!this.firstResponseAt) this.firstResponseAt = now;
                return;
            }
            if (latencyOrPhase === "first_text") {
                if (!this.firstVisibleTextAt) this.firstVisibleTextAt = now;
                if (!this.firstResponseAt) this.firstResponseAt = now;
                return;
            }
            if (latencyOrPhase === "turn_finish") {
                this.completedAt = now;
                const started = this.requestStartedAt || this.startedAt;
                const firstResp = this.firstResponseAt ?? null;
                const firstText = this.firstVisibleTextAt ?? null;
                const firstResponseLatencyMs = firstResp === null ? null : Math.max(0, firstResp - started);
                const firstVisibleTextLatencyMs = firstText === null ? null : Math.max(0, firstText - started);
                const totalLatencyMs = Math.max(0, now - started);
                // Retire this turn before the asynchronous write; a subsequent turn may start meanwhile.
                const links = this.baseLinks();
                this.currentTurnId = undefined;

                await workflowMetrics.recording.record(
                    {
                        ...links,
                        category: "execution",
                        event: "response_latency",
                        seq: this.nextSeq(),
                        requestStartedAt: started,
                        firstResponseAt: firstResp,
                        firstVisibleTextAt: firstText,
                        completedAt: now,
                        firstResponseLatencyMs,
                        firstVisibleTextLatencyMs,
                        totalLatencyMs,
                        basis: "backend_turn",
                        availability: firstResp !== null && firstText !== null ? "complete" : "partial",
                    },
                    this.projectRoot,
                );
                return;
            }
        }

        const latency = latencyOrPhase as ResponseLatencyObservation;
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "execution",
                event: "response_latency",
                seq: this.nextSeq(),
                requestStartedAt: latency.requestStartedAt ?? null,
                firstResponseAt: latency.firstResponseAt ?? null,
                firstVisibleTextAt: latency.firstVisibleTextAt ?? null,
                completedAt: latency.completedAt ?? null,
                firstResponseLatencyMs: latency.firstResponseLatencyMs ?? null,
                firstVisibleTextLatencyMs: latency.firstVisibleTextLatencyMs ?? null,
                totalLatencyMs: latency.totalLatencyMs ?? null,
                basis: latency.basis || "backend_turn",
                availability: latency.availability || "complete",
            },
            this.projectRoot,
        );
    }

    /** Close outstanding tool calls, record final coverage, and drain pending journal writes. */
    async settleExecution(outcome: ExecutionOutcome = "succeeded", reason = "completed"): Promise<void> {
        if (this.settled) return;
        this.settled = true;

        // Settle any unclosed tool calls as canceled or incomplete
        this.missingToolEnds = this.openToolCalls.size > 0;
        for (const [callId, open] of this.openToolCalls.entries()) {
            this.completedToolCallIds.add(callId);
            await workflowMetrics.recording.record(
                {
                    ...this.baseLinks(),
                    category: "tool_usage",
                    event: "tool_call_finished",
                    seq: this.nextSeq(),
                    callId,
                    exposureId: open.exposureId,
                    toolName: open.toolName,
                    subUsage: open.subUsage,
                    outcome: outcome === "canceled" ? "canceled" : "incomplete",
                    reason: outcome === "canceled" ? "execution_canceled" : "execution_settled",
                    durationMs: Math.max(0, Date.now() - open.startedAt),
                    resultBytes: null,
                    resultTokens: null,
                    imageCount: 0,
                    truncated: null,
                    isError: outcome !== "succeeded",
                },
                this.projectRoot,
            );
        }
        this.openToolCalls.clear();

        const elapsedMs = Math.max(0, Date.now() - this.startedAt);
        await workflowMetrics.recording.record(
            {
                ...this.baseLinks(),
                category: "execution",
                event: "execution_finished",
                seq: this.nextSeq(),
                outcome,
                reason,
                elapsedMs,
                callCount: this.observedCallCount,
                coverage: {
                    tools:
                        this.inventoryCoverage === "unavailable" && this.observedCallCount === 0
                            ? "unavailable"
                            : this.missingToolEnds || this.inventoryCoverage !== "complete"
                              ? "partial"
                              : "complete",
                    usage: this.usageCoverage,
                    context: this.observedContext ? "partial" : "unavailable",
                },
            },
            this.projectRoot,
        );

        await this.drain();
    }

    private async drain(): Promise<void> {
        await workflowMetrics.recording.drain();
    }
}
