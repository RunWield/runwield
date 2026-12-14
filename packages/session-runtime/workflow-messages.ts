import { emitAssistantMessage } from "./event-publication.ts";
import type { HostedSession } from "./hosted-session.ts";
import type { TranscriptRecord, SessionTranscriptWriter } from "./transcript-records.ts";

/** A checklist shown when a saved Session is reopened. */
export interface ManualQaChecklistMessage {
    /** Agent name displayed for the saved message. */
    agentName: string;
    /** Checklist Markdown. */
    text: string;
    /** Calling tool's identity, when saved in the transcript. */
    toolCallId?: string;
}

/** The visible checklist and optional provenance written to the root transcript. */
export interface ManualQaChecklist extends Omit<ManualQaChecklistMessage, "agentName"> {
    /** Agent that supplied the checklist, defaulting to Operator. */
    agentName?: string;
    /** Work name associated with the checklist. */
    name?: string;
    /** Workflow classification associated with the checklist. */
    classification?: string;
}

const MANUAL_QA_CHECKLIST_CUSTOM_TYPE = "runwield.manual_qa_checklist";

/** Use the same completion Markdown for live events and transcript replay. */
export function formatTaskCompletedMarkdown(message: string | undefined): string {
    const text = typeof message === "string" ? message.trim() : "";
    return text ? `**Task completed.**\n\n${text}` : "**Task completed.**";
}

/** Display the completion report after the tool accepts it. */
export function emitTaskCompletedMessage(
    hostedSession: HostedSession,
    agentName: string,
    message: string,
    toolCallId?: string,
): void {
    emitAssistantMessage(hostedSession, agentName || "RunWield", formatTaskCompletedMarkdown(message), {
        messageKind: "workflow",
        workflowMessage: "task_completed",
        toolCallId,
    });
}

/**
 * Save the visible checklist to the root transcript for resume. A transient
 * Agent emits live Runtime events but writes to its own transcript.
 */
function recordManualQaChecklistMessage(
    sessionManager: SessionTranscriptWriter | undefined | null,
    checklist: ManualQaChecklist,
): void {
    if (!sessionManager?.appendCustomEntry) return;
    const text = typeof checklist.text === "string" ? checklist.text.trim() : "";
    if (!text) return;
    sessionManager.appendCustomEntry(MANUAL_QA_CHECKLIST_CUSTOM_TYPE, {
        agentName: checklist.agentName || "Operator",
        text,
        ...(checklist.toolCallId ? { toolCallId: checklist.toolCallId } : {}),
        ...(checklist.name ? { name: checklist.name } : {}),
        ...(checklist.classification ? { classification: checklist.classification } : {}),
    });
}

/** Decode the existing checklist marker into a presentation event's fields. */
export function readManualQaChecklistMessage(entry: TranscriptRecord): ManualQaChecklistMessage | null {
    if (!("customType" in entry) || entry.customType !== MANUAL_QA_CHECKLIST_CUSTOM_TYPE) return null;
    const data = "data" in entry ? entry.data : undefined;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const text = "text" in data && typeof data.text === "string" ? data.text.trim() : "";
    if (!text) return null;
    const agentName = "agentName" in data && typeof data.agentName === "string" ? data.agentName.trim() : "";
    const toolCallId = "toolCallId" in data && typeof data.toolCallId === "string" ? data.toolCallId : "";
    return { agentName: agentName || "Operator", text, ...(toolCallId ? { toolCallId } : {}) };
}

/** Record the checklist in the root transcript when available, then publish it to the live Session. */
export function presentManualQaChecklist(hostedSession: HostedSession, checklist: ManualQaChecklist): void {
    recordManualQaChecklistMessage(hostedSession.getRootSessionManager(), checklist);
    emitAssistantMessage(hostedSession, "operator", checklist.text, {
        messageKind: "workflow",
        workflowMessage: "manual_qa_completed",
        toolCallId: checklist.toolCallId,
    });
}

/** Display the submitted review result with its approved state. */
export function emitReviewResultMessage(
    hostedSession: HostedSession,
    agentName: string,
    message: string | undefined,
    approved: boolean,
    toolCallId?: string,
): void {
    const markdown = typeof message === "string" && message.trim() ? message.trim() : "Review complete.";
    emitAssistantMessage(hostedSession, agentName || "Reviewer", markdown, {
        messageKind: "review_result",
        approved,
        workflowMessage: "review_complete",
        toolCallId,
    });
}
