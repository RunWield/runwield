# Checkout Plan documents

Use `checkoutPlanDocuments.open(cwd)` from `@runwield/plans/checkout-plan-documents` for operational reads from a checkout. The returned `CheckoutPlanDocuments` holds the admitted Project and personal owner. Reopen the reader when that binding changes. Opening can fail through the same asynchronous result as a document read.

Use this interface for Markdown, paths, revisions and controller evidence in Workflow, Session Runtime, ACP, Connect, the TUI and Workspace. Registered applications use `openProjectPlanStore` and the [Project Plan lifecycle](project-plan-lifecycle.md#project-lifecycle). Their operational views can open checkout documents inside the registered read scope.

Workspace's body editor imports `PlanBodyResource` from the same Plans entry point. The Plan boundary checks named imports of moved checkout document members, including type imports in TSX and Astro frontmatter. Run `workspace:check` to type-check the Workspace consumers.

## Reads

| Method                                      | Result and selection                                                                                                                                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `load(reference)`                           | Active Markdown, parsed attributes, body, path, revision and available controller evidence. A missing document returns `null`. Invalid checkout Markdown fails closed.                                                                         |
| `strict(name)`                              | A tagged document result for workflow guards. Results distinguish loaded, missing, malformed, unreadable and non-file paths.                                                                                                                   |
| `list()`                                    | Active saved package documents.                                                                                                                                                                                                                |
| `listSaved()`                               | Saved definitions for pickers. Reading saved definitions skips execution selection and target refs.                                                                                                                                            |
| `selectable(scope?)`                        | Saved picker entries with their Plan and Project IDs. An unadmitted store offers no saved Plan choices.                                                                                                                                        |
| `saved(reference)`                          | The active saved document found by an exact name, stored ID or listed path, or `null`.                                                                                                                                                         |
| `menu(entry)`                               | Prose and revision for a picked definition without entering the workflow. Canonical menus read the package by ID and name. The returned Markdown includes the displayed metadata where the picker needs it.                                    |
| `evidenceById(id)`                          | Operational document and saved controller evidence for the durable ID, without inspecting its execution checkout.                                                                                                                              |
| `actionSourceById(id)`                      | Operational document plus any verified local package reservation. Confirmed absence throws `PlanNotFoundError`. Workflow uses the recorded repository and attempt ID to interpret the Project Runtime registry.                                |
| `byId(id)`                                  | Local active resource for an ID, with catalog duplicate and parse checks. Retained reads can match an older unprefixed Sequence ID. `evidenceById` checks for duplicate direct and legacy matches. `store.read(planId)` requires the exact ID. |
| `bodyById(id)`                              | Saved body, revision, and hash. Registered editing uses the revision checked by the store.                                                                                                                                                     |
| `catalog()`                                 | Active resource rows and their diagnostics. A damaged document can be reported alongside healthy rows. Duplicate identities remain errors wherever the catalog could give ambiguous results.                                                   |
| `resources()`                               | Active resource rows, rejecting catalog diagnostics.                                                                                                                                                                                           |
| `resolve(reference)`                        | Resolve the active stored reference. The saved-Plan loader handles explicit Markdown path import before lookup.                                                                                                                                |
| `children(parent)`                          | Active package children by parent ID, sorted by saved child order.                                                                                                                                                                             |
| `siblingDependencies(parent, dependencies)` | Status for each referenced sibling. The result records a verified, user-verified, unverified or missing dependency.                                                                                                                            |
| `archives()`                                | Archived package rows with IDs, names, paths, and status.                                                                                                                                                                                      |
| `archived(reference, byId?)`                | Archived document by reference or exact ID. A missing archive returns `null`.                                                                                                                                                                  |
| `reference(reference)`                      | Local diagnostic document path, including when the document is missing or unreadable. The path alone grants no access.                                                                                                                         |

## Storage and recovery

- All live documents, including imported Plans with unfinished attempts, come from the admitted personal package.
  The reader does not need the execution checkout or its registry. Missing or damaged storage cannot select a
  repository document. An explicit file or folder import reads selected bytes and retains provenance.
- Managed SSH uses the initiating person's store through the mount. Reconnect cannot change the personal owner.
- Reads leave checkout files, controller state, and Git refs untouched. Save, review, and lifecycle operations keep their
  revision checks. Milestone history uses `store.history`. Execution admission and recovery are separate.
- `checkoutPlanDocumentFiles` supports explicit path diagnostics and historical evidence checks. It does not supply the
  live package body. Workspace and TUI still own display controls and permission to open a linked resource in a review.

### Resources, editor details, and review links

Checkout and registered hosts use the following operations on `checkoutPlanDocuments`. Operations that accept a
checkout select its existing owner. Operations that accept only a Plan ID use the caller's admitted Project.
Connect reads resources and the implementation action's Plan path by ID under the Attached Project owner.
The execution directory supplies code only.

| Method                                   | Input and result                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readResource(cwd, identity, resource?)` | Reads the requested package resource using Plan ID and saved name. Returns body, revision, editability, and resource index.                                                                                                                                                                                                |
| `readPackageDocument(planId, resource?)` | Reads named Markdown and revision inside an already admitted package store. Archived documents remain readable. The default resource is `context.md`.                                                                                                                                                                      |
| `assertReadableResource(cwd, resource)`  | Checks admitted package scope and resource identity. Returns its checked path for browsing.                                                                                                                                                                                                                                |
| `readDetail(cwd, planId, reviewOnly?)`   | Returns the package resource, editor document, and body-edit capability for the same saved generation.                                                                                                                                                                                                                     |
| `readEditorDocument(planId, resource)`   | Reads package resources, including archived documents. For context, returns the observed body hash and revision.                                                                                                                                                                                                           |
| `readLink(planId, target, options?)`     | Resolves an internal document or sibling Plan link after removing its fragment. Rejects absolute, URI, or backslash paths and returns no match for links outside the Plan catalog. The editor option opens the linked Plan's editor document. An expected revision limits links within the selected Plan to that revision. |
| `readReviewPresentation(planId?)`        | Returns the admitted review's Markdown, definition, revision and linked documents from one package generation. Omitting the ID uses the selected canonical Plan. Without an admitted package or Plan ID there is no package presentation.                                                                                  |

The context link uses the Markdown shown in the review. Other linked documents use the same package generation. In a live Sequence review,
each tab's context link uses its displayed Markdown. Embedded Workspace and standalone review both open a companion
in the same Plan against the tab's ID and displayed revision. A newer revision asks the user to refresh before
opening that companion. The browser chooses
which Plan IDs a review may open and serializes the response.
Plans supplies the saved evidence. `checkoutPlanAccess.selectsPlan` compares the selected durable ID.
`checkoutPlanAccess.controllerRoot`
uses the admitted package owner's storage root when available so controller writes survive execution checkout
cleanup.

### Plan artifacts in Sessions

`@runwield/plans/session-artifacts` exposes `planSessionArtifacts` to `plan_written`, `artifact_written`, and the
shared Session artifact reader used by the TUI and Workspace.

| Method                                 | Input and result                                                                                                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alias(planName)`                      | Returns the portable display path `docs/plans/<name>.md`, including nested Plan names. Rejects absolute paths and empty, dot, or parent segments.                                         |
| `isReference(path, kind)`              | Recognizes Plan-layout paths and persisted `plans/<id>/<resource>` references for Plan context or a supported Epic artifact. The Session reader handles other contained Markdown paths.   |
| `read(cwd, path, kind, registration?)` | Binds to the admitted package or verified Project registration. Returns Markdown, display and Session paths, and image base directory. Rejects traversal and unknown Epic artifact names. |

A durable reference continues to identify the same Plan after renaming, reuse of its name, and archive. A legacy
name alias uses the currently admitted active catalog. A retained archive can be reopened by durable ID. For an
Epic alias on the canonical store, the artifact driver checks that the active ID belongs to an Epic. Plans reads
only the admitted Plan source. A checkout delivery copy cannot supply a missing package document. A locally
resolved checkout path that enters the Plan layout goes back through Plans before the host returns Markdown.
Session Runtime keeps artifact registration and the saved references. Generic Markdown reads and Session-level
access stay with the host.

### Execution documents and implementation reports

Package-backed execution uses frozen Plan inputs and verifies the original code attempt separately. Imported
execution does not need a repository Plan file to supply prose. The checkout materialization and restoration
rules below describe historical checkout-file operations, outside live package reads and writes.

`checkoutExecutionDocuments` inspects, materializes, prepares, and restores a Plan in its selected execution checkout. A missing execution document can be restored from the pinned Git baseline. The owner checks the baseline document's Plan ID before restoring it and preserves existing files. A legacy ready Plan without an ID requires proof from the original attempt's registry. A missing-file restore can use matching body bytes to accept a completion report issued against a different document revision only while the full document still matches the bytes the restore wrote. A concurrent creation or edit remains untouched. Checked reads preserve a UTF-8 BOM and refuse malformed encoding, including when verifying a concurrent writer’s file. Creation stages complete Plan bytes in the selected checkout’s home runtime when it is on the destination volume. A separate volume or unadmitted checkout uses Git’s reserved `.git` directory inside a private operation directory. Staging leaves adopted checkout runtime paths absent. A process interruption leaves candidate capture free of the abandoned staging files, and retry still preserves a concurrent destination.

`checkoutImplementation.settle` reopens the saved Plan and its original execution under the ordered Plan and
attempt locks. Plans verifies the retained input, settles or replays the implementation checkpoint, and commits
the required Plan Events and registry changes. A revision change blocks the report unless its body still matches
the accepted input and the original implementation was already settled or its missing file still matches the
exact restored revision. Workflow records the Session-attributed completion from the committed transition and
attempt IDs before Plans releases the lock.
[Execution documents](../../../packages/plans/checkout-execution-documents.ts) ·
[Implementation settlement](../../../packages/plans/checkout-implementation.ts)

### Retained setup and publication evidence

These Git operations check historical setup and publication records or their copies. They cannot replace live Plan prose.

For a retained independent child, `resolveIndependentBase` pins the selected target commit before worktree creation.
A target Plan at that commit must have the child's saved Plan ID. A missing target Plan permits the owner's
saved document to be materialized in the worktree.

The same `checkoutExecutionDocuments` group checks historical Git checkout evidence. Setup receipts use the recorded
repository-relative `docs/plans/<name>.md` path, including nested child Plans. Recorder recovery uses the exact path in
the sealed tree and the attached checkout. Canonical package `context.md` files and logical artifact references use their
existing package operations. Package-backed publication continues to use its immutable publication inputs. The
authenticated execution host performs checkout comparisons on the host where the checkout lives.

| Method                                               | Evidence and effect                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepareSetupLifecycleEvidence(root, path, updates)` | Reads the exact native checkout document and computes the expected lifecycle Markdown for the existing setup receipt.                                                                                                                                                                |
| `matchesSetupLifecycleEvidence(evidence)`            | Checks the saved tree's executable bit against changed index entries and working changes that Git honors. When the host lifecycle Markdown is expected, it also compares prose and YAML values. Older receipts spelling a cleared lifecycle field as null can match an absent field. |
| `matchesSealedRecordingEvidence(checkout, path)`     | Compares the exact sealed Git blob and executable bit with the retained document. Only the Recorder's lifecycle and backlink fields may differ. Workflow uses the result to decide whether to revalidate.                                                                            |
| `recoverSealedFormatting(checkout)`                  | Uses the recorded paths in the attached execution checkout and the original seal. Under the Plan lock, it restores canonical sealed bytes only over unstaged formatting drift with identical prose and YAML values.                                                                  |

Plans uses the Project's physical Git checkout and exact retained path for these checks. Symlinks, escaping paths,
non-files, unreadable bytes, and missing seals fail closed. Formatting recovery checks that the Plan and index are
unchanged since sealing and rechecks the document revision and file identity before replacing it. Retained YAML
comparisons preserve numeric and timestamp precision. Changed YAML with explicit tags, aliases, anchors, merge keys,
document directives, or non-string mapping keys requires revalidation because conversion can discard meaning. Workflow
retains publication sequencing, candidate checks and revalidation. [Execution documents](../../../packages/plans/checkout-execution-documents.ts)

Plans checks executable modes recorded in the Git tree and index. Working executable bits matter when Git is
configured to honor them. This also lets unchanged candidates resume on filesystems that project a fixed mode
when Git ignores the working bit. Checked replacements preserve the observed working file's permissions.
[Git file mode](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corefileMode)

## Writes

Saved Plan body and metadata writes use package revisions and locks. Controller updates and settlement preserve
current Markdown. The historical checkout writer rules below apply to explicit compatibility operations; they do
not give an unfinished imported attempt a second live document or writer.

Registered applications use the Project Plan store for document edits and the Plan lifecycle for Workflow events.
Checkout authoring, the confirmed deviation tool and Workflow call `checkoutPlanUpdates` from
`@runwield/plans/checkout-plan-updates` for checked definition and evidence writes. These methods use the admitted
checkout scope and return the saved attributes or the deviation append result.

| Method                                                            | Fields and checks                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saveProse(cwd, name, body, expectedRevision)`                    | Admits the named Workflow and replaces only prose. The owner checks the observed revision and collaboration lock, then returns the saved revision. Retained writes preserve front matter.                                                                                          |
| `savePackageDocument(planId, resource, revision, body, options?)` | Saves a named document inside the admitted Project under the existing family locks. The driver checks the revision, archive and collaboration state, and review invalidation. The Workspace context editor uses the existing Project body edit for its additional body hash check. |
| `saveDefinition(cwd, name, changes, precondition)`                | Applies only `PLAN_DEFINITION_FIELDS`. An ordinary checkout enters its admitted Workflow before writing. Inside an admitted family, the named member can be updated under its own ID. Protected fields are rejected before any write.                                              |
| `saveValidationCheckpoint(cwd, name, checkpoint, precondition)`   | Writes `validationCheckpoint` through the selected Plan authority. A retry with a matching pending journal uses its original attempt and operation ID, even after the owner reserves a replacement.                                                                                |
| `saveEpicIntegrationReview(cwd, name, review, precondition)`      | Writes `epicIntegrationReview`.                                                                                                                                                                                                                                                    |
| `recordDeviation(cwd, name, proposal, source)`                    | Appends the confirmed requirement replacement to `planDeviations`. Uses the ID and revision shown at confirmation. The writer checks the name, ID and revision under the Plan lock and returns the append result.                                                                  |

`PlanWritePrecondition` carries `expectedRevision` and optional `expectedPlanId` and
`expectedControllerRevision`. When supplied for a named write, the Plan ID must match the name even if two
Plans share a revision. The native package verifies the name and ID under the package lock and compares its
Workflow revision. The retained writer also compares the supplied controller revision. For validation checkpoints, the writer also checks the attempt. A matching retry uses the committed receipt and reloads the current attributes for that Plan. Other checked writes can use name lookup when the caller has no observed ID.

Before Workflow creates a writable checkout for an unpublished Epic repair draft, it calls
`checkoutWorkflowPreparation.observeRepairDraft`. The returned operation rechecks the prepared location and copies
the observed Markdown against the revision returned by checkout preparation. If the original draft had no ID, the
copy retains the ID assigned to the prepared checkout. A concurrent edit leaves the prepared bytes intact. Plans
reloads the saved draft. Workflow keeps Git worktree preparation and the decision to start repair.

For `recordDeviation`, the confirmation source includes `expectedPlanId` and `expectedRevision`. An older
retained document can be confirmed without an ID. That confirmation binds to the named document and exact
revision in the retained checkout, and the writer checks that the document still has no ID. Canonical Plans require the confirmed ID, even when another Plan has the same name and revision.
[Checked checkout updates](../../../packages/plans/checkout-plan-updates.ts)

Plans records Code Review outcomes through `recordPlanHumanReview`. The transaction checks and verifies the
three review fields `humanReviewMode`, `humanReviewDecision`, and `humanReviewedAt` using the same
checkout journal, revision checks, and compensation as other Plan changes.
[Plan checkout transactions](checkout-plan-transactions.md)

The named updates share the internal checkout write driver with other trusted adapters.

| Trusted operation                    | Owner and effects                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Replace prepared checkout Markdown   | Transition, restoration and checkout materialization adapters provide the path and observed revision when replacing an existing document. The writer checks the source and commits atomically. It records the exact written revision and front matter revision for compensation.                                         |
| Replace Markdown under the Plan lock | Retained edits hold the checkout Plan lock. Canonical edits use the admitted package's document operation, including a separate generated Epic projection path that checks the package path and revision under its lock and honors collaboration policy.                                                                 |
| Update workflow metadata             | The selected package uses its lifecycle writer. The retained writer checks the expected document revision and Plan ID where supplied, enforces the shared Plan lock, and applies controller updates with the expected controller revision where supplied. A document change updates front matter and preserves the body. |
| Commit retained review execution     | The retained writer returns the committed revision while holding its Plan lock. Review execution keeps its existing receipt and replay path for settling Markdown and controller state together.                                                                                                                         |

A controller-only update to a retained Plan leaves the existing Markdown and its revision intact. This includes historical documents that still contain embedded runtime fields. Checked controller evidence supplies the current values after an update or clear. A document-changing write continues to strip runtime fields from the written Markdown. The package boundary restricts the write operations to the named host adapters and test fixtures. [Checkout write driver](../../../packages/plans/checkout-plan-writes.ts)

The first checked bookkeeping write can observe controller revision zero before an older Plan's runtime fields
have been imported. Plans checks that revision under the controller lock when preparing the import and then
checks the revision its own preparation established when applying the update. An intervening controller write
requires a fresh read, even when it creates revision one and the document bytes are unchanged.

The retained writer checks collaboration permission before preparing controller state. An existing controller
supplies the lock metadata. A historical document can supply it while its controller is absent. A denied write
leaves the document bytes and controller state intact.

Named saves, child authoring, body edits, and exact-text agent edits apply the same collaboration check for
retained Plans. A child preflight only reads candidates. Its later save checks again under the Plan lock.
For raw writes through the retained file tool, Plans assigns a stable ID to each newly created Plan and refuses
to replace an existing path or change a Plan's ID through an agent edit. Reserved Epic artifacts continue to support raw Markdown without Plan metadata.
Canonical creation still uses the named authoring operation. Trusted import and restoration keep their existing
identity and revision evidence.

The named retained Plan writer assigns the ID on creation and keeps the saved identity during edits. The
child authoring result includes the ID written by Plans. Repair from trusted checkout evidence, collaboration
imports, and archive restoration retain their recorded IDs and leave older unassigned evidence for explicit adoption.

Retained body changes use the same Plans writer from Workspace and the named prose operation. Workspace supplies
both the displayed revision and body hash. Plans checks the current document under its lock and replaces only the
body, preserving the historical front matter byte for byte. A raw Epic artifact uses a revision check over its
exact bytes, including any YAML used by the artifact itself.
