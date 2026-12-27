/** Adapter-neutral, lossless export of one saved Session. */
import type { ManifestPlanAssociation } from "./plan-association.ts";
import type { SessionArtifactReference, FileSessionManifest } from "./persistence/file-session-store-types.ts";
import type { SessionRuntimeEvent } from "./events.ts";
import {
    readSavedTranscriptSegments,
    projectSegmentReplayEvents,
    type SavedTranscriptSegment,
} from "./session-transcript-manifest.ts";
import { summarizeProjectedEntries } from "./session-transcript-projection.ts";
import type { TranscriptEntry } from "./transcript-records.ts";

export type SessionExportSegment = {
    ordinal: number;
    kind: SavedTranscriptSegment["kind"];
    label: string;
    piSessionId: string;
    current: boolean;
    entries: TranscriptEntry[];
};

export type SessionExportIdentity = {
    runwieldSessionId: string | null;
    name: string | null;
    cwd: string;
    createdAt: string | null;
    updatedAt: string | null;
};

export type SessionExportDocument = {
    format: "runwield.session-export";
    version: 1;
    exportedAt: string;
    session: SessionExportIdentity;
    artifacts: SessionArtifactReference[];
    planAssociations: ManifestPlanAssociation[];
    segments: SessionExportSegment[];
};

export type SessionExportTimelineEvent = SessionRuntimeEvent & {
    segmentOrdinal: number;
    segmentKind: SessionExportSegment["kind"];
};

export type SessionExport = {
    document: SessionExportDocument;
    timeline: SessionExportTimelineEvent[];
};

type BuildSessionExportDocumentOptions = {
    session: SessionExportIdentity;
    segments: SavedTranscriptSegment[];
    artifacts: SessionArtifactReference[];
    planAssociations: ManifestPlanAssociation[];
};

export function buildSessionExportDocument(options: BuildSessionExportDocumentOptions): SessionExportDocument {
    return {
        format: "runwield.session-export",
        version: 1,
        exportedAt: new Date().toISOString(),
        session: options.session,
        artifacts: options.artifacts,
        planAssociations: options.planAssociations,
        segments: options.segments.map(({ ordinal, kind, label, piSessionId, current, entries }) => ({
            ordinal,
            kind,
            label,
            piSessionId,
            current,
            entries,
        })),
    };
}

/** Read all saved segments before returning the export. */
export async function readSavedSessionExport(manifest: FileSessionManifest, sessionId: string): Promise<SessionExport> {
    const options = {
        cwd: manifest.transcriptCwd,
        runwieldSessionId: manifest.runwieldSessionId,
        runtimeSessionId: sessionId,
        currentSegmentId: manifest.currentSegmentId,
        segments: manifest.segments,
    };
    const verified = await readSavedTranscriptSegments(options);
    // Older manifests keep the Session Name only in Pi session_info entries.
    const savedName = summarizeProjectedEntries(verified.flatMap((segment) => segment.entries)).name;
    return {
        document: buildSessionExportDocument({
            session: {
                runwieldSessionId: manifest.runwieldSessionId,
                name: manifest.displayName || savedName || null,
                cwd: manifest.transcriptCwd,
                createdAt: manifest.createdAt,
                updatedAt: manifest.updatedAt,
            },
            segments: verified,
            artifacts: manifest.artifacts || [],
            planAssociations: manifest.planAssociations || [],
        }),
        timeline: projectSegmentReplayEvents(verified, options).map(
            (event) => ({ ...event, sessionId }) as SessionExportTimelineEvent,
        ),
    };
}
