/**
 * @module shared/workflow/workflow-results
 * Helpers for extracting human-readable text and legacy test outcomes from
 * agent message streams. Production workflow transitions should prefer
 * Workflow Tool Events; transcript-derived tool results are display, audit, or
 * compatibility data only.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { AgentOutputMessage } from "@runwield/session-runtime/transcript";
import type { ImageAttachment } from "@runwield/session-runtime/events";
import type { TriageMeta } from "@runwield/workflow/state";
import {
    toolRegistry,
    type ReviewAdvisory,
    type ReviewFinding,
    type TriageOutcome,
    type TriageOutcomeInput,
} from "@runwield/tools";

interface TriageToolResultMessage {
    role: "toolResult";
    toolName: string;
    details?: TriageOutcomeInput;
}

export interface WorkflowResultDetails {
    outcome?: JsonValue;
    approved?: JsonValue;
    feedback?: JsonValue;
    findings?: JsonValue;
    advisories?: JsonValue;
    planName?: JsonValue;
    triageMeta?: JsonValue;
    message?: JsonValue;
}

export type ReviewOutcome = "approved" | "feedback";

export interface ReviewOutcomeResult {
    outcome: ReviewOutcome;
    approved: boolean;
    feedback: string;
    findings: ReviewFinding[];
    advisories: ReviewAdvisory[];
}

export type PlanOutcome =
    | "approved_execute"
    | "approved_decompose"
    | "saved"
    | "feedback"
    | "conversation"
    | "canceled"
    | "repair_required"
    | "no_call";

export interface PlanOutcomeResult {
    outcome: PlanOutcome;
    planName?: string;
    triageMeta?: TriageMeta;
    feedback?: string;
    images?: ImageAttachment[];
}

export interface WorkflowTaskCompletedReport {
    completed: boolean;
    message: string;
}

/**
 * Pi tool-result details are JSON values. Only plain records can contain the
 * compatibility fields read by this module.
 */
function readWorkflowResultDetails(details: JsonValue | undefined): WorkflowResultDetails | null {
    if (!details || typeof details !== "object" || Array.isArray(details)) return null;
    return details as WorkflowResultDetails;
}

/**
 * Read the latest review_complete tool result from a message stream.
 *
 * Returns null when no review_complete call is found (for example, the session
 * was interrupted, or the agent finished via text output instead of the tool).
 *
 * When `fromIndex` is provided, only messages at or after that index are searched,
 * preventing stale outcomes from earlier turns from being picked up.
 */
export function readLatestReviewOutcome(messages: AgentMessage[], fromIndex?: number): ReviewOutcomeResult | null {
    const start = fromIndex != null && fromIndex <= messages.length ? fromIndex : 0;
    for (let i = messages.length - 1; i >= start; i--) {
        const msg = messages[i];
        if (
            msg &&
            "role" in msg &&
            msg.role === "toolResult" &&
            "toolName" in msg &&
            msg.toolName === "review_complete"
        ) {
            const details = readWorkflowResultDetails(msg.details);
            const outcome = details?.outcome;
            if (details && (outcome === "approved" || outcome === "feedback")) {
                return {
                    outcome: outcome,
                    approved: details.approved === true,
                    feedback: typeof details.feedback === "string" ? details.feedback : "",
                    findings: Array.isArray(details.findings) ? (details.findings as ReviewFinding[]) : [],
                    advisories: Array.isArray(details.advisories) ? (details.advisories as ReviewAdvisory[]) : [],
                };
            }
        }
    }
    return null;
}

/**
 * Read the latest plan_written tool result's outcome from a message stream.
 *
 * When `fromIndex` is provided, only messages at or after that index are searched,
 * preventing stale outcomes from earlier turns from being picked up.
 */
export function readLatestPlanOutcome(messages: AgentOutputMessage[], fromIndex?: number): PlanOutcomeResult | null {
    const start = fromIndex != null ? fromIndex : 0;
    for (let i = messages.length - 1; i >= start; i--) {
        const msg = messages[i];
        if (msg && "role" in msg && msg.role === "toolResult" && "toolName" in msg && msg.toolName === "plan_written") {
            const details = readWorkflowResultDetails(msg.details);
            const outcome = details?.outcome;
            if (outcome) {
                const images = readToolResultImages(msg.content);
                return {
                    outcome: outcome as PlanOutcome,
                    planName: details.planName as string | undefined,
                    triageMeta: details.triageMeta as TriageMeta | undefined,
                    feedback: typeof details.feedback === "string" ? details.feedback : undefined,
                    ...(images.length > 0 && { images }),
                };
            }
        }
    }
    return null;
}

function readToolResultImages(content: Array<ImageContent | TextContent> | undefined): ImageAttachment[] {
    if (!Array.isArray(content)) return [];
    return content.flatMap((block) => {
        if (!block || typeof block !== "object" || Array.isArray(block)) return [];
        const image = block;
        if (image.type !== "image" || typeof image.data !== "string" || typeof image.mimeType !== "string") {
            return [];
        }
        return [{ base64: image.data, mimeType: image.mimeType }];
    });
}

/**
 * Read the latest task_completed tool result's outcome from a message stream.
 *
 * When `fromIndex` is provided, only messages at or after that index are searched,
 * preventing stale completions from earlier root turns from advancing workflow state.
 * If the returned message stream is shorter than `fromIndex`, treat it as a fresh
 * or sliced transcript and search it from the beginning.
 */
export function readLatestTaskCompletedOutcome(messages: AgentMessage[], fromIndex?: number): boolean {
    return readLatestTaskCompletedReport(messages, fromIndex).completed;
}

/**
 * Read the latest task_completed tool result including its report text.
 *
 * Semantic repair needs the report itself, not just the completion signal: the
 * next Reviewer round independently verifies the repair agent's per-item
 * dispositions, so the claims must survive the dispatch.
 */
export function readLatestTaskCompletedReport(
    messages: AgentMessage[],
    fromIndex?: number,
): WorkflowTaskCompletedReport {
    const start = fromIndex != null && fromIndex <= messages.length ? fromIndex : 0;
    for (let i = messages.length - 1; i >= start; i--) {
        const msg = messages[i];
        if (
            msg &&
            "role" in msg &&
            msg.role === "toolResult" &&
            "toolName" in msg &&
            msg.toolName === "task_completed"
        ) {
            const details = readWorkflowResultDetails(msg.details);
            if (details?.outcome === "task_completed") {
                return {
                    completed: true,
                    message: typeof details.message === "string" ? details.message : "",
                };
            }
        }
    }
    return { completed: false, message: "" };
}

const { normalizeOutcome: normalizeTriageOutcome } = toolRegistry.get("triage_report");

/**
 * Read the latest triage_report tool result's details from a message stream.
 * This is a compatibility helper for legacy tests and transcript display. Live
 * routing uses accepted Workflow Tool Events.
 *
 * @param {import('@earendil-works/pi-agent-core').AgentMessage[]} messages
 * @param {number} [fromIndex]
 * @returns {TriageOutcome | null}
 */
export function readLatestTriageOutcome(messages: AgentMessage[], fromIndex?: number): TriageOutcome | null {
    const start = fromIndex != null ? fromIndex : 0;
    for (let i = messages.length - 1; i >= start; i--) {
        const msg = messages[i];
        if (
            msg &&
            "role" in msg &&
            msg.role === "toolResult" &&
            "toolName" in msg &&
            msg.toolName === "triage_report"
        ) {
            const toolResult = msg as AgentMessage & TriageToolResultMessage;
            const normalized = normalizeTriageOutcome(toolResult.details);
            if (normalized) return normalized;
        }
    }
    return null;
}
