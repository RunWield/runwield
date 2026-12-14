import type { SessionEntry, SessionHeader, SessionManager } from "@earendil-works/pi-coding-agent";

/** A native Session transcript header or entry. */
export type TranscriptEntry = SessionEntry | SessionHeader;
type LegacyTranscriptValue =
    string | number | boolean | null | undefined | LegacyTranscriptValue[] | LegacyTranscriptFields;

interface LegacyTranscriptFields {
    [key: string]: LegacyTranscriptValue;
}

interface LegacyTranscriptRecord extends LegacyTranscriptFields {
    type: string;
}

/** An SDK entry or a decoded transcript record from another version or provider. */
export type TranscriptRecord = TranscriptEntry | LegacyTranscriptRecord;

/** Read the selected branch when available, or the flat history of an older transcript adapter. */
export interface SessionTranscriptReader {
    getBranch?: () => TranscriptRecord[];
    getEntries?: () => TranscriptRecord[];
}

/** Append a custom record to the selected transcript branch. */
export interface SessionTranscriptWriter {
    appendCustomEntry?: (...args: Parameters<SessionManager["appendCustomEntry"]>) => void;
}
