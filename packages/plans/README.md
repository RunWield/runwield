# Plan store

Plans owns the live personal packages for all saved Plans and Work Records, review inputs, individual and
Sequence decisions, and recovery journals. Apps use the Project-bound Plan store and named checkout entry
points for reads, writes and decisions. Workflow coordinates the Git publication effects.
[Checkout Plan review decisions](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-review.md)

For project-scoped commands, call `openProjectPlanStore(projectId)` from `@runwield/plans/store`. The returned
[`ProjectPlanStore`](./store.ts) reads Plans by ID and requires the observed revision for changes.
Workspace uses its active registration for the Board, sidebar, attention dashboard, search, documents, and review routes.
The TUI picker carries the selected Project and Plan IDs into the load operation. Hosted and attached
`plan_written` use `withPlanSubmission` from `@runwield/plans/checkout-plan-submission` for bound authoring,
definition changes, and review reopening. [Checkout submission contract](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture.md#checkout-plan-submission).
Core workflows read saved Plan documents through
`checkoutPlanDocuments.open(cwd)` from `@runwield/plans/checkout-plan-documents`, which preserves the admitted package, selected Plan, and Plan identity.
Checkout hosts use `checkoutPlanStore` from `@runwield/plans/checkout-plan-store` for passive opening, deliberate
Project admission and checkout command operations. [Checkout store contract](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture.md#project-bound-plan-store).
The runtime selects the owner and
`@runwield/plans/file-snapshots` retains workflow inputs. Plans saves child authoring results before publishing
the family and replays them from the completed receipt.

### Work Records

Use `store.workRecords.create(input)` to persist content and receive its store-assigned ID. The Recorder uses the ID reserved by the store when preparing a record for publication.

Use `store.workRecords.list()` to browse a Project and `store.workRecords.read(recordId)` to open one record. Both return documents with logical relative paths. ID lookup is case-insensitive, returns `null` for a missing record, and rejects an ambiguous ID. Listing is passive and includes all statuses.

### Plan lifecycle

Open `openProjectPlanLifecycle(projectId, options?)` from `@runwield/plans/project-lifecycle` with the same
Project and owner options as the store. Checkout commands and Workflow use `checkoutPlanLifecycle` from that
entry point to observe and change their selected Plan. Basic events use the observed revision. Approval and
feedback use the exact retained display. Read an archived Plan and its revision through
`store.readArchived(planId)`.
[Project and checkout Plan lifecycle](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/project-plan-lifecycle.md)

### Plan milestone history

Use `store.history.list(planId)` to obtain the current revision and version catalog, then `store.history.read(planId, version)` to inspect the captured Markdown. To restore, pass the chosen version and observed revision to `store.history.restore(planId, version, expectedRevision)`. Local and managed callers use the same operations. The existing `wld plans history` commands continue to accept a name or ID.

### Artifacts and publication copies

For older attempts that kept publication copies in Git, Workflow opens
`retainedPublicationCopiesForCheckout(root)` from `@runwield/plans/publication-copies`. Plans verifies and
finalizes the checkout's Plan and Work Record copies and can preserve unpublished edits while Workflow prepares
the target. Workflow still chooses the publication target and controls when to publish.

Use `store.artifacts` to read and save Epic documents, check a child's Manual QA section, or append it once. The caller supplies Plan IDs. The store resolves the admitted owner and file layout. Use `store.publicationCopies.read(reference)` to read the destinations and content retained for a publication attempt. Pass the reference returned by the sealing operation. For verification and materialization in a checkout, open `publicationCopiesForCheckout(root)` from `@runwield/plans/publication-copies`. [Artifact contract](./store.ts) · [Copy contract](./publication-copies.ts)

## Supported operations

| Intent                      | Interface examples                                                                                                                          | Invariants owned here                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Author and edit             | `store.create`, `store.revise`, `store.editBody`, `operatePlanFile`                                                                         | Complete authoring generations, protected fields, identity and stale-write refusal          |
| Browse                      | `store.list`, `store.read`, `store.readArchived`, `checkoutPlanDocuments.open(cwd)`                                                         | Canonical live package; passive reads; no checkout or execution inspection for documents    |
| Review                      | `preparePlanReviewVersion`, `prepareSequenceReviewVersion`, `lifecycle.applyEvent`                                                          | Required input capture, complete Sequence membership, one guarded decision                  |
| Execute                     | `reservePlanExecution`, `checkoutPlanAccess.captureExecutionContext`, `readFrozenPlanExecutionDocuments`                                    | Target binding and reservation under the same lock; exact recorded input and attempt        |
| Persist events and evidence | `lifecycle.applyEvent`, `checkoutPlanLifecycle.applyWorkflowEvent`, `recordPlanHumanReview`, `checkoutPlanUpdates.saveValidationCheckpoint` | Central lifecycle policy, named fields and revision/attempt preconditions                   |
| Recover                     | `resetPlanExecutionMetadata`, `restoreRecreatedPlanExecution`, `retainUserVerifiedPlan`                                                     | Revalidated identity, original continuation, fixed recovery writes and compensation         |
| Import and archive          | `importPlans`, `renamePlan`, `lifecycle.archive`, `lifecycle.restore`                                                                       | Explicit import, provenance, complete durable units and recoverable changes                 |
| Publish                     | `store.publicationCopies.read`, `publicationCopiesForCheckout`, `checkoutPlanPublication.settle`                                            | Frozen copies, retained receipts and persistence settlement; Git phase policy stays outside |
| Prepare legacy Git effects  | `preparePlanningMergeDocuments`, `retainedPublicationCopiesForCheckout(root).preserve`                                                      | Opaque prepared documents/backups; callers cannot edit a raw persistence payload            |

Applications open or refresh the selected Plan or complete Sequence review through
`@runwield/plans/retained-plan-review`. The Plans owner retains the source, checks the displayed revision,
and binds that revision to a submitted decision. Use `@runwield/plans/checkout-plan-review` to settle or recover it
and continue its approved generation into readiness.
[Native Plan review and transport](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-live-transport.md#review-evidence-and-compatibility)

`openRegisteredPlanDocuments` from `@runwield/plans/registered-documents` binds Workspace document, progress,
search, and review operations to a Project registration.
The checkout query signatures used to arrange and inspect historical fixtures live in `test-support/integration/plans/testing/plan-query-fixture.ts`.

Applications import `checkoutPlanUpdates` from `@runwield/plans/checkout-plan-updates` for checked definition,
validation checkpoint, Epic integration review and deviation writes. Code Review settlement enters the
journaled `recordPlanHumanReview` transition.
[Checkout Plan writes](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-documents.md#writes)

The public entry points expose named Plan operations. Use `@runwield/plans/plan-import` for explicit import
and the saved delivery-copy choice, `resolveSavedPlan` from `@runwield/plans/checkout-plan-resolution` to open
a saved Plan or explicitly import a source path, and `@runwield/plans/checkout-plan-sharing` to share, push, pull, or unshare. Collaboration handlers bind
the execution account's credential store to the admitted Project or to the personal scope requested by the host.
Package compare-and-swap, lock acquisition, controller writes, and collaboration metadata updates stay inside
Plans. Generic atomic file replacement belongs to `@runwield/resources/fs`.

## Context and bootstrap contracts

Use `checkoutPlanAccess` from `@runwield/plans/checkout-access` for Plan admission, saved attempt continuation,
and request read scope. `withAccess` and `withWorkflow` select or reopen the package without preparing execution.
Use `withExecution` or `resumeAttempt` for deliberate execution entry. The opaque handle keeps its existing JSON
shape for session restart. Plans rechecks Project, personal owner, repository, Plan, and attempt on use. Write
admission checks the observed revision. `captureReadContext` refreshes the revision for the same admitted identity.
A saved attempt still checks its original identity and checkout independently of the Plan body. [Checkout Plan access](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-access.md)

Use `checkoutPlanLocations.inspect` from `@runwield/plans/checkout-plan-locations` for passive saved Plan lookup.
Discovering a document root does not search Git history or reattach a checkout. Resolve checkout authority only
for deliberate actions. [Checkout Workflow Plan locations](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-locations.md)

Use `checkoutWorkflowPreparation` from `@runwield/plans/checkout-workflow-preparation` for deliberate controller
and Plan preparation, sibling dependency preparation, execution admission and reservation, and retained validation
inputs. [Deliberate workflow preparation](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-locations.md#deliberate-workflow-preparation)

Project Runtime migration uses `recoverLegacyPlanControllers` with bounded locations checked for symlinks.
The operation takes controller inode locks, archives original bytes and recovers missing completion reports without
entering the runtime again.

## Private implementation and formats

Workflow and Session adapters use named checkout review operations for approval readiness, committed Sequence
handoff, and retained evidence transport. Workspace uses the Plan receipt reference to recover an interrupted
answer. The boundary checker lists the callers and operations for each handoff. The package is the sole live document source, including for imported Plans with unfinished attempts. An explicit
import uses the selected bytes and preserves provenance; reimport keeps later package edits. Frozen inputs record
past decisions and execution instructions. Optional Git delivery copies are one-way outputs. The store never falls
back to checkout prose or copies it back during settlement.

An import initializes validated controller evidence. Deliberate continuation of an existing imported package can
transfer the current verified controller once under the package, original controller, and attempt locks. The durable
receipt also records an empty transfer. Scalar and referenced controller fields change together so a retry cannot
restore cleared fields. Historical import bytes cannot prove approval or publication. Missing code blocks the action
and retains recovery evidence, while package reads and edits continue.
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

[`operations.test.ts`](../../test-support/integration/plans/operations.test.ts) exercises public authoring concurrency, protected-field refusal, stale exact edits, prose/definition
CAS, serialized/cross-Project access, fresh read contexts, and target reservation with immutable execution inputs. It is
listed in the required isolated runner inventory. Existing package, transition, recovery, consumer and composed browser
qualification remains necessary: a module boundary alone cannot prove behavior.

## SSH storage

`wld remote` opens the same disk-backed Plan Store as the laptop process. Plans, Work Records, and their durable
metadata live under the mounted personal root. Git operations, worktrees, execution journals, and the derived
Work Record search index use the execution account’s runtime paths. The checkout’s verified Project and
repository identities bind the ordinary store to the correct mounted Project.
