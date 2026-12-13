---
status: accepted
---

# Plan Lifecycle Transitions Are Centralized

## Local home-store activation

Ordinary local and manual-SSH Plan and Work Record access now uses the executing account's personal Project store
under [ADR-019](019-home-project-state-and-launch-mode-ownership.md). Project catalog authority is separate from
revision-checked execution admission. Imported and newly authored Plans use the same live package before and after
execution. Import preserves original execution ownership until proven publication and cleanup or deliberate abandonment;
opening or editing the Plan does not admit or replace the attempt.
Session bundle authority and managed-remote personal ownership retain their existing contracts.

## Product constraints

[Core execution and recovery](../prd/runwield-core-prd.md#execution-validation-and-recovery)
owns the completion contract: delivery concludes only with confirmed publication
or deliberate user abandonment. Internal inconsistencies, failed attempts,
locks, settings, storage, and synchronization are RunWield's responsibility to
repair automatically. These constraints guide the architecture; they do not
certify that every existing failure path already conforms.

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

Metadata transitions check the package generation and leave live Markdown unchanged. Edits that replace prose check
the observed document revision. Compensation restores only owned metadata; it does not restore older prose. Details
live in the [Plan lifecycle reference](../plan-lifecycle.md#plan-body-ownership-and-external-adoption).

Definition and controller metadata commit together beside the documents. Immutable inputs preserve the version used
by the action. The package owner takes catalog and sorted Plan-ID locks before repository and attempt locks. Deliberate
preparation transfers the current verified legacy controller once under the original locks and records completion even
for empty state. The package-wide binding prevents linked clones from starting competing attempts. The recorded
execution registry still owns physical Git facts. Settlement cannot replace live prose; delivery proof follows
[ADR-015](015-proof-bearing-publication-state-machine.md).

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
