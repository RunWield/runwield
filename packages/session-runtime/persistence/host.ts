/** Native Session host integration. Callers own admission and transport. */
export {
    classifyRootSessionLocator,
    createRootSessionManager,
    getRootSessionBranchEntries,
    getRunWieldSessionDir,
    getRunWieldSessionMemoryBackupDir,
    getRunWieldSessionsBaseDir,
    isPathInside,
    listCatalogSafeRootSessionLocators,
    listPersistedRootSessions,
    openPersistedRootSession,
    readCatalogSafeRootSessionLocator,
    resolveCreatedRootSessionPath,
} from "./local-root-session.ts";
export type {
    CatalogSafeLocatorDiagnostic,
    CatalogSafeLocatorList,
    CatalogSafeLocatorOptions,
    CatalogSafeRootSessionLocator,
    ClassifyRootSessionLocatorOptions,
    CreatedSessionTranscriptSource,
    ListCatalogSafeLocatorsOptions,
    OpenedPersistedRootSession,
    PersistedRootSessionInfo,
    ReadCatalogSafeLocatorOptions,
    ResolvedPersistedRootSession,
    ResolvePersistedRootSessionOptions,
    RootSessionBranchReader,
    RootSessionCatalogStore,
    RootSessionLocatorClassification,
    RootSessionProjectLocator,
    RootSessionStartMode,
} from "./local-root-session.ts";
export type { StoredSessionProject } from "./file-session-storage.ts";
export type { CreatedRemoteRootTranscript, RemoteRootTranscriptInput } from "./laptop-session-files.ts";
export type {
    NativeSessionFileStore,
    NativeSessionRecoveryOptions,
    RemoteSessionProjectTarget,
    SessionRemoteHost,
    SessionTranscriptSnapshot,
} from "./file-session-store-types.ts";
export {
    bindRemoteSessionProject,
    ensureRemoteProject,
    listProjectsFromDisk,
    recordRemoteHostAnswer,
    remoteProjectRoot,
    remoteSessionProjectMatches,
    sameRemoteHost,
    sessionDirForRoot,
    syncTranscriptFileAndParent,
} from "./file-session-storage.ts";
export {
    createRemoteRootTranscript,
    findRelatedRemoteSessionProject,
    readSessionProjectManifests,
    requireRemoteSessionDirectory,
} from "./laptop-session-files.ts";
export {
    checkedPlanReviewImage,
    parseAttachmentRef,
    readPlanReviewSegmentImages,
    readSessionImageAttachment,
    resolveAttachmentPath,
    saveImageAttachment,
} from "./session-attachments.ts";
export type { ResolvedImageReference } from "./session-attachments.ts";
export { readCommittedRemoteLineage } from "./committed-remote-lineage.ts";
export { openLocalFileSessionStore as openNativeSessionFileStore } from "./file-session-store-local.ts";
