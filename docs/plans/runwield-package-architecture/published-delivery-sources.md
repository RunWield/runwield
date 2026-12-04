# Published Plan and Work Record sources

Plans owns the source read after sealing and after cleanup. Workflow and its host use the returned Plan and Work Record
evidence to report delivery and resume a saved publication. The delivery transaction still owns target verification,
the saved upstream, and cleanup. At the managed boundary, the production client uses the existing Project Store queries.
The SSH service dispatches source reads with the authenticated store owner, including when the laptop has no checkout.
The remote proof command and the process harness call the same Plans read as the local host.

| Operation | Caller and contract |
| --- | --- |
| `readPublishedDeliverySources(checkout, attempt)` | Workflow, host reporting, and Recorder preparation pass the Plan ID and the candidate or confirmed publication phase. A package reference binds the exact attempt and immutable input. Historical reads use the artifact commit and the Plan name. Returns the delivered Plan and, when eligible, the Work Record owner. A child remains the delivered Plan even when the Epic owns recording. |
| `readOwnerDeliverySources(owner, reference, confirmed)` | The SSH service and Plans use the verified store identity. Reads the frozen family and its matching current or historical receipt. A confirmed request requires that receipt. A candidate can provide frozen input for recording preparation before publication. |
| `readPublishedRecordMarkdown(checkout, attempt, path)` | Completion reporting and the remote proof command provide the published commit and one flat Markdown path under `docs/work-records/`. Returns its sealed prepared or copied bytes for the matching package receipt, or decoded Markdown from the recorded Git commit for a historical delivery. An ineligible or absent path returns `null`. |
| `publishedWorkRecordFailed(checkout, attempt)` | Workflow determines whether historical recording failed using the Plan paths in the artifact commit and the eligible Epic in that tree. Package recording has its own settlement. This branch checks the retained copy input before returning. |
| `retainPublishedWorkRecordSource(checkout, attempt)` | Settlement calls this after publication proof. Plans retains the matching package recording reference or preserves the historical Git commit and controller receipt. Managed settlement uses the existing owner command. |
| `preparePublishedWorkRecordSource(checkout, planName)` | The deliberate Recorder retry action reads frozen prose and the current owner’s backlink and revision. The package’s restricted inspection returns a ready source, a historical checkout restoration request, or `null`. An application adapter handles the restoration and asks Plans to reread the exact restored Plan before returning a writable revision. |

The observation paths use saved evidence. Historical Plan reads use the artifact commit, while historical Work Record
Markdown uses the published commit. Package reads use the input ID and digest with the owner, repository, Plan, and
attempt bindings. The package historical receipt chain allows a later attempt to coexist with an earlier delivered
source. A deliberate recording retry continues to recheck the publication authority through
[Plan publication recovery](publication-recovery.md).

The application adapter remains because the legacy checkout writer prepares migration of old registry entries using
Plan identity evidence, initializes controller state, and requests a Workspace index refresh. It first asks Plans to
inspect without writing. If the historical path is missing, the existing writer acquires catalog and Plan locks,
rejects a concurrent claimant, and installs the document with an atomic create-if-absent. Plans checks the restored
identity and reads the current backlink revision. Once the legacy checkout writer and registry preparation are owned by
packages, Plans can perform this action directly and remove the adapter.
[Observation implementation](../../../packages/plans/published-sources.ts) ·
[Recording source implementation](../../../packages/plans/published-recording-source.ts) ·
[Checkout repair adapter](../../../src/plan-store/recording-source-repair.ts) ·
[Managed client](../../../packages/plans/managed-publication.ts)
