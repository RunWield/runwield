# Workflow validation contract

Workflow decides how a Plan proceeds through Mechanical Validation, Semantic Review and delivery. Plans owns the recorded attempt, checkpoint and user decisions. The interactive host binds Workflow's operations to a live Session. Attached and worker hosts can advance the same attempt through saved requests and reports. [Core validation requirements](../../prd/runwield-core-prd.md#execution-validation-and-recovery)

## Validation attempt ownership

Use `validationAttempt` from `@runwield/workflow/validation-attempt` inside the admitted checkout workflow scope.
`ValidationAttemptOptions` carries the primary Project root and Plan name, optional expected Plan and worktree IDs,
the saved response when supplied, and any accepted completion ID. `ValidationAttemptLiveness` carries either the
interactive host's `assertLive()` capability or the worker's abort signal.

| Member | Inputs and results |
| --- | --- |
| `assertLive(liveness)` | Checks operation ownership or connection cancellation before validation admits effects. |
| `resumeHostResponse(options, liveness)` | Checks a supplied decision or repair report against the saved request. A matching repair report records a ready receipt before returning its completion ID. Rejection, a saved pending request, or an already settled completion can return a validation result immediately. |
| `claim(options, liveness)` | Runs Plan Doctor, resolves the execution Plan, and claims its validation generation against the observed Plan and controller revisions. A live owner or settled completion returns its existing status. A successful claim includes the checkpoint, earlier state, execution Plan checkout, Markdown, and metadata. A worker claim includes any ready repair completion ID it can consume after a restart. |
| `settle(options, claim, result, liveness, hostReport?)` | Updates only the still-owned checkpoint. Releases the owner, preserves pending requests and accepted responses, records completion, or clears the checkpoint after verification. After publication removes the execution checkout, settlement uses the admitted Project's controller. |
| `recordRepairCompletion(options)` | Takes the Plan checkout, name, repair generation and report, with optional Session attribution and matching inline owner identity. Writes the ready receipt once. Publication repairs retain the saved next phase. Every other repair resumes at Mechanical Validation. |
| `settleClaimedRepair(options, host, completion)` | Checks the outbox report's repair generation, records the receipt, and acknowledges the report. A failed write releases the report claim for retry. |

Workflow checks process birth evidence before taking over a saved owner. Plans owns checkpoint persistence and compares
the observed document and controller revisions. Workflow retries revision conflicts in admission, settlement and receipt
writes. [Attempt owner](../../../packages/workflow/validation-attempt.ts)

## Validation execution

`runValidationAttempt` from `@runwield/workflow/validation-supervisor` admits the checkout, claims one live attempt,
then runs or rebuilds its saved phase. The live Session binds a fresh `ValidationSessionPort`, Git and local CI
ports, and the Work Record indexing process for each claim. Saved host turns supply a resume response and abort signal. Workflow
composes the worker ports after the claim, including fresh in-memory state on a revision retry.

The same phase engine reloads the canonical Plan, runs Mechanical Validation, Semantic Review, Code Review and
publication, and stops when it needs a completion or a decision. The supervisor settles a typed host wait or a result
with the matching receipt. It retries a stale Plan or controller write after releasing the claim and reloading saved
state. Operational failures pause safely and append diagnostics to the existing local or remote validation log.
[Supervisor](../../../packages/workflow/validation-supervisor.ts) · [Phase engine](../../../packages/workflow/validation-engine.ts)

Workflow drives merge repairs and isolated publication, uses the existing delivery evidence and publication
checkpoints, and resolves the next Epic child from completed Plan state. Project Runtime supplies Git and retained
worktree operations. Plans maintains the Epic document's managed Integration Notes and Child Plan Deviations sections.
The interactive host handles live Agent turns, Code Review surfaces, Session projections and the next child handoff.
Saved host turns throughout validation use Workflow and the package owners of these operations.
[Isolated publication](../../../packages/workflow/isolated-publication.ts) · [Epic continuation](../../../packages/workflow/epic-continuation.ts) · [Epic documents](../../../packages/plans/epic-review-context.ts)

## Epic integration and delivery

`readEpicDeliveryState(projectRoot, epicPlanName)` in `@runwield/plans/checkout-epic-delivery` reads the saved
Epic and locally available child delivery evidence. Plans selects the family generation and checks publication
against the owning target. A missing family or non-Git project yields no branch delivery state. Active
reconciliation can verify independent publication targets against their upstreams.

`reconcileEpicDelivery(projectRoot, epicPlanName)` in `@runwield/workflow/epic-integration` prepares admitted Plan
documents as needed and applies lifecycle transitions. Its result distinguishes an Epic with all children settled
from a retry that has only unstarted repair drafts outstanding. A named reload can call
`confirmReviewedEpicDelivery(projectRoot, epicPlanName, attrs)` to confirm final publication without preparing
child worktrees.

`runEpicIntegrationGate({ projectRoot, epicPlanName, host, localCI })` checks the observed branch head in a temporary
checkout. Results identify a pass, a saved findings report and repair child, a pause, or a reason the gate cannot
start. The gate rechecks the branch head and Plan and controller revisions before accepting review results. Session
Runtime supplies the existing live Reviewer, Code Review interactions, setup cancellation, and Mechanical
Validation. The Workflow gate can mark the Epic reviewed. Delivery evidence from Plans confirms when the checked
work reaches the final target.

[Epic gate](../../../packages/workflow/epic-integration.ts) · [Delivery evidence](../../../packages/plans/checkout-epic-delivery.ts) · [Session composition](../../../packages/session-runtime/runtime/epic-gate.ts)

## Validation execution context

Use `workflowValidationContext.resolve(options)` from `@runwield/workflow/validation-execution-context` before native
validation starts or resumes. Pass the Project checkout and Plan name. The host can also supply fallback Plan metadata,
explicit execution facts or an active workflow snapshot. Saved Plan, registry and Git evidence govern planned changes.
When those records lack execution facts, a named explicit candidate takes priority over a named active workflow.
Direct validation, including quick fixes, can use an explicit or active execution context without a retained attempt.

The resolver can create a missing Plan ID, recover a retained worktree, restore the execution Plan, and reconcile its
bindings and baseline against verified evidence. Project Runtime owns the checkout and registry operations. Plans owns
the document and controller operations. Callers keep their existing workflow scope and decide when validation runs.

- `kind: "ok"` carries the selected directory, execution mode and candidate source (`explicit`, `active_session` or
  `durable_recovery`). Worktree validation can also return the attempt ID, branch, baseline and delivery target.
  The result reports legacy-mode recovery, a restored Plan file and any repair notices.
- `kind: "blocked"` carries a stable `ValidationContextBlockReason`, such as missing or ineligible Plan evidence,
  unresolved execution mode, inconsistent registry or Git evidence, an unusable target or baseline, or an unusable
  execution Plan file. The message describes the issue and includes recovery choices when available.

Restoring a Plan file records an execution-context outcome through Workflow metrics. The retained attempt can supply
the observation's Plan ID. A resumed host review or repair uses its existing context observation.

[Validation context resolver](../../../packages/workflow/validation-execution-context.ts) · [Workflow outcomes](langfuse-exporter.md#workflow-outcomes)

## Checkout execution bindings

Workflow establishes the execution context and delegates binding repairs to
`checkoutExecutionBindings` in `@runwield/plans/checkout-execution`. Plans enters the
existing checkout workflow scope and holds the Plan lock for each repair.

| Method | Inputs and results |
| --- | --- |
| `restoreNonGit(request)` | Takes the Project directory, Plan name and observed revision. Records non-Git execution, clears delivery evidence and the validated commit. A stale revision rejects the repair. |
| `reconcileWorktree(request)` | Takes the execution checkout, Plan name and previously verified worktree ID. Re-reads the registry and rejects changed evidence. Repairs a diverged Plan ID and restores a missing worktree ID. At `validated`, it leaves the worktree ID alone. Reports whether the identity was repaired and whether the loaded Plan lacked worktree mode. An absent Plan returns both flags false. |

[Checkout execution](../../../packages/plans/checkout-execution.ts)

## Native Mechanical Validation

| Operation | Caller and contract |
| --- | --- |
| `workflowValidationCommand.resolve(cwd, policy)` | Workflow reads the ordinary Project setting or the exact checkout setting. A missing exact command inherits the ordinary Project command and records the checkout settings write for publication. |
| `workflowValidationCommand.save(cwd, command, policy)` | Workflow saves the user’s answer and retains the checkout evidence. The native preferences writer refreshes an existing Pi settings manager without starting one. |
| `workflowValidationCommand.run(options)` | Workflow runs the selected command without a Session, reports a missing command to its caller, and awaits candidate observation before launching. The checkout log keeps both pipes. Tool and repair text use a bounded tail. |
| `sessionMechanicalValidation.run(options)` | Session Runtime asks for a missing command, reports the tool lifecycle, and owns cancellation until the foreground process and its pipes have settled. Core, the Epic gate, and managed Session hosts use the same port. |
| `processOutput` | Resources captures bounded subprocess output. Execution setup and Epic setup use separate tails. Mechanical Validation uses one combined tail and writes observed chunks to the checkout log. |

Validation can read retained logs through the same checkout file policy during local or attached repair. The Workflow keeps the newest logs and reports log persistence errors alongside the command result.

[Workflow command](../../../packages/workflow/validation-command.ts) · [Validation logs](../../../packages/workflow/validation-log.ts) · [Runtime host](../../../packages/session-runtime/mechanical-validation.ts) · [Process output](../../../packages/resources/process-output.ts)

## Decisions and state

| Member | Inputs and results |
| --- | --- |
| `VALIDATION_STATUS_ORDER`, `PHASE_STATUS`, `validationPhaseForStatus(status, passedPhase?)` | Workflow sequences `implemented`, `validated_ci`, `reviewed` and `validated`. The phase map names the status each phase expects. For `implemented`, a saved semantic phase selects Semantic Review. Otherwise validation starts with Mechanical Validation. |
| `CI_REPAIR_CYCLES`, `SEMANTIC_REVIEW_CYCLES`, `MAX_AGENT_MERGE_REPAIRS`, `MAX_PHASES_PER_CALL` | Limit automatic CI repairs, semantic review rounds, repairs to the same merge and phase changes in one call. |
| `semanticReviewMode(round)` | Selects discovery for the first two rounds and verification after that. |
| `readCiAttempts(meta)` | Reads the positive saved CI repair count for the repair policy and progress display. |
| `UserActionPause`, `UserActionOption`, `UserActionChoice`, `ValidationInteractionTypes` | Describe what stopped, what the user can do, and optional details and choices. Validation can ask through a select, text or Code Review interaction. Recovery choices include Retry, Stop and Engineer follow-up when offered. |
| `ValidationWorkflowState` | Carries the Plan and triage metadata, execution Agent and start flag, execution mode, Project and checkout paths, worktree ID and branch/base, baseline tree, continuation flag, validation and repair generations, semantic round and ledger, repair baseline and report, and Code Review cycle. `ActiveExecutionWorkflow` extends it with admitted Plan selection, package execution and collaboration state. |
| `SemanticRoundState`, `ValidationPhaseName`, `ValidationPosition` | The next review uses the round number, ledger, repair baseline and last repair report. The phase name uses Plans' checkpoint vocabulary. The displayed position holds the phase and optional semantic repair wait. Recovery derives the phase from the saved Plan status and compatible checkpoint. |

[Decisions](../../../packages/workflow/decisions.ts) · [State](../../../packages/workflow/state.ts) · [Saved checkpoint](../../../packages/plans/document-format/validation-checkpoint.ts)

## Operational recovery

Native validation uses `validationRecovery` from `@runwield/workflow/validation-recovery` for Mechanical Validation, Semantic Review, publication and state recovery. Plans owns the recovery result and saved attempt state. [Recovery policy](../../../packages/workflow/validation-recovery.ts) · [Failure classification](../../../packages/workflow/validation-operational-errors.ts)

| Member | Inputs and results |
| --- | --- |
| `validationRecovery.classify(source)` | Takes a `ValidationOperationalErrorSource` for a provider, process, validation state, worktree, publication, reviewer protocol or policy error. Returns a `ValidationOperationalFailure` with its `ValidationOperation`, code, bounded message and recovery class. The failure can carry retry, correction or user-action details. Provider variants use `ProviderErrorKind`. |
| `validationRecovery.publicationFailureKind(failureKind)` | Maps a merge failure identifier to the `GitPublicationErrorKind` used by classification. |
| `validationRecovery.readRetryPolicy(projectRoot)` | Returns `ValidationRetryPolicy` with `enabled`, `maxRetries`, `baseDelayMs` and `maxDelayMs`. Reads the literal Project keys `retry.enabled`, `retry.maxRetries`, `retry.baseDelayMs` and `retry.validation.maxDelayMs`. Pi applies its own provider retry settings before the phase receives an outcome. Defaults enable retry with a budget of three, a 2-second base delay and a 60-second maximum. The budget accepts zero and floors fractions. Delays use finite positive values. |
| `validationRecovery.decide(input)` | `ValidationRecoveryDecisionInput` carries the failure, attempt, policy and optional correction attempt, next phase and random unit. The `ValidationRecoveryDecision` carries an action and the recovery result, plus a delay for retry. A transient failure within budget retries after a bounded Retry-After or a capped exponential delay with full jitter. A disabled or spent budget pauses. Correctable protocol failures can return correction instructions for the same Agent session up to three times. Missing information without correction instructions pauses for user action. Fatal errors halt with the reported reason. |
| `validationRecovery.retryLater(code, message, nextPhase?)` | Builds a paused recovery result for a phase the host can try again. |
| `validationRecovery.waitForRetry(context, delayMs, operation)` | `ValidationRetryWaitContext` carries the Plan name and the host's interaction registration methods. A zero or negative delay completes immediately. For a positive delay, Workflow registers a cancellable wait with the host and clears it on completion or cancellation. The result reports which happened. |

When Project workflow metrics are enabled, the native phase caller records one operational recovery row per decision, including a pause, with the current attempt and Session attribution. Mechanical Validation and Semantic Review save the retry count and return a resumable result when a saved host turn reaches an operational retry. A live phase can wait and retry in the same call. [Outcome observations](langfuse-exporter.md#workflow-outcomes) · [Host operations](#interactive-host-operations)

## Progress

`ValidationProgressRecord` describes workflow or mechanical validation with a stage, an outcome and four check verdicts for CI, Semantic Review, Code Review and merge. It also carries optional cycle and repair counts, a message, Work Record failure and Plan name, and the delivery report. Check verdicts are pending, running, passed, failed, skipped or canceled.

| Operation | Inputs and results |
| --- | --- |
| `createValidationProgress(values)` | Takes supplied fields and check verdicts, applies defaults, and returns the initial record. |
| `updateValidationProgress(progress, patch)` | Merges partial check verdicts and other supplied fields into a fresh record. A null counter clears it. A missing or null message clears the previous message. |
| `completeValidationProgress(progress, passed, message)` | Returns a verified or failed terminal record. A pending check becomes skipped. A running check becomes skipped on success or failed on failure. |

The workflow loop and stand-alone mechanical validation use the same functions. Session Runtime carries the record in its event and context fields and validates the event before the host stores or displays it. The live Session can clear its display when work settles. [Progress](../../../packages/workflow/validation-progress.ts) · [Session event validation](../../../packages/session-runtime/events.ts) · [Native validation feedback](session-validation-feedback.md)

The validation phases use `@runwield/workflow/validation-feedback` to send status and derive the display record from the active run. Session Runtime carries the current panel on status-only events and validates and stores the events. The Session adapter registers live delivery artifact references. [Workflow feedback](../../../packages/workflow/validation-feedback.ts) · [Session adapter](../../../packages/session-runtime/validation-session-adapter.ts)

| Operation | Inputs and results |
| --- | --- |
| `emitStatus(context, message, level?, progress?)` | Sends the message, severity (info by default), and optional record to the host. |
| `emitProgress(context, message, level, patch)` | Applies the patch to current progress or starts from saved Plan status and positive CI and review counters. The displayed total stays at least as high as the active round and previous total. |
| `emitPausedProgress(context, reason?)` | Emits a warning alone when there is no panel. A running panel becomes paused and its running checks become canceled. A settled panel is left alone. |
| `emitHalted(context, message, reason)` | Clears the Plan's position, then emits an error and settles a failed record. CI is marked failed when no check was already running or failed. |
| `clampCycle(cycle, maximum?)` | Bounds the displayed round to the review limit. |
| `repairBlockedReason(session, projectRoot, blockerText?)` | Resolves the configured feedback Agent's display name and includes its account of the blocker when supplied. |

## Interactive host operations

`ValidationSessionPort` defines what the validation loop can ask its host to do. The host implements the mechanics and returns typed outcomes. [Host contract](../../../packages/workflow/host-contract.ts)

| Member | Inputs and results |
| --- | --- |
| `cwd`, `assertLive()`, `metricsSession` | Provide the host checkout, reject new effects after operation ownership is lost, and optionally resolve committed Session attribution for metrics. |
| `getActiveWorkflow()`, `setActiveWorkflow(workflow)`, `releaseActiveAgent()` | Read or update the active validation state and release the selected Agent before publication. The interactive adapter writes working state to the live Session. |
| `rememberPosition(planName, position)`, `clearPosition(planName)` | Report or clear the live position for this Plan. |
| `getCurrentProgress()`, `setCurrentProgress(progress)`, `emitStatus(message, level, progress?)` | Read, remember or publish the display record. Before emitting a delivery report, the interactive host can register its artifact references. |
| `emitAssistantMessage(agentName, text, options?)`, `getAgentDisplayName(agentName, projectRoot)` | Publish a typed assistant, workflow or review message and resolve the Agent's display name in the Project. |
| `requestInteraction(request)` | Takes the interaction kind, prompt, optional choices or text defaults, and decision metadata. A Code Review request includes Plan name and content, diff, target branch and base ref for replay identity. The result carries the interaction outcome and value or feedback, with optional annotations and images. |
| `registerActiveInteraction(id, abortController)`, `unregisterActiveInteraction(id)` | Allow the user to cancel a retry wait or validation operation through the host. |
| `runIndependentRepairTurn(request)`, `continueLastRepairTurn(userRequest)` | Start a validation or publication repair with the Agent, instructions and checkout, or resume the most recent focused repair. Return completion, report and optional blocker text. Continuing without a matching turn returns absence. |
| `runIsolatedAgentSession(request)` | Takes the Agent, instructions and checkout plus the variant's evidence. A reviewer gets the round mode, diff scope, observed reads, ledger and optional request identity. A feedback Engineer gets the diff and optional images and conversation flag. A Manual QA Agent gets the Project and child artifact destination. |
| `handoffVerifiedPublication(projectRoot)`, `runPostVerificationHandoffs(params)` | Return control to the primary checkout after publication or run the post-verification work with the Plan name, content, Project root and optional pending-publication flag. |
| `ValidationLocalCIPort.run({ cwd })` | Runs the Project's validation command in the execution checkout. Returns process exit code and output with an optional timeout flag, cancellation and output, or a classified operational failure and output. |

Isolated Agent results include review verdict and diff coverage flags, repair completion and report, or Manual QA artifact status and optional path or warning. Each variant can report a classified operational failure. Accepted review detail uses Tools' verdict and findings vocabulary. A semantic repair handoff carries the generation, round, ledger, baseline, diff and findings for a pending repair. A feedback repair packet carries its diff, findings, reason, optional images and working context. The host runs the Agents and translates their tool results into these outcomes.

The interactive composition passes the live Code Review conversation, guided-review presentation and surface-ready
callback through the Session port. It supplies the Work Record indexing subprocess. Session Runtime hosts the Agent
operations and stores the displayed progress and position. The worker checks its abort signal before starting effects
and resolves Agent display names through a separate registry cache.
[Interactive composition](../../../packages/session-runtime/validation-session-adapter.ts) · [Session position](../../../packages/session-runtime/validation-position.ts) · [Worker composition](../../../packages/workflow/validation-host-composition.ts)

## Validation result

`WorkflowValidationResult` is the native validation result from `@runwield/workflow/host-contract`. Every result
includes the Plan name and Project root. The kind identifies a verified, paused, or failed run, a pending semantic
repair handoff, or a saved host request. The result can also carry classification and reason, the host request,
a package continuation, a Work Record reference, semantic repair handoff data, or recovery details.
`retainTaskCompletionClaim` keeps the accepted report claimed while its attempt settles. `continueValidation`
marks a completed check, accepted tool call, or explicit user decision that lets the workflow advance.

`EpicContinuation` names the completed child and Project root. Its optional `EpicContinuationResolution`
specifies whether to plan the next child, prepare and execute it, execute it directly, or stop because continuation
is blocked or there is no remaining action. It includes the completed Plan name and can carry the parent and next
child names, the child's status, summary and Plan front matter, and the reason for the decision. The native host
uses Workflow’s supplied resolution or asks Workflow to resolve the next action from the Project.
[Workflow host contract](../../../packages/workflow/host-contract.ts) ·
[Session turn handler](session-turn-control.md#active-agent-handler) ·
[Native Epic continuation](../../../packages/session-runtime/interactive-epic-continuation.ts)

## Saved host turns

| Member | Inputs and results |
| --- | --- |
| `advanceHostValidation(options?)` | Advance the recorded attempt to the next reviewer, repair, decision or Recorder request, or return verified, paused or failed. |
| `continueHostValidation(report, options?)`, `answerInteraction(answer, options?)` | Match the current request to a typed report or decision. A reviewer reports its outcome and coverage, a repair reports completion, and a Recorder submits its sections. A matching replay can recover the accepted outcome. |
| `preflightHostValidation(response, options?)`, `readHostRepairDiff(identity)` | Check evidence before a host claims work or read the diff for the matching repair. The acceptance path checks evidence again before settling the attempt. |

The `@runwield/workflow/interactions` entry point accepts `ValidationInteractionContext`. It carries the Plan name and content, current checkpoint, optional host turn, checkout and execution location, and the host's prompt and status operations. `requestInteraction` presents a live request or records a wait and accepts its matching answer. `pauseForUserAction` presents the recovery choices and returns the selected action. Both use the existing checkpoint writer, which compares attempt and owner identity and checks the Plan revision before it saves. [Interaction entry point](../../../packages/workflow/interactions.ts) · [Checkpoint writer](#host-checkpoints-and-reviewer-evidence)

Plans records pending waits, candidate and attempt identity, and JSON interaction metadata. The interactive callback stays process-local when the request is saved. Workflow checks request identity and review evidence before it advances the attempt. Attached handles a lost Recorder acknowledgement by parsing the submitted sections through the Work Record owner when needed. [Saved host contract](../../../packages/workflow/host-contract.ts) · [Attached recovery](../../../src/shared/attached/coordinator.ts)

The host turn runs Mechanical Validation through the Workflow command. Calls to the interactive CI port or to a live prompt, Agent turn, or post-verification handoff raise an error. When resuming confirmed publication cleanup, Workflow reopens the sealed delivery sources, retains failed Work Record sources for retry, and exports evidence artifacts. The interactive completion report uses the same evidence export. [Host turn](../../../packages/workflow/host-turn.ts) · [Delivery evidence](../../../packages/workflow/delivery-evidence.ts)

## Connected Recorder

`runHostRecorder(context, cwd, pendingPublication)` from `@runwield/workflow/validation-host-recorder`
uses the claimed checkpoint, host turn and optional report or signal, and the host's local Work Record index
process. The host provides its checkout, current execution location and target branch, and status emission through
the existing validation port. The recording checkout and publication flag select preparation before publication or
recording after in-place completion. The result is a `WorkRecordResult`, with the recording outcome and a user
message. Final failure emits a warning and other results emit an informational status. [Connected Recorder](../../../packages/workflow/validation-host-recorder.ts) · [Work Record recording](work-record-recording.md#workflow-and-recorder-hosts)

Plans reserves the record ID, resolves the canonical Plan source and settled supersessions, and validates the
submitted sections. Workflow adds the execution diff location, target branch when present, and any available
check reports. It expresses the retained report paths from the Recorder's working directory before saving and yielding
the request. A resumed report must match the saved attempt and
generation. Workflow saves normalized sections before returning them to recording and reuses a saved result
on replay. After one invalid report it advances the request generation and provides the validation error.
A second invalid report settles the recording as failed and leaves delivery able to continue. Cancellation stops
the Recorder turn with the checkpoint available to resume. Attached owns replay of lost acknowledgements and
publication owns the final delivery receipt and artifacts. [Checkpoint writer](#host-checkpoints-and-reviewer-evidence) · [Attached recovery](../../../src/shared/attached/coordinator.ts) · [Delivery evidence](../../../packages/workflow/delivery-evidence.ts)

## Host checkpoints and reviewer evidence

Use `validationHostEvidence` from `@runwield/workflow/validation-host-evidence` to save host waits and check reviewer reports. The same contract serves the validation loop and process-independent carriers. [Evidence entry point](../../../packages/workflow/validation-host-evidence.ts) · [Implementation](../../../packages/workflow/host-checkpoint-evidence.ts)

| Operation | Inputs and results |
| --- | --- |
| `saveCheckpoint(context, patch, expectedPlanContent?)` | Uses the active execution checkout or the host checkout. The saved attempt, generation, process ID, and hostname must match the checkpoint the caller claimed when supplied. When accepting a Code Review answer, the displayed Plan text must also match. Workflow applies the patch to the saved checkpoint. Plans saves the result against the observed Plan ID, document revision, and controller revision. The context adopts the new checkpoint after the write succeeds. |
| `reviewer.wait(context, candidate)` | Saves the displayed Plan hash, semantic round, correction count, correction message, and current operational retry. Yields a typed request with the selected full or repair scope. Its identity binds the attempt, validation generation, round, mode, correction, retry, and a hash of both diffs and the displayed Plan hash. |
| `reviewer.validateResume(context)` | Use the admitted Project to resolve the Plan's current delivery target for the full diff, as Semantic Review and Code Review do. Recompute that diff, the saved repair-baseline diff, and the round before a carrier records a claim or validation proceeds past preparation. Reject mismatched identity or invalid recorded coverage. A legacy checkpoint without a displayed Plan hash retains the earlier diff-only identity. |
| `reviewer.acceptReport(context, candidate, report, state)` | Rechecks the identity against the candidate in the Semantic Review phase. Validates each recorded range against its scope, file, and byte length, then rebuilds inspection and interprets the reported verdict against the current Review Issue ledger. Returns inspection, reviewer outcome, and correction feedback. |
| `reviewer.readLegacyRound(meta)`, `reviewer.saveCorrection(context, round, count, correction)` | Read the saved legacy round count and retain reviewer correction progress through a pause. |
| `repair.prepare(checkpoint, checkout, prompt, kind, options)` | Builds the request and pending checkpoint. A semantic repair reuses its recorded generation. Other repairs receive a new generation. Publication repairs increment their own counter. |
| `repair.wait(context, checkout, prompt, kind, failureReason?, options?)` | Saves the pending repair and yields the associated host request. With a failure reason, the validation lifecycle event saves the checkpoint as part of the same Plan update. |
| `repair.prompt(input)`, `repair.semanticPrompt(checkout, diff, findings)` | Render a bounded repair prompt from checkout facts, the failure or findings, and the diff inspection guide when applicable. |

The Workflow carrier checks the displayed Plan before preparation, runs the same reviewer preflight before recording a claim, and uses the saved round and correction to recognize consumed reports during recovery.

Plans reads the admitted Plan and owns the revision-checked write. Project Runtime supplies Git diffs. Native hosts
schedule phases, run Agents, and publish status and metrics. The validation phases use
`recordValidationLifecycleEvent(context, projectRoot, event, status, failureReason?, details?)` from
`@runwield/workflow/validation-lifecycle` to select the execution Plan and apply the existing Plans lifecycle event.
[Checked Plan writes](checkout-plan-documents.md) · [Validation lifecycle](../../../packages/workflow/validation-lifecycle.ts)
