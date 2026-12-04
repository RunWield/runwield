# Work Record generation and explicit retry

Apps use Workflow for automatic recording, explicit retry, and confirmed backfill. Plans owns the recording attempt
and its storage. Session Runtime supplies the native Recorder turn. [Extraction overview](../runwield-package-architecture.md#recorder-generation-and-explicit-retry)
[Published delivery sources](published-delivery-sources.md) describes the existing proof and settlement operations.
The [Core Work Record requirements](../../prd/runwield-core-prd.md#work-records) and
[delivery recovery requirements](../../prd/runwield-core-prd.md#execution-validation-and-recovery) govern both.

## Target for a remote shell

SSH into the execution host, mount the personal Plan Store there, and run ordinary `wld` against that same
store. Plans uses its usual lifecycle, Markdown driver, and Work Record paths. The checkout and Recorder run on the
execution host. Both hosts see the same canonical Plans, Work Records, and stable IDs. Select the mounted root when
opening the store and keep that binding for the operation. If the mount becomes unavailable, surface a recoverable
store error and resume against the same store after it returns. A disconnected mount point cannot become writable
fallback storage.

The launcher selects the mounted filesystem root for the existing store. Ordinary recording runs on the execution host.

### Mounted-store qualification

1. Mount the existing personal Plan Store on the remote host. From an SSH shell, use ordinary `wld` to complete a
   delivery that records work. Capture the reserved Work Record ID from the Plan's backlink or recording result.
2. Run `wld wr retry <plan-name>` remotely and `wld wr read <record-id> --no-open` locally. Verify the same canonical
   Markdown and Plan backlink, with one record for that ID.
3. Interrupt the mount during recording. Verify that the operation reports a recoverable error, creates no fallback
   files, and can be retried against the same store after remounting without duplicating a durably reserved record.
4. Before allowing both hosts to write, verify that the actual mount and its options enforce the existing Plan and
   Work Record write locks across hosts. Verify atomic writes and recovery across an interruption on that mount.
   The earlier stock SSHFS test failed cross-machine exclusion and allowed writes into the underlying directory
   after unmount. [SSH mount prototype evidence](../remote-ssh-development.md#prototype-evidence-and-limits)

On December 4, 2026, a Linux ARM64 guest mounted a disposable directory on the Mac through stock SSHFS 3.7.3
and OpenSSH SFTP. The guest synced a temporary file and renamed it over an existing file. The Mac immediately read
the replacement bytes. An exclusive `flock` blocked another process on the same machine, but the other machine
acquired the same file's lock in both directions. Start the personal trial with one writer at a time. In a separate run, the guest approved a Plan and wrote a Work Record. A second run approved a Plan, marked it User Verified, ran automatic recording, and retried the recording through the normal Workflow interface. A deterministic Recorder submitted content once. A fresh Mac process with no checkout found one Work Record with the same ID and read the approval and closure milestones. After unmount, the guest rejected reads and writes against its open store. A fresh mount reopened the original Plan and the Mac read its next revision.

A fresh Linux `wld wr retry` then found the saved backlink. Linux and macOS each opened the same record through `wld wr read`. On macOS, `--project <project-id>` selected the store from an empty directory. In a separate run, the mount was detached **after the Recorder received its reserved ID**. The underlying directory stayed empty and read-only. A new process at a different mount path used that same ID on retry, and the Mac read exactly one record with the accepted text.

## Plans

The [checkout recording surface](../../../packages/plans/checkout-work-records.ts) takes a
checkout because it can need an execution attempt, a historical Git tree or an admitted retained checkout. The
[Project Plan Store](../../../packages/plans/store.ts) stays the collection surface for `workRecords.create`,
`workRecords.list` and `workRecords.read`. Those operations bind a `ProjectId` to the personal owner.
`checkoutWorkRecords.record` resolves that authority through the existing checkout admission. A selected workflow
keeps its owner binding, including the mounted store in the target remote-shell path. An unselected checkout enters
canonical workflow scope through `checkoutPlanAccess.withWorkflow` when required, using the selected Plan ID and
checked revision. Existing explicit
retained and legacy routes retain their admitted authority. Project discovery or a cwd alone grants no canonical
write authority.

The `@runwield/plans/checkout-work-records` entry point exposes both operations.

```ts
checkoutWorkRecords.record(
    checkout: string,
    intent: WorkRecordRecordingIntent,
    options: WorkRecordRecordingOptions,
): Promise<WorkRecordRecordingResult>

checkoutWorkRecords.previewBackfill(checkout: string): Promise<WorkRecordBackfillPreview>
```

The following types are exported by that surface. It reuses `PlanId` from Plans,
`GeneratedWorkRecordSections`, `WorkRecordCompletionMode` and `WorkRecordSupersessionCandidate` from
`@runwield/plans/work-records`.

```ts
type WorkRecordRecordingStage = "completion" | "prepare_publication";
type WorkRecordBackfillSourceKind = "active" | "archived";

type WorkRecordRecordingIntent =
    | {
          kind: "automatic";
          planName: string;
          stage: WorkRecordRecordingStage;
          effectiveAutomatic: boolean;
      }
    | { kind: "retry"; planName: string }
    | { kind: "backfill"; reviewed: WorkRecordBackfillEligible };

type WorkRecordRecordingOptions = {
    runRecorder: WorkRecordRecorder;
    signal?: AbortSignal;
};

type WorkRecordRecorder = (task: WorkRecordRecorderTask, signal?: AbortSignal) => Promise<WorkRecordRecorderResult>;

type WorkRecordRecorderResult =
    { kind: "submitted"; sections: GeneratedWorkRecordSections } | { kind: "failed"; error: string };

type WorkRecordRecorderTask = {
    readonly cwd: string;
    readonly prompt: string;
    readonly recordId: string;
    readonly declaredSupersedes: readonly string[];
    readonly source: WorkRecordRecorderSource;
    acceptSections(sections: GeneratedWorkRecordSections): Promise<GeneratedWorkRecordSections>;
    validateSections(sections: GeneratedWorkRecordSections): Promise<GeneratedWorkRecordSections>;
};

type WorkRecordRecorderSource = {
    readonly planId: PlanId;
    readonly name: string;
    readonly path: string;
    readonly childPaths: readonly string[];
    readonly scope: "planned_change" | "epic";
    readonly completionMode: WorkRecordCompletionMode;
    readonly closureReason?: string;
    readonly userVerificationNote?: string;
    readonly userVerifiedAt?: string;
};

type WorkRecordSkipReason =
    | "not_found"
    | "parent_not_terminal"
    | "child_feature"
    | "unsupported_plan_type"
    | "not_completed"
    | "existing_backlink";

type WorkRecordRecordingTarget = {
    planName: string;
    targetPlanName?: string;
    recordingPlanId?: PlanId;
};

type WorkRecordRecordingResult = WorkRecordRecordingTarget &
    (
        | { status: "disabled" }
        | { status: "skipped"; reason: WorkRecordSkipReason; recordId?: string }
        | {
              status: "generated" | "linked";
              targetPlanName: string;
              recordingPlanId: PlanId;
              recordId: string;
              path: string;
              state: "pending_verification" | "settled";
              indexWarning?: string;
              supersessionProposals?: WorkRecordSupersessionCandidate[];
          }
        | { status: "failed"; error: string; recordId?: string }
    );
```

| Input or result                                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `checkout`, `intent.planName`                   | The execution or current project checkout and the literal delivered Plan name. An Epic child keeps its own name for retry even when the Epic owns the record. Plans resolves the original IDs and revision.                                                                                                                                                                                                                                                                                                                    |
| `automatic.stage`                               | `completion` selects the normal completion path. `prepare_publication` asks for pending output for an existing validation preparation. Plans checks the actual attempt and phase before using candidate evidence. Its output can enter publication copies.                                                                                                                                                                                                                                                                     |
| `automatic.effectiveAutomatic`                  | The Workflow-supplied effective automatic preference when the attempt has no frozen policy. An existing attempt's frozen setting wins. Existing independent Plan and Work Record copy choices travel with the attempt.                                                                                                                                                                                                                                                                                                         |
| `retry`                                         | Reconcile the selected delivery and start a new Recorder turn only if the record still needs sections. Admitted package delivery requires matching retained input and proof. A historical checked checkout can restore a missing source. Legacy and retained in-place deliveries use their existing owner checks and saved evidence. Explicit retry bypasses automatic settings.                                                                                                                                               |
| `backfill.reviewed`                             | The eligible row approved for recording. Plans verifies the current source, owner, and eligibility, then selects targeted retry or legacy recording. An anonymous source receives an ID only while the reviewed revision still matches under the identity write lock.                                                                                                                                                                                                                                                          |
| `runRecorder`, `signal`                         | External Agent-turn callback and operation cancellation, bound by the native or connected host. The callback runs only when persisted evidence still needs sections. Plans uses the index for the admitted owner.                                                                                                                                                                                                                                              |
| `task.cwd`, `prompt`, `recordId`                | Execution location for the Agent, JSON task text built from the authoritative Plan family and the successor ID reserved by Plans. The task text preserves the source body, execution report, Plan Deviations and child evidence supplied today. Recorder and host cannot choose a successor ID.                                                                                                                                                                                                                                |
| `task.declaredSupersedes`, `source`             | Canonical IDs declared by the Plan and a typed view for the connected host's evidence request. `source` identifies the recording owner. Paths are Plan and child evidence references in the current host's namespace. Scope and completion mode set the record's provenance and verification confidence. The optional reason, user note and timestamp are taken from the saved completion evidence.                                                                                                                            |
| `task.acceptSections` | The native completion tool asks Plans to save the first accepted sections and exact Markdown before acknowledging the submission. A restart can finish recording without a second turn. |
| `task.validateSections`                         | Used by the connected host to normalize and check the identity of proposed predecessors before it acknowledges or checkpoints a submission. Invalid shapes or references throw a validation error. This scoped check performs no writes. Plans repeats authoritative validation at acceptance under its existing owner controls.                                                                                                                                                                                               |
| `submitted.sections`                            | Existing Tools payload. Required `title` and `summary` describe the delivered outcome. Optional `outOfScope` and `futurePlanningNotes` carry durable facts and lessons. Optional `supersessionProposals` name existing predecessor IDs with reasons for user review. Plans constructs front matter, provenance, tickets, recorded deviations, confidence notes and Markdown.                                                                                                                                                   |
| `failed.error` from Recorder                    | Safe, concise diagnostic for a provider error, cancellation or exhausted correction. Workflow passes existing connected wait and rejected-resume signals through the call. They leave the reserved attempt resumable and do not write a failure backlink.                                                                                                                                                                                                                                                                      |
| `planName`, `targetPlanName`, `recordingPlanId` | Requested delivery name, canonical recording Plan name and its ID. The last two are present when resolved, including when a child resolved to an Epic.                                                                                                                                                                                                                                                                                                                                                                         |
| `disabled`, `skipped`                           | Policy declined automatic recording, or evidence had no eligible recording source. A skip reason distinguishes a missing source, a nonterminal parent, a child that cannot own a record, an unsupported type, an incomplete source or an existing backlink. The last may carry the prior ID.                                                                                                                                                                                                                                   |
| `generated`, `linked`                           | The call created canonical Markdown or reused the previously written record and reconciled its backlink or settlement. `path` is the existing display locator for the bound store. `pending_verification` means the candidate is prepared for publication. `settled` means the owner completed the relevant write or replay. Existing archive, supersession and editor decisions govern retrieval. Optional proposals are still awaiting the user. `indexWarning` reports independent derived-index recovery. |
| `failed`                                        | A concise, recoverable diagnostic. It may include the Plans-reserved ID if reservation already happened. Missing proof, conflicting source, invalid output and write errors use this result. A concurrent replacement is fenced before writing failure metadata.                                                                                                                                                                                                                                                               |

`record` keeps source admission, reservation, reuse, accepted sections, Markdown persistence, backlink and failure
bookkeeping together. The caller neither constructs a recording token nor sequences Plan writes. Run the external
turn outside the canonical record mutation lock and revalidate the owner, source, attempt and checked backlink
revision on return. Concurrent or repeated submissions can converge only on the same durable reservation. Once accepted
sections exist, they win over later submissions. Ordinary persistence failures return `failed`. The turn adapter returns
an explicit failure for an ended turn. A connected wait or stale/mismatched resume may throw through the callback and
reach the existing Workflow control handler without being converted to a failed record.

Plans normalizes section content, derives scope and completion confidence, collects tickets and provenance, and writes
the result through the checked owner. It validates declared predecessor IDs before invoking the Recorder and again
when applying supersession. Recorder proposals remain user decisions. For an existing record, Plans checks the
reservation when present, source provenance, status and eligibility before linking. Active, archived and deferred
Epic children contribute to the record of the terminal Epic. Done-enough, user-verified and closed-without-verification
outcomes preserve their distinct wording and evidence.

### Backfill preview

```ts
type WorkRecordBackfillSource = {
    planName: string;
    sourceKind: WorkRecordBackfillSourceKind;
    planPath: string;
    planId?: PlanId;
    anonymousRevision?: string;
};

type WorkRecordBackfillDisposition =
    { kind: "link_existing"; recordId: string; recordPath: string } | { kind: "generate" };

type WorkRecordBackfillEligible = WorkRecordBackfillSource & {
    route: "retry" | "legacy_backfill";
    scope: "planned_change" | "epic";
    completionMode: WorkRecordCompletionMode;
    disposition: WorkRecordBackfillDisposition;
};

type WorkRecordBackfillSkipped = WorkRecordBackfillSource & { reason: WorkRecordSkipReason };

type WorkRecordBackfillPreview = {
    eligible: readonly WorkRecordBackfillEligible[];
    skipped: readonly WorkRecordBackfillSkipped[];
};
```

`previewBackfill(checkout)` observes the same admitted project and legacy catalog as generation. It uses the existing
checkout Plan document reads for active and applicable archived Plans, collects the Epic family, and reads canonical
Work Records through the current owner's passive list with directory creation disabled. A read error from a malformed
Work Record retains its existing `WorkRecordReadError` diagnostic for the command. The preview does not enter mutation
scope, restore missing Plans, assign legacy IDs, reserve a record, launch a turn, or initialize an index. An anonymous
legacy Plan can be eligible with `planId` absent. Its `anonymousRevision` is an opaque digest of the reviewed
document bytes. It survives preview serialization and the host passes it back unchanged. The checked writer verifies
that revision under the lock that assigns the Plan ID after confirmation.
[Current backfill preview](../../../packages/plans/work-records/backfill.ts)

`planName` is the literal catalog name, `sourceKind` selects the active or archived listing and `planPath` is the
display-relative Plan path. For an identified archive, Plans reads and writes by the listed ID and checks the
literal archive name before using the document. A skipped source has a reason such as an existing backlink, child-only ownership,
unsupported classification or incomplete status. For an eligible row, `scope` and `completionMode` describe its
recording eligibility, and `route` tells the command to use targeted retry for an active Plan from the canonical
catalog or an admitted managed retained execution. Explicit retained checkout sources and applicable archives use
legacy backfill. `disposition` is the current estimate, based on a linkable canonical record with
matching provenance, status, scope and completion mode. A link includes the existing record ID and its relative display
path. A generate estimate means the preview found no linkable record. An admitted retry can still reconcile a durable
preparation or fail for missing proof when it runs.

The CLI counts eligible and skipped rows, splits eligible rows by disposition, groups skipped rows by reason, and
displays the source name, kind, scope, confidence and relative path. Dry run ends after displaying the preview.
After confirmation or `--yes`, the command passes the displayed eligible rows to recording. Recording checks their
identities, routes, and eligibility against fresh owner reads. New rows need their own confirmation. Removal,
replacement, or a change in eligibility produces a per-item failure. The recorder reopens the admitted source, rechecks eligibility and proof, and reads the current
backlink and reservation before deciding to reconcile or generate. A preview row confers no write authority and an
estimated link is never a requested record ID.

Workflow passes the approved row to Plans. Plans checks its literal name, identity or anonymous revision, catalog,
and applicable retained attempt. A confirmed legacy write can assign the first ID after that check.

## Workflow and Recorder hosts

The Workflow surface is `@runwield/workflow/work-record-recording`. At host composition,
`openWorkRecordRecording` binds the checkout, external Recorder executor and optional operation signal. The resulting
scope is used by normal callers. Workflow selects the invocation and effective automatic preference, supplies the
named stage to Plans and formats the Plans result. The existing validation and publication workflow still owns its
checkpoints and phase transitions. [Workflow recording](../../../packages/workflow/work-record-recording.ts)

```ts
type WorkRecordResult = WorkRecordRecordingResult & { message: string };

type WorkRecordRecordingHost = WorkRecordRecordingOptions & {
    localIndexProcess?: WorkRecordMnemotecaPort;
};

type WorkRecordRecording = {
    automatic(planName: string, stage?: WorkRecordRecordingStage): Promise<WorkRecordResult>;
    retry(planName: string): Promise<WorkRecordResult>;
    backfill(reviewed: WorkRecordBackfillEligible): Promise<WorkRecordResult>;
};

function openWorkRecordRecording(checkout: string, host: WorkRecordRecordingHost): WorkRecordRecording;
function formatWorkRecordRetryCommand(planName: string): string;
```

`automatic(planName)` means normal completion. A publication preparation caller passes `"prepare_publication"`
at its existing handoff. `retry(planName)` routes through the one deliberate retry. For confirmed backfill, the host
passes each displayed and approved row to `backfill(reviewed)`. Workflow passes the row to Plans, which rechecks the
owner and chooses the recording path. The preview calls Plans directly without opening a Recorder scope. Dry runs,
confirmation and presentation stay at the command edge.

The host's optional `localIndexProcess` binds the existing external `WorkRecordMnemotecaPort` at local owner
composition. Local CLI and validation composition can pass the existing process override once. Plans uses
`SYSTEM_WORK_RECORD_MNEMOTECA_PORT` by default and still resolves the database and collection from the admitted owner.
The host-only function in `@runwield/plans/work-record-mnemoteca` has this signature.

```ts
function withLocalWorkRecordIndexProcess<Result>(
    port: WorkRecordMnemotecaPort,
    run: () => Promise<Result>,
): Promise<Result>;
```

Workflow binds the recording call to the execution host's index process and database. Preview reads the canonical record without opening the index.
[Existing index process port](../../../packages/plans/work-record-mnemoteca.ts)

The normal callers consume `message` directly, including recoverable failures from source admission, execution and
persistence. The detailed result formatter is private. Publication completion also reports failures already saved
in delivery evidence, so it retains access to `formatWorkRecordRetryCommand`. The helper returns the existing shell
command with the delivered Plan name as one literal argument, including `--` for a leading hyphen.
Publication preparation consumes a pending result. Completion reporting uses saved delivery evidence and settlement.
[Existing completion caller](../../../src/shared/workflow/validation-publication.ts)

The native executor belongs to `@runwield/session-runtime/work-record-recorder`.

```ts
type NativeWorkRecordRecorderRequest = {
    cwd: string;
    prompt: string;
    signal?: AbortSignal;
};

function runNativeWorkRecordRecorder(
    request: NativeWorkRecordRecorderRequest,
    isolatedSessions: IsolatedAgentSessionPort,
): Promise<GeneratedWorkRecordSections>;

function bindNativeWorkRecordRecorder(isolatedSessions: IsolatedAgentSessionPort): WorkRecordRecorder;
```

`IsolatedAgentSessionPort` comes from `@runwield/session-runtime/agent-workflow-step`. Its
`runIsolatedAgentSession(options: IsolatedAgentSessionOptions): Promise<AgentMessage[]>` method runs the existing
isolated-Agent turn. The TUI and headless hosts bind this executor once with `bindNativeWorkRecordRecorder`. The native adapter forwards the checkout, Recorder prompt and cancellation signal from Workflow,
and converts terminal errors to `WorkRecordRecorderResult`. The native Session Runtime and headless application
composition bind this adapter with the real isolated-Agent executor. UI and CLI calls use the bound recording methods.
The Tool and event remain
`work_record_completed`. One corrective turn follows missing accepted output. Provider error and cancellation end
the attempt immediately. Disposing the isolated Session, clearing the active interaction and releasing managed busy
state happen on each exit. Provider text and private reasoning stay out of diagnostics and out of records.
The existing `SessionRuntime.retryWorkRecord(sessionId: string, planName: string): Promise<WorkRecordResult>` keeps
the managed capability and busy fence, progress event and cancellation binding. Headless native callers use the
same executor through their existing application composition without an interactive managed Session.

Connect supplies the callback from its
[host Recorder handoff](../../../src/shared/workflow/validation-host-recorder.ts). It uses the task's typed Plan
references with the existing execution diff and delivery-artifact access. The host still saves the request and checks
its `ValidationHostIdentity` before consuming a resume. The identity is bound to the existing validation attempt,
generation, reserved ID and correction ordinal. A wait or mismatched resume preserves the checkpoint and the
reservation. Invalid submissions use the existing correction request and limit. The host checks and checkpoints a valid submission before returning its sections. On restart it is reused by the same attempt without issuing another Recorder request.
The [connected coordinator](../../../src/shared/attached/coordinator.ts) continues to own external execution and
receipt of submitted sections. Neither Recorder transport requires a raw host transcript.

## Callers and retained state

| Existing entry point                                                                                                                                                                           | Contract at extraction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [TUI completion](../../../src/ui/tui/chat-input-controller.ts)                                                                                                                                 | Retry through the existing Session Runtime method. Generated, linked or `skipped/existing_backlink` clears the retry prompt. Cancel keeps delivered code and releases the interaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| [Workspace owner Session API](../../../src/ui/workspace/routes/owner-session-api.ts) and [continuation](../../../src/ui/workspace/server/session-continuation.ts)                              | Keep registration and committed Session generation checks, including saved evidence lookup when the primary Plan is missing or stale. Use the same Session Runtime retry. A stale Session generation cannot borrow another delivery's authority.                                                                                                                                                                                                                                                                                                                                                                                        |
| [CLI retry and backfill](../../../src/cmd/wr/index.ts)                                                                                                                                         | Retry a literal Plan name and keep shell syntax, printing and supersession choices at the command edge. Backfill calls `checkoutWorkRecords.previewBackfill(checkout)` for its read-only dry run and confirmation, then passes each approved row to `recording.backfill(reviewed)`. Plans reopens the source through its owner and verifies the name, identity or anonymous revision, and eligibility before choosing the recording path. Per-item reporting stays at the edge.                                                                                                                                                         |
| [Plan hold](../../../src/cmd/load-plan/plan-hold.ts), [Epic flow](../../../src/cmd/load-plan/plan-epic-flow.ts), [Workspace Plan completion](../../../src/ui/workspace/server/plan-adapter.ts) | Keep their current completion triggers, timing and progress. Use the native recording scope's `automatic(planName)` method. QA and interactive supersession remain with the host.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| [ACP commands](../../../src/cmd/acp/commands.ts) and [ACP server](../../../packages/acp/server.ts)                                                                                             | Shared native slash, validation and completion paths reach the same Workflow functions. ACP adds no Work Record RPC. Connect travels through the existing external host request/resume path.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| [Publication validation](../../../src/shared/workflow/validation-publication.ts) and [native handoffs](../../../src/shared/workflow/validation-helpers.ts)                                     | Use `automatic(planName, "prepare_publication")` at the existing sealed-input and retained in-place preparation handoffs. Call the existing publication and settlement operations with proof. Prepared copy bytes stay frozen. An already prepared or settled record can replay with no turn.                                                                                                                                                                                                                                                                                                                                           |
| SSH launch | Ordinary recording and retry use the personal Plan Store mounted at startup. The execution checkout supplies its usual delivery evidence. |

## Recovery and qualification

- Candidate preparation uses frozen documents, attempt, digest and policy. A confirmed retry requires the matching
  delivery proof and immutable source. For a terminal child the delivered Plan remains the child, its saved Recorder
  checkpoint fences the reserved ID, and the original Epic owns the backlink. Current canonical revisions authorize
  the backlink only. A changed attempt, missing or corrupt proof, conflicting backlink or same-path replacement stops
  before generation. The checked historical restoration path can repair a missing original document.
- An interruption before acceptance keeps the attempt and reservation. A retry without accepted sections may run the
  Recorder again. A durable connected request can resume through the original checkpoint. After acceptance a retry
  reuses sections, the creation timestamp and canonical preparation bytes. After persistence it repairs linking or
  settlement with those bytes. If the index alone failed, replay repairs the stable index entry from the latest
  canonical Markdown. Matching proof and retained locations permit declared supersession and then approval. Until approval, ordinary retrieval and indexing exclude the pending record.
- Delivery replay preserves the original artifact commit and copy bytes, later canonical edits or archive decisions,
  supersession, current Plan state and independent copy choices. The existing
  [in-place settlement](../../../packages/plans/checkout-work-records.ts) can reconcile a saved outcome and never starts
  a turn. The retry operation can fill a missing or failed result without re-entering validation, merging or republishing.
- Qualify the public entry points with the existing Session cancellation, Workspace continuation, automatic generation,
  package delivery/recovery/supersession, publication index recovery and host handoff suites. Exercise the mounted path from a separate execution account and read the same saved record on the laptop.
  Check package and Plan Store boundaries
  after removing the old root orchestration. Plans must build without Workflow, Workflow without Session Runtime, and
  Session Runtime without the root Work Record generator.
