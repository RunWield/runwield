---
status: accepted
---

# Portable Project storage and ownership across hosts

## Context and constraints

A developer can open the same Project from a terminal, Workspace, several Git worktrees, or a remote
machine. A branch change must leave the same Plans available. A copied Project must open even when the
original machine and its absolute paths are gone. A folder without Git must also work.

Keeping live Plans in the repository would let branches disagree about the current Plan. Requiring a
working Git checkout to recover personal documents would make a move depend on the very machine the
developer may have lost. We keep personal work together and handle Git recovery separately.

## Decision and rationale

### Identify a Project independently of its location

The checkout records only the stable Project ID in `.wld/project.json`. RunWield reads the remote from Git
configuration and saves the normalized URI with the Project under `~/.wld/projects/<project-id>/`. Linked
worktrees share the Project. Sessions and the Plan Store resolve the same Project independently of Workspace
registration.

A valid marker selects the Project. If the marker is missing, use the stable Git URI to find saved Projects.
Only a folder without a Git URI falls back to its last known absolute path. Restore a unique match, ask the
user to choose or start fresh when several match, and assign a new ID when none match. Save the result in
the checkout. This lets a fresh clone find a copied Project without attaching a different repository that
happens to reuse the old path.

### Keep one current copy of each document

The Plan Store exposes Plans and Work Records through one storage adapter per Project. It applies the
independent Plan lifecycle rules and coordinates writers. Applications use the same operations regardless
of storage. The filesystem adapter supports ordinary editors and directory copies. Keeping storage
behind the adapter lets us change how documents persist without changing the applications or lifecycle
rules. The optional Plan Server uses the store like any other client.

Each Plan and Work Record gets a stable ID at first write or import. Names make documents easy to find
in an editor. IDs keep references intact through renames and archiving. The filesystem adapter lists
document folders directly, so an independent catalog cannot fall out of sync. The registry links Plans
to their worktrees and Sessions. A draft can exist before it has either.

A Plan has one Markdown body and separate metadata for settings, dependencies, approval, progress,
validation and publication. An Epic or Sequence can contain one level of children. Archiving a parent moves its
current children with it. The store can also move a child directly to the archive root, without first detaching it
in the active list. Restore returns that child as a standalone Plan with the same ID. When the operation records User
Verification and archives together, the archive move makes the completion visible. Sessions and Work Records have
independent lifetimes so deleting a Plan leaves the conversation and evidence available.

### Protect the user's decision and edits

Approval records a hash of the reviewed Markdown after normalizing insignificant formatting. The lifecycle
can distinguish a changed requirement from a line-ending change without keeping a revision archive.
Run settings take effect independently. An accepted deviation advances the approved hash. Declining leaves
the previous approval in place and stops work on the changed text.

Plannotator can compare a revision with the immediately preceding draft until approval. An external edit
has no reliable comparison copy, so the user confirms the current text directly. A save checks the exact
text the writer opened to avoid overwriting even a formatting edit. These checks serve different purposes.

A writer holds a per-Plan lock across saves. Each child has its own lock. A Project-wide lock would block
independent work. A user can confirm takeover after a crash or in another client. The displaced writer
can no longer save or release the new writer's lock. People with local write access are trusted. The user
protects the saved Project and its backups against deliberate changes.

### Keep Git operations with the checkout

| Launch                                  | Personal Plans and Work Records | Account running Git operations |
| --------------------------------------- | ------------------------------- | ------------------------------ |
| Local `wld`                             | Local account                   | Local account                  |
| Manual SSH followed by `wld`            | Remote account                  | Remote account                 |
| SSH with an explicit laptop store mount | Laptop account                  | Remote account                 |
| Laptop `wld remote <host>`              | Laptop account                  | Remote account                 |

The execution host owns the Git state needed to validate and publish changes. A laptop can own personal
work without a local clone. Losing the connection leaves that ownership intact. Matching a Project does
not synchronize two personal stores or prove delivery. The [SSH decision](017-remote-ssh-local-personal-authority.md#plan-store-access-from-ssh)
limits a mounted store to one writing host at a time. Within that host, clients can work on separate Plans.

## Implications

Copying a stopped local Project carries active and archived Plans, Work Records, Sessions, attachments,
the registry, worktree files and publication staging together. The matching checkout can be elsewhere.
Saved work stays readable and new work can start even if an unfinished Git operation needs the original
checkout. A copied worktree alone cannot prove which commit reached a delivery target.

Explicit Markdown import creates drafts and leaves the source intact. An import cannot transfer an
approval, resume execution, or establish delivery. A repeat import preserves the saved Plan and its edits.
See the [upgrade guide](../user-documentation/workflows.md#upgrading-from-0150) for repository Plans.

The [Core requirements](../prd/runwield-core-prd.md#projects-plans-and-work-records) describe the user
experience. The [architecture guide](../architecture.md#plan-domain) and [Plan lifecycle](../plan-lifecycle.md)
describe storage and state transitions.
