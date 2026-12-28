---
status: accepted
---

# Accept Git hook adjustments without revalidation

Implementation checkpoints and all publication commits apply this decision. Approved worktree setup remains target behavior.

## Context and Constraints

RunWield commits in the execution worktree and in the publication staging checkout. Each commit runs the Project's Git
hooks. RunWield never bypasses them, and CORE-PUB-10 requires them to run. Typical hooks format or lint the staged files.
For example, this repository's `.githooks/pre-commit` runs Prettier and re-stages the result.

Before this decision, each commit site had its own response when a hook changed files. One site re-ran validation. Some
threw a plain "changed" error that paused the workflow, and some repeated that error on every retry. Others checked only
the merge parents, so they published hook edits without recording them. The owner requires one module that handles
every case the same way, and a workflow that recovers and continues.

The owner decided: a hook that rewrites files, or leaves unstaged edits, makes a formatting-level adjustment. That
adjustment does not need validation again. A hook that rejects the commit means the code needs a fix, and the fix gets
validated as usual. The same rule covers the worktree setup command.

## Decision and Rationale

**The published tree can differ from the reviewed tree by a recorded Hook Adjustment.** One RunWield module runs every
hook-running commit. It compares the expected tree with the committed tree:

- **Hook rewrote the commit:** RunWield accepts the commit and records the adjustment.
- **Hook left unstaged or untracked edits:** RunWield adds them to the same commit with Git plumbing (`write-tree`,
  `commit-tree`, `update-ref`). The commit keeps its parents, and no hook runs again. RunWield records the adjustment.
- **Hook rejected the commit:** RunWield returns one typed failure with the hook output. The workflow sends that output
  to a repair turn. The repaired work then goes through validation as usual.

Callers never see a "changed" error for hook behavior. They get a commit and an optional adjustment record, or the
rejection failure.

Alternatives evaluated:

- **Re-run validation after every hook change.** `sealSource` did this. The owner rejected it: formatting changes do not
  justify a full CI and review round, and the extra round made the workflow slower and easier to stop.
- **Run hooks before validation so the reviewed tree already has the formatting.** This needs a second hook run that
  gives the same result, and it still needs this decision as a fallback. Not chosen.
- **Skip hooks on RunWield commits (`--no-verify`).** Excluded. It ignores the repository's hook policy and breaks
  CORE-PUB-10.
- **A four-way result that each caller handles.** Rejected. Each caller would encode its own policy, and that is how the
  behavior drifted.

## Implications

- The "reviewed equals published" rule becomes "published equals reviewed plus a recorded Hook Adjustment". The
  publication receipt and the Work Record name the adjusted files and both trees.
- Code Review approval stays bound to the reviewed candidate. A Hook Adjustment does not invalidate it.
- RunWield trusts Project hooks and the approved setup command as Project-owned code. A hook that makes a real code change
  gets published without review. The adjustment record is the only trace. If that risk becomes real, add a size or path
  limit on adjustments that sends larger changes to validation.
- Edits that do not come from a hook still need validation: for example, edits by the user or an Agent after review.
  RunWield re-runs validation for those edits in the same run. It does not pause.
