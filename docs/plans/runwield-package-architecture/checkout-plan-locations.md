# Checkout Workflow Plan locations

Workflow, Session Runtime, and checkout hosts use `checkoutPlanLocations` from
`@runwield/plans/checkout-plan-locations`. A location identifies the Workflow Plan document and the checkout that
owns its worktree records. [Implementation](../../../packages/plans/checkout-plan-locations.ts)

| Operation                                                   | Contract                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect(cwd, planName, options?)`                          | Passively selects the current document. It can return an unstarted planning document, a published child snapshot, or Git evidence from a missing execution checkout. On SSH it inspects the execution host's checkout.                                                 |
| `resolve(cwd, planName, options?)`                          | Selects the document for an existing action. It admits the execution checkout when needed. Retained Plans that require a new planning checkout report that planning must start first.                                                                                  |
| `readMissingExecutionPlan(projectRoot, source)`             | Passively reads the recorded branch or a single provable rescue tip, with the local checkout controller projection. Returns `null` when no source qualifies.                                                                                                           |
| `recoverMissingExecutionCheckout(projectRoot, attempt)`     | Reattaches the validated attempt to its recorded path and enters its Runtime. Returns the selected Git source ref on success or the reason recovery could not finish. Validation uses the ref to report whether it restored the branch as well as the checkout.        |
| `recoverMissingExecutionCheckoutForPlanning(cwd, planName)` | Resolves the primary registry and attempts recovery for the selected retained Plan before Session planning. Skips attempts with publication cleanup evidence and leaves existing paths intact. The subsequent location lookup determines whether planning can proceed. |
| `hasActiveExecutionCheckout(location)`                      | Matches an active worktree through the recorded worktree ID or verified document directory. A recorded attempt uses its own verified registry, including when the Plan was opened from a different linked clone.                                                       |
| `planningPreparation(location)`                             | Tells the host whether to prepare planning through a session or through the admitted workflow. An absent result means no further checkout preparation is needed.                                                                                                       |
| `withPlanningWorkflow(cwd, planName, location, prepare)`    | Admits the inspected local Plan and checks the same name, identity, and revision under workflow locks before the host prepares its checkout.                                                                                                                           |
| `needsSessionPlanningWorktree(attrs)`                       | Reports whether a target-backed retained Plan needs an isolated planning checkout when its session starts.                                                                                                                                                             |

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
identities, and missing registered documents retain their errors. Location inspection leaves Git refs, checkout
files, and controller state untouched.

## Missing execution checkouts

`ExecutionPlanSnapshotSource` carries `planName`, optional `planId`, `branch`, and `baseCommit`.
`MissingExecutionCheckoutAttempt` adds the observed attempt `id` and recorded checkout `path`.
`MissingExecutionCheckoutRecovery` is `{ recovered: true, sourceRef: string }` or
`{ recovered: false, reason: string }`. Git evidence lookup errors that prevent reading a snapshot still propagate.
A Runtime failure or existing checkout path produces a recovery reason. The planning method returns `void` and
continues to normal Plan selection after a recovery result. Ambiguous registry selection and unavailable Git
evidence still surface through the action.

Plans examines local refs and commits without fetching missing objects. The recorded branch takes precedence.
Rescue requires a single tip after grouping refs that name the same commit and excluding ancestor tips. The rescue
commit must contain the matching Plan ID and execution status and descend from the recorded base. Project Runtime
rechecks the observed attempt and source under its mutation lock, owns the reattachment journal and Git writes,
and can prove a stale Plan ID only on the recorded branch using the canonical backpointer. Passive reads never
reattach a checkout. Canonical Session planning still follows managed Plan preparation and its existing original
execution admission. [Checkout Plan access](checkout-plan-access.md) ·
[Checkout Plan documents](checkout-plan-documents.md) ·
[Project Runtime reattachment](../../../packages/project-runtime/worktree-reattach.ts)


## Deliberate workflow preparation

Checkout hosts use `checkoutWorkflowPreparation` from `@runwield/plans/checkout-workflow-preparation`
when a user starts or advances a Plan action. It uses the existing checkout admission, Plan documents,
controller, transition recovery, and publication owners. Workflow supplies the resolved execution target and
runs the Git, Session, and validation steps. [Implementation](../../../packages/plans/checkout-workflow-preparation.ts)

| Operation | Contract |
| --- | --- |
| `prepareController(projectRoot, planName)` | Admits a canonical Plan if needed. For a retained Plan, prepares the registry, checks the registered document when its checkout exists, initializes the controller, and returns the document checkout. |
| `prepareWorkflow(projectRoot, planName, access?)` | Selects or reopens the admitted Plan. For a canonical Plan, enters Project Runtime, reconciles pending Plan transitions under workflow locks, and releases an abandoned attempt only after confirming settlement. An unfinished managed import continues under its checked original execution owner. For a retained Plan, prepares the controller and backfills a missing ID for an eligible saved document. Refreshes applicable publication proof for validated Plans, including target-only documents, and returns the current location. |
| `prepareDependencies(projectRoot, parentPlan)` | Prepares each child under its existing owner before the host evaluates a sibling dependency. |
| `withExecutionAdmission(cwd, planName, run)` | Prepares the registry and holds the admitted workflow locks and execution journal scope while the host starts execution. Reconciles an abandoned attempt before running and returns a typed continuation error when the attempt belongs to another repository. Runs the callback directly for retained checkout execution. |
| `reserveExecution(planName, request)` | Checks the expected revision and verifies the reviewed input under the owner's locks. Keeps an eligible existing attempt or reserves the new attempt with its owner, repository, and immutable inputs. Records the resolved target when the definition has none. Without a canonical admission, returns the proposed or generated attempt ID for the retained checkout workflow. |
| `readFrozenExecutionDocuments(planName, input)` | Matches the supplied input to the recorded attempt and checks the Plan's membership. Returns its approved Markdown and the combined documents from the retained versions. Returns no package documents for retained checkout execution. |
| `prepareValidationInput(cwd, planName)` | Checks that the recorded attempt belongs to the current repository. Recovers interrupted recording preparation and checks the retained input when publication has yet to record it. |

The `PlanExecutionReservation` request and `FrozenPlanExecutionDocuments` result types are available from
`@runwield/plans/execution`. `PackageExecutionContinuation` is exported with the preparation operations and
carries the existing attempt binding. Transitions that still require evidence and conflicting ownership surface
as errors. Passive Plan reads continue to use `checkoutPlanLocations.inspect` or the checkout document catalog.
Preparing controller and publication facts leaves creation of a planning checkout to the session-start workflow.
