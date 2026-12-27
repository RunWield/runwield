/** Laptop-only reader for the saved transcript and its neighboring segments. */
import { readFileSync } from "node:fs";
import { migrateSessionEntries, type FileEntry } from "@earendil-works/pi-coding-agent";
import type { FileSessionManifest } from "./file-session-store-types.ts";
import { decodeSessionTranscript, parseRemoteSessionTranscript, serializeSessionTranscript } from "./session-jsonl.ts";

export function readSavedRemoteTranscripts(manifest: FileSessionManifest) {
    const segments = manifest.segments.toSorted(
        (a, b) => a.ordinal - b.ordinal || a.segmentId.localeCompare(b.segmentId),
    );
    let currentContents: string | undefined;
    const entries: FileEntry[] = [];
    const ids = new Set<string>();
    for (const segment of segments) {
        if (
            segment.runwieldSessionId !== manifest.runwieldSessionId ||
            segment.projectId !== manifest.projectId ||
            ids.has(segment.segmentId)
        ) {
            throw new Error("Invalid saved Session segment identity");
        }
        ids.add(segment.segmentId);
        const text = decodeSessionTranscript(readFileSync(segment.transcriptPath));
        const records: FileEntry[] = text
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line));
        const header = records[0];
        if (header?.type !== "session" || header.id !== segment.piSessionId || header.cwd !== segment.transcriptCwd) {
            throw new Error("Invalid saved Session transcript header");
        }
        migrateSessionEntries(records);
        const contents = serializeSessionTranscript(records);
        const parsed = parseRemoteSessionTranscript(contents);
        entries.push(...(entries.length ? parsed.slice(1) : parsed));
        if (segment.segmentId === manifest.currentSegmentId) currentContents = contents;
    }
    if (currentContents === undefined) throw new Error("Selected saved Session transcript is unavailable");
    return { entries, currentContents };
}
