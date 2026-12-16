import { openLocalFileSessionStore as openNativeSessionFileStore } from "./persistence/file-session-store-local.ts";
import { planAssociationAtTime, type AssociationTimeScope } from "./plan-association.ts";
import type { LocalFileSessionStore, OpenFileSessionStoreOptions } from "./persistence/file-session-store-types.ts";

export const openLocalFileSessionStore: (options?: OpenFileSessionStoreOptions) => LocalFileSessionStore =
    openNativeSessionFileStore;

/** Resolve a Plan from the Session's committed evidence at the observation time. */
export function readCommittedSessionPlanIdAtTime(
    runwieldSessionId: string,
    scope: AssociationTimeScope,
    projectId: string,
): string | undefined {
    if (!scope.planName || !Number.isFinite(Date.parse(scope.ts))) return undefined;
    try {
        const store = openLocalFileSessionStore();
        try {
            const manifest = store.readSessionManifest(runwieldSessionId, projectId);
            if (manifest)
                return planAssociationAtTime(manifest.planAssociations ?? [], manifest.segments, scope)?.planId;
        } finally {
            store.close();
        }
    } catch {
        // Preserve the measurement when its committed Session evidence is unavailable.
    }
    return undefined;
}

export type {
    CatalogDiagnostic,
    CatalogedSession,
    CatalogedTranscriptLocator,
    EnsureRuntimeProjectOptions,
    EnsureSessionCatalogOptions,
    FileSessionManifest,
    FileSessionProject,
    LastPlanReviewReference,
    ListSessionOptions,
    LocalFileSessionStore,
    OpenFileSessionStoreOptions,
    PlanReviewImageReference,
    PlanReviewImages,
    ProcessKind,
    RegisterSessionArtifactOptions,
    RemoteProjectLocator,
    RemoteSessionProjectBinding,
    SegmentAppendOptions,
    SessionArtifactKind,
    SessionArtifactReference,
    SessionCatalogResult,
    SessionLineageDiagnostic,
    SessionListResult,
    SessionLocator,
    SessionTranscriptReference,
    SessionTranscriptSegment,
    TranscriptEvidence,
} from "./persistence/file-session-store-types.ts";
export { savePlanReviewImages, type PlanReviewImage } from "./persistence/session-attachments.ts";
