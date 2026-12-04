/** Exact private qualifications. No test suffix or directory grants access to persistence.
 * New private imports require a reviewed entry; consumer actions must use the public owner.
 */
export const PLAN_STORE_QUALIFICATIONS: Readonly<Record<string, { reason: string; modules: readonly string[] }>> = {
    "packages/plans/testing/work-record-index.ts": {
        reason: "Inspect the actual derived collection, without search bootstrap, in isolated Work Record tests.",
        modules: ["packages/plans/work-records/index-storage.ts"],
    },
    "packages/plans/testing/retained-executions.ts": {
        reason: "Stage and verify older managed attempts with the real owner and receipt in isolated qualification.",
        modules: ["packages/plans/managed-retained-execution-location.ts", "packages/plans/operation-receipts.ts"],
    },
    "src/plan-store/plan-question-approval.test.ts": {
        reason: "Check the review writer's settlement of answers in the original Plan document.",
        modules: ["src/plan-store/review.ts"],
    },
    "src/plan-store/plan-review-actions.test.ts": {
        reason: "Qualify individual review transactions against stale and retained checkout evidence.",
        modules: ["src/plan-store/review.ts"],
    },
    "src/plan-store/sequence-review.test.ts": {
        reason: "Exercise the owner transaction at Sequence approval, handoff, and interruption boundaries.",
        modules: ["src/plan-store/lifecycle-review.ts", "src/plan-store/sequence-review.ts"],
    },
    "src/shared/testing/retained-sequence-process-driver.ts": {
        reason: "Interrupt real retained Sequence file and receipt writes in a subprocess.",
        modules: [
            "packages/plans/live-review.ts",
            "src/plan-store/lifecycle-review.ts",
            "src/plan-store/sequence-review.ts",
        ],
    },
    "src/plan-store/lifecycle-review.test.ts": {
        reason: "Qualify current and older Session wire snapshots through the socket reader and the Plan lifecycle.",
        modules: ["src/plan-store/lifecycle-review.ts"],
    },
    "packages/plans/artifact-files.test.ts": {
        reason: "Verify archive and restore roll back earlier artifact moves after a destination collision.",
        modules: ["packages/plans/artifact-files.ts"],
    },
    "packages/plans/collaboration-lock.test.ts": {
        reason: "Check denial when collaboration metadata is incomplete and verify error redaction.",
        modules: ["packages/plans/collaboration-lock.ts"],
    },
    "packages/plans/collaboration-operation-receipts.test.ts": {
        reason: "Verifies private collaboration receipt compatibility and current owner writes.",
        modules: ["packages/plans/collaboration-operation-receipts.ts", "packages/plans/operation-receipts.ts"],
    },
    "packages/plans/execution-recovery.test.ts": {
        reason: "Verify scoped host recovery and replacement adoption against persisted attempt and checklist evidence.",
        modules: [
            "packages/plans/execution-recovery.ts",
            "packages/plans/managed-execution-adoption.ts",
            "packages/plans/package-storage.ts",
        ],
    },
    "packages/plans/operation-receipts.test.ts": {
        reason: "Verify durable review result bytes, registration recovery, compact replay, and legacy Sequence approval.",
        modules: ["packages/plans/operation-receipts.ts"],
    },
    "packages/plans/publication-files.test.ts": {
        reason: "Verify delivery copy materialization rejects checkout escapes and preserves files outside the checkout.",
        modules: ["packages/plans/publication-files.ts"],
    },
    "packages/plans/retained-checkout.test.ts": {
        reason: "Verify retained checkout identity and async scope independently of the application.",
        modules: ["packages/plans/retained-checkout.ts"],
    },
    "packages/plans/share-attempt-journal.test.ts": {
        reason: "Verify legacy share attempt recovery, receipt matching, and the locked callback lifetime.",
        modules: ["packages/plans/share-attempt-journal.ts"],
    },
    "src/cmd/plans/collaboration-commands.integration.test.ts": {
        reason: "Arrange remote-canonical Plan state before exercising public collaboration commands.",
        modules: ["packages/plans/collaboration-lock.ts"],
    },
    "src/cmd/load-plan/missing-directory-recovery.integration.test.ts": {
        reason: "Compare exact imported package bytes before/after public missing-checkout recovery, including deliberately replaced registry identity.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/cmd/plans/doctor.test.ts": {
        reason: "Arrange a real transition interrupted after its registry effect; assert public doctor reconciles the journal without changing the attempt.",
        modules: ["src/plan-store/transitions.ts"],
    },
    "src/plan-package-concurrency.test.ts": {
        reason: "Qualify catalog consistency and cross-process package generations under real native locks.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/plan-package-import-evidence.test.ts": {
        reason: "Qualify retained import provenance, identity/name changes and historical controller evidence.",
        modules: [
            "src/plan-store/import-packages.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/retained-checkout.ts",
        ],
    },
    "src/plan-package-import-recovery.test.ts": {
        reason: "Interrupt and recover staged import batches; inspect immutable sources and partially published members.",
        modules: ["src/plan-store/import-packages.ts", "packages/plans/package-storage.ts"],
    },
    "src/plan-package-import.test.ts": {
        reason: "Qualify the private durable batch importer across source formats, names and relationships.",
        modules: ["src/plan-store/import-packages.ts", "packages/plans/package-storage.ts"],
    },
    "src/plan-package-recovery.test.ts": {
        reason: "Poison package metadata/intents and verify private recovery refuses unsafe or inconsistent state.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/plan-package-snapshots.test.ts": {
        reason: "Qualify complete immutable input capture, driver errors and crash recovery independently of workflow presentation.",
        modules: ["packages/plans/package-storage.ts", "packages/plans/file-snapshots.ts"],
    },
    "src/plan-package-store.test.ts": {
        reason: "Qualify low-level durable package create/CAS/rename/archive/resource semantics.",
        modules: ["src/plan-store.ts", "packages/plans/package-storage.ts"],
    },
    "src/plan-store-archive-preparation.test.ts": {
        reason: "Qualify owner-private archived metadata and retained source preparation.",
        modules: ["src/plan-store.ts"],
    },
    "src/plan-store-locks.test.ts": {
        reason: "Qualify real catalog and Plan lock contention, stale holders and reentrancy.",
        modules: ["packages/plans/checkout-locks.ts", "src/plan-store.ts"],
    },
    "src/plan-store-passive-reads.test.ts": {
        reason: "Qualify private controller diagnostics and retained reads without preparation or filesystem mutation.",
        modules: ["packages/plans/checkout-plan-read.ts", "packages/plans/workflow-controller.ts"],
    },
    "src/plan-store/artifacts.test.ts": {
        reason: "Verify archived and restored retained checkout artifacts at the filesystem driver.",
        modules: ["packages/plans/artifact-files.ts"],
    },
    "src/plan-store/operations.test.ts": {
        reason: "Verify live-owner review contention and inspect its real transition journal.",
        modules: [
            "packages/plans/transition-journal.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/transitions.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/plan-store/project-work-records.test.ts": {
        reason: "Arrange an ambient canonical owner while the explicit retained reader selects checkout Work Records.",
        modules: ["packages/plans/project-workflow-scope.ts"],
    },
    "src/plan-store/publication-policy.test.ts": {
        reason: "Arrange and inspect immutable historical seals before exercising real authenticated Plan publication.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/plan-store/remote-operations.test.ts": {
        reason: "Seed legacy owner receipts, retained publication and shared Plans, then verify replay against owner evidence.",
        modules: [
            "packages/plans/collaboration-lock.ts",
            "packages/plans/operation-receipts.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/retention.ts",
        ],
    },
    "src/plan-store/retained-review-receipts.test.ts": {
        reason: "Prove retained review recovery resumes committed writes and preserves outside edits.",
        modules: ["packages/plans/operation-receipts.ts", "src/plan-store/review.ts"],
    },
    "src/plan-store/testing/review-contention.ts": {
        reason: "Exercise the native review transition from another process while the Plan owner holds the lock.",
        modules: [
            "packages/plans/transition-journal.ts",
            "src/plan-store/transitions.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/plan-store.test.ts": {
        reason: "Legacy owner unit qualification for parsing, journaled writes, identity, locks and archive persistence.",
        modules: [
            "packages/plans/checkout-locks.ts",
            "packages/plans/collaboration-lock.ts",
            "src/plan-store.ts",
            "packages/plans/workflow-controller.ts",
        ],
    },
    "src/shared/attached/document-host-fixture.ts": {
        reason: "Separate-process MCP fixture admits a known real package and checks durable host-read evidence.",
        modules: ["packages/plans/package-storage.ts", "src/plan-store/workflows.ts"],
    },
    "src/shared/attached/execution-consent.test.ts": {
        reason: "Inject an applying execution journal after a real consent/start operation to qualify lost-write reconciliation.",
        modules: ["packages/plans/project-workflow-scope.ts"],
    },
    "src/shared/local-home-store.integration.test.ts": {
        reason: "Only archived metadata helper is private; author/import/archive/restore journeys exercise public commands.",
        modules: ["src/plan-store.ts"],
    },
    "src/shared/project-runtime-read-denial.test.ts": {
        reason: "Select the retained checkout owner in subprocesses that qualify passive reads under write denial and lock contention.",
        modules: ["packages/plans/checkout-locks.ts", "packages/plans/retained-checkout.ts"],
    },
    "src/shared/testing/plan-controller-fixture.ts": {
        reason: "Arrange historical controller facts separately from prose for canonical versus retained fixture states.",
        modules: ["src/plan-store/access.ts"],
    },
    "src/shared/testing/plan-package-fixture.ts": {
        reason: "Create and inspect real durable package fixture generations; no replacement store or injected writes.",
        modules: ["packages/plans/live-review.ts", "packages/plans/package-storage.ts"],
    },
    "src/shared/testing/plan-package-process-driver.ts": {
        reason: "Cross-process owner qualification for package contention, crash points, input capture and recovery.",
        modules: [
            "src/plan-store/lifecycle-review.ts",
            "src/plan-store/project-lifecycle.ts",

            "packages/plans/lifecycle-metadata.ts",
            "src/plan-store/import-packages.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "packages/plans/testing/retained-review.ts": {
        reason: "Provide raw retained review inputs to the existing checkout and managed review fixtures.",
        modules: ["packages/plans/review-snapshots.ts", "packages/plans/sequence-review-display.ts"],
    },
    "src/shared/testing/plan-query-fixture.ts": {
        reason: "Observe historical checkout query behavior in retained and managed Plan qualification.",
        modules: [
            "src/plan-store/checkout-mutations.ts",
            "src/plan-store/archiving.ts",
            "src/plan-store/review.ts",
            "src/plan-store/sequence-review.ts",
            "src/plan-store/project-lifecycle.ts",
        ],
    },
    "src/shared/testing/plan-state-fixture.ts": {
        reason: "Arrange historical/interrupted states and observe controllers/journals for consumer tests; never production API.",
        modules: [
            "packages/plans/checkout-plan-read.ts",
            "packages/plans/checkout-locks.ts",
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/transition-journal.ts",
            "src/plan-store.ts",
            "packages/plans/workflow-controller.ts",
            "src/plan-store/events.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/transitions.ts",
            "src/plan-store/workflows.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "src/shared/testing/retained-plan-fixture.ts": {
        reason: "Explicitly select an existing legacy owner for retained-source qualification; public cutover is tested separately.",
        modules: ["packages/plans/retained-checkout.ts"],
    },
    "src/shared/workflow/controller-registry.integration.test.ts": {
        reason: "Owner qualification for controller/registry authority, interrupted migration and execution document binding.",
        modules: ["src/plan-store.ts", "packages/plans/workflow-controller.ts", "src/plan-store/transitions.ts"],
    },
    "src/shared/workflow/epic-branch-planning.integration.test.ts": {
        reason: "Arrange a shared child Plan to verify planning honors the owner's write lock.",
        modules: ["packages/plans/collaboration-lock.ts"],
    },
    "src/shared/workflow/epic-review-context.test.ts": {
        reason: "Direct unit tests of private Integration Notes formatting; context reads and persistence use public operations.",
        modules: ["src/plan-store/epic-context.ts"],
    },
    "src/shared/workflow/package-authoring.integration.test.ts": {
        reason: "Interrupt owner authoring batches and inspect generation recovery and manifest completeness.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/shared/workflow/package-execution.integration.test.ts": {
        reason: "Owner execution qualification inspects frozen documents and arranges stale definitions for dispatch refusal.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/shared/workflow/package-generated-artifact.test.ts": {
        reason: "Owner generated-artifact qualification inspects immutable input and generated QA recovery without source fallback.",
        modules: [
            "packages/plans/artifact-files.ts",
            "packages/plans/lifecycle-metadata.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/shared/workflow/package-lifecycle-recovery.test.ts": {
        reason: "Poison/recover lifecycle journals and qualify the private retained-source continuation boundary.",
        modules: [
            "packages/plans/operation-receipts.ts",
            "src/plan-store/lifecycle-review.ts",
            "src/plan-store/project-lifecycle.ts",

            "src/plan-store/import-packages.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/retained-checkout.ts",
            "src/plan-store/workflows.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "src/shared/workflow/package-lifecycle.integration.test.ts": {
        reason: "Owner lifecycle qualification for immutable review/readiness input, rename and execution artifact invariants.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/shared/workflow/package-project.integration.test.ts": {
        reason: "Owner admission qualification for nested Project/Plan scopes and identity isolation.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "src/shared/workflow/package-publication-copies.test.ts": {
        reason: "Owner copy qualification inspects retained manifests and deliberately changes copy ownership/bytes.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/shared/workflow/package-publication-refusal.test.ts": {
        reason: "Arrange conflicting package ownership/candidate metadata and assert publication refusal without losing proof.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/shared/workflow/package-publication-validation-recovery.test.ts": {
        reason: "Inspect durable package publication proof across failed validation and recovery.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/shared/workflow/package-publication.integration.test.ts": {
        reason: "Owner publication qualification inspects exact package receipts through real Git effects and resume.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/shared/workflow/package-session-validation.test.ts": {
        reason: "Owner/Session composition qualification carries a recorded immutable package input through validation.",
        modules: ["packages/plans/lifecycle-metadata.ts", "src/plan-store/workflows.ts"],
    },
    "src/shared/workflow/package-work-record-delivery.integration.test.ts": {
        reason: "Inspect sealed package evidence across real delivery and Recorder handoff.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/shared/workflow/package-work-record-recovery.test.ts": {
        reason: "Inspect durable publication manifests across interrupted Work Record copy/recording recovery.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/shared/workflow/plan-document-authority.integration.test.ts": {
        reason: "Arrange a shared Plan and verify a pull updates only the matching document revision.",
        modules: ["packages/plans/collaboration-lock.ts"],
    },
    "src/shared/workflow/plan-lifecycle.test.ts": {
        reason: "Exercise the owner event writer, including its checkpoint and lock errors for retained Plans.",
        modules: ["packages/plans/collaboration-lock.ts", "src/plan-store/events.ts"],
    },
    "src/shared/workflow/state-transition.test.ts": {
        reason: "Owner unit qualification for transition lock sets, revisions, compensation and interrupted effects.",
        modules: [
            "packages/plans/checkout-locks.ts",
            "packages/plans/transition-journal.ts",
            "src/plan-store.ts",
            "src/plan-store/transitions.ts",
        ],
    },
    "src/shared/workflow/testing/package-publication-boundaries.ts": {
        reason: "Publication fault-process fixture reads exact immutable manifests at retained crash boundaries.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/shared/workflow/testing/package-publication-fixture.ts": {
        reason: "Real Git/package publication fixture creates approved attempts and captures process continuation state.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "src/shared/workflow/testing/package-recording-process.ts": {
        reason: "Restart-process fixture resumes a recorded admission and observes real Recorder settlement.",
        modules: [
            "packages/plans/package-storage.ts",
            "packages/plans/project-workflow-scope.ts",
            "src/plan-store/workflows.ts",
        ],
    },
    "src/shared/workflow/testing/package-recording-resume-scenario.ts": {
        reason: "Inspect durable publication manifests across interrupted Work Record recording and settlement recovery.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "src/shared/workflow/testing/package-source-process.ts": {
        reason: "Restart-process fixture reads sealed delivery sources and resumes failed Recorder work.",
        modules: [
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "src/shared/workflow/testing/publication-process-driver.ts": {
        reason: "Cross-process publication crash driver binds real package admission and native Plan lock evidence.",
        modules: [
            "packages/plans/package-storage.ts",
            "src/plan-store/workflows.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "src/shared/workflow/testing/validation-host-fixture.ts": {
        reason: "Real validation fixture observes private controller/package evidence around external host turns.",
        modules: ["packages/plans/lifecycle-metadata.ts", "src/plan-store/workflows.ts"],
    },
    "src/shared/workflow/validation-test-helpers.ts": {
        reason: "Arrange real executed Plans and historical checkpoints for validation qualification; no fake Plan store.",
        modules: ["src/plan-store.ts"],
    },
    "src/shared/workflow/workflow-transition-attribution.test.ts": {
        reason: "Owner unit qualification proves each named semantic transition attributes journal writes to its operation.",
        modules: ["src/plan-store/review.ts", "src/plan-store/transitions.ts"],
    },
    "src/testing/usage-export-journey-workflows.ts": {
        reason: "Golden usage fixture prepares a real lifecycle transition before the public workflow journey.",
        modules: ["src/plan-store/transitions.ts"],
    },
    "src/ui/tui/testing/published-plan-fixture.ts": {
        reason: "Golden fixture selects retained versus canonical historical delivery evidence before public presentation.",
        modules: ["packages/plans/lifecycle-metadata.ts", "src/plan-store/access.ts", "src/plan-store/workflows.ts"],
    },
    "src/ui/tui/testing/scenario-runner.ts": {
        reason: "Golden fixture seeds lifecycle states and inspects persisted metadata for terminal scenario assertions.",
        modules: ["src/plan-store.ts", "src/plan-store/access.ts", "packages/plans/package-storage.ts"],
    },
    "src/ui/workspace/package-surface-qa.ts": {
        reason: "Disposable headed-browser launcher creates real packages, stale checkout copies and malformed-package fixtures.",
        modules: ["packages/plans/package-storage.ts", "src/plan-store/workflows.ts"],
    },
};

/** Test-only targets include dependent fixtures, process and Golden qualification drivers. */
export const PLAN_TEST_SUPPORT = new Set([
    "packages/plans/testing/retained-executions.ts",
    "packages/plans/testing/work-record-index.ts",
    "src/shared/work-records/test-fixtures/package-record-process.ts",
    "src/shared/remote/composed-replay-process.ts",
    "src/shared/remote/composed-store-fixture.ts",
    "src/shared/remote/composed-store-process.ts",
    "src/shared/workflow/testing/composed-runtime-process.ts",
    "src/shared/workflow/testing/composed-session-process.ts",
    "src/shared/workflow/testing/composed-validation-process.ts",
    "src/shared/remote/managed-store-activation-fixture.ts",
    "src/shared/remote/managed-store-client.ts",
    "src/shared/remote/managed-store-non-git-client.ts",
    "src/shared/remote/managed-store-reconnect-client.ts",
    "src/cmd/load-plan/publication-cleanup-test-helpers.ts",
    "src/shared/attached/attached-test-fixture.ts",
    "src/shared/attached/delivery-recovery-test-fixture.ts",
    "src/shared/attached/delivery-test-fixture.ts",
    "src/shared/attached/document-host-fixture.ts",
    "src/shared/attached/execution-test-fixture.ts",
    "src/shared/attached/review-chat-test-fixture.ts",
    "src/shared/attached/validation-test-fixture.ts",
    "src/shared/remote/remote-runtime-effects-client.ts",
    "src/shared/remote/remote-runtime-test-client.ts",
    "src/shared/remote/remote-runtime-test-fixture.ts",
    "src/shared/remote/remote-runtime-workflows-fixture.ts",
    "src/shared/remote/remote-rollover-debug-fixture.ts",
    "src/shared/remote/verify-remote-reviews.ts",
    "src/shared/remote/verify-remote-workflows.ts",
    "src/ui/tui/testing/remote-submit-fixture.ts",
    "src/shared/testing/plan-controller-fixture.ts",
    "src/shared/testing/plan-package-fixture.ts",
    "src/shared/testing/plan-package-process-driver.ts",
    "src/shared/testing/retained-sequence-process-driver.ts",
    "src/shared/testing/plan-query-fixture.ts",
    "src/shared/testing/plan-state-fixture.ts",
    "src/shared/testing/ready-plan-fixture.ts",
    "src/shared/testing/retained-plan-fixture.ts",
    "src/shared/workflow/epic-integration-test-fixture.ts",
    "src/shared/workflow/testing/controller-process-reader.ts",
    "src/shared/workflow/testing/package-publication-boundaries.ts",
    "src/shared/workflow/testing/package-publication-fixture.ts",
    "src/shared/workflow/testing/package-publication-process.ts",
    "src/shared/workflow/testing/package-recording-fixture.ts",
    "src/shared/workflow/testing/package-recording-process.ts",
    "src/shared/workflow/testing/package-recording-resume-scenario.ts",
    "src/shared/workflow/testing/package-source-process.ts",
    "src/shared/workflow/testing/plan-document-writer.ts",
    "src/shared/workflow/testing/publication-outcome-fixture.ts",
    "src/shared/workflow/testing/publication-outcome-process-driver.ts",
    "src/shared/workflow/testing/publication-process-driver.ts",
    "src/shared/workflow/testing/validation-host-fixture.ts",
    "src/shared/workflow/validation-test-helpers.ts",
    "src/testing/usage-export-journey-workflows.ts",
    "src/testing/validation-session-script.ts",
    "src/ui/tui/golden-scenarios/catalog.ts",
    "src/ui/tui/golden-scenarios/concurrent-workflow.ts",
    "src/ui/tui/golden-scenarios/initial-scenarios.ts",
    "src/ui/tui/golden-scenarios/load-plan-epic-workflow.ts",
    "src/ui/tui/golden-scenarios/load-plan-workflow.ts",
    "src/ui/tui/golden-scenarios/planned-change-workflow.ts",
    "src/ui/tui/golden-scenarios/presentation-and-terminal.ts",
    "src/ui/tui/golden-scenarios/project-routing-workflow.ts",
    "src/ui/tui/golden-scenarios/project-workflow.ts",
    "src/ui/tui/golden-scenarios/role-journeys.ts",
    "src/ui/tui/golden-scenarios/session-resume-workflow.ts",
    "src/ui/tui/golden-scenarios/slash-command-test-runner.ts",
    "src/ui/tui/golden-scenarios/slash-command-tree-auth.ts",
    "src/ui/tui/golden-scenarios/slash-command-tree-configuration.ts",
    "src/ui/tui/golden-scenarios/slash-command-tree-lifecycle.ts",
    "src/ui/tui/golden-scenarios/slash-command-tree-session.ts",
    "src/ui/tui/golden-scenarios/slash-command-tree-terminal.ts",
    "src/ui/tui/golden-scenarios/slash-command-tree-utility.ts",
    "src/ui/tui/golden-scenarios/validation-command-persistence.ts",
    "src/ui/tui/golden-scenarios/validation-workflow-test-runner.ts",
    "src/ui/tui/golden-scenarios/validation-workflow-tree-human-review.ts",
    "src/ui/tui/golden-scenarios/validation-workflow-tree-lifecycle.ts",
    "src/ui/tui/golden-scenarios/validation-workflow-tree-mechanical.ts",
    "src/ui/tui/golden-scenarios/validation-workflow-tree-semantic.ts",
    "src/ui/tui/golden-scenarios/validation-workflow-tree.ts",
    "src/ui/tui/testing/child-protocol.ts",
    "src/ui/tui/testing/coverage-matrix.ts",
    "src/ui/tui/testing/mod.ts",
    "src/ui/tui/testing/portfolio-assertions.ts",
    "src/ui/tui/testing/published-plan-fixture.ts",
    "src/ui/tui/testing/scenario-runner.ts",
    "src/ui/tui/testing/shared-environment-child.ts",
    "src/ui/workspace/package-surface-qa.ts",
    "src/ui/workspace/testing/managed-review-recovery-process.ts",
]);
