# Plan publication recovery

A Plan can retain evidence after its execution worktree and registry entry are gone. Deliberate workflow preparation, Doctor repair, and recording retries can check that evidence without starting another attempt. Opening a saved Plan does not perform these checks. An imported Plan keeps its original attempt until proven settlement. Missing evidence leaves the attempt open for recovery.

## Project Runtime observations

The host and Plans use [Runtime publication Git](../../../packages/project-runtime/publication-git.ts).

| Operation                                             | Input and outcome                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inspectTargetCommit(checkout, targetBranch, commit)` | Reads the configured authority for the named target branch and full SHA-1 or SHA-256 commit ID. Uses the target branch's configured remote, falls back to `origin` when no remote is configured, and uses the local branch when no remote exists or the configured remote is `.`. A configured remote with unavailable evidence remains authoritative. |
| `inspectRemoteBranch(checkout, remote, branch)`       | Reads the remote advertisement without fetching objects. Returns `BranchCommitObservation`: `present` with the advertised full commit ID, `absent` when the exact ref is missing, or `unavailable` with a reason.                                                                                                                                      |
| `inspectLocalBranch(checkout, branch)`                | Pins the exact local branch to its immutable commit ID and returns `BranchCommitObservation`. Legacy Plan proof reads the saved document from that commit.                                                                                                                                                                                             |
| `inspectCommitAtRef(checkout, target, commit)`        | Resolves a ref or commit in a repository that already holds the chosen target history, then checks containment. Workflow uses it for a local ref or an isolated fetch of the upstream captured on its existing publication attempt.                                                                                                                    |

The commit inspection methods return `TargetCommitObservation`. `contained` means the target history includes the commit. `not_contained` means the authority reports that the branch is absent or its available history proves the commit is absent. `unavailable` carries a `reason` when Git fails or incomplete history prevents a conclusion. The reason omits raw remote URLs and command output. Remote observation fetches into a temporary independent clone. Local observation reads refs and commit history. Neither operation updates the caller's refs, index, worktree files, registry, or Plan files.

## Plans recovery operations

The internal host interface is [`planPublicationRecovery`](../../../packages/plans/publication-recovery.ts), typed as `PlanPublicationRecovery`. Applications still use the Plan store and lifecycle for ordinary reads and changes.

| Method                                                  | Input and outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `recordedClaim(attrs)`                                  | Reads `PlanFrontMatter` and returns `RecordedPublicationClaim` with the optional `targetBranch` and `commit`. The saved delivery branch takes precedence over the Plan target, with the legacy merge target as a fallback. The exact validation stamp takes precedence over the legacy execution commit. Doctor uses this metadata in its diagnostic.                                                                                                                                                                                                                                                |
| `inspectRecorded(checkout, attrs, document?)`           | Interprets a recorded claim and returns `RecordedPublicationResult` with `published`, optional `targetBranch`, and optional `unavailable`. The optional `PublicationPlanDocument` carries `planName` and `markdown`. A validation stamp requires containment at the configured authority. For pre-stamp Plans, a declared completed status and an exact normalized Markdown match against the committed document on the local target can prove legacy completion. A checkout without Git keeps its existing in-place completion rules. A damaged `.git` marker cannot establish in-place completion. |
| `withMissingImportedExecution(identity, selected, run)` | Runs a deliberate recovery callback when the recorded imported attempt matches but its checkout is absent. The package stays the live document source. Returns whether the callback ran.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `recordingReceipt(checkout, reference)`                 | Matches the `PackagePublicationReference` to the current or retained `PackageDeliveryReceipt`, if any. Checks the reference's owner, Plan and attempt, retained manifest, target branch, and validated commit. Reads historical receipts through immutable inputs and rejects cycles and mismatched evidence. It does not contact Git.                                                                                                                                                                                                                                                               |
| `verifyRecordingDelivery(checkout, reference)`          | For a deliberate retry, verifies the matching receipt against the current target or accepts its explicit `non_git_in_place` mode. A matching confirmation in the current owner operation can supply proof for a managed execution. Throws on missing receipts, confirmed absence, or unavailable target evidence.                                                                                                                                                                                                                                                                                    |
| `withConfirmedDelivery(attempt, run)`                   | Runs an owner operation with process-local, verified `PublicationAttempt` evidence. The recording retry reuses it only when the retained input, published commit and publication mode match and a verification timestamp is present. The trusted execution host supplies that evidence after checking the original attempt, target, and retained artifacts. The scope does not write a receipt.                                                                                                                                                                                                      |

The [imported execution owner](../../../packages/plans/imported-publication.ts) checks the original Plan and attempt,
registered checkout, branch, and base. `admitImportedPlanExecution` transfers the complete current verified controller
generation once under package, original controller, and attempt locks. It commits scalar and referenced fields with a
receipt that covers an empty transfer or explicit clears. Retained import snapshots cannot replace a missing current
controller or establish approval or delivery. A failed execution check keeps its recovery evidence and does not
block canonical reads or body saves.

`settleImportedPlanExecution` updates only package metadata after confirming the exact attempt and proven publication
with cleanup, or deliberate abandonment. Settlement never reads or writes checkout prose as a Plan document and
never overwrites edits made after capture.

A `PackagePublicationReference` has the `package` kind, Project, personal owner, repository, Plan and attempt IDs,
an input ID, and its digest. A `PackageDeliveryReceipt` records that source, the validated and published commits,
target branch, mode, and verification time.

A `LegacyPackageSettlement` records the outcome, imported attempt ID, import record ID, settlement time, and the target or stamped commit when available. The receipt ends the retained binding. Live Plan access uses the same package before and after settlement.

## Host integration and remaining work

Doctor check, Plan catalog reads, and project edit observations continue to use passive evidence. Doctor repair and Load Plan action preparation use fresh publication proof on the explicit action path. Attached Workflow uses Runtime's Git facts and its own saved receipt to confirm delivery and retry cleanup. If the recorded target is unavailable, the host pauses at delivery so the same attempt can retry cleanup. Workflow's active publication transaction retains the recorded upstream and the candidate and copy evidence it must check in the fetched repository. Its transaction and receipt stay with Workflow.

Plans [enters the recorded execution](../../../packages/plans/project-workflow-access.ts) after package selection and
reconciles applicable [transition journals](../../../packages/plans/transition-recovery.ts). The execution owner
checks code and Git effects. The store keeps live documents, frozen inputs, and publication receipts separate.

### Historical SSH execution evidence

Plans can read a transferred controller, attempt binding and publication or abandonment evidence saved by earlier releases. It checks Project, repository, Plan and original attempt before using those files. A name match, older proof or ambiguous original cannot establish delivery. New operations inspect Git on the execution host and write the selected store directly. [Historical execution files](../../../packages/plans/managed-retained-execution-files.ts)

Real Git coverage exercises stale local targets, unavailable remotes, absent branches with a matching ref suffix,
shallow history, damaged refs, and unchanged working files, index, refs, and `FETCH_HEAD`. A resumed host turn
keeps its recorded attempt when the upstream goes offline and finishes after access returns. Legacy proof checks
the committed historical artifact despite local Git replacement refs. Imported continuation needs separate coverage
for original checkpoint resume, changed attempt refusal, interrupted controller transfer, and settlement after a live edit.
