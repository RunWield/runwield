# Live Session transport and availability

## Entry points and ownership

| Entry                                                                                               | Consumers and contract                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@runwield/session-runtime/live/host`](../../../packages/session-runtime/live/host.ts)             | Native Runtime and Workspace servers open an operation's live connection, read its snapshot, forward commands, subscribe to attention, and wait for the writer to settle. Runtime uses the same group to list resumable Sessions for the CLI. |
| [`@runwield/session-runtime/live/projection`](../../../packages/session-runtime/live/projection.ts) | Browser-safe snapshot fields and bounded event projection. Workspace islands import the snapshot type only. Runtime and Workspace accumulate events through the same helper.                                                                  |
| [`@runwield/session-runtime/live/messages`](../../../packages/session-runtime/live/messages.ts)     | Shared TUI and CLI messages about active and restored conversations. Runtime uses these messages for input rejected while another surface owns the Session.                                                                                   |
| [`@runwield/plans/retained-plan-review`](../../../packages/plans/retained-plan-review.ts)           | Plans review preparation, refresh, displayed revisions, and exact answer references. Private same-account transport uses the same retained source for serialization and restoration.                                                          |

The adapter opening the connection already owns a managed Runtime operation. Native Session persistence owns the
activation lock, generation, and saved history. The transport uses that operation's live capability to observe or
forward requests. Runtime and the interaction broker still cancel, steer, answer, and stage review submissions.
Workspace still authorizes browser requests and decides how to route notifications. Desktop uses the Workspace
surface. ACP uses its Runtime adapter, including native cancellation and settlement for archive, through its
existing ACP protocol. Neither browser nor ACP clients need the pipe address.

## Native protocol

- The endpoint is derived per call from the effective HOME, stable RunWield Session ID, and operation ID. The first
  40 hexadecimal characters of SHA-256 identify the existing `/tmp/runwield-<key>.sock` on Unix and
  `\\.\pipe\runwield-<key>` on Windows. Unix sockets use mode `0600`. The native net listener accepts the
  socket and passes it to the HTTP handler, including for Windows named pipes.
- `GET /` returns the operation ID, current interaction, transient events, queued messages, and a display snapshot.
  The caller checks the operation ID. The display snapshot includes Session name, statistics, context, Agent, model
  and Thinking selection, workflow state, and Plan Associations. Saved replay comes from transcript pagination.
  Live capture coalesces consecutive assistant text and thinking deltas for the same message. Its last 1,000 events
  preserve the latest captured busy state across long turns.
- `GET /attention` streams only attention events. A surface subscribes before forwarding input to receive a fast
  final notification. The client allows three seconds to connect or receive the ordinary reply. Settlement ends
  streams, releases idle keep-alive sockets, and lets in-flight replies finish.
- `POST /` forwards cancel, answer, steer, and record/release Plan review submission. It accepts the existing
  optional input surface and attachment fields. Request bodies are limited to 12 × 1,024 × 1,024 UTF-16 code units. Steering
  requires a request ID and text or images. The operation retains the ID and its payload for the duration of the
  turn. Identical retries share one result, which may indicate queueing. Reusing an ID for different input fails.
  A failed delivery can be retried with the same ID. The owner validates the interaction and review submission.
- A host changing saved metadata uses the native activation view. Archive can first cancel the owning operation.
  Settlement polling checks that activation every 25 ms for up to 30 seconds. The store still performs the mutation
  and makes the activation authoritative.

## Review evidence and compatibility

The socket is a private same-account protocol. A snapshot transports the exact retained review source only for the
pending interaction. A current payload binds that source to the receiving Session, the displayed Plan and revision,
the operation, and any retained checkout. The receiver gets an opaque in-process reference. Applying a decision
still checks the retained source against the admitted Project, personal owner, execution account home, and repository.
Plans captures the selected saved document and required action evidence in order. It retains the exact reviewed
text and policy from the admitted package, including through a connected owner. Sequence review captures the
parent and every child in execution order. Prepare and refresh return the display and its opaque version. Refresh
rechecks the same admitted Project and Plan. Workflow bookkeeping alone leaves the displayed revision unchanged.

The browser receives the projected review and echoes the displayed revision. Plans derives a complete submission
reference from the displayed revision and decision. The Session broker carries that reference across reconnects.
Plan lifecycle applies the decision and recovers outcomes already accepted by the owner. Workflow handles any
resulting execution handoff. [Plan action evidence](workflow-plan-actions.md)
Approval images remain owned by the Session persistence and review submission paths.

For rolling upgrades, older hosts may send their original reviewed source or Sequence documents in interaction
metadata. Plans can restore a reference only when the preserved display and available evidence satisfy the legacy checks.
Those bytes are historical decision evidence and cannot replace the current package. An older interaction receives a repeatable operation identity based on its original evidence and
Session. Workspace can revalidate a displayed legacy revision using the existing freshness rules. Previous review
events strip legacy package and worktree evidence. Older snapshots may omit the display snapshot and the capability
to record a review submission. These formats need no migration of saved Session files.

## Resume availability

The CLI resume picker uses the existing catalog-safe root locators in the selected Project. It considers up to 30
recent entries, sorted newest first with a path tie-breaker, and reads up to four transcripts concurrently. It hides
archived conversations, semantic repair segments, and actively owned Sessions, and deduplicates a saved Session
across its segments. A meaningful name or first user message supplies the label. Unreadable transcripts and entries
without labels stay out of the picker. Explicit Session resume and committed transcript replay use their existing
Runtime and persistence contracts.
