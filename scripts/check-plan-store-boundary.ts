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
const publicationCopiesSurface = "packages/plans/publication-copies.ts";
const checkoutPublication = "packages/plans/checkout-publication.ts";
const executionRecoveryEvidence = "packages/plans/execution-recovery-evidence.ts";
const checkoutExecutionDocuments = "packages/plans/checkout-execution-documents.ts";
const checkoutRetainedDocumentEvidence = "packages/plans/checkout-retained-document-evidence.ts";
const checkoutImplementation = "packages/plans/checkout-implementation.ts";
const publicationRecovery = "packages/plans/publication-recovery.ts";
const publicationInput = "packages/plans/publication-input.ts";
const projectStoreBinding = "packages/plans/project-store-binding.ts";
const projectWorkflowScope = "packages/plans/project-workflow-scope.ts";
const checkoutWorkRecords = "packages/plans/checkout-work-records.ts";
const workRecordBackfill = "packages/plans/work-records/backfill.ts";
const workRecordEligibility = "packages/plans/work-records/eligibility.ts";
const workRecordRecordingHost = "packages/plans/work-record-recording-host.ts";
const checkoutWorkRecordExports = [
    "checkoutWorkRecords",
    "WorkRecordBackfillDisposition",
    "WorkRecordBackfillEligible",
    "WorkRecordBackfillPreview",
    "WorkRecordBackfillSkipped",
    "WorkRecordBackfillSource",
    "WorkRecordBackfillSourceKind",
    "WorkRecordSkipReason",
];
const checkoutWorktreeRegistry = "packages/plans/checkout-worktree-registry.ts";
const workRecordStore = "packages/plans/work-record-store.ts";
const preparedWorkRecord = "packages/plans/prepared-work-record.ts";
const workRecordSupersession = "packages/plans/work-record-supersession.ts";
const workRecordFiles = "packages/plans/work-record-files.ts";
const projectStoreCollections = "packages/plans/project-store-collections.ts";
const workRecordIndex = "packages/plans/work-record-index.ts";
const workRecordIndexStorage = "packages/plans/work-records/index-storage.ts";
const workRecordSearch = "packages/plans/work-records/search.ts";
const projectPlanCatalog = "packages/plans/project-plan-catalog.ts";
const publishedSources = "packages/plans/published-sources.ts";
const publishedRecordingSource = "packages/plans/published-recording-source.ts";
const recordingAdapter = "src/plan-store/recording.ts";
const workflowObservations = "packages/plans/workflow-observations.ts";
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
const managedRetainedFiles = "packages/plans/managed-retained-execution-files.ts";
const managedRetainedLocation = "packages/plans/managed-retained-execution-location.ts";
const managedRetainedTestFixture = "packages/plans/testing/retained-executions.ts";
const checkoutAccessSurface = "packages/plans/checkout-access.ts";
const checkoutPlanLocations = "packages/plans/checkout-plan-locations.ts";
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
    "src/plan-store/access.ts": ["retainLocalPlanAccess"],
    "src/plan-store/preparation.ts": ["selectLocalPlanAccess"],
    "src/plan-store/collaboration/operations.ts": ["selectLocalPlanAccess"],
    "src/shared/workflow/package-execution.integration.test.ts": ["retainLocalPlanAccess"],
    "src/shared/workflow/package-lifecycle.integration.test.ts": ["retainLocalPlanAccess"],
    "src/shared/workflow/package-lifecycle-recovery.test.ts": ["retainLocalPlanAccess"],
};
const projectWorkflowAccess = "packages/plans/project-workflow-access.ts";
const retainedPlanLocation = "packages/plans/retained-plan-location.ts";
const workRecordProcessFixture = "src/shared/work-records/test-fixtures/package-record-process.ts";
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
    [checkoutWorkflowReference]: ["currentPackageProject"],
    [reviewDisplay]: ["currentPackageSelection"],
    [reviewSnapshots]: ["currentPackageSelection"],
    [sequenceReviewDisplay]: ["currentPackageSelection"],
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
        "currentPackageSelection",
        "preparePackageWorkflow",
        "samePackageWorkflowOwner",
        "withPackageProject",
        "withoutPackageProject",
        "PackageWorkflowSelection",
    ],
    [projectPlanArtifacts]: ["currentPackageProject", "currentPackageSelection", "preparePackageWorkflow"],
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
    "src/cmd/plans/prune.test.ts": ["workRecordOwnerLayout"],
    "src/cmd/wr/index.ts": ["workRecordOwnerLayout", "WorkRecordReadError"],
    "src/plan-store/project-service.ts": ["workRecordFiles"],
    "src/plan-store/project-work-records.test.ts": ["withWorkRecordOwner", "workRecordFiles"],
    [projectStoreCollections]: [
        "ownedWorkRecordFiles",
        "requireOwnedWorkRecordFiles",
        "workRecordFiles",
        "workRecordOwnerLayout",
    ],
    "src/plan-store/prune-effects.ts": ["workRecordOwnerLayout"],
    "src/plan-store/remote-operations.test.ts": ["withWorkRecordOwner", "workRecordFiles"],
    "src/plan-store/retained-recording.ts": ["withWorkRecordMutation"],
    "src/plan-store/retention.ts": ["withWorkRecordMutation"],
    "src/shared/remote/managed-store-non-git.test.ts": ["withWorkRecordOwner"],
    "src/shared/publication-lifecycle.test.ts": ["withWorkRecordOwner"],
    "src/shared/work-records/generation.ts": ["currentWorkRecordOwner", "workRecordFiles"],
    "src/shared/work-records/import.ts": [
        "currentWorkRecordOwner",
        "requireOwnedWorkRecordFiles",
        "withWorkRecordMutation",
    ],
    [workRecordIndexStorage]: ["workRecordOwnerLayout"],
    "src/shared/work-records/package-import.test.ts": ["withWorkRecordOwner", "workRecordOwnerLayout"],
    "src/shared/work-records/package-index.test.ts": ["withWorkRecordOwner"],
    [preparedWorkRecord]: [
        "currentWorkRecordOwner",
        "requireOwnedWorkRecordFiles",
        "withWorkRecordMutation",
        "workRecordFiles",
    ],
    "src/shared/work-records/package-recording.ts": ["requireOwnedWorkRecordFiles"],
    "src/shared/work-records/package-store.test.ts": [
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
    "src/shared/work-records/work-records.test.ts": ["workRecordFiles"],
    "src/shared/workflow/package-project.integration.test.ts": ["currentWorkRecordOwner"],
    "src/shared/workflow/package-work-record-delivery.integration.test.ts": ["withWorkRecordOwner"],
    "src/shared/workflow/package-work-record-recovery.test.ts": ["withWorkRecordOwner"],
    "src/shared/workflow/testing/package-recording-resume-scenario.ts": ["withWorkRecordOwner"],
};
const projectBindingImports: Readonly<Record<string, readonly string[]>> = {
    "packages/workflow/workflow-project.ts": ["bindProjectWorkflowPlans"],
};
const projectPlanAuthoring = "packages/plans/project-plan-authoring.ts";
const checkoutPlanReadAccess = "packages/plans/project-plan-read-access.ts";
const transitionRecovery = "packages/plans/transition-recovery.ts";
const localPlanOwner = "packages/plans/local-plan-owner.ts";
const managedPlanAuthoring = "packages/plans/managed-plan-authoring.ts";
const managedPlanClient = "packages/plans/managed-plan-client.ts";
const managedPlanCatalog = "packages/plans/managed-plan-catalog.ts";
const managedPlanDocuments = "packages/plans/managed-plan-documents.ts";
const managedPlanHistory = "packages/plans/managed-plan-history.ts";
const managedPublication = "packages/plans/managed-publication.ts";
const managedWorkRecords = "packages/plans/managed-work-records.ts";
const managedCheckoutPlanUpdates = "packages/plans/managed-checkout-plan-updates.ts";
const managedPlanAdapter = "src/plan-store/managed.ts";
const projectPlansAdapter = "src/plan-store/project-plans.ts";
const checkoutDocumentFiles = "packages/plans/checkout-plan-document-files.ts";
const checkoutDocumentCatalog = "packages/plans/checkout-plan-documents.ts";
const checkoutPlanUpdates = "packages/plans/checkout-plan-updates.ts";
const checkoutMutations = "src/plan-store/checkout-mutations.ts";
const storeOperationImports: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
    [workRecordRecordingHost]: {
        "src/shared/work-records/generation.ts": ["workRecordRecordingHost"],
        "src/shared/work-records/auto-generation.ts": ["workRecordRecordingHost"],
    },
    [workRecordBackfill]: {
        [checkoutWorkRecords]: ["previewBackfill"],
        [workRecordRecordingHost]: [
            "assertReviewedBackfillEligibility",
            "withLegacyBackfillSource",
            "ReviewedBackfillSelection",
        ],
    },
    [workRecordEligibility]: {
        [workRecordBackfill]: [
            "evaluateWorkRecordSource",
            "findLinkableExistingRecord",
            "recordsBySourcePlanId",
            "WorkRecordSkipReason",
        ],
        [workRecordRecordingHost]: [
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
        "packages/workflow/checkout.ts": ["resolveCheckoutWorkflowReference", "CheckoutWorkflowReference"],
    },
    [checkoutPlanWrites]: {
        [checkoutPlanIdentity]: ["prepareStoredPlan", "writePlanMarkdownWithRevision"],
        "src/plan-store.ts": [
            "assertReviewedAnonymousPlanDocument",
            "inspectWritableCheckoutPlan",
            "saveRestoredPlan",
            "saveRetainedCheckoutPlan",
            "saveRetainedCheckoutBodyById",
            "planIssueMessage",
            "prepareControllerMetadata",
            "prepareStoredPlan",
            "writePlanMarkdownWithRevision",
        ],
        [publishedRecordingSource]: ["saveRestoredPlan"],
        "src/plan-store.test.ts": ["saveRestoredPlan", "updatePlanFrontMatter", "writePlanMarkdownWithRevisionLocked"],
        "src/plan-store-locks.test.ts": ["saveRestoredPlan"],
        "src/shared/workflow/controller-registry.integration.test.ts": ["saveRestoredPlan"],
        "src/shared/workflow/state-transition.test.ts": ["saveRestoredPlan"],
        "src/shared/workflow/validation-test-helpers.ts": ["saveRestoredPlan"],
        "src/plan-store/agent-files.ts": [
            "createRetainedAgentPlanFile",
            "inspectWritableCheckoutPlan",
            "writePlanMarkdownWithRevisionLocked",
        ],
        "src/plan-store/approval-readiness.ts": ["updateRetainedPlanFrontMatter"],
        "src/plan-store/decomposition.ts": ["writePlanMarkdownWithRevision"],
        [checkoutPlanUpdates]: ["updatePlanFrontMatter"],
        "src/plan-store/documents.ts": ["saveRetainedCheckoutProse", "writePlanMarkdownWithRevisionLocked"],
        "src/plan-store/epic-context.ts": ["writePlanMarkdownWithRevisionLocked"],
        "src/plan-store/events.ts": ["updatePlanFrontMatter", "updateRetainedPlanFrontMatter"],
        "src/plan-store/execution-recovery.ts": ["updatePlanFrontMatter"],
        "src/plan-store/recovery.ts": ["updatePlanFrontMatter", "writePlanMarkdownWithRevision"],
        "src/plan-store/resolution.ts": ["updatePlanFrontMatter"],
        "src/plan-store/sibling-scopes.ts": ["updatePlanFrontMatter"],
        "src/plan-store/transitions.ts": ["updatePlanFrontMatter", "writePlanMarkdownWithRevision"],
        [checkoutPublication]: ["updatePlanFrontMatter"],
        "src/shared/testing/plan-state-fixture.ts": ["saveRestoredPlan", "updatePlanFrontMatter"],
    },
    [checkoutMarkdown]: {
        [workRecordBackfill]: ["readExactRetainedPlanMarkdown"],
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
        "src/plan-store.ts": ["checkoutPlanDocumentFiles"],
        "src/plan-store/doctor.ts": ["checkoutPlanDocumentFiles"],
        "src/plan-store/resources.ts": ["checkoutPlanDocumentFiles"],
        [reviewSnapshots]: ["checkoutPlanDocumentFiles"],
        "src/plan-store.test.ts": ["checkoutPlanDocumentFiles"],
    },
    [checkoutPlanReadAccess]: {
        [workflowObservations]: ["bindCheckoutPlanRead"],
        [checkoutDocumentCatalog]: ["bindCheckoutPlanRead", "readWorkflowPlanStrict"],
    },
    [projectPlanCatalog]: {
        [checkoutPlanIdentity]: ["assertNoDuplicatePlanIds", "groupExistingPlanIds", "listPlans", "PlanResource"],
        [checkoutPlanWrites]: ["findPlanById"],
        [projectPlansAdapter]: ["readActiveProjectPlan"],
        "src/plan-store/checkout-presentation.ts": ["readProjectPlanDisplayCatalog"],
        "src/plan-store/planning-source.ts": [
            "isPrimaryTargetCheckout",
            "loadTargetPlan",
            "readTargetBranchPlansByParent",
        ],
        "src/plan-store/doctor.ts": ["inspectTargetBranchPlansByParent", "resolveExistingTargetSnapshot"],
        "src/plan-store/import-source.ts": ["readTargetPlanMarkdown"],
        "src/plan-store/preparation.ts": ["findTargetBranchPlan"],
        "src/plan-store/resources.ts": ["loadTargetPlan"],
        "src/shared/workflow/epic-integration.ts": ["findTargetBranchPlansByParent"],
        "src/shared/workflow/planning-target.ts": ["resolveExistingTargetSnapshot"],
        "src/cmd/load-plan/plan-epic-flow.ts": ["findTargetBranchPlansByParent"],
        "src/cmd/plans/doctor.test.ts": ["inspectTargetBranchPlansByParent"],
        "src/plan-identity-registry.integration.test.ts": ["findTargetBranchPlansByParent"],
        "src/plan-store-display-catalog.test.ts": [
            "findTargetBranchPlansByParent",
            "readTargetBranchPlanCatalogByParent",
        ],
        "src/plan-store-passive-reads.test.ts": ["findTargetBranchPlan", "loadTargetPlan"],
        "src/shared/workflow/epic-branch-planning.integration.test.ts": ["findTargetBranchPlansByParent"],
        "src/shared/workflow/planning-worktree.test.ts": ["findTargetBranchPlansByParent"],
        "src/shared/workflow/planning-worktree-inspection.test.ts": [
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
            "readLocalArchivedPlan",
            "readPlanResourceCatalog",
        ],
        "src/plan-store.ts": [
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
        "src/plan-store/archiving.ts": ["readLocalArchivedPlan"],
        "src/plan-store/archive-retention.ts": ["listLocalArchivedPlans"],
        "src/plan-store/transitions.ts": ["readLocalArchivedPlan"],
        "src/plan-store/recording.ts": ["readLocalArchivedPlan"],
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
        "src/plan-store/artifacts.test.ts": ["workflowEpicArtifacts"],
        "src/shared/workflow/epic-integration.ts": ["workflowEpicArtifacts"],
        "src/shared/workflow/package-lifecycle.integration.test.ts": ["workflowEpicArtifacts"],
        "src/shared/workflow/validation-publication.ts": ["workflowEpicArtifacts"],
        "src/shared/work-records/auto-generation.test.ts": ["workflowEpicArtifacts"],
        "src/tools/qa-checklist-generated.ts": ["workflowEpicArtifacts"],
    },
    [projectWorkflowAccess]: {
        [checkoutPublication]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog"],
        [checkoutPlanLocations]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog"],
        [projectPlanArtifacts]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog", "withPackageWorkflow"],
        [checkoutWorkflowAccess]: ["lookupLocalPlanWorkflow", "readSettledWorkflowCatalog", "withPackageWorkflow"],
        "src/plan-store/operations.test.ts": ["withPackageWorkflow"],
        "src/plan-store/recording.ts": ["withPackageWorkflow"],
        "src/plan-store/testing/review-contention.ts": ["withPackageWorkflow"],
        "src/shared/attached/document-host-fixture.ts": ["withPackageWorkflow"],
        "src/shared/testing/plan-package-process-driver.ts": ["withPackageWorkflow"],
        "src/shared/workflow/package-execution.integration.test.ts": ["withPackageWorkflow"],
        "src/shared/workflow/package-lifecycle-recovery.test.ts": ["withPackageWorkflow"],
        "src/shared/workflow/package-lifecycle.integration.test.ts": ["withPackageWorkflow"],
        "src/shared/workflow/package-project.integration.test.ts": ["withPackageWorkflow"],
        "src/shared/workflow/package-publication.integration.test.ts": ["withPackageWorkflow"],
        "src/shared/workflow/package-session-validation.test.ts": ["withPackageWorkflow"],
        "src/shared/workflow/testing/package-publication-fixture.ts": ["withPackageWorkflow"],
        "src/shared/workflow/testing/package-recording-process.ts": ["withPackageWorkflow"],
        "src/shared/workflow/testing/package-source-process.ts": ["withPackageWorkflow"],
        "src/shared/workflow/testing/publication-process-driver.ts": ["withPackageWorkflow"],
        "src/ui/workspace/package-surface-qa.ts": ["withPackageWorkflow"],
    },
    [epicBranch]: {
        [activePlanCatalog]: ["readLegacyEpicBranch"],
        [retainedPlanLocation]: ["readLegacyEpicBranch"],
        "src/cmd/load-plan/plan-epic-flow.ts": ["defaultEpicBranchName", "readLegacyEpicBranch"],
        "src/shared/workflow/epic-branch.ts": [
            "defaultEpicBranchName",
            "epicTargetBranch",
            "isProjectEpic",
            "isSequenceEpic",
        ],
        "src/shared/workflow/epic-integration.ts": ["defaultEpicBranchName"],
    },
    [retainedPlanLocation]: {
        [checkoutPlanLocations]: ["requiresTargetCheckout", "resolveRetainedPlanLocation"],
        [projectWorkflowAccess]: ["resolveRetainedPlanLocation"],
        [checkoutDocumentCatalog]: ["resolveRetainedPlanLocation"],
        "src/cmd/load-plan/plan-recovery-flow.ts": ["readMissingExecutionPlan"],
        "src/cmd/load-plan/index.ts": ["PlanningNotStartedError"],
        "src/cmd/plans/collaboration-commands.integration.test.ts": ["PlanningNotStartedError"],
        "src/shared/workflow/epic-branch-planning.integration.test.ts": ["PlanningNotStartedError"],
        "src/plan-store/plan-actions.ts": ["PlanningNotStartedError"],
        "src/shared/workflow/planning-worktree.test.ts": ["PlanningNotStartedError"],
        [workflowObservations]: ["resolveRetainedPlanLocation"],
        "src/plan-store/import-source.ts": ["WorkflowPlanDocumentUnavailable"],
        "src/shared/workflow/planning-worktree-inspection.test.ts": ["readMissingExecutionPlan"],
    },
    [managedRetainedTestFixture]: {
        "src/shared/remote/managed-store-activation-fixture.ts": ["stageAbandonedRetainedAttempt"],
    },
    [managedRetainedFiles]: {
        [managedRetainedTestFixture]: [
            "activateManagedRuntimeContinuations",
            "readRetainedManagedAttempt",
            "settleRetainedManagedAbandonment",
        ],
        [projectWorkflowAccess]: ["readRetainedManagedAttempt"],
        "src/plan-store/project-service.ts": ["readRetainedManagedExecution"],
        "src/plan-store/archiving.ts": ["readRetainedManagedExecution"],
        "src/plan-store/retained-family.ts": ["readRetainedManagedExecution", "parseRetainedManagedController"],
        "src/plan-store/retained-managed-execution.ts": [
            "checkpointRetainedManagedExecution",
            "settleRetainedManagedCleanup",
            "settleRetainedManagedAbandonment",
        ],
        "src/plan-store/retained-recording.ts": [
            "readRetainedManagedAttempt",
            "readRetainedManagedExecution",
            "readRetainedRecordingFiles",
            "saveRetainedRecordingIdentity",
            "saveRetainedRecordingLink",
            "RetainedRecordingIdentity",
        ],
        "src/plan-store/runtime-adoption.ts": [
            "validateManagedRuntimeContinuations",
            "activateManagedRuntimeContinuations",
        ],
        "src/plan-store/retention.ts": ["readRetainedManagedExecution"],
        [workflowObservations]: ["readRetainedManagedExecutionBatch"],
        "src/shared/remote/managed-store-adoption.test.ts": ["readRetainedManagedExecution"],
    },
    [managedPlanAuthoring]: {
        [projectPlanAuthoring]: ["authorManagedPlan", "createManagedPlanDocument", "reviseManagedPlanDocument"],
    },
    [managedCheckoutPlanUpdates]: {
        [checkoutPlanUpdates]: [
            "recordManagedDeviation",
            "saveManagedDefinition",
            "saveManagedValidationCheckpoint",
            "saveManagedEpicReview",
        ],
        "src/plan-store/transitions.ts": ["recordManagedHumanReview"],
    },
    [managedPlanClient]: {
        [executionRecoveryEvidence]: [
            "managedPlanClient",
            "mutateManagedPlan",
            "readManagedExecution",
            "readManagedPlan",
        ],
        [managedCheckoutPlanUpdates]: [
            "mutateManagedExecutionCheckpoint",
            "mutateManagedPlan",
            "readManagedActivePlanById",
            "readManagedPlan",
        ],
        [checkoutPlanLocations]: ["readManagedExecution", "readManagedPlan"],
        [checkoutPlanReadAccess]: ["readManagedPlan"],
        [checkoutWorkflowAccess]: [
            "managedPlanClient",
            "readManagedActivePlanById",
            "readManagedExecution",
            "readManagedRetainedExecution",
        ],
        [checkoutWorktreeRegistry]: ["readManagedRetainedExecution"],
        "src/plan-store/doctor.ts": ["readManagedRetainedExecution"],
        "packages/plans/managed-plan-review.ts": [
            "managedLocator",
            "managedPlanClient",
            "mutateManagedPlan",
            "readManagedActivePlanById",
            "readManagedPlan",
            "readManagedRetainedExecution",
        ],
        "packages/plans/workflow-controller.ts": [
            "readManagedRelatedController",
            "readManagedRetainedExecution",
            "writeManagedRelatedController",
            "writeManagedRetainedController",
        ],
        "packages/plans/lifecycle-metadata.ts": ["readManagedPlan"],
        [managedPlanAuthoring]: [
            "collectStorePages",
            "executeManagedMutation",
            "managedPlanClient",
            "mutateManagedPlan",
            "readManagedActivePlanDocument",
            "readManagedPlan",
        ],
        [managedPlanCatalog]: ["managedLocator", "managedPlanClient", "readManagedPlanResource"],
        [managedPlanDocuments]: [
            "managedPlanClient",
            "mutateManagedPlan",
            "readManagedPlan",
            "readManagedPlanResource",
        ],
        [managedPlanHistory]: ["managedPlanClient", "mutateManagedPlan", "readPagedStoreText"],
        [managedWorkRecords]: ["executeManagedMutation", "managedLocator", "managedPlanClient"],
        [managedPublication]: [
            "mutateManagedExecutionCheckpoint",
            "managedLocator",
            "managedPlanClient",
            "mutateManagedPlan",
            "readManagedExecution",
            "readManagedPlan",
        ],
        [managedPlanAdapter]: [
            "readManagedRetainedExecution",
            "writeManagedRetainedController",
            "managedLocator",
            "managedPlanClient",
            "managedPlanClientAccess",
            "mutateManagedPlan",
            "readManagedActivePlanById",
            "readManagedExecution",
            "readManagedPlan",
            "readManagedRetentionPreviewText",
        ],
        [activePlanCatalog]: ["readManagedActivePlanDocument"],
        [targetPlanRead]: ["readManagedPlan"],
        [projectPlanAuthoring]: ["readManagedActivePlanDocument"],
        [checkoutDocumentCatalog]: ["readManagedPlan", "readManagedPlanResource"],
        [projectStoreCollections]: ["managedDocumentRoot"],
        "src/plan-store/agent-files.ts": ["managedDocumentRoot", "readManagedPlan"],
        [projectPlanArtifacts]: ["mutateManagedPlan", "readManagedActivePlanById"],
        [workflowEpicArtifacts]: ["readManagedPlan"],
        "src/plan-store/continuation.ts": ["readManagedPlan", "readManagedPlanResource"],
        "src/plan-store/events.ts": [
            "mutateManagedExecutionCheckpoint",
            "mutateManagedPlan",
            "readManagedActivePlanById",
            "readManagedExecution",
            "readManagedPlan",
        ],
        "src/plan-store/execution-recovery.ts": ["readManagedPlan"],
        "src/plan-store/managed-execution-recreate.ts": ["readManagedExecution"],
        [checkoutPublication]: ["managedPlanClientAccess", "readManagedExecution", "readManagedPlan"],
        [publishedRecordingSource]: ["readManagedPlan"],
        "src/plan-store/resolution.ts": ["readManagedRetainedExecution", "readManagedPlan"],
        "src/plan-store/resources.ts": ["readManagedPlan"],
        [reviewSnapshots]: ["captureManagedReviewInput", "readManagedPlan"],
        [reviewDisplay]: ["managedReviewSourceStillMatches"],
        [sequenceReviewDisplay]: ["managedReviewSourceStillMatches"],
        [workflowObservations]: [
            "managedPlanClient",
            "readManagedActivePlanDocument",
            "readManagedExecution",
            "readManagedRetainedExecution",
        ],
    },
    [managedPlanCatalog]: {
        [workflowObservations]: ["listManagedPlans"],
        "packages/plans/managed-plan-review.ts": ["listManagedPlans"],
        [managedPlanAdapter]: ["listManagedPlans", "readManagedArchive"],
        [projectPlanAuthoring]: ["readManagedResourceCatalog"],
        [projectPlanCatalog]: ["readManagedArchive"],
        [activePlanCatalog]: ["readManagedResourceCatalog"],
        [checkoutDocumentCatalog]: [
            "listManagedPlans",
            "readManagedResourceCatalog",
            "listManagedArchives",
            "readManagedArchive",
        ],
        "src/plan-store/archiving.ts": ["readManagedArchive"],
    },
    [managedPlanDocuments]: {
        [projectPlanAuthoring]: ["readManagedPlanBody", "saveManagedPlanBody"],
        [checkoutDocumentCatalog]: ["readManagedPlanBody"],
        [checkoutMutations]: ["saveManagedPlanBody"],
        "src/plan-store/agent-files.ts": ["readManagedDocument", "saveManagedDocument", "saveManagedDocumentBatch"],
        [projectPlanArtifacts]: ["readManagedDocument"],
        "src/plan-store/documents.ts": ["readManagedDocument", "saveManagedDocument", "saveManagedProse"],
        "src/plan-store/resources.ts": ["readManagedDocument"],
        "src/plan-store/session-artifacts.ts": ["readManagedDocument"],
    },
    [managedWorkRecords]: {
        [projectStoreCollections]: ["createManagedProjectWorkRecord", "listManagedWorkRecords"],
        [managedPlanAdapter]: ["listManagedWorkRecords"],
        [workRecordSearch]: ["searchManagedWorkRecords"],
        [workRecordStore]: ["listManagedWorkRecords"],
    },
    [projectStoreCollections]: {
        [projectPlanAuthoring]: ["bindProjectPlanStoreCollections"],
        [workRecordIndexStorage]: ["workRecordCollections"],
        [workRecordSearch]: ["workRecordCollections"],
        "packages/workflow/publication-revalidation.ts": ["workRecordCollections"],
        "src/cmd/wr/index.ts": ["workRecordCollections"],
        "src/plan-store/project-work-records.test.ts": ["workRecordCollections"],
        "src/shared/remote/composed-store-process.ts": ["workRecordCollections"],
        "src/shared/remote/managed-store-client.ts": ["workRecordCollections"],
        [workRecordSupersession]: ["workRecordCollections"],
        "src/ui/tui/tutorial-guidance.ts": ["workRecordCollections"],
        "src/ui/workspace/package-surface-qa.ts": ["workRecordCollections"],
        "src/ui/workspace/server/project-artifacts.ts": ["workRecordCollections"],
        "src/ui/workspace/server/workspace-search.ts": ["workRecordCollections"],
    },
    [publishedRecordingSource]: {
        [checkoutWorkRecords]: [
            "assertPublishedWorkRecordRetry",
            "inspectPublishedWorkRecordSource",
            "preparePublishedWorkRecordSource",
            "retainPublishedWorkRecordSource",
        ],
    },
    [managedPublication]: {
        [checkoutWorkRecords]: ["settleManagedPublication"],
        [checkoutPublication]: [
            "assertManagedPublicationOwner",
            "freezeManagedPublicationPolicy",
            "readManagedPublicationReference",
            "restartManagedPublicationValidation",
            "sealManagedPublication",
            "settleManagedInPlace",
            "settleManagedPublication",
        ],
        [publicationInput]: ["readManagedPublication"],
        [publishedSources]: ["readManagedDeliveredPublication", "readManagedDeliverySources"],
        [publishedRecordingSource]: [
            "readManagedDeliverySources",
            "readManagedRecordingContext",
            "settleManagedPublication",
        ],
        [managedPlanAdapter]: ["readManagedRecordingContext"],
        [recordingAdapter]: ["readManagedRecordingContext", "settleManagedPublication"],
        "src/plan-store/publication.ts": ["settleManagedPublication"],
    },
    [managedPlanHistory]: {
        "packages/plans/local-history.ts": [
            "resolveManagedHistoryPlan",
            "readManagedPlanHistory",
            "readManagedPlanMilestone",
            "restoreManagedPlanMilestone",
        ],
    },
};
const managedPlanScope = "packages/plans/managed-plan-scope.ts";
const managedPlanScopeImports: Readonly<Record<string, readonly string[]>> = {
    [checkoutPublication]: ["currentManagedPlanSelection"],
    "packages/plans/managed-plan-review.ts": [
        "currentManagedPlanSelection",
        "withManagedPlanSelection",
        "ManagedPlanSelection",
    ],
    [managedPlanClient]: ["currentManagedPlanSelection"],
    "src/plan-store/managed.ts": ["currentManagedPlanSelection", "withManagedPlanSelection", "ManagedPlanSelection"],
    [checkoutWorkflowAccess]: ["currentManagedPlanSelection", "ManagedPlanSelection"],
    [workRecordRecordingHost]: ["currentManagedPlanSelection"],
    "src/plan-store/resources.ts": ["currentManagedPlanSelection"],
    [reviewSnapshots]: ["currentManagedPlanSelection"],
};
const managedRetainedExecution = "packages/plans/managed-retained-execution.ts";
const managedRetainedExecutionImports: Readonly<Record<string, readonly string[]>> = {
    [managedRetainedFiles]: ["RetainedCleanupRequest", "RetainedControllerCheckpoint", "RetainedManagedExecution"],
    [managedPlanClient]: ["currentManagedRetainedExecution", "RetainedManagedExecution"],
    "packages/plans/managed-project-connection.ts": ["managedRetainedExecutionActive"],
    [workRecordRecordingHost]: ["managedRetainedExecutionActive"],
    [managedPlanScope]: ["withManagedRetainedExecution", "RetainedManagedExecution"],
    "src/plan-store/managed.ts": ["currentManagedRetainedExecution", "RetainedManagedExecution"],
    "packages/plans/workflow-controller.ts": ["currentManagedRetainedExecution"],
    "src/plan-store/transitions.ts": ["currentManagedRetainedExecution"],
    [checkoutPlanReadAccess]: ["currentManagedRetainedExecution"],
    [workflowObservations]: ["currentManagedRetainedExecution", "RetainedManagedExecution"],
};
const managedRetainedExecutionTypeConsumers = new Set([
    "packages/workflow/publication-machine.ts",
    "packages/workflow/publication-runtime.ts",
    "src/plan-store/project-service.ts",
    managedRetainedFiles,
    "src/plan-store/retained-managed-execution.ts",
    "src/plan-store/retained-recording.ts",
    "src/shared/remote/entry.ts",
    "src/shared/remote/project-store-launch.ts",
]);
const collaborationLock = "packages/plans/collaboration-lock.ts";
const projectPlanDocuments = "packages/plans/project-plan-documents.ts";
const packageStorage = "packages/plans/package-storage.ts";
const receiptDrivers = new Set([
    "packages/plans/operation-receipts.ts",
    "packages/plans/collaboration-operation-receipts.ts",
]);
const publicStoreErrors = new Set(["PlanNotFoundError", "StalePlanBodyError", "StalePlanWriteError"]);
const privateMembers = new Set([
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
    checkoutPlanUpdates,
    checkoutAccessHost,
    publishedSources,
    checkoutPlanRead,
    targetPlanRead,
    "packages/plans/checkout-locks.ts",
    "packages/plans/individual-review.ts",
    "packages/plans/sequence-review.ts",
    "packages/plans/lifecycle-metadata.ts",
    "packages/plans/transition-journal.ts",
    "packages/plans/workflow-controller.ts",
    "packages/plans/managed-plan-review.ts",
    projectStoreSurface,
    "packages/plans/catalog-lifecycle.ts",
    "packages/plans/live-review.ts",
    "packages/plans/retained-plan-review.ts",
    "src/plan-store.ts",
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
    "packages/plans/managed-project-binding.ts",
    "packages/plans/managed-project-connection.ts",
    "packages/plans/managed-project-connection-state.ts",
    managedPlanScope,
    managedRetainedExecution,
    "packages/plans/managed-operation.ts",
    ...Object.keys(storeOperationImports),
    "packages/plans/managed-store-host.ts",
    "packages/plans/managed-execution-adoption.ts",
    "packages/plans/project-plan-files.ts",
    localPlanOwner,
    projectPlanAuthoring,
    projectPlanDocuments,
    "packages/plans/execution-recovery.ts",
    "packages/plans/execution-recovery-journal.ts",
    executionRecoveryEvidence,
    "packages/plans/retained-checkout.ts",
    "packages/plans/retained-execution.ts",
    "packages/plans/checkout-controller.ts",
    "packages/plans/execution-git-snapshot.ts",
    checkoutExecutionDocuments,
    checkoutImplementation,
]);
const managedConnectionDriver = "packages/plans/managed-project-connection.ts";
const managedConnectionState = "packages/plans/managed-project-connection-state.ts";
const managedStoreHost = "packages/plans/managed-store-host.ts";
const managedExecutionAdoption = "packages/plans/managed-execution-adoption.ts";
const executionRecovery = "packages/plans/execution-recovery.ts";
const projectPlanFiles = "packages/plans/project-plan-files.ts";
const projectStoreService = "src/plan-store/project-service.ts";
type NamedTypeImports = Readonly<Record<string, readonly string[]>>;
const ownerTypeImports: Readonly<Record<string, NamedTypeImports>> = {
    "packages/plans/project-plan-catalog.ts": {
        "packages/plans/checkout-controller.ts": ["PendingControllerRepair"],
    },
    "packages/plans/project-store/messages.ts": {
        "packages/plans/collaboration-operation-receipts.ts": [
            "CollaborationIntent",
            "CollaborationOperationResult",
            "LegacyUnshareRecovery",
        ],
        [managedRetainedExecution]: [
            "RetainedCleanupRequest",
            "RetainedControllerCheckpoint",
            "RetainedFamilyCheckpoint",
            "RetainedFamilyRequest",
            "RetainedManagedExecution",
            "RetainedRecordingContext",
        ],
        "packages/plans/live-review.ts": ["SequenceReviewDocument"],
        "packages/plans/operation-receipts.ts": [
            "AcceptedReviewAnswer",
            "OperationOutcome",
            "SavedChildFeaturePlan",
            "SequenceReviewResult",
            "SharedPlanReviewActionResult",
        ],
        [packageStorage]: ["PlanImportCommitted", "PlanImportOptions"],
        [projectPlanDocuments]: ["PlanDocumentView", "PreparedPlanDocumentEdit"],
    },
    "src/plan-store/retained-family.ts": {
        [managedRetainedExecution]: ["RetainedFamilyCheckpoint", "RetainedFamilyIdentity", "RetainedFamilyRequest"],
    },
    "src/plan-store/retained-managed-execution.ts": {
        [managedRetainedExecution]: ["RetainedCleanupRequest", "RetainedControllerCheckpoint"],
    },
    "src/plan-store/retained-recording.ts": {
        [managedRetainedExecution]: ["RetainedRecordingContext"],
    },
    "src/shared/remote/entry.ts": {
        [managedRetainedExecution]: ["RetainedFamilyIdentity", "RetainedManagedExecution"],
    },
    "src/shared/remote/project-store-launch.ts": {
        [managedRetainedExecution]: ["RetainedFamilyIdentity", "RetainedManagedExecution"],
    },
};
const planAuthoringImports: Readonly<Record<string, readonly string[]>> = {
    [projectStoreService]: ["projectPlanAuthoring", "authorCheckoutPlan"],
    [checkoutPlanWrites]: ["saveLocalPlan"],
    [projectPlansAdapter]: ["bindProjectPlanStoreOperations"],
    [projectStoreSurface]: ["bindProjectPlanStoreOperations"],
    "src/plan-store.ts": ["saveLocalPlan", "saveLocalPulledPlan"],
    "src/plan-store/children.ts": ["authoredPackageDefinition"],
    "src/shared/remote/composed-store-process.ts": ["authorCheckoutPlan"],
    "src/shared/remote/managed-store-client.ts": ["authorCheckoutPlan"],
    "src/cmd/load-plan/reopen-plan-review-live.test.ts": ["authorCheckoutPlan"],
    "src/cmd/plans/archive.test.ts": ["authorCheckoutPlan"],
    "src/cmd/plans/index.test.ts": ["authorCheckoutPlan"],
    "src/plan-store/operations.test.ts": ["authorCheckoutPlan"],
    "src/plan-store/remote-operations.test.ts": ["authorCheckoutPlan"],
    "src/shared/local-home-store.integration.test.ts": ["authorCheckoutPlan"],
    "src/shared/remote/project-store.integration.test.ts": ["authorCheckoutPlan"],
    "src/shared/workflow/composed-store-recording.test.ts": ["authorCheckoutPlan"],
    "src/shared/workflow/package-authoring.integration.test.ts": ["authorCheckoutPlan"],
    "src/tools/__tests__/multi-file-edit.test.ts": ["authorCheckoutPlan"],
    "src/tools/plan-written.test.ts": ["authorCheckoutPlan"],
    "src/ui/workspace/server/workspace-search.test.ts": ["authorCheckoutPlan"],
    "src/ui/workspace/workspace-passive-reads.test.ts": ["authorCheckoutPlan"],
};
const localPlanOwnerImports: Readonly<Record<string, readonly string[]>> = {
    [checkoutPublication]: ["readLocalHomeStore"],
    [checkoutPlanWrites]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    "packages/plans/transition-journal.ts": ["inspectLocalHomeStore"],
    [projectPlanAuthoring]: ["inspectLocalHomeStore"],
    [projectPlansAdapter]: ["withLocalProjectAction"],
    "src/cmd/wr/index.test.ts": ["withLocalProjectAction"],
    "src/cmd/wr/index.ts": ["withLocalProjectAction", "readLocalHomeStore"],
    [checkoutWorkflowAccess]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    [checkoutPlanLocations]: ["inspectLocalHomeStore"],
    "src/plan-store/access.ts": ["inspectLocalHomeStore"],
    "src/plan-store/agent-files.ts": ["inspectLocalHomeStore"],
    "src/plan-store/archiving.ts": ["withLocalProjectAction"],
    [workflowEpicArtifacts]: ["inspectLocalHomeStore"],
    "src/plan-store/children.ts": ["withLocalProjectAction"],
    "src/plan-store/continuation.ts": ["inspectLocalHomeStore"],
    "src/plan-store/decomposition.ts": ["inspectLocalHomeStore", "withLocalProjectAction"],
    "src/plan-store/doctor.ts": ["withLocalProjectAction", "readLocalHomeStore"],
    "src/plan-store/imports.ts": ["inspectLocalHomeStore"],
    "src/plan-store/preparation.ts": ["inspectLocalHomeStore"],
    [projectStoreService]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    [checkoutDocumentCatalog]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    "src/plan-store/recording.ts": ["withLocalProjectAction"],
    "src/plan-store/transitions.ts": ["inspectLocalHomeStore", "withLocalProjectAction"],
    "src/plan-store/workflows.ts": ["inspectLocalHomeStore"],
    "src/plan-store.ts": ["inspectLocalHomeStore", "withLocalProjectAction", "readLocalHomeStore"],
    "src/shared/testing/plan-controller-fixture.ts": ["inspectLocalHomeStore"],
    [workRecordStore]: ["withLocalProjectAction", "readLocalHomeStore"],
    [checkoutWorkRecords]: ["withLocalProjectAction"],
    [workRecordBackfill]: ["inspectLocalHomeStore", "readLocalHomeStore"],
    "src/ui/tui/testing/published-plan-fixture.ts": ["inspectLocalHomeStore"],
    "src/ui/tui/testing/scenario-runner.ts": ["inspectLocalHomeStore"],
    "src/ui/workspace/package-review-links.test.ts": ["withLocalProjectAction"],
    [projectPlanCatalog]: ["readLocalHomeStore"],
    [activePlanCatalog]: ["readLocalHomeStore"],
    [checkoutPlanRead]: ["readLocalHomeStore"],
    "src/cmd/plans/archive.ts": ["readLocalHomeStore"],
    "src/cmd/plans/index.ts": ["readLocalHomeStore"],
    "src/cmd/plans/prune.test.ts": ["readLocalHomeStore"],
    "src/plan-store/archive-retention.ts": ["readLocalHomeStore"],
    [checkoutWorktreeRegistry]: ["readLocalHomeStore"],
    "src/plan-store/documents.ts": ["readLocalHomeStore"],
    "src/plan-store/remote-operations.test.ts": ["readLocalHomeStore"],
    "src/plan-store/resources.ts": ["readLocalHomeStore"],
    "src/plan-store/retention.ts": ["readLocalHomeStore"],
    "src/plan-store/session-artifacts.ts": ["readLocalHomeStore"],
    [projectStoreCollections]: ["readLocalHomeStore"],
    [workRecordIndexStorage]: ["readLocalHomeStore"],
    [workRecordSearch]: ["readLocalHomeStore"],
};
const planDocumentImports: Readonly<Record<string, readonly string[]>> = {
    [checkoutPlanWrites]: ["projectPlanDocuments"],
    "packages/plans/individual-review.ts": ["projectPlanDocuments"],
    "packages/plans/sequence-review.ts": ["projectPlanDocuments"],
    [projectStoreService]: ["projectPlanDocuments", "PlanDocumentView", "PreparedPlanDocumentEdit"],
    "src/plan-store.ts": ["projectPlanDocuments"],
    "src/plan-store/agent-files.ts": ["projectPlanDocuments", "PreparedPlanDocumentEdit"],
    "src/plan-store/documents.ts": ["projectPlanDocuments", "PlanDocumentView"],
    [projectPlanAuthoring]: ["projectPlanDocuments"],
    "src/plan-store/registered-documents.ts": ["projectPlanDocuments"],
    [managedPlanDocuments]: ["PlanDocumentView", "PreparedPlanDocumentEdit"],
};
const collaborationBypassCallers = new Set([
    "src/cmd/plans/collaboration-commands.integration.test.ts",
    "src/plan-store.test.ts",
    "src/plan-store.ts",
    "src/plan-store/collaboration/operation-state.ts",
    "src/plan-store/collaboration/pull.ts",
    "src/plan-store/collaboration/push.ts",
    "src/plan-store/collaboration/share.ts",
    "src/plan-store/collaboration/unshare.ts",
    "src/plan-store/remote-operations.test.ts",
    "src/shared/workflow/epic-branch-planning.integration.test.ts",
    "src/shared/workflow/plan-document-authority.integration.test.ts",
]);
const collaborationLockUiImports: Readonly<Record<string, readonly string[]>> = {
    "src/ui/review/plan-review.ts": ["assertSharedPlanWriteAllowed"],
    "src/ui/workspace/server/plan-adapter.ts": ["isSharedPlanLocked", "SHARED_PLAN_LOCK_REPAIR", "SharedPlanLockError"],
};
const remoteBootstrap = "src/shared/remote/managed-project-owner.ts";
const managedReviewRecoveryFixture = "src/ui/workspace/testing/managed-review-recovery-process.ts";
const remoteBootstrapCallers = new Set([
    managedReviewRecoveryFixture,
    "src/shared/remote/entry.ts",
    "src/shared/remote/composed-store-process.ts",
    "src/shared/remote/managed-store-client.ts",
    "src/shared/remote/managed-store-non-git-client.ts",
    "src/shared/remote/managed-store-reconnect-client.ts",
    "src/shared/remote/remote-runtime-test-client.ts",
]);
const plansSurface = "packages/plans/index.ts";
const pureSurface = "packages/plans/format.ts";
const publicSurface = "src/plan-store/index.ts";
const movedCheckoutDocumentMembers = new Set([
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
    "src/plan-store.ts",
    checkoutMutations,
    "src/plan-store/managed.ts",
    "src/plan-store/events.ts",
    "src/plan-store/archiving.ts",
    "src/plan-store/project-lifecycle.ts",
    "src/plan-store/lifecycle-review.ts",
    "src/plan-store/review.ts",
    "src/plan-store/sequence-review.ts",
    "packages/plans/catalog-lifecycle.ts",
]);
const privateLifecycleMembers = new Set([
    "applyWorkflowPlanEvent",
    "WorkflowPlanEvent",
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
    "recordPlanEvent",
    "RecordPlanEventRequest",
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
        path === checkoutDocumentCatalog ||
        path === checkoutDocumentFiles ||
        path.startsWith("src/plan-store/") ||
        privateMembers.has(path)
    );
}
function relativeName(path: string): string {
    return relative(root, path).replaceAll("\\", "/");
}

const workflowLifecycleCallers = new Set([
    "packages/session-runtime/runtime/workflows.ts",
    "packages/workflow/implementation-checkpoint.ts",
    "src/shared/workflow/epic-continuation.ts",
    "src/shared/workflow/epic-integration.ts",
    "src/shared/workflow/execution-start.ts",
    "src/shared/workflow/plan-executor.ts",
    "src/shared/workflow/validation-context.ts",
    "src/shared/workflow/validation-types.ts",
]);

function isWorkflowLifecycleImport(file: string, specifier: ts.Node): boolean {
    if (!workflowLifecycleCallers.has(file)) return false;
    const statement = specifier.parent;
    if (ts.isImportDeclaration(statement)) {
        const bindings = statement.importClause?.namedBindings;
        return (
            !statement.importClause?.name &&
            !!bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length === 1 &&
            (bindings.elements[0].propertyName ?? bindings.elements[0].name).text === "applyWorkflowPlanEvent"
        );
    }
    if (ts.isLiteralTypeNode(statement) && ts.isImportTypeNode(statement.parent))
        return statement.parent.qualifier?.getText() === "applyWorkflowPlanEvent";
    if (!ts.isCallExpression(statement) || !ts.isAwaitExpression(statement.parent)) return false;
    const assignment = statement.parent.parent;
    if (!ts.isVariableDeclaration(assignment) || !ts.isObjectBindingPattern(assignment.name)) return false;
    const [binding] = assignment.name.elements;
    return (
        assignment.name.elements.length === 1 &&
        !binding.dotDotDotToken &&
        (binding.propertyName ?? binding.name).getText() === "applyWorkflowPlanEvent"
    );
}

const attachedPlanLifecycle = "src/plan-store/project-lifecycle.ts";

function isPrivateReviewHandoffImport(file: string, specifier: ts.Node): boolean {
    const expected =
        file === "src/shared/attached/coordinator.ts"
            ? "applyAttachedPlanReview"
            : file === "src/cmd/load-plan/plan-review-flow.ts" ||
                file === "src/tools/plan-written.ts" ||
                file === "src/plan-store/lifecycle-review.test.ts"
              ? "applySequencePlanReviewForWorkflow"
              : undefined;
    if (!expected) return false;
    const statement = specifier.parent;
    if (!ts.isImportDeclaration(statement) || statement.importClause?.name) return false;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.length !== 1) return false;
    const [binding] = bindings.elements;
    return (binding.propertyName ?? binding.name).text === expected;
}

const liveReviewTransport = "src/plan-store/lifecycle-review.ts";
const liveReviewEvidence = "packages/plans/live-review.ts";
const retainedPlanReview = "packages/plans/retained-plan-review.ts";
const liveSessionConnection = "packages/session-runtime/live/connection.ts";
const retainedReviewWireOperations = [
    "restoreLegacyPlanReviewVersion",
    "restorePlanReviewVersion",
    "serializePlanReviewVersion",
];
const retainedReviewTestImports: Record<string, string[]> = {
    "src/plan-store/lifecycle-review.test.ts": retainedReviewWireOperations,
    "src/plan-store/sequence-review.test.ts": ["serializePlanReviewVersion"],
    "src/shared/session/session-runtime.test.ts": ["serializePlanReviewVersion"],
    "src/shared/workflow/package-lifecycle-recovery.test.ts": [
        "restorePlanReviewVersion",
        "serializePlanReviewVersion",
    ],
    [managedReviewRecoveryFixture]: ["serializePlanReviewVersion"],
};
const retainedReviewRestoreFixtures = new Set([
    "src/shared/testing/plan-package-process-driver.ts",
    "src/shared/testing/retained-sequence-process-driver.ts",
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

function isAllowedReviewImport(specifier: ts.Node, allowed: readonly string[]): boolean {
    if (isAllowedNamedImport(specifier, allowed)) return true;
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
    if (file === "src/plan-store/lifecycle-review.ts")
        allowed.push(
            "checkedVersion",
            "inReviewCheckout",
            "planReviewOperationForDisplay",
            "reviewOwner",
            "staleReview",
            "InternalProjectPlanReviewEventResult",
            "PlanReviewOperationReference",
            "ReviewDecision",
        );
    if (file === "src/plan-store/project-lifecycle.ts" || file === "src/plan-store/approval-readiness.ts")
        allowed.push("InternalProjectPlanReviewEventResult");
    if (file === projectStoreService) allowed.push("prepareSequenceReview", "snapshotSequenceReview");
    if (retainedReviewRestoreFixtures.has(file)) allowed.push("restorePlanReviewVersion");
    if (isTestCaller(file)) allowed.push("getPlanReviewOperationReference");
    allowed.push(...(retainedReviewTestImports[file] ?? []));
    return isAllowedReviewImport(specifier, allowed);
}

const liveReviewTransportTypes = new Set(["LegacyPlanReviewMetadata", "SerializedPlanReviewVersion"]);
const workspaceReviewReceiptMembers = new Set([
    "hasCommittedPlanReviewAnswer",
    "recoverPlanReviewResult",
    "recoverSubmittedPlanReview",
]);

function isLiveReviewTransportImport(file: string, target: string, specifier: ts.Node): boolean {
    if (
        target === liveReviewEvidence &&
        ["src/shared/attached/coordinator.ts", "src/shared/workflow/execution-start.ts"].includes(file)
    )
        return isAllowedNamedImport(specifier, ["readRetainedApprovalControllerEvidence"]);
    if (target === liveReviewEvidence && file === "packages/session-runtime/hosted-session.ts")
        return isAllowedNamedImport(specifier, ["PlanReviewSubmissionSource"]);
    if (target === liveReviewEvidence && file === "packages/session-runtime/interaction-broker.ts")
        return isAllowedNamedImport(specifier, [
            "PlanReviewSubmissionSource",
            "planReviewSubmissionMatchesInteraction",
        ]);
    const isWorkspaceReceipt = file === "src/ui/workspace/server/session-continuation.ts";
    const isWorkspaceReceiptFixture =
        file === managedReviewRecoveryFixture || file === "src/ui/workspace/workspace-plan-review.integration.test.ts";
    if (file !== liveSessionConnection && !isWorkspaceReceipt && !isWorkspaceReceiptFixture) return false;
    const statement = specifier.parent;
    if (!ts.isImportDeclaration(statement) || statement.importClause?.name) return false;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || !bindings.elements.length) return false;
    if (isWorkspaceReceiptFixture)
        return (
            target === liveReviewTransport &&
            bindings.elements.every((member) => {
                const name = (member.propertyName ?? member.name).text;
                return (
                    name === "getPlanReviewOperationReference" ||
                    (file === "src/ui/workspace/workspace-plan-review.integration.test.ts" &&
                        name === "recoverPlanReviewResult")
                );
            })
        );
    if (isWorkspaceReceipt)
        return (
            target === liveReviewTransport &&
            bindings.elements.every((member) =>
                workspaceReviewReceiptMembers.has((member.propertyName ?? member.name).text),
            )
        );
    return (
        target === liveReviewEvidence &&
        bindings.elements.every(
            (member) =>
                (statement.importClause?.isTypeOnly || member.isTypeOnly) &&
                liveReviewTransportTypes.has((member.propertyName ?? member.name).text),
        )
    );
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

function isWorkRecordFilesImport(file: string, specifier: ts.Node): boolean {
    const statement = specifier.parent;
    if (ts.isLiteralTypeNode(statement) && ts.isImportTypeNode(statement.parent)) {
        const { qualifier } = statement.parent;
        return !!qualifier && ts.isIdentifier(qualifier) && workRecordFileTypes.includes(qualifier.text);
    }
    if (file === workRecordProcessFixture && ts.isCallExpression(statement)) {
        // The fixture must install its filesystem mock before evaluating the driver.
        const awaited = statement.parent;
        if (statement.expression.kind !== ts.SyntaxKind.ImportKeyword || !ts.isAwaitExpression(awaited)) return false;
        const declaration = awaited.parent;
        if (!ts.isVariableDeclaration(declaration) || !ts.isObjectBindingPattern(declaration.name)) return false;
        const [binding, ...rest] = declaration.name.elements;
        return (
            !!binding &&
            rest.length === 0 &&
            !binding.dotDotDotToken &&
            ts.isIdentifier(binding.name) &&
            binding.name.text === "withWorkRecordOwner" &&
            !binding.propertyName
        );
    }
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

function importsMovedCheckoutDocumentMember(specifier: ts.Node): boolean {
    const statement = specifier.parent;
    if (ts.isLiteralTypeNode(statement) && ts.isImportTypeNode(statement.parent)) {
        const { qualifier } = statement.parent;
        return Boolean(qualifier && ts.isIdentifier(qualifier) && movedCheckoutDocumentMembers.has(qualifier.text));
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
        bindings.elements.some((member) => movedCheckoutDocumentMembers.has((member.propertyName ?? member.name).text)),
    );
}

function isManagedStateFacadeAccess(file: string, specifier: ts.Node): boolean {
    if (file === managedConnectionDriver && isAllowedNamedImport(specifier, ["managedPersonalStoreActive"]))
        return true;
    const statement = specifier.parent;
    if (!ts.isExportDeclaration(statement) || !statement.exportClause || !ts.isNamedExports(statement.exportClause))
        return false;
    const names = statement.exportClause.elements.map((entry) => (entry.propertyName ?? entry.name).text);
    if (file === managedConnectionDriver) return !names.includes("configureManagedPlanStore");
    return file === managedStoreHost && names.length === 1 && names[0] === "configureManagedPlanStore";
}

function isManagedHostImport(file: string, specifier: ts.Node): boolean {
    const allowed =
        file === remoteBootstrap
            ? ["configureManagedPlanStore"]
            : file === projectStoreService
              ? ["withManagedExecutionRecovery", "adoptManagedExecutionReplacement"]
              : undefined;
    if (!allowed) return false;
    const statement = specifier.parent;
    if (ts.isImportDeclaration(statement) && !statement.importClause?.name) {
        const bindings = statement.importClause?.namedBindings;
        return (
            !!bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((member) => allowed.includes((member.propertyName ?? member.name).text))
        );
    }
    if (
        file !== remoteBootstrap ||
        !ts.isCallExpression(statement) ||
        statement.expression.kind !== ts.SyntaxKind.ImportKeyword ||
        !ts.isAwaitExpression(statement.parent)
    )
        return false;
    const assignment = statement.parent.parent;
    if (!ts.isVariableDeclaration(assignment) || !ts.isObjectBindingPattern(assignment.name)) return false;
    const [binding] = assignment.name.elements;
    return (
        assignment.name.elements.length === 1 &&
        !binding.dotDotDotToken &&
        (binding.propertyName ?? binding.name).getText() === "configureManagedPlanStore"
    );
}

function isManagedExecutionAdoptionImport(file: string, specifier: ts.Node): boolean {
    if (PLAN_STORE_QUALIFICATIONS[file]?.modules.includes(managedExecutionAdoption)) return true;
    const statement = specifier.parent;
    if (
        file !== managedStoreHost ||
        !ts.isExportDeclaration(statement) ||
        !statement.exportClause ||
        !ts.isNamedExports(statement.exportClause)
    )
        return false;
    const names = statement.exportClause.elements.map((entry) => (entry.propertyName ?? entry.name).text);
    return names.length === 1 && names[0] === "adoptManagedExecutionReplacement";
}

function isExecutionRecoveryImport(file: string, specifier: ts.Node): boolean {
    if (PLAN_STORE_QUALIFICATIONS[file]?.modules.includes(executionRecovery)) return true;
    const statement = specifier.parent;
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        const names = statement.exportClause.elements.map((entry) => (entry.propertyName ?? entry.name).text);
        return (
            names.length === 1 &&
            ((file === managedStoreHost && names[0] === "withManagedExecutionRecovery") ||
                (file === projectPlanFiles && names[0] === "currentExecutionRecoveryObservation"))
        );
    }
    if (file !== projectPlanFiles || !ts.isImportDeclaration(statement) || statement.importClause?.name) return false;
    const bindings = statement.importClause?.namedBindings;
    return (
        !!bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length === 1 &&
        (bindings.elements[0].propertyName ?? bindings.elements[0].name).text === "currentExecutionRecoveryObservation"
    );
}

/** The existing Git repair and planning paths consume one named operation each. */
function isWorkflowSnapshotImport(file: string, target: string, specifier: ts.Node): boolean {
    if (target !== "packages/plans/retained-checkout.ts") return false;
    const statement = specifier.parent;
    if (!ts.isImportDeclaration(statement) || statement.importClause?.name) return false;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || bindings.elements.length !== 1) return false;
    const member = bindings.elements[0];
    const name = (member.propertyName ?? member.name).text;
    return (
        (file === "src/shared/workflow/execution-worktree-rescue.ts" && name === "findMissingExecutionSnapshot") ||
        ((file === "src/cmd/load-plan/plan-epic-flow.ts" ||
            file === "src/shared/workflow/epic-branch.ts" ||
            file === "src/shared/workflow/planning-target.ts" ||
            file === "src/shared/workflow/planning-worktree-inspection.test.ts") &&
            name === "TargetBranchSnapshotUnavailableError")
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
        if (target === publicSurface && importsMovedCheckoutDocumentMember(node)) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "This checkout document member moved to @runwield/plans/checkout-plan-documents.",
            });
            return;
        }
        if (
            file.startsWith("packages/plans/") &&
            (target.startsWith("src/") || /^@runwield\/workflow(?:\/|$)/.test(specifier)) &&
            [reviewDisplay, reviewSnapshots, reviewVersions, sequenceReviewDisplay, planActionObservations].includes(
                file,
            )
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
                    "capturePlanReviewInput",
                    "prepareSequenceReview",
                    "snapshotSequenceReview",
                    "validateSequenceReviewDecision",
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
                file === "src/plan-store.ts"
                    ? ["ensurePlanIdentity", "ensurePlanIdentityLocked"]
                    : file === "src/plan-store/checkout-mutations.ts" || isTestCaller(file)
                      ? ["ensurePlanIdentity"]
                      : [];
            if (
                !file.startsWith("packages/plans/") &&
                (specifier !== "@runwield/plans/checkout-plan-identity" || !isAllowedReviewImport(node, allowed))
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
            (target === "packages/plans/project-store-wire.ts" || target.startsWith("packages/plans/project-store/")) &&
            (file.startsWith("src/cmd/") || file.startsWith("src/ui/")) &&
            !isTestCaller(file)
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "CLI and UI code must use Plan operations and domain types through their owners.",
            });
        }
        if (file.startsWith("packages/plans/") && target.startsWith("src/") && !isTestCaller(file))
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
        if (file === publicSurface && lifecycleDrivers.has(target) && ts.isExportDeclaration(node.parent)) {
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
                isAllowedNamedImport(node, ["checkoutPlanAccess", "retainLocalPlanAccess", "PlanAccess"])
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
                    (target === checkoutWorkRecords && !isAllowedNamedImport(node, checkoutWorkRecordExports)))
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
        if (target === checkoutExecutionDocuments || target === checkoutImplementation) {
            const documents = target === checkoutExecutionDocuments;
            const entry = documents ? "checkout-execution-documents" : "checkout-implementation";
            const members = documents
                ? ["checkoutExecutionDocuments"]
                : ["checkoutImplementation", "CheckoutImplementationSource"];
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
            (target === workRecordBackfill || target === workRecordEligibility) &&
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
        if (file === "packages/plans/checkout-execution.ts" && target === "packages/plans/workflow-controller.ts") {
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
        }
        if (target === managedPlanScope) {
            if (!isAllowedNamedImport(node, managedPlanScopeImports[file]))
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Managed Plan selection is private to the named Plan adapters.",
                });
            return;
        }
        if (target === managedRetainedExecution) {
            const allowed =
                allowedOwnerType ||
                isAllowedNamedImport(node, managedRetainedExecutionImports[file]) ||
                (managedRetainedExecutionTypeConsumers.has(file) &&
                    isAllowedNamedTypeImport(node, ["RetainedManagedExecution"]));
            if (!allowed)
                violations.push({
                    file,
                    line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                    message: "Managed retained execution records are private to their Plan and publication owners.",
                });
            return;
        }
        if (target === managedExecutionAdoption && !isManagedExecutionAdoptionImport(file, node)) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Managed execution replacement is available only through its private host.",
            });
            return;
        }
        if (target === executionRecovery && !isExecutionRecoveryImport(file, node)) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Execution recovery evidence is available only through its private host and reader.",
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
                    file !== checkoutWorkflowAccess &&
                    file !== checkoutPublication) ||
                (!ownerMember(file) && !isTestCaller(file) && file !== "src/cmd/load-plan/plan-recovery-flow.ts") ||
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
        if (
            ((target === managedConnectionState ||
                /^@runwield\/plans\/managed-project-connection-state(?:\.[tj]s)?$/.test(specifier)) &&
                !isManagedStateFacadeAccess(file, node)) ||
            (target === managedStoreHost && !isManagedHostImport(file, node)) ||
            (target === remoteBootstrap && !remoteBootstrapCallers.has(file))
        ) {
            violations.push({
                file,
                line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
                message: "Only the managed SSH bootstrap configures the Plan store connection.",
            });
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
            target !== publicSurface &&
            target !== projectStoreSurface &&
            !(target === workRecordIndex && specifier === "@runwield/plans/work-record-index") &&
            target !== publicationCopiesSurface &&
            target !== workflowObservations &&
            target !== publishedSources &&
            target !== pureSurface &&
            target !== transitionRecovery &&
            !(target === managedStoreHost && isManagedHostImport(file, node)) &&
            ownerMember(target) &&
            !(target === projectStoreBinding && isAllowedNamedImport(node, projectBindingImports[file])) &&
            !isWorkflowSnapshotImport(file, target, node) &&
            !(
                target === attachedPlanLifecycle &&
                (isPrivateReviewHandoffImport(file, node) || isWorkflowLifecycleImport(file, node))
            ) &&
            !(
                (target === liveReviewTransport || target === liveReviewEvidence) &&
                isLiveReviewTransportImport(file, target, node)
            ) &&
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
                if (ownerMember(target) || /^(?:node:)?(?:fs|child_process|process)(?:\/|$)/.test(specifier))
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
        file.startsWith("src/plan-store/testing/") ||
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
        if ((!file.startsWith("src/") && !file.startsWith("packages/")) || !/\.(?:[cm]?[jt]sx?|astro)$/.test(file))
            continue;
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
