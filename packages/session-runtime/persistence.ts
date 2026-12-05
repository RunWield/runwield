import { openLocalFileSessionStore as openNativeSessionFileStore } from "./persistence/file-session-store-local.ts";
import { planAssociationAtTime, type AssociationTimeScope } from "./plan-association.ts";
import type { LocalFileSessionStore, OpenFileSessionStoreOptions } from "./persistence/file-session-store-types.ts";

export const openLocalFileSessionStore: (options?: OpenFileSessionStoreOptions) => LocalFileSessionStore =
    openNativeSessionFileStore;

/** Resolve a Plan from the Session's committed evidence at the observation time. */
export function readCommittedSessionPlanIdAtTime(
    runwieldSessionId: string,
    scope: AssociationTimeScope,
    projectId?: string,
): string | undefined {
    try {
        const store = openLocalFileSessionStore();
        try {
            const associations = store.listSessionPlanAssociations(runwieldSessionId, projectId);
            if (associations.length > 0) {
                return planAssociationAtTime(
                    associations,
                    store.listSessionTranscriptSegments(runwieldSessionId),
                    scope,
                )?.planId;
            }
        } finally {
            store.close();
        }
    } catch {
        // Preserve the measurement when its committed Session evidence is unavailable.
    }
    return undefined;
}

export type {
    ActivationOptions,
    CatalogDiagnostic,
    CatalogedSession,
    CatalogedTranscriptLocator,
    DiscardOrphanOptions,
    EnsureRuntimeProjectOptions,
    EnsureSessionCatalogOptions,
    FileActivationProof,
    FileSessionActivation,
    FileSessionGeneration,
    FileSessionManifest,
    FileSessionProject,
    InitialSessionActivationOptions,
    InspectRolloverOptions,
    LastPlanReviewReference,
    ListSessionOptions,
    LocalFileSessionStore,
    OpenFileSessionStoreOptions,
    OrphanRolloverCandidate,
    OrphanSearchOptions,
    PendingTranscriptMigration,
    PlanReviewImageReference,
    PlanReviewImages,
    ProcessKind,
    ReconcileOptions,
    ReconcileSession,
    RegisterSessionArtifactOptions,
    RemoteProjectLocator,
    RemoteSessionProjectBinding,
    RolloverCommitResult,
    RolloverInspection,
    RolloverOptions,
    SegmentAppendOptions,
    SegmentSealOptions,
    SessionActivationView,
    SessionArtifactKind,
    SessionArtifactReference,
    SessionCatalogResult,
    SessionControlSnapshot,
    SessionLineageDiagnostic,
    SessionListResult,
    SessionLocator,
    SessionPhase,
    SessionRecoveryOptions,
    SessionTranscriptSegment,
    SuccessorLocator,
    TranscriptEvidence,
} from "./persistence/file-session-store-types.ts";
export { savePlanReviewImages, type PlanReviewImage } from "./persistence/session-attachments.ts";
