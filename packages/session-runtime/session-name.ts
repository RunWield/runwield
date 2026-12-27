import { toolRegistry } from "@runwield/tools";
import type { LocalFileSessionStore, SessionTranscriptSegment } from "./persistence/file-session-store-types.ts";

const { sanitize } = toolRegistry.get("set_session_name");

/** Choose the newest saved name. The caller supplies names in newest segment order. */
export function readSessionDisplayName(names: Iterable<string | null | undefined>): string | null {
    for (const value of names) {
        const name = sanitize(value);
        if (name) return name;
    }
    return null;
}

/** Read the current name without loading predecessor entries into Pi's context. */
export function readManagedSessionName(store: LocalFileSessionStore, segments: SessionTranscriptSegment[]) {
    const newestFirst = segments.toSorted((a, b) => b.ordinal - a.ordinal || b.segmentId.localeCompare(a.segmentId));
    return readSessionDisplayName(
        newestFirst.values().flatMap((segment) => {
            const transcript = store.readSessionTranscript(segment);
            return transcript
                .slice(0, transcript.lastIndexOf("\n") + 1)
                .split("\n")
                .reverse()
                .flatMap((line) => {
                    if (!line.includes('"name"')) return [];
                    const entry: SessionNameRecord | null = JSON.parse(line);
                    return (entry?.type === "session_info" || entry?.type === "session") &&
                        typeof entry.name === "string"
                        ? [entry.name]
                        : [];
                });
        }),
    );
}

interface SessionNameRecord {
    type?: string;
    name?: string;
}
