# Workflow Validation Authority

Workflow Validation never chooses truth from the most convenient copy. Each fact below has one durable owner. Agent
reports, Session objects, progress panels, and Workspace/TUI records are inputs or projections; they cannot advance Plan
Lifecycle, close Review Issues, move a target branch, or authorize cleanup.

## Authority matrix

| Fact                                                                           | Durable owner                                                                                                                                             | Read/resume rule                                                                                                                       |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Plan definition and lifecycle status                                           | Saved Plan in the personal Project store                                                                                                                  | Read the saved Plan by ID. Resolve its checkout separately.                                                                            |
| Human planning policy and history                                              | Plan document: identity, classification, execution policy, intended `targetBranch`, relationships, holds, Plan Deviations, archive and verification notes | Preserve the body and human fields. Derive summaries from Context.                                                                     |
| Owner Finding Decisions                                                        | Saved parent Epic's Plan state                                                                                                                           | Apply to open Epic integration findings by ID and title.                                                                             |
| Next operation, saved decisions, remaining permission, and completion receipts | Saved Plan `validationCheckpoint`                                                                                                                         | Reopen with the current writer and revision; check the execution, approval, candidate, and request identity before applying an answer. |
| Cumulative validation counts and numeric review rounds                         | Saved Plan `validationCounts`                                                                                                                             | Update in the same revision-checked write as the transition that records the operation. Removing a checkpoint does not clear counts.   |
| Review Issues and semantic repair generation                                   | Temporary ledger and repair fields in the Validation Checkpoint                                                                                           | Consume matching repair completion once. A new ledger does not match old issues by title.                                              |
| Code Review decision                                                           | Validation Checkpoint, and Delivery Report after delivery                                                                                                 | Reload the saved decision. Closing a browser does not approve.                                                                         |
| Worktree identity, path, branch, target and baseline                           | `.wld/internal/worktrees.json` and Git                                                                                                                    | The registry is the owner, not a value to compare against Plan YAML. Verify actual Git facts before a destructive action.              |
| Mechanical repair result                                                       | Structured isolated Agent result                                                                                                                          | Rerun CI after completion; after process loss rerun checks, never replay an Agent turn.                                                |
| Publication phase and target movement                                          | Registry publication record and local/remote Git refs                                                                                                     | Reconcile idempotent effects from Git; retain the attempt until publication and cleanup are proven.                                    |
| Completed implementation stamp                                                 | Committed Plan `validatedCommit` and `deliveryBranch` (legacy fallback: `targetBranch`); Git ancestry                                                     | Completion remains recognizable without controller records. Non-Git completion uses Plan status.                                       |
| Intermediate delivery evidence and workflow timestamps                         | Validation Checkpoint; implementation and delivery commits in Git                                                                                         | Runtime receipts do not become Plan Front Matter.                                                                                      |
| Interrupted lifecycle transition                                               | Controller/Plan transition journal                                                                                                                        | Restore only writes owned by the transition. Include controller state when proving rollback or restart safety.                         |

The Plan's `targetBranch` records the source and intended onward destination; `deliveryBranch` records the actual
landing. A publication attempt's own `targetBranch` names that actual landing. Use the recorded delivery branch when
proving completion, falling back to the Plan's `targetBranch` only when `deliveryBranch` is absent. Confirmed delivery
to a Plan branch does not prove an onward merge to the intended destination.

## Typed inputs

The workflow distinguishes these inputs before choosing a lifecycle event:

- command execution produces a structured CI result;
- accepted `review_complete` calls contain approval, stable Review Issues, and non-blocking advisories;
- repair completion contains a consume-once repair generation and an untrusted per-item report;
- publication returns committed, rolled back, blocked, or needs recovery, retaining the typed cause;
- user decisions are explicit interaction outcomes, including stop, cancel, and confirmed Plan Deviations;
- host-turn continuation supplies a typed resume input to the validation supervisor: a request identity and either a
  reviewer outcome with recorded diff-coverage spans, a user decision, or a repair completion report.

Error text is for people and diagnostics. It is not a lifecycle discriminator.

Plan Engineer and Frontend Engineer use `record_plan_deviation` during active execution. In native RunWield, Planner
and execution Agents can also target the current Plan's saved parent Epic. The owner confirms any requirement
replacement and any Epic finding decisions in a dedicated prompt. RunWield checks the saved revision and uses the writer
for the target Plan. Only saved entries grant authority. A retry recognizes a saved replacement and can confirm and
save any missing finding decisions without duplicating the replacement.

The Epic owns its Finding Decisions separately from the validation checkpoint. The gate applies them to open ledger
items with the same ID and title. Later reviewers cannot reopen those items. Semantic Review uses confirmed replacements
over conflicting original text. Epic integration review, the Integration Gate Report, and the Epic Work Record read
Epic and child deviation entries from the source Plans. The Epic body contains no copy of child entries.

### Continuation without a Session

The host continuation and Core Sessions use the same Validation Checkpoint, supervisor, and delivery gates. Without
a Session, the supervisor returns one reviewer, repair, decision, or Recorder request instead of waiting in process.
Loading an Implemented Plan selects the Plan. The supervisor reads the checkpoint to decide what happens next.

A reviewer request binds the attempt, validation generation, semantic round, review mode, correction count, and hash of
both the full and repair diffs. The engine checks this identity against the current Git diff before accepting an
outcome. It rebuilds inspection from recorded read spans and rejects paths, scopes, or byte ranges outside that diff. A
host claim cannot replace observed diff reads, close Review Issues, or bypass the existing review gates. Corrections and
user choices are saved in the Validation Checkpoint. Each new decision wait has its own identity; an old answer cannot
apply to a new wait with the same prompt.

Repair completion records a matching repair generation before validation resumes. A fresh process can consume a saved
completion and apply the Project’s validation mode. Replaying the completion starts no extra check and adds no counts.
When the full command fails after the third automatic repair, the checkpoint saves the failure, its available log and candidate, and
a pending decision. The next call presents that decision before CI or Agent activity. **Continue validation** authorizes
one extra CI repair, one extra AI review, and its repair beyond the independent automatic allowances. **Send follow-up
to Engineer** authorizes only the requested repair and its check. **Come back later**, cancel, and blank instructions
preserve a resumable decision. Ordinary chat cannot grant permission. After CI passes, Code Review can take over at
the AI review limit. Continuing again replaces the remaining permission; it never adds more to an earlier choice.

Attached status checks the same durable operation holder and settlement evidence as operation admission. An unsettled
holder projects `validation_running` before any pending host action, with its operation ID, start time, and the latest
available checkpoint phase. Inspection never clears the holder, advances validation, or treats elapsed time as proof
of interruption. A settled or dead holder permits the existing recovery path and original operation-ID replay.

At the repair limit, RunWield saves the latest CI failure and keeps the checkout. A new repair receives the latest saved failure and any user instructions. After CI repair, a Plan runs the full Verification Command when checks are enabled. Turning checks off lets validation
continue without another check or repair.

Run `bun scripts/connect-codex-validation-acceptance.ts` to qualify the installed Codex plugin through native MCP in a
disposable repository. Add `--core <compiled executable>` to qualify a frozen compiled candidate without replacing the
user's installed Core. It holds real CI at an external boundary, checks read-only active status and replay, exhausts
distinct failures, and interrupts the host before recovering. It stops at the reviewer handoff and does not claim
model-dispatch or publication acceptance. Summary, response, and timing evidence are saved in the printed directory.

### Session completion events

Every Agent-owned workflow step ends through its accepted completion tool. The validation owner registers its listener
before dispatch, accepts only events from that invocation, then stops the producer before starting the next phase.
`task_completed` ends repairs; `review_complete` ends code review; `qa_checklist_generated` ends Epic child QA;
`manual_qa_completed` ends standalone Plan and Quick Fix QA; `work_record_completed` supplies Work Record sections.
Closing prose, returned tool-result transcripts, and backend shutdown are never completion evidence. Backend failures
use structured error results and do not consume semantic review rounds.

Concurrent isolated Agents carry their own tool-event source through the invocation. The visible Agent/footer stack is
not used to decide which Agent completed a step. Stopping an Agent after accepted completion does not emit a terminal
error or clear the validation reports.

The outer driver continues only when a phase returns an explicit continuation decision. Stop, cancel, and incomplete
Agent turns remain paused regardless of the wording of their messages. Canceling human review does not waive it. Any
Engineer repair invalidates prior validation before dispatch, so fresh CI must pass before review or publication. After
the third CI repair, CI runs once more; a failure pauses before a fourth repair, while success continues normally.

Recoverable stale-write conflicts reload the Plan and Validation Checkpoint and retry within a bounded attempt. Other errors
pause without discarding the accepted completion receipt. Detailed diagnostics go to
`~/.wld/debug/validation-errors.jsonl`, not the terminal. After restart, Engineer follow-up rebuilds context from the
saved Plan, repair report and Review Issues.

## Mechanical repair completion and restart

CI repairs run in isolated Reviewer-Feedback Engineer turns. When such a turn accepts `task_completed`, it publishes an
owner-scoped Workflow Tool Event to the live validation owner. That owner claims the event once and immediately reruns
Mechanical Validation. The result is not a root Session Task Completion journal entry, so the root Agent Handler cannot
claim or acknowledge it.

Before the first dispatch, RunWield checks that the candidate still matches the saved repair. If the candidate changed,
RunWield checks the updated work instead of sending the old instructions. After dispatch, edits do not count as repair
completion. RunWield resumes the repair and accepts only its matching completion. Rebinding a repair to another Session
does not start a new counted operation. After a completed repair, the checkpoint identifies a check that is due, even if
Plan validation still records the earlier failure.

The Validation Checkpoint owns `fullCheckTree`, the candidate tree of the last passing full check. In `auto`, review
repairs select tests against this tree, including changes from earlier repairs. A failed or skipped check, or an
independent candidate change, clears the tree. `full` always uses the full Verification Command; `off` skips the check.
An exhausted failed check waits for a decision unless checks are now off. If the work changes before an answer is applied, RunWield checks the new candidate. A stale answer
cannot dispatch the old repair or restore automatic allowances.

## Counts and reports

The Plan saves each completed full or affected check, started CI or AI repair, and accepted AI review with the
checkpoint transition that records the operation. Skipped checks add no count. The required diff scope determines whether a review is full or short.
The temporary ledger classifies blockers from accepted evidence by issue ID: new, still failing, or reopened.
Confirmed fixes and advisories do not add to either findings or recurrences.

The counts survive checkpoint removal, retained-work replanning, and publication. A reset in progress preserves the
counts. Only a successful destructive reset to draft clears them. Deleting the Plan removes its metadata. The saved
Delivery Report presents the same counts and log references after worktree removal. Usage measures the same operations
when collection is enabled, independently of the Plan counts. It does not backfill a missed observation, gate delivery,
or remove observations when a Plan is reset or deleted.

## Recovery invariant

After process loss, RunWield reads the execution Plan for every registered live attempt, the saved Plan's Validation
Checkpoint, worktree registry publication record, local and remote Git facts, Review Issue state, and non-publication
lifecycle journals. Those sources must produce one safe next action. If they conflict and no recorded proof establishes
the newer state, RunWield preserves the candidate and fails closed with concrete recovery actions. It never asks an
Agent to edit Front Matter, the worktree registry, a Review Issue, a phase counter, Delivery Evidence, or a lifecycle
journal. Publication never uses a lifecycle journal: its one mutable authority is the compare-and-swap publication
record, reconciled against Git.

The saved Project owns Plan metadata. The primary checkout can be dirty, missing a Markdown copy, or contain a stale
copy without changing the saved approval or Validation Checkpoint. A Plan's checkout record identifies which files the
supervisor checks.

## Relationship to focused validation Plans

This authority model consolidates the boundaries created by the earlier self-healing work without replacing its focused
follow-ups:

- `make-workflow-validation-self-healing` supplies the single supervisor, durable phase checkpoint, Plan doctor, and
  plain recovery surface used here;
- `resume-validation-after-repair-completion` owns the general Session task-completion journal; semantic repair now adds
  its attempt-scoped checkpoint receipt before that completion can restart checks;
- `classify-validation-operational-errors` remains focused on failure classification rather than canonical state
  ownership; and
- `deepen-golden-tui-validation-workflow-coverage` remains presentation-level scenario coverage and never becomes a
  workflow authority.

No focused Plan is superseded merely because it touches the same files. Duplicate decision paths should be removed only
when their behavior has equivalent coverage through the canonical boundaries above.
