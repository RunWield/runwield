---
status: accepted
---

# Publication Is a Proof-Bearing State Machine

[ADR-019](019-home-project-state-and-launch-mode-ownership.md) defines Project identity, personal storage
and ownership across hosts.

## Runtime inspection during local metadata publication

Git exposes the disposable metadata checkout in its worktree inventory while Git creates and removes it. Publication
holds a native lease tied to the repository, checkout path, and directory identity so concurrent runtime inspection
can recognize that exact checkout. Inspection requires a live holder and gives the lease no authority over the
selected or primary checkout. Git retains control of native hooks and rollback, and the publisher uses its existing
cleanup commands. In a native Git test, a reference hook wrote a scratch file and then vetoed checkout, and Git's own
rollback deleted it. Preserving data that hooks write inside disposable checkouts is a separate cleanup concern.

## Decision

Plan validation and Git publication are different facts.

The [Core completion contract](../prd/runwield-core-prd.md#execution-validation-and-recovery)
requires evidence before RunWield reports successful publication. A failed publication remains
recoverable. Manual verification can complete a Plan while leaving its publication status unchanged.

- A saved Plan remains reviewed while publication is pending. Workflow checks the execution checkout
  and the selected target before updating the personal Plan and any prepared Work Record.
- Git commits and refs supply proof. A status string, error, Session memory, or transition journal cannot substitute for
  delivery evidence. Candidate `validatedCommit` and the final published commit are distinct identities.
- The saved Plan retains the landing branch, commit and delivery result after cleanup. This evidence
  cannot authorize overwriting later edits or repeating a push.
- Work Record failure cannot revoke successful delivery. Non-Git Projects verify in place after checks
  and review. Manual verification records the user's decision independently of Git publication.

Only the configured delivery copies belong in Git. The publisher keeps the validated candidate, intended
target and selected copy contents together for the attempt. It must preserve independent edits to previous
copies. A material change to the approved work requires another decision. A missing input pauses
recovery. A Markdown import cannot take its place or prove publication.

The personal store retains the delivery evidence after checkout cleanup. If recording failed, Recorder can
retry for that delivery without publishing the code again. Reopening the Plan for new work requires new
evidence for the new attempt.

An Epic integration gate records reviewed work and its final target. It becomes verified only after that checked work is
proven on the final target. Explicit done-enough closure uses `closed_without_verification` with its completion mode; it
does not manufacture publication proof.

The record advances monotonically through these proven phases:

| Phase                  | Required evidence                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `candidate_sealed`     | Reviewed implementation commit and target head observed at sealing                             |
| `artifacts_committed`  | Validated code and exact optional delivery copies     |
| `target_integrated`    | Exact target base and assembled commit with the selected code and copies |
| `target_published`     | Exact local or remote target commit and publication mode                                       |
| `publication_verified` | A fresh Git read proves the target contains the finalized publication commit                   |
| `cleanup_complete`     | Execution checkout, branch, and temporary publication clone are settled                        |

Every registry update uses a compare-and-swap revision under the existing registry lock. A stale process cannot
overwrite newer proof. A failure annotates the current phase without moving it backward.

The target may advance after an integration is assembled but before it is published. Until `target_published`, RunWield
may replace the `target_integrated` evidence with a newly assembled commit whose target-base commit is the new exact ref
head. This is another revision of the same phase, not a backward transition. Once publication succeeds, the integration
identity is immutable.

Before integration, rewritten source ancestry or changed sealed files invalidate the candidate's validation evidence.
RunWield durably records a revalidation request in that publication record, preserves the record and any publication
checkout, resets the execution Plan to `implemented`, clears its candidate/completion evidence and review approval, and
retires the old record with a revision check. Validation then creates a fresh publication record from the current files.
The request survives interruption between these operations, including after moving the checkout or resetting the Plan.
For a package, revalidation first retains the current code candidate and separates only the proven unpublished copies
commit from its ancestry. The newly reviewed candidate reuses frozen payload policy and receives one copies commit.
This retires an invalid candidate; it does not move a proven publication phase backward. The current validation owner's
checkpoint remains claimed while its next phase changes to Mechanical Validation.

Recovery deliberately reruns validation even for a content-equivalent source rewrite. Matching commit messages or trees
alone does not repair the saved candidate identity or prove the rewritten ancestry is suitable for publication; fresh
checks and sealing avoid carrying those stale identities forward. This costs another validation pass. Ordinary unchanged
retries retain their completed checks. Integrated and published records are excluded from this reset because a push may
already have happened; losing ancestry after publication does not authorize replaying work removed from the target.

On restart, RunWield compares saved publication progress with current Git facts. If a push succeeded
before confirmation reached RunWield, the target can prove that it contains the intended commit and
delivery copies. A retry preserves independent edits and reuses completed checks for unchanged work.

Later target commits do not invalidate publication or cleanup. Recovery verifies ancestry against the recorded upstream
(or the local target in local-only mode), preserving the original publication commit as the receipt. Remote checks use
an independent temporary repository when needed, including after the publication clone has been removed; they never
fetch into the primary checkout. Missing or unreachable upstream history cannot fall back to a stale local branch as
proof. Exact target-head checks remain required for the pre-publication push lease, not post-publication cleanup.

Passive Plan and progress reads do not run those remote checks, fetch, or clone. They display applicable saved controller
and publication evidence, including a valid receipt after attempt cleanup, without claiming fresh remote verification.
Absent or invalidated proof leaves publication unconfirmed; neither a missing attempt nor a stale tracking ref proves
delivery. The receipt is subject to the same identity and reopening/new-execution invalidation rules above.

Fresh proof belongs to deliberate preparation, publication, and recovery actions. Those actions recheck authority and
obtain the required local or remote target evidence before recording newly confirmed success or authorizing cleanup.
This read/action boundary changes passive display, not the publication success or cleanup contract.

An interrupted cleanup can leave a directory whose `.git` file points to a removed registration in this repository, or
whose `.git` file Git already removed. After proving publication, recovery moves that unregistered directory intact to
`<execution-path>.saved/files`, reports the saved location, and completes the remaining cleanup. It does not infer clean
file contents from a published commit or delete the leftovers. Registered checkouts still require the normal
clean-worktree checks. A pre-existing saved copy is never overwritten, and an unrelated repository or the primary
checkout is not adopted by this recovery path.

`artifactCommit` is the immutable source-branch boundary, or `validatedCommit` for a copyless package. Publication does not commit or otherwise advance the source
branch after that phase. During cleanup, the normal proof is that the published target contains the source-branch tip.
Recovery may also delete a source branch that advanced past `artifactCommit` only when Git proves that the artifact is
published and every later source-branch commit is a single-parent empty commit. Any later commit that changes files or
merges history keeps the branch for the user.

For remote publication, recovery interprets `targetBaseCommit` exactly as the remote branch head used by the push lease,
not as the integration commit's first parent. A temporary reconciliation merge may sit between those commits.

Remote publication uses a stable temporary clone and never checks out, rebases, stashes, resets, or writes the user's
primary checkout. It pushes the assembled commit with a lease.

A repository without a remote has no second target authority that a primary checkout can later pull. In that explicit
local-only mode, RunWield checks the target checkout, preserves unrelated work, merges the candidate locally, and
updates the saved Plan after confirming the local delivery.
Unrelated unsaved tracked changes block that operation; exact RunWield-owned
preparation and interrupted finalization writes are reconciled automatically. Non-overlapping untracked files are
preserved. This is the sole primary-checkout exception; users who need publication while the checkout contains parallel
tracked work must configure a remote.

## Removed authorities

This decision retires publication-specific transition journals, manual recovered-worktree merge actions,
`publication_failed`/`merge_conflict`/`merged` registry transitions, and Plan-owned repair-checkout pointers. They
described the same operation from multiple stores and made recovery depend on which write happened last.

Retired publication-specific journals do not become new authorities. Stored lifecycle labels and supported publication
records remain compatible through evidence-based reads and reconciliation; recovery does not discard an unfinished
attempt merely because its labels predate the current public lifecycle.

## Verification

Correctness requires two complementary tests:

1. A real-Git, multi-process restart matrix kills publication after every external-effect and registry-write boundary,
   starts a fresh process, and proves exact target ancestry, primary-checkout preservation, artifact uniqueness, and
   cleanup.
2. The authentic composed TUI journey drives Plan review, execution, `task_completed`, Workflow Validation, publication,
   ancestry verification, registry cleanup, and post-completion input readiness.

Presentation-only golden branches may check messages and menus, but they are not publication correctness tests.
