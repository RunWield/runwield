# Plans and Workflows

RunWield sorts each new request by what it needs. Questions get answers, ideas get sharpened, small fixes are made
directly, and larger changes get a Plan you review before any code changes.

## How requests are routed

A new Session starts with the Router Agent. It reads your request, picks one of six routes, and hands the request to the
Agent for that route:

| Route            | When                                                       | Handled by | What happens                                                                               |
| ---------------- | ---------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------ |
| `INQUIRY`        | You want an answer, explanation, or guidance.              | Guide      | Guide answers and saves the answer as Markdown or single-page HTML on request.             |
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

Engineer makes clear, bounded changes directly. For diagnosed bugs, upstream fixes, or trade-offs, Engineer pauses after
confirming the root cause to share the issue, impact, and proposed fix before editing. In `auto` mode, RunWield runs
[affected tests](settings.md#mechanical-validation) for the changes made after Engineer starts. If RunWield cannot run
the affected tests command, it runs the full Verification Command and shows why. Test selection can miss failures.
Use `full` to run the whole command or `off` to skip checks. If a check fails, a fresh Engineer Session repairs it
and RunWield checks again, up to three repairs. Once a full check fails, the remaining checks in that run are full. Quick fixes have no Plan, no AI review, and no separate worktree. With
[Generate Manual QA checklist](settings.md#manual-qa-checklist) on, RunWield suggests manual checks in the Session
before handing control back to Engineer. The setting is off by default.

## Planned changes

1. **Planner writes a Plan.** Plans have editable Markdown documents in your personal home Project store. Core keeps identity and workflow metadata separately.
2. **You review it** in the browser. Chat with Planner: it can reply without editing, or revise when the Plan must
   change. The same review stays open. Approve & Run starts work when its dependencies are complete. If a dependency
   blocks execution, RunWield saves the approval and names the blocker. Approve for Later saves the approval without
   starting work. You can choose who builds the Plan (Engineer, or Frontend Engineer for browser UI work) and whether
   to work in **Pair** mode.
3. **Engineer builds it** in the Plan’s worktree, so your checkout stays untouched. RunWield starts planning from
   committed files on your starting branch and refreshes the Plan’s worktree from its saved target before execution.
   In Pair mode, Engineer pauses at checkpoints in the TUI, Workspace, or an interactive ACP client.
   You can ask questions, request changes, continue, switch to autonomous work, or stop and resume later.
4. **RunWield validates it:**
    - The full Verification Command runs first unless checks are off. In `auto`, repairs from AI review or Code Review
      can run affected tests. RunWield can start up to three CI repairs automatically per Plan. A full check runs after
      each CI repair, including the third. If the check still fails, RunWield asks before another repair. With checks
      off, RunWield continues to review and the report shows `Skipped`.
    - AI review checks the change against the Plan. Each Plan gets three automatic AI reviews and their repairs,
      separate from CI repairs. RunWield asks before doing more. See [Plan recovery](#plan-recovery).
    - If you turned on [`codereview`](settings.md#codereview), you review the code yourself before it's merged.
5. **RunWield delivers it** to the recorded landing branch, confirms delivery, and marks the Plan verified. By default,
   standalone Plans land on `plan/<plan-name>`; you then merge that branch or open a PR to the intended target. To deliver
   directly to the target, enable [Auto-merge into target branch](settings.md#plan-delivery). Review shows the target and
   who merges before you approve. Until delivery is confirmed,
   the Plan stays reviewed and publication can be retried. After verified delivery, RunWield can suggest manual checks
   in the Session if [Generate Manual QA checklist](settings.md#manual-qa-checklist) is on. The checklist does not
   affect the Delivery Report or automatic Work Record recording.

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

If the Plan's worktree is missing, run `wld load-plan <name>` from the Project checkout and choose **Resume execution**.
RunWield shows the missing path and tells you whether it found commits to keep. Press Enter to accept
**Yes, recreate the worktree and execute the Plan**. The Plan keeps its approval and baseline and starts a new attempt.
RunWield cannot recover uncommitted changes from the missing worktree. Choose **No, leave the Plan unchanged** or close
the question to keep the Plan and repository as they are. You can try again later.

## Projects

Large work becomes an **Epic**: a container Plan that holds the design and a list of smaller Planned Changes.

1. Architect writes the Epic design and you review it.
2. After approval, the Slicer talks through how to split the work with you: boundaries, order, dependencies, and what
   can wait.
3. When you confirm, the Slicer creates canonical child drafts under the Epic’s Plan names.
4. RunWield works through those Plans in order. Each one is planned, reviewed, built, and validated like any other
   Planned Change.

After one is verified, RunWield starts the next in a fresh Session automatically. It stops at the first Plan that's on
hold, needs recovery, or depends on a Plan that isn't done. If
[Generate Manual QA checklist](settings.md#manual-qa-checklist) is on, RunWield saves a checklist attachment after
verified delivery of an ordinary Epic child. Repair Plans from the Epic Integration Gate get no checklist. They still
run the usual Project checks, AI review, and any required Code Review. Turning the setting off keeps earlier checklists
available. The checklist does not affect verification or continuation.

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

Opening review or chatting keeps the current status. If approved text changes, RunWield asks you to accept the
new text before continuing. Ordinary paragraph wrapping and line-ending changes preserve approval. You can still
see whether validation passed when publication needs a retry.

To mark a Plan **User Verified**, load it with `wld load-plan` or open it in Workspace and add a note explaining how you
checked it. User Verified Plans count as done for dependencies and Epic progress.

## Working with Plans

```bash
wld plans                          # list active Plans
wld load-plan <name-or-id>         # review, run, continue, or recover a Plan
wld plans read <name-or-id>        # open a read-only view in the browser
wld plans report <name-or-id>      # print the saved Delivery Report
wld plans ui                       # open the Plan Board
wld plans archive <name-or-id>     # move a Plan and its children to the archive
wld plans archive                  # list archived Plans
wld plans restore <name-or-id>     # return an archived Plan to the active list
wld plans delete <name-or-id>      # permanently delete a Plan
wld plans doctor                  # check Plans and list delivery leftovers without changes
wld plans doctor --repair         # remove safe delivery leftovers and repair a missing Project marker
```

After confirmed delivery, RunWield removes a clean Plan worktree and its merged local branches. If the Plan lands
on its own Plan Branch, RunWield keeps the branch for your merge or pull request. Set `cleanupMergedWorktrees` to
`false` to keep the Plan worktree and branches. A cleanup warning does not change a Verified result. Follow-up
messages in the Session can still use the primary checkout.

After confirmed publication, the TUI and Workspace show the Delivery Report. Use `wld plans report <plan> --json`
to print the saved JSON. The report stays with the Plan after RunWield removes the execution worktree and when you
rename or archive the Plan. The report shows CI runs and repairs, full and short AI reviews, AI repairs, and the new,
still failing, and reopened blocking findings. Logs and review outcomes stay with the report. Counts do not depend on
Usage recording. Older Plans can have no saved report.

Edit `body.md` directly in your editor. Find the file under `~/.wld/projects/<projectId>/plans/<name>/`.
RunWield manages the accompanying `<plan-id>.json`. Children live in the parent's `children/` folder. Use the
ID if more than one Plan has the same name.

For a review diff, Plannotator keeps at most one earlier draft until approval. Direct edits show the current
text for confirmation. Declining keeps your edit and pauses work. Keep a separate backup if you need older text.

Deleting a parent removes its children. If other Plans depend on the deleted Plans, review the list first.
Choose **No** to keep the dependents and remove the broken links. Choose **Yes** or pass `--cascade` to
delete them too. Check for unpublished changes before confirming. Work Records and Sessions stay available.

To share a Plan with reviewers, see [Self-hosted collaboration](collaboration.md).

## Scenario evidence

To claim a scenario in a Plan, start a bullet with its bold ID under `### Scenarios` in `## Verification Plan`.
Start the name of each test that exercises the scenario with the same ID, for example
`test("EXPORT-1: a completed export includes every selected row", ...)`. An ID must be distinct: `EXPORT-1`
does not match `XEXPORT-1`, `EXPORT-10`, or `EXPORT-1-2`.

For Gherkin, start the `Scenario:` title with the ID. A tag such as `@EXPORT-1` alone is not enough: Cucumber's
JUnit output includes the title, but not the tag.

To show individual test results, make the full and affected commands write JUnit XML. Set `test_results_path` in the
execution checkout's `.wld/settings.json` to the XML file or to a directory of XML files. Use a relative path inside
the checkout. For example, configure the command for your runner and set `test_results_path` to `scenario-results.xml`:

| Runner                | Example command                                                     |
| --------------------- | ------------------------------------------------------------------- |
| Bun                   | `bun test --reporter=junit --reporter-outfile=scenario-results.xml` |
| Vitest                | `vitest run --reporter=junit --outputFile=scenario-results.xml`     |
| pytest                | `pytest --junitxml=scenario-results.xml`                            |
| Cucumber (JavaScript) | `cucumber-js --format "junit":"scenario-results.xml"`               |

The RunWield source repository uses its own test runner. The runner writes JUnit files to `.ci-cache/tests-report`.

The Delivery Report shows one row per claim. Affected runs include files that carry claimed scenario IDs. RunWield ignores reports from
earlier runs. When no fresh JUnit results are available, an ID in a tracked non-Markdown file at the checked commit
shows as `tagged; suite passed` only after a full pass. If fresh JUnit results are available but neither the test name nor the class name
contains the ID, the tracked tag shows as `tagged; not in results`. A `no tagged test` result does not stop delivery.
A test that carries the ID without exercising the scenario can block AI review.

## Plan recovery

Run `wld load-plan <name-or-id>` to inspect an interrupted attempt or continue validation. You can work on
another Plan or child while this one is open. If a client crashed, confirm takeover to release its lock.
The earlier client will no longer be able to save. Use `wld plans doctor --repair` to restore a missing Project
marker when the saved Project can be identified.

If validation already paused at a repair or review limit, **Continue validation and publication** shows the saved
choice before running any checks or starting an Agent:

- **Continue validation** allows one extra CI repair, one extra AI review, and its repair when their automatic
  allowances are spent. Engineer receives the latest saved failure before CI runs again.
- **Send follow-up to Engineer** asks what to try. Engineer receives your instructions with the latest failure or open
  Review Issues. RunWield checks the requested repair when it completes.
- **Come back later** or Escape keeps the decision for the next time. A blank follow-up or a typed message does not
  approve another cycle.

At the AI review limit, **Open code review** is available after CI passes. A Session restart or reapproval with retained
work does not restore either automatic allowance. A completed destructive worktree reset that returns the Plan to draft
clears its counts. Reset and deletion do not erase previously collected Usage observations.

A failed push can leave validation complete and publication unfinished. An unchanged candidate can reuse
completed checks. If you edit the code, RunWield checks the changed work before publishing it.

Without Git, RunWield asks before working directly in your Project folder.

## Work Records

RunWield can save a Markdown summary of completed work. Search reads the current Project's saved Work Records.
The records keep their links by Plan ID even after you rename or archive a Plan. One Epic record covers its children,
including repairs. Sequence children get their own records. With automatic recording on, an Epic child's Delivery
Report explains why RunWield skipped a separate record, unless it linked an existing record. See
[Work Records](usage.md#work-records).

### Retaining verification and retrying records

When you give Planner the full project verification command, RunWield retains it through Plan approval and execution,
including when you skipped Init. A command discovered during planning fills missing configuration; it does not replace
an existing preference. Explicitly selecting a new full command replaces the saved choice. RunWield runs that command
against the completed implementation when the validation mode calls for a full check, even if it ran during planning.

If code is delivered but Work Record generation fails, choose **Retry Work Record** in the completion menu, or run
`wld wr retry <plan-name>`. This records only the named Plan, including an Epic child, and does not rerun
implementation or merge. `wld wr backfill` writes missing records for eligible completed Plans and skips Epic children.
Use `wld wr backfill --dry-run` to see which Plans qualify.

## Import one Markdown file

From the Project where you want to work, pass the path to a `.md` file you wrote or received.
Plain Markdown works without RunWield metadata.

```sh
wld plans import "$HOME/Downloads/My Plan.md"
```

You can also use a relative path such as `wld plans import ./proposal.md`. RunWield copies just that file
into the current Project as a draft. You can move or delete the original afterward. Importing the same
path again keeps your saved edits.

Run the printed `wld load-plan` command to open the draft. A file from an `archived/` folder inside the
Project stays archived. For archived Plans, the CLI prints a `wld plans read` command instead.

## Upgrading from 0.15.0

**Finish pending Plans with the old `wld` before upgrading.** Complete validation and publication, then
commit the Plan files you want to keep. If a Plan only exists on another branch, bring its Markdown into
the checkout you intend to import. The new version reads files on disk and does not search Git history.

RunWield 0.16 keeps Plans and Work Records in your personal Project folder and looks up memories by
Project ID. After upgrading, run `wld import` once in each existing Project on the machine that holds
your data. New Projects can skip this step. If the Project has no active or archived Plans, RunWield
shows a reminder once at startup.

```sh
wld import --dry-run
wld import
wld plans list
wld plans list --archived
wld wr list --all
```

Check the primary checkout and Mnemoteca collection in the preview before confirming. The old collection
usually has the same name as the checkout folder. If you renamed the folder, use
`wld import --memory-source old-folder-name`. If unrelated projects shared a folder name, check which
memories belong here first or use `wld import --skip-memories`. For unattended use, `--yes` confirms the import.

- RunWield copies regular and core memories, including tags, into the Project ID collection. It skips
  matching entries and leaves the old collection and global memories alone.
- RunWield copies Markdown files directly inside `docs/work-records/`. Approved records stay searchable.
  Draft, pending and superseded records go into the archive. Use `wld wr search <query>` to check the
  saved records. No index rebuild is needed.
- RunWield reads `docs/plans/` including `archived/`, copies the Markdown into `~/.wld/projects/<projectId>/`
  and leaves the source files untouched. Repeating the import from the same paths keeps saved Plan IDs and edits.
- Each imported Plan starts as a **draft** with a new ID. Archived files stay archived. Old front matter
  remains readable as text. It does not restore approval, dependencies, validation or publication.
- A folder import keeps a `classification: PROJECT` Plan such as `release.md` with the child Plans in
  `release/`. Import the whole folder first. A child imported on its own stays separate on later imports.
  The generated `release/manual-qa.md` checklist stays in the repository.
- The import does not read the old internal store or resume Sessions, worktrees or unfinished operations.
  Leave those files in place if you still need to finish work with 0.15.0.

Use `wld plans list` to find the new saved ID, or `wld plans list --archived` for archived Plans.
Check the saved status in Workspace or with `/load-plan` for active Plans. You can also give Guide the saved ID
and ask for the status. `wld plans read <id> --stdout` prints only the saved Markdown body. Old IDs and statuses
in that output are historical text.

To copy only active Plans, use `wld plans import`. For custom locations use
`wld plans import proposals --include-archived` or `wld wr import <file-or-folder>`.

Local `wld` and manual SSH use the account that runs the command. Managed `wld remote` keeps Plans and
Work Records on the laptop and runs Git operations on the remote host.

## Moving to another machine

1. Stop RunWield on both machines and copy the entire `~/.wld/projects/<projectId>/` folder to the same
   location under your new home. Preserve file contents and permissions.
2. Open the matching checkout. RunWield reads `.wld/project.json`. If the marker is missing, a single matching
   Git URI restores the ID. When several Projects match, choose which one to open. For a non-Git folder that
   changed paths, bring the original marker.
3. Check `wld plans`, your Sessions, and `wld wr`. You can start new work even if an unfinished execution
   still depends on Git data from the original machine.

Keep the original checkout until you have recovered unpublished work. Protect copies of the saved Project
as carefully as your private Session transcripts.

## Prune archived Plans and Work Records

Preview eligible items before deleting them.

```sh
wld plans prune --dry-run
wld wr prune --dry-run
```

Remove `--dry-run` to confirm interactively. Pass `--yes` to confirm without a prompt.

| Setting                         | Default | What stays                                    |
| ------------------------------- | ------: | --------------------------------------------- |
| `plans.archiveRetentionDays`    |      30 | Families archived within the retention period |
| `workRecords.retentionKeepLast` |     100 | Newest Work Records                           |
| `workRecords.retentionDays`     |      90 | Recently archived Work Records                |

Plan pruning skips unpublished work and dependencies still needed by active Plans. Retained archived Plans
protect the Work Records linked to them.
