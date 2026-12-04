# Checkout Plan access

**Should RunWield automatically apply an old non-Git completion report when the saved Session cannot identify which execution attempt produced it?**

**Recommendation.** Require matching evidence for automatic recovery. Preserve the Session report and working
files. If a saved approval receipt or verified execution record proves the report belongs to the same attempt,
resume that attempt automatically. Otherwise, retain the report as history and leave the current attempt untouched.
A separately approved attempt can produce its own report and retry validation with fresh evidence through the normal
workflow. If there is no valid approval, use the normal explicit approval flow before proceeding. This recovery does
not require redoing implementation and does not replay old completion side effects. New attempts save a stable ID
with their completion handoff.

**Alternative.** Keep automatic completion for reports used in the legacy checkout context. An interrupted
in-place run can proceed without a fresh action, but a later attempt for the same Plan in that checkout can be
mistaken for the original and advanced using the wrong report.

Older non-Git in-place Sessions can save a completion report without an attempt ID. Explicit retained approvals
can leave a durable receipt pairing the review operation with its attempt. Ordinary legacy execution may have
neither that pairing nor a verified worktree or package reservation. The retired transient journal cannot supply
the missing identity. Current completion replay can select by Plan, allowing the report from one attempt to advance
another. Verified Git worktrees and package reservations have evidence for ordinary same-attempt recovery.
[Completion replay](../../../packages/workflow/completion-outbox.ts) ·
[Retained approval receipts](../../../src/plan-store/approval-readiness.ts) ·
[Execution handoff](../../../src/shared/workflow/execution-segment-handoff.ts)

This proposed exception to a behavior-preserving package extraction is visible only when an older completion
cannot be tied to its original attempt. A fresh lookup for an explicit operation may select the current Plan and
its valid attempt. Replaying a saved report requires proof that the report belongs to its original attempt. Finding
the current Plan or reservation again cannot supply that proof. Recovery is per Session and preserves its files and
report. The proposal calls for no bulk reset, deletion, migration, or synchronization of running hosts.

## Proposed Plans interface

Expose `checkoutPlanAccess` from `@runwield/plans/checkout-access` so Workflow and Session Runtime can select,
enter, and resume a Plan without interpreting the underlying local or managed storage state. Plans owns selection,
admission, saved continuation checks, and reads. Projects verifies the Project, repository, execution account,
and personal owner. The SSH connection authenticates managed access. Hosts supply the checkout and operation and
keep their existing handoff and Session records. [Current Project workflow access](../../../packages/plans/project-workflow-access.ts)

### Selection and admission

| Operation                                                     | Proposed contract                                                                                                                                                                                                                      |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `select(cwd, reference, expectedPlanId?, expectedProjectId?)` | Returns an opaque `PlanAccess` for a local or managed Plan. Checks the expected Project before lookup and uses an explicit Plan ID as the lookup identity. An unregistered local checkout reports how to import a Plan.                |
| `capture()`                                                   | Returns the current admission, if any.                                                                                                                                                                                                 |
| `hasCanonicalAccess()`                                        | Reports whether the admission uses canonical package publication. A retained managed checkout may have an admission and still use its original publication source.                                                                     |
| `withWorkflow(cwd, name, run, planId?)`                       | Runs within the selected workflow. An explicit ID requires the canonical owner and binds the name. Nested local calls reuse the admission when Plan and repository match. An implicit legacy call may run under its existing checkout. |
| `withAccess(cwd, access, run, planName?)`                     | Re-enters the saved admission after verifying its current owner, identity, and revision. A stale revision, mismatched identity, or archived Plan stops entry.                                                                          |
| `requiresWorkflow(cwd)`                                       | Reports whether the local canonical checkout still needs admission.                                                                                                                                                                    |

### Execution and recovery

| Operation                                               | Proposed contract                                                                                                                                                           |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readExecutionAttemptId(cwd, planId)`                   | Passively reads the current reservation ID, if any, without taking a workflow admission. Used for current lookup, never as a substitute for the identity of a saved report. |
| `captureExecutionContext(planName)`                     | Captures the admitted reservation and its frozen inputs together as `PlanExecutionContext`.                                                                                 |
| `resumeAttempt(cwd, access, attemptId, run, planName?)` | Requires a nonempty, saved attempt ID. Checks its owner and current execution before running. The same attempt can use a newer Plan revision.                               |
| `continueMissingExecution(cwd, reference, run)`         | Runs recovery when an imported attempt owns a missing checkout and reports whether the continuation ran.                                                                    |

### Reads and document discovery

| Operation                                     | Proposed contract                                                                                                                                                                                                                   |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withReadScope(cwd, run)`                     | Reads from the validated Project source. An empty Project stays unregistered.                                                                                                                                                       |
| `captureReadContext({ preserveSelection }?)`  | Returns a function for later reads. It can refresh the selection within the same Project, repository, and owner, including another worktree of the repository. With `preserveSelection: false`, it binds only the matching Project. |
| `readAdmittedDocument(cwd, access, planName)` | Reads the document for the saved identity and revision without entering or recovering execution. A local admission carries the package metadata revision. Frozen inputs use their reserved document generations.                    |
| `discoverDocumentRoot(cwd, reference)`        | Returns a `PlanDocumentTarget`, or `undefined` when the host needs its legacy lookup. The checkout command can use the result to ask for directory consent.                                                                         |

### Exported types

| Type or property                               | Proposed contract                                                                                                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PlanAccess`                                   | Opaque handle with the existing serialized shape, including admissions saved before managed adoption. Callers store and pass it back without inspecting its fields. |
| `PlanExecutionContext.packageSelection`        | The saved `PlanAccess`.                                                                                                                                             |
| `PlanExecutionContext.packageAttemptId`        | The exact execution reservation ID.                                                                                                                                 |
| `PlanExecutionContext.packageInput`            | The reference to the documents frozen for that reservation.                                                                                                         |
| `PlanDocumentTarget.path`                      | The selected document directory.                                                                                                                                    |
| `PlanDocumentTarget.missingExecutionCheckout?` | Whether its recorded execution checkout is missing.                                                                                                                 |
| `PlanAccessMismatchError`                      | Identifies a mismatch between the requested and verified Plan or Project binding.                                                                                   |

Selection waits under the catalog lock when pending recovery prevents a consistent read. Admission rechecks the
package around imported execution recovery. The recorded checkout remains authoritative until settlement transfers
authority to the package. After managed adoption, a saved local admission can resume only the original retained
attempt. A fresh connection checks the saved Project, repository, execution account, and personal owner before
reading or refreshing the attempt. An attempt that has been cleaned up, abandoned, replaced, or found inconsistent
cannot enter. A saved admission can still support a read of its original document revision when the Session has
neither an attempt ID nor frozen inputs.

The proposal keeps pathname import and callers that already hold an explicit local package binding behind a
restricted host entry. Workflow preparation and collaboration can use its local selector once the host has routed
managed access. [Current host Plan binding](../../../packages/plans/project-store-binding.ts)
