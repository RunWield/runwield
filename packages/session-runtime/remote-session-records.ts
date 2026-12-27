/** Laptop-only, read-only project projection. No laptop path crosses the bridge. */
import { isProjectId } from "@runwield/projects";
import { readSavedRemoteTranscripts } from "./persistence/saved-remote-transcripts.ts";
import { findRelatedRemoteSessionProject, readSessionProjectManifests } from "./persistence/laptop-session-files.ts";
import type {
    LastPlanReviewReference,
    LocalFileSessionStore,
    SessionTranscriptReference,
} from "./persistence/file-session-store-types.ts";
import { reasonForCandidate } from "./plan-session-lookup.ts";
import { summarizeResumableTranscript, buildProjectedSessionInfo } from "./session-transcript-projection.ts";
import type { RemotePlanSessionQuery, RemoteSessionRecords } from "./remote/protocol.ts";

export function projectRemoteSessionRecords(
    store: LocalFileSessionStore,
    transcript: SessionTranscriptReference,
    lastPlanReview: LastPlanReviewReference | null,
    query?: RemotePlanSessionQuery,
): RemoteSessionRecords {
    const { runwieldSessionId, projectId, transcriptPath } = transcript;
    const project = findRelatedRemoteSessionProject(store.path, projectId, transcriptPath);
    if (!project?.remote) throw new Error("Remote Session project is unavailable");
    const boundProjectId = project.remote.binding?.projectId;
    const planSessions: RemoteSessionRecords["planSessions"] = [];
    for (const manifest of query ? readSessionProjectManifests(project) : []) {
        if (query?.sessionId && manifest.runwieldSessionId !== query.sessionId) continue;
        if (manifest.projectId !== project.projectId) continue;
        const associations = (manifest.planAssociations || []).filter(
            (association) => association.planId === query?.planId,
        );
        if (!associations.length) continue;
        const currentSegment = manifest.segments.find((segment) => segment.segmentId === manifest.currentSegmentId);
        const currentSegmentKind = currentSegment?.kind || "session";
        let displayName = manifest.displayName?.trim() || null;
        let verified = false;
        try {
            const { entries } = readSavedRemoteTranscripts(manifest);
            const info = buildProjectedSessionInfo(entries, {
                sessionId: manifest.runwieldSessionId,
                cwd: manifest.transcriptCwd,
                transcriptPath: "",
            });
            displayName = info.name?.trim() || summarizeResumableTranscript(entries).firstMessage?.trim() || null;
            verified = true;
        } catch {
            // A damaged candidate remains visible, but cannot pass verification.
        }
        for (const planId of new Set(associations.map((association) => association.planId))) {
            const matching = associations.filter((association) => association.planId === planId);
            const latestPurpose = matching.at(-1)!.purpose;
            const reason = reasonForCandidate(currentSegmentKind, latestPurpose);
            planSessions.push({
                runwieldSessionId: manifest.runwieldSessionId,
                displayName,
                archivedAt: manifest.archivedAt || null,
                piSessionId: currentSegment?.piSessionId || "",
                transcriptPath: "",
                associations: matching,
                latestPurpose,
                currentSegmentKind,
                safePlanningResume: reason === null,
                reason,
                verified,
            });
        }
    }
    return {
        ...(isProjectId(boundProjectId) ? { projectId: boundProjectId } : {}),
        lastPlanReview,
        planAssociations: store.listSessionPlanAssociations(runwieldSessionId, projectId),
        planSessions,
    };
}
