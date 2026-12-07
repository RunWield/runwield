# Metrics exporter contract and ownership

`@runwield/langfuse-exporter` implements contract 1 as a standalone metrics exporter. Its shipping files are
`package.json`, `exporter.ts`, `README.md`, and `LICENSE`. The configured entry in `wld.metricsExporter` is the
worker's public entry. Core dynamically imports that file from the approved installation. The package uses Web APIs
for HTTP, hashing, and deadlines and ships without runtime dependencies. Core and the exporter each declare the
structural contract so a copied installation can load independently of the host source. [Manifest](../../../packages/langfuse-exporter/package.json) ·
[Entry](../../../packages/langfuse-exporter/exporter.ts) · [Worker](../../../apps/cli/metrics-export/metrics-exporter-worker.ts)

## Extension and driver

| Surface                            | Contract 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manifest declaration               | `contract: 1`, nonempty `id`, relative `entry` to a file inside the real installed package root, and optional `credentials`. Each credential field has `key`, `label`, and boolean `secret`. The host accepts at most eight fields, with unique keys matching `^[A-Za-z][A-Za-z0-9_]{0,63}$` and nonempty labels up to 64 characters. The declaration is separate from Pi extension resources. Langfuse declares ID `langfuse`, entry `./exporter.ts`, and fields `publicKey` (Public key, `secret: false`) and `secretKey` (Secret key, `secret: true`). |
| `MetricsExportObservation`         | Required fields are `contract: 1`, `kind`, `observationId`, `occurredAt`, `ownerRef`, `projectRef`, and `fields`. Optional references are `sessionRef`, `planRef`, `executionRef`, `parentExecutionRef`, and `attemptRef`. References and the observation ID are pseudonymous 64-character lowercase hex strings. `occurredAt` is an ISO timestamp. Core freezes the payload, its fields, and coverage before invoking the driver.                                                                                                                        |
| `MetricsExportKind`                | `model_usage`, `execution_finished`, `tool_call_finished`, `validation_attempt`, `repair_round_finished`, `publication_confirmed`, and `workflow_abandoned`.                                                                                                                                                                                                                                                                                                                                                                                              |
| `fields` and `MetricsAvailability` | `fields` maps strings to strings, numbers, booleans, null, or `MetricsAvailability`. Availability carries optional string `tools`, `usage`, and `context` values. Core projects eligible journal rows through a per-kind allowlist. Langfuse checks its own allowlist before building a wire observation.                                                                                                                                                                                                                                                 |
| `MetricsExportContext`             | `endpoint` is the granted origin, `externalProject` the destination's project ID, `credentials` a string map, and `deadline` the absolute Unix time in milliseconds. Langfuse uses the two declared keys for Basic authentication. Core permits loopback HTTP only with the local development exception. Langfuse uses HTTPS or a loopback HTTP origin and rejects URL credentials, query strings, and fragments.                                                                                                                                         |
| `deliver(observation, context)`    | Required named asynchronous export. `MetricsExportDeliveryResult` is `{ outcome: "accepted", code? }`, `{ outcome: "not_accepted", retry, code? }`, or `{ outcome: "uncertain", code? }`. `retry` is `retryable`, `needs_correction`, or `permanent`. Optional `code` is a string diagnostic. Langfuse sends one OTLP JSON span to `/api/public/otel/v1/traces` with the v4 ingestion header.                                                                                                                                                             |
| `confirm(observation, context)`    | Optional named asynchronous export in contract 1, implemented by Langfuse. `MetricsExportConfirmResult` has `status` of `present`, `not_found_yet`, or `mismatch`. Core uses an internal `unsupported` result if the driver has no confirm method. Langfuse reads `/api/public/v2/observations` by span ID and start time and verifies the stored facts. For absent or temporarily unreadable results it reports `not_found_yet`.                                                                                                                         |

## Host ownership

- The installer and the host extension inventory validate the declaration and list user-scope installations without
  loading their code. Approval is a separate global record of exporter ID, configured source, real installed path,
  package version, and approval time. Core checks that identity when resolving the installed entry and again before
  dispatch. Removing a package removes its saved code approvals. Approval identifies an installation by those fields
  and grants executable trust. The worker isolates call failures and has access to the host process's capabilities.
  [Installer](../../../apps/cli/cmd/install/index.ts) · [Inventory and approval](../../../src/shared/extensions/metrics-exporter.ts)
- Core owns destination consent. A grant identifies the approved installation, destination, endpoint, external project,
  loopback exception, and explicit local Projects. Each Project has a journal epoch and starting offset captured at
  consent. A new endpoint, external project, or exporter identity starts a new grant boundary. Editing Projects keeps
  the boundary for unchanged admitted Projects. Revocation stops future authorization and reports delivery already in
  flight. [Grants](../../../apps/cli/metrics-export/metrics-export-grants.ts) ·
  [Core requirements](../../prd/runwield-core-prd.md#usage-measurement-and-export)
- Workflow owns credentials separately from grants. Workspace writes credentials through Workflow, which persists their values
  and revision in private `~/.wld/metrics-export/credentials.json`. The browser receives declared field descriptors and
  configuration status. The worker gets that destination's credential values for the current request. Replacing or
  clearing keys changes the credential revision. Code approval, consent, and credential storage serve separate controls.
  [Credential storage](../../../packages/workflow/metrics-journal/metrics-export-storage.ts) ·
  [Workspace settings](../../../apps/workspace/server/owner-usage-settings.ts)
- Workflow owns journal eligibility, pseudonymous references, positions, the delivery ledger, and recovery after a
  process loses its send lock. Journal conversion keeps overlapping alternative measurements local. The host authorizes
  and dispatches each worker request and determines the next action from the driver's response. The scheduler and Workspace
  report pending, accepted, confirmed, unconfirmed, or rejected deliveries, with recent codes and the last attempt time.
  The personal usage report reads the journal. [Observation builder](../../../packages/workflow/metrics-journal/metrics-export-record.ts) ·
  [Scheduler](../../../apps/cli/metrics-export/metrics-export-scheduler.ts) ·
  [Workspace requirements](../../prd/runwield-workspace-prd.md#personal-usage-and-outcomes)

## Workflow metrics

`@runwield/workflow/metrics` exports `workflowMetrics` and the types used by its callers. Append accepts
`(filePath, projectRoot, observation, invocation)`. `JournalObservation` requires a v1 or v2 version and an event name,
with optional event ID and observed timestamp. `JournalInvocation` carries the captured consent, epoch, optional history
epoch, and write deadline. Append returns the observation and `JournalResult`, including the failure reason or settlement
identity. `resolveEpoch(filePath, enabledAtCall?, projectOverride?)` returns `JournalEpochState`.
`readReportEpoch(filePath)` returns the saved epoch, and `captureExportStart(filePath)` returns `MetricsExportJournalStart`.

[Native Session recording](session-execution-recording.md) and the Workflow and Workspace capture adapters send
observations to `workflowMetrics.recording`. `workflowMetrics.commands` builds command observations and uses the same recorder.

The recorder resolves the admitted primary Project from the checkout, reads effective recording consent, and preserves
capture epochs and deadlines when supplied. It applies legacy redaction or v2 event and field allowlists. It sends
sanitized rows through a single process write queue to the Project journal. The journal rechecks consent and history
before append. Capture adapters attach observations to their sessions, commands, attempts, or Plans. The export host
authorizes destinations and dispatches delivery. [Recorder](../../../packages/workflow/metrics-journal/metrics-recording.ts)

| Recording operation | Input and result |
| --- | --- |
| `record(metric: WorkflowMetricInput<Details>, cwd: string): Promise<WorkflowMetricResult>` | Accept a checkout and a `WorkflowMetricV1Input` or `WorkflowMetricV2Input`. V1 requires an event and may carry legacy details. V2 requires version 2, a supported category and event, a recorder ID, and a sequence. It accepts the named measurement and linkage fields, including an optional event ID and timestamp. The recorder verifies field values and checks that the event belongs to the category before writing. A caller can pass consent, collection epoch, history epoch, and a deadline captured earlier. When the journal returns observation evidence, `WorkflowMetricReplayResult` carries the sanitized row, settlement, and captured metadata. A caller can check `result.v` before passing that same result to `record` again. Failures before the recorder calls the journal append return a reason without a version or replay evidence. |
| `drain(timeoutMs?: number): Promise<void>` | Wait for the process-local write queue as it stands at the call, for up to 5 seconds by default. Native shutdown and test callers share the same queue. |
| `readLegacy(record: LegacyWorkflowMetricInput): LegacyWorkflowMetricReport \| null` | Check the version, timestamp, and event name. Return the timestamp, a reporting-safe event name, and the `legacy/partial` marker for supported v1 observations. The Usage report calls this while reading existing history. |

### Command observations

TUI, ACP, Workspace, and Session Runtime choose the command, classify it, and signal its phases. The Workflow command
methods use the Project recorder for consent, sanitization, and journal writes. Both methods accept the Project
checkout, command name, kind (`builtin`, `template`, or `skill`), and surface (`tui`, `workspace`, or `acp`). The
caller may include an alias, Session ID, request ID, and execution ID. An omitted or empty invocation ID is replaced
with a generated `cmd_` ID. Supply the same invocation ID when reporting phases separately. [Command observations](../../../packages/workflow/command-observations.ts)

| Command operation | Input and result |
| --- | --- |
| `commands.track(options: SlashCommandOptions): SlashCommandInvocation` | Create a handle for one command. Its read-only `invocationId` links the command to related execution and Session observations. |
| `invocation.recordStart(phase?: "start" \| "opened"): Promise<void>` | Record sequence 0 and start the duration clock. The default is `start`. Callers use `opened` for a picker waiting for selection. |
| `invocation.recordDispatched(): Promise<void>` | Record sequence 1 on the first dispatch before finish. |
| `invocation.recordFinish(settlement: SlashCommandSettlement): Promise<void>` | Record the first finish with `succeeded`, `failed`, `canceled`, or `rejected`. Accept an optional error reason and execution ID. The supplied execution ID overrides the one used at start. Duration starts at the last start signal or at handle creation and is clamped to zero. The method waits up to 100 ms for queued writes. |
| `commands.record(observation: SlashCommandObservationInput): Promise<void>` | Record a host-reported `start`, `opened`, `dispatched`, or `finish` phase. For a finish, the host can supply duration, outcome, an error reason, and whether it reported a dispatch. Duration defaults to zero and outcome defaults to `succeeded`. Finish waits up to 100 ms for queued writes. |

Finish uses sequence 2 when dispatch was signaled and sequence 1 otherwise. A rejected outcome uses the `rejected`
journal phase. Both paths use the invocation ID as the recorder ID. The handle suppresses repeated dispatch and
finish signals, including after a failed write. The direct method submits each phase exactly as the host reports it.

Both `destination.scanProject(source, signal?)` and `snapshot.inspectProject(source)` accept
`MetricsExportProjectSource` with the journal path, Project reference, grant ID, starting history epoch, and byte offset.
The locked scan returns a `MetricsExportProject` handle. The passive read returns a `MetricsExportProjectSnapshot`.

The native entry depends on Projects for checkout identity, Resources for private files and native locks, and the
Pi-AI settings entry for layered consent. It can load without a Session or an installed exporter. [Public entry](../../../packages/workflow/metrics.ts)

| Interface | Responsibility |
| --- | --- |
| `projects.inspect`, `admit`, `capturePath`, `journalPath`, `hashRoot` | Resolve a primary checkout to its admitted Project and journal, recognize historical paths during adoption, and hash a root for local record compatibility. Inspection of an admitted Project can adopt existing history. Capture can start before admission. |
| `journal.isEnabled`, `hasEnablementOverride`, `setRecording` | Interpret explicit recording consent and save a host-wide recording boundary with the global setting. |
| `journal.resolveEpoch`, `append`, `clear`, `withLock` | Capture collection and history epochs before queueing. Append under both journal and recording guards, preserve retry identity, repair journals in bounded steps, and clear the selected history under the journal lock. Use `withLock` to authorize synchronous dispatch against the guarded history epoch. |
| `journal.readReportEpoch`, `captureExportStart` | Report reads use the saved checkpoint and withhold rows while a clear is pending. Grant capture takes the journal lock, finishes pending recovery, and returns the current history epoch, byte offset, and adoption epoch if present. |
| `journal.legacyAdoption`, `legacySource` | Read the durable journal proofs used to decide whether a grant for a legacy path remains valid after adoption. |
| `export.normalizeObservedTime`, `buildObservation`, `isExportable`, `reference`, `readRow` | Normalize observed times, build allowlisted and pseudonymous contract-1 observations, and look up a journal position only when its event and history still match. |
| `export.hostIdentity`, `readCredentials`, `setCredentials`, `clearCredentials`, `withConfigurationLock` | Maintain the host's reference key and private per-destination credentials. Use the configuration lock to serialize grant edits and final authorization. |
| `export.tryOpenDestination`, `recoverDestinations` | Acquire exclusive send ownership without waiting. The handle repairs abandoned delivery fences with `recover`, scans under the journal lock with `scanProject`, appends durable delivery transitions with `appendDelivery`, and releases ownership with `close`. The Project handle supplies `historyEpoch`, `pending`, `delivery`, and `deliveries`. Its `acknowledge` and `saveAcknowledgements` methods update and persist cursor positions. |
| `export.readDestination`, `readDeliveries`, `deliveryInFlight`, `projectDeliveryInFlight` | Inspect Project candidates and current delivery facts without advancing durable cursors. Report whether a destination or a Project has a send or confirmation protected by a live sender. |

A cursor scan saves the discovered positions before any send. The host settles deliveries in the ledger as they finish.
It saves cursor acknowledgements together after the send pass. If a process exits before that save, the next pass reads
the durable ledger before deciding which positions to keep. Closing a destination releases its send guard and invalidates its
write handles. Rescanning a Project invalidates the earlier cursor handle.

The journal stays under `~/.wld/workflow-metrics/<ProjectId>/metrics.jsonl` with its existing state and adoption files.
Export keeps its private layout under `~/.wld/metrics-export/`. Send ownership precedes configuration and journal
authorization. The host appends the delivery intent before dispatch and waits for worker I/O after releasing the
configuration and journal locks. Cursor and ledger files store positions and delivery facts. The next owner can detect
a process lost during delivery without treating the in-flight attempt as eligible for another send. The journal's clear
operation can report an attempt protected by live send ownership without blocking on that owner.

### Workflow outcomes

Use `workflowMetrics.outcomes` from `@runwield/workflow/metrics`. Each write takes a checkout and content-free outcome
facts. The journal returns `JournalResult` with the persistence status and any failure reason or captured history
epoch.

| Operation                                                     | Input and result                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `capture(cwd, observation: WorkflowOutcomeCapture)`           | Records an event, category, operation identity, outcome, and optional counts, phase, Plan name or ID, attempt ID, observation time, history epoch, and persistence deadline. A native host can supply its Session. Checkout and saved process workers can omit the Session and use the same operation. |
| `recordOperationalRecovery(args, cwd)`                        | Records an ongoing recovery decision from the validation context, including its Plan name and active attempt. Uses the same optional Session attribution as `capture`.                                                                                                                                 |
| `record(cwd, observation: WorkflowOutcome)`                   | Persists facts with known attribution. Publication provides its confirmed Plan ID, observation time, history epoch, and deadline.                                                                                                                                                                      |
| `recordWithAttempt(cwd, observation: AttemptWorkflowOutcome)` | Records an outcome from a checkout attempt, with optional Plan name to check and managed Session identity without a segment.                                                                                                                                                                           |
| `eventId(event, operationId)`                                 | Returns the stable event identity used in the journal and in controller coverage. Retries of the same event and operation keep that identity.                                                                                                                                                          |

Workflow captures the time once when the caller omits it. An empty or invalid supplied time returns `invalid_record`
before an attribution lookup. Workflow gives an explicit Plan ID precedence. With a managed Session segment,
`WorkflowOutcomeSession.resolveWorkflowOutcomeAttribution` supplies the Session and segment IDs and reads the
committed Plan association for the captured time and optional Plan name. Missing evidence leaves the Plan ID
empty. With no segment, Workflow can supply a missing Plan ID from the attempt registry when the attempt
already existed at the observation time and matches the Plan name, if supplied. The Plan name stays in the lookup.
Workflow derives the same event and recorder IDs from the operation, then checks recording consent, the history epoch,
and the deadline through the existing journal. [Outcome capture](../../../packages/workflow/outcome-observations.ts) ·
[Outcome journal](../../../packages/workflow/metrics-journal/metrics-outcomes.ts) ·
[Committed Session evidence](session-execution-recording.md#workflow-outcome-attribution)

The implementation checkpoint records `implementation_finished` after the Plan transition commits under the attempt
locks. Plans supplies the checked Plan ID, including for in-place attempts without a managed Session. Native review
and validation record outcomes at their existing completion and recovery boundaries.
Saved validation reports can record a repair receipt without a live Session.
[Implementation checkpoint](../../../packages/workflow/implementation-checkpoint.ts) ·
[Validation repair settlement](../../../packages/workflow/validation-attempt.ts)

Publication already holds the confirmed Plan ID, verification instant and retained history epoch. It calls the outcome
recorder directly with those facts and its deadline. Workflow opens the attempt's retained completion through
`checkoutPlanPublication.retainedCompletion`. Plans saves the delivery receipt and pending coverage before the
append. Concurrent opens preserve existing coverage and only the first retention requests an append. A delayed
retention cannot replace the receipt for a newer attempt. Legacy checkout coverage is guarded by the current
attempt and controller revision. Canonical Plan packages supply classification from the sealed publication manifest
and store coverage separately under the confirmed receipt. Exclusive directory creation claims the observation.
The claimant flushes the claim before appending and writes a separate terminal record. An incomplete or malformed
claim prevents replay. No lock is shared with delivery, the Plan or the catalog. Plans checks the deadline
immediately before starting each filesystem commit. A commit already handed to the filesystem can finish after
the deadline. Plans exposes the last known status through
`checkoutPlanPublication.retainedCompletion.readPackageCoverage(owner, receipt)`.
[Publication machine](../../../packages/workflow/publication-machine.ts) ·
[Publication receipts and coverage](../../../packages/plans/retained-publication-completion.ts)

## Driver scope and evidence

Langfuse owns protocol mapping, transport, and readback. It sends content-free, fixed-name spans and correlates them with
deterministic Project trace and execution parent IDs. It maps observed usage and complete supplied costs while preserving
unknown and partial measurements. Missing timing becomes a zero-duration span at the observation timestamp with an
explicit availability flag. Redirects are disabled and HTTP response bodies are limited to 1 MiB within the deadline.
Readback follows up to three pages of 100 rows. It can establish presence of matching facts. An ambiguous send or
acknowledgement leaves Core to reconcile via readback. The driver returns a retryable result only for a deadline before
send and performs each send once per invocation. Acceptance includes verified queue acknowledgements. Confirmation
provides bounded presence evidence and carries no exactly-once guarantee. [Mapping and protocol details](../../../packages/langfuse-exporter/README.md)

Protocol evidence covers synthetic loopback requests and prior validation against self-hosted Langfuse 4.56.0. Hosted
Cloud, other self-hosted versions, and vendor charts remain uncertified. The package has a local install path. Credential
and grant management use local Workspace settings. The current exporter exposes the two contract methods for delivery
and confirmation.

The package tests cover mapping, transport, confirmation, compatibility, and a subprocess that calls the copied shipping
entry. A repository test fixture simulates the external Langfuse service for both the package and host integration tests.
The application tests retain their own real entry paths and assert installation and approval, Core journal conversion,
Claude CLI aggregate usage, and the Workspace usage journey. The installer test starts a real Pi Session and checks
that its loaded extensions and loader diagnostics exclude the approved exporter. The independence check follows test imports through the
shared fixture. [Wire fixture](../../../test-support/langfuse-exporter-fixture.ts) ·
[Installer test](../../../apps/cli/cmd/install/langfuse-exporter.integration.test.ts) ·
[Journal test](../../../test-support/integration/workflow/metrics-export-record-langfuse.integration.test.ts) ·
[Claude test](../../../test-support/integration/session/backends/claude-cli/langfuse-export.integration.test.ts) ·
[Workspace test](../../../apps/workspace/usage-export-journey.integration.test.ts)
