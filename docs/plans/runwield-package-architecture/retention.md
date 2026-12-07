# Plan and Work Record retention

Plans owns the Project policy, passive previews, and confirmed pruning of archived Plan families and Work Records.
The CLI displays the preview, asks for approval, and reports the result. The archive reminder and Work Record
list use the same previews as the prune commands.
[Plans interface](../../../packages/plans/retention.ts) · [Plan pruning](../../prd/runwield-core-prd.md#plan-lifecycle) ·
[Work Record pruning](../../prd/runwield-core-prd.md#work-records)

| `projectRetention` operation                           | Result                                                                                                                                                                                                         |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `previewPlans(projectRoot)`                            | Returns the Project policy and archived units grouped as due, spared by the count floor, within the age window, or ineligible. A due unit carries its approval token and the family members shown to the user. |
| `previewRecords(projectRoot)`                          | Returns the Project policy and due Work Records, with each record’s stable ID, title, and approval token.                                                                                                      |
| `pending(projectRoot, kind)`                           | Reads the remaining approved tokens and display labels from an interrupted batch in the selected checkout.                                                                                                     |
| `confirm(projectRoot, kind, approved, mnemotecaPort?)` | Applies an explicitly approved batch. Returns the labels deleted or skipped after revalidation. The optional process port is the existing Work Record Mnemoteca boundary.                                      |

## Policy and eligibility

Plans reads both policies from the Project scope through native settings. Linked worktrees use the primary
checkout’s settings. Each policy combines an age window with a minimum count. A zero age leaves the count floor
in force. Dry runs and reminders read policy and current storage without admitting a Project, adopting its
runtime, repairing pending state, or writing an approval.

An archived Plan family needs Work Record provenance covering the root Plan. An active child or a member needed
by unfinished execution, publication or recording protects the family. Work Records that cover remaining
archived Plans or that are needed by unfinished publication or recording stay protected. Plan and Work Record
eligibility uses current catalog and recovery evidence.

## Confirmation and recovery

The selected checkout owns the batch journal. Its stable Project, repository, checkout, and personal owner
binding limits replay to the same checkout and owner. Plans validates all tokens and labels before saving a new
batch. A nonempty interrupted batch takes precedence over new input and keeps its original token set. Replay skips
malformed tokens from an older batch bound to the same checkout. No journal is written for a new empty batch.
Passive reads leave an older, bound empty journal in place and show newly due items. Confirmation clears or
replaces the empty journal under the batch lock. Plans rechecks membership, revisions, policy, and pins under the Plan and Work Record locks before deletion.
A token that no longer selects an eligible candidate is skipped. Retained checkout approvals bind each file’s identity
and byte digest. Active descendant documents and unfinished attempts protect the archived family. For a registered
attempt, Plans reads the child’s explicit parent from its verified execution checkout or from Git recovery evidence
when that checkout is missing. An unresolved relationship protects the legacy archives. Approvals that predate file
evidence are skipped. Legacy filenames with a colon or backslash cannot enter the prune journal. When a child file
uses either character, the whole family stays. An archive directory without a Markdown parent stays ineligible.
Under its catalog lock, Plans records a private staging directory reservation before creating the directory on the
archive filesystem, outside the family directory. Retry can remove an empty directory left by that reservation.
The journal records the staging directory identity before moving any member and records the later commit decision.
Retry restores uncommitted staging before rechecking eligibility. Core restores an edited file or a file whose
original directory moved if the original path is still safe. Otherwise Core saves it under a filename based on
its member number in a separate directory and reports both paths. Committed cleanup checks each file’s identity
and bytes again through held file descriptors and continues other approved families when it preserves changed
content. When restoring a detached editor save would overwrite another file, Core verifies the saved file against
its cleanup receipt, leaves it at the detached path, and reports that path. Core leaves unrelated files in the staging
directory, including files that happen to have a recovery filename, and continues the batch. On POSIX, a process with
an open write descriptor can still write after the final check and unlink. Those later writes exist only through open
descriptors if the unlink removed the file’s last name. Pruning can recover edits observed by the final check.

The canonical owner records deletion effects independently of checkout copy cleanup. A pruned Plan family loses
its packages and milestone versions. For a Work Record, retry finishes removal of recorded source locations and
the derived Mnemoteca entry for the same ID. A newly imported replacement keeps its locations and index entry.
Copy cleanup uses the recorded repository and file digest in the bound checkout. Edited or replaced copies are
preserved. The cleanup journal can recover a file displaced during an interrupted removal. The checkout deletion
remains uncommitted.

[Plan pruning scenarios](../../../apps/cli/cmd/plans/prune.test.ts) ·
[Work Record pruning scenarios](../../../test-support/integration/work-records/package-store.test.ts)
