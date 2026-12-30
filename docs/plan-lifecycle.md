# Plan lifecycle

A Plan has one current Markdown body and one metadata record. The [lifecycle](../packages/plan-lifecycle/index.ts)
decides how events change the state. The [Plan Store](../packages/plan-store/index.ts) checks the caller's writer,
loads dependencies, and saves the result through the Project's storage adapter. Workflows run the Agents, Git
operations, and validation checks that produce those events.

## Plan body ownership and external adoption

Edit `body.md` in your editor, or use `wld plans import <file-or-folder>` to start from existing Markdown. Import
leaves the source in place. Repeating an import of the same source keeps the saved Plan and its edits.
RunWield assigns an ID on the first import or write. A rename changes the display name and keeps that ID.
A new Plan with the same name as a sibling receives a suffix such as `-2`.

The filesystem adapter stores a Plan under `~/.wld/projects/<project-id>/plans/<name>/`. The file
`<plan-id>.json` holds the ID, type, settings, dependencies, and current state. Markdown that looks
like front matter stays part of the body. An Epic or Sequence can have a `children/` directory. Each child
has its own body, metadata, ID, and writer. Children cannot contain other Plans.

The checkout's `.wld/project.json` identifies the saved Project. If the marker disappears, RunWield looks
for a matching Project before creating an ID. A copy of the saved Project carries its Plans, Work Records,
Sessions, attachments, and registry. The registry links each Plan to a worktree and Sessions. Listing the
Plan folders tells RunWield which Plans exist. A Project can have Plans before it has a worktree or Session.

## Approval and editing

The user approves the body. RunWield computes an [approval hash](../packages/plan-lifecycle/approval-hash.ts)
from Markdown structure. Line endings and ordinary paragraph wrapping can change without another approval.
Changes to a link destination, code block, or list structure can change the meaning and require confirmation.
RunWield reads current run settings as needed. Changing settings or recording progress leaves approval intact.

When an Agent updates a draft for review, Plannotator can compare the current body with one previous draft.
A new revision replaces the comparison copy. Approval clears it. A direct edit in an editor has no such
comparison. RunWield shows the current body and asks whether to accept a material change. Acceptance records
the previous hash, new hash, and reason. Declining puts the Plan on hold and preserves the current text and
previous approval. The hashes cannot restore an earlier body.

Read with `read_plan`. Save a draft with `write_plan`, or submit changes or the saved Plan with `mode: "review"`.
Only review emits `plan_review`. A replacement body requires the exact revision from the reader as `expectedHash`. This check prevents an older editor from overwriting
a newer save, even when the edit only changed formatting. A Sequence review checks the membership, writers,
and displayed versions of all documents before it applies the first change.

## Product-origin Plans

A Plan created by `product-planner` carries `productOrigin: true` and typed versioned product-planning metadata
(`product.phase`: `product`, `technical`, or `submitted`). Reopening after acceptance returns `product.phase` to
`product` and records `lastReopenedFromRevisionId`. Ordinary technical Plans need no product history. Adding a
prototype alone does not create product origin.

The editable `## Product Agreement` section is hashed together with stably ordered active `PrototypeRevisionRef`s via
`productAgreementHash` (distinct from `planRevision` and `approvalHash`). Accepting a product revision writes a
digest-addressed snapshot (`readProductAcceptance`) and preserves `status: "draft"`. It never authorizes execution or
decomposition.

Submitting a technical Plan (`submitTechnicalPlan`) requires the current accepted product revision, valid structure,
and the chosen destination Agent's (`planner` or `architect`) live trusted submission turn. Same-ID `change` → `epic`
conversion is permitted only through `submitTechnicalPlan` (Architect only, exclusive `"catalog"` lock, no parent or
children).

`evaluateProductEligibility` in `@runwield/plan-lifecycle` enforces product readiness across approval, deviation,
multi-document review, manual advancement, preflight, execution start, resume, decomposition, Connect coordination, and
Epic decomposition. Reopening a product agreement blocks new approvals and starts while allowing already-running work
(or work held from `in_progress`) to survive unless product history is invalid.

## Statuses

| Status                        | Meaning                                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| `draft`                       | The user and planning Agent can revise the body.                                                      |
| `approved`                    | The user accepted the current body.                                                                   |
| `ready_for_decomposition`     | Slicer can split the approved Epic into child Plans.                                                  |
| `ready_for_work`              | Execution can start once every dependency is complete.                                                |
| `in_progress`                 | RunWield started an attempt. The metadata can include progress and the execution baseline.            |
| `implemented`                 | Implementation finished. Validation may still need work.                                              |
| `reviewed`                    | Review passed. Check publication separately.                                                          |
| `verified`                    | RunWield confirmed validation and delivery, including in-place completion for a non-Git Project.      |
| `user_verified`               | The user recorded a verification note. This counts as completion without claiming automated delivery. |
| `on_hold`                     | Work paused. The Plan remembers the previous stage.                                                   |
| `failed`                      | Execution stopped and needs recovery.                                                                 |
| `closed_without_verification` | The user ended work and recorded a reason. This does not satisfy dependencies.                        |

A dependency refers to the other Plan's ID. Both verification outcomes satisfy a dependency and count toward
parent progress. Passing validation alone leaves dependents blocked. A new Plan with the same name cannot
take the place of a missing dependency.

An approved, active Sequence with at least one child becomes `verified` when every current child is RunWield Verified.
The Sequence does not run validation or publish separately. If all children are complete and at least one is User
Verified, RunWield shows **All children complete** without changing the Sequence to `verified`. A child closed without
verification blocks both outcomes.

## Work, review, and delivery

One client can write a particular Plan at a time. Other clients can read it and work on unrelated Plans or
siblings. If a writer crashes, reopen the Plan and confirm takeover. An earlier writer can no longer save or
release the replacement lock. The lock protects against accidents. Anyone with write access to the personal
store can edit its files, so protect the folder and its backups.

Planning in a Git Project starts in a worktree at the committed tip of the branch where you started. Your pending
application edits stay where they are. A draft save links the worktree to the Plan. You can switch your own checkout
or restart RunWield without changing the saved target or planning files. A Plan or Project target you specify overrides
the starting branch.

Review shows the intended target and who merges. First execution refreshes the same worktree against the saved
target, preserves pending edits and their staging state, and runs setup before recording its baseline. An execution
records the intended branch, base commit, baseline tree, and actual landing branch. RunWield tracks validation and
publication separately. A failed push can leave a Plan reviewed with successful validation and failed publication. A retry
can use the saved staging checkout. After a successful push the receipt identifies the commit, landing branch,
and upstream when applicable. An Epic child can land on its parent's branch. The Epic still needs integration
review and delivery to the final target. After merging, open the Epic and select **Check Epic delivery on
the target branch**. Opening the menu alone leaves delivery unchanged.

After confirmed delivery, RunWield returns the Session to the primary checkout and removes the clean Change worktree
and merged local branches. The landing branch stays, including a standalone Plan Branch you still need to merge.
Cleanup keeps local work and does not change Verified status or unlink saved Sessions. `cleanupMergedWorktrees: false`
keeps the Plan worktree and branches without changing staging cleanup. `wld plans doctor` lists older leftovers without
changes. Use `wld plans doctor --repair` to remove safe leftovers from active or archived delivered Changes.

An Implemented Git Plan with no repository changes waits for the owner to confirm the Engineer's completion report.
**Mark verified** saves User Verified and the confirmation note without changing the target branch, running validation,
or publishing. **Send follow-up to Engineer** resumes work. **Come back later** or cancel leaves the Plan Implemented;
load the Plan and continue validation to see the question again. If files change before an answer is saved, normal
validation runs. The Delivery Report records the confirmation and skipped steps. RunWield keeps the worktree if cleanup
cannot safely remove it and reports why.

When a started Plan's worktree is missing, **Resume execution** can recreate it after the user confirms. Recreation
keeps the approved Plan, its review baseline, and any commits RunWield can verify. It starts a new attempt and clears
previous progress, validation, and publication evidence. The same command continues execution after setup finishes.
Declining leaves the Plan and repository unchanged. If publication staging exists, continue publication recovery first.

Resetting an execution worktree discards work. An in-progress or implemented Plan becomes a draft and needs fresh
approval. Check the selected checkout before confirming. If Git stops
partway through, the Plan stays on hold and the previous validation evidence no longer applies. Inspect the
worktree before confirming a retry.

A matching Project can reopen on another machine even when Git cannot reuse a copied worktree. Open the
saved Plan and its Sessions there. Recover any unfinished Git operation in the original checkout if necessary.

## Archive and deletion

Archiving a parent moves its folder and current children to `archive/plans/`. Active listings omit that family.
Planner and Architect can archive one non-draft child directly into `archive/plans/`. The parent and siblings
stay active. Restore keeps IDs and refuses active name conflicts. A child archived on its own restores as a
standalone Plan. Links to archived Plans still resolve by ID. An unfinished archived Plan still blocks its dependents.
Pruning skips Plans with unpublished work or links from active dependents.

In a planning action, `write_plan` can `delete` an active draft by ID only if it has no children, dependents, or
unpublished work. `archive` keeps the Plan's lifecycle status and evidence. Use `verify_and_archive` only after
the user explicitly confirms they verified the work and supplies a nonblank `userVerificationNote`. The archive move
records `user_verified` on the target only. It preserves validation and publication evidence and cannot replace RunWield
Verification. A refusal records no verification and leaves the Plan in place. Cleanup does not take over writers.

`wld plans delete <id-or-name>` deletes a Plan directly. Deleting a parent includes every child. With other
dependents, the default keeps them and removes their links to deleted Plans. `--cascade` also removes the
dependent Plans. Check the preview for unpublished work before confirming. Associated Sessions and Work Records
remain available independently.
