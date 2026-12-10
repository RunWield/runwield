/** Exact private qualifications. No test suffix or directory grants access to persistence.
 * New private imports require a reviewed entry; consumer actions must use the public owner.
 */
export const PLAN_STORE_QUALIFICATIONS: Readonly<Record<string, { reason: string; modules: readonly string[] }>> = {
    "test-support/integration/plans/collaboration/secrets.test.ts": {
        reason: "Arrange or inspect the real saved Plan evidence used by this fixture.",
        modules: ["packages/plans/collaboration/secrets.ts"],
    },
    "scripts/workspace-memory-fixture.ts": {
        reason: "Arrange or inspect the real saved Plan evidence used by this fixture.",
        modules: ["packages/plans/testing/checkout-plan-mutations.ts"],
    },
    "packages/plans/testing/plan-import.ts": {
        reason: "Exercise the selected local package import without repeating host admission.",
        modules: ["packages/plans/import-packages.ts"],
    },
    "packages/plans/testing/checkout-plan-mutations.ts": {
        reason: "Seed legacy checkout and canonical Plan fixtures through the Plans persistence drivers.",
        modules: ["packages/plans/checkout-plan-read.ts", "packages/plans/checkout-plan-mutations.ts"],
    },
    "packages/plans/testing/work-record-index.ts": {
        reason: "Inspect the actual derived collection, without search bootstrap, in isolated Work Record tests.",
        modules: ["packages/plans/work-records/index-storage.ts"],
    },
    "test-support/integration/plans/sequence-review-cold-recovery.test.ts": {
        reason: "Temporarily damage existing operation evidence when qualifying a fresh native review.",
        modules: ["packages/plans/operation-receipts.ts"],
    },
    "test-support/integration/plans/sequence-review-handoff.test.ts": {
        reason: "Observe the exact durable Sequence receipt when the real Session consumer receives its handoff.",
        modules: ["packages/plans/operation-receipts.ts"],
    },
    "test-support/integration/plans/sequence-review-persistence.test.ts": {
        reason: "Compare restored receipt digests with the saved bytes after a physical interruption.",
        modules: ["packages/plans/operation-receipts.ts"],
    },
    "test-support/integration/plans/sequence-review-receipts.test.ts": {
        reason: "Change saved decision fields under an unchanged receipt to qualify exact replay.",
        modules: ["packages/plans/operation-receipts.ts"],
    },
    "test-support/integration/plans/sequence-review-start.test.ts": {
        reason: "Observe that a passive approval read creates no durable input or receipt evidence.",
        modules: ["packages/plans/operation-receipts.ts"],
    },
    "test-support/integration/plans/testing/retained-sequence-process-driver.ts": {
        reason: "Interrupt real retained Sequence file and receipt writes in a subprocess.",
        modules: ["packages/plans/live-review.ts"],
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
        reason: "Arrange original journal and receipt bytes to qualify local recovery against real Git evidence.",
        modules: [
            "packages/plans/operation-receipts.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/transition-journal.ts",
        ],
    },
    "packages/plans/operation-receipts.test.ts": {
        reason: "Verify durable review result bytes, registration recovery, compact replay, and legacy Sequence approval.",
        modules: ["packages/plans/operation-receipts.ts", "packages/plans/package-storage.ts"],
    },
    "packages/plans/publication-files.test.ts": {
        reason: "Verify delivery copy materialization rejects checkout escapes and preserves files outside the checkout.",
        modules: ["packages/plans/publication-files.ts"],
    },
    "packages/plans/retained-checkout.test.ts": {
        reason: "Verify retained checkout identity, async scope, and checked controller projection versus raw Git evidence.",
        modules: [
            "packages/plans/execution-git-snapshot.ts",
            "packages/plans/retained-checkout.ts",
            "packages/plans/workflow-controller.ts",
        ],
    },
    "packages/plans/retention/selection.test.ts": {
        reason: "Verify original archive discovery and safe deletion inside a disposable retained checkout.",
        modules: ["packages/plans/retained-checkout.ts"],
    },
    "packages/plans/share-attempt-journal.test.ts": {
        reason: "Verify legacy share attempt recovery, receipt matching, and the locked callback lifetime.",
        modules: ["packages/plans/share-attempt-journal.ts"],
    },
    "apps/cli/cmd/plans/collaboration-commands.integration.test.ts": {
        reason: "Arrange remote-canonical Plan state before exercising public collaboration commands.",
        modules: [
            "packages/plans/collaboration/secrets.ts",
            "packages/plans/testing/checkout-plan-mutations.ts",
            "packages/plans/collaboration-lock.ts",
        ],
    },
    "apps/cli/cmd/load-plan/missing-directory-recovery.integration.test.ts": {
        reason: "Compare exact imported package bytes before/after public missing-checkout recovery, including deliberately replaced registry identity.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "apps/cli/cmd/plans/doctor.test.ts": {
        reason: "Arrange a real transition interrupted after its registry effect; assert public doctor reconciles the journal without changing the attempt.",
        modules: ["packages/plans/testing/checkout-transitions.ts"],
    },
    "test-support/integration/plans/plan-package-concurrency.test.ts": {
        reason: "Qualify catalog consistency and cross-process package generations under real native locks.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/plans/plan-package-import-evidence.test.ts": {
        reason: "Qualify retained import provenance, identity/name changes and historical controller evidence.",
        modules: [
            "packages/plans/testing/plan-import.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/retained-checkout.ts",
        ],
    },
    "test-support/integration/plans/plan-package-import-recovery.test.ts": {
        reason: "Interrupt and recover staged import batches; inspect immutable sources and partially published members.",
        modules: ["packages/plans/testing/plan-import.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/plans/plan-package-import.test.ts": {
        reason: "Qualify the private durable batch importer across source formats, names and relationships.",
        modules: ["packages/plans/testing/plan-import.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/plans/plan-package-recovery.test.ts": {
        reason: "Poison package metadata/intents and verify private recovery refuses unsafe or inconsistent state.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/plans/plan-package-snapshots.test.ts": {
        reason: "Qualify complete immutable input capture, driver errors and crash recovery independently of workflow presentation.",
        modules: ["packages/plans/package-storage.ts", "packages/plans/file-snapshots.ts"],
    },
    "test-support/integration/plans/plan-package-store.test.ts": {
        reason: "Qualify low-level durable package create/CAS/rename/archive/resource semantics.",
        modules: [
            "packages/plans/testing/checkout-plan-mutations.ts",
            "packages/plans/checkout-plan-mutations.ts",
            "packages/plans/package-storage.ts",
        ],
    },
    "test-support/integration/plans/plan-store-archive-preparation.test.ts": {
        reason: "Qualify owner-private archived metadata and retained source preparation.",
        modules: ["packages/plans/checkout-plan-mutations.ts"],
    },
    "test-support/integration/plans/plan-store-locks.test.ts": {
        reason: "Qualify real catalog and Plan lock contention, stale holders and reentrancy.",
        modules: ["packages/plans/checkout-lock-access.ts", "packages/plans/checkout-plan-mutations.ts"],
    },
    "test-support/integration/plans/plan-store-passive-reads.test.ts": {
        reason: "Qualify private controller diagnostics and retained reads without preparation or filesystem mutation.",
        modules: ["packages/plans/checkout-plan-read.ts", "packages/plans/workflow-controller-access.ts"],
    },
    "test-support/integration/plans/artifacts.test.ts": {
        reason: "Verify archived and restored retained checkout artifacts at the filesystem driver.",
        modules: ["packages/plans/artifact-files.ts"],
    },
    "test-support/integration/plans/operations.test.ts": {
        reason: "Verify live-owner review contention and inspect its real transition journal.",
        modules: ["packages/plans/testing/checkout-transitions.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/plans/project-work-records.test.ts": {
        reason: "Arrange an ambient canonical owner while the explicit retained reader selects checkout Work Records.",
        modules: ["packages/plans/project-workflow-scope.ts"],
    },
    "test-support/integration/plans/publication-policy.test.ts": {
        reason: "Arrange and inspect immutable historical seals before exercising real authenticated Plan publication.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/plans/retained-review-receipts.test.ts": {
        reason: "Prove retained review recovery resumes committed writes and preserves outside edits.",
        modules: ["packages/plans/operation-receipts.ts"],
    },
    "test-support/integration/plans/testing/review-contention.ts": {
        reason: "Exercise the native review transition from another process while the Plan owner holds the lock.",
        modules: ["packages/plans/testing/checkout-transitions.ts"],
    },
    "test-support/integration/plans/plan-store.test.ts": {
        reason: "Legacy owner unit qualification for parsing, journaled writes, identity, locks and archive persistence.",
        modules: [
            "packages/plans/testing/checkout-plan-mutations.ts",
            "packages/plans/checkout-lock-access.ts",
            "packages/plans/collaboration-lock.ts",
            "packages/plans/checkout-plan-mutations.ts",
            "packages/plans/workflow-controller-access.ts",
        ],
    },
    "apps/cli/cmd/attached/document-host-fixture.ts": {
        reason: "Separate-process MCP fixture admits a known real package and checks durable host-read evidence.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "apps/cli/cmd/attached/execution-consent.test.ts": {
        reason: "Inject an applying execution journal after a real consent/start operation to qualify lost-write reconciliation.",
        modules: ["packages/plans/project-workflow-scope.ts"],
    },
    "test-support/integration/plans/local-home-store.integration.test.ts": {
        reason: "Only archived metadata helper is private; author/import/archive/restore journeys exercise public commands.",
        modules: ["packages/plans/collaboration/secrets.ts", "packages/plans/checkout-plan-mutations.ts"],
    },
    "test-support/integration/project-runtime/project-runtime-read-denial.test.ts": {
        reason: "Select the retained checkout owner in subprocesses that qualify passive reads under write denial and lock contention.",
        modules: ["packages/plans/checkout-lock-access.ts", "packages/plans/retained-checkout.ts"],
    },
    "test-support/integration/plans/testing/plan-controller-fixture.ts": {
        reason: "Arrange historical controller facts separately from prose for canonical versus retained fixture states.",
        modules: ["packages/plans/checkout-plan-import.ts"],
    },
    "test-support/integration/plans/testing/plan-package-fixture.ts": {
        reason: "Create and inspect real durable package fixture generations; no replacement store or injected writes.",
        modules: ["packages/plans/live-review.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/plans/testing/plan-package-process-driver.ts": {
        reason: "Cross-process owner qualification for package contention, crash points, input capture and recovery.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/testing/plan-import.ts",
            "packages/plans/package-storage.ts",
        ],
    },
    "packages/plans/testing/retained-review.ts": {
        reason: "Arrange raw retained review inputs and authority read failures for Plan and host integration fixtures.",
        modules: [
            "packages/plans/operation-receipts.ts",
            "packages/plans/review-snapshots.ts",
            "packages/plans/sequence-review-display.ts",
            "packages/plans/individual-review.ts",
            "packages/plans/sequence-review.ts",
        ],
    },
    "test-support/integration/plans/testing/plan-state-fixture.ts": {
        reason: "Arrange historical/interrupted states and observe controllers/journals for consumer tests; never production API.",
        modules: [
            "packages/plans/testing/checkout-plan-mutations.ts",
            "packages/plans/checkout-plan-read.ts",
            "packages/plans/checkout-lock-access.ts",
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/testing/checkout-transitions.ts",
            "packages/plans/checkout-plan-mutations.ts",
            "packages/plans/workflow-controller-access.ts",
            "packages/plans/checkout-lifecycle-events.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/project-plan-files.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "test-support/integration/plans/testing/retained-plan-fixture.ts": {
        reason: "Explicitly select an existing legacy owner for retained-source qualification; public cutover is tested separately.",
        modules: ["packages/plans/retained-checkout.ts"],
    },
    "test-support/integration/workflow/controller-registry.integration.test.ts": {
        reason: "Owner qualification for controller/registry authority, interrupted migration and execution document binding.",
        modules: [
            "packages/plans/checkout-plan-mutations.ts",
            "packages/plans/workflow-controller-access.ts",
            "packages/plans/testing/checkout-transitions.ts",
        ],
    },
    "test-support/integration/workflow/epic-branch-planning.integration.test.ts": {
        reason: "Arrange a shared child Plan to verify planning honors the owner's write lock.",
        modules: ["packages/plans/testing/checkout-plan-mutations.ts", "packages/plans/collaboration-lock.ts"],
    },
    "test-support/integration/workflow/epic-review-context.test.ts": {
        reason: "Direct unit tests of private Integration Notes formatting; context reads and persistence use public operations.",
        modules: ["packages/plans/epic-review-context.ts"],
    },
    "test-support/integration/workflow/package-authoring.integration.test.ts": {
        reason: "Interrupt owner authoring batches and inspect generation recovery and manifest completeness.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-execution.integration.test.ts": {
        reason: "Owner execution qualification inspects frozen documents and arranges stale definitions for dispatch refusal.",
        modules: ["packages/plans/lifecycle-metadata.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-generated-artifact.test.ts": {
        reason: "Owner generated-artifact qualification inspects immutable input and generated QA recovery without source fallback.",
        modules: ["packages/plans/artifact-files.ts", "packages/plans/lifecycle-metadata.ts"],
    },
    "test-support/integration/workflow/package-lifecycle-recovery.test.ts": {
        reason: "Poison/recover lifecycle journals and qualify the private retained-source continuation boundary.",
        modules: [
            "packages/plans/operation-receipts.ts",
            "packages/plans/testing/plan-import.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/retained-checkout.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "test-support/integration/workflow/package-lifecycle.integration.test.ts": {
        reason: "Owner lifecycle qualification for immutable review/readiness input, rename and execution artifact invariants.",
        modules: ["packages/plans/lifecycle-metadata.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-project.integration.test.ts": {
        reason: "Owner admission qualification for nested Project/Plan scopes and identity isolation.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "test-support/integration/workflow/package-publication-copies.test.ts": {
        reason: "Owner copy qualification inspects retained manifests and deliberately changes copy ownership/bytes.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-publication-refusal.test.ts": {
        reason: "Arrange conflicting package ownership/candidate metadata and assert publication refusal without losing proof.",
        modules: ["packages/plans/lifecycle-metadata.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-publication-validation-recovery.test.ts": {
        reason: "Inspect durable package publication proof across failed validation and recovery.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-publication.integration.test.ts": {
        reason: "Owner publication qualification inspects exact package receipts through real Git effects and resume.",
        modules: ["packages/plans/lifecycle-metadata.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-session-validation.test.ts": {
        reason: "Owner/Session composition qualification carries a recorded immutable package input through validation.",
        modules: ["packages/plans/lifecycle-metadata.ts"],
    },
    "test-support/integration/workflow/package-work-record-delivery.integration.test.ts": {
        reason: "Inspect sealed package evidence across real delivery and Recorder handoff.",
        modules: ["packages/plans/lifecycle-metadata.ts", "packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/package-work-record-recovery.test.ts": {
        reason: "Inspect durable publication manifests across interrupted Work Record copy/recording recovery.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/plan-document-authority.integration.test.ts": {
        reason: "Arrange a shared Plan and verify a pull updates only the matching document revision.",
        modules: ["packages/plans/testing/checkout-plan-mutations.ts", "packages/plans/collaboration-lock.ts"],
    },
    "test-support/integration/workflow/plan-lifecycle.test.ts": {
        reason: "Arrange a retained collaboration lock and verify the public lifecycle reports the refusal.",
        modules: ["packages/plans/collaboration-lock.ts"],
    },
    "test-support/integration/workflow/state-transition.test.ts": {
        reason: "Owner unit qualification for transition lock sets, revisions, compensation and interrupted effects.",
        modules: [
            "packages/plans/checkout-lock-access.ts",
            "packages/plans/checkout-plan-mutations.ts",
            "packages/plans/testing/checkout-transitions.ts",
        ],
    },
    "test-support/integration/workflow/testing/package-publication-boundaries.ts": {
        reason: "Publication fault-process fixture reads exact immutable manifests at retained crash boundaries.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/testing/package-publication-fixture.ts": {
        reason: "Real Git/package publication fixture creates approved attempts and captures process continuation state.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "test-support/integration/workflow/testing/package-recording-process.ts": {
        reason: "Restart-process fixture resumes a recorded admission and observes real Recorder settlement.",
        modules: ["packages/plans/package-storage.ts", "packages/plans/project-workflow-scope.ts"],
    },
    "test-support/integration/workflow/testing/package-recording-resume-scenario.ts": {
        reason: "Inspect durable publication manifests across interrupted Work Record recording and settlement recovery.",
        modules: ["packages/plans/package-storage.ts"],
    },
    "test-support/integration/workflow/testing/package-source-process.ts": {
        reason: "Restart-process fixture reads sealed delivery sources and resumes failed Recorder work.",
        modules: ["packages/plans/package-storage.ts", "packages/plans/project-workflow-scope.ts"],
    },
    "test-support/integration/workflow/testing/publication-process-driver.ts": {
        reason: "Cross-process publication crash driver binds real package admission and native Plan lock evidence.",
        modules: ["packages/plans/package-storage.ts", "packages/plans/project-workflow-scope.ts"],
    },
    "test-support/integration/workflow/testing/validation-host-fixture.ts": {
        reason: "Real validation fixture observes private controller/package evidence around external host turns.",
        modules: [
            "packages/plans/lifecycle-metadata.ts",
            "packages/plans/package-storage.ts",
            "packages/plans/project-workflow-scope.ts",
        ],
    },
    "test-support/integration/workflow/validation-test-helpers.ts": {
        reason: "Arrange real executed Plans and historical checkpoints for validation qualification; no fake Plan store.",
        modules: ["packages/plans/checkout-plan-mutations.ts"],
    },
    "test-support/integration/workflow/workflow-transition-attribution.test.ts": {
        reason: "Owner unit qualification proves each named semantic transition attributes journal writes to its operation.",
        modules: ["packages/plans/testing/checkout-transitions.ts"],
    },
    "test-support/integration/workflow/testing/usage-export-journey-workflows.ts": {
        reason: "Golden usage fixture prepares a real lifecycle transition before the public workflow journey.",
        modules: ["packages/plans/testing/checkout-transitions.ts"],
    },
    "apps/tui/testing/published-plan-fixture.ts": {
        reason: "Golden fixture selects retained versus canonical historical delivery evidence before public presentation.",
        modules: ["packages/plans/lifecycle-metadata.ts", "packages/plans/checkout-plan-import.ts"],
    },
    "apps/tui/testing/scenario-runner.ts": {
        reason: "Golden fixture seeds lifecycle states and inspects persisted metadata for terminal scenario assertions.",
        modules: [
            "packages/plans/checkout-plan-mutations.ts",
            "packages/plans/checkout-plan-import.ts",
            "packages/plans/package-storage.ts",
        ],
    },
    "apps/workspace/package-surface-qa.ts": {
        reason: "Disposable headed-browser launcher creates real packages, stale checkout copies and malformed-package fixtures.",
        modules: ["packages/plans/package-storage.ts"],
    },
};

/** Test-only targets include dependent fixtures, process and Golden qualification drivers. */
export const PLAN_TEST_SUPPORT = new Set([
    "packages/plans/testing/work-record-index.ts",
    "test-support/integration/plans/testing/sequence-review-fixture.ts",
    "test-support/integration/work-records/test-fixtures/package-record-process.ts",
    "src/shared/remote/composed-replay-process.ts",
    "src/shared/remote/composed-store-fixture.ts",
    "src/shared/remote/composed-store-process.ts",
    "test-support/integration/workflow/testing/composed-runtime-process.ts",
    "test-support/integration/workflow/testing/composed-session-process.ts",
    "test-support/integration/workflow/testing/composed-validation-process.ts",
    "src/shared/remote/managed-store-activation-fixture.ts",
    "src/shared/remote/managed-store-client.ts",
    "src/shared/remote/managed-store-non-git-client.ts",
    "src/shared/remote/managed-store-reconnect-client.ts",
    "apps/cli/cmd/load-plan/publication-cleanup-test-helpers.ts",
    "apps/cli/cmd/attached/attached-test-fixture.ts",
    "apps/cli/cmd/attached/delivery-recovery-test-fixture.ts",
    "apps/cli/cmd/attached/delivery-test-fixture.ts",
    "apps/cli/cmd/attached/document-host-fixture.ts",
    "apps/cli/cmd/attached/execution-test-fixture.ts",
    "apps/cli/cmd/attached/review-chat-test-fixture.ts",
    "apps/cli/cmd/attached/validation-test-fixture.ts",
    "apps/cli/cmd/remote/testing/remote-runtime-effects-client.ts",
    "apps/cli/cmd/remote/testing/remote-runtime-test-client.ts",
    "apps/cli/cmd/remote/testing/remote-runtime-test-fixture.ts",
    "apps/cli/cmd/remote/testing/remote-runtime-workflows-fixture.ts",
    "apps/cli/cmd/remote/testing/remote-rollover-debug-fixture.ts",
    "scripts/verify-remote-reviews.ts",
    "scripts/verify-remote-workflows.ts",
    "apps/tui/testing/remote-submit-fixture.ts",
    "test-support/integration/plans/testing/plan-controller-fixture.ts",
    "test-support/integration/plans/testing/plan-package-fixture.ts",
    "test-support/integration/plans/testing/plan-package-process-driver.ts",
    "test-support/integration/plans/testing/retained-sequence-process-driver.ts",
    "test-support/integration/plans/testing/plan-query-fixture.ts",
    "test-support/integration/plans/testing/plan-state-fixture.ts",
    "test-support/integration/plans/testing/ready-plan-fixture.ts",
    "test-support/integration/plans/testing/retained-plan-fixture.ts",
    "test-support/integration/workflow/epic-integration-test-fixture.ts",
    "test-support/integration/workflow/workflow-slicer-test-fixture.ts",
    "test-support/integration/workflow/testing/controller-process-reader.ts",
    "test-support/integration/workflow/testing/package-publication-boundaries.ts",
    "test-support/integration/workflow/testing/package-publication-fixture.ts",
    "test-support/integration/workflow/testing/package-publication-process.ts",
    "test-support/integration/workflow/testing/package-recording-fixture.ts",
    "test-support/integration/workflow/testing/package-recording-process.ts",
    "test-support/integration/workflow/testing/package-recording-resume-scenario.ts",
    "test-support/integration/workflow/testing/package-source-process.ts",
    "test-support/integration/workflow/testing/plan-document-writer.ts",
    "test-support/integration/workflow/testing/publication-outcome-fixture.ts",
    "test-support/integration/workflow/testing/publication-outcome-process-driver.ts",
    "test-support/integration/workflow/testing/publication-process-driver.ts",
    "test-support/integration/workflow/testing/validation-host-fixture.ts",
    "test-support/integration/workflow/validation-test-helpers.ts",
    "test-support/integration/workflow/testing/usage-export-journey-workflows.ts",
    "test-support/integration/session-runtime/testing/validation-session-script.ts",
    "apps/tui/golden-scenarios/catalog.ts",
    "apps/tui/golden-scenarios/concurrent-workflow.ts",
    "apps/tui/golden-scenarios/initial-scenarios.ts",
    "apps/tui/golden-scenarios/load-plan-epic-workflow.ts",
    "apps/tui/golden-scenarios/load-plan-workflow.ts",
    "apps/tui/golden-scenarios/planned-change-workflow.ts",
    "apps/tui/golden-scenarios/presentation-and-terminal.ts",
    "apps/tui/golden-scenarios/project-routing-workflow.ts",
    "apps/tui/golden-scenarios/project-workflow.ts",
    "apps/tui/golden-scenarios/role-journeys.ts",
    "apps/tui/golden-scenarios/session-resume-workflow.ts",
    "apps/tui/golden-scenarios/slash-command-test-runner.ts",
    "apps/tui/golden-scenarios/slash-command-tree-auth.ts",
    "apps/tui/golden-scenarios/slash-command-tree-configuration.ts",
    "apps/tui/golden-scenarios/slash-command-tree-lifecycle.ts",
    "apps/tui/golden-scenarios/slash-command-tree-session.ts",
    "apps/tui/golden-scenarios/slash-command-tree-terminal.ts",
    "apps/tui/golden-scenarios/slash-command-tree-utility.ts",
    "apps/tui/golden-scenarios/validation-command-persistence.ts",
    "apps/tui/golden-scenarios/validation-workflow-test-runner.ts",
    "apps/tui/golden-scenarios/validation-workflow-tree-human-review.ts",
    "apps/tui/golden-scenarios/validation-workflow-tree-lifecycle.ts",
    "apps/tui/golden-scenarios/validation-workflow-tree-mechanical.ts",
    "apps/tui/golden-scenarios/validation-workflow-tree-semantic.ts",
    "apps/tui/golden-scenarios/validation-workflow-tree.ts",
    "apps/tui/testing/child-protocol.ts",
    "apps/tui/testing/coverage-matrix.ts",
    "apps/tui/testing/mod.ts",
    "apps/tui/testing/portfolio-assertions.ts",
    "apps/tui/testing/published-plan-fixture.ts",
    "apps/tui/testing/scenario-runner.ts",
    "apps/tui/testing/shared-environment-child.ts",
    "apps/workspace/package-surface-qa.ts",
    "apps/workspace/testing/managed-review-recovery-process.ts",
]);
