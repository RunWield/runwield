import { open } from "node:fs/promises";
import type { TranscriptEntry } from "../transcript-records.ts";
import { decodeSessionTranscript } from "./session-jsonl.ts";

/** Read saved JSONL without changing the file or accepting a partial record. */
export async function readTranscriptEntries(path: string): Promise<TranscriptEntry[]> {
    const file = await open(path, "r");
    try {
        // Use the size at open so a concurrent append cannot add a partial record to this read.
        const { size } = await file.stat();
        const bytes = new Uint8Array(size);
        let offset = 0;
        while (offset < size) {
            const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
            if (bytesRead === 0) throw new Error("Session transcript was truncated during the read");
            offset += bytesRead;
        }
        const text = decodeSessionTranscript(bytes);
        if (text && !text.endsWith("\n")) throw new SyntaxError("Session transcript must end at a JSONL boundary");
        return text
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
    } finally {
        await file.close();
    }
}
