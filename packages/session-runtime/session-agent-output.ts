import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonValue, ToolResultMessage } from "@earendil-works/pi-ai";

/** Older transcripts may omit tool-result metadata or use legacy assistant content. */
type LegacyTranscriptToolResult = Pick<ToolResultMessage, "role" | "toolName" | "details"> &
    Partial<Pick<ToolResultMessage, "content">>;

interface LegacyTranscriptAssistant extends Pick<AssistantMessage, "role"> {
    content: JsonValue;
}

export type AgentOutputMessage = AgentMessage | LegacyTranscriptToolResult | LegacyTranscriptAssistant;

type AgentOutputContent = AssistantMessage["content"] | AssistantMessage["content"][number] | JsonValue;

function extractText(value: AgentOutputContent | undefined): string {
    if (typeof value === "string") return value.trim();
    if (!value || typeof value !== "object") return "";

    if (Array.isArray(value)) {
        return value.map(extractText).filter(Boolean).join("\n").trim();
    }

    if ("text" in value && typeof value.text === "string") return value.text.trim();
    if ("contentText" in value && typeof value.contentText === "string") return value.contentText.trim();
    if ("type" in value && value.type === "tool_result" && "content" in value) return extractText(value.content);
    return "";
}

function extractTaskCompletedMessage(details: JsonValue | undefined): string | null {
    if (!details || typeof details !== "object" || !("message" in details)) return null;
    const { message } = details;
    return typeof message === "string" && message.trim() ? message.trim() : null;
}

/**
 * Read the latest task_completed report message from a message stream.
 */
export function readLatestTaskCompletedMessage(messages: AgentMessage[], fromIndex?: number): string | null {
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
            return extractTaskCompletedMessage(msg.details);
        }
    }
    return null;
}

/**
 * Extract the last text output from the agent's assistant messages.
 * Scans messages in reverse, checking all content blocks to handle cases where
 * tool_use blocks appear alongside text.
 * Falls back to the latest task_completed message because execution agents often
 * report their summary through the terminal tool call instead of a final text
 * response.
 */
export function extractAssistantOutput(messages: readonly AgentOutputMessage[]): string | null {
    let taskCompletedMessage: string | null = null;

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];

        if (
            !taskCompletedMessage &&
            msg &&
            "role" in msg &&
            msg.role === "toolResult" &&
            "toolName" in msg &&
            msg.toolName === "task_completed"
        ) {
            taskCompletedMessage = extractTaskCompletedMessage(msg.details);
        }

        if (!("role" in msg) || msg.role !== "assistant") continue;

        const text = extractText(msg.content);
        if (text) {
            return text;
        }
    }

    return taskCompletedMessage;
}
