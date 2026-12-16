# Session Working Directory and Checkout Context

## Background

Users need to move a RunWield Session between packages in a monorepo and between existing worktrees of the same Project.
A shell `cd` changes one command's location; it does not move the Session. This proposal adds one Agent-facing tool to
inspect the current checkout or move the Session, with checkout information available to the Agent before it acts.

**Status: Proposed.** The requirements below are agreed target behavior, not claims of delivery. Core's
[Session continuity](runwield-core-prd.md#session-continuity) and
[Project context and initialization](runwield-core-prd.md#project-context-and-initialization) are the intended lasting
owners.

## Problem Description

**The Agent can work in the wrong checkout.** The Agent sees the current branch and whether there are local changes,
but cannot tell whether the Session is in the primary checkout or a linked worktree.

**Command-local navigation does not move the conversation's working location.** Users need subsequent file operations,
commands, and applicable instructions to follow the selected package or checkout without starting another Session.

Goals:

- Let Agents inspect and deliberately change the Session's working location within one Project.
- Show the Agent which checkout it will use before it acts.
- Preserve the conversation and resume location after a successful move.
- Prevent manual Session moves from disrupting execution, review, repair, or publication.

Non-goals:

- Moving a Session to another Project.
- Creating, deleting, merging, or publishing worktrees through this tool.
- Moving files, carrying uncommitted edits between checkouts, or changing branches in place.
- Taking control of an External Agent Host's working directory through RunWield Connect.

## Why Are We Building It?

**Users can keep one conversation while changing where they work.** A monorepo user can move from the repository root
to a package. Planner can inspect the combined changes for an Epic in another worktree.

**Agents can check which code they are using.** During execution, review, repair, and publication, Agents can
inspect the current checkout while the Session stays in place.

## Audience

Developers using RunWield Sessions in monorepos or repositories with multiple worktrees. Planner is a key beneficiary,
but inspection and movement are not limited to that Agent.

## Product Fit and Journey

1. A user opens or resumes a Session in a package or worktree.
2. The Agent sees the current directory, checkout, and branch.
3. The Agent uses the tool to inspect more detail or select an existing destination within the same Project.
4. When movement is allowed, the Session moves. Later tools and applicable instructions use the destination.
5. When a protected workflow phase is active, inspection still works, but movement is refused without changing location.

## Capability Requirements

### Checkout inspection and prompt context

**Scope and maturity:** Target addition to Core Project context.

**Requirement: The harness identifies the current checkout.** At Session start, resume, and after a working-location
change, the Agent receives the current folder, checkout root, branch, and whether the checkout is primary or a
linked worktree. Existing clean/dirty information remains available. Non-Git locations are not described as worktrees.

**Requirement: Identify the work associated with a checkout.** In a managed worktree, the Agent can
identify the associated Plan or Epic. For a child Plan, the Agent can also identify the parent Epic and
its planning worktree when available. RunWield identifies missing or uncertain information explicitly.

**Requirement: One tool supports inspection and movement.** Its inspection operation reports the current location,
checkout identity, and whether a Session move is currently allowed. Inspection remains available during
execution, Plan review, AI review, code review, repair, and publication.

**Acceptance scenarios:**

- Given a user starting a Session in a linked worktree, the Agent recognizes the linked worktree on its first turn
  without having to inspect it.
- A user opens a child worktree. Planner can identify the child and parent Epic and tell the user
  where to inspect the combined changes. If the Epic worktree is unavailable, Planner says so.
- Given a user whose Plan is being repaired, when the Agent requests checkout information, inspection succeeds and
  reports that movement is unavailable during repair.

### Same-Project Session movement

**Scope and maturity:** Target addition to Core Session continuity.

**Requirement: Movement changes the Session, not one command.** The Agent can select an existing folder in the current
Project, including a monorepo package or another worktree of that Project. After success, relative file tools, shell
commands, and other cwd-dependent Agent capabilities use the selected location. Applicable instructions and project
configuration are refreshed for that location.

**Requirement: The conversation and Project stay the same.** A move preserves the Session, its history, and the
Project. Resuming the Session restores the selected location unless an active workflow requires another checkout.

**Requirement: The result is clear and consistent.** A successful move reports the resulting location and checkout
context. An invalid, inaccessible, or cross-Project destination is refused with a clear reason. A failed move leaves the
previous working location and its tools and instructions usable; it must not report success with mixed locations.

**Acceptance scenarios:**

- Given a user exploring a monorepo from its root, when the Agent moves the Session to a package, subsequent relative
  reads and commands use that package and the Agent receives its applicable instructions without losing conversation
  history.
- A user asks Planner to inspect code in another worktree. After the move, Planner reads files and runs commands
  there. The same Project Plans remain available.
- Given a user who closes a Session after a successful move, when that Session resumes with no workflow-owned checkout
  transition required, it uses the selected location and matching instructions.
- Given a user whose Agent requests a missing folder or another Project, when the tool handles the request, it refuses
  the move and subsequent tools still use the previous location.

### Workflow-bound movement restrictions

**Scope and maturity:** Target constraint on Agent-requested Session moves. Existing workflow-owned checkout
transitions remain supported.

**Requirement: Protected phases block all Session moves.** The harness refuses movement while the Session is executing,
reviewing, repairing, or publishing work. Review includes Plan review, AI review, and code review, including an active
review waiting for a decision. The restriction applies to package-folder moves as well as moves between checkouts.
It depends on workflow state, not only on the selected Agent's name or whether a model turn is running.

**Requirement: Inspection and command-local navigation remain available.** A refusal explains the active phase and
preserves the Session location. Commands can still target subdirectories without moving the Session. The tool does not
silently pause, abandon, or bypass a workflow to permit a move.

**Requirement: Keep delivery in its selected checkout.** Moving the Session leaves the checkout used for execution,
validation, repair, and publication unchanged. Users can move the Session again when the protected phase ends.

**Acceptance scenarios:**

- Given a user with active execution, Plan review, AI review, code review, repair, or publication, when the Agent requests
  a Session move, the harness refuses it, names the phase, and preserves the Session and workflow locations.
- Given a user waiting for a Plan review decision with no model turn running, when a move is requested, it remains
  blocked because the review is still active.
- Given a user whose Agent needs a command in a package during execution, when it runs that command in the package,
  the command can use that directory without changing the Session cwd.
- Given a user whose protected workflow phase has ended and no other protected phase is active, when the Agent requests
  a valid same-Project move, it succeeds without restarting the Session.

**Shared requirements:** Preserve Core's
[execution, validation, and recovery](runwield-core-prd.md#execution-validation-and-recovery) and
[Session continuity](runwield-core-prd.md#session-continuity) requirements.

## Success Measures

The primary evidence is completion of the acceptance journeys above: package and worktree moves keep tools and context
aligned; resume preserves the location; protected phases cannot be bypassed. Owner trials should check whether Agents
stop using manual path workarounds to compensate for a stale Session cwd.

No usage baseline, numeric adoption target, or observation period has been agreed. This proposal does not require a new
analytics system.

## Delivery

The smallest useful release includes both operations of the tool, automatic checkout context, same-Project checks,
consistent resume behavior, and all protected-phase restrictions. These are Core Session capabilities, not a TUI-only
shortcut.

Hand this PRD to Planner to define executable work. The implementing change must update the owning Core capabilities
and affected references. After delivery, consolidate lasting requirements into Core and remove this transient proposal
under the repository's PRD policy. No implementing Plan exists yet.

## Evidence and Limits

The owner requested Session-wide movement within one Project and checkout context before the Agent acts.
The four protected phases include both Plan and code review. Plan access follows
[Core Plan authoring](runwield-core-prd.md#plan-authoring-and-external-adoption).

## Risks and Mitigations

- **Partial moves leave tools in different locations.** Require one consistent reported result and preserve the prior
  working context on failure.
- **Stale checkout information sends Planner to the wrong code.** Refresh the location and branch after a move.
- **A move bypasses workflow restrictions.** Enforce restrictions in the harness, including waiting review phases;
  do not rely on prompt compliance.

## Proposed Domain Language

The working directory of a **Session** can change within its **Project** without changing the Session’s identity.
The implementing work must update the applicable glossary only when this behavior is delivered.

## Open Questions

No unresolved product-scope decisions. Tool naming, transition mechanics, and verification details belong to planning.
