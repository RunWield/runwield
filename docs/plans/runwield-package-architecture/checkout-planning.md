# Checkout planning

Use `checkoutPlanning` from `@runwield/plans/checkout-planning` when a Session is about to use a Plan or an attached
host has confirmed a Plan selection. Use `checkoutPlanLocations.inspect` for passive reads before the user acts.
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
