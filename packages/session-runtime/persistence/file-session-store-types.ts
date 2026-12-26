import type { ArtifactKind } from "@runwield/resources/artifact-kind";
import type { SessionSegmentLineageEvidence } from "./segment-lineage.ts";
import type { ReviewAnswerReference } from "@runwield/plan-lifecycle";
import type { ManifestPlanAssociation, PlanAssociation } from "../plan-association.ts";

/**
 * @module session-runtime/persistence/file-session-store-types
 * Domain contracts for file-authoritative Session storage.
 */

/** The transcript selected by one execution. The manifest may default to a different segment. */
export interface SessionTranscriptReference {
    segmentId: string;
    runwieldSessionId: string;
    projectId: string;
    piSessionId: string;
    transcriptPath: string;
    transcriptCwd: string;
}

export interface SessionTranscriptSegment extends SessionTranscriptReference {
    ordinal: number;
    kind: string;
    headerVersion: number | null;
    headerTimestamp: string | null;
    firstCatalogedAt: string;
    lastCatalogedAt: string;
    lineageParentSegmentId: string | null;
    lineageParentPiSessionId: string | null;
    lineageGroupKey: string | null;
    lineageRecordedAt: string | null;
}

export interface SessionLineageDiagnostic {
    code: "valid" | "missing_lineage" | "ambiguous_lineage" | "orphaned_lineage" | "cyclic_lineage";
    segmentId: string | null;
    message: string;
}

export type ProcessKind = "workspace" | "tui" | "acp" | "test";

export type SessionArtifactKind = ArtifactKind;

export interface SessionArtifactReference {
    artifactId: string;
    kind: SessionArtifactKind;
    path: string;
    title: string;
    registeredAt: string;
    registeredBy: string;
    sourceSegmentId: string | null;
}

export interface PlanReviewImageReference {
    ref: string;
    name: string;
    mimeType: string;
    digest: string;
}

export interface PlanReviewImages {
    segmentId: string;
    attachments: PlanReviewImageReference[];
}

export interface LastPlanReviewReference {
    planId: string;
    planName: string;
    planningAgentName: string;
    requestedAt: string;
    submission?: ReviewAnswerReference;
    approvalImages?: PlanReviewImages;
    handledOperationId?: string;
    workspaceSubmission?: boolean;
}

export interface RegisterSessionArtifactOptions {
    kind: SessionArtifactKind;
    path: string;
    title: string;
    registeredBy: string;
    sourceSegmentId?: string | null;
    idFactory?: () => string;
    now?: () => string;
}

export interface RemoteSessionProjectBinding {
    projectId: string;
    personalOwnerIdentity: string;
    executionAccountHome: string;
    checkoutRoot: string;
    checkoutDirectory: string;
}

export interface SessionRemoteHost {
    hostname: string;
    user: string;
    port: number;
    hostKeyFingerprint: string | null;
}

export interface RemoteSessionProjectTarget {
    cwd: string;
    primaryRoot: string | null;
    gitRoot: string | null;
}

export interface RemoteProjectLocator {
    host: SessionRemoteHost;
    root: string;
    /** Retained only from authenticated inspection while this root was authorized. */
    binding?: RemoteSessionProjectBinding;
    /** Display and reconnect command only; not an identity field. */
    targetLabel?: string;
    /** Identities the user confirmed are this project's server. */
    acceptedHosts?: SessionRemoteHost[];
    /** Identities the user said are a different server. */
    refusedHosts?: SessionRemoteHost[];
}

export interface FileSessionProject {
    projectId: string;
    /** Accept this historical key when recovering a legacy store. */
    legacyProjectId?: string;
    displayName: string;
    registeredRoot: string;
    currentRoot: string;
    remote?: RemoteProjectLocator;
    lifecycle: "enabled" | "disabled" | "removed";
    accessScope?: "local_runtime" | "workspace";
    createdAt: string;
    updatedAt: string;
    disabledAt: string | null;
    removedAt: string | null;
    restoredAt: string | null;
    relinkedAt: string | null;
}

export interface FileSessionManifest {
    version: number;
    runwieldSessionId: string;
    projectId: string;
    transcriptCwd: string;
    displayName: string | null;
    source: string;
    createdAt: string;
    updatedAt: string;
    currentSegmentId: string;
    archivedAt?: string | null;
    segments: SessionTranscriptSegment[];
    artifacts?: SessionArtifactReference[];
    planAssociations?: ManifestPlanAssociation[];
    lastPlanReview?: LastPlanReviewReference;
}

export interface OpenFileSessionStoreOptions {
    baseDir?: string;
    now?: () => string;
}

export interface EnsureSessionCatalogOptions {
    projectId: string;
    piSessionId: string;
    transcriptPath: string;
    transcriptCwd: string;
    headerVersion?: number | null;
    headerTimestamp?: string | null;
    source?: "catalog" | "created" | "imported";
    idFactory?: () => string;
    now?: () => string;
}

export interface EnsureRuntimeProjectOptions {
    root: string;
    now?: () => string;
}

export interface CatalogedTranscriptLocator {
    sessionPath: string;
    piSessionId: string;
    headerCwd: string;
    headerVersion: number | null;
    headerTimestamp: string | null;
}

export interface LocatedSegmentLineage {
    locator: CatalogedTranscriptLocator;
    lineage: SessionSegmentLineageEvidence;
}

export type LineageReadResult =
    | { kind: "absent" }
    | { kind: "valid"; lineage: SessionSegmentLineageEvidence }
    | { kind: "malformed"; reason: string };

export interface SessionLocator {
    transcriptPath?: string;
    projectId?: string;
    piSessionId?: string;
}

export interface CatalogedSession {
    archivedAt: string | null;
    runwieldSessionId: string;
    projectId: string;
    displayName: string | null;
    source: string;
    piSessionId: string;
    transcriptPath: string;
    transcriptCwd: string;
    headerVersion: number | null;
    headerTimestamp: string | null;
    firstCatalogedAt: string;
    lastCatalogedAt: string;
    planAssociations?: ManifestPlanAssociation[];
}

export interface CatalogDiagnostic {
    sessionPath: string;
    code: string;
    message: string;
}

export interface ListSessionOptions {
    archiveState?: "active" | "archived" | "all";
    /** Return the entire sorted catalog for a caller that filters its own visible page. */
    all?: boolean;
    catalog?: boolean;
    fullRescan?: boolean;
    page?: number;
    pageSize?: number;
    idFactory?: () => string;
    now?: () => string;
}

export interface SessionListResult {
    sessions: CatalogedSession[];
    diagnostics: CatalogDiagnostic[];
    page: number;
    pageSize: number;
    total: number;
    hasNext: boolean;
    hasPrevious: boolean;
}

export interface SessionCatalogResult {
    cataloged: CatalogedSession[];
    diagnostics: CatalogDiagnostic[];
}

export interface SegmentAppendOptions {
    runwieldSessionId: string;
    projectId: string;
    piSessionId: string;
    transcriptPath: string;
    transcriptCwd: string;
    kind: "planning" | "execution" | "semantic_repair" | "validation_repair";
    lineageParentSegmentId?: string | null;
    lineageParentPiSessionId?: string | null;
    lineageGroupKey?: string | null;
    idFactory?: () => string;
    now?: () => string;
}

export interface TranscriptEvidence {
    byteLength: number;
    terminalEntryId: string | null;
    digestHex: string;
}

export interface SessionTranscriptSnapshot {
    contents: string;
    evidence: TranscriptEvidence;
}

export interface LocalFileSessionStore {
    path: string;
    /** Session files are hosted separately when a Workspace adapter also owns a database. */
    sessionStorageDirectory?: string;
    close(): void;
    ensureRuntimeProject(options: EnsureRuntimeProjectOptions): FileSessionProject;
    listSessionProjects(): FileSessionProject[];
    getSessionProjectById(projectId: string): FileSessionProject | null;
    listProjectRootEvidence(
        projectId: string,
    ): Array<{ enteredRoot: string; canonicalRoot: string; rootState: string }>;
    requireSessionProjectRoot(projectId: string): string;
    findSessionByLocator(locator: SessionLocator): CatalogedSession | null;
    getSessionById(runwieldSessionId: string, projectId?: string): CatalogedSession | null;
    readSessionManifest(runwieldSessionId: string, projectId: string): FileSessionManifest | null;
    archiveSession(runwieldSessionId: string, projectId?: string): CatalogedSession;
    unarchiveSession(runwieldSessionId: string, projectId?: string): CatalogedSession;
    ensureSessionCatalogRecord(locator: EnsureSessionCatalogOptions): Promise<CatalogedSession>;
    listProjectSessions(projectId: string, options?: ListSessionOptions): Promise<SessionListResult>;
    catalogProjectSessions(projectId: string, options?: ListSessionOptions): Promise<SessionCatalogResult>;
    listSessionTranscriptSegments(runwieldSessionId: string): SessionTranscriptSegment[];
    listSessionArtifacts(runwieldSessionId: string, projectId?: string): SessionArtifactReference[];
    listSessionPlanAssociations(runwieldSessionId: string, projectId?: string): ManifestPlanAssociation[];
    getLastPlanReview(runwieldSessionId: string, projectId?: string): LastPlanReviewReference | null;
    getCurrentSessionSegment(runwieldSessionId: string): SessionTranscriptSegment | null;
    readSessionTranscript(transcript: SessionTranscriptReference): string;
    appendSessionTranscript(transcript: SessionTranscriptReference, entries: string): void;
    rewriteSessionTranscript(transcript: SessionTranscriptReference, contents: string): void;
    appendSessionTranscriptSegment(options: SegmentAppendOptions): Promise<SessionTranscriptSegment>;
    registerSessionArtifact(
        transcript: SessionTranscriptReference,
        options: RegisterSessionArtifactOptions,
    ): SessionArtifactReference;
    recordPlanAssociation(transcript: SessionTranscriptReference, entry: PlanAssociation): ManifestPlanAssociation;
    recordLastPlanReview(
        transcript: SessionTranscriptReference,
        review: Pick<
            LastPlanReviewReference,
            | "planId"
            | "planName"
            | "planningAgentName"
            | "submission"
            | "handledOperationId"
            | "workspaceSubmission"
            | "approvalImages"
        >,
        previous?: LastPlanReviewReference,
    ): LastPlanReviewReference;
}
