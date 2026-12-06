# Project and checkout Plan lifecycle

Plans owns named lifecycle transitions for registered Projects and checkout workflows. It binds the Plan owner,
selects the existing source, checks the presented generation, and commits through the existing event, archive,
and review operations. Workflow chooses when to ask for a transition. The Plan store owns document, history,
and artifact reads, and Git and Session effects stay with their existing owners.
[Plans entry point](../../../packages/plans/project-lifecycle.ts) ·
[Project Plan store](../runwield-package-architecture.md#project-bound-plan-store)

## Project lifecycle

Call `openProjectPlanLifecycle(projectId, options?)` from `@runwield/plans/project-lifecycle`. Pass the same
`ProjectId` and owner options used for `openProjectPlanStore`. The handle exposes the bound `projectId`.
Opening verifies the current authority. Operations recheck it and fail if the Project or personal owner changes.

| Options         | Authority                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Omitted or `{}` | Resolve the Project through the existing registration or its personal Plan owner.                                                                                              |
| `{ registry }`  | Resolve through the trusted `ProjectRegistry` supplied by the application.                                                                                                     |
| `{ admitted }`  | Reuse an already admitted `ProjectStoreIdentity`, including a linked checkout or a personal owner without a local checkout. The admitted identity must belong to this Project. |

`registry` and `admitted` are mutually exclusive. Managed sessions use the existing authenticated owner and
mounted store. Opening verifies the existing admission without creating a Project or initializing Plan storage.
[Owner options](../../../packages/plans/store.ts) · [Binding implementation](../../../packages/plans/project-store-binding.ts)

| Method                                                         | Request and result                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `applyEvent(planId, { event, expectedRevision, details? })`    | Takes an exact Plan ID, saved revision, and a named basic event. Optional details carry evidence for that event. Plans takes its own clock and current metadata. Returns the Plan ID and committed revision.                                                                                                                                                 |
| `applyEvent(planId, { event, displayedVersion, ...decision })` | Takes `review_approved` or `review_feedback` and the version retained when the individual Plan or complete Sequence was displayed. The decision can carry edits, questions, annotations, attachments, an approval action, and per-Plan Sequence edits. Returns the review outcome and available committed revision, or cancellation or recovery information. |
| `archive(planId, { expectedRevision, reason?, force? })`       | Moves the Plan into the archived catalog using the observed active revision. The optional reason accompanies the archive and the force option uses the existing archive rules. Returns the same Plan ID and the archive revision.                                                                                                                            |
| `restore(planId, expectedRevision)`                            | Uses the observed archive revision, restores the saved name and identity, and returns the same Plan ID and the restored revision. Read an archived revision through `store.readArchived(planId)`.                                                                                                                                                            |

[Event, decision, and result types](../../../packages/plans/lifecycle.ts) ·
[Checkout Plan review decisions](checkout-plan-review.md) · [Checkout Plan archive](checkout-plan-archive.md)

A Project event on an imported Plan with a live retained execution returns the Project revision derived from
the document and controller generations committed in that checkout. Later edits produce their own revision when
read through the store.

## Checkout lifecycle

Use `checkoutPlanLifecycle` from the same entry point when a command or workflow starts with a checkout.
These operations keep the selected canonical package or original retained Plan. The checkout or linked execution
root is still checked against the recorded identity and revision when the caller acts after a prompt.

| Method                                                      | Request and result                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open(cwd)`                                                 | Uses the existing checkout admission and returns a Project lifecycle handle or `undefined` if no Project is admitted. A validated retained checkout can settle its own displayed review. Canonical Project writes require the canonical owner.                                                                                          |
| `observe(cwd, plan)`                                        | Takes `planName`, `attrs.status`, optional `attrs.planId`, and an optional loaded `revision`. Reuses a supplied revision. Otherwise it passively reads the selected document and checks the status and supplied ID. Returns the observed name, optional ID, exact revision, and status for a later action.                              |
| `applyObservedEvent(cwd, observed, event, details?)`        | Checks the observed revision and applies a named basic event to the selected source. Resolves when the event commits.                                                                                                                                                                                                                   |
| `commitObservedEvent(cwd, observed, event)`                 | Requires a durable observed Plan ID and returns the committed Plan ID and generation. Readiness uses the receipt for the subsequent execution handoff.                                                                                                                                                                                  |
| `applyObservedEventAndRead(cwd, observed, event, details?)` | Returns the resulting Plan attributes. For a canonical result it verifies the readback against the committed revision. For a retained result it returns the attributes from the event writer.                                                                                                                                           |
| `applyWorkflowEvent(request)`                               | Takes `cwd`, `planName`, a basic `event`, and optional `currentStatus`, `details`, `expectedRevision`, and `expectedPlanId`. Applies the named event inside the selected execution or retained checkout and returns the committed attributes. Review decisions use a retained display through the Project lifecycle or checkout review. |

The checkout observation carries the revision that was presented, even when the action runs after a confirmation
or from a linked worktree. Ordinary retained metadata events preserve a later body edit when Plans can prove
the front matter is byte-identical. An unknown revision requires exact document bytes. Approval and feedback
keep the exact displayed review as their authority. Events, history, and controller effects use the existing locks
and journal. Approved review recovery can return its original committed generation after an interrupted reply.
Checkout observation does not prepare a workflow or capture new execution inputs.
[Plan lifecycle policy](../../adr/003-plan-lifecycle-event-module.md)
[Checkout lifecycle request types](../../../packages/plans/project-lifecycle.ts) ·
[Checkout Plan locations](checkout-plan-locations.md) · [Checkout transactions](checkout-plan-transactions.md)
