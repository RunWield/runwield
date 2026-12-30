import type { EpicFindingDecision } from "@runwield/plan-lifecycle";
import type { ToolResult } from "@runwield/pi-ai/turn";
import type { ComponentProps, ToggleEvent } from "react";
import type { RuntimeMessageImage } from "@runwield/session-runtime/events";
import type { DeliveryReport, DeliveryReportArtifact } from "@runwield/workflow/delivery-report";

import type { CurrentPairCheckpoint, PairCheckpointReport } from "@runwield/session-runtime/pair-checkpoints";
import type { RuntimeInteractionOption, RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import type {
    RuntimeStatusArtifactLink,
    RuntimeUsage,
    RuntimeValidationProgress,
} from "@runwield/session-runtime/events";
import { DeliveryReportCard } from "./DeliveryReportCard.tsx";
import { useEffect, useRef, useState } from "react";
import { WORKFLOW_TOOL_NAMES } from "@runwield/workflow-presentation/tools";
import {
    isApprovalAcceptedValue,
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
} from "@runwield/session-runtime/interactions";
import { MarkdownView } from "./MarkdownView.tsx";
import { SessionQuestionForm } from "./SessionQuestionForm.tsx";
import { RunWieldLink, RunWieldThinkingDots } from "@runwield/design-system/components/react/RunWieldPrimitives";

type TimelineSource = "committed" | "transient";
type TimelineKind =
    | "workflow"
    | "message"
    | "thinking"
    | "busy"
    | "tool"
    | "status"
    | "usage"
    | "activity"
    | "interaction"
    | "plan-review"
    | "code-review"
    | "interruption"
    | "system-event"
    | "delivery-report";

interface TimelinePlanReview {
    planId?: string;
    planName?: string;
    classification?: string;
    expectedStatus?: string | null;
    expectedRevision?: string | null;
}

interface TimelineCodeReview {
    planName?: string;
}

interface TimelineArtifactReview {
    kind?: string;
}

type TimelineChoice = Partial<RuntimeInteractionOption> | string;
export type TimelineAnswer = Parameters<NonNullable<ComponentProps<typeof SessionQuestionForm>["onResponse"]>>[0];

export interface TimelineInteractionRequest extends Partial<Omit<RuntimeInteractionRequest, "type" | "options">> {
    type?: string;
    options?: TimelineChoice[];
    planReview?: TimelinePlanReview | null;
    codeReview?: TimelineCodeReview | null;
    artifactReview?: TimelineArtifactReview | null;
}

type TimelineUsage = Partial<Pick<RuntimeUsage, "inputTokens" | "outputTokens">>;

type TimelineValidationProgress = Pick<RuntimeValidationProgress, "deliveryReport">;

export interface TimelineEvent {
    type?: string;
    busy?: boolean;
    busyLines?: readonly string[];
    messageId?: string;
    toolCallId?: string;
    eventId?: string;
    timestamp?: string;
    segmentOrdinal?: number;
    segmentKind?: string;
    agentName?: string;
    text?: string;
    images?: RuntimeMessageImage[];
    workflowMessage?: string;
    delta?: string;
    toolName?: string;
    title?: string;
    details?: ToolResult["details"];
    output?: string;
    isError?: boolean;
    interactionType?: string;
    interactionId?: string;
    prompt?: string;
    review?: TimelinePlanReview;
    message?: string;
    outcome?: string;
    validationProgress?: TimelineValidationProgress;
    artifactLink?: RuntimeStatusArtifactLink;
    header?: string;
    messageAlreadyReported?: boolean;
    level?: string;
    usage?: TimelineUsage;
}

interface WorkflowFinding {
    title?: string;
    requirement?: string;
    evidence?: string;
}

interface WorkflowAdvisory {
    title?: string;
    detail?: string;
}

interface SavedPlanDeviation {
    supersededRequirement?: string;
    replacementRequirement?: string;
    reason?: string;
    approvedAt?: string;
}

interface PlanDeviationDetails extends SavedPlanDeviation {
    entry?: SavedPlanDeviation;
    epicName?: string;
    findingDecisions?: EpicFindingDecision[];
}

type PairCheckpointDetails = Partial<PairCheckpointReport & Pick<CurrentPairCheckpoint["report"], "checkpointNumber">>;

interface WorkflowToolDetails extends PlanDeviationDetails, PairCheckpointDetails {
    artifact?: Pick<DeliveryReportArtifact, "artifactId" | "title">;
    routingIntent?: string;
    classification?: string;
    workKind?: string;
    complexity?: string;
    title?: string;
    deviationsFromPlan?: string;
    deferredWork?: string;
    outOfScope?: string;
    futurePlanningNotes?: string;
    checklistMarkdown?: string;
    planName?: string;
    outcome?: string;
    message?: string;
    feedback?: string;
    artifactPath?: string;
    findings?: WorkflowFinding[];
    advisories?: WorkflowAdvisory[];
}

export interface TimelineItem {
    kind: TimelineKind;
    key?: string;
    source?: TimelineSource;
    role?: string;
    timestamp?: string;
    orderTimestamp?: string;
    agentName?: string;
    text?: string;
    title?: string;
    markdown?: string;
    workflowMessage?: string;
    toolCallId?: string;
    semanticMessage?: boolean;
    status?: string;
    images?: RuntimeMessageImage[];
    done?: boolean;
    output?: string;
    toolName?: string;
    orderCompleted?: boolean;
    details?: WorkflowToolDetails;
    interactionId?: string;
    operationId?: string;
    request?: TimelineInteractionRequest;
    reviewUrl?: string | null;
    onAnswer?: (response: TimelineAnswer) => Promise<void> | void;
    report?: DeliveryReport;
    artifactLink?: RuntimeStatusArtifactLink;
    header?: string;
    level?: string;
    segmentKind?: string;
    lines?: string[];
    footerText?: string;
    completedTimestamp?: string;
    busyLines?: readonly string[];
    count?: number;
    items?: TimelineItem[];
}

interface TimelineSystemItem extends TimelineItem {
    text: string;
}

interface TimelineReducerOptions {
    source?: TimelineSource;
    startIndex?: number;
}

interface TimelineItemProps {
    item: TimelineItem;
}

interface SessionActivityRowProps extends TimelineItemProps {
    groupOpen: boolean;
}

interface SessionImageProps {
    image: RuntimeMessageImage;
    label: string;
}

export interface SessionTimelineProps {
    items?: TimelineItem[];
    events?: TimelineEvent[];
    emptyMessage?: string;
    sessionPath?: string;
    onRetryWorkRecord?: ComponentProps<typeof DeliveryReportCard>["onRetryWorkRecord"];
}

const MESSAGE_TYPES = new Set([
    "workflow",
    "message",
    "thinking",
    "busy",
    "tool",
    "status",
    "usage",
    "activity",
    "interaction",
    "plan-review",
    "code-review",
    "interruption",
    "system-event",
    "delivery-report",
]);

// Tool and event payloads can come from earlier Workspace clients and saved Sessions.
function asRecord<Fields>(value: unknown): Partial<Fields> {
    return value && typeof value === "object" ? (value as Partial<Fields>) : {};
}

function text<Value>(value: Value) {
    return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

export function displayAgentName(agentName: string) {
    const trimmed = agentName.trim();
    if (!trimmed) return "Ideator";
    const agentLabels: Record<string, string> = {
        "frontend-engineer": "Frontend Engineer",
        "plan-engineer": "Plan Engineer",
        "reviewer-feedback-engineer": "Validation Repair Engineer",
        "record-plan-deviation": "Plan Deviation",
    };
    const pinned = agentLabels[trimmed];
    if (pinned) return pinned;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmed)) return trimmed;
    return trimmed
        .split("-")
        .map((part) => (part ? `${part[0].toUpperCase()}${part.slice(1)}` : ""))
        .join(" ");
}

export function formatSessionTimelineTime(timestamp: string | undefined) {
    const date = new Date(text(timestamp));
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).toLowerCase().replace(" ", "");
}

function compactCompletedActivity(rawItems: TimelineItem[]) {
    const compacted: TimelineItem[] = [];
    let activity: TimelineItem[] = [];
    const isCompletedActivity = (item: TimelineItem) =>
        (item.kind === "tool" && ["completed", "failed"].includes(text(item.status))) ||
        (item.kind === "thinking" && item.done === true);
    const flushActivity = () => {
        if (!activity.length) return;
        if (activity.length === 1) {
            compacted.push(activity[0]);
        } else {
            compacted.push({
                kind: "activity",
                key: `activity:${activity[0]?.key || compacted.length}`,
                title: "Activity",
                count: activity.length,
                source: activity.some((item) => item.source === "transient") ? "transient" : "committed",
                timestamp: activity.at(-1)?.timestamp || activity[0]?.timestamp || "",
                items: activity,
            });
        }
        activity = [];
    };
    for (const item of rawItems) {
        if (isCompletedActivity(item)) {
            activity.push(item);
            continue;
        }
        flushActivity();
        compacted.push(item);
    }
    compacted.push(...activity);
    return compacted;
}

export function reduceSessionEvents(events: TimelineEvent[], options: TimelineReducerOptions = {}): TimelineItem[] {
    const items: TimelineItem[] = [];
    const byKey: Map<string, TimelineItem> = new Map();
    const source = options.source || "committed";
    const startIndex = options.startIndex || 0;
    let busy = false;
    let lastSegmentKey: string | null = null;
    let currentBusyLines: readonly string[] | undefined = undefined;
    let lastAssistantMessage: TimelineItem | null = null;
    const ensure = (key: string, item: TimelineItem) => {
        const existing = byKey.get(key);
        if (existing) return existing;
        byKey.set(key, item);
        item.orderTimestamp = item.timestamp;
        items.push(item);
        return item;
    };
    const appendSystemEvent = (item: TimelineSystemItem) => {
        const previous = items.at(-1);
        if (
            previous?.kind === "system-event" &&
            !previous.artifactLink &&
            !item.artifactLink &&
            previous.header === item.header &&
            previous.level === item.level &&
            previous.source === item.source
        ) {
            previous.lines = [...(Array.isArray(previous.lines) ? previous.lines : [previous.text!]), item.text];
            previous.text = previous.lines.join("\n");
            if (item.timestamp) previous.timestamp = item.timestamp;
            return previous;
        }
        item.orderTimestamp = item.timestamp;
        item.lines = [item.text];
        items.push(item);
        return item;
    };

    events.forEach((raw, index) => {
        const event = asRecord<TimelineEvent>(raw);
        const type = text(event.type);
        if (type === "busy_changed") {
            busy = event.busy === true;
            return;
        }
        if (type === "agent_changed") {
            currentBusyLines =
                Array.isArray(event.busyLines) && event.busyLines.length > 0 ? event.busyLines : undefined;
            return;
        }
        const id = text(event.messageId || event.toolCallId || event.eventId || `${source}:${startIndex + index}`);
        const timestamp = text(event.timestamp);
        const segmentOrdinal = Number.isInteger(event.segmentOrdinal) ? event.segmentOrdinal : null;
        const segmentKind = text(event.segmentKind || "session");
        const segmentKey = segmentOrdinal === null ? null : `${segmentOrdinal}:${segmentKind}`;
        if (segmentKey && lastSegmentKey && segmentKey !== lastSegmentKey) {
            const label =
                text(event.agentName) ||
                (segmentKind === "planning"
                    ? "Planner"
                    : segmentKind === "execution"
                      ? "Plan Engineer"
                      : segmentKind === "semantic_repair"
                        ? "Semantic Repair"
                        : segmentKind === "validation_repair"
                          ? "Validation Repair"
                          : "Session");
            appendSystemEvent({
                kind: "system-event",
                key: `segment:${segmentKey}`,
                header: "Segment",
                text: label,
                level: "info",
                segmentKind,
                timestamp,
                source,
            });
        }
        if (segmentKey) lastSegmentKey = segmentKey;
        if (type === "user_message") {
            ensure(`user:${id}`, {
                kind: "message",
                role: "user",
                key: event.eventId || `user:${id}`,
                text: text(event.text),
                images: Array.isArray(event.images) ? event.images : [],
                timestamp,
                source,
            });
            lastAssistantMessage = null;
            return;
        }
        if (type === "assistant_text_delta") {
            if (event.workflowMessage) {
                const workflowMessage =
                    event.workflowMessage === "manual_qa_checklist"
                        ? "manual_qa_completed"
                        : text(event.workflowMessage);
                const toolKey = event.toolCallId ? `tool:${event.toolCallId}` : "";
                const previous = items.at(-1);
                const legacyMatch =
                    !toolKey &&
                    previous?.kind === "workflow" &&
                    previous.workflowMessage === workflowMessage &&
                    !previous.semanticMessage
                        ? previous
                        : null;
                const item =
                    (toolKey ? byKey.get(toolKey) : legacyMatch) ||
                    ensure(toolKey || `workflow:${id}`, {
                        kind: "workflow",
                        key: event.eventId || `workflow:${id}`,
                        workflowMessage,
                        title: displayAgentName(workflowMessage.replaceAll("_", "-")),
                        source,
                    });
                if (event.toolCallId) item.toolCallId = text(event.toolCallId);
                item.markdown = text(event.delta);
                item.semanticMessage = true;
                item.status = "completed";
                item.agentName = text(event.agentName);
                item.timestamp = timestamp;
                item.orderTimestamp = timestamp;
                return;
            }
            const item = ensure(`assistant:${id}`, {
                kind: "message",
                role: "assistant",
                key: event.eventId || `assistant:${id}`,
                text: "",
                agentName: text(event.agentName || "Ideator"),
                timestamp,
                source,
            });
            item.text! += text(event.delta);
            if (timestamp) item.timestamp = timestamp;
            lastAssistantMessage = item;
            return;
        }
        if (type === "assistant_thinking_delta" || type === "assistant_thinking_end") {
            const item = ensure(`thinking:${id}`, {
                kind: "thinking",
                key: event.eventId || `thinking:${id}`,
                text: "",
                agentName: text(event.agentName || "Ideator"),
                done: false,
                timestamp,
                source,
            });
            if (type === "assistant_thinking_delta") item.text! += text(event.delta);
            if (type === "assistant_thinking_end") item.done = true;
            if (timestamp) item.timestamp = timestamp;
            return;
        }
        if (type === "tool_start" || type === "tool_update" || type === "tool_end") {
            const toolId = text(event.toolCallId || id);
            const workflow = WORKFLOW_TOOL_NAMES.includes(text(event.toolName));
            if (workflow && !byKey.has(`tool:${toolId}`)) {
                const previous = items.at(-1);
                const message =
                    previous?.workflowMessage === event.toolName && previous!.semanticMessage && !previous!.toolCallId
                        ? previous
                        : null;
                if (message) byKey.set(`tool:${toolId}`, message);
            }
            const item = ensure(`tool:${toolId}`, {
                kind: workflow ? "workflow" : "tool",
                workflowMessage: workflow ? text(event.toolName) : "",
                key: event.eventId || `tool:${toolId}`,
                title: text(event.title || event.toolName || "Tool activity"),
                toolName: text(event.toolName || "tool"),
                status: "running",
                output: "",
                timestamp,
                source,
            });
            item.toolCallId = toolId;
            item.title = text(event.title || item.title);
            if (event.details)
                item.details = {
                    ...asRecord<WorkflowToolDetails>(item.details),
                    ...asRecord<WorkflowToolDetails>(event.details),
                };
            if (type !== "tool_start") item.output = text(event.output || item.output);
            if (type === "tool_end") item.status = event.isError ? "failed" : "completed";
            if (timestamp && !item.semanticMessage) item.timestamp = timestamp;
            if (workflow && type === "tool_end" && !item.orderCompleted) {
                item.orderTimestamp = item.semanticMessage ? item.timestamp : timestamp;
                item.orderCompleted = true;
            }
            return;
        }
        if (type === "interaction_requested") {
            const requestType = text(event.interactionType || "text");
            const review = asRecord<TimelinePlanReview>(event.review);
            ensure(`interaction:${text(event.interactionId || id)}`, {
                kind:
                    requestType === "plan_review"
                        ? "plan-review"
                        : requestType === "code_review"
                          ? "code-review"
                          : "interaction",
                key: event.eventId || `interaction:${text(event.interactionId || id)}`,
                interactionId: text(event.interactionId || id),
                request: {
                    prompt: text(
                        event.prompt ||
                            (requestType === "plan_review" ? "Plan ready for review." : "The agent needs input."),
                    ),
                    type: requestType,
                    planReview:
                        requestType === "plan_review"
                            ? {
                                  planId: text(review.planId),
                                  planName: text(review.planName || "Plan"),
                                  classification: text(review.classification || "PLANNED_CHANGE"),
                                  expectedStatus: text(review.expectedStatus),
                                  expectedRevision: text(review.expectedRevision),
                              }
                            : null,
                },
                status: "live",
                timestamp,
                source,
            });
            return;
        }
        if (type === "interaction_resolved" || type === "interaction_canceled") {
            appendSystemEvent({
                kind: "system-event",
                key: event.eventId || `interaction-result:${id}:${index}`,
                header: "Interaction",
                level: type === "interaction_canceled" ? "warning" : "info",
                text: text(event.message || `Interaction ${text(event.outcome || "completed")}`),
                timestamp,
                source,
            });
            return;
        }
        if (
            type === "system_status" ||
            type === "terminal_error" ||
            type === "cancellation" ||
            type === "recovery_event"
        ) {
            if (event.validationProgress?.deliveryReport) {
                const item = ensure(`delivery:${id}`, {
                    kind: "delivery-report",
                    key: `delivery:${id}`,
                    timestamp,
                    source,
                });
                item.report = event.validationProgress.deliveryReport;
                item.timestamp = timestamp;
                return;
            }
            if (event.header === "Triage") {
                const previous = items.at(-1);
                const item =
                    (previous?.workflowMessage === "triage_report" && !previous.markdown ? previous : null) ||
                    ensure(`workflow:${id}`, {
                        kind: "workflow",
                        key: `workflow:${id}`,
                        workflowMessage: "triage_report",
                        source,
                    });
                item.markdown = text(event.message);
                item.status = "completed";
                item.timestamp = timestamp;
                return;
            }
            if (type === "terminal_error" && event.messageAlreadyReported) return;
            const level = type === "terminal_error" ? "error" : text(event.level || "info");
            const header = type === "recovery_event" ? "Recovery" : type === "cancellation" ? "Cancellation" : "System";
            appendSystemEvent({
                kind: "system-event",
                key: event.eventId || `status:${id}:${index}`,
                header,
                level,
                text: text(event.message || type.replaceAll("_", " ")),
                artifactLink: event.artifactLink,
                timestamp,
                source,
            });
            return;
        }
        if (type === "usage") {
            const usage = asRecord<TimelineUsage>(event.usage);
            const inputTokens = typeof usage.inputTokens === "number" ? usage.inputTokens : null;
            const outputTokens = typeof usage.outputTokens === "number" ? usage.outputTokens : null;
            if (lastAssistantMessage && inputTokens !== null && outputTokens !== null) {
                lastAssistantMessage.footerText = `Usage: ${inputTokens} in / ${outputTokens} out tokens`;
                lastAssistantMessage.completedTimestamp = timestamp;
            }
        }
    });
    const visibleItems = mergeSessionTimelineItems(
        items.filter((item) => MESSAGE_TYPES.has(item.kind)),
        [],
    );
    // Runtime activity belongs at the live edge, never in saved conversation history.
    if (source === "transient" && busy) {
        visibleItems.push({
            kind: "busy",
            key: "runtime-busy",
            source,
            ...(currentBusyLines ? { busyLines: currentBusyLines } : {}),
        });
    }
    return visibleItems;
}

/**
 * Reconcile saved history with the running operation before grouping Activity.
 * Saved tool results win over their live copies; live-only review/status events remain visible.
 */
export function mergeSessionTimelineItems(committed: TimelineItem[], transient: TimelineItem[]) {
    const flatten = (items: TimelineItem[]) =>
        items.flatMap((item) => (item.kind === "activity" ? item.items! : [item]));
    const saved = flatten(committed);
    const live = flatten(transient);
    const savedCalls = new Map(saved.flatMap((item, index) => (item.toolCallId ? [[item.toolCallId, index]] : [])));
    const savedReports = new Map(
        saved.flatMap((item, index) => (item.kind === "delivery-report" ? [[item.key, index]] : [])),
    );
    const savedEnd = Math.max(0, ...saved.map((item) => Date.parse(item.timestamp!) || 0));
    const matched = new Set<number>();
    const remaining = live.filter((item) => {
        if (item.kind === "delivery-report") {
            const index = savedReports.get(item.key);
            if (index === undefined) return true;
            const previous = saved[index];
            if (Date.parse(item.timestamp!) > Date.parse(previous.timestamp!)) {
                saved[index] = { ...item, orderTimestamp: previous.orderTimestamp };
            }
            return false;
        }
        if (item.toolCallId && savedCalls.has(item.toolCallId)) {
            const index = savedCalls.get(item.toolCallId)!;
            const previous = saved[index];
            if (previous.status === "running") saved[index] = { ...previous, ...item, key: previous.key };
            return false;
        }
        if (!["message", "thinking"].includes(item.kind) || !item.text || !(Date.parse(item.timestamp!) <= savedEnd))
            return true;
        const index = saved.findIndex(
            (candidate, index) =>
                !matched.has(index) &&
                candidate.kind === item.kind &&
                candidate.role === item.role &&
                candidate.text === item.text &&
                Date.parse(candidate.timestamp!) >= Date.parse(item.timestamp!),
        );
        if (index < 0) return true;
        matched.add(index);
        return false;
    });
    const ordered = [...saved, ...remaining].sort((a, b) => {
        const left = Date.parse((a.orderTimestamp || a.timestamp)!);
        const right = Date.parse((b.orderTimestamp || b.timestamp)!);
        if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0;
        if (!Number.isFinite(right)) return -1;
        return left - right;
    });
    return compactCompletedActivity(ordered);
}

export function formatPlanDeviationMarkdown(content: string, details: PlanDeviationDetails = {}) {
    const entry = asRecord<SavedPlanDeviation>(details.entry);
    const superseded = text(entry.supersededRequirement || details.supersededRequirement);
    const replacement = text(entry.replacementRequirement || details.replacementRequirement);
    const reason = text(entry.reason || details.reason);
    const approvedAt = text(entry.approvedAt || details.approvedAt);
    const findings = Array.isArray(details.findingDecisions)
        ? details.findingDecisions
              .filter((finding) => finding?.findingId && finding.reason)
              .map(
                  (finding) =>
                      `- ${finding.findingId}${finding.title ? ` — ${finding.title}` : ""}: ${finding.decision === "deferred" ? "Deferred" : "Won't fix"}. ${finding.reason}`,
              )
        : [];
    if (superseded || replacement || findings.length) {
        return [
            details.epicName
                ? `**Plan Deviation recorded on Epic ${details.epicName}.**`
                : "**Plan Deviation recorded in the execution Plan.**",
            superseded ? `**Superseded requirement:**\n\n${superseded}` : "",
            replacement ? `**Replacement requirement:**\n\n${replacement}` : "",
            reason ? `**Reason:**\n\n${reason}` : "",
            approvedAt ? `*Approved at:* ${approvedAt}` : "",
            findings.length ? `**Owner Finding Decisions**\n\n${findings.join("\n")}` : "",
        ]
            .filter(Boolean)
            .join("\n\n");
    }
    let body = text(content);
    if (body) {
        body = body
            .replace(/(?:^|\n)\s*(?:1\.\s*)?Superseded requirement:\s*/g, "\n\n**Superseded requirement:**\n\n")
            .replace(/(?:^|\n)\s*Replacement requirement:\s*/g, "\n\n**Replacement requirement:**\n\n")
            .replace(/(?:^|\n)\s*Reason:\s*/g, "\n\n**Reason:**\n\n")
            .replace(/(?:^|\n)\s*Approved at:\s*/g, "\n\n*Approved at:* ")
            .trim();
    }
    return body;
}

export function formatPairCheckpointMarkdown(content: string, details: PairCheckpointDetails = {}) {
    if (details.summary) {
        return [
            `**Pair checkpoint ${details.checkpointNumber || 1}${details.final ? " — final" : ""}.**`,
            "**Summary**",
            text(details.summary),
            details.route ? `**Route**\n\n${text(details.route)}` : "",
            details.state ? `**State**\n\n${text(details.state)}` : "",
            details.viewport ? `**Viewport**\n\n${text(details.viewport)}` : "",
            Array.isArray(details.evidence) && details.evidence.length
                ? `**Evidence**\n\n${details.evidence.map((item) => `- ${text(item)}`).join("\n")}`
                : "",
            details.diagnostics ? `**Diagnostics**\n\n${text(details.diagnostics)}` : "",
            details.nextIncrement ? `**Next increment:**\n\n${text(details.nextIncrement)}` : "",
            "Reply normally to ask a question, request a change, continue, stop, or switch to autonomous work.",
        ]
            .filter(Boolean)
            .join("\n\n");
    }
    let body = text(content);
    if (body) {
        body = body
            .replace(/(?:^|\n)\s*(?:Next increment:|\*\*Next increment\*\*:?)\s*/g, "\n\n**Next increment:**\n\n")
            .replace(/(?:^|\n)\s*(?:Summary:|\*\*Summary\*\*:?)\s*/g, "\n\n**Summary:**\n\n")
            .replace(/(?:^|\n)\s*(?:Route:|\*\*Route\*\*:?)\s*/g, "\n\n**Route:**\n\n")
            .replace(/(?:^|\n)\s*(?:State:|\*\*State\*\*:?)\s*/g, "\n\n**State:**\n\n")
            .replace(/(?:^|\n)\s*(?:Viewport:|\*\*Viewport\*\*:?)\s*/g, "\n\n**Viewport:**\n\n")
            .replace(/(?:^|\n)\s*(?:Evidence:|\*\*Evidence\*\*:?)\s*/g, "\n\n**Evidence:**\n\n")
            .replace(/(?:^|\n)\s*(?:Diagnostics:|\*\*Diagnostics\*\*:?)\s*/g, "\n\n**Diagnostics:**\n\n")
            .replace(
                /(?:^|\n)\s*Reply normally to ask a question[^\n]*/g,
                "\n\nReply normally to ask a question, request a change, continue, stop, or switch to autonomous work.",
            )
            .trim();
    }
    return body;
}

export function formatInteractionPromptMarkdown(requestType: string, promptText: string | undefined) {
    let prompt = text(promptText);
    if (!prompt) return "The agent is waiting for your answer.";
    if (
        requestType === RuntimeInteractionTypes.PLAN_DEVIATION_CONFIRMATION ||
        requestType === "plan_deviation_confirmation"
    ) {
        prompt = prompt
            .replace(/(?:^|\n)\s*(?:1\.\s*)?Superseded requirement:\s*/g, "\n\n**Superseded requirement:**\n\n")
            .replace(/(?:^|\n)\s*Replacement requirement:\s*/g, "\n\n**Replacement requirement:**\n\n")
            .replace(/(?:^|\n)\s*Reason:\s*/g, "\n\n**Reason:**\n\n")
            .replace(
                /(?:^|\n)\s*Confirmed text will be saved in the Plan and Work Record\.\s*/g,
                "\n\nConfirmed text will be saved in the Plan and Work Record.",
            )
            .trim();
    } else if (requestType === RuntimeInteractionTypes.PAIR_CHECKPOINT || requestType === "pair_checkpoint") {
        prompt = formatPairCheckpointMarkdown(prompt);
    }
    return prompt;
}

/** Full workflow output is never truncated or folded into routine tool activity. */
export function workflowToolMarkdown(
    item: Pick<TimelineItem, "workflowMessage" | "toolName" | "details" | "markdown" | "output">,
) {
    const details = asRecord<WorkflowToolDetails>(item.details);
    const toolName = text(item.workflowMessage || item.toolName);
    let body = text(item.markdown || item.output);
    if (toolName === "triage_report" && details.summary) {
        body = [
            `**Routing Intent:** ${text(details.routingIntent || details.classification)}`,
            details.workKind ? `**Work Kind:** ${text(details.workKind)}` : "",
            `**Complexity:** ${text(details.complexity)}`,
            text(details.summary),
        ]
            .filter(Boolean)
            .join("\n\n");
    } else if (toolName === "work_record_completed" && details.summary) {
        body = [
            details.title ? `**${text(details.title)}**` : "",
            text(details.summary),
            ...[
                ["Deviations from Plan", details.deviationsFromPlan],
                ["Deferred work", details.deferredWork],
                ["Out of scope", details.outOfScope],
                ["Future planning notes", details.futurePlanningNotes],
            ]
                .filter(([, value]) => value)
                .map(([label, value]) => `### ${label}\n\n${text(value)}`),
        ]
            .filter(Boolean)
            .join("\n\n");
    } else if (details.checklistMarkdown) {
        body = text(details.checklistMarkdown);
    } else if (toolName === "record_plan_deviation" || toolName === "plan_deviation") {
        body = formatPlanDeviationMarkdown(body, details);
    } else if (toolName === "pair_checkpoint" || toolName === "pair_programming") {
        body = formatPairCheckpointMarkdown(body, details);
    } else if (!body) {
        body = [
            details.planName ? `**Plan:** ${text(details.planName)}` : "",
            details.title ? `**${text(details.title)}**` : "",
            details.outcome ? text(details.outcome).replaceAll("_", " ") : "",
            text(details.message || details.summary),
            text(details.feedback),
            text(details.artifactPath),
            ...(Array.isArray(details.findings)
                ? details.findings.map((finding) =>
                      [text(finding.title), text(finding.requirement), text(finding.evidence)]
                          .filter(Boolean)
                          .join("\n\n"),
                  )
                : []),
        ]
            .filter(Boolean)
            .join("\n\n");
    }
    const advisories = Array.isArray(details.advisories)
        ? details.advisories
              .map((advisory) => [text(advisory.title), text(advisory.detail)].filter(Boolean).join("\n\n"))
              .join("\n\n")
        : "";
    return [body, advisories ? `### Review notes\n\n${advisories}` : ""].filter(Boolean).join("\n\n");
}

function SessionImage({ image, label }: SessionImageProps) {
    const dialog = useRef<HTMLDialogElement>(null);
    const src = `data:${image.mimeType};base64,${image.base64}`;
    return (
        <>
            <button type="button" className="rw-image-preview-button" onClick={() => dialog.current?.showModal()}>
                <img src={src} alt={label} loading="lazy" />
            </button>
            <dialog ref={dialog} className="rw-dialog-panel rw-image-dialog" aria-label={label}>
                <form method="dialog">
                    <button type="submit" className="rw-toolbar-button">
                        Close image
                    </button>
                </form>
                <img src={src} alt={label} />
            </dialog>
        </>
    );
}

export function sessionInteractionChoiceResponse(
    requestType: string,
    request: Partial<RuntimeInteractionRequest>,
    choice: TimelineChoice,
) {
    const choiceRecord = typeof choice === "string" ? { value: choice, label: choice } : choice;
    const choiceLabel = text(choiceRecord.label || choiceRecord.value);
    const choiceValue = text(choiceRecord.value || choiceLabel);
    if (requestType === RuntimeInteractionTypes.APPROVAL) {
        const accepted = isApprovalAcceptedValue(request, choiceValue);
        return {
            outcome: accepted ? RuntimeInteractionOutcomes.ACCEPTED : RuntimeInteractionOutcomes.CANCELED,
            value: choiceValue,
            valueLabel: choiceLabel,
        };
    }
    return {
        outcome: RuntimeInteractionOutcomes.SELECTED,
        value: choiceValue,
        valueLabel: choiceLabel,
    };
}

export function sessionInteractionTypedResponse(requestType: string, value: string, hasChoices: boolean) {
    if (hasChoices && requestType === RuntimeInteractionTypes.SELECT) {
        return { outcome: RuntimeInteractionOutcomes.SELECTED, value, valueLabel: "Other" };
    }
    return { outcome: RuntimeInteractionOutcomes.TEXT, value };
}

function ActivityChevronIcon() {
    return (
        <svg className="session-activity-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
                d="M6 4l4 4-4 4"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

function activityRowLabel(activityItem: TimelineItem) {
    if (activityItem.kind === "tool") return activityItem.toolName || activityItem.title || "tool";
    if (activityItem.kind === "thinking") return "Thinking";
    return "Usage";
}

export function compactToolLine(activityItem: Pick<TimelineItem, "title" | "toolName" | "status">) {
    const title = text(activityItem.title || activityItem.toolName || "Tool activity").trim();
    const status = text(activityItem.status || "running");
    return status === "running" ? `${title} running` : title;
}

function activityRowSummary(activityItem: TimelineItem) {
    if (activityItem.kind === "tool") return compactToolLine(activityItem);
    return activityRowLabel(activityItem);
}

function activityRowDetail(activityItem: TimelineItem) {
    if (activityItem.kind === "tool") return activityItem.output || activityItem.status || "No output.";
    if (activityItem.kind === "thinking") return activityItem.text || "Thinking complete.";
    return activityItem.text || "Usage recorded";
}

function SessionInteractionCard({ item }: TimelineItemProps) {
    const value = text(item.request?.defaultValue);
    const [error, setError] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const requestType = text(item.request?.type || RuntimeInteractionTypes.TEXT);
    const choices = Array.isArray(item.request?.options) ? item.request.options : [];
    const answer = item.onAnswer;
    const sendAnswer = async (response: TimelineAnswer) => {
        if (!answer || submitting) return;
        setSubmitting(true);
        setError("");
        try {
            await answer(response);
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught || "Could not send answer."));
            throw caught;
        } finally {
            setSubmitting(false);
        }
    };
    const title =
        requestType === "approval"
            ? "Approval needed"
            : requestType === RuntimeInteractionTypes.PLAN_DEVIATION_CONFIRMATION ||
                requestType === "plan_deviation_confirmation"
              ? "Plan Deviation confirmation"
              : requestType === RuntimeInteractionTypes.PAIR_CHECKPOINT || requestType === "pair_checkpoint"
                ? "Pair checkpoint"
                : "Agent needs input";
    return (
        <article
            className="session-live-interaction"
            id={item.interactionId ? `interaction-${item.interactionId}` : undefined}
        >
            <strong>{title}</strong>
            <MarkdownView markdown={formatInteractionPromptMarkdown(requestType, item.request?.prompt)} />
            {item.request?.artifactReview && item.reviewUrl ? (
                <RunWieldLink variant="primary" className="rw-plan-review-link" href={item.reviewUrl} target="_blank">
                    Open {String(item.request.artifactReview.kind || "artifact").toUpperCase()}
                </RunWieldLink>
            ) : null}
            {answer ? (
                <SessionQuestionForm
                    mode={requestType}
                    state={submitting ? "submitting" : "pending"}
                    error={error}
                    prompt=""
                    value={value}
                    placeholder={item.request?.placeholder || "Answer…"}
                    allowEmpty={item.request?.allowEmpty === true}
                    options={choices.map((choice) => {
                        const choiceRecord = typeof choice === "string" ? { value: choice, label: choice } : choice;
                        return {
                            value: text(choiceRecord.value || choiceRecord.label),
                            label: text(choiceRecord.label || choiceRecord.value),
                            description: text(choiceRecord.description),
                            ...(choiceRecord._meta && typeof choiceRecord._meta === "object"
                                ? { _meta: choiceRecord._meta }
                                : {}),
                        };
                    })}
                    onResponse={sendAnswer}
                />
            ) : null}
        </article>
    );
}

function SessionActivityRow({ item, groupOpen }: SessionActivityRowProps) {
    const [thinkingOpen, setThinkingOpen] = useState(groupOpen);
    useEffect(() => {
        if (item.kind === "thinking") setThinkingOpen(groupOpen);
    }, [groupOpen, item.kind]);
    return (
        <details
            className={`session-activity-row activity-${item.kind || "item"} status-${item.status || "complete"}`}
            {...(item.kind === "thinking"
                ? {
                      open: thinkingOpen,
                      onToggle: (event: ToggleEvent<HTMLDetailsElement>) => {
                          if (event.target === event.currentTarget) setThinkingOpen(event.currentTarget.open);
                      },
                  }
                : {})}
        >
            <summary>
                <ActivityChevronIcon />
                <span>{activityRowSummary(item)}</span>
            </summary>
            <p>{activityRowDetail(item)}</p>
        </details>
    );
}

function SessionActivityGroup({ item }: TimelineItemProps) {
    const [open, setOpen] = useState(false);
    return (
        <details
            className="session-activity-group"
            open={open}
            onToggle={(event) => {
                if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
            }}
        >
            <summary className="session-activity-group-summary">
                <ActivityChevronIcon />
                <strong>{item.title || "Activity"}</strong>
                <span>{item.count || item.items?.length || 0} events</span>
            </summary>
            <div className="session-activity-rows">
                {(Array.isArray(item.items) ? item.items : []).map((activityItem, index) => (
                    <SessionActivityRow
                        key={activityItem.key || `activity:${index}`}
                        item={activityItem}
                        groupOpen={open}
                    />
                ))}
            </div>
        </details>
    );
}

export function SessionTimeline({
    items,
    events,
    emptyMessage = "",
    sessionPath = "",
    onRetryWorkRecord,
}: SessionTimelineProps) {
    const timelineItems = (items || reduceSessionEvents(events || [])).filter(
        (item) =>
            item.workflowMessage !== "record_plan_deviation" ||
            item.status !== "completed" ||
            Boolean(workflowToolMarkdown(item)),
    );
    if (!timelineItems.length) {
        return emptyMessage ? (
            <section className="session-timeline empty-state">
                <p>{emptyMessage}</p>
            </section>
        ) : null;
    }
    return (
        <ol className="session-timeline" aria-label="Session timeline">
            {timelineItems.map((item, index) => (
                <li key={item.key || `${item.kind}:${index}`} className={`session-timeline-item item-${item.kind}`}>
                    {item.kind === "busy" ? (
                        <RunWieldThinkingDots
                            label={
                                Array.isArray(item.busyLines) && item.busyLines.length > 0
                                    ? item.busyLines[0]
                                    : "Working..."
                            }
                        />
                    ) : item.kind === "workflow" ? (
                        <article
                            className={`rw-workflow-block status-${item.status}`}
                            aria-label={displayAgentName(text(item.workflowMessage).replaceAll("_", "-"))}
                        >
                            <header>
                                <strong>{displayAgentName(text(item.workflowMessage).replaceAll("_", "-"))}</strong>
                                <span>
                                    {item.status === "running"
                                        ? "In progress"
                                        : item.status === "failed"
                                          ? "Failed"
                                          : "Completed"}
                                </span>
                            </header>
                            <MarkdownView markdown={workflowToolMarkdown(item)} />
                            {sessionPath && item.details?.artifact?.artifactId ? (
                                <RunWieldLink
                                    href={`${sessionPath}/artifacts/${encodeURIComponent(
                                        item.details.artifact.artifactId,
                                    )}`}
                                    variant="secondary"
                                >
                                    Open {item.details.artifact.title || "artifact"}
                                </RunWieldLink>
                            ) : null}
                            {item.agentName || item.timestamp ? (
                                <footer>
                                    {item.agentName ? <span>{displayAgentName(item.agentName)}</span> : null}
                                    {item.timestamp ? <time>{formatSessionTimelineTime(item.timestamp)}</time> : null}
                                </footer>
                            ) : null}
                        </article>
                    ) : null}
                    {item.kind === "message" ? (
                        <article className={`session-message role-${item.role}`}>
                            <header>
                                <strong>
                                    {item.role === "user" ? "You" : displayAgentName(item.agentName || "Ideator")}
                                </strong>
                            </header>
                            {item.role === "assistant" ? (
                                <MarkdownView markdown={item.text || ""} />
                            ) : (
                                <p>{item.text}</p>
                            )}
                            {Array.isArray(item.images) && item.images.length ? (
                                <div className="rw-image-previews" aria-label="Message images">
                                    {item.images.map((image, imageIndex) =>
                                        image.base64 && /^image\/(png|jpeg|jpg|gif|webp)$/.test(image.mimeType!) ? (
                                            <SessionImage
                                                key={image.ref || imageIndex}
                                                image={image}
                                                label={`Attached image ${imageIndex + 1}`}
                                            />
                                        ) : null,
                                    )}
                                </div>
                            ) : null}
                            {item.footerText || item.completedTimestamp ? (
                                <footer className="session-message-footer">
                                    {item.footerText ? <span>{item.footerText}</span> : null}
                                    {item.footerText && item.completedTimestamp ? (
                                        <span aria-hidden="true">-</span>
                                    ) : null}
                                    {item.completedTimestamp ? (
                                        <time>{formatSessionTimelineTime(item.completedTimestamp)}</time>
                                    ) : null}
                                </footer>
                            ) : null}
                        </article>
                    ) : item.kind === "thinking" ? (
                        <details className="session-thinking">
                            <summary>
                                <ActivityChevronIcon />
                                <span>
                                    {item.done ? (
                                        `${displayAgentName(item.agentName || "Ideator")} thinking complete`
                                    ) : (
                                        <RunWieldThinkingDots
                                            label={`${displayAgentName(item.agentName || "Ideator")} thinking`}
                                        />
                                    )}
                                </span>
                            </summary>
                            <p>{item.text || "Thinking details hidden."}</p>
                        </details>
                    ) : item.kind === "tool" ? (
                        <details className={`session-tool status-${item.status}`}>
                            <summary>
                                <ActivityChevronIcon />
                                <span>{compactToolLine(item)}</span>
                            </summary>
                            <p>{activityRowDetail(item)}</p>
                        </details>
                    ) : item.kind === "activity" ? (
                        <SessionActivityGroup item={item} />
                    ) : item.kind === "interaction" ? (
                        <SessionInteractionCard item={item} />
                    ) : item.kind === "plan-review" || item.kind === "code-review" ? (
                        <article
                            className="session-plan-review-card"
                            id={item.interactionId ? `interaction-${item.interactionId}` : undefined}
                            aria-label={item.kind === "code-review" ? "Code ready for review" : "Plan ready for review"}
                        >
                            <p className="kicker">
                                {item.kind === "code-review" ? "Code ready for review" : "Plan ready for review"}
                            </p>
                            <strong>
                                {item.kind === "code-review"
                                    ? item.request?.codeReview?.planName || "Workspace changes"
                                    : item.request?.planReview?.planName || "Plan"}
                            </strong>
                            {item.kind === "plan-review" ? (
                                <p>
                                    {item.request?.planReview?.classification || "PLANNED_CHANGE"}
                                    {item.request?.planReview?.expectedStatus
                                        ? ` · ${item.request.planReview.expectedStatus}`
                                        : ""}
                                </p>
                            ) : (
                                <p>Review the current workflow diff without leaving this Workspace.</p>
                            )}
                            {item.reviewUrl ? (
                                <RunWieldLink variant="primary" className="rw-plan-review-link" href={item.reviewUrl}>
                                    {item.kind === "code-review" ? "Review Code" : "Review Plan"}
                                </RunWieldLink>
                            ) : null}
                        </article>
                    ) : item.kind === "delivery-report" ? (
                        <DeliveryReportCard
                            report={item.report!}
                            sessionPath={sessionPath}
                            onRetryWorkRecord={onRetryWorkRecord}
                        />
                    ) : item.kind === "system-event" && item.header === "Segment" ? (
                        <div className={`session-segment-marker segment-${item.segmentKind || "session"}`}>
                            <span>{item.text}</span>
                        </div>
                    ) : item.kind === "system-event" ? (
                        <article className={`session-system-event level-${item.level || "info"}`}>
                            <header>
                                <strong>{item.header || "System"}</strong>
                            </header>
                            {Array.isArray(item.lines) && item.lines.length > 1 ? (
                                <ul>
                                    {item.lines.map((line, lineIndex) => (
                                        <li key={`${item.key}:line:${lineIndex}`}>{line}</li>
                                    ))}
                                </ul>
                            ) : (
                                <p>
                                    {item.text}{" "}
                                    {item.artifactLink && sessionPath ? (
                                        <a
                                            href={`${sessionPath}/artifacts/${encodeURIComponent(item.artifactLink.artifactId)}`}
                                        >
                                            {item.artifactLink.title}
                                        </a>
                                    ) : null}
                                </p>
                            )}
                        </article>
                    ) : item.kind === "interruption" ? (
                        <p className="session-interruption">The agent was interrupted. Ask it to continue.</p>
                    ) : (
                        <p className={`session-status-row level-${item.level || "info"}`}>{item.text}</p>
                    )}
                </li>
            ))}
        </ol>
    );
}

export default SessionTimeline;
