# Checkout Workflow Plan locations

Workflow, Session Runtime, and checkout hosts use `checkoutPlanLocations` from
`@runwield/plans/checkout-plan-locations`. A location identifies the Workflow Plan document and the checkout that
owns its worktree records. [Implementation](../../../packages/plans/checkout-plan-locations.ts)

| Operation                                                | Contract                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inspect(cwd, planName, options?)`                       | Passively selects the current document. It can return an unstarted planning document, a published child snapshot, or Git evidence from a missing execution checkout. On managed SSH it inspects execution context through the pinned connection. |
| `resolve(cwd, planName, options?)`                       | Selects the document for an existing action. It admits managed execution context when needed. Retained Plans that require a new planning checkout report that planning must start first.                                                         |
| `hasActiveExecutionCheckout(location)`                   | Matches an active worktree through the recorded worktree ID or verified document directory. A recorded attempt uses its own verified registry, including when the Plan was opened from a different linked clone.                                 |
| `planningPreparation(location)`                          | Tells the host whether to prepare planning through a session or through the admitted workflow. An absent result means no further checkout preparation is needed.                                                                                 |
| `withPlanningWorkflow(cwd, planName, location, prepare)` | Admits the inspected local Plan and checks the same name, identity, and revision under workflow locks before the host prepares its checkout.                                                                                                     |
| `needsSessionPlanningWorktree(attrs)`                    | Reports whether a target-backed retained Plan needs an isolated planning checkout when its session starts.                                                                                                                                       |

`CheckoutPlanLocationOptions.loadFromTarget` selects the published child family, even when a sibling copy is present
in its parent's planning checkout. Existing registered child documents and their verified identity retain priority.

| Location property              | Meaning                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `registryRoot`                 | The original checkout associated with the selected Plan location.                                                   |
| `documentRoot`                 | The checkout or logical document directory returned for this lookup.                                                |
| `plan`                         | The loaded Plan, or `null` when absent or archived under the selected authority.                                    |
| `archived`                     | The selected authority holds an archived Plan.                                                                      |
| `missingExecutionCheckout`     | A passive read found a Git snapshot for the recorded checkout that is missing on disk.                              |
| `access`                       | An opaque local Plan access handle. It preserves the selected identity and document generation for later admission. |
| `parentDocument`               | The Sequence child was read from its parent's registered document checkout.                                         |
| `planningNotStarted`           | The Plan still needs an isolated planning checkout.                                                                 |
| `publishedSnapshot`            | The selected document is a target-branch snapshot.                                                                  |
| `resumeInterruptedPreparation` | The selected authority recorded execution evidence that the action can check for resumption.                        |

The local catalog lookup checks name, identity and revision under its read lock. Ambiguous worktrees, conflicting
identities, and missing registered documents retain their errors. The lookup leaves retained Git and checkout files
untouched. Host actions still prepare worktrees and repair missing execution directories.
[Checkout Plan access](checkout-plan-access.md) · [Checkout Plan documents](checkout-plan-documents.md) ·
[Execution worktree rescue](../../../src/shared/workflow/execution-worktree-rescue.ts)
