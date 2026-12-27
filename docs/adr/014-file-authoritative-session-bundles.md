---
status: accepted
---

# File-Authoritative Session Bundles

[ADR-019](019-home-project-state-and-launch-mode-ownership.md) defines Project identity, personal storage,
and ownership across hosts.

## Context

Personal Workspace serves one owner moving between TUI and browser, including a phone. An open window does not own a
Session permanently. Core must preserve one conversation across those surfaces without requiring Workspace
infrastructure for local TUI or ACP use. Workspace registration, device pairing, and request receipts remain Workspace
concerns.

Pi already supplies durable JSONL transcripts. Its entries form an in-file tree with entry IDs and parent IDs; forked or
cloned transcript files also record their parent Session. RunWield can add stable cross-file segment lineage without
introducing a database authority.

## Decision

### Core Session authority is a file bundle

RunWield stores each saved Session under `sessions/` in the saved Project:

- Pi JSONL files hold transcript entries. Normal saves append entries. RunWield uses atomic replacement when Pi
  needs a rewrite.
- `manifest.json` records the stable Session ID, ordered segments, default segment for later opens, archive state,
  and related metadata. RunWield replaces the manifest atomically.
- Transcript-adjacent `.runwield.json` descriptors supply recovery evidence. RunWield refreshes them after the primary
  manifest write. Embedded Pi lineage can also recover segment links.

RunWield reads version-1 manifests and descriptors without treating writer state, seals, generations, or recorded byte
limits as current authority. New metadata writes use version 2 and omit those fields. Conversion preserves existing
IDs, paths, links, archive state, artifacts, Plan Associations, and review evidence. A read does not rewrite or
truncate a transcript. Older binaries need not read or write converted metadata.

### Session lookup follows the Project

Core finds Sessions through the saved Project, including conversations that have no Plan. The Project
can move to a different home directory without changing Session IDs. Transcript paths record where a
turn ran. Opening a saved conversation does not require those directories to exist on the new machine.

The identity binding locates existing bundles. It does not copy transcripts or authorize exclusive use. A verified
move or clone link preserves the original storage paths and does not wait for running agents. Missing or conflicting
identity evidence stays unavailable. Passive readers do not publish bindings or repair storage. Workspace registration
remains a separate access decision. Attached Workflows share Project identity mapping; their own locks and revisions
still govern Attached Workflow records.

### Independent executions share saved history

Several `HostedSession` instances can use the same saved Session ID. Each keeps its own Pi manager, selected transcript
segment, cwd, Agent, settings, and pending interactions. `SessionHost` looks up an execution by its runtime ID. A
transcript reference names a storage target within a Project; it does not grant exclusive write permission.

RunWield hydrates a context from saved history when the user opens or reloads it. An existing execution does not
rehydrate after another execution saves. Its own rollover selects a successor and updates the manifest default for
later opens. Another execution can still write to the predecessor. Read-only projection orders saved segments by
ordinal, then segment ID when ordinals tie. No lock, seal, or committed prefix admits or truncates Session history.

Concurrent metadata replacements and transcript rewrites can overwrite another save. RunWield does not merge
independent contexts, impose a total history order, or require recovery solely because of concurrent use. Actual
storage errors still fail. When a surface already knows another agent is busy, it warns without blocking new work.

This decision replaces the single-writer and sealed-predecessor rules in [ADR-011](011-segment-session-transcripts-at-execution-handoff.md)
and the Session lock reference in [ADR-019](019-home-project-state-and-launch-mode-ownership.md). The original segment
handoff rules and the separate Plan store rules still apply.

### Remote Pi saves through the laptop owner

The laptop stores the Session. Each remote Pi execution keeps an in-memory manager and uses its own authenticated
save channel bound to its selected transcript. The channel preserves Project, transcript, and attachment scope. A
concurrent channel's save or rollover does not invalidate another channel's target.

Managed Session discovery retains authenticated Git Project, repository and checkout identity together with its
execution-account home and laptop owner before a remote directory moves. A fresh trusted inspection can bind that
identity to a new root on the same authenticated host. The original Session namespace stays fixed. Identity inspection
is independent of Plan-store admission, so Guide conversations receive the same continuity. Sessions without retained
identity and non-Git Sessions keep exact-root lookup. A missing old path cannot supply evidence retroactively.

Pi's synchronous hooks use a Worker to wait for each save. The laptop writes and synchronizes the accepted bytes
before acknowledging an append. An acknowledgement describes that request, not equality with the caller's whole
private snapshot. Identical retries on the channel use the saved receipt; conflicting requests fail. The remote
calling thread can wait until a finite deadline while the independent supervisor can still stop owned processes.
A save fault stops dependent work even if a recorder catches the error. A late reply cannot clear the fault.

A fresh open reads saved laptop evidence. Reconnect does not replay uncertain external effects. Attachments also stay
on the laptop. Remote vision reads receive bytes, MIME type, and stable references; Project image paths still refer to
the remote Project. A managed save never falls back to a transcript on the execution host or the personal mount. See
[ADR-017](017-remote-ssh-local-personal-authority.md) for the SSH boundary.

### Execution ownership belongs in the transcript

The active branch carries a versioned execution workflow snapshot from the first execution turn, not only after a Pair
checkpoint. State transitions write snapshots; release writes an explicit null tombstone. Pause and Stop remain state,
not absence. The execution restores this evidence after hydration and before root Agent activation. Segment rollover
and compaction preserve the latest snapshot, including the tombstone. A newer snapshot takes precedence over an older Pair checkpoint, while the Pair journal
continues to supply checkpoint context and assent evidence.

Older transcripts without an execution snapshot can still open for conversation. Resuming an execution requires
its matching saved Plan and execution ID. A Git execution also requires its registered worktree and branch.
The Plan Store controls Plan transitions and writes.

### Archive changes saved visibility

Archive state belongs in the Session manifest. Archive and Unarchive update saved metadata only. Neither waits for,
stops, or closes agents, including when ACP `session/delete` requests the archive. Explicit Stop and `session/close`
remain separate. Archive does not change stable identity, transcript segments, Plan Associations, or workflow state.
Older bundles without archive metadata remain visible.

Ordinary saved-history lists omit archived Sessions. Plans retain their links and archived status. Workspace Project
settings offers Unarchive. Opening a direct link or explicitly loading an archived Session does not unarchive it.

### Every Session is segmented

There is no managed/unmanaged or split/normal product distinction after a Session is persisted.

A brand-new empty TUI start is the exception: it is only an in-memory shell until the first submitted user message. It
uses the explicitly requested starting Agent, or Router when none was requested, and may show that Agent and its model
in the footer. It must not create a Session bundle, catalog entry, transcript, planning segment, or embedded
lineage. If the user exits before the first message, `/resume` must not show that empty shell.

The first submitted message is the persistence boundary. The UI renders that message and enters busy state before any
durable Session work begins. RunWield then creates the stable Session ID, transcript, planning segment, and embedded
lineage, appends the submitted message, and contacts the model. Persistence and model work do not delay the busy
indicator. Execution and semantic repair create successor Pi JSONL segments under the same saved Session ID.

Resuming a Session reconstructs the saved conversation, last active Agent, and last active model. Projection does not
rerun model turns, tools, workflow actions, or external effects. A normal TUI resume can defer building the root Agent
until the next message while retaining its selected transcript context. Router and current configuration defaults are
fallbacks when the saved branch has no available choice. The
[Session selection contract](../architecture.md#persisted-agent-and-model-selection) keeps branch reads, marker parsing,
and root selection writes in Session Runtime. A model override belongs to one Agent activation. The Agent registry
supplies canonical identities and definitions during hydration.

An unfinished, explicitly submitted Plan approval has its own recovery path. On reattachment the original Session
checks its saved submission reference with Plans. A confirmed decision resumes readiness. Only an explicit Run
decision can resume or create the reviewed execution attempt. On startup, Workspace checks its own saved submissions
for a pending execution handoff.

Opening an older single Pi transcript silently creates its bundle and planning segment. If manifests are missing,
RunWield groups lineage-bearing transcripts by stable Session ID and orders them through parent segment and parent Pi
Session IDs. Older planning roots that predate embedded lineage can be recovered from their successor's parent IDs.
RunWield orders valid successors deterministically. An uncataloged legacy root without embedded RunWield lineage uses a
stable identity from its storage locator. Missing or malformed evidence is reported rather than guessed.

### Named Invocation context uses append-only edits

A Named Invocation keeps its compact user message in raw history. RunWield appends the invocation metadata, the compact
user entry, and a Pi context edit that targets that user entry and contains the exact expanded text and image blocks.
Provider requests and compaction use Pi's canonical context projection, so they receive the expansion without rewriting
the raw message.

When an execution opens an older transcript with invocation metadata but no applicable edit, RunWield can append
one repair edit. The repair follows only the active branch, changes only retained
user entries, respects later replacements or omissions, and is idempotent. Read-only listing and history rendering do
not repair or otherwise mutate transcripts.

An older database-only stable ID may be replaced during file migration when the transcript contains no copy of that ID.
This is an internal identity migration: the visible conversation and transcript are preserved without prompting the
user.

### Saved history and live interactions

Read-only projection reads saved segments without constructing a writable Pi manager. Pagination does not imply a
storage failure. Saved-history views do not follow other executions automatically. Supported clients can explicitly
attach to a selected live operation for current activity, new events, answers, steering, and Stop. The private endpoint
holds no durable conversation or recovery state. See [ADR-021](021-detachable-acp-operations.md) for live addressing,
question lifetime, and disconnect behavior.

Pair checkpoints differ from pending live questions. Typed checkpoint report, resolution, and clear entries tie the
checkpoint to a workflow attempt. Core can restore the matching attempt, checkout, and pending checkpoint after
reload or compaction. A later accepted user turn can resolve the checkpoint. Same-turn output, generated
continuation, quoted text, and stale attempts cannot.

Pi saves completed tool calls and answers. Background Tasks and pending result delivery belong to the execution process.
Browser tab closure leaves tasks running. [ADR-021](021-detachable-acp-operations.md) defines which tasks drain at ACP
input closure. Process exit does not recover or replay an unfinished task.

The manifest keeps the most recently presented Plan review as a bookmark. Each approval uses its own Plan-owned
submission reference and original segment's attachment provenance. A newer bookmark does not invalidate another
execution's answer. Plans owns revision checks and decisions. A remote worker can read the original review images
from the laptop after rollover. For oversized review-image appends, the laptop verifies the stored attachments before
reconstructing and appending the transcript entry.

A new `/plan-review` checks the saved Plan's current identity and eligibility. A reachable existing review can return
its current link. If a process dies, the user can request a new review of the current Plan instead of restoring an
in-memory wait. Recovery checks any saved submission against the Plan owner's receipt and reconciles an existing
execution attempt before dispatch. Workspace's HTTP delivery receipt remains separate.

### Plan actions and notification delivery

Plan Lifecycle, Plan content, and worktree evidence own their respective workflow facts. A consequential action checks
current evidence at action time. A Session's past association with a Plan does not grant permanent ownership or prove
that an operation is still running. HTTP receipts deduplicate request delivery; they do not own workflow progress.

Core emits semantic notification events and adapters deliver them. Notifications do not require durable attention
records, acknowledgements, or resolution state.

### Workspace database is Workspace-only

Workspace SQLite stores explicitly registered Projects, paired devices, bounded endpoint receipts, and rebuildable
Workspace projections. It does not own Session identity, archive state, or segment order. Endpoint receipts carry
stable Session IDs without depending on the retired SQLite Session catalog.

Deleting or rebuilding the Workspace database removes Workspace registration, pairing, receipts, and projections. It
does not prevent TUI or ACP from listing, opening, or continuing local Sessions. Registering the Project again lets
Workspace rediscover file-backed Sessions.

### Hosted evolution uses the same contract

`SessionRuntime` uses a Session-store contract. Local Core implements it with file bundles. A future hosted store must
preserve the saved identity and segment semantics, including the distinction between saved history and live execution.
Workspace remains a consumer and projection layer.

## Consequences

- TUI and ACP operate with files only and never open the Workspace database.
- A user does not run a migration script or choose a Session type.
- Workspace database loss is recoverable independently from Session transcripts.
- Transcript deletion still loses the deleted transcript content; manifests do not duplicate conversation history.
- Production Session operations do not use the retired SQLite Session tables.
- Prior writer and generation designs are available in Git history. They do not govern current Session access.

## Rejected Alternatives

### Require SQLite in every Core process

This makes the harness heavier, couples local correctness to Workspace lifecycle, and turns a derived product database
into a prerequisite for intact transcripts.

### Use only Pi parent Session headers

Pi parent pointers identify a fork relationship but do not contain RunWield's stable Session ID, segment kind, or
complete ordered manifest. Embedded RunWield lineage complements Pi rather than
replacing it.

### Persist remote Sessions through SFTP or an asynchronous save queue

The product contract is
[Core laptop-owned remote Session saves](../prd/runwield-core-prd.md#laptop-owned-remote-session-saves).

The owner selected synchronous laptop-owned saves after the Session-save proof. Guarded stock SFTP and a custom Session SFTP server were set aside; the personal-resource mount does not supply the
save channel's request acknowledgements or transcript and attachment scoping. A queue flushed only at turn end would let synchronous Pi appends return before saving records
that authorize dependent work. The explicit save bridge keeps that ordering at the existing persistence boundary.

### Require a single writer or reconcile concurrent history

Exclusive admission blocks work the user chose to run concurrently. A lease or automatic takeover would not make
uncertain effects safe to repeat. Automatic merging would need a stronger history contract and adds complexity the
owner did not choose.
