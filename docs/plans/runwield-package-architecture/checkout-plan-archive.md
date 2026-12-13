# Checkout Plan archive and restore

The native CLI and Load Plan hand the observed Plan and confirmed action to
[`@runwield/plans/checkout-archive`](../../../packages/plans/checkout-archive.ts).
The application owns prompts, background activity and output. Plans owns admission, source selection, checked
archive and restore, and the per-Plan result. Project lifecycle clients keep their existing ID-and-revision
requests and committed lifecycle receipts.
[Core lifecycle requirements](../../prd/runwield-core-prd.md#plan-lifecycle) ·
[Project lifecycle contract](../../../packages/plans/lifecycle.ts) ·
[Archive implementation](../../../packages/plans/checkout-archive/operations.ts)

| Operation                          | Input and result                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `archiveObserved`                  | Checkout, displayed name, ID when available, and revision, with optional archive reason and force. The single-Plan flow also carries confirmed abandonment when applicable. Returns the moved Plan, its paths, Front Matter and any moved Epic Artifact references.                                                                                                     |
| `restoreObserved`                  | Checkout and the displayed archived name, ID when available, and revision. Returns the restored Plan under its saved name and ID.                                                                                                                                                                                                                                       |
| `observeActive`                    | Checkout, name and optional catalog entry. Returns the authoritative generation after checking the listed ID, status, classification and parent.                                                                                                                                                                                                                        |
| `observeArchived`                  | Checkout and archived name or ID. Returns the archived generation and the document root from that same read for directory confirmation.                                                                                                                                                                                                                                 |
| `archiveEpicFamily`                | Checkout and observed versions of the Epic and its children. Checks every confirmed generation before the first move. Each child moves before the Epic using one timestamp for the family. The result reports the moves and any retained child directory cleanup notice.                                                                                                |
| `prepareBulk`                      | Checkout and an exact status. Returns the names to confirm and a bound `archive` operation. Each matched parent or standalone Plan is attempted first, followed by its children when the parent succeeds. Child status does not affect selection. Each move checks the revision captured before confirmation. The result includes matched, archived and failed entries. |
| `archiveCatalog`, `restoreCatalog` | Admitted Project and Plan ID with the observed revision, plus archive intent where applicable. Return the Plan ID and exact committed revision to the Project lifecycle adapter.                                                                                                                                                                                        |

A named CLI archive or restore can admit a fresh matching clone before resolving an otherwise unavailable target.
With a visible target, the CLI keeps the generation seen before its confirmation. Archive listing is passive.
Bulk archive uses the visible catalog to select matching families before preparing their workflows. An unrelated
interruption leaves an empty selection or a healthy match available. A selected Plan whose preparation is blocked
is reported alongside successful moves. Bulk archive asks for no identity choice when there are no visible
candidates. Bulk and Epic archive both check each listed member's identity, classification and parent against
the same authoritative document that supplies its revision.

The checkout transition keeps its current catalog and Plan locks, journal names and recovery evidence.
Retained checkout moves compare the exact bytes seen before confirmation under the owner lock. A body edit or an
anonymous replacement requires a new confirmation. Plans can assign an ID to the exact authorized anonymous document
after the check. Moves refuse existing destinations and preserve the destination after the source has been removed. Directory sync is best effort on the host filesystem. The
retained Epic child directory is removed only when empty.
Package-backed moves use the existing canonical catalog, history capture and durable revision. An unresolved
original execution still blocks archiving, including when forced. A confirmed abandonment follows the existing
recovery flow. Forced archive records an imported attempt as lost only when the original directory, recorded
branch, and Git worktree attachment are all absent. If any check cannot confirm absence, preserve the attempt.
Archived documents and their resources remain readable from the Plan store.
[Checkout transactions](checkout-plan-transactions.md) ·
[Plan document sources](checkout-plan-documents.md) ·
[Catalog lifecycle driver](../../../packages/plans/catalog-lifecycle.ts)

Archive and restore keep stored Plan history intact. Age-based deletion uses the separately confirmed
[retention operation](retention.md).
