# Projects, Plans, and Work Records

I can copy my saved Project to another machine with `rsync`, open the matching folder, and run `wld`.
RunWield finds my existing work on the first start if the Project ID or Git URI still matches, even when
my username and folder paths have changed. I can open my saved work and start new work.

**Prefer simplicity over resuming unfinished work after a move.** If an execution or publication depends on
the original checkout, RunWield can leave it paused. The store does not need to reconstruct Git worktrees,
local commits, or staging state on a new machine. This trade-off applies only to moves between machines.

## Package responsibilities

Applications use the Plan Store for Plans and Work Records. Both use the same storage adapter for a given
Project. The first adapter uses the filesystem. Adding a PostgreSQL adapter later should require no changes
to application code or lifecycle rules.
The local folder layout, direct Markdown editing, file locks, and `rsync` scenarios describe the filesystem
adapter. PostgreSQL implementation is future work.

| Component       | Responsibility                                                                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Projects        | Resolve the Project ID and saved Project folder for Sessions and the Plan Store. The proposed merged package also manages checkout and worktree operations separately from identity lookup.                                                           |
| Sessions        | Use the saved Project folder for Session storage. Session persistence can run without loading the Plan Store or the application that runs agents.                                                                                                     |
| Plan Lifecycle  | Given the current state and an event, return the next state or explain why the transition is invalid. Own the rules for completion and dependency readiness. Run without storage, Git, or Sessions.                                                   |
| Plan Store      | Expose Plan and Work Record operations. Assign stable IDs, coordinate writers, and apply approval and lifecycle rules to Plans.                                                                                                                       |
| Storage adapter | Store and retrieve Plans and Work Records, including their bodies, metadata, and relationships. Implement Plan archiving, exclusive writes, and confirmed takeover. The filesystem adapter owns the files and directories for both kinds of document. |
| Plan Server     | Remain an optional sharing add-on. Use the public Plan Store for local Plan operations. Keep the sharing protocol and encrypted review data in the add-on. Local Plan use must work without a server.                                                 |

### Proposed application interface

Open the store once for a Project. Plans and Work Records use the same method names for common operations.

```ts
const project = await projects.open(folder);
const { plans, workRecords } = openPlanStore(project);

const plan = await plans.get(planId);
const record = await workRecords.get(recordId);

const activePlans = await plans.list();
const records = await workRecords.list();
```

Both interfaces support creation, import, listing, and lookup. Plan approval and execution belong to
`plans`. Work Record search belongs to `workRecords`. Each Work Record has its own stable ID and refers to
its source Plans by ID. It remains readable after a source Plan is renamed, archived, or deleted.

The adapter receives the Project ID and can use the saved Project path for local storage. Callers never
need to construct a storage path, parse a file, issue SQL, or select a backend for an individual operation.

### How to verify the boundary

- Run the same tests against the filesystem adapter and a small test adapter that has no files.
  Cover creation, import, listing, and lookup for both Plans and Work Records. For Plans, also check
  editing, approval, dependencies, takeover, archiving, and deletion.
- Create a Work Record for a Plan. Rename, archive, and then delete the Plan. After each step, reopen the
  store and find the same record by ID and by search. A different Project must see neither document.
- Test the lifecycle with states and events alone. Switching storage leaves these tests unchanged.
- Run the local layout and move scenarios with the filesystem adapter. Check that the CLI, Workspace,
  and Plan Server use the same public operations for equivalent actions.

## Project identity

A Project is a folder. The folder's `.wld/project.json` holds only its stable Project ID.
When available, a stable Git URI helps RunWield match folders across machines, including a remote folder
and a laptop Project. A folder can be a Project without Git.

| When I run `wld`                                                            | What happens                                                                                                                         |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| The folder has a valid `.wld/project.json`.                                 | RunWield uses its Project ID, even after a move.                                                                                     |
| The file is missing and one saved Project in `~/.wld/` matches the Git URI. | RunWield restores the existing ID and opens my saved work automatically.                                                             |
| The file is missing and several saved Projects match the Git URI.           | I choose one of the matching Projects or create a new one. RunWield saves my choice in `.wld/project.json`.                          |
| The file is missing and the folder has no Git URI.                          | RunWield looks for a saved Project whose last known absolute folder path matches the current path. A match restores the existing ID. |
| The file is missing and the applicable lookup finds no match.               | RunWield creates a new ID and writes the file. The next start uses the same ID.                                                      |

An unambiguous match needs no confirmation, import, registration, or manual repair. The old machine and its
paths can be gone. Running `wld` again must show the same Project without duplicate Plans.

### Matching scenarios

- Two Projects share a Git URI. Choose the second one in a fresh clone. Reopen the folder and see the
  second Project's Plans without another prompt. Choosing a new Project instead gives the clone its own ID.
- Remove `.wld/project.json` from a folder without a Git URI. Reopen it at the same absolute path and recover
  its ID. If the folder also moved, RunWield creates a new ID and leaves the original saved Project intact.
- Open a different repository at a previously used path. Its Git URI matches no saved Project. RunWield
  creates a new ID because path matching applies only when the folder has no Git URI.

## What stays together

One copy of the saved Project folder carries everything below.

| Content          | What travels                                                                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plans            | Active and archived Plans, including children and their metadata.                                                                                                   |
| Attachments      | Files referenced by Plans and Sessions remain available after the move.                                                                                             |
| Sessions         | All Project Sessions, including transcripts, attachments, and Sessions without a Plan. The existing Session storage uses the saved Project folder as its base path. |
| Work Records     | The records themselves and their links to the work they describe.                                                                                                   |
| Work in progress | Worktree files and publication staging areas in the copied folder. Keep the files even if the original Git checkout is unavailable.                                 |
| Registry         | A simple map from each Plan to its worktree, if any, and its list of associated Sessions. The registry does not determine which Plans exist.                        |

Prototypes will travel with the Project when RunWield supports them.

## Local access and responsibility

**Every safeguard should address a concrete failure users can encounter during normal operation.**

The user controls access to `~/.wld/` and any copies they make. RunWield assumes that people and programs
with write access are trusted. RunWield manages internal files such as Session transcripts, the registry,
and Plan metadata. Users can edit `body.md` directly.

RunWield can detect accidental damage and coordinate its own writers. Protecting local files against deliberate
changes by someone with write access is outside the scope of the store. An approval hash helps RunWield notice
a changed Plan. Anyone who can rewrite both the Plan and its metadata can change both sides of that check.

## One writer per Plan

I can work on two or more independent Plans in the same Project at once. Only one client can work on a
given Plan at a time. A client working on one Plan never needs exclusive access to the entire Project.

When I load a Plan to work on it, RunWield locks that Plan before work starts. The lock lasts between saves
until I finish or leave the Plan. Other clients can still read the Plan and work on different Plans.
The filesystem adapter uses a file lock per Plan.

Each child Plan has its own lock. Working on a child leaves its parent and siblings unlocked. Two clients
can work on different children of the same Epic or Sequence at the same time when the workflow allows it.

If I try to work on the same Plan in a second client, RunWield tells me the Plan is already in use and
offers to take over. I can cancel or explicitly confirm the takeover. After I confirm, only the new client
can save changes to the Plan. The previous client cannot overwrite newer work if it wakes up.

After a crash I can reopen the Plan and continue from the last save. If a lock remains, I can clear it
by confirming the takeover in RunWield. I never need to find a lock file, edit metadata, or wait for a timeout.

### Acceptance scenarios

- Load a Plan for work in the TUI. Before the first save, load it for work in Desktop. Cancel the takeover.
  The TUI retains the lock and Desktop starts no work.
- Confirm takeover in Desktop and save a change. A late save from the TUI leaves the Desktop change intact.
- Terminate the writer without a clean shutdown. Reopen the Plan in another client and resume from the last
  saved progress, with at most one confirmation to clear a remaining lock.
- Browse a locked Plan and edit a different Plan. Neither action prompts for takeover.
- Work on one child of an Epic in the TUI and another in Desktop. Both can save without a prompt.
  A third client takes over the first child after confirmation. Desktop can still save the second child.

## Dependencies and concurrent execution

A Plan can depend on other Plans in the same Project. It identifies them by stable Plan ID. I can read
and plan dependent work while I wait. Before starting execution, RunWield checks that every dependency
is complete. If any are missing or unfinished, it names them and explains what is blocking execution.
Unrelated Plans can proceed.

**Verified** (`verified`) and **User Verified** (`user_verified`) count equally as complete for all workflow
decisions, including dependencies, parent progress, and available actions. Only metrics and completion evidence
distinguish how the Plan finished.

- `verified` records that RunWield confirmed delivery to the recorded landing branch, which can be the Epic
  branch for a child. A Project without Git completes verification in place.
- `user_verified` records the user's confirmation. Completion evidence attributes the decision to the user
  without claiming that RunWield ran checks or confirmed publication.

Passing validation alone while publication is pending does not satisfy a dependency.

### Dependency scenarios

- Plans A and B are independent. C depends on both. Start A and B at the same time in different clients.
  C can start only after both are complete.
- A is `verified` and B is `user_verified`. C can start and the parent counts two completed children.
  Metrics count one of each, and each Plan's completion evidence identifies who verified it.
- A has been delivered. B passed validation but publication failed. Starting C reports B as the blocker.
  After B publishes successfully, retrying C can proceed.
- Rename B while C depends on it. C still refers to B. A new Plan with B's former name cannot satisfy that link.

## Plan identity and contents

RunWield assigns a stable Plan ID when it first imports a Plan or when `write_plan` creates one.
Each child gets its own ID. Later writes, folder renames, archiving, and moves between machines preserve the ID.
Sessions, worktrees, and Work Records refer to a Plan by ID so a rename keeps those connections intact.

When a new Plan would reuse a name under the same parent, RunWield automatically adds the first available
numeric suffix, starting with `-2`. The new Plan gets its own ID. The existing Plan stays unchanged.

A **Project** is the folder I work in. A **PROJECT Plan** is an Epic or Sequence inside that Project.
Children cannot be PROJECT Plans, so there is only one level of nesting.

### Filesystem layout

The folder name lets me find a Plan in my editor. Each Plan has two permanent files.

- **`body.md`** contains the entire Plan. Context, validation instructions, manual QA, and integration notes
  belong in that file when needed.
- **`<plan-id>.json`** contains all Plan metadata. Its filename uses the same ID recorded inside the file.
  It records the settings, dependencies, approved hash, Plan Deviations, lifecycle status, execution progress,
  validation status, publication status, and final publication details.

I can tell whether validation passed and whether publication finished independently. For example, a Plan can
pass validation while publication is still pending. When publication finishes, I can see what RunWield published.

A PROJECT Plan also has a subfolder for its child Plans. Each child has the same two files.

Example with shortened IDs

```text
plans/
├── fix-login/
│   ├── body.md
│   └── 6e21.json
└── account-settings/
    ├── body.md
    ├── 78ab.json
    └── children/
        └── change-email/
            ├── body.md
            └── 93cd.json
```

### Planning edits

Planning writes can change Plans in `draft`, `approved`, `ready_for_work`, or `ready_for_decomposition`. Only the ID is
permanent. Rename, dependency, and partial settings edits preserve status and approval. An empty settings value clears
its key. A meaningful body revision, type change, or parent change returns the Plan to `draft` and clears approval.
Formatting-only revisions preserve approval. Replacement bodies require the exact revision returned by `read_plan`.

A root change can become an Epic or Sequence. An Epic or Sequence can become a change after its children are removed or
moved. Only a change can set, move, or clear its parent; a parent must be an Epic or Sequence. Moves preserve the Plan ID
and use the next free numeric suffix if the destination has a sibling with the same name. After execution starts, use
Plan Deviations or pair checkpoints for changes to active work. Lifecycle-owned writes can still record progress.

### Identity scenarios

- Import a Markdown file. Open the resulting Plan in an editor and change `body.md`. A subsequent
  `write_plan` update keeps the original ID and metadata filename.
- Create three distinct Plans named `fix-login`. RunWield creates `fix-login`, `fix-login-2`, and
  `fix-login-3` with three distinct IDs. Updating the second Plan keeps it in `fix-login-2`.
- Create a Plan through `write_plan` and rename its folder. Look it up by its original ID. It opens under
  the new name with the same Sessions and worktree.
- Rename a PROJECT Plan. Its children keep their IDs and remain accessible under the renamed parent.

## Listing, direct deletion, archiving, and pruning

For the filesystem adapter, the directory listing is the Plan index. The active folder names give RunWield
the Plan names. Looking up an ID means finding the matching JSON filename in Plan folders, including
children. Neither operation requires
parsing metadata. RunWield reads the JSON when it needs details such as status.

I can permanently delete a Plan by ID or name with `wld plans delete <id-or-name>`. I do not need to archive
it first or wait for the retention period. If other Plans depend on it, RunWield names the affected Plans
and explains what will happen to them before deletion. Canceling leaves every Plan and dependency unchanged.

### What deletion removes

Deleting a Plan removes its folder, worktree, publication staging area, and registry entry. Associated Sessions
and Work Records remain available independently. Deleting a PROJECT Plan always includes all its children,
even without `--cascade`. The cascade choice applies to other Plans that depend on the work being deleted.

Before removing anything, RunWield warns me about unpublished work in any affected Plan, including children
and dependents selected for deletion. The warning identifies which Plans have work I would lose. I can cancel
the entire deletion while everything is still intact.

### Deleting a Plan with dependents

Suppose B depends on A and C depends on B. Running `wld plans delete A` interactively shows this choice.

```text
B depends on A. C depends on B.
No deletes only A and removes B's dependency on A. B may then be able to start.
Yes permanently deletes A, B, and C.
Cascade deletion to B and C? (y/N)
```

RunWield lists all direct and indirect dependents before deletion. The default is **No**.
`wld plans delete A --cascade` explicitly selects **Yes**. Neither choice deletes unrelated Plans or prerequisites.

### Archive and retention

Archiving removes the whole Plan and its children from active listings. The filesystem adapter moves the
Plan folder and its contents to the archive. Pruning deletes archived Plans after the configured retention
period, measured from when they entered the archive.

### Acceptance scenarios

- Create a draft with no worktree or Sessions. It appears in the active directory listing without a registry entry.
- Delete a draft directly. After restart, the draft is absent from both the active list and the archive.
- Press Enter or choose No. A is gone, B no longer depends on A, and C still depends on B.
- Choose Yes or pass `--cascade`. A, B, and C are gone. A separate prerequisite of B remains.
- Cancel the prompt. A, B, C, and all their dependency links remain intact.
- Delete a PROJECT Plan without `--cascade`. One child has unpublished edits and another has staged work
  awaiting publication. The warning names both children. Cancel and verify that both worktrees and all
  staged work remain. Repeat and confirm. The parent, children, worktrees, staging areas, and registry
  entries are gone. I can still open the associated Sessions and Work Records.
- Archive a PROJECT Plan with two children. The active list no longer shows the parent or its children. The
  archive contains all six files together, including the final publication details.
- Prune before the retention period expires. The archived family remains intact. Prune after it expires.
  The family is gone and active Plans are unchanged.

## Approval and Plan Deviations

Approval covers only the normalized Markdown body (`body.md` on disk). The hash excludes metadata, run settings, and the
contents of attached files. RunWield reads current run settings when it needs them. Plan settings can change before execution without new approval.

RunWield keeps the current Plan and its approved hash. It keeps no Plan revision history and offers no rollback
to older versions.

**Plannotator review.** When RunWield revises a Plan for review, Plannotator can show a diff against the
immediately preceding version. Keep at most one temporary copy. A further revision replaces that copy.
Approval discards it and leaves the approved hash in the metadata.

**Outside edits.** RunWield treats an external edit as the user's own change. If the approved content changed
materially, show the current Plan and ask the user to confirm it without a diff. A temporary copy from an earlier
Plannotator review must never appear as the basis for an external edit.

### Changes after approval

1. When I approve a Plan, RunWield saves the hash of the content I reviewed.
2. If the content changes materially after approval, including during review, RunWield pauses and asks whether
   I accept the changed work.
3. If I accept, RunWield records the Plan Deviation, updates the approved hash to cover the accepted content,
   and continues. Future reviews use the updated agreement.
4. If I decline, RunWield stops and leaves the current Plan and unfinished work in place for me to recover.
   The approved hash stays unchanged. Restarting cannot silently accept the edit.

### Review scenarios

- RunWield writes draft A, revises it to B, then revises it to C. Plannotator shows B compared with C.
  Approve C and reopen the Plan. Only C and its metadata remain.
- Edit C in a text editor to change a requirement. RunWield asks for confirmation without showing a diff.
  Confirm the change and reopen the Plan. RunWield recognizes the accepted text.

| After approval…                                                                                       | Expected result                                                                                                                        |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| An editor switches between LF and CRLF, wraps a paragraph, or adjusts table padding.                  | Approval stands. RunWield preserves the edited text.                                                                                   |
| Whitespace changes the meaning of a code example or moves an instruction under a different list item. | RunWield asks me to accept the change.                                                                                                 |
| Execution advances or a validation check finishes.                                                    | RunWield saves the new status without invalidating approval.                                                                           |
| I change a run setting before execution.                                                              | RunWield uses the current value and keeps the approved hash unchanged.                                                                 |
| During review, a requirement changes from supporting two platforms to supporting one.                 | RunWield waits for my decision. Accepting once covers the new requirement on restart. Declining preserves my work and stops execution. |
| The requirement changes again while I decide.                                                         | My answer applies only to the content I saw. RunWield asks about the newer change before continuing.                                   |

## Acceptance scenario — move to a new machine

1. On machine A, create a draft with an attachment, an approved Plan in progress with a worktree and two Sessions,
   and a Plan awaiting publication. Include a standalone Session and a Work Record from earlier work.
2. Stop RunWield. Copy the saved Project folder to machine B with `rsync`. Make machine A unavailable.
3. On B, open a fresh clone with the same Git URI under a different path. The clone has no `.wld/project.json`.
4. Run `wld`. It opens the original Project and recreates the missing file. All three Plans retain their IDs,
   saved progress, and Session links. Moving machines alone requires no new approval.
5. Read the Sessions, attachment, and Work Record. Check that pending publication still appears unfinished.
   An unusable worktree must leave the copied files intact and allow the rest of the Project to open.
6. Edit the draft and create a new Plan. Restart `wld` and check that both changes survived.

Repeat with the original `.wld/project.json` present. Neither case requires manual Git repair to use the
Project. Resuming the old execution or publication is optional.

## Other candidate requirements

These stories come from existing product docs. We still need to decide which belong in the replacement.

| As a developer, I want to…                                | How I can tell it works                                                                                                                                                     |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a Project before I have a Plan or a Git repository. | I can come back after I create the repository and find the work I started. An empty Project looks different from one RunWield cannot open.                                  |
| Return to the right Project.                              | Opening a subdirectory or linked worktree keeps my Plans.                                                                                                                   |
| Find my work from wherever I use RunWield.                | I can draft in the terminal, review in the browser, and reopen the same Plan in my editor. I see the latest saved text, decisions, and next step. Browsing changes nothing. |
| Keep control of my writing.                               | I can edit Markdown directly. If an agent saves while I edit, I can recover both edits. Approval applies to the work I reviewed.                                            |
| Keep related work together.                               | When I rename a Plan, I can still follow old links, find its attachments, and see its place in an Epic or Sequence.                                                         |
| Pick up after an interruption.                            | If a save succeeds just before I lose the connection, retrying leaves one saved change. I can tell what finished and what still needs attention.                            |
| Keep working when one Plan is damaged.                    | I can open and update the other Plans. RunWield identifies the damaged Plan and preserves my writing and recorded decisions.                                                |
| Revisit finished work.                                    | I can archive and reopen a finished Plan and read its Work Record.                                                                                                          |
| Choose what others can see.                               | I can work privately and deliberately share a Plan for review. Removing a Project from Workspace leaves my work intact.                                                     |

## Sources

- [Core Project behavior](runwield-core-prd.md#project-context-and-initialization) and [remote work](runwield-core-prd.md#remote-connection)
- [Workspace Project access](runwield-workspace-prd.md#project-access-and-navigation) and [Plan management](runwield-workspace-prd.md#local-plan-management)
- [User workflows](../user-documentation/workflows.md#working-with-plans) and [known recovery concerns](../../TODO.md)
