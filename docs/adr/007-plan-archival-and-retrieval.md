---
status: accepted
---

# Plan archival and retrieval

## Context

Completed, closed, abandoned, or stale Plan files should stop crowding active
Plan workflows while remaining available as project history. RunWield already
treats top-level `docs/plans/archived/` as hidden from normal `wld plans`
listing while still allowing explicit file access.

Archival is a storage concern, not a lifecycle state. The durable Plan status
(`verified`, `closed_without_verification`, `implemented`, `on_hold`, etc.)
remains meaningful after the file moves.

## Decision

RunWield archives Plans by physically moving markdown files from `docs/plans/`
to `docs/plans/archived/`, preserving nested relative paths. For example,
`docs/plans/my-epic/01-child.md` archives to
`docs/plans/archived/my-epic/01-child.md`.

The first command surface is explicit and reversible:

- `wld plans archive` lists archived Plans.
- `wld plans archive <plan-name-or-id> [--reason <text>] [--force]` archives one
  active Plan.
- `wld plans archive restore <archived-plan-name-or-id>` restores one archived
  Plan to the active catalog with its saved name and ID.
- `wld plans read <plan-name-or-id>` inspects active or archived Plans.

A later follow-up adds exact-status bulk archival:

- `wld plans archive --all --status <status> [--reason <text>] [--force]`
  selects active standalone Plans and Epics whose lifecycle status exactly matches `<status>`.

Archive and restore metadata is recorded in front matter (`archivedAt`,
`archiveReason`, `archivedFromStatus`, `archivedFromPath`, `restoredAt`,
`restoredFromPath`) without adding an `archived` status.

`validated`, `verified`, `user_verified`, and `closed_without_verification` Plans can be archived by name
without `--force`. Other statuses require `--force`. A named archive moves only the selected Plan.
The Load Plan Epic menu offers a separate confirmation to archive a terminal Epic and its children.
It includes children at any lifecycle status and moves the children before their Epic.
Recoverable worktree states block archive until the existing recovery or confirmed abandonment flow
settles them.

Bulk archive attempts each matching parent or standalone Plan independently. When a parent moves,
bulk archive also attempts its selected children regardless of their individual statuses.
It reports failures alongside successful moves and exits non-zero when any attempted move fails.

## Non-decisions

- No automatic boot sweep moves Plans by age. Automatic movement is risky around
  worktree recovery, Epic/child relationships, `on_hold`, and manual closure
  semantics.
- No CLI archive search is added in this slice. Discovery starts with a plain
  archive list; richer search belongs in a unified UI/search surface later.
- No one-off LanceDB or full-text archive index is added. Archived markdown
  remains plain text and can be indexed later by a broader search system.

## Consequences

Normal active workflows stay focused because `wld plans` and active Plan
resource APIs hide `docs/plans/archived/`. Historical context remains available
in plaintext and can be listed, read, restored, or targeted by explicit paths.
Native Plan controls use the checked [Plans archive contract](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-archive.md).
See [Core Plan Lifecycle](../prd/runwield-core-prd.md#plan-lifecycle) for current archive behavior.
