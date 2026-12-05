# Plan store

`index.ts` provides Plan commands and queries for the checkout host. It binds project access and coordinates
Git, worktree and Session operations. Apps use the project-bound Plan store and lifecycle for reads, writes and
decisions. Plans owns the review inputs, individual and Sequence commits, and the journal used to recover them.
[Individual decisions](../../packages/plans/individual-review.ts) · [Sequence decisions](../../packages/plans/sequence-review.ts) ·
[Recovery](../../packages/plans/transition-journal.ts)

For project-scoped commands, call `openProjectPlanStore(projectId)` from `@runwield/plans/store`. The returned
[`ProjectPlanStore`](../../packages/plans/store.ts) reads Plans by ID and requires the observed revision for changes.
Workspace uses its active registration for the Board, sidebar, attention dashboard, search, documents, and review routes.
The TUI picker carries the selected Project and Plan IDs into the load operation. Hosted and attached
`plan_written` use `withPlanSubmission` to verify any bound Project and Plan, author through the canonical owner,
and enter the selected workflow for review or submission. The selected workflow can submit definition changes
and reopen review in its verified retained checkout. A request already admitted to that checkout requires
the canonical owner to author prose. Core workflows read richer execution documents through
`checkoutPlanDocuments.open(cwd)` from `@runwield/plans/checkout-plan-documents`, which preserves the selected Plan and its admitted source.
Checkout hosts use `checkoutPlanStore` from `@runwield/plans/checkout-plan-store` for passive opening, deliberate
Project admission and checkout command operations. [Checkout store contract](../../docs/plans/runwield-package-architecture.md#project-bound-plan-store).
The runtime selects the owner and
`@runwield/plans/file-snapshots` retains workflow inputs. Plans saves child authoring results before publishing
the family and replays them from the completed receipt.

### Work Records

Use `store.workRecords.create(input)` to persist content and receive its store-assigned ID. The Recorder uses the ID reserved by the store when preparing a record for publication.

Use `store.workRecords.list()` to browse a Project and `store.workRecords.read(recordId)` to open one record. Both return documents with logical relative paths. ID lookup is case-insensitive, returns `null` for a missing record, and rejects an ambiguous ID. Listing is passive and includes all statuses.

### Plan lifecycle

Open `openProjectPlanLifecycle(projectId)` with the same Project and owner options as the store.
Use `lifecycle.applyEvent(planId, request)` for a named transition. Basic events require the current revision.
Approval and feedback require the Plan or Sequence version that Plans retained for the displayed review.

TUI and Workspace actions pass their observed Plan revision to the lifecycle. The checkout adapter also verifies
that revision for an original retained Plan. Execution and validation hosts keep their private event operation
for checkpoints and recovery steps that read evidence inside the owning transition.
The archive command adapters pass observed revisions and support physical archive paths and bulk archive.
Canonical catalog writes use the Plans package lifecycle policy.

`lifecycle.archive(planId, { expectedRevision, reason, force })` moves the saved Plan out of the active catalog.
`lifecycle.restore(planId, expectedRevision)` returns the archived Plan to the active catalog with its saved name and ID.
Use `store.readArchived(planId)` to read the archived document and its revision.

### Plan milestone history

Use `store.history.list(planId)` to obtain the current revision and version catalog, then `store.history.read(planId, version)` to inspect the captured Markdown. To restore, pass the chosen version and observed revision to `store.history.restore(planId, version, expectedRevision)`. Local and managed callers use the same operations. The existing `wld plans history` commands continue to accept a name or ID.

### Artifacts and publication copies

For older attempts that kept publication copies in Git, Workflow opens
`retainedPublicationCopiesForCheckout(root)` from `@runwield/plans/publication-copies`. Plans verifies and
finalizes the checkout's Plan and Work Record copies and can preserve unpublished edits while Workflow prepares
the target. Workflow still chooses the publication target and controls when to publish.

Use `store.artifacts` to read and save Epic documents, check a child's Manual QA section, or append it once. The caller supplies Plan IDs. The store resolves the admitted owner and file layout. Use `store.publicationCopies.read(reference)` to read the destinations and content retained for a publication attempt. Pass the reference returned by the sealing operation. For verification and materialization in a checkout, open `publicationCopiesForCheckout(root)` from `@runwield/plans/publication-copies`. [Artifact contract](../../packages/plans/store.ts) · [Copy contract](../../packages/plans/publication-copies.ts)

## Supported operations

| Intent                      | Interface examples                                                                                        | Invariants owned here                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Author and edit             | `store.create`, `store.revise`, `store.editBody`, `operatePlanFile`                                       | Complete authoring generations, protected fields, identity and stale-write refusal          |
| Browse                      | `store.list`, `store.read`, `store.readArchived`, `checkoutPlanDocuments.open(cwd)`                       | Admitted live source, passive reads, authorized resource resolution                         |
| Review                      | `preparePlanReviewVersion`, `prepareSequenceReviewVersion`, `lifecycle.applyEvent`                        | Required input capture, complete Sequence membership, one guarded decision                  |
| Execute                     | `reservePlanExecution`, `checkoutPlanAccess.captureExecutionContext`, `readFrozenPlanExecutionDocuments`  | Target binding and reservation under the same lock; exact recorded input and attempt        |
| Persist events and evidence | `lifecycle.applyEvent`, `applyWorkflowPlanEvent`, `recordPlanHumanReview`, `checkoutPlanUpdates.saveValidationCheckpoint` | Central lifecycle policy, named fields and revision/attempt preconditions                   |
| Recover                     | `resetPlanExecutionMetadata`, `restoreRecreatedPlanExecution`, `retainUserVerifiedPlan`                   | Revalidated identity, original continuation, fixed recovery writes and compensation         |
| Import and archive          | `importPlans`, `renamePlan`, `lifecycle.archive`, `lifecycle.restore`                                     | Explicit import, provenance, complete durable units and recoverable changes                 |
| Publish                     | `store.publicationCopies.read`, `publicationCopiesForCheckout`, `checkoutPlanPublication.settle`                | Frozen copies, retained receipts and persistence settlement; Git phase policy stays outside |
| Prepare legacy Git effects  | `preparePlanningMergeDocuments`, `retainedPublicationCopiesForCheckout(root).preserve`                    | Opaque prepared documents/backups; callers cannot edit a raw persistence payload            |

Applications open or refresh the selected Plan or complete Sequence review through
`@runwield/plans/retained-plan-review`. The Plans owner retains the source, checks the displayed revision,
and binds that revision to a submitted decision. Lifecycle owns acceptance and recovery of that decision.
[Native Plan review and transport](../../docs/plans/runwield-package-architecture/session-live-transport.md#review-evidence-and-compatibility)

`openRegisteredPlanDocuments` binds Workspace document, progress, search, and review operations to a Project registration.
The checkout query signatures used to arrange and inspect historical fixtures live in `src/shared/testing/plan-query-fixture.ts`.

Applications import `checkoutPlanUpdates` from `@runwield/plans/checkout-plan-updates` for checked definition,
validation checkpoint, Epic integration review and deviation writes. Code Review settlement enters the
journaled `recordPlanHumanReview` transition.
[Checkout Plan writes](../../docs/plans/runwield-package-architecture/checkout-plan-documents.md#writes)

The application export list is in `index.ts`. No public arbitrary metadata updater, package CAS, lock acquisition,
controller writer, or raw filesystem writer is exported. Generic atomic file replacement belongs to
the `@runwield/resources/fs` entry point.

## Context and bootstrap contracts

Use `checkoutPlanAccess` from `@runwield/plans/checkout-access` for Plan admission, saved attempt
continuation, and request read scope. The opaque handle keeps its existing JSON shape for session restart.
Plans rechecks Project, personal owner, repository, Plan, and attempt on use. Write admission checks the
observed revision. `captureReadContext` lets a long-lived surface observe a fresh revision for the same
admitted identity. [Checkout Plan access](../../docs/plans/runwield-package-architecture/checkout-plan-access.md)

Use `checkoutPlanLocations` from `@runwield/plans/checkout-plan-locations` to inspect Workflow Plan documents and
resolve their checkout authority for actions. [Checkout Workflow Plan locations](../../docs/plans/runwield-package-architecture/checkout-plan-locations.md)

Use `checkoutWorkflowPreparation` from `@runwield/plans/checkout-workflow-preparation` for deliberate controller
and Plan preparation, sibling dependency preparation, execution admission and reservation, and retained validation
inputs. [Deliberate workflow preparation](../../docs/plans/runwield-package-architecture/checkout-plan-locations.md#deliberate-workflow-preparation)

Project Runtime migration uses `recoverLegacyPlanControllers` with bounded locations checked for symlinks.
The operation takes controller inode locks, archives original bytes and recovers missing completion reports without
entering the runtime again.

## Private implementation and formats

Apps enter through `index.ts`. During extraction, the host has a few named imports from private modules. Workflow and its tool and command adapters use the checkout-bound lifecycle to finish execution or hand off a committed Sequence. The Session socket carries private review evidence. Workspace uses the Plan receipt reference to recover an interrupted answer. The boundary checker lists the callers and allowed imports for each handoff. Two retained compatibility implementations
also belong to the owner: `../plan-store.ts` and `../../packages/plans/checkout-execution-documents.ts`. They are not alternate
public interfaces. Canonical live packages, retained legacy execution documents, explicit import provenance, and Git
delivery copies are distinct sources inside the module. A missing canonical store never enables checkout fallback.
The SSH launcher makes the initiating laptop’s personal Plan Store available through the mounted filesystem. Ordinary
local and manual SSH entry uses the execution account’s store. If the mount becomes unavailable, access to that
store stops.

`@runwield/plans/format` exposes storage-free parsing, normalization and presentation helpers.
The parser keeps its existing missing-date defaults and bounded text revision cache.

## Enforcement and qualification

`bun run plan-store:check` runs in `bun run ci`. Its TypeScript AST inspection covers the entire source tree, including
Workspace, static/dynamic imports, reexports, type queries and constructed constant module paths. It rejects private
imports, direct Plan-path filesystem calls in production, and production imports of Plan fixture helpers. It also walks
the format runtime graph to prevent a pure-looking facade from importing persistence.

`../../scripts/plan-store-boundary-qualification.ts` records exact existing private qualification modules and reasons.
There is no blanket test exemption for private imports. Owner unit/corruption/crash tests may exercise private
implementation. Consumer fixtures arrange historical or interrupted real-store evidence; behavior under assertion uses
public commands. Fixture access is test-only, including its dependent process and Golden drivers. Filesystem path
inspection is a guard against recognizable Plan paths, not a proof about arbitrary computed strings; the source audit
and behavioral tests remain necessary.

`operations.test.ts` exercises public authoring concurrency, protected-field refusal, stale exact edits, prose/definition
CAS, serialized/cross-Project access, fresh read contexts, and target reservation with immutable execution inputs. It is
listed in the required isolated runner inventory. Existing package, transition, recovery, consumer and composed browser
qualification remains necessary: a module boundary alone cannot prove behavior.

## SSH storage

`wld remote` opens the same disk-backed Plan Store as the laptop process. Plans, Work Records, and their durable
metadata live under the mounted personal root. Git operations, worktrees, execution journals, and the derived
Work Record search index use the execution account’s runtime paths. The checkout’s verified Project and
repository identities bind the ordinary store to the correct mounted Project.
