---
status: accepted
---

# Concurrent Planning and Execution Isolation via Git Worktrees

## Context

Planning or executing in the user's checkout exposes Agent tools to unrelated branch switches and pending changes.
Concurrent execution can also overwrite user edits. Saved Plan text, code checkout, and execution evidence have
separate owners. Resuming a Session must recover each from its own saved facts.

## Decision

### Select committed code before planning

On the first persisted local Planner or Architect turn in a Git Project, RunWield takes the branch and local committed
tip of the initiating checkout, including a linked worktree. It builds the Agent's tools for a managed worktree at
that commit. Pending application edits remain in the initiating checkout. A configured Project target or a Plan's
explicit target can differ from the committed source used to start planning. A detached or unborn checkout has no
implicit branch to use. A non-Git Session keeps its current files.

A planning checkout initially belongs to its saved Session. The registry records its identity, target, and base
commit. The Session can restore the checkout after a branch switch, restart, or Workspace runtime replacement.
Opening an independent live operation from saved history does not transfer the original checkout. Reattaching to the
original operation still uses its original tools. See [ADR-021](021-detachable-acp-operations.md).

First draft save binds the checkout to the real Plan ID under the Project registry lock. It keeps the same path and
branch. A Plan Association points to saved work; it grants neither checkout ownership nor a Plan writer. Browsing or
opening a review does not create a checkout. A review reads the intended target and merge policy using the execution
rules without reserving a landing branch.

### Keep separate authorities

| Data                                                                                                         | Authority                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Plan body, identity, initial settings, relationships, approval, execution baseline, and publication evidence | The Project Plan Store under [ADR-019](019-home-project-state-and-launch-mode-ownership.md) |
| Checkout ownership, path, expected branch and planning base                                                  | The Project registry under the Project's home directory                                     |
| Planning continuation and Plan Associations                                                                  | The saved Session transcript and its Project registry links                                 |
| Committed files, ancestry, current branch and checked-out files                                              | Git and the verified worktree                                                               |

A worktree does not own or contain an authoritative copy of the Plan. Document reads and family selection use the
Plan Store, even when a checkout is missing or on another branch. Plan writers protect document changes. Registry
writes use file locks and atomic replacement. A retry can finish a checkout binding without rewriting the document.

The Plan ID, checkout ID, and execution attempt ID have different meanings. A planning worktree keeps its ID and path.
It starts on `wld/<checkout-id>`. When an Agent submits the Plan for review, RunWield assigns `plan/<plan-name>` to a
change or `epic/<epic-name>` to an Epic, unless the user named a different Epic branch. Older registrations can still
identify the branch as `wld/<plan-id>`. Execution and recovery verify the registered path, repository, and actual branch
before using it.

### Refresh only before first execution

First execution verifies the approved document, resolves the saved target, and reuses the planning checkout when
one exists. RunWield reads the latest target, including its upstream if it tracks one, and keeps local-only and
local-ahead commits. It replays only commits since the planning base and restores pending changes with their staging
state. A conflict leaves the checkout available for retry. The refresh records enough Git state to resume a partial
update. RunWield runs the required setup before it records the immutable baseline and starts execution.

A started attempt reopens with its original directory, branch and baseline, including after a Plan revision or repair.
If the directory is missing and the user confirms recreation, RunWield records the new attempt before Git recreates
or reconnects the checkout. The new attempt keeps the review baseline and can retry unfinished setup. A reset verifies
the registered checkout and baseline before changing files. RunWield does not change its process working directory to
route work.

Epic decomposition uses the Architect's checkout and its review branch for integration. If an older Epic has not
had its branch assigned, RunWield assigns the branch before decomposition. Each child has a separate checkout based
on its own target: the Epic integration branch, the Sequence's common target, or an explicit override. Planner reads the child's
files before its first planning turn; first execution refreshes that checkout again. Sibling documents, their
progress, and the parent checkout are independent of child cleanup.

### Keep review, validation, and delivery separate

Code Review compares the current execution changes with the selected target and leaves target-only updates out of the
proposed patch. The execution baseline remains a separate recovery point. A validated attempt is not yet published.
[ADR-015](015-proof-bearing-publication-state-machine.md) owns publication and its durable receipts. A recorded
landing branch can be different from the intended target. When automatic merge is off, standalone work normally
lands on a Plan Branch for the user to merge.

A failed publication keeps the execution and staging checkouts available for recovery. RunWield removes a published
worktree only after verifying delivery and protecting remaining files. Loading a Plan does not authorize cleanup.
Unclaimed planning checkouts stay available until the user decides what to do with them.

## Consequences

- Planners and Engineers can continue without using or changing the user's current checkout.
- Branch switches and runtime restarts do not move the document, change the target, or replace an attempt's baseline.
- Managed checkouts consume disk until cleanup or explicit removal. If RunWield cannot verify a checkout, it preserves
  the files and explains the problem.
