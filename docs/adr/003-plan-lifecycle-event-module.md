---
status: accepted
---

# Plan Lifecycle Transitions Are Centralized

[ADR-019](019-home-project-state-and-launch-mode-ownership.md) defines Project identity, personal storage
and ownership across hosts.

## Product constraints

[Core execution and recovery](../prd/runwield-core-prd.md#execution-validation-and-recovery) requires
confirmed delivery for automatic verification, or verification in place for a Project without Git.
A user can also verify the work personally. RunWield must keep a failed attempt recoverable and preserve
the distinction between passing checks and successful publication.

## Decision

RunWield workflow code records Plan Events into a single Plan Lifecycle module
instead of directly mutating Plan Status at each call site. The lifecycle module
owns allowed transitions, timestamps, failure details, execution baseline
metadata, and the meaning of executable states. This keeps router, review,
readiness, execution, validation, and recovery code decoupled from the state
machine so future workflow changes do not recreate conflicting status semantics.

Transitions either commit all owned state or retain durable evidence from which
recovery can reconcile partial effects. For irreversible effects, inspect
repository facts before proceeding; never guess success, blindly replay
uncertain Git operations, or claim a rollback that did not occur. A failed
transition remains an intermediate workflow condition.

The lifecycle decides whether an event can change a Plan. The Plan Store saves the result separately
from the Markdown body. Recording progress cannot replace a user's edits. Replacing the body requires
checking the text the writer saw. See [approval and editing](../plan-lifecycle.md#approval-and-editing).

Diagnostics must inspect malformed stores without first requiring the invariants
they diagnose. Retain per-item facts and corruption details; a migration must
not create state that RunWield then refuses to inspect. Automatic repair uses
provable facts, respects live owners and active locks, and cleans settled
internal records. Worktrees, branches, and Plan files require proof that no work
can be lost or explicit deletion consent; unclaimed worktrees are presumed to
contain valuable work. Abandoning a workflow does not imply permission to delete
it.

## Rationale and alternatives

Central ownership makes recovery enforceable across every surface. Independent
status writes would create competing truths. Whole-file identity for metadata
transitions would reject harmless body edits; restoring an old whole file would
destroy user work. Making users reconcile internal files or run repair commands
would transfer RunWield's responsibility to them. These approaches are excluded
by the product constraints.
