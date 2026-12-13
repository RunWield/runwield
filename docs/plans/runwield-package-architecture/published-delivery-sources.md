# Published Plan and Work Record sources

Plans owns the source read after sealing and after cleanup. Workflow and its host use the returned Plan and Work Record
evidence to report delivery and resume a saved publication. The delivery transaction still owns target verification,
the saved upstream, and cleanup. The process running wld reads Git evidence from its execution checkout and saved Plan evidence from the configured store. The checkout entry point
also owns the current recording family, historical retry, and in-place settlement. Retained inputs and historical Git
artifacts describe the original delivery. They cannot replace live package prose. A backlink or settlement updates
metadata at the current checked revision and preserves later prose edits.

| Operation                                                                   | Caller and contract                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readPublishedDeliverySources(checkout, attempt)`                           | Workflow, host reporting, and Recorder preparation pass the Plan ID and the candidate or confirmed publication phase. A package reference binds the exact attempt and immutable input. Historical reads use the artifact commit and the Plan name. Returns the delivered Plan and, when eligible, the Work Record owner. A child remains the delivered Plan even when the Epic owns recording. |
| `readOwnerDeliverySources(owner, reference, confirmed)`                     | Plans uses the verified store identity. Reads the frozen family and its matching current or historical receipt. A confirmed request requires that receipt. A candidate can provide frozen input for recording preparation before publication.                                                                                                                                                  |
| `readPublishedRecordMarkdown(checkout, attempt, path)`                      | Completion reporting provide the published commit and one flat Markdown path under `docs/work-records/`. Returns its sealed prepared or copied bytes for the matching package receipt, or decoded Markdown from the recorded Git commit for a historical delivery. An ineligible or absent path returns `null`.                                                                                |
| `publishedWorkRecordFailed(checkout, attempt)`                              | Workflow determines whether historical recording failed using the Plan paths in the artifact commit and the eligible Epic in that tree. Package recording has its own settlement. This branch checks the retained copy input before returning.                                                                                                                                                 |
| `checkoutWorkRecords.retainPublishedSource(checkout, attempt)`              | Plans retains the matching package recording reference or preserves the historical Git commit and controller receipt after publication proof.                                                                                                                                                                                                                                                  |
| `checkoutWorkRecords.settlePublished(checkout, attempt, mnemoteca)`         | After Workflow proves delivery and settles the package receipt, Plans retains the published recording source, reads the canonical manifest, and settles the prepared record. Workflow keeps cleanup pending if the index write needs to retry.                                                                                                                                                 |
| `checkoutWorkRecords.readActiveSource(checkout, planName)`                  | Read the requested Plan directly. Recorder preparation uses this for the executing child’s current checkpoint when its Plan ID matches the sealed delivery.                                                                                                                                                                                                                                    |
| `checkoutWorkRecords.resolveSource(checkout, planName, pendingPublication)` | Resolve the recording owner for automatic generation and Workflow reporting. Active and archived children are collected through the selected Plan owner. A child resolves to its terminal Epic, including the reviewed done-enough case during preparation.                                                                                                                                    |
| `checkoutWorkRecords.inspectPublishedSource(checkout, planName)`            | Inspect frozen publication evidence and the writable backlink revision without recreating missing files.                                                                                                                                                                                                                                                                                       |
| `checkoutWorkRecords.preparePublishedSource(checkout, planName)`            | A deliberate Recorder retry reads frozen prose and the current owner’s backlink and revision. A missing historical checkout document is restored under the existing catalog and Plan locks with an atomic create-if-absent. Plans rechecks the restored identity and preserves any competing document.                                                                                         |
| `checkoutWorkRecords.bindRetainedInPlaceSource(checkout, planName)`         | Keep the original Epic identity when ordinary retained validation verifies a child before the Recorder runs. A later reservation belongs to that child attempt.                                                                                                                                                                                                                                |
| `checkoutWorkRecords.settleInPlace(checkout, planName, mnemoteca, options)` | Finish an admitted non-Git package delivery or reconcile previously verified delivery. Plans checks the requesting checkout and Plan ID against the admitted owner. A saved Workflow supplies its durable attempt ID. Package replay requires the current delivery receipt. An admitted retained checkout verifies the Plan, its recording owner, and the record’s provenance before approval. |

The observation paths use saved evidence. Historical Plan reads use the artifact commit, while historical Work Record
Markdown uses the published commit. Package reads use the input ID and digest with the owner, repository, Plan, and
attempt bindings. The package historical receipt chain allows a later attempt to coexist with an earlier delivered
source. A deliberate recording retry continues to recheck the publication authority through
[Plan publication recovery](publication-recovery.md).

The checkout owner reconciles older worktree registry rows from Plan identity evidence before historical restoration.
The checked writer initializes controller state and requests a Workspace search refresh when it creates the missing Plan.
Native record approval requests the same refresh when the Markdown changes. The prepared package owner retains copy
locations and settles declared supersession before approval. The same retained checkout record lock serializes approval,
replacement, deletion, and supersession. The retained child’s delivery evidence records the Epic and reserved Work Record IDs,
including when the Recorder fails after reservation. An explicit retry checks those IDs against the original Epic
and keeps the reservation keyed to the child’s in-place attempt. The retry command shown on failure names the
delivered child so it opens that reservation. Where recording begins after verification, the
durable Epic identity and that attempt’s recorded Work Record reservation establish the link together.
An older child can use a matching record ID from its own backlink or Recorder checkpoint. A shared Epic name alone
carries no approval authority. Package settlement holds the canonical record writer lock through index repair.
Package reporting uses the frozen delivery to identify the recording owner.
If recording initially failed, replay reports a successful backlink only when its record ID matches the
original attempt’s durable Recorder reservation. Retry stops before recording when a different delivery of the
same Epic owns its current backlink. Replay preserves the frozen manifest. Replay repairs the configured index. Recorder turns remain with the host.

[Observation implementation](../../../packages/plans/published-sources.ts) ·
[Checkout recording and settlement](../../../packages/plans/checkout-work-records.ts) ·
[Historical recording source](../../../packages/plans/published-recording-source.ts)
