import type {
    ExecutionRecoveryAction,
    PlanWorkflowAttempt,
    PlanExecutionReservation,
    FrozenPlanExecutionDocuments,
} from "../execution.ts";
import type { DoctorIssue, PruneResult, RetentionKind } from "../maintenance.ts";
import type { PlanUnshareIntent, PlanUnshareTargetOptions } from "../collaboration-unshare.ts";
import type { PlanId } from "@runwield/plan-storage-format";
import type { ReviewIntegrationNote } from "@runwield/tools";
import type {
    CollaborationIntent,
    CollaborationOperationResult,
    LegacyUnshareRecovery,
} from "../collaboration-operation-receipts.ts";
import type { ControllerRecord } from "../controller-state.ts";
import type { PlanFrontMatter } from "../document.ts";
import type { PlanDefinitionChanges, PlanDeviationProposal } from "../format.ts";
import type {
    ManagedExecutionCheckpoint,
    ManagedLifecycleDecision,
    PlanHumanReviewMetadata,
    PlanWorktreeExpectation,
    PlanReviewPresentation,
    ReviewAnswerReference,
    SequenceChildInput,
    SequenceReviewDecision,
    SharedPlanReviewDecision,
    ProjectPlanReviewEventResult,
} from "../lifecycle.ts";
import type { SequenceReviewDocument } from "../live-review.ts";
import type {
    AcceptedReviewAnswer,
    OperationOutcome,
    SavedChildFeaturePlan,
    SequenceReviewResult,
    SharedPlanReviewActionResult,
} from "../operation-receipts.ts";
import type { PlanImportCommitted, PlanImportOptions } from "../package-storage.ts";
import type { PlanDocumentView, PreparedPlanDocumentEdit } from "../project-plan-documents.ts";
import type {
    CreateProjectWorkRecord,
    PackagePublicationManifest,
    PackageWorkflowInput,
    ProjectWorkRecord,
} from "../store.ts";
import type {
    LegacyManagedPlanAuthoring,
    ManagedPlanCreation,
    ManagedPlanRevision,
    ProjectStoreBinding,
} from "./wire.ts";
import type {
    ExecutionPublicationPolicy,
    PackagePublicationReference,
    PublicationOwnerClaim,
} from "../publication-copies.ts";
import type { UnsharePlanConfirmation } from "../sharing.ts";
import type {
    GeneratedWorkRecordSections,
    PlanRecordingContext,
    PublishedDeliverySources,
    WorkRecordResource,
    WorkRecordSearchResult,
} from "../work-records.ts";
import type {
    ArchivedPlanDocument,
    ArchivedPlanEntry,
    LoadedPlan,
    PlanListEntry,
    PlanResource,
    ReadPlanResourceCatalogResult,
} from "../project-plan-catalog.ts";
import type { ChildFeaturePlanDescriptor, ChildPlanWriteOptions } from "../authoring.ts";
import type {
    RetainedCleanupRequest,
    RetainedControllerCheckpoint,
    RetainedFamilyCheckpoint,
    RetainedFamilyRequest,
    RetainedRecordingContext,
    RetainedManagedExecution,
} from "../managed-retained-execution.ts";

export interface ProjectStorePublicationSettlement extends PlanMutation {
    kind: "settle-publication";
    reference: PackagePublicationReference;
}
export interface ProjectStoreInPlaceSettlement extends PlanMutation {
    kind: "settle-in-place";
    attemptId: string;
}
export interface ProjectStorePublicationCheck {
    kind: "check-publication-owner";
    planId: string;
    claim: PublicationOwnerClaim;
}
export interface ProjectStorePublicationRead {
    kind: "read-publication";
    planId: string;
    reference: PackagePublicationReference;
}
export interface ProjectStorePublicationReferenceRead {
    kind: "read-publication-reference";
    planId: string;
    planName: string;
}
export interface ProjectStorePublicationReference {
    publicationReference: PackagePublicationReference | null;
}
export interface ProjectStorePublication {
    manifest: PackagePublicationManifest;
}
export interface ProjectStoreExecutionRead {
    kind: "read-execution";
    planId: string;
}
export interface ProjectStoreExecutionDocumentsRead {
    kind: "read-execution-documents";
    planId: string;
    input: PackageWorkflowInput;
}
export interface ProjectStoreExecution {
    execution: { attemptId: string; input: PackageWorkflowInput; executionMode?: "non_git_in_place" } | null;
}
export interface ProjectStoreWorkflowAttemptsRead {
    kind: "read-workflow-attempts";
    planIds: PlanId[];
}
export interface ProjectStoreWorkflowAttempts {
    workflowAttempts: PlanWorkflowAttempt[];
}
export interface ProjectStoreExecutionDocuments {
    documents: FrozenPlanExecutionDocuments;
}
export interface ProjectStoreResolve {
    kind: "resolve-plan";
    reference: string;
}
export type ProjectStoreList = { kind: "list-plans" } | { kind: "list-plan-documents" };
export interface ProjectStorePlan {
    plan: LoadedPlan | null;
}
export interface ProjectStoreCatalog {
    plans: PlanListEntry[];
}
export interface ProjectStoreDocumentsRead {
    kind: "read-documents";
    planId: string;
    resource: string;
}
export interface ProjectStoreDocumentView {
    documentView: PlanDocumentView;
}
export interface ProjectStoreRead {
    kind: "read";
    planId: string;
    resource: string;
}
interface PlanMutation {
    operationId: string;
    planId: string;
    expectedRevision: string;
}
export interface ProjectStoreDocumentWrite extends PlanMutation {
    kind: "save-document";
    resource: string;
    body: string;
}
interface ProjectStoreHistoryRestore extends PlanMutation {
    kind: "restore-history";
    version: string;
}
export interface HistoryCursor {
    offset: number;
    snapshot: string;
}
type HistoryPlanTarget = { planId: string; reference?: never } | { reference: string; planId?: never };
type ProjectStoreHistoryList = HistoryCursor & HistoryPlanTarget & { kind: "list-history" };
type ProjectStoreHistoryShow = HistoryCursor & HistoryPlanTarget & { kind: "show-history"; version: string };
export interface ProjectStoreProseWrite extends PlanMutation {
    kind: "save-prose";
    body: string;
}
export interface ProjectStoreDefinitionWrite extends PlanMutation {
    kind: "save-definition";
    changes: PlanDefinitionChanges;
}
export interface ProjectStoreEventWrite extends PlanMutation {
    kind: "record-event";
    event: "review_approved" | "review_feedback" | "hold_reset_to_draft" | "readiness_passed" | "epic_readiness_passed";
}
export interface ProjectStoreCheckpoint extends PlanMutation {
    kind: "execution-checkpoint";
    attemptId: string;
    checkpoint: ManagedExecutionCheckpoint;
}
export interface ProjectStoreReconcile {
    kind: "reconcile";
    planId: string;
    operationId: string;
}
export interface ProjectStoreReserveExecution extends PlanMutation {
    kind: "reserve-execution";
    reservation: PlanExecutionReservation;
}
export interface ProjectStorePublicationPolicy extends PlanMutation {
    kind: "freeze-publication-policy";
    attemptId: string;
    policy: ExecutionPublicationPolicy;
}
export interface ProjectStoreSeal extends PlanMutation {
    kind: "seal-publication";
    preparation?: boolean;
    publicationPolicy?: ExecutionPublicationPolicy;
    attemptId: string;
    validatedCommit: string;
    targetBranch: string;
}
export interface ProjectStoreFrozenRead {
    kind: "read-frozen";
    planId: string;
    snapshotId: string;
    snapshotDigest: string;
    attemptId: string;
    resource: string;
}
export interface ProjectStoreRecordingVerification {
    kind: "verify-recording-delivery";
    planId: string;
    reference: PackagePublicationReference;
}
export interface ProjectStoreRecordingContextRead {
    kind: "read-recording-context";
    planId: string;
    automatic: boolean;
    pendingPublication: boolean;
}
export interface ProjectStoreDeliverySourcesRead {
    kind: "read-delivery-sources";
    planId: string;
    reference: PackagePublicationReference;
    confirmed: boolean;
}
export interface ProjectStoreRecordingReservation extends PlanMutation {
    kind: "reserve-recording";
    attemptId: string;
    reference?: PackagePublicationReference;
}
export interface ProjectStoreRecordingWrite extends PlanMutation {
    kind: "prepare-record";
    attemptId: string;
    reference?: PackagePublicationReference;
    sections: GeneratedWorkRecordSections;
}
export interface ProjectStoreRecordingContext {
    recording: PlanRecordingContext | null;
}
export interface ProjectStoreDeliverySources {
    sources: PublishedDeliverySources;
}
export interface ProjectStoreRecordSave extends PlanMutation {
    kind: "save-record";
    title: string;
    summary: string;
}
export interface ProjectStoreFamilyControllerRead extends RetainedFamilyRequest {
    kind: "read-retained-family-controller";
}
export interface ProjectStoreFamilyControllerCheckpoint extends RetainedFamilyCheckpoint {
    kind: "checkpoint-retained-family-controller";
}
export interface ProjectStoreFamilyControllerResult {
    familyController: ControllerRecord | null;
}
export interface ProjectStoreLifecycleDecision extends PlanMutation {
    kind: "lifecycle-decision";
    decision: ManagedLifecycleDecision;
}
export interface ProjectStoreRecoveryAction {
    kind: "recover-execution";
    operationId: string;
    planId: string;
    expectedRevision: string;
    attemptId: string | null;
    replacementAttemptId?: string;
    action: "non-git" | ExecutionRecoveryAction;
    controllerRevision: number | null;
}
export interface ProjectStoreReopenReview {
    kind: "reopen-review";
    operationId: string;
    planId: string;
    expectedRevision: string;
    attemptId: string;
}
export interface ProjectStoreUnsharePreview {
    kind: "unshare-preview";
    options: PlanUnshareIntent;
}
export interface ProjectStoreUnsharePreviewResult {
    unsharePreview: {
        confirmation: string;
        message: string;
        alreadyDeleted: boolean;
        details?: UnsharePlanConfirmation;
    };
}
export interface ProjectStoreCollaborationCommand {
    kind: "collaboration";
    operationId: string;
    planId?: PlanId;
    intent: CollaborationIntent;
}
export interface ProjectStoreCollaborationResultRead {
    kind: "read-collaboration-result";
    operationId: string;
}
export type ProjectStoreLegacyUnshareRecovery = {
    kind: "recover-legacy-unshare";
    operationId: string;
    options: PlanUnshareTargetOptions;
} & ({ planId: PlanId; reference?: never } | { reference: string; planId?: never });
export interface ProjectStoreLegacyUnshareResult {
    legacyUnshare: LegacyUnshareRecovery;
}
export interface ProjectStoreCollaborationResult {
    collaborationResult: CollaborationOperationResult;
}
export interface ProjectStoreShareIdentityRead {
    kind: "inspect-share-identity";
    operationId: string;
}
export interface ProjectStoreShareIdentity {
    sharePlanId: PlanId | null;
    shareEffectStarted: boolean;
}
export interface ProjectStorePushIdentityRead {
    kind: "inspect-push-identity";
    operationId: string;
}
export interface ProjectStorePushIdentity {
    pushPlanId: PlanId | null;
    pushEffectStarted: boolean;
}
export interface ProjectStoreEpicArtifact extends PlanMutation {
    kind: "save-epic-artifact";
    resource: string;
    body: string;
}
export interface ProjectStoreEpicQa extends PlanMutation {
    kind: "append-epic-qa";
    childPlanId: string;
    childRevision: string;
    childHeading: string;
    checklistMarkdown: string;
}
export interface ProjectStoreEpicProjection {
    kind: "epic-projection";
    operationId: string;
    planId: string;
    expectedRevision: string;
    childPlanId: string;
    childRevision: string;
    projection: "deviations" | "notes";
    notes: ReviewIntegrationNote[];
}
export interface ProjectStoreDeviation {
    kind: "record-deviation";
    operationId: string;
    planId: string;
    expectedRevision: string;
    proposal: PlanDeviationProposal;
}
export interface ProjectStoreSequenceSnapshot {
    kind: "sequence-snapshot";
    planId: string;
}
export interface ProjectStoreSequencePrepare {
    kind: "prepare-sequence";
    planId: string;
    operationId: string;
    expectedRevision: string;
    inputs: SequenceChildInput[] | null;
}
export interface ProjectStoreSequenceDecision {
    kind: "sequence-decision";
    planId: string;
    operationId: string;
    expectedRevision: string;
    documents: SequenceReviewDocument[];
    decision: SequenceReviewDecision;
}
export interface ProjectStoreSequenceResultRead {
    kind: "read-sequence-result";
    planId: string;
    operationId: string;
    projection?: "review";
}
export interface ProjectStoreSequenceDocuments {
    sequenceDocuments: SequenceReviewDocument[];
}
export interface ProjectStoreSequenceResult {
    sequenceResult: SequenceReviewResult;
}
export interface ProjectStoreSequenceReviewResult {
    sequenceReview: ProjectPlanReviewEventResult;
}
export interface ProjectStoreAuthorChildren {
    kind: "author-children";
    operationId: string;
    planId: string;
    expectedRevision: string;
    children: ChildFeaturePlanDescriptor[];
    options: ChildPlanWriteOptions;
    finalize: boolean;
}
export interface ProjectStoreAuthoringResultRead extends HistoryCursor {
    kind: "read-authoring-result";
    planId: PlanId;
    authoringOperationId: string;
    revision: string;
}
export interface ProjectStoreChildrenResultRead {
    kind: "read-children-result";
    planId: string;
    operationId: string;
}
export interface ProjectStoreChildrenResult {
    children: SavedChildFeaturePlan[];
}
export interface ProjectStoreRetainedRecordingSettle extends RetainedCleanupRequest {
    kind: "settle-retained-record";
}
export interface ProjectStoreRetainedRecordingRead {
    kind: "read-retained-recording";
    reference: string;
    /** When provided, reference is the exact durable ID of the selected attempt's Plan. */
    attemptId?: string;
    pendingPublication: boolean;
}
export interface ProjectStoreRetainedRecordingPrepare extends RetainedCleanupRequest {
    kind: "prepare-retained-record";
    pendingPublication: boolean;
    sections: GeneratedWorkRecordSections | null;
}
export interface ProjectStoreRetainedRecordingResult {
    retainedRecording: RetainedRecordingContext | null;
}
export interface ProjectStoreRetainedAbandonment extends RetainedCleanupRequest {
    kind: "settle-retained-abandonment";
}
export interface ProjectStoreRetainedCleanup extends RetainedCleanupRequest {
    kind: "settle-retained-cleanup";
}
export interface ProjectStoreRetainedCheckpoint extends RetainedControllerCheckpoint {
    kind: "checkpoint-retained-execution";
}
export interface ProjectStoreRetainedRead {
    kind: "read-retained-execution";
    reference: string;
    attemptId: string | null;
}
export interface ProjectStoreRetained {
    retainedExecution: RetainedManagedExecution | null;
}
export interface ProjectStoreArchiveCatalogRead {
    kind: "archive-catalog";
}
export interface ProjectStoreArchiveCatalog {
    archives: ArchivedPlanEntry[];
}
export interface ProjectStoreArchivedRead {
    kind: "read-archive";
    reference: string;
}
export interface ProjectStoreArchived {
    archived: ArchivedPlanDocument | null;
}
export interface ProjectStoreArchive extends PlanMutation {
    kind: "archive-plan";
    reason: string;
    force: boolean;
    now: string;
}
export interface ProjectStoreRestore extends PlanMutation {
    kind: "restore-plan";
}
export interface ProjectStoreRename extends PlanMutation {
    kind: "rename-plan";
    name: string;
}
export interface ProjectStoreResourceCatalogRead {
    kind: "plan-resource-catalog";
}
export interface ProjectStoreResourceCatalog {
    resourceCatalog: ReadPlanResourceCatalogResult;
}
export interface ProjectStorePlanResourceRead {
    kind: "plan-resource";
    planId: string;
}
export interface ProjectStorePlanResource {
    planResource: PlanResource;
}
export interface ProjectStoreReviewPresentationRead {
    kind: "review-presentation";
    planId: string;
}
export interface ProjectStoreReviewPresentation {
    presentation: PlanReviewPresentation;
}
export interface ProjectStoreHumanReview extends PlanMutation {
    kind: "record-human-review";
    metadata: PlanHumanReviewMetadata;
}
export interface ProjectStoreEpicReview extends PlanMutation {
    kind: "save-epic-review";
    review: PlanFrontMatter["epicIntegrationReview"];
}
export interface ProjectStoreReviewCapture {
    kind: "capture-review";
    planId: string;
    expectedRevision: string;
}
export interface ProjectStoreReviewInput {
    reviewInput: PackageWorkflowInput;
}
export interface ProjectStoreReviewDecision extends PlanMutation {
    kind: "review-decision";
    sourceStatus: PlanFrontMatter["status"];
    sourceMarkdown: string;
    controllerRevision: number | null;
    reviewDocumentRevision?: string;
    sourceWorktree?: PlanWorktreeExpectation;
    input: PackageWorkflowInput;
    decision: SharedPlanReviewDecision;
    classification: PlanFrontMatter["classification"];
    workKind: PlanFrontMatter["workKind"] | null;
}

/** Check the exact displayed source of a retained review without admitting an answer. */
export interface ProjectStoreReviewSourceCheck extends Pick<
    ProjectStoreReviewDecision,
    | "planId"
    | "expectedRevision"
    | "sourceStatus"
    | "sourceMarkdown"
    | "controllerRevision"
    | "sourceWorktree"
    | "input"
> {
    kind: "check-review-source";
}

/** Read proof for a saved managed review using only its identity and digests. */
export interface ProjectStoreReviewDecisionLookup {
    kind: "lookup-review-decision";
    planId: string;
    reviewOperationId: string;
    documentRevision: string;
    decisionDigest: string;
}
/** Resume receipt settlement for the exact accepted answer on its original owner. */
export interface ProjectStoreReviewDecisionResume extends Omit<ProjectStoreReviewDecisionLookup, "kind"> {
    kind: "resume-review-decision";
}

export interface ProjectStoreRecordCreate {
    kind: "create-project-work-record";
    operationId: string;
    input: CreateProjectWorkRecord;
}
export interface ProjectStoreRecordCreated {
    operationId: string;
    createdRecord: Pick<ProjectWorkRecord, "markdown" | "relativePath">;
}
export interface ProjectStoreRecordCatalog {
    kind: "record-catalog";
}
export interface ProjectStoreRecordQuery {
    kind: "record-query";
    query: string;
    limit: number;
    accessMode: "current" | "all";
}
export interface ProjectStoreRecordResources {
    recordResources: WorkRecordResource[];
}
export interface ProjectStoreRecordQueryResult {
    recordSearch: WorkRecordSearchResult;
}
export interface ProjectStoreRecordRead {
    kind: "read-record";
    planId: string;
    recordId: string;
}
export interface ProjectStoreRecordSearch {
    kind: "search-records";
    planId: string;
    query: string;
    limit: number;
}
export interface ProjectStoreRecordIndex extends PlanMutation {
    kind: "reconcile-record-index";
    recordId: string;
}
export interface ProjectStoreRecord {
    recordId: string;
    markdown: string;
}
export interface ProjectStoreRecords {
    records: ProjectStoreRecord[];
}
export interface ProjectStoreCollaborationRead {
    kind: "read-collaboration";
    planId: string;
}
export interface ProjectStoreCollaboration {
    planId: string;
    spaceId: string;
    latestRevision: number;
}
export interface ProjectStoreInspectOwner {
    kind: "inspect-owner";
}
export interface ProjectStoreRepairOwner {
    kind: "repair-owner";
    operationId: string;
}
export interface ProjectStoreOwnerDiagnostics {
    ownerDiagnostics: DoctorIssue[];
}
export interface ProjectStoreImport extends PlanImportOptions {
    kind: "import-plans";
    operationId: string;
    selection: string;
}
export interface ProjectStoreImportRead {
    kind: "read-import-result";
    operationId: string;
}
export interface ProjectStoreImportResult {
    importResult: PlanImportCommitted;
}
export type ProjectStoreCommand =
    | ProjectStoreInspectOwner
    | ProjectStoreRepairOwner
    | ProjectStoreImport
    | ProjectStoreImportRead
    | ProjectStorePublicationSettlement
    | ProjectStoreInPlaceSettlement
    | ProjectStorePublicationCheck
    | ProjectStorePublicationRead
    | ProjectStorePublicationReferenceRead
    | ProjectStoreExecutionRead
    | ProjectStoreWorkflowAttemptsRead
    | ProjectStoreExecutionDocumentsRead
    | LegacyManagedPlanAuthoring
    | ManagedPlanCreation
    | ManagedPlanRevision
    | ProjectStoreResolve
    | ProjectStoreList
    | ProjectStoreCollaborationRead
    | ProjectStoreRecordingVerification
    | ProjectStoreRecordingContextRead
    | ProjectStoreDeliverySourcesRead
    | ProjectStoreRecordingReservation
    | ProjectStoreRecordingWrite
    | ProjectStoreRecordSave
    | ProjectStoreFamilyControllerRead
    | ProjectStoreFamilyControllerCheckpoint
    | ProjectStoreLifecycleDecision
    | ProjectStoreRecoveryAction
    | ProjectStoreReopenReview
    | ProjectStoreUnsharePreview
    | ProjectStoreCollaborationCommand
    | ProjectStoreCollaborationResultRead
    | ProjectStoreLegacyUnshareRecovery
    | ProjectStoreShareIdentityRead
    | ProjectStorePushIdentityRead
    | ProjectStoreEpicArtifact
    | ProjectStoreEpicQa
    | ProjectStoreEpicProjection
    | ProjectStoreDeviation
    | ProjectStoreSequenceSnapshot
    | ProjectStoreSequencePrepare
    | ProjectStoreSequenceDecision
    | ProjectStoreSequenceResultRead
    | ProjectStoreAuthorChildren
    | ProjectStoreChildrenResultRead
    | ProjectStoreAuthoringResultRead
    | ProjectStoreRetainedRecordingSettle
    | ProjectStoreRetainedRecordingRead
    | ProjectStoreRetainedRecordingPrepare
    | ProjectStoreRetainedAbandonment
    | ProjectStoreRetainedCleanup
    | ProjectStoreRetainedCheckpoint
    | ProjectStoreRetainedRead
    | ProjectStoreArchiveCatalogRead
    | ProjectStoreArchivedRead
    | ProjectStoreArchive
    | ProjectStoreRestore
    | ProjectStoreRename
    | ProjectStoreResourceCatalogRead
    | ProjectStorePlanResourceRead
    | ProjectStoreReviewPresentationRead
    | ProjectStoreHumanReview
    | ProjectStoreEpicReview
    | ProjectStoreReviewCapture
    | ProjectStoreReviewDecision
    | ProjectStoreReviewDecisionLookup
    | ProjectStoreReviewDecisionResume
    | ProjectStoreReviewSourceCheck
    | ProjectStoreRecordCreate
    | ProjectStoreRecordCatalog
    | ProjectStoreRecordQuery
    | ProjectStoreRecordRead
    | ProjectStoreRecordSearch
    | ProjectStoreRecordIndex
    | ProjectStoreReserveExecution
    | ProjectStorePublicationPolicy
    | ProjectStoreSeal
    | ProjectStoreFrozenRead
    | ProjectStoreDocumentsRead
    | ProjectStoreRead
    | (PlanMutation & { kind: "edit-documents"; edits: PreparedPlanDocumentEdit[] })
    | ProjectStoreDocumentWrite
    | ProjectStoreHistoryRestore
    | ({ kind: "preview-retention" } & HistoryCursor)
    | { kind: "settle-prune-copies"; target: RetentionKind; token: string }
    | { kind: "confirm-retention"; target: RetentionKind; token: string }
    | ProjectStoreHistoryList
    | ProjectStoreHistoryShow
    | ProjectStoreProseWrite
    | ProjectStoreDefinitionWrite
    | ProjectStoreCheckpoint
    | ProjectStoreEventWrite
    | ProjectStoreReconcile;
export interface ProjectStoreDocument {
    planId: string;
    resource: string;
    revision: string;
    body: string;
    writable: boolean;
}
export interface StoreTextPage {
    text: string;
    snapshot: string;
    complete: boolean;
}
export interface ProjectStoreReply {
    binding: ProjectStoreBinding;
    result:
        | ProjectStoreOwnerDiagnostics
        | ProjectStoreImportResult
        | ProjectStorePublication
        | ProjectStorePublicationReference
        | ProjectStoreExecution
        | ProjectStoreWorkflowAttempts
        | ProjectStoreExecutionDocuments
        | { retentionPage: StoreTextPage }
        | { pruneResult: PruneResult }
        | { historyPage: StoreTextPage }
        | { authoringPage: StoreTextPage | null }
        | ProjectStoreDocumentView
        | ProjectStoreDocument
        | (OperationOutcome & {
              reviewResult?: SharedPlanReviewActionResult;
              pushResultDigest?: string;
              unshareResultDigest?: string;
          })
        | ProjectStoreRecordingContext
        | ProjectStoreDeliverySources
        | ProjectStoreFamilyControllerResult
        | ProjectStoreRetained
        | ProjectStoreUnsharePreviewResult
        | ProjectStoreCollaborationResult
        | ProjectStoreLegacyUnshareResult
        | ProjectStoreShareIdentity
        | ProjectStorePushIdentity
        | ProjectStoreSequenceDocuments
        | ProjectStoreSequenceResult
        | ProjectStoreSequenceReviewResult
        | ProjectStoreChildrenResult
        | ProjectStoreRetainedRecordingResult
        | ProjectStoreArchiveCatalog
        | ProjectStoreArchived
        | ProjectStoreResourceCatalog
        | ProjectStorePlanResource
        | ProjectStoreReviewPresentation
        | ProjectStoreReviewInput
        | { reviewCommitted: boolean; answer?: AcceptedReviewAnswer & { reference: ReviewAnswerReference } }
        | { reviewSourceMatches: boolean }
        | ProjectStoreRecordCreated
        | ProjectStoreRecordResources
        | ProjectStoreRecordQueryResult
        | ProjectStoreRecords
        | ProjectStoreCollaboration
        | ProjectStorePlan
        | ProjectStoreCatalog;
}
