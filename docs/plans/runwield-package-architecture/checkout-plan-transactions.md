# Checkout Plan transactions

The package owns all live saved Plan writes. Checkout locks and documents described here support Git effects and
historical evidence, not a competing document owner. Imported execution preparation takes the original controller
and attempt locks during its recoverable controller transfer; passive Plan access does not take that path.

Plans holds the ordered checkout locks, checks the Plan revision and execution attempt, records effects and
compensation, and retires committed journals. The application uses named operations to select actions and run
external checkout effects. Plans owns the checkout archive and restore moves. Interrupted writes retain the
evidence needed for recovery or a safe retry.

## Native checkout operations

Transaction results carry the operation and journal IDs. A committed result carries the typed value from the
operation. A blocked result carries a message and recovery actions. A rollback or recovery-required result also
carries the original Error, including its subtype. RunWield preserves existing journal paths, phase names, and
legacy before-revision evidence. The runner, raw journal, and compensation helpers remain private to Plans.
Qualified tests can call the real runner and inspect its journal paths when arranging an interruption.
[Operation entry](../../../packages/plans/checkout-transition-operations.ts) ·
[Named journal entry](../../../packages/plans/transition-journal-access.ts) ·
[Transaction types and runner](../../../packages/plans/checkout-transitions.ts) ·
[Journal schema and reader](../../../packages/plans/transition-journal.ts)

| Operation                                         | Inputs and result                                                                                                                                                                                   | Caller                                                                                                  |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `runExecutionPreparationTransition`               | Checkout, Plan name and expected revision, optional attempt and target ref, bounded preparation effect and typed verification evidence. Returns the prepared execution or planning value.           | Native execution start, planning-worktree preparation and target refresh.                               |
| [`checkoutPlanArchive`](checkout-plan-archive.md) | Checkout with an observed Plan, Epic family or prepared bulk selection. The Project lifecycle supplies the admitted Plan ID and revision.                                                           | Native archive, restore and Project lifecycle.                                                          |
| `runRecoveryTransition`                           | Checkout, Plan name and revision, optional exact attempt, action (recover, reset, recreate, or abandon), and the bounded recovery effect. Returns the action receipt with the typed recovery value. | The native recovery, hold, and User Verification flows, and the Plans handoff for an accepted document. |
| `recordPlanHumanReview`                           | Checkout, Plan name and the review mode, decision, and time. Returns after the update commits.                                                                                                      | Workflow Code Review settlement.                                                                        |
| `writePlanDocumentAndController`                  | Checkout, Plan name, collaboration update or clear operation, Markdown and controller updates, and both observed revisions. Returns after both writes commit.                                       | The native collaboration storage adapter.                                                               |

[Checkout Epic decomposition](checkout-epic-decomposition.md) owns the journaled retained family finalization.

## Lifecycle, implementation, review, and recovery

| Operation                                                   | Inputs and result                                                                                                                                                                                                                                                                                                                      | Caller                                                                                                                                            |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordPlanEvent`                                           | `RecordPlanEventRequest` includes checkout, Plan name, event, and optional expected status, revision, Plan ID and admitted package selection. Returns the committed Plan Front Matter.                                                                                                                                                 | The Plans lifecycle, authoring, and review owners.                                                                                                |
| `recordProjectPlanEvent`                                    | The same event request with a required admitted Plan ID. Returns the committed Project lifecycle receipt.                                                                                                                                                                                                                              | The Project lifecycle and checkout Plan approval owner.                                                                                           |
| `stageValidationPassedInExecutionWorktree`                  | Project root, execution checkout, Plan name and validation details. Returns committed attributes and affected paths.                                                                                                                                                                                                                   | Workflow publication stages the exact execution copy before publishing.                                                                           |
| `findCompletionSiblings`, `prepareCompletionSiblings`       | Checkout and parent Plan name. Return eligible sibling documents. The preparation action first reconciles publication evidence.                                                                                                                                                                                                        | Plans checks family completion when advancing an Epic.                                                                                            |
| `checkoutImplementation.settle`                             | `CheckoutImplementationRequest` includes the expected execution context, Plan identity and revisions, and the implementation report. Returns the implementation commit when present. The existing attempt scope supplies the committed transition ID and attempt ID to Workflow for its Session observation before releasing the lock. | Workflow implementation completion.                                                                                                               |
| `applyIndividualReview`                                     | Displayed review and its version, checkout observation, and optional `RetainedReviewReplayEvidence`. Replay evidence indicates whether a pending write is required and whether the caller refreshed the displayed source. Returns the review decision and any handoff.                                                                 | The native shared Plan review adapter.                                                                                                            |
| `commitSequenceReview`                                      | Displayed Sequence documents, decision, checkout, and optional tool call ID. Returns the committed review and handoff.                                                                                                                                                                                                                 | The native Sequence review adapter.                                                                                                               |
| `resolveRecoveryWorktree`                                   | Checkout and observed Plan identity. Returns the worktree bound to the package reservation or import evidence, or null.                                                                                                                                                                                                                | Native recovery and reopen flows resolve the original attempt. Before destructive recovery, recheck the binding and the confirmed Git attachment. |
| `detachPlanExecution`, `clearPlanRecoveryAfterCleanup`      | Checkout, Plan name, optional Plan ID and, for detachment, the controller revision. Resolve when the controller update settles.                                                                                                                                                                                                        | Native recovery and hold clear the recorded state after external cleanup.                                                                         |
| `resetPlanExecutionMetadata`                                | Checkout, Plan name, stop or clear mode, and optional observed revision. Returns updated attributes.                                                                                                                                                                                                                                   | Native stop and reset.                                                                                                                            |
| `refreshPlanExecutionReference`, `reopenPlanReview`         | Checkout, Plan name, exact attempt and optional observed revision. Reopen also checks the source status. Refresh returns the updated attributes. Reopen resolves when the lifecycle event commits.                                                                                                                                     | Native recovery and reopen.                                                                                                                       |
| `restoreRecreatedPlanExecution`                             | Checkout, Plan name and exact replacement attempt. Returns attributes from the admitted retained source after restoration.                                                                                                                                                                                                             | Native confirmed recreation.                                                                                                                      |
| `retainUserVerifiedPlan`                                    | Checkout, Plan name, accepted revision and optional exact attempt. Resolves after the accepted document is selected and the controller is updated.                                                                                                                                                                                     | Native User Verification before checkout cleanup.                                                                                                 |
| `getTransitionJournalDir`                                   | Checkout. Returns the journal directory for diagnostics without entering or modifying the checkout.                                                                                                                                                                                                                                    | Plan Doctor displays the path when reporting interrupted operations.                                                                              |
| `recoverAcceptedSequenceReview`, `recoverOwnerReviewAnswer` | Admitted Project owner and saved Sequence intent or bound review submission. Return the recovered decision or receipt when the saved evidence proves it.                                                                                                                                                                               | Native review replay.                                                                                                                             |

[Project and checkout lifecycle](project-plan-lifecycle.md) ·
[Internal Plan event types](../../../packages/plans/checkout-lifecycle-events.ts) ·
[Family evidence](../../../packages/plans/checkout-completion-family.ts) ·
[Implementation types](../../../packages/plans/checkout-implementation.ts) ·
[Individual review](../../../packages/plans/individual-review.ts) ·
[Sequence review](../../../packages/plans/sequence-review.ts) ·
[Recovery types](../../../packages/plans/checkout-recovery.ts) ·
[Recovery worktree source](../../../packages/plans/checkout-recovery-source.ts)

## Native lock and controller entry points

The remaining native storage adapters use these named operations. Lock ordering, layout-bound lock helpers,
controller write tracking and compensation stay inside Plans.

| Operation                            | Inputs and result                                                                                                                                      | Caller                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `withPlanLock`                       | Checkout, Plan name, and the work to run under its lock. Returns the work's result.                                                                    | Retained Plan writes and collaboration unshare.                                           |
| `withPlanCatalogLock`                | Checkout and the work to run under the catalog lock. Returns the work's result.                                                                        | Retained Plan writes, Epic decomposition, planning, retention, and collaboration unshare. |
| `withOrderedTransitionResources`     | Checkout, named `TransitionResource` values, and the work to run under their ordered locks. Returns the work's result.                                 | Native review, replay, and approval readiness.                                            |
| `assertControllerDocumentAvailable`  | Checked document location. Returns after confirming availability or throws the typed unavailability error.                                             | Native planning, sibling edits, and resource reads.                                       |
| `controllerRecordPath`               | Checkout and Plan identity. Returns the controller record path.                                                                                        | Native import evidence and qualified diagnostics.                                         |
| `inspectControllerDocumentWorktrees` | Checkout and proposed document locations. Returns locations annotated with any attached-worktree or path issue.                                        | Plan Doctor and native planning.                                                          |
| `inspectControllerView`              | Checkout, Plan identity, and legacy controller and worktree fields. Returns the joined view without importing or cleaning state.                       | Native import evidence and qualified reads.                                               |
| `listControllerDocumentWorktrees`    | Checkout. Returns checked document worktrees eligible for the current registry and controller selection.                                               | Native sibling edits, resource reads, and retained Plan resolution.                       |
| `prepareControllerView`              | Checkout, Plan identity, legacy controller and worktree fields, and optional expected revision. Returns the checked view after controller preparation. | Plan Doctor and qualified recovery.                                                       |
| `readControllerRecord`               | Checkout and Plan identity. Returns the saved controller record or null.                                                                               | Native import, continuation, and qualified diagnostics.                                   |
| `writeControllerState`               | Checkout, Plan identity, state updates, and optional write preconditions and recovery data. Resolves after the checked write.                          | Native Plan storage and planning.                                                         |

[Lock operations](../../../packages/plans/checkout-lock-access.ts) ·
[Controller operations](../../../packages/plans/workflow-controller-access.ts)

## Checkout transition metrics

`recordCommittedCheckoutTransition(projectRoot, commit)` receives a `CommittedCheckoutTransition` with the operation
name, transition ID, Plan name, and optional Plan and attempt IDs. Plans calls it for new commits and waits for the
recording attempt. With no Plan ID, the recorder uses the registered checkout attempt when the Plan name and observation
time agree. The operation keeps the same stable event identity, consent, sanitization, queue, deduplication, and Project
journal as `@runwield/workflow/metrics`. Workflow still owns its public metrics API, export cursor, and transport
orchestration. Plans supplies checkout evidence. Workflow supplies Session attribution where required.

The private Workflow journal package houses seven existing modules used by the same recorder. Their implementation
files moved byte for byte. The workflow-only entry supplies the current public metrics and export coordination API.

| Module                                                                                                        | Responsibility                                                                         |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [`metrics-outcomes.ts`](../../../packages/workflow/metrics-journal/metrics-outcomes.ts)                       | Stable outcome event identity and checkout-attempt attribution.                        |
| [`metrics-recording.ts`](../../../packages/workflow/metrics-journal/metrics-recording.ts)                     | Consent checks, sanitization, and the shared process-local recording queue.            |
| [`metrics-journal.ts`](../../../packages/workflow/metrics-journal/metrics-journal.ts)                         | Append, event deduplication, recording/history epochs, and journal clear and adoption. |
| [`metrics-measurement-project.ts`](../../../packages/workflow/metrics-journal/metrics-measurement-project.ts) | Resolve the admitted Project and journal.                                              |
| [`metrics-export-record.ts`](../../../packages/workflow/metrics-journal/metrics-export-record.ts)             | Timestamp normalization, pseudonymous references, and the export payload allowlist.    |
| [`metrics-export-ledger.ts`](../../../packages/workflow/metrics-journal/metrics-export-ledger.ts)             | Read in-flight delivery for journal clear and maintain local delivery receipts.        |
| [`metrics-export-storage.ts`](../../../packages/workflow/metrics-journal/metrics-export-storage.ts)           | Supply local export storage, identity, credentials, and locks to the ledger.           |

[Checkout recorder](../../../packages/workflow/metrics-journal/checkout-transition.ts) ·
[Workflow metrics API](../../../packages/workflow/metrics.ts)
