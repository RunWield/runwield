# Checkout planning

Use `checkoutPlanning` from `@runwield/plans/checkout-planning` when a Session is about to use a Plan or an attached
host has confirmed a Plan selection, or when execution needs to carry edits to Epic siblings. Use `checkoutPlanLocations.inspect` for passive reads before the user acts.
[Implementation](../../../packages/plans/checkout-planning.ts) · [Plan locations](checkout-plan-locations.md)

| Operation                  | Request                                                                                                                                              | Result                                                                                                                                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prepareSession(request)`  | `SessionPlanningRequest` carries the launch checkout as `projectRoot`, the saved `planName`, and an optional `expectedRevision` for a retained Plan. | Returns the authoritative `CheckoutPlanLocation` with `documentRoot` and the loaded Plan, or the established location for an in-place, missing, or archived Plan. With an expected retained revision, throws if the selected or materialized document no longer matches what the user approved.        |
| `prepareSelected(request)` | `SelectedPlanningRequest` carries `projectRoot`, `planName`, and the `location` returned by passive selection.                                       | Returns after completing applicable preparation. For an admitted Plan that needs a retained checkout, Plans rechecks the selected identity and revision under its workflow locks. For a retained selection it prepares the Session location and verifies that the prepared Plan keeps the selected ID. |

For a retained Session, Plans prepares existing workflow state and checks for a recoverable missing checkout before
selecting the saved document. A Plan that can be used in place keeps its document directory, including in a non-Git
project. Plans prepares an Epic target before opening a child that needs a planning checkout. When the approved
Sequence child exists in its parent's checkout, Plans can carry that document into a newly prepared child checkout.
It accounts for the stable ID when verifying the copied revision. An admitted canonical Session follows its existing
workflow preparation under the canonical owner.

Plans uses the stable Plan ID and the registry to select an existing checkout or prepare one from the target.
A reusable planning checkout can import new target code while preserving its saved Plan. Plans checks the target,
registered document, Git attachment, and saved preparation evidence before changing the checkout. Project Runtime
owns Git operations and registry writes. Plans owns the document binding and transition recovery. Conflicting
identities, stale documents, and unsafe Git changes are reported through the existing errors. [Target preparation](../runwield-package-architecture.md#checkout-planning-target)

## Epic sibling scope

`checkoutPlanning.reconcileSiblingScopes(request)` takes a `SiblingScopeRequest` with the selected child's
`planName` and the `checkoutRoot` where Planner made its edits. Plans resolves the selected document and its
Epic, then returns the checkout-relative paths of changed sibling Plan documents for Workflow's preparation
checkpoint. It excludes the selected child, nested documents, and Epic artifacts. Plans checks the checkout’s Plan
owner before reading Git changes, including for direct calls outside a Session. A canonical checkout, a missing
selected document, or a Plan without an Epic returns an empty list. A newly split retained draft travels with the child.

For an existing sibling, Plans compares normalized scope against the current checkout's committed copy. Changes
to approval state and legacy formatting alone leave the sibling's scope and lifecycle intact. A registered
checkout owns its sibling document. Plans verifies that checkout's attachment and the sibling's identity, then
uses the committed copy to reconcile compatible edits from both checkouts. An approved or ready sibling goes
back to draft when its scope changes. A retry can refresh the local copy from scope already synchronized to a
registered sibling, preserving any later approval or execution state. Conflicts and new edits to a started sibling
stop preparation and preserve both documents.

Workflow runs this operation before taking the selected Plan's transition lock when reusing an execution checkout.
Plans takes each authoritative checkout's catalog lock before its sibling lock and releases both before saving the
checkout copy with its expected revision. This order lets sibling starts reconcile without taking each other's locks
out of order. Plans owns the comparison, sibling writes, and approval reset because those depend on which
document is authoritative. Workflow uses the returned paths when recording the checkpoint. [Sibling scope implementation](../../../packages/plans/planning-sibling-scopes.ts)
