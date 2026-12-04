import { open as fsOpen, stat as fsStat } from "node:fs/promises";
import { resolve } from "node:path";
import type { TranscriptEntry } from "../transcript-records.ts";
import { decodeSessionTranscript, sessionDigest } from "./session-jsonl.ts";

export interface TranscriptCaptureOptions {
    transcriptPath: string;
    transcriptCwd: string;
    byteLength?: number;
}

/** The parsed transcript prefix and the evidence needed to verify it. */
export interface CommittedTranscriptEvidence {
    /** Number of bytes in the captured prefix. */
    byteLength: number;
    /** ID of the final entry, if present. */
    terminalEntryId: string | null;
    /** SHA-256 digest of the captured bytes. */
    digestHex: string;
    /** Entries decoded from the captured prefix. */
    entries: TranscriptEntry[];
}

async function readPrefixBytes(path: string, byteLength: number) {
    const file = await fsOpen(path, "r");
    try {
        const stat = await file.stat();
        if (stat.size < byteLength) throw new Error("Committed transcript prefix is shorter than published evidence");
        const bytes = new Uint8Array(byteLength);
        let offset = 0;
        while (offset < byteLength) {
            const { bytesRead } = await file.read(bytes, offset, byteLength - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
        }
        if (offset !== byteLength) throw new Error("Unable to read committed transcript prefix");
        return bytes;
    } finally {
        await file.close();
    }
}

function parseJsonlPrefix(bytes: Uint8Array): TranscriptEntry[] {
    const text = decodeSessionTranscript(bytes);
    if (text.length > 0 && !text.endsWith("\n")) {
        throw new Error("Committed transcript prefix must end at a JSONL boundary");
    }
    return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
}

function terminalEntryId(entries: TranscriptEntry[]) {
    const last = entries.at(-1);
    return last && typeof last === "object" && "id" in last && typeof last.id === "string" ? last.id : null;
}

/** Read the committed prefix and record the evidence needed to verify it later. */
export async function captureTranscriptEvidence(
    options: TranscriptCaptureOptions,
): Promise<CommittedTranscriptEvidence> {
    const path = resolve(options.transcriptPath);
    const stat = await fsStat(path);
    const byteLength = options.byteLength ?? stat.size;
    const bytes = await readPrefixBytes(path, byteLength);
    const entries = parseJsonlPrefix(bytes);
    return {
        byteLength,
        terminalEntryId: terminalEntryId(entries),
        digestHex: sessionDigest(bytes),
        entries,
    };
}
