# Checkout Plan action evidence

Use `@runwield/plans/workflow-observations` to read the Plan and attempt evidence required for lifecycle actions, review continuations, and execution handoffs. Use the same entry point to compare evidence. Workflow defines action requests and result types through `@runwield/workflow/plan-actions`. [Checkout Plan approval](checkout-plan-review.md#readiness-and-execution) checks execution handoffs.

| Operation                                       | Result                                                                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadPlanActionEvidence(checkout, planId)`      | Returns the durable Plan ID, name, operational revision and status, and an explicit worktree expectation. A retained approval or in-place start also supplies its controller fingerprint. |
| `planActionEvidenceMismatch(current, expected)` | Reports the first mismatch in identity, revision, status, attempt, or controller evidence. Worktree matching checks the attempt and base fields independently of serialized field order.  |
| `observePlanAction(checkout, planId)`           | Returns the same evidence together with the selected checkout and attributes used by the lifecycle journal adapter.                                                                       |
| `readPlanActionCandidate(checkout, planId)`     | Returns the saved document and authoritative registry snapshot needed to prepare a deliberate lifecycle action. Pending controller state is handled after preparation.                    |

The reader works inside the caller's admitted Project and personal owner. Plans supplies the document and validates any saved reservation. Project Runtime supplies the registry facts. A live reservation uses its original checkout's registry, even when another linked clone asks to display the Plan. A registered worktree must belong to the corresponding repository and contain the same durable Plan ID. An active or completed attempt that still owns the execution document supplies its operational generation. With no live attempt, the saved document supplies the generation.

A confirmed missing or archived Plan returns `invalid_action` when it has no usable action source. Pending workflow preparation also returns `invalid_action` when observing evidence. An ambiguous or unreadable registry, a missing registered execution document, or a mismatched attempt returns `recovery_required` with the known entry IDs. Plans keeps a verified reservation available if projecting the saved document fails, so a linked clone can report the original attempt and registry evidence.

Candidate reads can reject if the Plan owner is unavailable, a package transaction blocks the read, or document evidence cannot establish whether the Plan exists. A mounted store must be available before its catalog can confirm absence. Reading Plan actions does not start runtime preparation, migrate a registry, record approvals, or commit a lifecycle transition. Plans retains its existing handling for blocked package transactions.

In a retained checkout, lookup checks the registered document for a reopened Plan and includes saved child Plans in its search. Recovery keeps attempt IDs that belong to the requested Plan, including attempts still in planning. A pending registry or a symbolic link in a saved child path prevents confirming absence. This also applies to links stored in a target snapshot. A package with saved documents and missing metadata is reported as unavailable by the store.

## Workflow Plan action execution

Use `@runwield/workflow/plan-actions` at the native host boundary. Workspace components can import the request and
result types. Session Runtime checks its managed operation and activation before it calls Workflow.

| Member | Inputs and results |
| --- | --- |
| `PlanActionRequest`, `PlanActionName` | Specify the durable Plan ID, expected operational revision, status, and explicit worktree expectation. Choose a manual status move, User Verification, closing without verification, hold, resume, or reset to draft. Supply the target status, verification note, closure reason, or hold reason when applicable. Workspace handles `acceptResumeWarnings` before dispatch. |
| `validatePlanActionRequest(request)` | Returns an error message for missing required evidence or action details, or `null` when the request has those fields. |
| `planActionEvent(request, attrs)` | Uses the selected Plan's lifecycle policy and metadata to return an event, its details, and a success message, or an error. |
| `executePlanAction(checkout, request)` | Validates the request, prepares the registry and Plan workflow, and reloads the current observation. Checks the expected revision, status, and worktree evidence before calling Plans' checked lifecycle operation. Reloads the Plan evidence after a successful mutation. |
| `PlanActionResult` | `success` carries the evidence read after the action. On `refresh_required`, reload Plan evidence before retrying. The response can carry an earlier observation when the commit conflicts, or evidence from the request when the managed Session generation changes. `recovery_required` carries the known registry entry IDs. `invalid_action` and `activation_unavailable` carry a message. Managed Session and Workspace hosts return `activation_unavailable` when they cannot admit the operation. |

A linked clone can display evidence from the original checkout. A lifecycle action on a live attempt requires that
checkout. A stale revision or status requests a refresh. A missing, replaced, or unexpected worktree attempt requests
recovery. Plans owns the observation, lifecycle preparation, shared locks, and checkout transaction journal.
[Action execution](../../../packages/workflow/plan-actions.ts) · [Plan action reader](../../../packages/plans/workflow-observations.ts) · [Checkout transactions](checkout-plan-transactions.md)
