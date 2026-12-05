# Checkout Plan documents

Use `checkoutPlanDocuments.open(cwd)` from `@runwield/plans/checkout-plan-documents` for operational reads from a checkout. The returned `CheckoutPlanDocuments` holds the admitted Project and personal owner, and an explicitly selected retained attempt. Reopen the reader when the authority changes. Opening can fail through the same asynchronous result as a document read.

Use this interface for Markdown, paths, revisions and controller evidence in Workflow, Session Runtime, ACP, Connect, the TUI and Workspace. Registered applications continue to use `openProjectPlanStore` and `openProjectPlanLifecycle` for their public Project contracts. Their operational views can open checkout documents inside the registered read scope.

Workspace's body editor imports `PlanBodyResource` from the same Plans entry point. The Plan boundary checks named imports of moved checkout document members, including type imports in TSX and Astro frontmatter. Run `workspace:check` to type-check the Workspace consumers.

## Reads

| Method                                      | Result and selection                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `load(reference)`                           | Active Markdown, parsed attributes, body, path, revision and available controller evidence. A missing document returns `null`. Invalid checkout Markdown fails closed.                                                             |
| `strict(name)`                              | A tagged document result for workflow guards. Results distinguish loaded, missing, malformed, unreadable and non-file paths.                                                                                                         |
| `list()`                                    | Active workflow documents. A retained checkout can include target-only children from existing local Git refs.                                                                                                                                                                                                                        |
| `listSaved()`                               | Saved definitions for pickers. Reading saved definitions skips execution selection and target refs.                                                                                                                                                                                                                                  |
| `selectable(scope?)`                        | Saved picker entries with their Plan and Project IDs, where available. An explicitly retained execution exposes its checkout entries without canonical Project IDs. The `canonical` scope excludes those entries. An unadmitted checkout without a retained source offers no choices.                                                |
| `saved(reference)`                          | The active saved document found by an exact name, stored ID or listed path, or `null`.                                                                                                                                                                                   |
| `menu(entry)`                               | Prose and revision for a picked definition without entering the workflow. Canonical menus read the package by ID and name. The returned Markdown includes the displayed metadata where the picker needs it.                                                                                                                          |
| `evidenceById(id)`                          | Operational document and controller evidence for a durable ID. Retained lookup follows the checked execution checkout or the local Git evidence for a missing checkout.                                                                                                                                                              |
| `actionSourceById(id)`                      | Operational document plus any verified local package reservation. Confirmed absence throws `PlanNotFoundError`. Workflow uses the recorded repository and attempt ID to interpret the Project Runtime registry.                                                                                                                      |
| `byId(id)`                                  | Local active resource for an ID, with catalog duplicate and parse checks. Retained reads can match an older unprefixed Sequence ID. `evidenceById` checks for duplicate direct and legacy matches. `store.read(planId)` requires the exact ID. |
| `bodyById(id)`                              | Document prose, revision and body hash. The local lookup uses active resources, and the retained editor rejects Epic prose. Registered editing uses the revision checked by the store.                                                                                                  |
| `catalog()`                                 | Active resource rows and their diagnostics. A damaged document can be reported alongside healthy rows. Duplicate identities remain errors wherever the catalog could give ambiguous results.                                                                                                                                         |
| `resources()`                               | Active resource rows, rejecting catalog diagnostics.                                                                                                                                                                                                                                                                                 |
| `resolve(reference)`                        | Active stored reference or the supported external file fallback. Canonical local storage requires explicit import of external Markdown. A retained checkout can look up an external path after stored-name lookup and rejects the old top-level `plans/` path.                                                                       |
| `children(parent)`                          | Active children. Canonical packages follow parent IDs and sort by child order. Retained children come from the checked parent target and checkout catalog.                                                                                                                  |
| `siblingDependencies(parent, dependencies)` | Status for each referenced sibling. The result records a verified, user-verified, unverified or missing dependency.                                                                                                                                                     |
| `archives()`                                | Archived rows with their IDs, names, paths and status. A retained listing reports malformed archive entries and continues browsing healthy entries.                                                                                                                                                                                  |
| `archived(reference, byId?)`                | Archived document by reference or exact ID. A missing archive returns `null`.                                                                                                                                                                                        |
| `reference(reference)`                      | Local diagnostic document path, including when the document is missing or unreadable. The path alone grants no access.                                                                                                                                                                                                               |

## Storage and recovery

- Plans selects the same source used by the existing workflow. An ordinary checkout uses the admitted personal store. A local linked checkout reaches the same Project while retaining its repository and checkout binding. A selected Plan can read its frozen generation and its verified retained execution evidence.
- A launcher or explicit SSH shell mount selects the laptop’s personal root. The same driver reads its catalog and verifies the mount before use.
- Explicitly retained executions read their original documents and checked controller view, including on managed SSH. A missing local owner provides empty, missing or typed failure outcomes according to the operation. Checkout files become a source only under existing retained or explicit file access.
- Reads leave Plan documents, controller state and Git refs untouched. The canonical catalog retains its existing recovery of blocking package transactions. Store writes and lifecycle transitions retain revision checks and own all Plan state changes.
- Host file diagnostics and legacy review use `checkoutPlanDocumentFiles` with an explicit path. `read` checks a file and can skip the controller projection. `inspect` also reports pending controller repairs. `readExternal` supplies default fields in the returned Markdown without changing the file. The Plan boundary limits this subpath to the existing trusted path readers and their tests.
- Workspace and TUI keep presentation, menu state and the permission to open a linked document in a particular review at their respective entry points. Plans resolves the link within the admitted Project. Named document attachments and uploads use the document operation and transport contracts. Milestone history still uses `store.history`. Workflow checkout preparation, remote refresh and interrupted execution recovery still enter through checkout Plan access and the host orchestration that owns those effects.

### Resources, editor details, and review links

Checkout and registered hosts use the following operations on `checkoutPlanDocuments`. Operations that accept a
checkout select its existing owner. Operations that accept only a Plan ID use the caller's admitted Project.

| Method                                   | Input and result                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readResource(cwd, identity, resource?)` | Reads the named resource using the selected Plan ID and saved name. Canonical packages supply body, revision, editability, metadata revision and document index. Retained checkout Plans supply only context and must match both the name and ID. Missing authorities and unavailable resources fail. |
| `readPackageDocument(planId, resource?)` | Reads named Markdown and revision inside an already admitted package store. Archived documents remain readable. The default resource is `context.md`.                                                                                                                                                 |
| `assertReadableResource(cwd, resource)`  | Checks the package scope and admitted ID, or the contained retained file and its registered execution. For a Git snapshot, checks the exact Plan name and locally available commit. Returns the checked path for browsing.                                                                            |
| `readDetail(cwd, planId, reviewOnly?)`   | Returns the current resource, any package editor document and the body-edit capability from the same selected source. Retained Git snapshots, pending controller evidence, and retained Epic bodies are read-only.                                                                                    |
| `readEditorDocument(planId, resource)`   | Reads package resources for the editor, including archived documents. For context, returns the observed body hash and revision. An unfinished imported Plan uses its checked retained context when available.                                                                                         |
| `readLink(planId, target, options?)`     | Resolves an internal document or sibling Plan link after removing its fragment. Rejects absolute, URI, or backslash paths and returns no match for links outside the Plan catalog. The editor option opens the linked Plan's editor document. An expected revision limits links within the selected Plan to that revision.       |
| `readReviewPresentation(planId?)`        | Returns the admitted review's Markdown, definition, revision and linked documents from one package generation. Omitting the ID uses the selected canonical Plan. Without an admitted package or Plan ID there is no package presentation.                                                                                         |

The context link uses the same Markdown as the review, including when an unfinished imported Plan displays its
retained execution document. Other linked documents use the selected package generation. In a live Sequence review,
each tab's context link uses its displayed Markdown. Embedded Workspace and standalone review both open a companion
in the same Plan against the tab's ID and displayed revision. A newer revision asks the user to refresh before
opening that companion. The browser chooses
which Plan IDs a review may open and serializes the response.
Plans supplies the saved evidence. `checkoutPlanAccess.selectsPlan` compares the selected durable ID.
`checkoutPlanAccess.controllerRoot`
uses the admitted package owner's storage root when available so controller writes survive execution checkout
cleanup. For a retained checkout, the caller's supplied root continues to apply.

### Plan artifacts in Sessions

`@runwield/plans/session-artifacts` exposes `planSessionArtifacts` to `plan_written`, `artifact_written`, and the
shared Session artifact reader used by the TUI and Workspace.

| Method                                 | Input and result                                                                                                                                                                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alias(planName)`                      | Returns the portable display path `docs/plans/<name>.md`, including nested Plan names. Rejects absolute paths and empty, dot, or parent segments.                                                                                               |
| `isReference(path, kind)`              | Recognizes Plan-layout paths and persisted `plans/<id>/<resource>` references for Plan context or a supported Epic artifact. The Session reader handles other contained Markdown paths.                                                         |
| `read(cwd, path, kind, registration?)` | Opens the checkout authority or a verified Project registration. Returns the Markdown, its display path, a persistent Session path and the image base directory. It rejects absolute and dot-segment traversal and unknown Epic artifact names. |

A durable reference continues to identify the same Plan after renaming, reuse of its name, and archive. A legacy
name alias uses the currently admitted active catalog. A retained archive can be reopened by durable ID. For an
Epic alias on the canonical store, the artifact driver checks that the active ID belongs to an Epic. Plans reads
only the admitted Plan source. A checkout delivery copy cannot supply a missing package document. A locally
resolved checkout path that enters the Plan layout goes back through Plans before the host returns Markdown.
Session Runtime keeps artifact registration and the saved references. Generic Markdown reads and Session-level
access stay with the host.

### Execution documents and implementation reports

`checkoutExecutionDocuments` inspects, materializes, prepares, and restores a Plan in its selected execution checkout. A missing execution document can be restored from the pinned Git baseline. The owner checks the baseline document's Plan ID before restoring it and preserves existing files. A legacy ready Plan without an ID requires proof from the original attempt's registry. A missing-file restore can use matching body bytes to accept a completion report issued against a different document revision only while the full document still matches the bytes the restore wrote. A concurrent creation or edit remains untouched. Checked reads preserve a UTF-8 BOM and refuse malformed encoding, including when verifying a concurrent writer’s file. Creation stages complete Plan bytes in the selected checkout’s home runtime when it is on the destination volume. A separate volume or unadmitted checkout uses Git’s reserved `.git` directory inside a private operation directory. Staging leaves adopted checkout runtime paths absent. A process interruption leaves candidate capture free of the abandoned staging files, and retry still preserves a concurrent destination.

`checkoutImplementation.withAttempt` reopens the saved Plan and its original execution, holds the Plan and attempt locks in order, verifies its retained input, and supplies the checked document and registry evidence to Workflow. A revision change blocks the report unless its body still matches the accepted input and the original implementation was already settled or its missing file still matches the exact restored revision. Workflow decides whether to accept or replay the report. The application still dispatches lifecycle and transition events and records their observations. [Execution documents](../../../packages/plans/checkout-execution-documents.ts) · [Implementation scope](../../../packages/plans/checkout-implementation.ts)

### Retained setup and publication evidence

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

Code Review outcomes use `recordPlanHumanReview` through the application's `runPlanFrontMatterTransition`.
This runner owns native journaling and compensation and calls `recordWorkflowOutcome` for telemetry. Its exact fields are
`humanReviewMode`, `humanReviewDecision` and `humanReviewedAt`. Moving native Code Review settlement requires moving the transition runner's
journal lifecycle and Workflow observation dependency together.
[Transition runner](../../../src/plan-store/transitions.ts) · [Workflow outcomes](../../../src/shared/workflow/outcome-observations.ts)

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
