# Checkout Plan review decisions

Use `@runwield/plans/retained-plan-review` to open or refresh an individual Plan or a complete Sequence and receive the
opaque version of the displayed documents. Use `@runwield/plans/checkout-plan-review` to submit decisions, recover
accepted answers, or continue an approved Plan into readiness. The Project lifecycle binds its existing owner
before invoking the review. Workspace, terminal review, Attached, and native Session Runtime use the same Plans
owner. Review and refresh use the admitted package, including during imported execution. A retained display is
frozen decision evidence. The Session owns interaction and Agent dispatch.

## Decisions and receipts

| `checkoutPlanReview` operation                                              | Input and result                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accept(cwd, displayedVersion, decision, submission?)`                      | Accepts one final individual or Sequence answer against the exact display. Validates the answer reference when supplied. Returns the accepted result and workflow handoff, or the reason the decision could not be applied.                                                |
| `converse(cwd, displayedVersion, decision)`                                 | Applies a conversation turn against the retained display. A conversation can save edits or feedback. It carries no approval.                                                                                                                                               |
| `applyProject(projectId, cwd, planId, request)`                             | Applies a final decision in the admitted Project lifecycle. Checks the Plan and retained display and returns the Project lifecycle result.                                                                                                                                 |
| `applySequence(cwd, displayedVersion, decision, documentRevision?)`         | Applies a complete Sequence decision or conversation turn. With a newer displayed revision it first checks for an accepted retry, then re-reads the Sequence and checks the complete revision before applying new edits. Returns the workflow handoff when work continues. |
| `recoverNativeSequenceHandoff(cwd, parentId, planName?)`                    | Recovers the original Run answer before the tool processes fresh authoring inputs. Completes an interrupted accepted write when needed.                                                                                                                                    |
| `prepareNativeSequenceHandoff(cwd, submission)`                             | Validates the current Run receipt and family. Keeps the handoff pending until its authorized attempt starts and retires it if the decision is superseded.                                                                                                                  |
| `prepareAttached(cwd, planId, request)`                                     | Applies a bound review for the current Attached round. For an approved individual Plan it keeps approval and readiness under the same owner locks and returns the resulting controller revision.                                                                           |
| `parseAnswerReference(reference)`                                           | Validates the persisted or live answer reference shape. Callers recover the decision separately to verify its durable proof.                                                                                                                                               |
| `recoverAccepted(cwd, submission, planName?)`                               | Uses the exact submitted reference to recover its saved outcome and handoff. It can finish a journaled write that was already accepted. The optional name helps locate the retained checkout during recovery.                                                              |
| `recoverSubmitted(cwd, submission, decision)`                               | Checks that a retried answer matches the submitted digest before recovering it.                                                                                                                                                                                            |
| `recoverResult(cwd, reference, decision, live?)`                            | Replays the completed result for an operation and matching decision. An authenticated live display identified by `LivePlanReviewReplay` can resume an interrupted write it already admitted. Returns a public result.                                                      |
| `hasCommittedAnswer(cwd, projectId, reference, documentRevision, decision)` | Checks the canonical owner's receipt and result for that exact answer after the live interaction. Reads without starting or resuming a decision.                                                                                                                           |

`AcceptedPlanReview` includes the workflow handoff needed by native or Attached consumers. A public lifecycle
result carries the reviewed Plan revision and the decision outcome. `ReviewDecision` describes the submitted
individual or Sequence decision. `PlanReviewOperationReference` identifies its Plan and operation for receipt
lookup. Both types are also available through the retained review entry point. `ReviewAnswerReference` adds the
display revision and answer digest so a Session can recover the original answer after restart. For a retained checkout, recovery settles a verified accepted
journal for the same parent identity before reading the current approval. A receipt written by an older client
can still replay through its matching operation. Confirming an exact managed answer requires the
separately retained submission proof.

Completed replay verifies the registered operation, Plan, submitted decision digest, committed revision and
result hash. Managed replay uses the same result checks after authenticating the submitted answer. For receipts
without a result hash, exact replay checks the outcome and feedback against the authenticated original decision.
An older individual feedback or conversation turn can replay its exact public outcome from the registered
receipt, original answer and committed revision. It carries no execution authority. An older individual
approval also needs its retained controller proof and the document at the committed revision.
An older Sequence result needs the matching operation, Plan, decision digest and revision. Exact replay can
confirm the Sequence decision and its overall feedback. Per-tab feedback includes displayed Plan names, and a
Sequence workflow needs the original dispatch data for execution or continued planning. Those fields require
an intact result hash on replay. RunWield can finish an interrupted write and retain a missing result hash from a
verified owner checkpoint that records it. When proof is unavailable, replay leaves the saved records pending
without making another decision.

Plans holds the owner locks while recording individual or whole-Sequence decisions and their recovery evidence.
A retry with the same display and decision keeps the same operation. Explicit refresh binds new content to a new
operation only after owner validation. Review evidence and the saved receipt decide which continuation is available.
The browser sends its existing displayed revision and answer. Plans retains a handoff when it accepts a
verified final Approve & Run for a Sequence. Direct terminal review, `plan_written`, Workspace, and Attached
use the same approval operation. A fresh or resumed Session can recover the accepted answer without asking
again or relying on the original transcript when the request selects that Sequence or its authorized child.
A new Router request starts its own planning turn. An explicit Review Plan action opens the current family,
including when an earlier Run handoff is still pending. The review uses the outcome from its own interaction.
A Planning Agent's `plan_written` submission can retry an accepted handoff. A managed recovery continues the
recorded submission. When a named resume transfers a handoff to a new Session, it records the exact
owner-returned answer before execution so that Session can recover an interruption.

A Planner or Architect request may carry a Plan name and an intent. The default `plan` starts the requested
planning turn. `review` handles a re-review request or user feedback and records a review association when the
Plan is known. `resume` can consume a pending Run for the named Sequence or its authorized child. If the named
Plan has no saved Run, the Planner or Architect continues the requested turn. A superseded Run reports that
the approval is no longer current. Send Back, imported revision requests, and new Router requests open their
requested planning turns.
Approve for Later and final feedback supersede a pending Run. Conversation keeps approval when it leaves
reviewed meaning unchanged. A Session can consume the live event while the Plan remains ready, for example before
non-Git consent. The start consumes the durable handoff under Plans' owner locks using the approval operation
as the attempt identity. A retry can resume that attempt even if Git preparation stopped before the worktree
registry was written. The package reservation identifies the original attempt and normal execution preparation
reconciles the checkout. A superseded handoff cannot start a new attempt. Earlier receipts and existing
transcript events remain readable as history.

The committed result retains the meaning of every saved member, including edits accepted in the approval. Plans
checks the current authority and the complete family before a new execution start. A saved family uses package documents. Deliberate execution admission separately checks the original attempt. Non-Git consent is collected
before the start acquires the family locks. Plans checks the family again under those locks and holds them through
the start commit. It supplies fresh execution guards under the owner lock when only bookkeeping changed. Workflow
checks reviewed meaning and uses the latest storage revision at admission. Session and Attached keep the accepted
answer pending when Plans cannot read approval authority, including a missing authority file for a completed Run.
A cold submission or named resume may have only a Plan name. When authority is missing, any verified historical
approval for that Plan can establish that the file is required. Plans verifies that the current authority, receipt,
and result identify the same Plan and operation and that the pending answer matches the owner’s saved digest.
Mismatched or unavailable evidence keeps recovery pending. A result that claims a different Plan leaves the original
registered approval pending. The operation registration records the Plan identity when
the approval settles. This existing registration lets cold recovery recognize missing evidence even if the authority,
receipt, and result are all unavailable. Older registrations contain only a digest. A cold retry of an older approval
needs a surviving Plan-bound Sequence result or native Run receipt to identify the missing evidence. By-reference
execution requires the receipt or its accepted owner journal to bind the complete result, including the reviewed
parent, ordered family, and selected child. An older receipt without a current-approval pointer can authorize
only the exact recorded family revisions, when the complete result has a verified hash and there is no competing
review evidence for that Plan. Historical display of an unsigned decision leaves dispatch pending. A subsequent
read can continue with the same operation when the original authority is available.
An independent reservation on any family member supersedes a new Run, even if that reservation has no worktree
registry entry yet. Only the selected child can continue the admitted operation's own reservation.
An explicit named resume can select the Sequence or its approved child from the primary checkout. Plans reads
the registered planning document root when that checkout owns the saved family. The Session keeps a reviewed
base for each member. If a later group review submits a meaningful child edit from that registered checkout,
Plans reopens that exact child at its current revision. Canonical package review compares ordinary Markdown
by its reviewed meaning, including protected code and explicit line breaks. A new attempt retains the current exact
bytes under the same owner admission. Status and approval reads compare current evidence without capturing inputs.
The cached catalog and triage summary field is excluded from reviewed meaning because
the existing Plan review renders the Plan body, which still includes any summary the author writes as prose.
Older reviewed-definition digests remain readable when their original input can be verified. Older decision
receipts can continue only while their exact saved family evidence still proves the handoff.

## Readiness and execution

| `checkoutPlanApproval` operation                                                                  | Input and result                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `finishReadiness(cwd, planName, accepted, reviewOperationId)`                                     | Finishes or recovers the same readiness transition for an accepted individual approval. Returns `AcceptedPlanReadiness` with the current workflow evidence and available controller proof. Rejects a superseded generation.              |
| `finishRetainedExecutionStart(request)`                                                           | Completes the retained start for the specified approval and stable in-place attempt. Fresh starts require the exact ready Plan revision and the expected controller proof when available. A retry can return the original start receipt. |
| `establishRetainedInPlaceAttempt(cwd, planName, planId, attemptId, revision, controllerRevision)` | Starts tracking a newly requested in-place handoff on the checked Plan and controller generation.                                                                                                                                        |
| `isRetainedExecutionCurrent(plan, reviewOperationId, attemptId?)`                                 | Checks whether the observed in-place Plan and controller still identify the accepted start and, when supplied, its original attempt.                                                                                                     |
| `isSequenceApprovalCurrent(sequence, plan)`                                                       | Checks the ready child against the Sequence handoff's accepted identity, revision, and controller evidence.                                                                                                                              |
| `readSequenceHandoff(cwd, parentName, sequence)`                                                  | Checks the saved child and current meaning of the complete family when the receipt proves it. Uses the exact saved revision for legacy receipts. Returns action evidence and verified documents. Read errors propagate.                  |
| `readSequenceApprovalByReference(cwd, reference)`                                                 | Rechecks the latest accepted operation and family. Returns fresh guards for equivalent meaning. Missing required authority and temporary read failures propagate as errors.                                                              |
| `withSequenceExecutionApproval(cwd, reference, start)`                                            | Checks the current authority and holds owner admission while Workflow starts the selected child.                                                                                                                                         |
| `readExecutionEvidence(cwd, planName, approval)`                                                  | Loads the approved execution generation while its saved Plan and optional worktree and controller guards still match the receipt.                                                                                                        |
| `controllerEvidenceFor(attrs)`                                                                    | Computes the controller fingerprint used to compare a current retained Plan with its saved approval.                                                                                                                                     |

`AcceptedPlanReviewSupersededError` reports that a decision was saved but the accepted generation can no longer
authorize work. `RetainedPlanReviewWriteInterruptedError` lets the interaction preserve a pending answer while
Plans recovers an interrupted retained write. `SAVED_APPROVAL_CHANGED` is the shared message for a saved approval
that needs the user to reopen the current Plan.

[Plans interface](../../../packages/plans/checkout-plan-review.ts) ·
[Retained versions](../../../packages/plans/retained-plan-review.ts) ·
[Checkout transactions](checkout-plan-transactions.md) ·
[Native Session interaction](session-live-transport.md#review-evidence-and-compatibility)
