# Plans and workflows

Use this file for Plan lifecycle questions. Link to these docs for depth:

- https://docs.runwield.dev/workflows/
- https://github.com/gandazgul/runwield/blob/main/docs/plan-lifecycle.md
- https://docs.runwield.dev/collaboration/

## Plan files

Plans are Markdown files with YAML Front Matter under `docs/plans/`. Child FEATURE Plans for a PROJECT Epic live under
`docs/plans/<epic-name>/` and point back with `parentPlan`. RunWield owns Front Matter lifecycle metadata; the user owns
the Plan body and review content.

## FEATURE review and execution

A normal FEATURE flow is:

1. Planner writes the Plan.
2. Plannotator opens in the browser for user review.
3. Review chat lets Planner reply or revise; approval records execution metadata and prepares the Plan for work.
4. RunWield dispatches the recorded `executionAgent`.
5. Workflow Validation runs.
6. The Plan becomes RunWield Verified only after delivery evidence and, for worktree execution, proof of merge-back.

Plannotator is the browser Plan review surface. Approve & Run authorizes execution; Approve for Later prepares the Plan
without starting it. FEATURE review exposes `executionAgent` and `collaborationRecommendation` controls.

Read a saved Plan with `read_plan`. On an Epic or Sequence, `read_plan` lists its children.
Save a draft quietly with `write_plan` and include verification in the Markdown `body`.
Put metadata under `settings` and pass the body revision from `read_plan` as `expectedHash` when replacing the
body. Submit with `write_plan` using `mode: "review"`. To review a saved Plan without edits, supply only its selector
and review mode. If a dependency is incomplete or missing, Approve & Run saves approval and explains why work did not start.

Planner and Architect can also use `write_plan` with the target's stable `id` and one cleanup mode:

- `delete`: Remove an active draft with no children, dependents, or unpublished work.
- `archive`: Move an active non-draft out of the active list and keep its status and evidence.
- `verify_and_archive`: Ask for explicit confirmation that the user verified the work and for their nonblank
  `userVerificationNote`. Record User Verification and archive the Plan. Do not claim RunWield Verification or delivery.

Use no edit fields with cleanup. The operation does not open review or start work. Archiving a parent includes its
current children. Archiving one child leaves its parent and siblings active. Restoring that child makes it a
standalone Plan with the same ID.

During review, reply in chat to explain, clarify, or ask back. Revise and submit in review mode when the answer changes
scope, behavior, a decision, or verification. RunWield keeps the same review open after a reply, including after an
Agent error or canceled turn. Canceling the review itself ends it without reopening.

Opening review or discussing a Plan preserves its status. A meaningful revision to an `approved`, `ready_for_work`, or
`ready_for_decomposition` Plan returns it to `draft`; formatting-only changes preserve the status.

Chat queues annotations, file annotations, images, direct edits, and question answers by default. Each type has an X
that excludes it from the next send without deleting it. Send accepts a message, queued context, or both. Submit answer
sends only that question's answer, marks it sent, and removes it from the queue. It is disabled while the Agent works.
The Annotations pane has Send Annotations only on a surface without chat.

After a reply-only turn since the latest revision, approval offers Ask Planner (or Architect) to update the Plan,
Approve as is, or Cancel. Approve as is continues to the existing open-questions confirmation. Remaining review context
goes with approval.

## Validation, review, and repair

Workflow Validation is local CI plus Semantic Review. Semantic Review runs in narrowing rounds, carries findings in a
Review Issue Ledger, and repairs findings in independent Engineer sessions. It does not run an automatic Plan Amendment
gate and does not silently adopt execution-worktree Plan edits. `QUICK_FIX` runs Mechanical Validation only: no
Reviewer, no Plannotator Code Review, no Plan status changes, and no merge-back.

In every Plan execution style, including restored Sessions and validation repairs, explicit user feedback that replaces
an effective Plan requirement must be confirmed through `record_plan_deviation`. The confirmed entry is saved in
`planDeviations` on the authoritative execution Plan. Semantic Review uses it over conflicting original Plan text. Work
Records list confirmed entries under `## Approved Plan changes`. Canceled, stale, unsupported, or inferred feedback does
not change the Plan. If the session is lost before the write, ask for confirmation again. If the request matches a saved
change that still applies, RunWield returns the saved entry without asking again.

In native RunWield, Planner and execution Agents can use `target: "epic"` to record an approved requirement replacement
or decisions to defer or not fix integration findings on the current Plan's saved parent Epic. Include the finding IDs
and reasons together. Later review rounds keep decided findings closed. The Integration Gate Report and Epic Work Record
list the decisions. RunWield does not create follow-up Plans for deferred findings.

Epic integration review, the Integration Gate Report, and the Epic Work Record read deviations from the Epic and its
children. The child stays the source of its entry, and RunWield does not copy entries into the Epic body. Reviewers report
each changed Epic outcome as an advisory naming its source. Unrelated defects and unmet replacement requirements remain
findings.

`codereview` controls the Code Review gate after local validation and Semantic Review pass and before merge-back: `none`
skips the gate, `ask` prompts the user, and `always` requires it.

When **Generate Manual QA checklist** is on, ordinary Epic children get an attachment after verified delivery. Repair
Plans from the Epic Integration Gate still run checks and review but get no checklist. Connect omits conversational
manual-check suggestions for those repairs.

## Statuses users see

- `draft`: Plan exists but review is not complete.
- `approved`: user approved it, but preparation is not complete.
- `ready_for_decomposition`: approved PROJECT Epic is ready for Slicer.
- `ready_for_work`: FEATURE can execute, or PROJECT Epic can offer child selection.
- `in_progress`: execution started.
- `failed`: implementation did not finish; recovery may continue or reset it.
- `implemented`: implementation finished and waits for validation or repair restart.
- Mechanical check progress is durable controller state; the Plan remains `implemented` until review passes.
- `reviewed`: review passed; human review follows the configured policy and delivery is pending.
- `validation_passed`: validation success event that moves the Plan to `verified` after required proof.
- `verified`: the reviewed work reached its target branch, or passed verification in place for a non-Git project.
- `user_verified`: User Verified; the user attested acceptance without RunWield Workflow Validation proof.
- `done_enough`: user-facing Epic outcome meaning remaining child work is intentionally deferred.
- `closed_without_verification`: terminal manual closure without validation success.
- `on_hold`: paused and resumable.

RunWield Verified means RunWield collected validation and delivery evidence. User Verified means the user recorded an
attestation note; it does not set `verifiedAt` or claim Workflow Validation passed. A `PLANNED_CHANGE` Git Plan can
finish without repository changes. RunWield shows the Engineer's completion report and asks the owner to confirm.
**Mark verified** saves User Verified without Project checks, reviews, or publication. **Send follow-up to Engineer**
resumes work. **Come back later** or cancel leaves the Plan Implemented. Continue validation to return to the question.
If repository files change before RunWield saves the answer, normal validation runs.

## `wld load-plan`, Epics, and Slicer

`wld load-plan <name-or-path>` loads a saved Plan, resumes work, reopens review, or starts recovery based on status. It
is Epic-aware: loading an approved or decomposing PROJECT opens Slicer; loading a ready Epic offers child FEATURE
selection; loading a child follows the normal FEATURE path.

A PROJECT is an Epic container. Slicer is the interactive PM/lead-engineer pseudo-Agent that helps split it into child
FEATURE Plans under `docs/plans/<epic-name>/`. After a child FEATURE verifies, RunWield can continue the parent Epic in
strict child order. The chain stops at the first child that is on hold, needs recovery, has unmet dependencies, has an
unsupported status, or needs user planning/approval.

## Recovery

After confirmed delivery, RunWield removes a clean Plan worktree and its merged local branches. It keeps the landing
branch, including a Plan Branch for your merge or pull request. Local work stays in place, and a cleanup warning does
not change a Verified result. Set `cleanupMergedWorktrees` to `false` to keep the Plan worktree and branches.

Use `wld plans doctor` or `wld plans doctor --check` to list delivery leftovers without changing files. Run
`wld plans doctor --repair` to remove safe leftovers from active and archived delivered Changes and restore a missing
Project marker. Repair skips Plans in use. Both modes respect `cleanupMergedWorktrees` for Plan worktrees and branches.

## Work Records

Work Records are Markdown summaries in the personal Project store. Eligible completed standalone Plans, Sequence
children, and Epics get a record by default. One Epic record covers its children and lasting repair lessons. Automatic
recording and `wld wr backfill` skip Epic children. `wld wr retry <plan-name>` records the named Plan, including an Epic
child. A recording failure does not undo delivery.

## Shared Spaces

`wld plans share|pull|push|unshare` use remote-canonical encrypted Shared Spaces for collaborative planning. Sharing
takes a Shared Plan Lock that blocks normal local mutation. `share` prints reviewer and maintainer URLs once. `pull`
imports remote revisions or comments, `push` publishes the accepted local revision, and `unshare` destructively deletes
the remote Shared Space and clears local sharing metadata.
