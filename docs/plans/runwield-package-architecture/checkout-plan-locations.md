# Checkout Workflow Plan locations

Workflow, Session Runtime, and checkout hosts use `checkoutPlanLocations` from
`@runwield/plans/checkout-plan-locations`. A saved Plan location identifies package content and retains the
checkout context needed for later actions. [Implementation](../../../packages/plans/checkout-plan-locations.ts)

| Operation                                               | Contract                                                                                                                                                   |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect(cwd, planName, options?)`                      | Passively reads the admitted package, generation, and archive state. Does not inspect an execution registry or look for a Git snapshot.                    |
| `resolve(cwd, planName, options?)`                      | Resolves a location for an action. In a package scope, the package supplies the document and recorded execution evidence identifies the registry to check. |
| `recoverMissingExecutionCheckout(projectRoot, attempt)` | Deliberately reattaches a verified attempt to its recorded path. Returns the Git source ref or a recovery reason.                                          |
| `hasActiveExecutionCheckout(location)`                  | Checks the original attempt registry, including when the Plan opened from a linked clone.                                                                  |
| `needsSessionPlanningWorktree(attrs)`                   | Reports whether an older target-backed checkout flow needs planning preparation. An admitted package does not require a checkout for its document.         |

`plan`, `archived`, and `access` describe the saved generation and its opaque admission. `registryRoot` describes
checkout context, not document authority. `documentRoot` is the host's returned document context directory; use
`discoverDocumentRoot` for the package directory. Historical compatibility fields such as `publishedSnapshot`,
`missingExecutionCheckout`, `parentDocument`, `planningNotStarted`, and `loadFromTarget` do not select live package prose.

## Missing execution checkouts

`ExecutionPlanSnapshotSource` carries `planName`, optional `planId`, `branch`, and `baseCommit`.
`MissingExecutionCheckoutAttempt` adds the observed attempt `id` and recorded checkout `path`.
`MissingExecutionCheckoutRecovery` is `{ recovered: true, sourceRef: string }` or
`{ recovered: false, reason: string }`. These types describe historical checkout evidence and deliberate reattachment, never a substitute document.
A Runtime failure or existing checkout path produces a recovery reason. The planning method returns `void` and
continues to normal Plan selection after a recovery result. Ambiguous registry selection and unavailable Git
evidence still surface through the action.

Plans examines local refs and commits without fetching missing objects. The recorded branch takes precedence.
Rescue requires a single tip after grouping refs that name the same commit and excluding ancestor tips. The rescue
commit must contain the matching Plan ID and execution status and descend from the recorded base. Project Runtime
rechecks the observed attempt and source under its mutation lock, owns the reattachment journal and Git writes,
and can prove a stale Plan ID only on the recorded branch using the canonical backpointer. Passive reads never reattach a checkout. Saved-Plan opening and planning do not require this check. [Checkout Plan access](checkout-plan-access.md) ·
[Checkout Plan documents](checkout-plan-documents.md) ·
[Project Runtime reattachment](../../../packages/project-runtime/worktree-reattach.ts)

## Deliberate workflow preparation

Checkout hosts use `checkoutWorkflowPreparation` from `@runwield/plans/checkout-workflow-preparation`
when a user starts or advances a Plan action. It uses the existing checkout admission, Plan documents,
controller, transition recovery, and publication owners. Workflow supplies the resolved execution target and
runs the Git, Session, and validation steps. [Implementation](../../../packages/plans/checkout-workflow-preparation.ts)

| Operation                                         | Contract                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepareController(projectRoot, planName)`        | Loads the package when admitted. Historical checkout controller preparation is separate from package document access.                                                                                                                                                                                                                                                            |
| `prepareWorkflow(projectRoot, planName, access?)` | Reopens the selected package. Reconciles pending transitions under workflow locks for a deliberate action and releases a canonical attempt only after settlement. Uses passive package location inspection for the returned document.                                                                                                                                            |
| `prepareDependencies(projectRoot, parentPlan)`    | Prepares each child under its existing owner before the host evaluates a sibling dependency.                                                                                                                                                                                                                                                                                     |
| `withExecutionAdmission(cwd, planName, run)`      | Prepares the registry and holds the admitted workflow locks and execution journal scope while the host starts execution. Reconciles an abandoned attempt before running and returns a typed continuation error when the attempt belongs to another repository. Runs the callback directly for retained checkout execution.                                                       |
| `reserveExecution(planName, request)`             | Checks the expected revision and verifies the reviewed input under the owner's locks. Keeps an eligible existing attempt or reserves the new attempt with its owner, repository, and immutable inputs. Records the resolved target when the definition has none. Without a canonical admission, returns the proposed or generated attempt ID for the retained checkout workflow. |
| `readFrozenExecutionDocuments(planName, input)`   | Matches the supplied input to the recorded attempt and checks the Plan's membership. Returns its approved Markdown and the combined documents from the retained versions. Returns no package documents for retained checkout execution.                                                                                                                                          |
| `prepareValidationInput(cwd, planName)`           | Checks that the recorded attempt belongs to the current repository. Recovers interrupted recording preparation and checks the retained input when publication has yet to record it.                                                                                                                                                                                              |

Deliberate execution entry uses `checkoutPlanAccess.withExecution` or `resumeAttempt`. It verifies the original
imported attempt and transfers the verified controller when required. `withAccess` and `withWorkflow` do not perform
that transfer or check execution Git. Missing code is an action error, independent of the saved Plan document.

The `PlanExecutionReservation` request and `FrozenPlanExecutionDocuments` result types are available from
`@runwield/plans/execution`. `PackageExecutionContinuation` is exported with the preparation operations and
carries the existing attempt binding. Transitions that still require evidence and conflicting ownership surface
as errors. Passive Plan reads continue to use `checkoutPlanLocations.inspect` or the checkout document catalog.
Preparing controller and publication facts leaves planning checkout creation to [checkout planning](checkout-planning.md).

`prepareSelectedDependencies(projectRoot, parentPlan, dependencies)` resolves the supplied dependencies against
the admitted family. It refreshes workflow and publication evidence only for matching Plans still awaiting
verification, then returns the current dependency states in input order. Missing dependencies are reported without
preparation. Conflicting family ownership stops the lookup.
