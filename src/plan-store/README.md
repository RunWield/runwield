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
Other hosts can open the same store with an identity admitted by Projects. The checkout adapter handles command workflow entry and managed admission.
The runtime selects the owner and the `@runwield/plans/file-snapshots` driver stores retained workflow inputs.

Managed SSH supplies an authenticated Plan store request function at bootstrap. `@runwield/plans` checks the
Project and checkout, selects passive inspection or deliberate admission, and persists mutation identities for
retry. The host owns credentials and revokes the connection. Open handles keep their original connection, so a
consumer opens the Project store again after reconnect. Plans retains the original child authoring results before
publishing the family and replays them from the completed receipt. The execution host translates the saved Plan
paths for its callers.

### Work Records

Use `store.workRecords.create(input)` to persist content and receive its store-assigned ID. The Recorder uses the ID reserved by the store when preparing a record for publication.

Use `store.workRecords.list()` to browse a Project and `store.workRecords.read(recordId)` to open one record. Both return documents with logical relative paths. ID lookup is case-insensitive, returns `null` for a missing record, and rejects an ambiguous ID. Listing is passive and includes all statuses. The [package contract](../../packages/plans/store.ts) is shared by local and managed owners.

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

| Intent                      | Interface examples                                                                                                        | Invariants owned here                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Author and edit             | `store.create`, `store.revise`, `store.editBody`, `operatePlanFile`                                                       | Complete authoring generations, protected fields, identity and stale-write refusal          |
| Browse                      | `store.list`, `store.read`, `store.readArchived`, `checkoutPlanDocuments.open(cwd)`                                       | Admitted live source, passive reads, authorized resource resolution                         |
| Review                      | `preparePlanReviewVersion`, `prepareSequenceReviewVersion`, `lifecycle.applyEvent`                                        | Required input capture, complete Sequence membership, one guarded decision                  |
| Execute                     | `reservePlanExecution`, `checkoutPlanAccess.captureExecutionContext`, `readFrozenPlanExecutionDocuments`                  | Target binding and reservation under the same lock; exact recorded input and attempt        |
| Persist events and evidence | `lifecycle.applyEvent`, `applyWorkflowPlanEvent`, `recordPlanHumanReview`, `checkoutPlanUpdates.saveValidationCheckpoint` | Central lifecycle policy, named fields and revision/attempt preconditions                   |
| Recover                     | `resetPlanExecutionMetadata`, `restoreRecreatedPlanExecution`, `retainUserVerifiedPlan`                                   | Revalidated identity, original continuation, fixed recovery writes and compensation         |
| Import and archive          | `importPlans`, `renamePlan`, `lifecycle.archive`, `lifecycle.restore`                                                     | Explicit import, provenance, complete durable units and recoverable changes                 |
| Publish                     | `store.publicationCopies.read`, `publicationCopiesForCheckout`, `checkoutPlanPublication.settle`                          | Frozen copies, retained receipts and persistence settlement; Git phase policy stays outside |
| Prepare legacy Git effects  | `preparePlanningMergeDocuments`, `retainedPublicationCopiesForCheckout(root).preserve`                                    | Opaque prepared documents/backups; callers cannot edit a raw persistence payload            |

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

Project Runtime migrations and retained Plan transfers share `recoverLegacyPlanControllers`.
Callers supply bounded locations that they have checked for symlinks under their migration or transfer authority.
The operation takes controller inode locks, archives original bytes and recovers missing completion reports without
entering the runtime again.

## Private implementation and formats

Apps enter through `index.ts`. During extraction, the host has a few named imports from private modules. Workflow and its tool and command adapters use the checkout-bound lifecycle to finish execution or hand off a committed Sequence. The Session socket carries private review evidence. Workspace uses the Plan receipt reference to recover an interrupted answer. The boundary checker lists the callers and allowed imports for each handoff. Two retained compatibility implementations
also belong to the owner: `../plan-store.ts` and `../../packages/plans/checkout-execution-documents.ts`. They are not alternate
public interfaces. Canonical live packages, retained legacy execution documents, explicit import provenance, and Git
delivery copies are distinct sources inside the module. A missing canonical store never enables checkout fallback.
Managed remote entry selects the initiating laptop service before workflow consumers load. Ordinary local and
manual-SSH entry selects the execution account. Losing the service never enables another personal store.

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

## Managed owner transport

`PreparedProjectStore` executes named commands through this owner. Trusted local code registers it on one
`startRemoteControlService` connection; HTTP cannot register a path, an owner or a serialized admission handle.
`registerHomeProjectOwner` records a Project/repository binding in the laptop account's `project.wld.json` without a
checkout. Its distinct identity has no checkout path. Every operation revalidates that binding; execution APIs still
require a real execution checkout. The existing cwd registration adapter keeps ordinary local admission checks.

| Wire command                                     | Owner operation                                                                         |
| ------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `read`                                           | `readPlanDocuments`                                                                     |
| `save-document`, `save-prose`, `save-definition` | Corresponding named document/definition commands                                        |
| `record-event`                                   | `recordPlanEvent`, restricted to review approval/feedback and reset from hold           |
| `seal-publication`, `read-frozen`                | `checkoutPlanPublication.seal` and checked immutable publication/input reads            |
| `read-collaboration`                             | Owner-side capability lookup and authenticated Shared Space metadata read               |
| `create-project-work-record`                     | Create with an owner-assigned ID and replay the same result after a lost reply          |
| `save-record`                                    | Retained delivery source, existing Work Record generation/persistence and Plan backlink |
| `read-record`, `search-records`                  | Canonical record lookup and confidence-filtered owner index search                      |
| `reconcile-record-index`                         | Existing canonical record/index reconciliation                                          |
| `reconcile`                                      | Durable operation receipt inspection/recovery                                           |

Execution reservation, checkpoints, child authoring, Sequence decisions, Epic projections and artifacts, explicit
imports, archive operations, recovery, doctor repair, and collaboration are named owner commands. Collaboration performs its authenticated external requests on the personal
owner; capabilities remain there. A completed collaboration request leaves a durable result and receipt. The execution
host archives its pending pointer after receiving that result, so a later pull can see newer feedback. An ambiguous
external creation is not retried automatically; this preserves the external Plan Server's existing request semantics.

Publication freezes the execution repository's Plan-copy, Work Record-copy and generation settings. Git publication
stays on the execution host. Before lifecycle or record settlement, the laptop independently probes the registered
remote runtime for the exact attempt, candidate and target evidence. Retained proof supports post-cleanup checks;
a client success claim does not. Original pre-cutover attempts retain their registered checkout and controller identity
through publication and recording without implicitly importing their repository Plan into the canonical catalog.

Owner HTTP requests and replies are limited to 1 MiB; record searches return at most 20 results. The separate private
SSH import/proof probe accepts at most 8 MiB for source inventory and prepared imports. The service has no operation
cache. Durable ID reservations and receipts remain for the life of the owner store; this slice introduces no receipt
pruning. Deleting or corrupting a receipt does not release its reserved ID. A pending canonical effect retains at most
16 MiB of bounded replacement evidence until native-lock reconciliation settles it; completed receipts retain only
identity, request digest, revision and immutable snapshot references. Later writers reconcile pending effects before
advancing the resource. Record indexing can remain pending after canonical persistence and reconcile from that record.

The client keeps the original operation ID through uncertainty. A fresh authenticated connection can inspect or retry
that identity. Closing a connection prevents new admission; it does not assert rollback of an admitted mutation.
Production remote startup registers the service from independently inspected remote Project and repository identity.
Passive inspection does not register or adopt state; deliberate admission performs staged runtime adoption. Remote
Git registries, worktrees, publication staging and effect journals stay under the remote account home. Personal
controllers and collaboration secrets are activated on the laptop only after exact staged bytes and ownership verify.

The process fixture is `src/shared/remote/project-store-process.ts`. Run its bounded save/restart/reconnect scenario
with `./scripts/with-bun.sh scripts/run-tests.ts src/shared/remote/project-store.integration.test.ts`; it uses separate owner/client
processes and client homes, then compares the retained outcome and canonical owner bytes.
