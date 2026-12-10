import ts from "typescript";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { listCiFiles } from "./ci-files.ts";
import { PLAN_STORE_QUALIFICATIONS, PLAN_TEST_SUPPORT } from "./plan-store-boundary-qualification.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const configuration = ts.readConfigFile(resolve(root, "tsconfig.bun.json"), ts.sys.readFile);
const compilerOptions = ts.parseJsonConfigFileContent(configuration.config, ts.sys, root).options;
const projectStoreSurface = "packages/plans/store.ts";
const agentFiles = "packages/plans/agent-files.ts";
const checkoutPlanStore = "packages/plans/checkout-plan-store.ts";
const projectPlanLifecycle = "packages/plans/project-lifecycle.ts";
const checkoutLifecycleEvents = "packages/plans/checkout-lifecycle-events.ts";
const projectPlanLifecycleExports = ["checkoutPlanLifecycle", "openProjectPlanLifecycle"];
const projectPlanLifecycleTypes = ["CheckoutPlanObservationInput", "ObservedCheckoutPlan", "WorkflowPlanEvent"];
const retiredProjectPlanLifecycle = "src/plan-store/project-lifecycle.ts";
const movedProjectPlanLifecycleMembers = new Set([
    ...projectPlanLifecycleExports,
    ...projectPlanLifecycleTypes,
    "applyObservedPlanEvent",
    "applyObservedPlanEventAndRead",
    "applyObservedPlanEventCommit",
    "applyWorkflowPlanEvent",
    "observeCheckoutPlan",
    "openPlanLifecycleForCheckout",
]);
const checkoutPlanSubmission = "packages/plans/checkout-plan-submission.ts";
const checkoutPlanSubmissionMembers = [
    "readPlanSubmissionRevision",
    "withPlanSubmission",
    "DefinitionSnapshot",
    "PlanSubmissionDocument",
    "PlanSubmissionOptions",
    "ReviewSnapshot",
    "SubmittedPlanVersion",
];
const movedCheckoutPlanSubmissionMembers = new Set(checkoutPlanSubmissionMembers);
const checkoutPlanSubmissionHosts = new Set([
    "packages/session-runtime/plan-written-tool.ts",
    "packages/connect/coordinator.ts",
    "test-support/integration/plans/checkout-plan-store.test.ts",
]);
const checkoutPlanStoreHosts = new Set([
    "apps/cli/cmd/load-plan/index.integration.test.ts",
    "apps/cli/cmd/load-plan/index.ts",
    "apps/cli/cmd/plans/history.ts",
    "test-support/integration/plans/plan-store-passive-reads.test.ts",
    "test-support/integration/plans/artifacts.test.ts",
    "test-support/integration/plans/checkout-plan-store.test.ts",
    "packages/plans/checkout-plan-presentation.ts",
    "test-support/integration/plans/sequence-review-handoff.test.ts",
    "test-support/integration/plans/sequence-review-start.test.ts",
    "test-support/integration/plans/sequence-review.test.ts",
    "test-support/integration/plans/testing/plan-query-fixture.ts",
    "test-support/integration/workflow/package-generated-artifact.test.ts",
    "test-support/integration/workflow/plan-executor.integration.test.ts",
    "test-support/integration/workflow/validation-loop-delivery.test.ts",
    "test-support/integration/tools/artifact-written.test.ts",
    "apps/workspace/session-artifact-route.integration.test.ts",
]);
const publicationCopiesSurface = "packages/plans/publication-copies.ts";
const checkoutPublication = "packages/plans/checkout-publication.ts";
const executionRecoveryEvidence = "packages/plans/execution-recovery-evidence.ts";
const checkoutExecution = "packages/plans/checkout-execution.ts";
const checkoutExecutionDocuments = "packages/plans/checkout-execution-documents.ts";
const checkoutRetainedDocumentEvidence = "packages/plans/checkout-retained-document-evidence.ts";
const checkoutImplementation = "packages/plans/checkout-implementation.ts";
const publicationRecovery = "packages/plans/publication-recovery.ts";
const publicationInput = "packages/plans/publication-input.ts";
const projectStoreBinding = "packages/plans/project-store-binding.ts";
const projectWorkflowScope = "packages/plans/project-workflow-scope.ts";
const checkoutWorkRecords = "packages/plans/checkout-work-records.ts";
const workRecordBackfill = "packages/plans/work-records/backfill.ts";
const workRecordImport = "packages/plans/work-records/import.ts";
const workRecordEligibility = "packages/plans/work-records/eligibility.ts";
const recording = "packages/plans/work-records/recording.ts";
const recordingAuthority = "packages/plans/work-records/recording-authority.ts";
const recordingBacklink = "packages/plans/work-records/recording-backlink.ts";
const recordGeneration = "packages/plans/work-records/generation.ts";
const packageRecording = "packages/plans/work-records/package-recording.ts";
const checkoutWorkRecordExports = [
    "checkoutWorkRecords",
    "WorkRecordBackfillDisposition",
    "WorkRecordBackfillEligible",
    "WorkRecordBackfillPreview",
    "WorkRecordBackfillSkipped",
    "WorkRecordBackfillSource",
    "WorkRecordBackfillSourceKind",
    "WorkRecordImportResult",
    "WorkRecordSkipReason",
    "WorkRecordRecorder",
    "WorkRecordRecorderResult",
    "WorkRecordRecorderSource",
    "WorkRecordRecorderTask",
    "WorkRecordRecordingIntent",
    "WorkRecordRecordingOptions",
    "WorkRecordRecordingResult",
    "WorkRecordRecordingStage",
    "WorkRecordRecordingTarget",
];
const checkoutArchive = "packages/plans/checkout-archive.ts";
const checkoutArchiveOperations = "packages/plans/checkout-archive/operations.ts";
const checkoutArchiveQualification = "packages/plans/testing/checkout-archive.ts";
const catalogLifecycle = "packages/plans/catalog-lifecycle.ts";
const retentionSurface = "packages/plans/retention.ts";
const retentionDirectory = "packages/plans/retention/";
const retentionOperations = retentionDirectory + "operations.ts";
const retentionLegacyArchive = retentionDirectory + "legacy-archive.ts";
const retiredRetentionFacades = new Set([
    "src/plan-store/archive-retention.ts",
    "src/plan-store/prune-effects.ts",
    "src/plan-store/prune-requests.ts",
    "src/plan-store/retention-selection.ts",
    "src/plan-store/retention.ts",
]);
const retiredRetentionMembers = new Set([
    "collectArchivedPlanUnits",
    "selectArchivedPlansForPrune",
    "deleteArchivedPlanUnit",
    "previewPlanRetention",
    "previewRecordRetention",
    "readExecutionRetention",
    "confirmRetention",
    "confirmPruneRequest",
    "pendingPruneRequest",
    "getPlanArchiveRetentionPolicy",
    "getWorkRecordRetentionPolicy",
]);
const checkoutWorktreeRegistry = "packages/plans/checkout-worktree-registry.ts";
const workRecordStore = "packages/plans/work-record-store.ts";
const preparedWorkRecord = "packages/plans/prepared-work-record.ts";
const preparedWorkRecordImports: Readonly<Record<string, readonly string[]>> = {
    [retentionOperations]: ["unfinishedRecordingPins"],
    "test-support/integration/work-records/package-store.test.ts": ["reservePreparedPackageRecord"],
};
const workRecordSupersession = "packages/plans/work-record-supersession.ts";
const workRecordFiles = "packages/plans/work-record-files.ts";
const projectStoreCollections = "packages/plans/project-store-collections.ts";
const workRecordIndex = "packages/plans/work-record-index.ts";
const workRecordIndexStorage = "packages/plans/work-records/index-storage.ts";
const workRecordSearch = "packages/plans/work-records/search.ts";
const projectPlanCatalog = "packages/plans/project-plan-catalog.ts";
const planMaintenance = "packages/plans/maintenance.ts";
const planningTarget = "packages/plans/planning-target.ts";
const retainedPlanningFixture = "packages/plans/testing/retained-planning.ts";
const retainedPlanningFixtureTests = new Set([
    "apps/cli/cmd/load-plan/reopen-plan-review-worktree.integration.test.ts",
    "test-support/integration/workflow/epic-branch-planning.integration.test.ts",
    "test-support/integration/workflow/planning-worktree.test.ts",
]);
const checkoutEpicDecomposition = "packages/plans/checkout-epic-decomposition.ts";
const decompositionChildren = "packages/plans/decomposition-children.ts";
const retiredDecompositionMembers = new Set([
    "authorPackageChildren",
    "finalizePlanDecomposition",
    "MaterializePlanChildrenOptions",
    "materializePlanChildren",
    "materializeSlicerDraft",
    "resolveChildPlanNames",
    "saveChildFeaturePlans",
]);
const retiredEpicDecomposition = new Set(["src/plan-store/children.ts", "src/plan-store/decomposition.ts"]);
const checkoutPlanning = "packages/plans/checkout-planning.ts";
const planningSiblingScopes = "packages/plans/planning-sibling-scopes.ts";
const retiredSiblingScopeMembers = new Set([
    "prepareEditedSiblingPlans",
    "reconcileSiblingScopes",
    "SiblingScopeRequest",
]);
const privatePlanningPreparation = [
    planningSiblingScopes,
    "packages/plans/planning-source.ts",
    "packages/plans/planning-worktree.ts",
    "packages/plans/planning-worktree-refresh.ts",
];
const retiredPlanningPreparation = new Set([
    "src/plan-store/sibling-scopes.ts",
    "src/plan-store/planning-source.ts",
    "src/shared/workflow/planning-worktree.ts",
    "src/shared/workflow/planning-worktree-refresh.ts",
    "src/shared/workflow/session-planning-worktree.ts",
]);
const publishedSources = "packages/plans/published-sources.ts";
const publishedRecordingSource = "packages/plans/published-recording-source.ts";
const workflowObservations = "packages/plans/workflow-observations.ts";
const checkoutPlanReview = "packages/plans/checkout-plan-review.ts";
const reviewContractTypes = ["PlanReviewOperationReference", "ReviewDecision"];
const checkoutPlanReviewTypes = [
    ...reviewContractTypes,
    "AcceptedPlanReview",
    "AcceptedPlanReadiness",
    "AcceptedSequenceApproval",
    "ApprovedExecutionReceipt",
    "LivePlanReviewReplay",
    "NativeSequenceHandoff",
    "ReadySequenceMember",
    "RetainedApprovedExecutionPlan",
    "RetainedReviewExecutionOperation",
    "SequenceApprovalHandoff",
    "SequenceApprovalMember",
];
const checkoutPlanReviewExports = [
    "checkoutPlanReview",
    "checkoutPlanApproval",
    "AcceptedPlanReviewSupersededError",
    "RetainedPlanReviewWriteInterruptedError",
    "SAVED_APPROVAL_CHANGED",
];
const reviewObservationContracts = new Map([
    ["packages/plans/workflow-observations.ts", "ExpectedPlanActionEvidence"],
    ["packages/plans/review-markdown.ts", "ReviewDocumentSource"],
]);
const retiredCheckoutReviewModules = new Set([
    "src/plan-store/approval-readiness.ts",
    "src/plan-store/lifecycle-review.ts",
    "src/plan-store/review.ts",
    "src/plan-store/sequence-review.ts",
    "src/shared/workflow/accepted-plan-review.ts",
]);
const individualReview = "packages/plans/individual-review.ts";
const sequenceReview = "packages/plans/sequence-review.ts";
const approvalReadiness = "packages/plans/approval-readiness.ts";
const checkoutReviewDrivers = [individualReview, sequenceReview, approvalReadiness];
const reviewDisplay = "packages/plans/native-review-display.ts";
const reviewSnapshots = "packages/plans/review-snapshots.ts";
const reviewVersions = "packages/plans/retained-review-versions.ts";
const sequenceReviewDisplay = "packages/plans/sequence-review-display.ts";
const planActionObservations = "packages/plans/workflow-action-observations.ts";
const checkoutPlanIdentity = "packages/plans/checkout-plan-identity.ts";
const reviewFixture = "packages/plans/testing/retained-review.ts";
const activePlanCatalog = "packages/plans/active-plan-catalog.ts";
const checkoutPlanWrites = "packages/plans/checkout-plan-writes.ts";
const checkoutMarkdown = "packages/plans/checkout-markdown.ts";
const checkoutPlanRead = "packages/plans/checkout-plan-read.ts";
const targetPlanRead = "packages/plans/target-plan-read.ts";
const projectPlanArtifacts = "packages/plans/project-plan-artifacts.ts";
const workflowEpicArtifacts = "packages/plans/workflow-epic-artifacts.ts";
const epicBranch = "packages/plans/epic-branch.ts";
const checkoutEpicBranches = "packages/plans/checkout-epic-branches.ts";
const checkoutEpicDelivery = "packages/plans/checkout-epic-delivery.ts";
const managedRetainedFiles = "packages/plans/managed-retained-execution-files.ts";
const managedRetainedLocation = "packages/plans/managed-retained-execution-location.ts";
const checkoutAccessSurface = "packages/plans/checkout-access.ts";
const checkoutPlanLocations = "packages/plans/checkout-plan-locations.ts";
const checkoutWorkflowPreparation = "packages/plans/checkout-workflow-preparation.ts";
const retiredWorkflowPreparation = ["src/plan-store/preparation.ts", "src/plan-store/workflows.ts"];
const checkoutWorkflowReference = "packages/plans/checkout-workflow-reference.ts";
const checkoutWorkflowAccess = "packages/plans/checkout-workflow-access.ts";
const checkoutAccessHost = "packages/plans/checkout-access-host.ts";
const checkoutAccessOperations: Readonly<Record<string, readonly string[]>> = {
    [checkoutAccessSurface]: [
        "checkoutPlanAccess",
        "PlanAccessMismatchError",
        "PlanAccess",
        "PlanExecutionContext",
        "PlanDocumentTarget",
    ],
    [checkoutAccessHost]: ["retainLocalPlanAccess", "selectLocalPlanAccess"],
};
const checkoutWorkflowHostImports: Readonly<Record<string, readonly string[]>> = {
    "packages/plans/checkout-plan-import.ts": ["retainLocalPlanAccess"],
    "packages/plans/collaboration/operations.ts": ["selectLocalPlanAccess"],
    "test-support/integration/workflow/package-execution.integration.test.ts": ["retainLocalPlanAccess"],
    "test-support/integration/workflow/package-lifecycle.integration.test.ts": ["retainLocalPlanAccess"],
    "test-support/integration/workflow/package-lifecycle-recovery.test.ts": ["retainLocalPlanAccess"],
};
const projectWorkflowAccess = "packages/plans/project-workflow-access.ts";
const retainedPlanLocation = "packages/plans/retained-plan-location.ts";
const workRecordProcessFixture = "test-support/integration/work-records/test-fixtures/package-record-process.ts";
const workflowScopeMembers = [
    "currentPackageProject",
    "currentPackageSelection",
    "packageExecutionJournalOwner",
    "withPackageExecutionJournal",
    "withPackageProject",
    "PackageWorkflowSelection",
];
const familyLockMembers = [...workflowScopeMembers, "packageWorkflowLocks", "selectedPackage"];
const scopeImportsByOwner: Readonly<Record<string, readonly string[]>> = {
    [checkoutArchiveOperations]: ["currentPackageProject", "selectedPackage"],
    [checkoutWorkflowReference]: ["currentPackageProject"],
    [reviewDisplay]: ["currentPackageSelection"],
    [reviewSnapshots]: ["currentPackageSelection"],
    [sequenceReviewDisplay]: ["currentPackageSelection"],
    [sequenceReview]: ["currentPackageSelection", "samePackageWorkflowOwner"],
    [checkoutPlanIdentity]: ["currentPackageProject"],
    [checkoutPublication]: ["currentPackageProject", "currentPackageSelection", "samePackageWorkflowOwner"],
    [projectWorkflowAccess]: ["preparePackageWorkflow", "PackageWorkflowSelection"],
    [checkoutPlanLocations]: [
        "currentPackageProject",
        "currentPackageSelection",
        "packageWorkflowLocks",
        "withPackageProject",
    ],
    [checkoutWorkflowAccess]: [
        "currentPackageProject",
        "currentPackageSelection",
        "preparePackageWorkflow",
        "samePackageWorkflowOwner",
        "withPackageProject",
        "withoutPackageProject",
        "PackageWorkflowSelection",
    ],
    [projectPlanArtifacts]: ["currentPackageProject", "currentPackageSelection", "preparePackageWorkflow"],
    [checkoutPlanning]: ["packageWorkflowLocks"],
    "packages/plans/checkout-locks.ts": ["currentPackageProject", "packageWorkflowLocks"],
    "packages/plans/lifecycle-metadata.ts": familyLockMembers,
    "packages/plans/transition-journal.ts": [...familyLockMembers, "preparePackageWorkflow"],
};
const workRecordFileTypes = [
    "ListWorkRecordsOptions",
    "OwnedProjectWorkRecords",
    "RecordingPreparation",
    "WorkRecordCreation",
    "WorkRecordCreationOperation",
    "WorkRecordLocation",
    "WorkRecordLocations",
    "WriteWorkRecordOptions",
];
const workRecordFileImports: Readonly<Record<string, readonly string[]>> = {
    [projectWorkflowScope]: ["withWorkRecordOwner", "withoutWorkRecordOwner"],
    [checkoutPublication]: ["workRecordFiles"],
    "apps/cli/cmd/plans/prune.test.ts": ["workRecordOwnerLayout"],
    "apps/cli/cmd/wr/index.ts": ["workRecordOwnerLayout", "WorkRecordReadError"],
    "test-support/integration/plans/project-work-records.test.ts": ["withWorkRecordOwner", "workRecordFiles"],
    [projectStoreCollections]: [
        "ownedWorkRecordFiles",
        "requireOwnedWorkRecordFiles",
        "workRecordFiles",
        "workRecordOwnerLayout",
    ],
    [retentionDirectory + "effects.ts"]: ["workRecordOwnerLayout"],
    [retentionOperations]: ["withWorkRecordMutation"],
    "test-support/integration/workflow/publication-lifecycle.test.ts": ["withWorkRecordOwner"],
    [recordGeneration]: ["currentWorkRecordOwner", "requireOwnedWorkRecordFiles", "workRecordFiles"],
    [workRecordImport]: ["currentWorkRecordOwner", "withWorkRecordMutation", "withWorkRecordOwner"],
    [workRecordIndexStorage]: ["workRecordOwnerLayout"],
    "test-support/integration/work-records/package-import.test.ts": ["withWorkRecordOwner", "workRecordOwnerLayout"],
    "test-support/integration/work-records/package-index.test.ts": ["withWorkRecordOwner"],
    [preparedWorkRecord]: [
        "currentWorkRecordOwner",
        "requireOwnedWorkRecordFiles",
        "withWorkRecordMutation",
        "workRecordFiles",
    ],
    [packageRecording]: ["requireOwnedWorkRecordFiles", "withWorkRecordMutation"],
    "test-support/integration/work-records/package-store.test.ts": [
        "withWorkRecordMutation",
        "withWorkRecordOwner",
        "workRecordFiles",
        "workRecordOwnerLayout",
    ],
    [workRecordStore]: [
        "ownedWorkRecordFiles",
        "requireOwnedWorkRecordFiles",
        "withWorkRecordMutation",
        "workRecordFiles",
    ],
    [workRecordSupersession]: ["currentWorkRecordOwner", "withWorkRecordMutation"],
    "test-support/integration/work-records/work-records.test.ts": ["workRecordFiles"],
    "test-support/integration/workflow/package-project.integration.test.ts": ["currentWorkRecordOwner"],
    "test-support/integration/workflow/package-work-record-delivery.integration.test.ts": ["withWorkRecordOwner"],
    "test-support/integration/workflow/package-work-record-recovery.test.ts": ["withWorkRecordOwner"],
    "test-support/integration/workflow/testing/package-recording-resume-scenario.ts": ["withWorkRecordOwner"],
};
const projectBindingImports: Readonly<Record<string, readonly string[]>> = {
    "packages/workflow/workflow-project.ts": ["bindProjectWorkflowPlans"],
};
const projectPlanAuthoring = "packages/plans/project-plan-authoring.ts";
const checkoutPlanReadAccess = "packages/plans/project-plan-read-access.ts";
const transitionRecovery = "packages/plans/transition-recovery.ts";
const localPlanOwner = "packages/plans/local-plan-owner.ts";
const checkoutDocumentFiles = "packages/plans/checkout-plan-document-files.ts";
const planSessionArtifacts = "packages/plans/session-artifacts.ts";
const checkoutDocumentCatalog = "packages/plans/checkout-plan-documents.ts";
const checkoutPlanUpdates = "packages/plans/checkout-plan-updates.ts";
const planImportFixture = "packages/plans/testing/plan-import.ts";
const checkoutMutationFixture = "packages/plans/testing/checkout-plan-mutations.ts";
const checkoutMutations = "packages/plans/checkout-plan-mutations.ts";
const storeOperationImports: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
    [workRecordBackfill]: {
        [checkoutWorkRecords]: ["previewBackfill"],
        [recording]: ["assertReviewedBackfillEligibility", "withLegacyBackfillSource", "WorkRecordBackfillEligible"],
    },
    [workRecordEligibility]: {
        [workRecordBackfill]: [
            "evaluateWorkRecordSource",
            "findLinkableExistingRecord",
            "recordsBySourcePlanId",
            "WorkRecordSkipReason",
        ],
        [recording]: ["evaluateWorkRecordSource", "WorkRecordSkipReason"],
        [recordGeneration]: [
            "DEFAULT_CLOSURE_REASON",
            "evaluateWorkRecordSource",
            "findLinkableExistingRecord",
            "recordsBySourcePlanId",
            "retainedRecordingId",
        ],
    },
    [checkoutRetainedDocumentEvidence]: {
        [checkoutExecutionDocuments]: [
            "matchesSealedRecordingEvidence",
            "matchesSetupLifecycleEvidence",
            "prepareSetupLifecycleEvidence",
            "recoverSealedFormatting",
        ],
    },
    [checkoutWorkflowReference]: {
        "packages/workflow/checkout-progress.ts": ["resolveCheckoutWorkflowReference", "CheckoutWorkflowReference"],
        "packages/workflow/checkout.ts": ["resolveCheckoutWorkflowReference", "CheckoutWorkflowReference"],
    },
    [checkoutPlanWrites]: {
        [checkoutMutationFixture]: ["saveRetainedCheckoutPlan"],
        [decompositionChildren]: ["inspectWritableCheckoutPlan", "planIssueMessage", "saveRetainedCheckoutPlan"],
        [recordingBacklink]: ["updateArchivedPlanFrontMatter", "updatePlanFrontMatter"],
        [checkoutArchiveOperations]: ["prepareControllerMetadata"],
        [checkoutPlanIdentity]: ["prepareStoredPlan", "writePlanMarkdownWithRevision", "PlanIdentityPrecondition"],
        [reviewDisplay]: ["PlanIdentityPrecondition"],
        [sequenceReviewDisplay]: ["PlanIdentityPrecondition"],
        "packages/plans/checkout-plan-mutations.ts": [
            "saveRestoredPlan",
            "saveRetainedCheckoutPlan",
            "saveRetainedCheckoutBodyById",
            "prepareControllerMetadata",
            "prepareStoredPlan",
            "writePlanMarkdownWithRevision",
        ],
        [publishedRecordingSource]: ["saveRestoredPlan"],
        "test-support/integration/plans/plan-store.test.ts": [
            "saveRestoredPlan",
            "updatePlanFrontMatter",
            "updateArchivedPlanFrontMatter",
            "writePlanMarkdownWithRevisionLocked",
        ],
        "test-support/integration/plans/plan-store-archive-preparation.test.ts": ["updateArchivedPlanFrontMatter"],
        "test-support/integration/plans/local-home-store.integration.test.ts": ["updateArchivedPlanFrontMatter"],
        "test-support/integration/plans/plan-store-locks.test.ts": ["saveRestoredPlan"],
        "test-support/integration/workflow/controller-registry.integration.test.ts": ["saveRestoredPlan"],
        "test-support/integration/workflow/state-transition.test.ts": ["saveRestoredPlan"],
        "test-support/integration/workflow/validation-test-helpers.ts": ["saveRestoredPlan"],
        "packages/plans/agent-files.ts": [
            "createRetainedAgentPlanFile",
            "inspectWritableCheckoutPlan",
            "writePlanMarkdownWithRevisionLocked",
        ],
        [approvalReadiness]: ["updateRetainedPlanFrontMatter"],
        [checkoutEpicBranches]: ["updateRetainedPlanFrontMatter"],
        [checkoutPlanning]: ["updateRetainedPlanFrontMatter"],
        [checkoutPlanUpdates]: ["assertDefinitionChanges", "savePlanProse", "updatePlanFrontMatter"],
        [checkoutPlanSubmission]: ["saveCheckoutSubmissionDefinition"],
        [checkoutWorkflowPreparation]: ["writePlanMarkdownWithRevisionLocked"],
        "packages/plans/epic-review-context.ts": ["writePlanMarkdownWithRevisionLocked"],
        [checkoutLifecycleEvents]: [
            "prepareControllerMetadata",
            "updatePlanFrontMatter",
            "updateRetainedPlanFrontMatter",
        ],
        [checkoutExecution]: ["updatePlanFrontMatter"],
        "packages/plans/checkout-recovery.ts": ["updatePlanFrontMatter", "writePlanMarkdownWithRevision"],
        "packages/plans/checkout-plan-resolution.ts": ["updatePlanFrontMatter"],
        [planningSiblingScopes]: ["saveRetainedCheckoutPlan", "updatePlanFrontMatter"],
        "packages/plans/checkout-transitions.ts": ["updatePlanFrontMatter", "writePlanMarkdownWithRevision"],
        [checkoutPublication]: ["updatePlanFrontMatter"],
        "test-support/integration/plans/testing/plan-state-fixture.ts": ["saveRestoredPlan", "updatePlanFrontMatter"],
    },
    [checkoutMarkdown]: {
        [checkoutEpicDecomposition]: ["readExactRetainedPlanMarkdown", "writeExactRetainedPlanMarkdown"],
        [workRecordBackfill]: ["readExactRetainedPlanMarkdown"],
        [checkoutArchiveOperations]: ["readExactRetainedPlanMarkdown"],
        [checkoutExecutionDocuments]: ["writeObservedCheckoutMarkdown"],
        [checkoutRetainedDocumentEvidence]: ["writeObservedCheckoutMarkdown"],
        [checkoutPlanWrites]: [
            "readExactRetainedPlanMarkdown",
            "writeExactCheckoutArtifact",
            "writeExactRetainedPlanMarkdown",
            "writeObservedCheckoutMarkdown",
            "writeRetainedPlanMarkdown",
        ],
        [checkoutPlanRead]: ["readCheckoutMarkdown", "CheckoutReadIssue"],
        [checkoutWorkflowPreparation]: ["readExactRetainedPlanMarkdown"],
        "packages/plans/checkout-rollback.ts": [
            "getRecordedPlanWriteRevision",
            "getRecordedPlanWriteFrontMatterRevision",
            "writeRetainedPlanMarkdown",
        ],
        "packages/plans/individual-review.ts": ["writeRetainedPlanMarkdown"],
        "packages/plans/project-plan-documents.ts": ["readCheckoutMarkdown", "writeObservedCheckoutMarkdown"],
        "packages/plans/retained-sequence-journal.ts": [
            "readExactRetainedPlanMarkdown",
            "writeExactRetainedPlanMarkdown",
        ],
        "packages/plans/sequence-review.ts": ["readExactRetainedPlanMarkdown", "writeExactRetainedPlanMarkdown"],
        "packages/plans/transition-journal.ts": ["getRecordedPlanWriteRevision"],
    },
    [checkoutDocumentFiles]: {
        [checkoutDocumentCatalog]: ["checkoutPlanDocumentFiles"],
        "packages/plans/checkout-plan-mutations.ts": ["checkoutPlanDocumentFiles"],
        [planMaintenance]: ["checkoutPlanDocumentFiles"],
        [reviewSnapshots]: ["checkoutPlanDocumentFiles"],
        "test-support/integration/plans/plan-store.test.ts": ["checkoutPlanDocumentFiles"],
    },
    [checkoutPlanReadAccess]: {
        [workflowObservations]: ["bindCheckoutPlanRead"],
        [checkoutDocumentCatalog]: ["bindCheckoutPlanRead", "readWorkflowPlanStrict"],
    },
    [projectPlanCatalog]: {
        [decompositionChildren]: ["listPlans"],
        "packages/plans/planning-source.ts": ["isPrimaryTargetCheckout", "loadTargetPlan"],
        [checkoutPlanIdentity]: ["assertNoDuplicatePlanIds", "groupExistingPlanIds", "listPlans", "PlanResource"],
        [checkoutPlanWrites]: ["findPlanById", "readLocalArchivedPlan"],
        "packages/plans/checkout-plan-presentation.ts": ["readProjectPlanDisplayCatalog"],
        [planMaintenance]: ["getArchivedPlansDir", "inspectTargetBranchPlansByParent", "resolveExistingTargetSnapshot"],
        [planningTarget]: ["isPrimaryTargetCheckout", "readTargetBranchPlansByParent", "resolveExistingTargetSnapshot"],
        "packages/plans/import-source.ts": ["readTargetPlanMarkdown"],
        [checkoutWorkflowPreparation]: ["findTargetBranchPlan"],
        "apps/cli/cmd/plans/doctor.test.ts": ["inspectTargetBranchPlansByParent"],
        "test-support/integration/plans/plan-identity-registry.integration.test.ts": ["findTargetBranchPlansByParent"],
        "test-support/integration/plans/plan-store-display-catalog.test.ts": [
            "findTargetBranchPlansByParent",
            "readTargetBranchPlanCatalogByParent",
        ],
        "test-support/integration/plans/plan-store-passive-reads.test.ts": ["findTargetBranchPlan", "loadTargetPlan"],
        "test-support/integration/workflow/epic-branch-planning.integration.test.ts": ["findTargetBranchPlansByParent"],
        "test-support/integration/workflow/planning-worktree.test.ts": ["findTargetBranchPlansByParent"],
        "test-support/integration/workflow/planning-worktree-inspection.test.ts": [
            "findTargetBranchPlan",
            "findTargetBranchPlansByParent",
            "inspectTargetBranchPlansByParent",
            "loadTargetPlan",
        ],
        [projectPlanAuthoring]: ["readProjectArchivedPlan"],
        [checkoutDocumentCatalog]: [
            "findPlanById",
            "listLocalArchivedPlans",
            "listLocalPlanDocuments",
            "listPlans",
            "listPlansWithTargetChildren",
            "listPlanResources",
            "loadTargetPlan",
            "readLocalArchivedPlan",
            "readPlanResourceCatalog",
        ],
        "packages/plans/checkout-plan-mutations.ts": [
            "ARCHIVED_DIR_NAME",
            "assertNoDuplicatePlanIds",
            "groupExistingPlanIds",
            "listPlanResources",
            "listPlans",
            "listPlansWithTargetChildren",
            "readPlanResourceCatalog",
            "getArchivedPlanLocation",
            "getArchivedPlansDir",
            "readLocalArchivedPlan",
            "projectRelativePath",
        ],
        [checkoutArchiveOperations]: [
            "ARCHIVED_DIR_NAME",
            "getArchivedPlanLocation",
            "listPlans",
            "projectRelativePath",
            "readLocalArchivedPlan",
        ],
        [retentionLegacyArchive]: ["getArchivedPlansDir", "projectRelativePath"],
        [retentionDirectory + "legacy-prune.ts"]: ["getArchivedPlansDir"],
        "packages/plans/checkout-transitions.ts": ["readLocalArchivedPlan"],
        [recordingBacklink]: ["readLocalArchivedPlan"],
    },
    [projectPlanArtifacts]: {
        [projectPlanAuthoring]: ["bindProjectPlanArtifacts"],
        [workflowEpicArtifacts]: [
            "appendCheckoutQa",
            "bindProjectPlanArtifacts",
            "findCheckoutQa",
            "saveCheckoutArtifact",
            "ArtifactPlanIdentity",
        ],
    },
    [workflowEpicArtifacts]: {
        "test-support/integration/plans/artifacts.test.ts": ["workflowEpicArtifacts"],
        "packages/workflow/epic-integration.ts": ["workflowEpicArtifacts"],
        "test-support/integration/workflow/package-lifecycle.integration.test.ts": ["workflowEpicArtifacts"],
        "packages/workflow/validation-publication.ts": ["workflowEpicArtifacts"],
        "test-support/integration/work-records/auto-generation.test.ts": ["workflowEpicArtifacts"],
        "packages/session-runtime/qa-checklist-generated.ts": ["workflowEpicArtifacts"],
    },
    [projectWorkflowAccess]: {
        [checkoutPublication]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog"],
        [checkoutPlanLocations]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog"],
        [projectPlanArtifacts]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog", "withPackageWorkflow"],
        [checkoutWorkflowAccess]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog", "withPackageWorkflow"],
        "test-support/integration/plans/operations.test.ts": ["withPackageWorkflow"],
        "test-support/integration/plans/testing/review-contention.ts": ["withPackageWorkflow"],
        "apps/cli/cmd/attached/document-host-fixture.ts": ["withPackageWorkflow"],
        "test-support/integration/plans/testing/plan-package-process-driver.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/package-execution.integration.test.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/package-lifecycle-recovery.test.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/package-lifecycle.integration.test.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/package-project.integration.test.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/package-publication.integration.test.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/package-session-validation.test.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/testing/package-publication-fixture.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/testing/package-recording-process.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/testing/package-source-process.ts": ["withPackageWorkflow"],
        "test-support/integration/workflow/testing/publication-process-driver.ts": ["withPackageWorkflow"],
        "apps/workspace/package-surface-qa.ts": ["withPackageWorkflow"],
    },
    [epicBranch]: {
        [decompositionChildren]: ["defaultEpicBranchName", "sameEpicTarget"],
        [activePlanCatalog]: ["readLegacyEpicBranch"],
        [retainedPlanLocation]: [
            "defaultEpicBranchName",
            "epicTargetBranch",
            "isProjectEpic",
            "readLegacyEpicBranch",
            "sameEpicTarget",
        ],
        [checkoutEpicBranches]: [
            "defaultEpicBranchName",
            "epicTargetBranch",
            "isProjectEpic",
            "isSequenceEpic",
            "sameEpicTarget",
        ],
        [checkoutEpicDelivery]: ["defaultEpicBranchName"],
    },
    [retainedPlanLocation]: {
        [checkoutPlanning]: ["recoverMissingExecutionCheckoutForPlanning"],
        [checkoutPlanLocations]: [
            "MissingExecutionCheckoutAttempt",
            "MissingExecutionCheckoutRecovery",
            "readMissingExecutionPlan",
            "recoverMissingExecutionCheckout",
            "requiresTargetCheckout",
            "resolveRetainedPlanLocation",
        ],
        [projectWorkflowAccess]: ["resolveRetainedPlanLocation"],
        [checkoutDocumentCatalog]: ["resolveRetainedPlanLocation"],
        "apps/cli/cmd/load-plan/index.ts": ["PlanningNotStartedError"],
        "apps/cli/cmd/plans/collaboration-commands.integration.test.ts": ["PlanningNotStartedError"],
        "test-support/integration/workflow/epic-branch-planning.integration.test.ts": ["PlanningNotStartedError"],
        "packages/workflow/plan-actions.ts": ["PlanningNotStartedError"],
        "test-support/integration/workflow/planning-worktree.test.ts": ["PlanningNotStartedError"],
        [workflowObservations]: ["resolveRetainedPlanLocation"],
        "packages/plans/import-source.ts": ["WorkflowPlanDocumentUnavailable"],
    },
    [managedRetainedFiles]: {
        [projectWorkflowAccess]: ["readRetainedManagedAttempt"],
        [catalogLifecycle]: ["readRetainedManagedExecution"],
        [retentionOperations]: ["readRetainedManagedExecution"],
        [workflowObservations]: ["readRetainedManagedExecutionBatch"],
    },
    [projectStoreCollections]: {
        [checkoutWorkRecords]: ["workRecordCollections"],
        [projectPlanAuthoring]: ["bindProjectPlanStoreCollections"],
        [workRecordIndexStorage]: ["workRecordCollections"],
        [workRecordSearch]: ["workRecordCollections"],
        "packages/workflow/publication-revalidation.ts": ["workRecordCollections"],
        "apps/cli/cmd/wr/index.ts": ["workRecordCollections"],
        "test-support/integration/plans/project-work-records.test.ts": ["workRecordCollections"],
        [workRecordSupersession]: ["workRecordCollections"],
        "apps/tui/tutorial-guidance.ts": ["workRecordCollections"],
        "apps/workspace/package-surface-qa.ts": ["workRecordCollections"],
        "apps/workspace/server/project-artifacts.ts": ["workRecordCollections"],
        "apps/workspace/server/workspace-search.ts": ["workRecordCollections"],
    },
    [publishedRecordingSource]: {
        [recording]: ["preparePublishedWorkRecordSource"],
        [checkoutWorkRecords]: [
            "assertPublishedWorkRecordRetry",
            "inspectPublishedWorkRecordSource",
            "preparePublishedWorkRecordSource",
            "retainPublishedWorkRecordSource",
        ],
    },
};
const managedRetainedExecution = "packages/plans/managed-retained-execution.ts";
const managedRetainedExecutionImports: Readonly<Record<string, readonly string[]>> = {
    [managedRetainedFiles]: ["RetainedManagedExecution"],
    [workflowObservations]: ["RetainedManagedExecution"],
};
const collaborationLock = "packages/plans/collaboration-lock.ts";
const projectPlanDocuments = "packages/plans/project-plan-documents.ts";
const packageStorage = "packages/plans/package-storage.ts";
const receiptDrivers = new Set([
    "packages/plans/operation-receipts.ts",
    "packages/plans/collaboration-operation-receipts.ts",
]);
const checkoutTransitionOperations = "packages/plans/checkout-transition-operations.ts";
const checkoutTransitionQualification = "packages/plans/testing/checkout-transitions.ts";
const transitionJournalAccess = "packages/plans/transition-journal-access.ts";
const transitionJournalImports: Readonly<Record<string, readonly string[]>> = {
    "src/plan-store/doctor.ts": ["getTransitionJournalDir"],
};
const checkoutTransitionImports: Readonly<Record<string, readonly string[]>> = {
    "packages/plans/checkout-plan-mutations.ts": ["writePlanDocumentAndController"],
    "packages/workflow/execution-start.ts": ["runExecutionPreparationTransition"],
    "packages/workflow/validation-human-review.ts": ["recordPlanHumanReview"],
    "apps/cli/cmd/load-plan/plan-hold.ts": ["runRecoveryTransition"],
    "apps/cli/cmd/load-plan/plan-recovery-actions.ts": ["runRecoveryTransition"],
    "apps/cli/cmd/load-plan/plan-recovery-reset.ts": ["runRecoveryTransition"],
    "apps/cli/cmd/load-plan/user-verification-completion.ts": ["runRecoveryTransition"],
    "apps/cli/cmd/load-plan/transition-failure.ts": ["TransitionFailure"],
    "apps/cli/cmd/plans/doctor.test.ts": ["runExecutionPreparationTransition"],
    "test-support/integration/work-records/published-delivery-source.test.ts": ["recordPlanHumanReview"],
    "test-support/integration/workflow/planning-worktree.test.ts": ["runExecutionPreparationTransition"],
    "test-support/integration/workflow/state-transition.test.ts": [
        "runExecutionPreparationTransition",
        "runRecoveryTransition",
        "TransitionResult",
    ],
    "test-support/integration/workflow/workflow-transition-attribution.test.ts": [
        "runExecutionPreparationTransition",
        "runRecoveryTransition",
    ],
};
const publicStoreErrors = new Set(["PlanNotFoundError", "StalePlanBodyError", "StalePlanWriteError"]);
const privateMembers = new Set([
    checkoutTransitionOperations,
    checkoutArchiveOperations,
    checkoutArchiveQualification,
    checkoutTransitionQualification,
    transitionJournalAccess,
    "packages/plans/checkout-transitions.ts",
    checkoutEpicBranches,
    "packages/plans/checkout-completion-family.ts",
    checkoutLifecycleEvents,
    "packages/plans/checkout-recovery.ts",
    "packages/plans/work-records/checkout-sources.ts",
    recording,
    recordingAuthority,
    recordingBacklink,
    recordGeneration,
    packageRecording,
    workRecordImport,
    checkoutWorkRecords,
    checkoutWorktreeRegistry,
    workRecordStore,
    preparedWorkRecord,
    workRecordSupersession,
    managedRetainedLocation,
    checkoutPlanReadAccess,
    transitionRecovery,
    "packages/plans/retained-sequence-journal.ts",
    "packages/plans/checkout-rollback.ts",
    activePlanCatalog,
    workflowObservations,
    reviewDisplay,
    reviewSnapshots,
    reviewVersions,
    sequenceReviewDisplay,
    planActionObservations,
    checkoutPlanIdentity,
    checkoutWorkflowAccess,
    checkoutPlanLocations,
    checkoutWorkflowPreparation,
    checkoutPlanning,
    checkoutEpicDecomposition,
    checkoutEpicDelivery,
    decompositionChildren,
    ...privatePlanningPreparation,
    checkoutPlanUpdates,
    planSessionArtifacts,
    checkoutAccessHost,
    publishedSources,
    checkoutPlanRead,
    targetPlanRead,
    "packages/plans/checkout-locks.ts",
    "packages/plans/checkout-lock-access.ts",
    checkoutPlanReview,
    ...checkoutReviewDrivers,
    "packages/plans/lifecycle-metadata.ts",
    "packages/plans/transition-journal.ts",
    "packages/plans/workflow-controller.ts",
    "packages/plans/workflow-controller-access.ts",
    "packages/plans/retained-publication-completion.ts",
    "packages/plans/package-publication-coverage.ts",
    projectStoreSurface,
    projectPlanLifecycle,
    checkoutPlanStore,
    checkoutPlanSubmission,
    "packages/plans/catalog-lifecycle.ts",
    "packages/plans/live-review.ts",
    "packages/plans/retained-plan-review.ts",
    checkoutMutations,
    "packages/plans/checkout-plan-import.ts",
    "packages/plans/import-packages.ts",
    "packages/plans/import-source.ts",
    "packages/plans/file-snapshots.ts",
    "packages/plans/history-files.ts",
    "packages/plans/local-history.ts",
    "packages/plans/review-input.ts",
    "packages/plans/artifact-files.ts",
    publicationCopiesSurface,
    checkoutPublication,
    publicationInput,
    "packages/plans/publication-files.ts",
    publicationRecovery,
    "packages/plans/imported-publication.ts",
    "packages/plans/publication-retry.ts",
    "packages/plans/recorded-publication.ts",
    "packages/plans/package-files.ts",
    packageStorage,
    ...receiptDrivers,
    collaborationLock,
    "packages/plans/share-attempt-journal.ts",
    "packages/plans/collaboration-pull.ts",
    projectStoreBinding,
    projectWorkflowScope,
    workRecordIndex,
    workRecordIndexStorage,
    workRecordSearch,
    managedRetainedExecution,
    ...Object.keys(storeOperationImports),
    "packages/plans/project-plan-files.ts",
    localPlanOwner,
    projectPlanAuthoring,
    projectPlanDocuments,
    "packages/plans/execution-recovery-journal.ts",
    executionRecoveryEvidence,
    "packages/plans/retained-checkout.ts",
    "packages/plans/retained-execution.ts",
    "packages/plans/checkout-controller.ts",
    "packages/plans/execution-git-snapshot.ts",
    checkoutExecution,
    checkoutExecutionDocuments,
    checkoutImplementation,
]);
type NamedTypeImports = Readonly<Record<string, readonly string[]>>;
const ownerTypeImports: Readonly<Record<string, NamedTypeImports>> = {
    "packages/plans/project-plan-catalog.ts": {
        "packages/plans/checkout-controller.ts": ["PendingControllerRepair"],
    },
};
const planAuthoringImports: Readonly<Record<string, readonly string[]>> = {
    [decompositionChildren]: ["authoredPackageDefinition"],
    [checkoutPlanWrites]: ["saveLocalPlan"],
    [checkoutPlanStore]: ["bindProjectPlanStoreOperations"],
    [projectStoreSurface]: ["bindProjectPlanStoreOperations"],
    [checkoutMutations]: ["saveLocalPulledPlan"],
    [checkoutMutationFixture]: ["saveLocalPlan"],
    "apps/cli/cmd/load-plan/reopen-plan-review-live.test.ts": ["authorCheckoutPlan"],
    "apps/cli/cmd/plans/archive.test.ts": ["authorCheckoutPlan"],
    "apps/cli/cmd/plans/index.test.ts": ["authorCheckoutPlan"],
    "test-support/integration/plans/operations.test.ts": ["authorCheckoutPlan"],
    "test-support/integration/plans/local-home-store.integration.test.ts": ["authorCheckoutPlan"],
    "test-support/integration/workflow/composed-store-recording.test.ts": ["authorCheckoutPlan"],
    "test-support/integration/workflow/package-authoring.integration.test.ts": ["authorCheckoutPlan"],
    "test-support/integration/tools/contracts/multi-file-edit.test.ts": ["authorCheckoutPlan"],
    "test-support/integration/tools/plan-written.test.ts": ["authorCheckoutPlan"],
    "apps/workspace/server/workspace-search.test.ts": ["authorCheckoutPlan"],
    "apps/workspace/workspace-passive-reads.test.ts": ["authorCheckoutPlan"],
};
const localPlanOwnerImports: Readonly<Record<string, readonly string[]>> = {
    [checkoutEpicDecomposition]: ["inspectLocalHomeStore", "withLocalProjectAction"],
    [checkoutPublication]: ["readLocalHomeStore"],
    [checkoutPlanWrites]: ["inspectLocalHomeStore", "readLocalHomeStore", "withLocalProjectAction"],
    "packages/plans/transition-journal.ts": ["inspectLocalHomeStore"],
    [projectPlanAuthoring]: ["inspectLocalHomeStore"],
    [checkoutPlanStore]: ["withLocalProjectAction"],
    "apps/cli/cmd/wr/index.test.ts": ["withLocalProjectAction"],
    "apps/cli/cmd/wr/index.ts": ["withLocalProjectAction", "readLocalHomeStore"],
    [checkoutWorkflowAccess]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    [checkoutPlanLocations]: ["inspectLocalHomeStore"],
    [planningSiblingScopes]: ["inspectLocalHomeStore"],
    "packages/plans/checkout-plan-import.ts": ["inspectLocalHomeStore"],
    "packages/plans/agent-files.ts": ["inspectLocalHomeStore"],
    [checkoutArchiveOperations]: ["inspectLocalHomeStore", "readLocalHomeStore", "withLocalProjectAction"],
    [workflowEpicArtifacts]: ["inspectLocalHomeStore"],
    "packages/plans/checkout-plan-continuation.ts": ["inspectLocalHomeStore"],
    [planMaintenance]: ["withLocalProjectAction", "readLocalHomeStore"],
    "packages/plans/plan-import.ts": ["inspectLocalHomeStore"],
    [checkoutDocumentCatalog]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    [recordingBacklink]: ["withLocalProjectAction"],
    "packages/plans/checkout-transitions.ts": ["inspectLocalHomeStore", "withLocalProjectAction"],
    "packages/plans/checkout-plan-mutations.ts": [
        "inspectLocalHomeStore",
        "withLocalProjectAction",
        "readLocalHomeStore",
    ],
    "test-support/integration/plans/testing/plan-controller-fixture.ts": ["inspectLocalHomeStore"],
    [workRecordStore]: ["withLocalProjectAction", "readLocalHomeStore"],
    [checkoutWorkRecords]: ["withLocalProjectAction"],
    [workRecordBackfill]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    [workRecordImport]: ["withLocalProjectAction"],
    "apps/tui/testing/published-plan-fixture.ts": ["inspectLocalHomeStore"],
    "apps/tui/testing/scenario-runner.ts": ["inspectLocalHomeStore"],
    "apps/workspace/package-review-links.test.ts": ["withLocalProjectAction"],
    [projectPlanCatalog]: ["readLocalHomeStore"],
    [activePlanCatalog]: ["readLocalHomeStore"],
    [checkoutPlanRead]: ["readLocalHomeStore"],
    "apps/cli/cmd/plans/archive.ts": ["readLocalHomeStore"],
    "apps/cli/cmd/plans/index.ts": ["readLocalHomeStore"],
    "apps/cli/cmd/plans/prune.test.ts": ["readLocalHomeStore"],
    [checkoutWorktreeRegistry]: ["readLocalHomeStore"],
    [retentionOperations]: ["readLocalHomeStore"],
    [planSessionArtifacts]: ["readLocalHomeStore"],
    [projectStoreCollections]: ["readLocalHomeStore"],
    [workRecordIndexStorage]: ["readLocalHomeStore"],
    [workRecordSearch]: ["readLocalHomeStore"],
};
const planDocumentImports: Readonly<Record<string, readonly string[]>> = {
    [checkoutPlanWrites]: ["projectPlanDocuments"],
    "packages/plans/individual-review.ts": ["projectPlanDocuments"],
    "packages/plans/sequence-review.ts": ["projectPlanDocuments"],
    "packages/plans/checkout-plan-mutations.ts": ["projectPlanDocuments"],
    "packages/plans/agent-files.ts": ["projectPlanDocuments", "PreparedPlanDocumentEdit"],
    [checkoutDocumentCatalog]: ["projectPlanDocuments", "PlanDocumentView", "PlanEditorDocument"],
    [checkoutPlanUpdates]: ["projectPlanDocuments", "PlanDocumentView"],
    [projectPlanAuthoring]: ["projectPlanDocuments"],
    "packages/plans/registered-documents.ts": ["projectPlanDocuments"],
};
const collaborationBypassCallers = new Set([
    "apps/cli/cmd/plans/collaboration-commands.integration.test.ts",
    "test-support/integration/plans/plan-store.test.ts",
    "packages/plans/checkout-plan-mutations.ts",
    "packages/plans/collaboration/operation-state.ts",
    "packages/plans/collaboration/pull.ts",
    "packages/plans/collaboration/push.ts",
    "packages/plans/collaboration/share.ts",
    "packages/plans/collaboration/unshare.ts",
    "test-support/integration/workflow/epic-branch-planning.integration.test.ts",
    "test-support/integration/workflow/plan-document-authority.integration.test.ts",
]);
const collaborationLockUiImports: Readonly<Record<string, readonly string[]>> = {
    "packages/browser-review/plan-review.ts": ["assertSharedPlanWriteAllowed"],
    "apps/workspace/server/plan-adapter.ts": ["isSharedPlanLocked", "SHARED_PLAN_LOCK_REPAIR", "SharedPlanLockError"],
};
const plansSurface = "packages/plans/index.ts";
const pureSurface = "packages/plans/format.ts";
const publicSurface = "src/plan-store/index.ts";
const legacyStoreFile = /^src\/plan-store\.(?:[mc])?[jt]sx?$/;
const movedCheckoutPlanEntries: Readonly<Record<string, readonly string[]>> = {
    "packages/plans/checkout-plan-editing.ts": ["onboardExternalPlan", "savePlanBodyById", "PlanWriteOptions"],
    "packages/plans/checkout-plan-resolution.ts": [
        "discoverPlanDocumentRoot",
        "resolvePlanWithPrimaryRecovery",
        "LoadPlanResolution",
        "readPlanPublicationCleanupTarget",
    ],
    "packages/plans/checkout-plan-continuation.ts": ["hasPlanDeliveryEvidence", "readPlanRecordingContinuation"],
    "packages/plans/checkout-plan-rename.ts": ["renamePlan"],
    "packages/plans/checkout-plan-presentation.ts": ["editCheckoutPlanBody", "readCheckoutPlanDisplayCatalog"],
    "packages/plans/registered-documents.ts": ["openRegisteredPlanDocuments"],
    "packages/plans/plan-import.ts": [
        "importPlans",
        "importedPlanCopyChoice",
        "PlanImportRefusedError",
        "commitPlanImportCopyPreference",
    ],
    "packages/plans/collaboration/entry.ts": [
        "openPlanSharing",
        "sharePlanForReview",
        "SharePlanForReviewOptions",
        "SharedPlanReviewLink",
        "pushPlanRevision",
        "PushPlanRevisionOptions",
        "pullPlanForRevision",
        "PullPlanForRevisionOptions",
        "OwnedPlanPullResult",
        "unsharePlan",
        "UnsharePlanOptions",
        "UnsharedPlan",
    ],
    "packages/plans/collaboration/settings.ts": ["getDefaultPlanServerUrl", "setDefaultPlanServerUrl"],
};
const workflowPlanActions = "packages/workflow/plan-actions.ts";
const workflowPlanActionEntry = "@runwield/workflow/plan-actions";
const movedPlanActionMembers = new Set(["executePlanAction"]);
const retiredPublicationFacade = "src/plan-store/publication.ts";
const movedPublicationMembers = new Set([
    "preparePlanInPlacePublication",
    "settlePackageInPlace",
    "settlePlanPublicationRecording",
]);
const retiredDocumentFacades = new Set([
    "src/plan-store/documents.ts",
    "src/plan-store/resources.ts",
    "src/plan-store/session-artifacts.ts",
]);
const movedCheckoutDocumentMembers = new Set([
    "assertAuthorizedPlanPath",
    "assertReadablePlanResource",
    "isCurrentPlan",
    "isPlanSessionArtifactReference",
    "loadPlanDetail",
    "loadReviewPlanDocument",
    "planControllerRoot",
    "planSessionArtifactAlias",
    "PlanDocumentIdentity",
    "preparePlanRepairDraft",
    "readLocalPlanEditor",
    "readPlanDocumentLink",
    "readPlanDocuments",
    "readPlanResource",
    "readPlanReviewPresentation",
    "readPlanSessionArtifact",
    "RegisteredPlanSessionProject",
    "savePlanDocument",
    "savePlanProse",
    "PlanBodyResource",
    "listSelectablePlanDocuments",
    "planDocumentReference",
    "planDocumentsForCheckout",
    "readPlanMenuDocument",
    "resolveSiblingChildPlanDependencies",
]);
const lifecycleDrivers = new Set([
    packageStorage,
    "packages/plans/live-review.ts",
    checkoutMutations,
    checkoutArchiveOperations,
    "packages/plans/catalog-lifecycle.ts",
]);
const privateLifecycleMembers = new Set([
    "archiveSavedPlan",
    "restoreSavedPlan",
    "archivePlanPackage",
    "restorePlanPackage",
    "archivePlansByStatus",
    "archivePlan",
    "restoreArchivedPlan",
    "archiveManagedPlan",
    "restoreManagedPlan",
    "catalogPlanLifecycle",
    "SharedPlanReviewActionOptions",
    "SharedPlanReviewEvidence",
    "SequenceReviewDocument",
    "applyAttachedPlanReview",
    "applyProjectPlanReviewEvent",
    "PlanReviewOperationReference",
    "getPlanReviewOperationReference",
    "hasCommittedPlanReviewAnswer",
    "recoverPlanReviewResult",
    "presentPlanReviewResult",
    "applyRetainedPlanReviewConversation",
    "applySequencePlanReviewForWorkflow",
    "restoreLegacyPlanReviewVersion",
    "restorePlanReviewVersion",
    "serializePlanReviewVersion",
    "applySharedPlanReviewDecision",
    "applyPlanReviewForExecution",
    "applySequenceReviewDecision",
    "capturePlanReviewInput",
    "preparePlanReviewDocument",
    "prepareSequenceReview",
    "snapshotSequenceReview",
    "validateSequenceReviewDecision",
]);

export interface PlanStoreBoundaryViolation {
    file: string;
    line: number;
    message: string;
}
function ownerMember(path: string): boolean {
    return (
        path === agentFiles ||
        path === checkoutDocumentCatalog ||
        path === checkoutDocumentFiles ||
        path === planMaintenance ||
        path.startsWith(retentionDirectory) ||
        path.startsWith("packages/plans/collaboration/") ||
        movedCheckoutPlanEntries[path] !== undefined ||
        privateMembers.has(path)
    );
}
function relativeName(path: string): string {
    return relative(root, path).replaceAll("\\", "/");
}

const liveReviewEvidence = "packages/plans/live-review.ts";
const retainedPlanReview = "packages/plans/retained-plan-review.ts";
const liveSessionConnection = "packages/session-runtime/live/connection.ts";
const retainedReviewWireOperations = [
    "restoreLegacyPlanReviewVersion",
    "restorePlanReviewVersion",
    "serializePlanReviewVersion",
];
const retainedReviewTestImports: Record<string, string[]> = {
    "test-support/integration/plans/lifecycle-review.test.ts": retainedReviewWireOperations,
    "test-support/integration/plans/sequence-review-persistence.test.ts": ["serializePlanReviewVersion"],
    "test-support/integration/session/session-runtime.test.ts": ["serializePlanReviewVersion"],
    "test-support/integration/workflow/package-lifecycle-recovery.test.ts": [
        "restorePlanReviewVersion",
        "serializePlanReviewVersion",
    ],
};
const retainedReviewRestoreFixtures = new Set([
    "test-support/integration/plans/testing/plan-package-process-driver.ts",
    "test-support/integration/plans/testing/retained-sequence-process-driver.ts",
]);

const reviewDisplayOperations = [
    "createPlanReviewSubmission",
    "getPlanReviewSubmissionSource",
    "planReviewDocumentRevision",
    "preparePlanReviewVersion",
    "prepareSequenceReviewPresentation",
    "prepareSequenceReviewVersion",
    "refreshPlanReviewVersion",
    "snapshotSequenceReviewPresentation",
    "PlanReviewRecoveryRequiredError",
    "SupersededPlanReviewError",
    "validatePlanReviewSequence",
];

function isAllowedReviewImport(
    specifier: ts.Node,
    allowed: readonly string[],
    typeOnly: readonly string[] = [],
): boolean {
    if (isAllowedNamedImport(specifier, [...allowed, ...typeOnly])) {
        const statement = specifier.parent;
        if (!ts.isImportDeclaration(statement)) return false;
        const clause = statement.importClause;
        const bindings = clause?.namedBindings;
        return (
            !!bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.every(
                (member) =>
                    !typeOnly.includes((member.propertyName ?? member.name).text) ||
                    clause.isTypeOnly ||
                    member.isTypeOnly,
            )
        );
    }
    const call = specifier.parent;
    if (!ts.isCallExpression(call) || !ts.isAwaitExpression(call.parent)) return false;
    const declaration = call.parent.parent;
    if (!ts.isVariableDeclaration(declaration) || !ts.isObjectBindingPattern(declaration.name)) return false;
    return (
        declaration.name.elements.length > 0 &&
        declaration.name.elements.every(
            (binding) => !binding.dotDotDotToken && allowed.includes((binding.propertyName ?? binding.name).getText()),
        )
    );
}

function isRetainedPlanReviewImport(file: string, specifier: ts.Node): boolean {
    const allowed = [...reviewDisplayOperations];
    if (file === liveSessionConnection) allowed.push(...retainedReviewWireOperations, "projectSequenceReviewDocument");
    if (retainedReviewRestoreFixtures.has(file)) allowed.push("restorePlanReviewVersion");
    if (isTestCaller(file)) allowed.push("getPlanReviewOperationReference");
    allowed.push(...(retainedReviewTestImports[file] ?? []));
    return isAllowedReviewImport(specifier, allowed, reviewContractTypes);
}

const liveReviewTransportTypes = new Set(["LegacyPlanReviewMetadata", "SerializedPlanReviewVersion"]);
function isLiveReviewTransportImport(file: string, specifier: ts.Node): boolean {
    if (file === "packages/session-runtime/hosted-session.ts")
        return isAllowedNamedImport(specifier, ["PlanReviewSubmissionSource"]);
    if (file === "packages/session-runtime/interaction-broker.ts")
        return isAllowedNamedImport(specifier, [
            "PlanReviewSubmissionSource",
            "planReviewSubmissionMatchesInteraction",
        ]);
    if (file !== liveSessionConnection) return false;
    return isAllowedNamedTypeImport(specifier, [...liveReviewTransportTypes]);
}

function isCollaborationLockImport(file: string, specifier: ts.Node): boolean {
    const statement = specifier.parent;
    if (!ts.isImportDeclaration(statement) || statement.importClause?.name) return false;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || !bindings.elements.length) return false;
    const uiImports = collaborationLockUiImports[file];
    const qualified = PLAN_STORE_QUALIFICATIONS[file]?.modules.includes(collaborationLock);
    return bindings.elements.every((member) => {
        const name = (member.propertyName ?? member.name).text;
        if (uiImports) return uiImports.includes(name);
        if (file === "packages/plans/epic-review-context.ts") return name === "SharedPlanLockError";
        if (name === "COLLABORATION_LOCK_BYPASS") return collaborationBypassCallers.has(file);
        return qualified || (ownerMember(file) && !isTestCaller(file));
    });
}

function isAllowedNamedImport(specifier: ts.Node, allowed: readonly string[] | undefined): boolean {
    if (!allowed) return false;
    const statement = specifier.parent;
    if (!ts.isImportDeclaration(statement) || statement.importClause?.name) return false;
    const bindings = statement.importClause?.namedBindings;
    return (
        !!bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((member) => allowed.includes((member.propertyName ?? member.name).text))
    );
}

function isWorkRecordProcessFixtureImport(file: string, specifier: ts.Node, member: string): boolean {
    if (file !== workRecordProcessFixture) return false;
    const statement = specifier.parent;
    // The fixture installs its filesystem mock before loading the checkout operations.
    if (!ts.isCallExpression(statement) || statement.expression.kind !== ts.SyntaxKind.ImportKeyword) return false;
    const awaited = statement.parent;
    if (!ts.isAwaitExpression(awaited)) return false;
    const declaration = awaited.parent;
    if (!ts.isVariableDeclaration(declaration) || !ts.isObjectBindingPattern(declaration.name)) return false;
    const [binding, ...rest] = declaration.name.elements;
    return (
        !!binding &&
        rest.length === 0 &&
        !binding.dotDotDotToken &&
        ts.isIdentifier(binding.name) &&
        binding.name.text === member &&
        !binding.propertyName
    );
}

function isWorkRecordFilesImport(file: string, specifier: ts.Node): boolean {
    const statement = specifier.parent;
    if (ts.isLiteralTypeNode(statement) && ts.isImportTypeNode(statement.parent)) {
        const { qualifier } = statement.parent;
        return !!qualifier && ts.isIdentifier(qualifier) && workRecordFileTypes.includes(qualifier.text);
    }
    if (isWorkRecordProcessFixtureImport(file, specifier, "withWorkRecordOwner")) return true;
    return isAllowedNamedImport(specifier, [...workRecordFileTypes, ...(workRecordFileImports[file] ?? [])]);
}

function isAllowedNamedTypeImport(specifier: ts.Node, allowed: readonly string[]): boolean {
    const statement = specifier.parent;
    if (!ts.isImportDeclaration(statement) || !isAllowedNamedImport(specifier, allowed)) return false;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return Boolean(
        clause?.isTypeOnly ||
        (bindings && ts.isNamedImports(bindings) && bindings.elements.every((member) => member.isTypeOnly)),
    );
}

function importsNamedMember(specifier: ts.Node, members: ReadonlySet<string>): boolean {
    const statement = specifier.parent;
    if (ts.isLiteralTypeNode(statement) && ts.isImportTypeNode(statement.parent)) {
        const { qualifier } = statement.parent;
        return Boolean(qualifier && ts.isIdentifier(qualifier) && members.has(qualifier.text));
    }
    if (ts.isCallExpression(statement) && statement.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const awaited = statement.parent;
        if (!ts.isAwaitExpression(awaited)) return false;
        const declaration = awaited.parent;
        if (!ts.isVariableDeclaration(declaration) || !ts.isObjectBindingPattern(declaration.name)) return false;
        return declaration.name.elements.some((binding) => {
            const name = binding.propertyName ?? binding.name;
            return (ts.isIdentifier(name) || ts.isStringLiteral(name)) && members.has(name.text);
        });
    }
    const bindings =
        ts.isImportDeclaration(statement) || ts.isJSDocImportTag(statement)
            ? statement.importClause?.namedBindings
            : ts.isExportDeclaration(statement)
              ? statement.exportClause
              : undefined;
    return Boolean(
        bindings &&
        (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) &&
        bindings.elements.some((member) => members.has((member.propertyName ?? member.name).text)),
    );
}

/** The existing planning paths consume a named snapshot error. */
function isWorkflowSnapshotImport(file: string, target: string, specifier: ts.Node): boolean {
    if (target !== "packages/plans/retained-checkout.ts") return false;
    const statement = specifier.parent;
    if (!ts.isImportDeclaration(statement) || statement.importClause?.name) return false;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.length !== 1) return false;
    const member = bindings.elements[0];
    const name = (member.propertyName ?? member.name).text;
    return (
        name === "TargetBranchSnapshotUnavailableError" &&
        (file === "apps/cli/cmd/load-plan/plan-epic-flow.ts" ||
            file === "test-support/integration/workflow/planning-worktree-inspection.test.ts")
    );
}

function isAllowedStoreExport(statement: ts.Statement): boolean {
    if (ts.isExportDeclaration(statement)) {
        if (statement.isTypeOnly) return true;
        if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) return false;
        return statement.exportClause.elements.every(
            (entry) =>
                entry.isTypeOnly ||
                (publicStoreErrors.has(entry.name.text) &&
                    !entry.propertyName &&
                    statement.moduleSpecifier &&
                    ts.isStringLiteral(statement.moduleSpecifier) &&
                    statement.moduleSpecifier.text === "./store-errors.ts"),
        );
    }
    if (ts.isExportAssignment(statement)) return false;
    if (!ts.canHaveModifiers(statement)) return true;
    const modifiers = ts.getModifiers(statement) ?? [];
    if (!modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return true;
    if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) return false;
    return (
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        (ts.isFunctionDeclaration(statement) && statement.name?.text === "openProjectPlanStore")
    );
}

const checkoutEntryReexports: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
    "packages/plans/checkout-plan-editing.ts": {
        "./checkout-plan-mutations.ts": ["onboardExternalPlan", "savePlanBodyById", "PlanWriteOptions"],
    },
    "packages/plans/collaboration/entry.ts": {
        "./sharing.ts": ["openPlanSharing", "sharePlanForReview", "SharePlanForReviewOptions"],
        "./share.ts": ["SharedPlanReviewLink"],
        "./push.ts": ["pushPlanRevision", "PushPlanRevisionOptions"],
        "./pull.ts": ["pullPlanForRevision", "PullPlanForRevisionOptions", "OwnedPlanPullResult"],
        "./unshare.ts": ["unshareCheckoutPlan as unsharePlan", "UnsharePlanOptions", "UnsharedPlan"],
    },
};

function isAllowedCheckoutEntryExport(file: string, statement: ts.Statement, allowed: readonly string[]): boolean {
    if (ts.isExportDeclaration(statement)) {
        if (
            !statement.moduleSpecifier ||
            !ts.isStringLiteral(statement.moduleSpecifier) ||
            !statement.exportClause ||
            !ts.isNamedExports(statement.exportClause)
        )
            return false;
        const members = checkoutEntryReexports[file]?.[statement.moduleSpecifier.text];
        return (
            !!members &&
            statement.exportClause.elements.every((member) =>
                members.includes(
                    member.propertyName ? `${member.propertyName.text} as ${member.name.text}` : member.name.text,
                ),
            )
        );
    }
    if (ts.isExportAssignment(statement)) return false;
    if (!ts.canHaveModifiers(statement)) return true;
    const modifiers = ts.getModifiers(statement) ?? [];
    if (!modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return true;
    return (
        !modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) &&
        (ts.isFunctionDeclaration(statement) ||
            ts.isClassDeclaration(statement) ||
            ts.isTypeAliasDeclaration(statement) ||
            ts.isInterfaceDeclaration(statement)) &&
        !!statement.name &&
        allowed.includes(statement.name.text)
    );
}

/** Resolve real static/dynamic imports and reexports, including aliases from the repository TypeScript config. */
export function inspectPlanStoreImports(file: string, source: string): PlanStoreBoundaryViolation[] {
    const absolute = resolve(root, file);
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const constants = new Map<string, ts.Expression>();
    const collect = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
            constants.set(node.name.text, node.initializer);
        ts.forEachChild(node, collect);
    };
    collect(parsed);
    const literal = (node: ts.Node, depth = 0): string | undefined => {
        if (depth > 12) return undefined;
        if (ts.isStringLiteralLike(node)) return node.text;
        if (ts.isIdentifier(node)) {
            const value = constants.get(node.text);
            return value ? literal(value, depth + 1) : undefined;
        }
        if (ts.isParenthesizedExpression(node)) return literal(node.expression, depth + 1);
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
            const left = literal(node.left, depth + 1),
                right = literal(node.right, depth + 1);
            return left !== undefined && right !== undefined ? left + right : undefined;
        }
        if (ts.isTemplateExpression(node)) {
            let value = node.head.text;
            for (const span of node.templateSpans) {
                const part = literal(span.expression, depth + 1);
                if (part === undefined) return undefined;
                value += part + span.literal.text;
            }
            return value;
        }
        return undefined;
    };
    const violations: PlanStoreBoundaryViolation[] = [];
    if (file === projectStoreSurface) {
        for (const statement of parsed.statements) {
            if (!isAllowedStoreExport(statement))
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(statement.getStart(parsed)).line + 1,
                    message: "The public Project Plan store must expose only its named operations and types.",
                });
        }
    }
    const entryMembers = movedCheckoutPlanEntries[file];
    if (entryMembers) {
        for (const statement of parsed.statements) {
            if (!isAllowedCheckoutEntryExport(file, statement, entryMembers))
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(statement.getStart(parsed)).line + 1,
                    message: "The checkout entry point must expose only its named operations and types.",
                });
        }
    }
    if (file === publicSurface) {
        for (const statement of parsed.statements) {
            if (
                !ts.isExportDeclaration(statement) ||
                !statement.moduleSpecifier ||
                !statement.exportClause ||
                !ts.isNamedExports(statement.exportClause)
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(statement.getStart(parsed)).line + 1,
                    message: "The Plan facade supports direct, named reexports only.",
                });
        }
    }
    const check = (node: ts.Node): void => {
        const reference = literal(node);
        if (!reference) return;
        const specifier = reference.startsWith("#") ? reference : reference.replace(/[?#].*$/, "");
        let path = specifier;
        if (specifier.startsWith("file:")) {
            try {
                path = fileURLToPath(specifier);
            } catch {
                return;
            }
        }
        const resolved = ts.resolveModuleName(path, absolute, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
        const target =
            resolved || path.startsWith(".") || isAbsolute(path)
                ? relativeName(resolved ?? resolve(dirname(absolute), path))
                : "";
        const movedEntryMembers = movedCheckoutPlanEntries[target];
        if (movedEntryMembers && !file.startsWith("packages/plans/")) {
            const entry =
                target === "packages/plans/collaboration/entry.ts"
                    ? "@runwield/plans/checkout-plan-sharing"
                    : target === "packages/plans/collaboration/settings.ts"
                      ? "@runwield/plans/collaboration-settings"
                      : target.replace("packages/", "@runwield/").replace(/\.ts$/, "");
            if (
                specifier !== entry ||
                (!isAllowedNamedImport(node, movedEntryMembers) &&
                    !PLAN_STORE_QUALIFICATIONS[file]?.modules.includes(target))
            ) {
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: `Import the named checkout operation from ${entry}.`,
                });
            }
            return;
        }
        if (target === agentFiles) {
            if (
                specifier !== "@runwield/plans/agent-files" ||
                (!isAllowedNamedImport(node, [
                    "operatePlanFile",
                    "savePlanFileBatch",
                    "resolvePlanFileTarget",
                    "isCanonicalPlanMarkdownPath",
                    "PlanFileCommand",
                    "PlanFileResult",
                ]) &&
                    !(isTestCaller(file) && ts.isCallExpression(node.parent)))
            ) {
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Use the named Plan file operations from @runwield/plans/agent-files.",
                });
            }
            return;
        }
        if (
            target === checkoutArchive ||
            target === checkoutArchiveOperations ||
            target === checkoutArchiveQualification
        ) {
            const allowed =
                (target === checkoutArchive &&
                    specifier === "@runwield/plans/checkout-archive" &&
                    ts.isImportDeclaration(node.parent) &&
                    isAllowedNamedImport(node, [
                        "checkoutPlanArchive",
                        "ArchiveEpicFamilyResult",
                        "ArchivePlanResult",
                        "ArchivedPlanObservation",
                        "BulkArchiveOptions",
                        "BulkArchivePlansResult",
                        "BulkArchiveSelection",
                        "ObservedArchiveOptions",
                    ])) ||
                (target === checkoutArchiveOperations &&
                    (file === checkoutArchive || file === checkoutArchiveQualification)) ||
                (target === checkoutArchiveQualification &&
                    specifier === "@runwield/plans/testing/checkout-archive" &&
                    isTestCaller(file) &&
                    isAllowedNamedImport(node, [
                        "archivePlan",
                        "archiveSavedPlan",
                        "observeBulkArchiveSelection",
                        "restoreArchivedPlan",
                        "restoreSavedPlan",
                    ]));
            if (!allowed)
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Use the named checkout archive operations from @runwield/plans/checkout-archive.",
                });
            return;
        }
        if (target === transitionJournalAccess) {
            if (
                specifier !== "@runwield/plans/transition-journal" ||
                !isAllowedNamedImport(node, transitionJournalImports[file])
            ) {
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Plan journals expose only the named diagnostic operation.",
                });
            }
            return;
        }
        if (target === checkoutTransitionOperations) {
            if (
                specifier !== "@runwield/plans/checkout-transitions" ||
                !isAllowedNamedImport(node, checkoutTransitionImports[file])
            ) {
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Checkout effects use only their named Plan transaction operations.",
                });
            }
            return;
        }
        if (
            retiredRetentionFacades.has(target) ||
            ([
                publicSurface,
                checkoutMutations,
                "src/plan-store.ts",
                "src/plan-store/checkout-mutations.ts",
                "src/shared/settings.ts",
                "src/shared/plan-archive-retention.ts",
            ].includes(target) &&
                importsNamedMember(node, retiredRetentionMembers)) ||
            (target.startsWith(retentionDirectory) &&
                file !== retentionSurface &&
                !file.startsWith(retentionDirectory)) ||
            (target === retentionSurface && specifier !== "@runwield/plans/retention")
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message:
                    "Import retention through @runwield/plans/retention. Retention policy, selection, and effects are private to Plans.",
            });
            return;
        }
        if (
            target === "src/plan-store/plan-actions.ts" ||
            (target === publicSurface && importsNamedMember(node, movedPlanActionMembers)) ||
            (target === workflowPlanActions &&
                !file.startsWith("packages/workflow/") &&
                (specifier !== workflowPlanActionEntry || ts.isExportDeclaration(node.parent)))
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: `Import Plan action execution directly from ${workflowPlanActionEntry}.`,
            });
            return;
        }
        if (
            target === retiredPublicationFacade ||
            (target === publicSurface && importsNamedMember(node, movedPublicationMembers))
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Use Workflow publication or checkout Work Record operations for delivery.",
            });
            return;
        }
        if (
            retiredDocumentFacades.has(target) ||
            (target === publicSurface && importsNamedMember(node, movedCheckoutDocumentMembers))
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Import checkout documents and Plan Session artifacts directly from their Plans entry points.",
            });
            return;
        }
        if (
            target === retiredProjectPlanLifecycle ||
            (target === publicSurface && importsNamedMember(node, movedProjectPlanLifecycleMembers)) ||
            (target === projectPlanLifecycle &&
                (file === publicSurface ||
                    file === plansSurface ||
                    (!file.startsWith("packages/plans/") &&
                        (specifier !== "@runwield/plans/project-lifecycle" ||
                            !isAllowedReviewImport(node, projectPlanLifecycleExports, projectPlanLifecycleTypes)))))
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message:
                    "Import Project and checkout lifecycle operations directly from @runwield/plans/project-lifecycle.",
            });
            return;
        }
        if (target === projectPlanLifecycle) return;
        if (retiredCheckoutReviewModules.has(target)) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Import checkout Plan review decisions from their Plans entry point.",
            });
            return;
        }
        const reviewContract = reviewObservationContracts.get(target);
        if (
            reviewContract &&
            !file.startsWith("packages/plans/") &&
            importsNamedMember(node, new Set([reviewContract]))
        ) {
            const declaration = node.parent;
            const contractImport = ts.isImportDeclaration(declaration) && declaration.importClause;
            const bindings = contractImport && contractImport.namedBindings;
            const direct = specifier === target.replace("packages/", "@runwield/").replace(/\.ts$/, "");
            if (
                !direct ||
                !bindings ||
                !ts.isNamedImports(bindings) ||
                bindings.elements.some(
                    (member) =>
                        (member.propertyName ?? member.name).text === reviewContract &&
                        !contractImport.isTypeOnly &&
                        !member.isTypeOnly,
                )
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import review contracts as types from their Plans entry point.",
                });
            return;
        }
        if (target === checkoutPlanReview) {
            if (
                file === publicSurface ||
                file === plansSurface ||
                (!file.startsWith("packages/plans/") &&
                    (specifier !== "@runwield/plans/checkout-plan-review" ||
                        !isAllowedReviewImport(node, checkoutPlanReviewExports, checkoutPlanReviewTypes)))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout Plan review decisions directly from their Plans entry point.",
                });
            return;
        }
        if (checkoutReviewDrivers.includes(target) && (!file.startsWith("packages/plans/") || file === plansSurface)) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Raw checkout review decisions are private to Plans.",
            });
            return;
        }
        if (
            file.startsWith("packages/plans/") &&
            (target.startsWith("src/") || /^@runwield\/workflow(?:\/|$)/.test(specifier)) &&
            [
                checkoutPlanReview,
                ...checkoutReviewDrivers,
                reviewFixture,
                reviewDisplay,
                reviewSnapshots,
                reviewVersions,
                sequenceReviewDisplay,
                planActionObservations,
            ].includes(file)
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Plan review and action observations must be owned by Plans.",
            });
            return;
        }
        if (target === reviewFixture) {
            if (
                specifier !== "@runwield/plans/testing/retained-review" ||
                !isTestCaller(file) ||
                !isAllowedReviewImport(node, [
                    "applySharedPlanReviewDecision",
                    "commitSequenceReview",
                    "SequenceReviewCommit",
                    "capturePlanReviewInput",
                    "prepareSequenceReview",
                    "snapshotSequenceReview",
                    "validateSequenceReviewDecision",
                    "withUnavailableSequenceApprovalAuthority",
                    "withMissingSequenceOperationRecords",
                    "withLegacySequenceApproval",
                    "listPlanReviewInputBundles",
                ])
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Raw review inputs are only available to Plan qualification fixtures.",
                });
            return;
        }
        if (
            [reviewDisplay, reviewSnapshots, reviewVersions, sequenceReviewDisplay, planActionObservations].includes(
                target,
            ) &&
            !file.startsWith("packages/plans/")
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Import supported review operations through the Plans package entry point.",
            });
            return;
        }
        if (target === checkoutPlanIdentity) {
            const allowed =
                file === "packages/plans/checkout-plan-mutations.ts"
                    ? ["ensurePlanIdentity", "ensurePlanIdentityLocked"]
                    : ["ensurePlanIdentity"];
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/checkout-plan-identity" ||
                    ts.isExportDeclaration(node.parent) ||
                    !isAllowedReviewImport(node, allowed))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Retained Plan identity writes belong to the Plans owner.",
                });
            return;
        }
        if (target === retainedPlanReview) {
            if (specifier !== "@runwield/plans/retained-plan-review" || !isRetainedPlanReviewImport(file, node))
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Retained review source is private to Plan lifecycle and trusted Session transport.",
                });
            return;
        }
        const ownerTypes = ownerTypeImports[file]?.[target];
        const allowedOwnerType = ownerTypes !== undefined && isAllowedNamedTypeImport(node, ownerTypes);
        if (
            file.startsWith("packages/plans/") &&
            (target.startsWith("src/") || target.startsWith("apps/")) &&
            !isTestCaller(file)
        )
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: `The Plans package cannot depend on an application module (${specifier}).`,
            });
        if (file === publicSurface && receiptDrivers.has(target) && ts.isExportDeclaration(node.parent))
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Operation receipt drivers are private to the Plan owner.",
            });
        if (file === publicSurface && target === projectStoreBinding && ts.isExportDeclaration(node.parent)) {
            const { exportClause } = node.parent;
            if (exportClause && ts.isNamedExports(exportClause))
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Project Plan access bindings are private to the Plan store.",
                });
        }
        if (target === checkoutLifecycleEvents && !file.startsWith("packages/plans/")) {
            if (
                specifier !== "@runwield/plans/checkout-lifecycle-events" ||
                (!isAllowedNamedImport(node, ["stageValidationPassedInExecutionWorktree"]) &&
                    !PLAN_STORE_QUALIFICATIONS[file]?.modules.includes(target))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Raw Plan event writes are private to Plans. Use the Project or checkout lifecycle.",
                });
            return;
        }
        if (
            (file === publicSurface || movedCheckoutPlanEntries[file] !== undefined) &&
            lifecycleDrivers.has(target) &&
            ts.isExportDeclaration(node.parent)
        ) {
            const { exportClause } = node.parent;
            if (
                exportClause &&
                ts.isNamedExports(exportClause) &&
                (target === liveReviewEvidence ||
                    exportClause.elements.some((member) =>
                        privateLifecycleMembers.has((member.propertyName ?? member.name).text),
                    ))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Direct transition writes and retained review data are private to the Plan lifecycle.",
                });
        }
        if (target === checkoutWorkflowAccess || target === checkoutAccessHost) {
            const declaration = node.parent;
            const allowedExports = checkoutAccessOperations[file];
            if (
                target === checkoutWorkflowAccess &&
                file === checkoutPlanLocations &&
                isAllowedNamedImport(node, ["retainLocalPlanAccess", "PlanAccess"])
            )
                return;
            if (
                target === checkoutWorkflowAccess &&
                allowedExports &&
                ts.isExportDeclaration(declaration) &&
                declaration.exportClause &&
                ts.isNamedExports(declaration.exportClause) &&
                declaration.exportClause.elements.length > 0 &&
                declaration.exportClause.elements.every((member) =>
                    allowedExports.includes((member.propertyName ?? member.name).text),
                )
            )
                return;
            if (
                target !== checkoutAccessHost ||
                specifier !== "@runwield/plans/checkout-access-host" ||
                !isAllowedNamedImport(node, checkoutWorkflowHostImports[file])
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Private checkout workflow binding; import the checkout access operations.",
                });
            return;
        }
        if (target === checkoutPlanStore) {
            const plansOwner =
                (file === checkoutPlanSubmission || file === projectPlanLifecycle) &&
                specifier === "./checkout-plan-store.ts" &&
                isAllowedNamedImport(node, ["checkoutPlanStore"]);
            if (
                !plansOwner &&
                (!checkoutPlanStoreHosts.has(file) ||
                    specifier !== "@runwield/plans/checkout-plan-store" ||
                    !isAllowedNamedImport(node, ["checkoutPlanStore", "CheckoutPlanStore"]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Only named checkout hosts can import the checkout Plan store.",
                });
            return;
        }
        if (
            target === checkoutPlanSubmission ||
            target === "src/plan-store/authoring.ts" ||
            (target === publicSurface && importsNamedMember(node, movedCheckoutPlanSubmissionMembers))
        ) {
            if (
                target !== checkoutPlanSubmission ||
                !checkoutPlanSubmissionHosts.has(file) ||
                specifier !== "@runwield/plans/checkout-plan-submission" ||
                !isAllowedNamedImport(node, checkoutPlanSubmissionMembers)
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout Plan submission directly from the Plans entry point in named hosts.",
                });
            return;
        }
        if (target === planSessionArtifacts) {
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/session-artifacts" ||
                    !isAllowedNamedImport(node, [
                        "planSessionArtifacts",
                        "PlanSessionArtifact",
                        "PlanSessionArtifactKind",
                        "RegisteredPlanSessionProject",
                    ]))
            ) {
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import Plan Session artifacts directly from the Plans entry point.",
                });
            }
            return;
        }
        if (target === checkoutPlanLocations || target === checkoutDocumentCatalog) {
            const entry = target === checkoutPlanLocations ? "checkout-plan-locations" : "checkout-plan-documents";
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== `@runwield/plans/${entry}` || ts.isExportDeclaration(node.parent))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout Plan reads directly from the Plans entry point.",
                });
            return;
        }
        if (target === retainedPlanningFixture) {
            if (
                !retainedPlanningFixtureTests.has(file) ||
                specifier !== "@runwield/plans/testing/retained-planning" ||
                !isAllowedNamedImport(node, ["prepareRetainedPlanningFixture"])
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Retained planning fixtures are private to their named integration tests.",
                });
            return;
        }
        if (
            retiredEpicDecomposition.has(target) ||
            ([
                publicSurface,
                "packages/plans/checkout-plan-mutations.ts",
                "packages/session-runtime/interactive-workflow.ts",
            ].includes(target) &&
                importsNamedMember(node, retiredDecompositionMembers)) ||
            (target === decompositionChildren && file !== checkoutEpicDecomposition) ||
            (target === checkoutEpicDecomposition &&
                (specifier !== "@runwield/plans/checkout-epic-decomposition" ||
                    !isAllowedNamedImport(node, ["checkoutEpicDecomposition", "EpicDecompositionIdentity"])))
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Import Epic draft materialization and finalization directly from the Plans entry point.",
            });
            return;
        }
        if (
            target === checkoutPlanning ||
            privatePlanningPreparation.includes(target) ||
            retiredPlanningPreparation.has(target) ||
            (target === publicSurface && importsNamedMember(node, retiredSiblingScopeMembers))
        ) {
            if (
                retiredPlanningPreparation.has(target) ||
                target === publicSurface ||
                (!file.startsWith("packages/plans/") &&
                    (target !== checkoutPlanning ||
                        specifier !== "@runwield/plans/checkout-planning" ||
                        !isAllowedNamedImport(node, [
                            "checkoutPlanning",
                            "SessionPlanningRequest",
                            "SelectedPlanningRequest",
                            "SiblingScopeRequest",
                        ])))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout planning preparation directly from the Plans entry point.",
                });
            return;
        }
        if (target === planningTarget) {
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/planning-target" ||
                    !isAllowedNamedImport(node, ["checkoutPlanningTarget", "PlanningPlanAttributes"]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout target preparation directly from the Plans entry point.",
                });
            return;
        }
        if (
            target === planMaintenance ||
            target === "src/plan-store/doctor.ts" ||
            target === "src/shared/workflow/planning-target.ts"
        ) {
            if (
                target !== planMaintenance ||
                (!file.startsWith("packages/plans/") &&
                    (specifier !== "@runwield/plans/maintenance" || ts.isExportDeclaration(node.parent)))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import Plan maintenance and target preparation directly from their Plans entry points.",
                });
            return;
        }
        if (
            ["packages/workflow/validation-supervisor.ts", "packages/workflow/validation-attempt.ts"].includes(file) &&
            target === "apps/cli/cmd/plans/doctor.ts"
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Validation repairs through Plan Doctor without loading the CLI.",
            });
            return;
        }
        if (retiredWorkflowPreparation.includes(target) || target === checkoutWorkflowPreparation) {
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/checkout-workflow-preparation" ||
                    !isAllowedNamedImport(node, ["checkoutWorkflowPreparation", "PackageExecutionContinuation"]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import deliberate workflow preparation directly from the Plans entry point.",
                });
            return;
        }
        if (target === checkoutPublication) {
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/checkout-publication" ||
                    !isAllowedNamedImport(node, ["checkoutPlanPublication"]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout Plan publication directly from the Plans entry point.",
                });
            return;
        }
        if (
            target === checkoutWorkRecords ||
            target === checkoutWorktreeRegistry ||
            target === workRecordStore ||
            target === preparedWorkRecord ||
            target === workRecordSupersession
        ) {
            const entry = target.slice("packages/plans/".length, -".ts".length);
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== `@runwield/plans/${entry}` ||
                    (target === preparedWorkRecord && !isAllowedNamedImport(node, preparedWorkRecordImports[file])) ||
                    (target === checkoutWorkRecords &&
                        !isAllowedNamedImport(node, checkoutWorkRecordExports) &&
                        !isWorkRecordProcessFixtureImport(file, node, "checkoutWorkRecords")))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import the checkout registry or Work Record operations through its Plans entry point.",
                });
            return;
        }
        if (target === executionRecoveryEvidence) {
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/execution-recovery-evidence" || ts.isExportDeclaration(node.parent))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import managed execution recovery evidence directly from the native Plans entry point.",
                });
            return;
        }
        if (target === checkoutExecution) {
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/checkout-execution" ||
                    !isAllowedNamedImport(node, [
                        "readPlanExecution",
                        "listPlanExecutionDocuments",
                        "checkoutExecutionBindings",
                        "CheckoutExecutionBindings",
                        "RestoreNonGitExecutionBinding",
                        "ReconcileWorktreeExecutionBinding",
                        "WorktreeExecutionBindingRepair",
                    ]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout execution operations directly from the Plans entry point.",
                });
            return;
        }
        if (target === checkoutExecutionDocuments || target === checkoutImplementation) {
            const documents = target === checkoutExecutionDocuments;
            const entry = documents ? "checkout-execution-documents" : "checkout-implementation";
            const members = documents
                ? ["checkoutExecutionDocuments", "ExecutionPlanFileResult", "LoadedCanonicalExecutionPlanSource"]
                : [
                      "checkoutImplementation",
                      "CheckoutImplementationExecution",
                      "CheckoutImplementationRequest",
                      "CheckoutImplementationSettlement",
                      "CommittedImplementationCheckpoint",
                  ];
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== `@runwield/plans/${entry}` || !isAllowedNamedImport(node, members))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checkout implementation operations directly from the Plans entry point.",
                });
            return;
        }
        if (target === checkoutPlanUpdates) {
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/checkout-plan-updates" ||
                    !isAllowedNamedImport(node, ["checkoutPlanUpdates", "PlanWritePrecondition"]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Import checked checkout Plan updates directly from the Plans entry point.",
                });
            return;
        }
        if (
            file === checkoutWorkRecords &&
            (target === workRecordBackfill || target === workRecordEligibility || target === recording) &&
            ts.isExportDeclaration(node.parent) &&
            node.parent.isTypeOnly &&
            node.parent.exportClause &&
            ts.isNamedExports(node.parent.exportClause) &&
            node.parent.exportClause.elements.every((member) =>
                checkoutWorkRecordExports.includes((member.propertyName ?? member.name).text),
            )
        )
            return;
        const operationImports = storeOperationImports[target];
        if (operationImports) {
            const entry = target.replace(/^packages\/plans\//, "@runwield/plans/").replace(/\.ts$/, "");
            const importsCatalogTypes =
                target === projectPlanCatalog &&
                ts.isImportDeclaration(node.parent) &&
                node.parent.importClause?.isTypeOnly;
            if (
                (!file.startsWith("packages/plans/") && specifier !== entry) ||
                (!importsCatalogTypes && !isAllowedNamedImport(node, operationImports[file]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Plan store operations are private to their named adapters.",
                });
            return;
        }
        if (file === checkoutExecution && target === "packages/plans/workflow-controller.ts") {
            const declaration = node.parent;
            if (
                ts.isExportDeclaration(declaration) &&
                declaration.exportClause &&
                ts.isNamedExports(declaration.exportClause) &&
                declaration.exportClause.elements.every(
                    (item) =>
                        (item.propertyName?.text === "readControllerWorktree" &&
                            item.name.text === "readPlanExecution") ||
                        (item.propertyName?.text === "listControllerDocumentWorktrees" &&
                            item.name.text === "listPlanExecutionDocuments"),
                )
            )
                return;
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "The checkout execution entry point may expose only its two controller queries.",
            });
            return;
        }
        if (target === managedRetainedExecution) {
            const allowed =
                allowedOwnerType || isAllowedNamedTypeImport(node, managedRetainedExecutionImports[file] ?? []);
            if (!allowed)
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Managed retained execution records are private to their Plan and publication owners.",
                });
            return;
        }
        if (target === localPlanOwner) {
            if (
                (!file.startsWith("packages/plans/") && specifier !== "@runwield/plans/local-plan-owner") ||
                !isAllowedNamedImport(node, localPlanOwnerImports[file])
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Local Plan owner operations are private to their named adapters.",
                });
            return;
        }
        if (target === projectPlanAuthoring) {
            if (
                (!file.startsWith("packages/plans/") && specifier !== "@runwield/plans/project-plan-authoring") ||
                !isAllowedNamedImport(node, planAuthoringImports[file])
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Only the named Plan authoring adapters can import canonical Plan authoring.",
                });
            return;
        }
        if (
            target === projectPlanDocuments &&
            !isAllowedNamedImport(node, planDocumentImports[file]) &&
            !allowedOwnerType
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Only the Plan document adapters can import the canonical document driver.",
            });
            return;
        }
        if (
            target === projectWorkflowScope &&
            !isAllowedNamedImport(node, scopeImportsByOwner[file] ?? workflowScopeMembers)
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Only named Plan adapters can prepare or clear the package workflow scope.",
            });
            return;
        }
        if (target === publicationRecovery) {
            if (
                (specifier !== "@runwield/plans/publication-recovery" &&
                    file !== planMaintenance &&
                    file !== checkoutWorkflowAccess &&
                    file !== checkoutWorkflowPreparation &&
                    file !== checkoutPublication &&
                    file !== recording &&
                    file !== recordingAuthority) ||
                (!ownerMember(file) &&
                    !isTestCaller(file) &&
                    file !== "apps/cli/cmd/load-plan/plan-recovery-flow.ts") ||
                !isAllowedNamedImport(node, ["planPublicationRecovery"])
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Only Plan recovery hosts can import the Plan publication recovery operations.",
                });
            return;
        }
        if (target === workRecordFiles && !isWorkRecordFilesImport(file, node)) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Work Record storage and authority operations are private to their approved adapters.",
            });
            return;
        }
        if (target === collaborationLock) {
            if (!isCollaborationLockImport(file, node))
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message:
                        "Use the named shared Plan lock checks. Only collaboration operations can bypass the lock.",
                });
            return;
        }
        if (legacyStoreFile.test(target) || target.startsWith("src/plan-store/")) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "The legacy Plan store paths are retired. Use the owning package entry point.",
            });
            return;
        }
        if (
            target === checkoutMutationFixture ||
            target === planImportFixture ||
            target === "packages/plans/collaboration/secrets.ts"
        ) {
            const specifierName =
                target === checkoutMutationFixture
                    ? "@runwield/plans/testing/checkout-plan-mutations"
                    : target === planImportFixture
                      ? "@runwield/plans/testing/plan-import"
                      : "@runwield/plans/testing/collaboration-secrets";
            if (
                !(
                    target === "packages/plans/collaboration/secrets.ts" &&
                    file.startsWith("packages/plans/collaboration/")
                ) &&
                (specifier !== specifierName || !PLAN_STORE_QUALIFICATIONS[file]?.modules.includes(target))
            ) {
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Only qualified Plan tests can open storage fixtures.",
                });
            }
            return;
        }
        if (isTestCaller(target) && !isTestCaller(file))
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: `Production code imports test-only Plan support ${specifier}.`,
            });
        if (
            !(ownerMember(file) && !isTestCaller(file)) &&
            !(
                target.startsWith(retentionDirectory) &&
                (file === retentionSurface || file.startsWith(retentionDirectory))
            ) &&
            target !== publicSurface &&
            target !== projectStoreSurface &&
            !(target === workRecordIndex && specifier === "@runwield/plans/work-record-index") &&
            target !== checkoutEpicDecomposition &&
            !(
                target === checkoutEpicDelivery &&
                specifier === "@runwield/plans/checkout-epic-delivery" &&
                isAllowedNamedImport(
                    node,
                    file === "packages/workflow/epic-integration.ts"
                        ? [
                              "EpicDeliveryState",
                              "isIntegrationRepairChild",
                              "observeEpicDelivery",
                              "observeReviewedEpicDelivery",
                              "readEpicIntegrationReview",
                              "resolveEpicBranch",
                              "resolveEpicDeliveryTarget",
                              "reviewedEpicPublication",
                          ]
                        : ["readEpicDeliveryState"],
                )
            ) &&
            !(
                target === checkoutEpicBranches &&
                specifier === "@runwield/plans/checkout-epic-branches" &&
                isAllowedNamedImport(node, ["checkoutEpicBranches"])
            ) &&
            target !== publicationCopiesSurface &&
            target !== workflowObservations &&
            target !== publishedSources &&
            target !== pureSurface &&
            target !== transitionRecovery &&
            !(
                (target === "packages/plans/checkout-completion-family.ts" ||
                    target === "packages/plans/checkout-recovery.ts") &&
                specifier === target.replace("packages/", "@runwield/").replace(/\.ts$/, "")
            ) &&
            ownerMember(target) &&
            !(target === projectStoreBinding && isAllowedNamedImport(node, projectBindingImports[file])) &&
            !isWorkflowSnapshotImport(file, target, node) &&
            !(target === liveReviewEvidence && isLiveReviewTransportImport(file, node)) &&
            !allowedOwnerType &&
            !PLAN_STORE_QUALIFICATIONS[file]?.modules.includes(target)
        )
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: `Private Plan persistence import ${specifier}; use a named Plan store operation.`,
            });
    };
    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDocImportTag(node)) {
            if (node.moduleSpecifier) check(node.moduleSpecifier);
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            check(node.moduleReference.expression);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) check(node.argument.literal);
        else if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require") ||
                (ts.isPropertyAccessExpression(node.expression) &&
                    ts.isIdentifier(node.expression.expression) &&
                    node.expression.expression.text === "module" &&
                    node.expression.name.text === "require") ||
                (ts.isPropertyAccessExpression(node.expression) &&
                    ts.isMetaProperty(node.expression.expression) &&
                    node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
                    node.expression.name.text === "resolve") ||
                (ts.isElementAccessExpression(node.expression) &&
                    ts.isIdentifier(node.expression.expression) &&
                    node.expression.expression.text === "module" &&
                    literal(node.expression.argumentExpression) === "require")) &&
            node.arguments[0]
        )
            check(node.arguments[0]);
        ts.forEachChild(node, visit);
        for (const comment of (node as ts.Node & { jsDoc?: readonly ts.JSDoc[] }).jsDoc || []) visit(comment);
    };
    visit(parsed);
    return violations;
}

/** Check the complete runtime graph; a pure facade cannot smuggle in persistence. */
export function inspectPlanFormatGraph(sources: ReadonlyMap<string, string>): PlanStoreBoundaryViolation[] {
    const violations: PlanStoreBoundaryViolation[] = [];
    const visited = new Set<string>();
    const visitFile = (file: string): void => {
        if (visited.has(file)) return;
        visited.add(file);
        const source = sources.get(file);
        if (source === undefined) return;
        const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
        const reject = (node: ts.Node, message: string): void => {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message,
            });
        };
        const inspect = (node: ts.Node): void => {
            if (
                ts.isCallExpression(node) &&
                (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                    (ts.isIdentifier(node.expression) && node.expression.text === "require"))
            ) {
                reject(node, "Plan format must use statically inspectable storage-free runtime imports.");
            }
            if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
                const typeOnly = ts.isImportDeclaration(node)
                    ? node.importClause?.isTypeOnly ||
                      Boolean(
                          node.importClause?.namedBindings &&
                          ts.isNamedImports(node.importClause.namedBindings) &&
                          !node.importClause.name &&
                          node.importClause.namedBindings.elements.every((entry) => entry.isTypeOnly),
                      )
                    : node.isTypeOnly ||
                      Boolean(
                          node.exportClause &&
                          ts.isNamedExports(node.exportClause) &&
                          node.exportClause.elements.every((entry) => entry.isTypeOnly),
                      );
                if (typeOnly || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) return;
                const specifier = node.moduleSpecifier.text;
                const resolved = ts.resolveModuleName(specifier, resolve(root, file), compilerOptions, ts.sys)
                    .resolvedModule?.resolvedFileName;
                const target = resolved
                    ? relativeName(resolved)
                    : specifier.startsWith(".")
                      ? relativeName(resolve(root, dirname(file), specifier))
                      : specifier;
                if (
                    ownerMember(target) ||
                    legacyStoreFile.test(target) ||
                    target.startsWith("src/plan-store/") ||
                    /^(?:node:)?(?:fs|child_process|process)(?:\/|$)/.test(specifier)
                )
                    reject(
                        node,
                        `Plan format runtime graph reaches persistence or environment I/O through ${specifier}.`,
                    );
                else if (sources.has(target)) visitFile(target);
            }
            ts.forEachChild(node, inspect);
        };
        inspect(parsed);
    };
    visitFile(plansSurface);
    visitFile(pureSurface);
    return violations;
}

function isTestCaller(file: string): boolean {
    return (
        /\.(?:test|integration)\.[^.]+$/.test(file) ||
        file === checkoutMutationFixture ||
        file === planImportFixture ||
        file.startsWith("test-support/integration/plans/testing/") ||
        PLAN_TEST_SUPPORT.has(file)
    );
}

/** Guard recognizable Plan paths, including destination paths; this is not general semantic taint analysis. */
export function inspectPlanFilesystemAccess(file: string, source: string): PlanStoreBoundaryViolation[] {
    if (ownerMember(file) || isTestCaller(file)) return [];
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const bindings = new Map<string, string>();
    const definitions = new Map<string, ts.Expression>();
    const filesystemModule = (specifier: string): boolean =>
        /^(?:node:)?fs(?:\/|$)|(?:atomic-text-file|private-json-file)\.ts$/.test(specifier);
    const addBindings = (pattern: ts.NamedImportBindings | ts.BindingName): void => {
        if (ts.isNamedImports(pattern))
            for (const entry of pattern.elements)
                bindings.set(entry.name.text, (entry.propertyName || entry.name).text);
        else if (ts.isObjectBindingPattern(pattern))
            for (const entry of pattern.elements) {
                if (ts.isIdentifier(entry.name))
                    bindings.set(entry.name.text, (entry.propertyName || entry.name).getText(parsed));
            }
        else if (ts.isNamespaceImport(pattern)) bindings.set(pattern.name.text, "*");
        else if (ts.isIdentifier(pattern)) bindings.set(pattern.text, "*");
    };
    for (const node of parsed.statements) {
        if (
            !ts.isImportDeclaration(node) ||
            !ts.isStringLiteral(node.moduleSpecifier) ||
            !filesystemModule(node.moduleSpecifier.text)
        )
            continue;
        if (node.importClause?.namedBindings) addBindings(node.importClause.namedBindings);
        if (node.importClause?.name) bindings.set(node.importClause.name.text, "*");
    }
    const collect = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && node.initializer) {
            if (ts.isIdentifier(node.name)) definitions.set(node.name.text, node.initializer);
            let initializer = node.initializer;
            if (ts.isAwaitExpression(initializer)) initializer = initializer.expression;
            if (
                ts.isCallExpression(initializer) &&
                (initializer.expression.kind === ts.SyntaxKind.ImportKeyword ||
                    (ts.isIdentifier(initializer.expression) && initializer.expression.text === "require")) &&
                initializer.arguments[0] &&
                ts.isStringLiteral(initializer.arguments[0]) &&
                filesystemModule(initializer.arguments[0].text)
            )
                addBindings(node.name);
        }
        ts.forEachChild(node, collect);
    };
    collect(parsed);
    const operation = (node: ts.Expression, depth = 0): string | undefined => {
        if (depth > 8) return undefined;
        if (ts.isIdentifier(node)) {
            const imported = bindings.get(node.text);
            if (imported) return imported;
            const value = definitions.get(node.text);
            return value ? operation(value, depth + 1) : undefined;
        }
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
            const receiver = node.expression;
            if (
                ts.isIdentifier(receiver) &&
                (bindings.get(receiver.text) === "*" || ["Bun", "Deno"].includes(receiver.text))
            ) {
                if (ts.isPropertyAccessExpression(node)) return node.name.text;
                if (ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
            }
        }
        return undefined;
    };
    const planPath = (node: ts.Node, depth = 0): boolean => {
        if (depth > 8) return false;
        if (
            /docs[\\/]plans|PLANS_DIR_NAME|(?:plan|controller)(?:s|Path|Dir|File|Document|\.path\b)|plan\.wld\.json/i.test(
                node.getText(parsed),
            )
        )
            return true;
        if (ts.isIdentifier(node)) {
            const value = definitions.get(node.text);
            return Boolean(value && planPath(value, depth + 1));
        }
        return false;
    };
    const violations: PlanStoreBoundaryViolation[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            const name = operation(node.expression);
            const indices = name && /^(?:rename|copyFile|cp|link|symlink)(?:Sync)?$/.test(name) ? [0, 1] : [0];
            const readsRetainedEvidence =
                file === "packages/plans/storage-format/retained-execution.ts" &&
                (name === "readFile" || name === "realpath" || name === "lstat" || name === "readdir");
            if (
                name &&
                !readsRetainedEvidence &&
                indices.some((index) => node.arguments[index] && planPath(node.arguments[index]))
            )
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Direct filesystem access to a Plan path bypasses its owning operation.",
                });
        }
        ts.forEachChild(node, visit);
    };
    visit(parsed);
    return violations;
}

export async function checkPlanStoreProductionBoundary(): Promise<PlanStoreBoundaryViolation[]> {
    const violations: PlanStoreBoundaryViolation[] = [];
    const sources = new Map<string, string>();
    for (const file of await listCiFiles(root)) {
        if (!/^(?:src|packages|apps)\//.test(file) || !/\.(?:[cm]?[jt]sx?|astro)$/.test(file)) continue;
        const bytes = await readFile(resolve(root, file), "utf8");
        const source = file.endsWith(".astro")
            ? "\n" + (bytes.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/)?.[1] || "")
            : bytes;
        sources.set(file, source);
        violations.push(...inspectPlanStoreImports(file, source), ...inspectPlanFilesystemAccess(file, source));
    }
    violations.push(...inspectPlanFormatGraph(sources));
    return violations;
}

if (import.meta.main) {
    const violations = await checkPlanStoreProductionBoundary();
    for (const violation of violations) console.error(`${violation.file}:${violation.line}: ${violation.message}`);
    console.log(`Plan store production boundary: ${violations.length} violation(s).`);
    process.exitCode = violations.length ? 1 : 0;
}
