# Native Plan submission

Saved Plan reads and edits bind to the personal package. Checkout admission sets code context and does not
select a different live document. Execution admission is separate.

Native Pi and Claude CLI hosts bind the Tools registry's `plan_written` definition with
`createPlanWrittenTool` from `@runwield/session-runtime/host/plan-submission`. Session Runtime also uses this
binding to open a saved Plan for a new review. The binding captures the active Session and planning metadata,
requests review using the Session's interaction adapter, and publishes the accepted outcome to Workflow.
[Native host implementation](../../../packages/session-runtime/plan-written-tool.ts)

Tools supplies the schema, input normalization, and execution-policy parameters. Plans selects the admitted
package, reconciles interrupted writes, checks revisions, and owns document writes, identity, review receipts, and
readiness. Session Runtime uses the submission contract to return the saved prose and `expectedRevision` without
opening review. A submitting Agent must read the latest
revision after a stale write.
[Plans submission](../../../packages/plans/checkout-plan-submission.ts) · [Checkout Plan review](checkout-plan-review.md)

The native binding records a verification command after validating the Plan's execution policy. Discovery preserves
an existing setting. A user-selected command can replace it. The Pi settings and Project Runtime APIs retain the
project setting and track the checkout write.

Session Runtime can retry a saved Sequence Run handoff using the Plans receipt and the reviewed child evidence.
A new saved-Plan review opens the selected Plan for a fresh decision. The host binds the accepted decision to the
Session and publishes a structured outcome. Workflow decides how to continue, including running a child,
starting Epic decomposition, or leaving an approved Plan saved.
[Sequence handoff](../../../packages/session-runtime/plan-written-tool/sequence-review-handoff.ts) ·
[Workflow decisions](../../../packages/workflow/decisions.ts)

`@runwield/session-runtime/plan-review-recovery` shares review retry behavior with direct and attached reviews.
`@runwield/plans/plan-approval` owns the approval actions used by native reviews, CLI, and browser review controls.
The package guard keeps the native binding out of browser and SSH worker dependencies. It also rejects the retired
application paths and imports of private binding helpers.
