import { readNamedInvocationText } from "../named-invocation-record.ts";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { getRootSessionBranchEntries } from "../persistence/local-root-session.ts";

type JsonValue = string | number | boolean | null | JsonValue[] | JsonRecord;

/** JSON fields carried in tool arguments. */
interface JsonRecord {
    [key: string]: JsonValue;
}

/** A transcript block containing visible text. */
interface TextBlock {
    type: "text";
    text: string;
}

/** Current or historical transcript representation of a tool call. */
interface ToolUseBlock {
    type: "tool_use" | "toolCall";
    name?: string;
    arguments?: JsonRecord;
    input?: JsonRecord;
}

/** Historical inline tool result and its common field spellings. */
interface ToolResultBlock {
    type: "tool_result";
    text?: string;
    content?: string | TranscriptContentBlock[];
    tool_use_id?: string;
    toolUseId?: string;
    is_error?: boolean;
    isError?: boolean;
}

type TranscriptContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

/** The transcript message fields used for replay. */
interface TranscriptMessage {
    role?: string;
    content?: string | TranscriptContentBlock[];
    toolName?: string;
    tool_name?: string;
    isError?: boolean;
    is_error?: boolean;
}

/** The branch entry fields used when reconstructing the conversation. */
interface TranscriptEntry {
    type?: string;
    message?: TranscriptMessage;
}

/** A visible conversation item ready to serialize for Claude. */
interface ExternalCliConversationMessage {
    role: "user" | "assistant";
    text: string;
}

/** Read the active branch and expand saved named invocations once. */
function readExternalCliConversation(sessionManager: SessionManager): ExternalCliConversationMessage[] {
    const messages: ExternalCliConversationMessage[] = [];
    let skipNextCompactInvocation = "";
    for (const entry of getRootSessionBranchEntries(sessionManager)) {
        const transcriptEntry = entry as TranscriptEntry;
        const invocation = readNamedInvocationText(entry);
        if (invocation?.expandedRequest) {
            messages.push({ role: "user", text: invocation.expandedRequest });
            skipNextCompactInvocation = invocation.compactInvocation;
            continue;
        }
        for (const message of normalizeTranscriptEntry(transcriptEntry)) {
            if (skipNextCompactInvocation && message.role === "user" && message.text === skipNextCompactInvocation) {
                skipNextCompactInvocation = "";
                continue;
            }
            skipNextCompactInvocation = "";
            messages.push(message);
        }
    }
    return messages;
}

/** Replay the authoritative Session branch and append the current request as Claude input. */
export function buildClaudeCliInput(sessionManager: SessionManager, userRequest: string): string {
    const messages = readExternalCliConversation(sessionManager);
    messages.push({ role: "user", text: userRequest });
    return messages.map((message) => `${message.role.toUpperCase()}: ${message.text}`).join("\n\n");
}

/** Convert a transcript entry into replayable user or assistant text. */
function normalizeTranscriptEntry(entry: TranscriptEntry): ExternalCliConversationMessage[] {
    if (entry.type !== "message" || !entry.message) return [];
    const text = extractText(entry.message.content);
    if (!text) return [];
    if (entry.message.role === "user" || entry.message.role === "assistant") {
        return [{ role: entry.message.role, text }];
    }
    if (entry.message.role === "toolResult" || entry.message.role === "tool_result") {
        const toolName = entry.message.toolName || entry.message.tool_name || "tool";
        const suffix = entry.message.isError || entry.message.is_error ? " (error)" : "";
        return [{ role: "user", text: `Tool result ${toolName}${suffix}: ${text}` }];
    }
    return [];
}

/** Collect replayable text from plain or structured message content. */
function extractText(content: string | TranscriptContentBlock[] | undefined): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((block) => transcriptContentBlockText(block))
        .filter(Boolean)
        .join("\n");
}

/** Recognize current and historical tool-call blocks. */
function isToolUseBlock(block: TranscriptContentBlock): block is ToolUseBlock {
    return block.type === "tool_use" || block.type === "toolCall";
}

/** Recognize inline tool-result blocks. */
function isToolResultBlock(block: TranscriptContentBlock): block is ToolResultBlock {
    return block.type === "tool_result";
}

/** Render a transcript content block into its replay text. */
function transcriptContentBlockText(block: TranscriptContentBlock): string {
    if (block.type === "text") return block.text;
    if (isToolUseBlock(block)) {
        const toolName = block.name || "tool";
        const args = block.arguments || block.input || {};
        return `Tool call ${toolName}: ${JSON.stringify(args)}`;
    }
    if (isToolResultBlock(block)) {
        const toolText = extractText(block.content) || block.text || "";
        const toolCallId = block.tool_use_id || block.toolUseId || "tool";
        const suffix = block.is_error || block.isError ? " (error)" : "";
        return `Tool result ${toolCallId}${suffix}: ${toolText}`;
    }
    return "";
}
