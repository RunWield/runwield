import type { ContextUsageSnapshot } from "./contract.ts";
/*
 * @module session-runtime/session-transcript-manifest
 * Aggregate non-mutating reader for segmented Session transcripts.
 */

import { dirname, resolve } from "node:path";
import { readCatalogSafeRootSessionLocator } from "@runwield/session-runtime/persistence/host";
import {
    buildProjectedSessionInfo,
    createReplayEvents,
    selectProjectedEventsAfterCursor,
    summarizeProjectedEntries,
    summarizeResumableTranscript,
    toProjectionFailure,
    type ProjectedRuntimeEvent,
    type ProjectionFailure,
    type ResumableTranscriptSummary,
} from "./session-transcript-projection.ts";
import { readTranscriptEntries } from "./persistence/read-transcript.ts";
import type { TranscriptEntry } from "./transcript-records.ts";

import type { SessionTranscriptReference } from "./persistence/file-session-store-types.ts";

type TranscriptSegment = SessionTranscriptReference & { ordinal: number; kind: string };

export type { TranscriptEntry };

/** A saved segment with parsed Pi entries. */
export type SavedTranscriptSegment = {
    segmentId: string;
    ordinal: number;
    kind: "planning" | "execution" | "semantic_repair" | "validation_repair" | "session";
    label: string;
    piSessionId: string;
    current: boolean;
    transcriptCwd: string;
    entries: TranscriptEntry[];
};

type SegmentReplayOptions = {
    runwieldSessionId: string;
    runtimeSessionId?: string;
    cwd: string;
};

type ProjectAggregateTranscriptOptions = {
    runwieldSessionId: string;
    cwd: string;
    runtimeSessionId?: string;
    currentSegmentId: string;
    segments: TranscriptSegment[];
    cursorEventId?: string | null;
    cursorEventOrdinal?: number | null;
    limit?: number;
    latest?: boolean;
    beforeEventId?: string;
};

type SegmentMetadata = {
    ordinal: number;
    kind: string;
    label: string;
    current: boolean;
};

interface AggregateProjectionFailure extends ProjectionFailure {
    events: [];
}

/** Settings and optional conversation counts read from a verified transcript. */
export type ProjectedSessionSnapshot = ReturnType<typeof summarizeProjectedEntries> &
    Partial<ResumableTranscriptSummary> & {
        contextUsage?: ContextUsageSnapshot | null;
        systemContextTokens?: number | null;
        sessionStats?: Pick<
            ReturnType<typeof buildProjectedSessionInfo>,
            "userMessages" | "assistantMessages" | "toolCalls" | "compactionCount"
        >;
    };

type AggregateProjectionResult = {
    ok: true;
    events: ProjectedRuntimeEvent[];
    nextCursor: string | null;
    nextCursorOrdinal: number | null;
    complete: boolean;
    snapshot: ProjectedSessionSnapshot;
    segments: SegmentMetadata[];
    cursorReset: boolean;
    previousCursor?: string | null;
};

export async function readSavedTranscriptSegment(segment: SessionTranscriptReference) {
    const transcriptPath = resolve(segment.transcriptPath);
    await readCatalogSafeRootSessionLocator({
        cwd: segment.transcriptCwd,
        sessionDir: dirname(transcriptPath),
        sessionPath: transcriptPath,
    });
    const entries = await readTranscriptEntries(transcriptPath);
    const header = entries[0];
    if (header?.type !== "session" || header.id !== segment.piSessionId || header.cwd !== segment.transcriptCwd) {
        throw new Error(`Session transcript header does not match segment ${segment.segmentId}`);
    }
    return entries;
}

function normalizeSegmentKind(kind: string) {
    if (kind === "planning" || kind === "execution" || kind === "semantic_repair" || kind === "validation_repair")
        return kind;
    return "session";
}

function segmentLabel(kind: string, ordinal: number) {
    if (kind === "planning") return `Planning segment ${ordinal + 1}`;
    if (kind === "execution") return `Execution segment ${ordinal + 1}`;
    if (kind === "semantic_repair") return `Semantic Repair segment ${ordinal + 1}`;
    if (kind === "validation_repair") return `Validation Repair segment ${ordinal + 1}`;
    return `Session segment ${ordinal + 1}`;
}

/** Read all saved segments in catalog order, including writable predecessors. */
export async function readSavedTranscriptSegments(
    options: Pick<ProjectAggregateTranscriptOptions, "runwieldSessionId" | "currentSegmentId" | "segments">,
): Promise<SavedTranscriptSegment[]> {
    const segments = options.segments.toSorted(
        (a, b) => a.ordinal - b.ordinal || a.segmentId.localeCompare(b.segmentId),
    );
    if (!segments.some(({ segmentId }) => segmentId === options.currentSegmentId)) {
        throw new Error("Session manifest does not select a transcript segment");
    }
    const result: SavedTranscriptSegment[] = [];
    const ids = new Set<string>();
    for (const segment of segments) {
        if (segment.runwieldSessionId !== options.runwieldSessionId || ids.has(segment.segmentId)) {
            throw new Error("Invalid Session transcript segment identity");
        }
        ids.add(segment.segmentId);
        const entries = await readSavedTranscriptSegment(segment);
        const kind = normalizeSegmentKind(segment.kind);
        result.push({
            segmentId: segment.segmentId,
            ordinal: segment.ordinal,
            kind,
            label: segmentLabel(kind, segment.ordinal),
            piSessionId: segment.piSessionId,
            current: segment.segmentId === options.currentSegmentId,
            transcriptCwd: segment.transcriptCwd,
            entries,
        });
    }
    return result;
}

/** Project one pinned read, retaining Agent context across segment boundaries. */
export function projectSegmentReplayEvents(
    verified: SavedTranscriptSegment[],
    options: SegmentReplayOptions,
): ProjectedRuntimeEvent[] {
    const agentProjectionState = { agentName: null, displayName: null, hasBaseline: false };
    return verified.flatMap((segment) =>
        createReplayEvents(options.runtimeSessionId || options.runwieldSessionId, segment.entries, {
            segmentId: segment.segmentId,
            projectRoot: segment.transcriptCwd || options.cwd,
            agentProjectionState,
        }).map((event) => ({ ...event, segmentOrdinal: segment.ordinal, segmentKind: segment.kind })),
    );
}

/** Verify all manifest segments and return a page of their combined timeline and Session summary. */
export async function projectAggregateTranscript(
    options: ProjectAggregateTranscriptOptions,
): Promise<AggregateProjectionResult | AggregateProjectionFailure> {
    try {
        const verified = await readSavedTranscriptSegments(options);
        const aggregateEntries = verified.flatMap((segment) => segment.entries);
        const replayEvents = projectSegmentReplayEvents(verified, options);
        const segmentMetadata = verified.map(({ ordinal, kind, label, current }) => ({
            ordinal,
            kind,
            label,
            current,
        }));
        const info = buildProjectedSessionInfo(aggregateEntries, {
            sessionId: options.runwieldSessionId,
            cwd: options.cwd,
        });
        const snapshot = {
            ...summarizeProjectedEntries(aggregateEntries),
            ...summarizeResumableTranscript(aggregateEntries),
            sessionStats: {
                userMessages: info.userMessages,
                assistantMessages: info.assistantMessages,
                toolCalls: info.toolCalls,
                compactionCount: info.compactionCount,
            },
        };
        let cursorReset = false;
        let selected;
        try {
            selected = selectProjectedEventsAfterCursor({
                events: replayEvents,
                cursorEventId: options.cursorEventId,
                cursorEventOrdinal: options.cursorEventOrdinal,
                limit: options.limit,
            });
        } catch (error) {
            if (!(error instanceof Error) || error.name !== "ProjectionContinuityError") throw error;
            cursorReset = true;
            selected = selectProjectedEventsAfterCursor({
                events: replayEvents,
                cursorEventId: null,
                limit: options.limit,
            });
        }
        // All segments above are verified regardless of how much history the reader displays.
        if (options.latest || options.beforeEventId) {
            const end = options.beforeEventId
                ? replayEvents.findIndex((event) => event.eventId === options.beforeEventId)
                : replayEvents.length;
            if (end < 0) throw new Error("Earlier history cursor is no longer available. Reload the conversation.");
            const start = Math.max(0, end - Math.max(1, Math.min(500, options.limit || 200)));
            return {
                ok: true,

                events: replayEvents.slice(start, end),
                nextCursor: replayEvents[end - 1]?.eventId || null,
                nextCursorOrdinal: end > 0 ? end - 1 : null,
                previousCursor: start > 0 ? replayEvents[start]?.eventId || null : null,
                complete: start === 0,
                snapshot,
                segments: segmentMetadata,
                cursorReset: false,
            };
        }
        return {
            ok: true,

            events: selected.events,
            nextCursor: selected.nextCursor,
            nextCursorOrdinal: selected.nextCursorOrdinal,
            complete: selected.complete,
            snapshot,
            segments: segmentMetadata,
            cursorReset,
        };
    } catch (error) {
        return { ...toProjectionFailure(error instanceof Error ? error : String(error)), events: [] };
    }
}
