# Checkout planning

Use `checkoutPlanning` from `@runwield/plans/checkout-planning` when a Session is about to use a Plan or an attached
host has confirmed a Plan selection, or when execution needs to carry edits to Epic siblings. Use `checkoutPlanLocations.inspect` for passive reads before the user acts.
[Implementation](../../../packages/plans/checkout-planning.ts) · [Plan locations](checkout-plan-locations.md)

| Operation                  | Request                                                                                                | Result                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepareSession(request)`  | `SessionPlanningRequest` names the launch checkout and saved Plan, with an optional expected revision. | Returns the saved Plan location. Legacy checkout input checks remain separate from package document selection.                                |
| `prepareSelected(request)` | `SelectedPlanningRequest` names the checkout and location returned by selection.                       | Checks the selected Plan identity and revision before applicable planning preparation. Does not admit an imported execution to edit its body. |

An admitted Session uses the saved package and revision. Opening or preparing Plan prose does not reattach an
execution checkout, import controller state, or discover a repository document. A separate action can check a target
or prepare a code checkout when needed. Project Runtime owns the Git effects.
[Target preparation](../runwield-package-architecture.md#checkout-planning-target)

## Epic sibling scope

Saved sibling edits already live in the store. The checkout synchronization described here is historical compatibility
for checkout-backed preparation outside admitted package document operations.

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
