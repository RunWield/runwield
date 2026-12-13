# Plans and Workflows

RunWield sorts each new request by what it needs. Questions get answers, ideas get sharpened, small fixes are made
directly, and larger changes get a Plan you review before any code changes.

## How requests are routed

A new Session starts with the Router Agent. It reads your request, picks one of six routes, and hands the request to the
Agent for that route:

| Route            | When                                                       | Handled by | What happens                                                                               |
| ---------------- | ---------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------ |
| `INQUIRY`        | You want an answer, explanation, or guidance.              | Guide      | Guide answers. Ask it to save an answer as a Markdown document if you want to keep it.     |
| `IDEATION`       | You want to explore or sharpen an idea.                    | Ideator    | Ideator interviews you, researches, and can write a PRD.                                   |
| `OPERATION`      | You want a non-code task done, like a commit or a command. | Operator   | Operator does it and checks the result. No Plan.                                           |
| `QUICK_FIX`      | A small, bounded code change.                              | Engineer   | Engineer makes the change, then RunWield runs your checks. No Plan.                        |
| `PLANNED_CHANGE` | A change big enough to need a Plan.                        | Planner    | Planner writes a Plan for you to review. See [Planned changes](#planned-changes).          |
| `PROJECT`        | Large work that needs design and splitting up.             | Architect  | Architect designs an Epic, then splits it into Planned Changes. See [Projects](#projects). |

After the hand-off, that Agent stays active, so follow-up messages keep the same context. To route a new request from
scratch, use `/new` for a fresh Session or `/agent router` to send your next message back through the Router. To skip
routing, talk to an Agent directly: `wld agent engineer "…"` or `/agent engineer`.

When an idea from Ideator is ready to build, send the build request through the Router so it can be planned.

## Quick fixes

Engineer makes the change directly. RunWield then runs your project's verification command (`verification_command` in
[settings](settings.md)). If the checks fail, a fresh Engineer Session fixes them and the checks run again, up to three
times. Quick fixes have no Plan, no AI review, and no separate worktree.

## Planned changes

1. **Planner writes a Plan.** Plans have editable Markdown documents in your personal home Project store. Core keeps identity and workflow metadata separately.
2. **You review it** in the browser. Chat with Planner: it can reply without editing, or revise when the Plan must
   change. The same review stays open. Approve & Run starts work; Approve for Later saves it without starting. You can
   choose who builds it (Engineer, or Frontend Engineer for browser UI work) and whether to work in **Pair** mode.
3. **Engineer builds it** in a separate Git worktree, so your checkout stays untouched. In Pair mode (terminal only),
   Engineer stops at checkpoints so you can approve each step, ask for changes, switch to autonomous, or stop.
4. **RunWield validates it:**
    - Your verification command runs. Failures go to a fresh Engineer Session to fix, up to three rounds.
    - An AI reviewer compares the change with the Plan. Its findings are fixed and checked again, for a limited number of
      rounds.
    - If you turned on [`codereview`](settings.md#codereview), you review the code yourself before it's merged.
5. **RunWield delivers it** to the recorded landing branch, confirms delivery, and marks the Plan verified. By default,
   standalone Plans land on `plan/<plan-name>`; you then merge that branch or open a PR to the intended target. To deliver
   directly to the target, enable [Auto-merge into target branch](settings.md#plan-delivery). Until delivery is confirmed,
   the Plan stays reviewed and publication can be retried.

In review chat, annotations, images, edits, and question answers queue automatically. X excludes a type from one send
without deleting its items. Send accepts a message, queued context, or both. **Submit answer** sends only that question's
answer and marks it sent; it is disabled while the Agent works. Send Annotations remains only on a review without chat.

After a conversation without a Plan revision, approval offers **Ask Planner to update the Plan**, **Approve as is**, or
**Cancel**. Approve as is still asks about open questions. Pending review context goes with approval.

If you change your mind about a requirement while Engineer is working, say so. Engineer records it as a **Plan
Deviation**, and you confirm it before it's saved to the Plan. The AI reviewer then follows your replacement, and the
Work Record lists it.

Work that stops partway through, from a crash, a failed check, or you stopping it, can be continued. Run
`wld load-plan <name>` and RunWield offers what can be done next. See [Plan recovery](#plan-recovery).

## Projects

Large work becomes an **Epic**: a container Plan that holds the design and a list of smaller Planned Changes.

1. Architect writes the Epic design and you review it.
2. After approval, the Slicer talks through how to split the work with you: boundaries, order, dependencies, and what
   can wait.
3. When you confirm, the Slicer creates canonical child drafts under the Epic’s Plan names.
4. RunWield works through those Plans in order. Each one is planned, reviewed, built, and validated like any other
   Planned Change.

After one is verified, RunWield starts the next in a fresh Session automatically. It stops at the first Plan that's on
hold, needs recovery, or depends on a Plan that isn't done. Each verified Plan adds a Manual QA checklist to
`docs/plans/<epic-name>/manual-qa.md`. The checklist is yours to use; it doesn't affect verification.

An Epic with its own branch receives an integration check after its children are delivered. A passing Epic stays
**reviewed** until you merge its checked work into the final target; loading the Epic reconciles that delivery.

You can mark an Epic **done enough for now** from `wld load-plan <epic>` when the remaining Plans aren't worth doing.
This closes it without verification and keeps the remaining child Plans visible; it does not claim a successful merge.

## Plan statuses

You see a Plan's status in `wld plans` and on the Plan Board.

| Status                        | Meaning                                                                                             |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `draft`                       | Needs approval, including after a meaningful Plan revision.                                         |
| `approved`                    | You approved it; it isn't ready to run yet.                                                         |
| `ready_for_decomposition`     | An approved Epic, waiting to be split up.                                                           |
| `ready_for_work`              | Ready to build. For an Epic: its Plans are ready to pick.                                           |
| `in_progress`                 | Being built.                                                                                        |
| `failed`                      | The build stopped before finishing. Load the Plan to continue.                                      |
| `implemented`                 | Built; checks or AI review are next. Passed checks are saved for resume.                            |
| `reviewed`                    | AI review passed; any required code review and delivery are pending.                                |
| `verified`                    | Checks and review passed; delivery to the recorded landing, including a Plan branch, was confirmed. |
| `user_verified`               | You marked it done yourself, with a note, without RunWield validation.                              |
| `closed_without_verification` | You closed it without verification, including an Epic marked done enough.                           |
| `on_hold`                     | Paused. Resume it from `wld load-plan` or the Plan Board.                                           |

Older `feedback` and `in_review` Plans read as `draft`. Opening review or chatting preserves approval and readiness;
a meaningful Plan revision returns an approved or ready Plan to draft. Formatting-only changes preserve its status.

Older saved statuses such as `validated_ci`, `validated_reviewer`, and `validated` are read compatibly. RunWield uses
saved checks and delivery evidence to show the current status; an unfinished publication stays reviewed. For projects
without Git, verified means the in-place checks and review finished.

To mark a Plan **User Verified**, load it with `wld load-plan` or open it in Workspace and add a note explaining how you
checked it. User Verified Plans count as done for dependencies and Epic progress.

## Working with Plans

```bash
wld plans                          # list active Plans
wld load-plan <name-or-path>       # review, run, continue, or recover a Plan
wld plans read <name>              # open a Plan read-only in the browser
wld plans ui                       # open the Plan Board for this checkout
wld plans archive <name>           # hide a finished canonical Plan from active listings
wld plans archive restore <name>   # bring a Plan back with its saved name and ID
wld plans doctor                   # find and repair problems with Plans and worktrees
```

The personal Plan Store keeps editable Markdown next to RunWield-owned metadata. The body is yours to edit.
A plain Markdown file becomes a draft when you explicitly import it or load its file path. Name lookup opens saved
Plans; it does not adopt checkout files.

Finished Plans (`verified`, `user_verified`, `closed_without_verification`) can be archived directly. Other statuses
need `--force`, and a Plan whose worktree still holds unfinished work can't be archived until you resolve it.

To share a Plan with reviewers in the browser, see [Self-hosted collaboration](collaboration.md).

## Plan recovery

If work stops partway through, run `wld load-plan <name>` to open the saved Plan. Choose the applicable workflow
action to check the recorded attempt and code. Recovery can offer to retry validation, inspect the merge target,
or abandon the original attempt.

`wld plans doctor` repairs problems it can fix safely. Use `--check` to only report them. It never deletes branches or
folders on its own; those need your explicit choice.

You can open and edit the saved Plan even if its repository copy or execution checkout is gone. A missing or changed
code checkout can still block execution. Keep the original attempt for recovery; a readable Plan does not prove
that the code or delivery is available.

If you edit an execution worktree after its publication candidate was sealed, RunWield preserves the old attempt and
runs checks and review again before publishing the changed source. An unchanged publication retry reuses completed
checks.

Projects without Git work too. Planned Changes run in your current checkout after you agree to it, and Git steps are
skipped.

## Work Records

When enabled, RunWield prepares a Work Record summarizing the change before publication. It remains pending until
delivery is confirmed. The published record is then approved and indexed; an interrupted index update retries from
retained delivery evidence. Child Plans contribute to their eligible parent Epic's record. See
[Work Records](usage.md#work-records).

### Retaining verification and retrying records

When you give Planner the full project verification command, RunWield retains it through Plan approval and execution,
including when you skipped Init. A command discovered during planning fills missing configuration; it does not replace
an existing preference. Explicitly selecting a new full command replaces the saved choice. RunWield runs that command
against the completed implementation even if it ran earlier during planning.

If code is delivered but Work Record generation fails, choose **Retry Work Record** in the completion menu, or run
`wld wr retry <plan-name>`. This regenerates only that Plan's record (or its eligible parent Epic) and does not rerun
the implementation or merge. `wld wr backfill` regenerates missing or failed records across completed Plans; use
`wld wr backfill --dry-run` to preview its scope.

## Upgrading to personal home Plans

Local `wld` keeps Plans and Work Records under `~/.wld/projects/<projectId>/`. Manual SSH followed by `wld` uses that
remote account’s home. Back up this directory alongside your code: Git delivery copies are not the live store.
Managed `wld remote` keeps canonical Plans and Work Records in the initiating laptop account’s home, even for a
remote-only Project without a laptop checkout. Code, Git worktrees and execution runtime stay on the remote host.
If the laptop connection is lost, managed work waits for that owner; it does not switch to the remote account’s
personal Plans. Opening the same repository through manual SSH uses the remote account’s separate store.

Import old documents explicitly:

```sh
wld plans import docs/plans
wld plans import /path/to/one-plan.md
wld wr import docs/work-records
```

Import uses the selected files and leaves them unchanged. Repeating a committed import preserves existing Plan IDs
and later edits. Unselected checkout files
stay invisible to ordinary Plan and Work Record lists. An empty store can start a new Plan without import.

A successful interactive repository-folder Plan import offers keeping delivered Plan copies in `docs/plans/`, with Yes
selected by default. Only an actual answer is saved; cancellation or missing terminal input leaves the choice pending.
File imports and ordinary startup do not ask. Plan copies default off; Work Record copies default on independently.
Set `plans.deliveryCopies` and `workRecords.deliveryCopies` separately in Project settings. Copies are publication
outputs: editing one does not edit the canonical Plan or Work Record.

Use the document paths exposed by RunWield or its browser editor for Plan prose. Agents create Plans through
`plan_written` with Markdown content and typed definition fields. Do not edit `plan.wld.json` or add lifecycle YAML to
live Markdown. Existing recorded execution attempts continue through their original owner until delivered or deliberately
abandoned; importing does not replace or discard their work.

## Plan history

Run `wld plans history <plan-name-or-id>` to list the version ID, milestone, time and reason. An approval, confirmed
delivery, manual closure or archive adds a version. Plans created before history was enabled can have an empty list. If an Epic passed integration before Core began retaining its Markdown, confirming publication preserves its verified status without adding a delivered version.

```sh
wld plans history proposal
wld plans history show proposal <version>
wld plans history restore proposal <version>
```

Show prints the named Markdown documents. Restore makes their complete contents current, including optional
documents added or removed since the milestone. Core keeps the Plan's current name, relationships and workflow
evidence. A meaningful change to an approved or ready Plan requires fresh review. If another editor changes any
document during restore, inspect the live documents before retrying.

A Plan ID continues to work after rename or archive. Use `wld plans archive restore <plan-id>` before restoring
content to an archived Plan. You can also copy one historical Markdown document into the live package as an ordinary
edit. The frozen files live under the personal Project’s `history/` directory. History works without Git. In a managed
remote session the initiating laptop owns the versions. The history
and live documents share a disk, so losing that disk also loses its history. Keep a separate backup.

## Prune archived Plans and Work Records

Preview the eligible items before deleting from personal storage.

```sh
wld plans prune --dry-run
wld wr prune --dry-run
```

Run the same command without `--dry-run` to confirm interactively. Use `--yes` to confirm without a prompt.
Archiving a Plan or listing Work Records may show a reminder. Neither action deletes anything.

| Project setting                 | Default | What stays                                                  |
| ------------------------------- | ------: | ----------------------------------------------------------- |
| `plans.archiveKeepLast`         |      10 | Newest eligible archived families with Work Record coverage |
| `plans.archiveRetentionDays`    |      14 | Archived families inside the recent window                  |
| `workRecords.retentionKeepLast` |     100 | Newest Work Records                                         |
| `workRecords.retentionDays`     |      90 | Work Records inside the recent window                       |

Both protections apply. Set days to zero to use the count alone. A retained archived Plan keeps the records that cover it.
Unfinished delivery or recording also keeps the evidence it needs. Pruning a family removes its milestone history.

A confirmed prune removes matching copies from their recorded paths in the bound working tree. Use `git status` to
inspect those deletions before committing them. Missing, renamed and edited copies are skipped. In a managed remote
session, the laptop removes the canonical items and the execution host handles the repository copies.
