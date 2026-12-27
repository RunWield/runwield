import { createHash } from "node:crypto";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import type { SessionTranscriptSnapshot } from "./file-session-store-types.ts";

export interface SessionRecord {
    type: string;
}

export interface SessionTranscriptSource {
    getHeader?: () => SessionRecord | null | undefined;
    getEntries?: () => SessionRecord[];
}

export function serializeSessionTranscript<Entry extends SessionRecord>(records: readonly Entry[]): string {
    return records.map((entry) => JSON.stringify(entry) + "\n").join("");
}

export function serializeSessionManagerTranscript(source: SessionTranscriptSource): string | null {
    const header = source.getHeader?.();
    const entries = source.getEntries?.();
    return header && Array.isArray(entries) ? serializeSessionTranscript([header, ...entries]) : null;
}

export const MAX_SESSION_BYTES = 16 * 1024 * 1024;

/** Validate current Pi JSONL before admitting an in-memory remote manager. No file paths cross the wire. */
export function parseRemoteSessionTranscript(contents: string): FileEntry[] {
    if (!contents.endsWith("\n")) throw new Error("Session transcript must end with a newline");
    const entries: FileEntry[] = contents
        .slice(0, -1)
        .split("\n")
        .map((line) => JSON.parse(line));
    const header = entries[0];
    if (
        !header ||
        header.type !== "session" ||
        header.version !== 3 ||
        typeof header.id !== "string" ||
        !header.id ||
        typeof header.cwd !== "string" ||
        !header.cwd ||
        typeof header.timestamp !== "string" ||
        !Number.isFinite(Date.parse(header.timestamp))
    )
        throw new Error("Session header requires laptop migration or is invalid");
    const ids = new Set<string>();
    for (const entry of entries.slice(1)) {
        if (
            !entry ||
            entry.type === "session" ||
            ![
                "message",
                "thinking_level_change",
                "model_change",
                "usage",
                "compaction",
                "branch_summary",
                "custom",
                "custom_message",
                "context_edit",
                "label",
                "session_info",
            ].includes(entry.type) ||
            typeof entry.id !== "string" ||
            !entry.id ||
            ids.has(entry.id) ||
            typeof entry.timestamp !== "string" ||
            !Number.isFinite(Date.parse(entry.timestamp)) ||
            (entry.parentId !== null && (typeof entry.parentId !== "string" || !ids.has(entry.parentId)))
        )
            throw new Error("Invalid Session entry identity or parent");
        switch (entry.type) {
            case "message":
                if (!entry.message || typeof entry.message.role !== "string") {
                    throw new Error("Invalid Session message");
                }
                break;
            case "custom":
            case "custom_message":
                if (typeof entry.customType !== "string" || !entry.customType) {
                    throw new Error("Invalid Session custom entry");
                }
                break;
            case "model_change":
                if (typeof entry.provider !== "string" || typeof entry.modelId !== "string") {
                    throw new Error("Invalid model entry");
                }
                break;
            case "thinking_level_change":
                if (typeof entry.thinkingLevel !== "string") throw new Error("Invalid thinking entry");
                break;
            case "compaction":
                if (
                    typeof entry.summary !== "string" ||
                    typeof entry.firstKeptEntryId !== "string" ||
                    !Number.isFinite(entry.tokensBefore)
                )
                    throw new Error("Invalid compaction entry");
                break;
            case "branch_summary":
                if (typeof entry.summary !== "string" || typeof entry.fromId !== "string") {
                    throw new Error("Invalid branch entry");
                }
                break;
            case "context_edit":
            case "label":
                if (!ids.has(entry.targetId)) throw new Error("Invalid Session entry target");
                break;
        }
        ids.add(entry.id);
    }
    return entries;
}

export interface RecoverableSessionTranscript {
    contents: string;
    terminalEntryId: string | null;
}

/** Keep complete entries; an interrupted final JSONL write cannot authorize work or trigger effect replay. */
export function inspectRecoverableSessionTranscript(bytes: Uint8Array): RecoverableSessionTranscript {
    let contents: string;
    let entries: FileEntry[];
    try {
        contents = decodeSessionTranscript(bytes);
        if (!contents.endsWith("\n")) contents += "\n";
        entries = parseRemoteSessionTranscript(contents);
    } catch (error) {
        // A malformed complete line is not an interrupted tail and must not be discarded.
        if (bytes.at(-1) === 10) throw error;
        // A streaming decode accepts an incomplete final code point but rejects malformed bytes anywhere.
        createSessionTranscriptDecoder().decode(bytes, { stream: true });
        contents = decodeSessionTranscript(bytes.subarray(0, bytes.lastIndexOf(10) + 1));
        entries = parseRemoteSessionTranscript(contents);
    }
    const last = entries.at(-1);
    return { contents, terminalEntryId: last?.type === "session" ? null : (last?.id ?? null) };
}

export function sessionDigest(contents: string | Uint8Array): string {
    return createHash("sha256").update(contents).digest("hex");
}

function createSessionTranscriptDecoder(): TextDecoder {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
}

export function decodeSessionTranscript(bytes: Uint8Array): string {
    const contents = createSessionTranscriptDecoder().decode(bytes);
    if (contents.startsWith("\uFEFF")) throw new SyntaxError("Session transcript starts with a byte-order mark");
    return contents;
}

export function inspectSessionTranscript(bytes: Uint8Array): SessionTranscriptSnapshot {
    const contents = decodeSessionTranscript(bytes);
    const terminal = parseRemoteSessionTranscript(contents).at(-1);
    return {
        contents,
        evidence: {
            byteLength: bytes.byteLength,
            digestHex: sessionDigest(bytes),
            terminalEntryId: terminal?.type === "session" ? null : (terminal?.id ?? null),
        },
    };
}
