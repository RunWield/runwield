# Metrics exporter contract and ownership

`@runwield/langfuse-exporter` implements contract 1 as a standalone metrics exporter. Its shipping files are
`package.json`, `exporter.ts`, `README.md`, and `LICENSE`. The configured entry in `wld.metricsExporter` is the
worker's public entry. Core dynamically imports that file from the approved installation. The package uses Web APIs
for HTTP, hashing, and deadlines and ships without runtime dependencies. Core and the exporter each declare the
structural contract so a copied installation can load independently of the host source. [Manifest](../../../packages/langfuse-exporter/package.json) ·
[Entry](../../../packages/langfuse-exporter/exporter.ts) · [Worker](../../../src/shared/workflow/metrics-exporter-worker.ts)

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
  [Installer](../../../src/cmd/install/index.ts) · [Inventory and approval](../../../src/shared/extensions/metrics-exporter.ts)
- Core owns destination consent. A grant identifies the approved installation, destination, endpoint, external project,
  loopback exception, and explicit local Projects. Each Project has a journal epoch and starting offset captured at
  consent. A new endpoint, external project, or exporter identity starts a new grant boundary. Editing Projects keeps
  the boundary for unchanged admitted Projects. Revocation stops future authorization and reports delivery already in
  flight. [Grants](../../../src/shared/workflow/metrics-export-grants.ts) ·
  [Core requirements](../../prd/runwield-core-prd.md#usage-measurement-and-export)
- Core owns credentials separately from grants. Workspace writes credentials through Core, which persists their values
  and revision in private `~/.wld/metrics-export/credentials.json`. The browser receives declared field descriptors and
  configuration status. The worker gets that destination's credential values for the current request. Replacing or
  clearing keys changes the credential revision. Code approval, consent, and credential storage serve separate controls.
  [Credential storage](../../../src/shared/workflow/metrics-export-grants.ts) ·
  [Workspace settings](../../../src/ui/workspace/server/owner-usage-settings.ts)
- Core owns journal eligibility, pseudonymous references, positions, dispatch, the delivery ledger, and recovery after
  uncertain sends. Its journal conversion keeps overlapping alternative measurements local. The scheduler and Workspace
  project destination state as pending, accepted, confirmed, unconfirmed, or rejected with recent codes and the last
  attempt time. The personal usage report reads the Core journal. [Observation builder](../../../src/shared/workflow/metrics-export-record.ts) ·
  [Scheduler](../../../src/shared/workflow/metrics-export-scheduler.ts) ·
  [Workspace requirements](../../prd/runwield-workspace-prd.md#personal-usage-and-outcomes)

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
[Installer test](../../../src/cmd/install/langfuse-exporter.integration.test.ts) ·
[Journal test](../../../src/shared/workflow/metrics-export-record-langfuse.integration.test.ts) ·
[Claude test](../../../src/shared/session/backends/claude-cli/langfuse-export.integration.test.ts) ·
[Workspace test](../../../src/ui/workspace/usage-export-journey.integration.test.ts)
