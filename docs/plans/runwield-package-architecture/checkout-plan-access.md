# Checkout Plan access

Use `checkoutPlanAccess` from `@runwield/plans/checkout-access` to select, enter, resume, and read a Plan from a
checkout. Plans owns Plan selection, admission, the saved continuation, and revalidation. Projects verifies the
Project, repository, execution account, and personal owner. The SSH connection authenticates managed access.
Workflow and Session Runtime store their existing handoff and Session records and pass the opaque handle back to
Plans.

## Saved completion

RunWield keeps a saved report and the working files when it cannot prove that the report came from the original
attempt. An exact execution ID or a retained approval receipt can prove that origin after restart. Workflow opens
the proven attempt with `resumeSavedAttempt` and checks the identity again before checkpointing. The consumer
acknowledges the exact claimed event after checkpointing, even when two events contain identical report text. If
a repair checkpoint or its acknowledgment fails, the consumer releases that claim. Session Runtime can
settle a report for the dispatched repair's generation before running another Engineer turn, even if a newer report for a different
repair is pending. A named Quick Fix Plan needs the same proof before Mechanical Validation. A separately
started ad hoc Quick Fix can consume only its own reports. If the Plan owner cannot be reached, RunWield
keeps the report pending and explains how to retry verification. Evidence of a different Plan, owner, or
replacement attempt instead calls for new execution evidence. A later reservation for the same Plan has no
authority to settle the old report. If linked clones race, Project-level access can follow the durable reservation
to its verified repository. An admitted Plan workflow keeps its repository. A bare resume
with only an unverifiable report pending stops for the owner before the Engineer takes a turn. A separately
approved attempt can finish through a fresh Engineer handoff and new evidence. An explicit current-attempt
request uses `resumeAttempt`. An undispatched historical handoff with verified preparation can start its first
Engineer turn. That preparation does not prove the origin of a saved completion report.
[Workflow attempt access](../../../packages/workflow/attempt.ts) ·
[Session completion outbox](../../../packages/workflow/completion-outbox.ts)

Older ordinary non-Git in-place Sessions can carry neither a worktree or package reservation ID nor a retained
approval receipt. A retired preparation journal cannot tie their saved report to an attempt. Selecting by Plan
would allow the report to follow a later run in the same directory. An older approved retained run can still
use its stored approval operation and attempt. Attached retains that approval with the issued action, and Session
Runtime follows the branch's original association or its matching predecessor-to-execution handoff, including after dispatch. Newly issued retained in-place
handoffs carry the controller's stable attempt ID in both carriers. Canonical attempts keep their package
reservation ID, and retained Git executions keep their verified worktree ID. No bulk reset, migration, or cleanup is
needed. [Retained approval readiness](checkout-plan-review.md#readiness-and-execution) ·
[Session execution snapshots](../../../packages/session-runtime/execution-workflow-session.ts)

## Plans interface

### Selection and admission

| Operation                                                     | Contract                                                                                                                                                                                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `select(cwd, reference, expectedPlanId?, expectedProjectId?)` | Returns an opaque `PlanAccess` for a local or managed Plan. Checks the expected Project before lookup and uses an explicit Plan ID as the lookup identity. An unregistered local checkout reports how to import a Plan. |
| `capture()`                                                   | Returns the current admission, if any.                                                                                                                                                                                  |
| `hasCanonicalAccess()`                                        | Reports whether the admission uses canonical package publication. The code attempt can still have historical publication evidence.                                                                                      |
| `withWorkflow(cwd, name, run, planId?)`                       | Binds the saved package. An explicit ID also binds the name. Nested local calls keep the admitted Project, repository, and owner. Does not enter execution.                                                             |
| `withAccess(cwd, access, run, planName?)`                     | Reopens the saved package after owner, identity, and revision checks. A stale revision, mismatch, or archive stops entry. Does not enter execution.                                                                     |
| `requiresWorkflow(cwd)`                                       | Reports whether the local canonical checkout still needs admission.                                                                                                                                                     |

### Execution and recovery

[Checkout Workflow recovery](session-workflow-recovery.md) resolves the saved reference through Plans before Workflow opens the attempt.

| Operation                                               | Contract                                                                                                                                                                                                                                       |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withExecution(cwd, name, run, planId?)`                | Enters deliberate execution after selecting the saved Plan. Checks imported execution evidence and performs any required controller transfer before continuation.                                                                              |
| `readExecutionAttemptId(cwd, planId)`                   | Passively reads the current reservation ID, if any, without taking a workflow admission. Used for current lookup, never as a substitute for the identity of a saved report.                                                                    |
| `captureExecutionContext(planName)`                     | Captures the admitted reservation and its frozen inputs together as `PlanExecutionContext`.                                                                                                                                                    |
| `resumeAttempt(cwd, access, attemptId, run, planName?)` | Requires a nonempty, saved attempt ID. Checks its owner and current execution before running. The same attempt can use a newer Plan revision.                                                                                                  |
| `continueMissingExecution(cwd, planId, confirm)`        | Reattaches the original imported checkout only after confirmation and verification of the recorded branch, base, and any saved implementation commit. The registry records the checkout-ID change. Recovery does not read the repository Plan. |

### Reads and document discovery

The shared standalone review listener dispatches each authorized token in its registration's context. The review
still revalidates the selected Project, repository, personal owner, and current Plan revision for each request.

| Operation                                                                            | Contract                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withReadScope(cwd, run)`                                                            | Reads from the validated Project source. An empty Project stays unregistered.                                                                                                                                                       |
| `captureReadContext({ preserveSelection }?)`                                         | Returns a function for later reads. It can refresh the selection within the same Project, repository, and owner, including another worktree of the repository. With `preserveSelection: false`, it binds only the matching Project. |
| `readAdmittedDocument(cwd, access, planName)`                                        | Reads the document for the saved identity and revision without entering or recovering execution. A local admission carries the package metadata revision. Frozen inputs use their reserved document generations.                    |
| `readRetainedInPlaceDocument(cwd, projectRoot, planName, planId, expectedRevision?)` | Reads an unfinished retained in-place Plan in its verified repository before execution has a saved attempt. Requires matching identity and any saved revision and refuses a newly bound or replaced attempt.                        |
| `discoverDocumentRoot(cwd, reference)`                                               | Finds the saved package directory or the directory for an explicit source path. Can return `undefined` when no store is admitted. Does not inspect execution.                                                                       |

### Exported types

| Type or property                        | Contract                                                                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PlanAccess`                            | Opaque handle with the existing serialized shape, including admissions saved before managed adoption. Callers store and pass it back without inspecting its fields. |
| `PlanExecutionContext.packageSelection` | The saved `PlanAccess`.                                                                                                                                             |
| `PlanExecutionContext.packageAttemptId` | The exact execution reservation ID.                                                                                                                                 |
| `PlanExecutionContext.packageInput`     | The reference to the documents frozen for that reservation.                                                                                                         |
| `PlanDocumentTarget.path`               | The selected document directory.                                                                                                                                    |
| `PlanAccessMismatchError`               | Identifies a mismatch between the requested and verified Plan or Project binding.                                                                                   |

Selection checks the package generation and can wait on a blocking package transaction. A saved admission can still
read the admitted revision when there is no saved attempt or frozen input. `resumeAttempt` checks the exact recorded
attempt, owner, Project, and repository. Cleanup, abandonment, a replacement attempt, or conflicting code evidence
cannot authorize continuation. The package still supplies the live document. A fresh managed SSH connection keeps the
initiating owner. Attached uses matching retained approval evidence to bind older in-place Code Review progress.

The pathname import adapter can wrap its observed local binding through the restricted `checkout-access-host`
entry. Workflow preparation and collaboration use its local selector once the host has routed managed access.
The checkout command uses the discovery result for directory consent. Other host location and Work Record adapters
retain their restricted low-level calls where they already hold an explicit package binding.
[Access implementation](../../../packages/plans/checkout-workflow-access.ts) · [Host adapter](../../../packages/plans/checkout-access-host.ts) ·
[Storage and recovery](../../../packages/plans/project-workflow-access.ts)

### Missing retained checkouts

A missing or foreign original checkout blocks execution, not Plan access. The attempt and checkpoint remain available
for deliberate recovery. Git evidence used for reattachment cannot supply a live document.

Use [Checkout Workflow Plan locations](checkout-plan-locations.md) to distinguish saved document lookup from execution recovery.
