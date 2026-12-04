# Plan publication recovery

A Plan can retain evidence after its execution worktree and registry entry are gone. Load Plan, Doctor repair, and explicit recording retries can check that evidence without starting another attempt. An imported Plan stays bound to its original attempt until Plans commits its settlement or the attempt remains open for recovery.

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
| `openImported(identity, selected)`                      | Binds the admitted checkout `ProjectIdentity` and selected `LoadedPlanPackage` to its retained original execution, returning `ImportedPlanRecovery` or `undefined` when there is no pending import with an attempt.                                                                                                                                                                                                                                                                                                                                                                                  |
| `withMissingImportedExecution(identity, selected, run)` | Opens retained checkout scope for a user-directed recovery callback only when a single unfinished imported attempt still matches the registry and its checkout is absent. Returns whether the callback ran.                                                                                                                                                                                                                                                                                                                                                                                          |
| `recordingReceipt(checkout, reference)`                 | Matches the `PackagePublicationReference` to the current or retained `PackageDeliveryReceipt`, if any. Checks the reference's owner, Plan and attempt, retained manifest, target branch, and validated commit. Reads historical receipts through immutable inputs and rejects cycles and mismatched evidence. It does not contact Git.                                                                                                                                                                                                                                                               |
| `verifyRecordingDelivery(checkout, reference)`          | For a deliberate retry, verifies the matching receipt against the current target or accepts its explicit `non_git_in_place` mode. A matching confirmation in the current owner operation can supply proof for a managed execution. Throws on missing receipts, confirmed absence, or unavailable target evidence.                                                                                                                                                                                                                                                                                    |
| `withConfirmedDelivery(attempt, run)`                   | Runs an owner operation with process-local, verified `PublicationAttempt` evidence. The recording retry reuses it only when the retained input, published commit and publication mode match and a verification timestamp is present. The trusted execution host supplies that evidence after checking the original attempt, target, and retained artifacts. The scope does not write a receipt.                                                                                                                                                                                                      |

`ImportedPlanRecovery` exposes the original `planName` and four operations. The owner keeps the registry entry
and import metadata inside the binding.

- `checkOriginalWorktree()` verifies any current registry entry against the imported Plan ID, checkout path,
  branch, base branch, and base commit. A changed identity stops continuation.
- `assertOriginalDocumentAvailable()` requires the matching registered checkout and checks its attached Plan
  document before the host resumes the existing attempt.
- `withOriginalCheckout(run)` runs the existing host operation in the retained checkout scope. During normal continuation the scope also identifies the exact original Plan ID and document path.
- `settle(plan)` accepts the resolved `ImportedSettlementDocument` (`attrs`, `markdown`, and `body`). It checks Plan identity, checkpoint identity, the original registry status, completed cleanup when recorded, and publication proof or deliberate abandonment. It returns `false` while settlement is unproven. Under the package and registry locks it rechecks the original registry identity and outcome, checks the selected name and revision, saves the original body and controller evidence, and writes the import receipt. It returns the committed metadata revision. Invalid or mismatched source evidence raises an error.

A `PackagePublicationReference` has the `package` kind, Project, personal owner, repository, Plan and attempt IDs,
an input ID, and its digest. A `PackageDeliveryReceipt` records that source, the validated and published commits,
target branch, mode, and verification time.

A `LegacyPackageSettlement` records the outcome, imported attempt ID, import record ID, settlement time, and the target or stamped commit when available. Settlement updates canonical Plan lifecycle and Work Record metadata and clears the retained attempt binding. Subsequent calls use canonical Plan access.

## Host integration and remaining work

Doctor check, Plan catalog reads, and project edit observations continue to use passive evidence. Doctor repair and Load Plan action preparation use fresh publication proof on the explicit action path. Attached Workflow uses Runtime's Git facts and its own saved receipt to confirm delivery and retry cleanup. If the recorded target is unavailable, the host pauses at delivery so the same attempt can retry cleanup. Workflow's active publication transaction retains the recorded upstream and the candidate and copy evidence it must check in the fetched repository. Its transaction and receipt stay with Workflow.

Plans [enters the recorded execution](../../../packages/plans/project-workflow-access.ts), reconciles its
[transition journal](../../../packages/plans/transition-recovery.ts), and checks the original
[document location](../../../packages/plans/retained-plan-location.ts) against checkout and Git evidence.
An explicit action can settle the canonical Plan when publication or abandonment is proven. An unfinished attempt
keeps its original checkout authority. The application supplies the authenticated execution host for SSH and
performs explicit checkout preparation when the user resumes work.

### Managed retained execution files

Plans keeps the transferred controller, original attempt binding, publication and abandonment evidence, and recording
links under the admitted laptop owner. The SSH service verifies the transfer before it calls Plans. The package checks
the transfer's Project, repository, and personal owner again. It keeps the saved entry's nested attempt Plan ID and
name aligned with its outer binding. An imported Plan can resume canonical work after proof for that exact original
Plan and attempt. Work Record lookup, preparation, and settlement keep that attempt ID when it is already selected. A name match, proof from an older attempt, or an ambiguous original cannot release that check.

| Owner operation | Input and outcome |
| --------------- | ----------------- |
| `validateManagedRuntimeContinuations(owner, transfer)`, `activateManagedRuntimeContinuations(owner, transfer)` | Verify controller and registry membership against previous destinations before source retirement. Activation installs the matching controller and immutable attempt binding. |
| `readRetainedManagedExecution(owner, reference, attemptId?)`, `readRetainedManagedExecutionBatch(owner, planIds)`, `readRetainedManagedAttempt(owner, planId, attemptId)` | Inspect one retained attempt, active attempts keyed by durable Plan ID, or the exact Plan and attempt. Each observation checks stored identity, controller, and any completion proof. |
| `checkpointRetainedManagedExecution(owner, request, proofSource?)` | Check the observed controller revision and apply named fields. A change that requires execution or publication proof asks the authenticated host for a fresh observation. Returns the committed revision. |
| `settleRetainedManagedCleanup(owner, request, confirmCleanup)`, `settleRetainedManagedAbandonment(owner, request, proveRecovery)` | Verify the original attempt under the receipt lock. The host confirms Git cleanup and completes the existing Work Record delivery workflow, or proves abandonment from execution-host evidence. Plans writes the matching settlement and returns its revision. A retry returns the recorded result. |
| `readRetainedRecordingFiles(owner, planId, attemptId)`, `saveRetainedRecordingIdentity(owner, planId, attemptId, source)`, `saveRetainedRecordingLink(owner, planId, attemptId, source, link)` | Read the retained proof and record provenance, fix the recording source for the attempt, or save its checked Work Record link. |

The host owns authenticated SSH requests, process lifetime and Work Record delivery coordination. Plans owns the retained
bytes, receipt locks, revisions and replay. [Retained file operations](../../../packages/plans/managed-retained-execution-files.ts) ·
[Authenticated evidence requests](../../../src/plan-store/retained-managed-execution.ts)

Real Git coverage exercises stale local targets, unavailable remotes, absent branches with a matching ref suffix,
shallow history, damaged refs, and unchanged working files, index, refs, and `FETCH_HEAD`. A resumed host turn
keeps its recorded attempt when the upstream goes offline and finishes after access returns. Legacy proof checks
the committed Plan despite local Git replacement refs. Imported continuation covers pending and canonical
settlement and rejects a changed original attempt.
