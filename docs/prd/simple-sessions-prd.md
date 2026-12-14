# PRD: Simple Sessions and Permissive Reconnection

## Background

RunWield should save and reopen Sessions without deciding whether the user may work on the same Session from another
surface. The owner wants to remove Session coordination layers that are costly to maintain and appear to cause subtle
failures. Users may reconnect to a running ACP agent or start independent agents against the same saved Session.
Known busy state produces a warning, never a gate.

**Scope and maturity:** Agreed product direction; not implemented by this document. This proposal changes the existing
Session continuity contract. It is not a claim that current code already permits these behaviors.

## Problem Description

Current Session behavior combines persistence, exclusive writer admission, live connections, automatic screen refresh,
and input waiting for another writer. The owner reports that these layers are difficult to maintain and fail in subtle
ways. Source inspection confirms the coordination layers and timing dependencies; it does not establish the cause or
frequency of the reported failures.

The product currently does more coordination than the owner wants. Simplification must remove those responsibilities,
not preserve the same restrictions behind a smaller interface.

### Goals

- Keep saved conversations usable from TUI, Workspace, and ACP.
- Permit independent concurrent work against the same Session.
- Preserve running ACP work across client disconnects and allow reattachment.
- Replace Session concurrency restrictions with an advisory warning when busy state is already known.
- Reduce the code, states, and maintenance work needed to coordinate Sessions across surfaces.

### Non-goals

- Lossless merging, a total ordering of concurrent histories, or automatic conflict reconciliation.
- A guarantee that every open surface always shows the latest saved state.
- Durable replay of missed live updates or reconstruction of a running agent after process death.
- A new presence service, heartbeat system, or permanent background service.
- Changes to Project access, authentication, Plan approval, execution authorization, or publication rules.
- Removal of Workspace conversations, ACP support, Session export, or public Session-sharing features merely because
  they use the word “sharing.” This proposal concerns use of the same local Session across surfaces.

## Why Are We Building It?

The user should control concurrency. RunWield should not refuse work, require a takeover, or make the user close another
surface because the same Session is in use.

The expected maintenance benefit comes from removing coordination responsibilities. A change that permits concurrency
by adding another ownership or reconciliation system does not meet the goal.

## Audience

The primary audience is an experienced developer using their own TUI, Workspace, and ACP clients. The developer may
switch clients, leave work running, or deliberately run multiple agents against one conversation. This is not a
multi-user collaboration or permission-management feature.

## Product Fit and User Journey

The Session remains the saved conversation. A live agent is a running execution associated with that Session; the
Session does not grant that agent exclusive use of the conversation.

| User action                                  | Target outcome                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------- |
| Open a saved Session in another surface      | Load saved history without requiring another surface to close.                |
| Reattach to a running ACP agent              | Reach that existing execution and its current activity or question.           |
| Start another agent against the same Session | Start independent work without waiting for the first agent.                   |
| Disconnect an ACP client                     | Leave its running work alive.                                                 |
| Submit while the Session is known to be busy | Show an advisory warning and proceed without confirmation.                    |
| Return to an older open view                 | Reload saved history when wanted; no automatic cross-surface refresh promise. |

Reattachment and independent execution are both supported. The system must not silently substitute one for the other
as a concurrency safeguard. Exact controls and protocol mapping belong to planning.

## Capability Requirements

### Saved Session access

**Scope and maturity:** Changes [Core Session continuity](runwield-core-prd.md#session-continuity). Existing saved-history
access remains; automatic synchronization and exclusive use are no longer part of the target contract.

**Requirement: Keep saved Sessions available.** TUI, Workspace, and ACP can reopen existing saved Sessions with their
conversation history and established Session identity. Simplification must not require users to discard their history
or create a replacement Session merely because another execution exists. Local TUI and ACP access remains independent
of Workspace registration.

**Requirement: Remove automatic cross-surface synchronization as a responsibility.** An open surface need not follow
changes made elsewhere. Explicit reload or reopening reads saved history. A stale view is not, by itself, grounds to
refuse new work, force a refresh, or require Session recovery.

**Acceptance scenarios:**

- Given an existing saved Session, when the user opens it through another supported surface, the saved conversation is
  available under the same Session identity without closing the first surface.
- Given an idle TUI left open while another client saves work, when the user explicitly reloads or reopens the Session,
  the TUI reads saved history. Automatic refresh of the idle view is not required.
- Given a valid older in-memory conversation view, when the user submits new work after another execution has advanced
  the Session, RunWield does not refuse or force synchronization solely because that view is older.

### Warning-only Session concurrency

**Scope and maturity:** Replaces the current exclusive Session writer policy. This is an explicit product change, not
an optional relaxation or an override mode.

**Requirement: Allow independent concurrent executions.** Users can start two or more independent agents against the
same Session. Session-level concurrency checks must not reject, delay, serialize, force-fork, or redirect the requested
work into an existing execution. Ordinary persistence still saves conversation activity; the product does not promise
lossless concurrent history reconciliation.

Remove exclusive-writer gates, ownership claims, takeover requirements, automatic waits for another Session writer,
and stale-generation admission barriers whose purpose is to prevent this concurrency. Do not retain equivalent gates
under the names of recovery, consistency, or safety. There is no “unsafe mode” to enable.

**Requirement: Warn only from known busy state.** If RunWield already knows that the Session is busy, display an
informational warning while allowing the requested action to proceed. The warning requires no acknowledgement or
confirmation. Lack of busy information does not block work or imply that the Session is idle. Do not add background
presence tracking solely to make this warning complete.

**Requirement: Do not reconcile user choices automatically.** RunWield does not resolve competing instructions, merge
independent agents, or coordinate their file changes. Session busy state alone must not create a repair or recovery
workflow. Genuine storage or execution failures may still be reported as failures; success must not be fabricated.

**Acceptance scenarios:**

- Given one agent running against a Session, when the user starts an independent agent against that same Session in
  another surface, the second agent begins work before the first finishes. Both use the requested Session identity;
  neither is automatically forked, queued behind the other, or converted into steering.
- Given known busy state, when the user submits independent work, RunWield shows a warning and proceeds without a
  confirmation dialog or additional user action.
- Given no available busy information, when the user starts work, RunWield proceeds without waiting to establish
  whether another surface has the Session open.
- Given an independent concurrent execution, when an older execution continues saving, RunWield does not reject that
  execution solely because another writer or newer Session generation exists.

### ACP disconnect and reattachment

**Scope and maturity:** Target behavior for [ACP Session access](runwield-acp-protocol-prd.md#acp-session-access).
Current ACP connection cleanup cancels live work. [Proposed ADR-021](../adr/021-detachable-acp-operations.md) already
expresses the disconnect-survival goal; this proposal removes exclusive Session coordination as a prerequisite.

**Requirement: Disconnect leaves work running.** Losing or closing the client connection does not cancel its running
agent. A pending question may remain waiting without a client. Failure to deliver an update to a disconnected client
must not, by itself, stop the work. Explicit Stop, ACP cancellation, and explicit ACP Session close remain stop actions.

**Requirement: Reattach without claiming control.** A client can reconnect to an existing running ACP execution,
receive current activity or its pending question, and send input or Stop to that execution. Another attached client or
another independent execution against the Session does not prevent reattachment. No ownership transfer, exclusive
controller, or takeover confirmation is required.

Reattachment reaches the chosen live execution. Answering a question still means answering that question, and Stop
still targets the chosen execution. Correct routing does not authorize a Session-wide concurrency gate.

**Requirement: Keep the survival promise bounded.** Reattachment requires the execution process to remain alive and
reachable. Client disconnect survival does not imply survival of process death or restoration of an in-memory tool
wait from saved history. After work finishes, saved history remains available. Missed streaming updates need not be
replayed. Reconnection must not automatically repeat the original request or unfinished external effects.

**Acceptance scenarios:**

- Given a running ACP agent, when its client connection closes while the execution process remains alive, the agent
  continues working rather than receiving cancellation because of the disconnect.
- Given a detached agent waiting for an answer, when a client reattaches, the client can see and answer the pending
  question and that same execution continues.
- Given one client attached to a running ACP agent, when another client reattaches to that agent, RunWield permits the
  connection without asking either client to relinquish control.
- Given one running ACP agent, when the user starts a second independent agent against the same Session and later
  reattaches to the first, both actions remain available without a Session ownership conflict.
- Given two independent executions against the same Session, when the user explicitly stops one, the other is not
  stopped merely because the executions share a Session.
- Given an execution that finished while disconnected, when the user returns, saved history is available without
  automatically starting the work again.
- Given an execution process that died, when the user attempts to reattach, RunWield reports that the execution is no
  longer available; it does not claim to have restored the live agent or automatically replay its work.

## Changes to Existing Product Requirements

This proposal owns the changed requirements until implementation folds them into the living PRDs. Existing documents
remain evidence of current behavior, not grounds to restore the Session concurrency policy rejected here.

| Owner                                                                                                                                                       | Required change during implementation                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Core Session continuity](runwield-core-prd.md#session-continuity)                                                                                          | Replace exclusive Session use and automatic cross-surface refresh with saved-history access and warning-only concurrency. Remove Session admission or recovery requirements that exist only to enforce a single writer. Preserve unrelated workflow requirements. |
| [Workspace Browser Sessions](runwield-workspace-prd.md#browser-sessions) and [TUI and phone continuity](runwield-workspace-prd.md#tui-and-phone-continuity) | Remove automatic synchronization and exclusive-control assumptions. Keep Workspace conversations and saved-history access. A live connection is permitted but does not imply every open screen stays synchronized.                                                |
| [ACP Session access](runwield-acp-protocol-prd.md#acp-session-access)                                                                                       | Add disconnect survival, permissive reattachment, and independent concurrent work without Session-level admission gates. Preserve ordinary ACP streaming, questions, model selection, and explicit cancellation.                                                  |
| [Desktop Workspace](runwield-workspace-prd.md#desktop-workspace) and [Workspace client access](runwield-acp-protocol-prd.md#workspace-client-access)        | Carry the same Session semantics into the proposed desktop/ACP journey rather than reinstating exclusive control in the client.                                                                                                                                   |

[ADR-014](../adr/014-file-authoritative-session-bundles.md),
[ADR-017](../adr/017-remote-ssh-local-personal-authority.md),
[proposed ADR-020](../adr/020-electron-workspace-acp-client.md), and
[proposed ADR-021](../adr/021-detachable-acp-operations.md) contain affected storage, writer, or reconnect assumptions.
Architecture work must reconcile those assumptions with this direction, including remote Session save paths that rely
on writer exclusivity. Their existing machinery is not a requirement to retain it. This PRD does not select a new
storage format, transport, or process layout.

Project access, authentication, Plan approvals, and execution/publication rules remain separate requirements. They
must not become a substitute location for Session busy or stale-view gates.

## Proposed Domain Language

These changes are proposed only. Update the current glossary with the implementation, not during ideation.

| Existing term       | Proposed meaning and relationships                                                                                                                                                                                                 | Avoided aliases or implications                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Session             | A durable conversation and workflow thread within one Project. Several independent live executions may use the same Session, and several clients may attach to one execution. Session identity does not imply exclusive execution. | Single-owner runtime, exclusive conversation.           |
| Session Control     | Input and cancellation act on the selected live execution. Being attached does not grant exclusive control or exclude other clients. Revisit whether this term remains useful once exclusive control is removed.                   | Controller lease, ownership claim, takeover permission. |
| Session Writer Lock | Retire its role as the exclusive permission to use or mutate a Session. It must not remain a product requirement under another name. Session persistence and Session concurrency policy are separate concerns.                     | Busy lock as admission policy, mandatory single writer. |

## Success Metrics

- **User freedom:** The concurrency and reattachment acceptance scenarios pass without blocking prompts, forced forks,
  or waiting for another execution. Current source enforces writer exclusion and cancels ACP work on disconnect.
- **Maintenance reduction:** Review the delivered change for removal of coordination responsibilities and code paths,
  rather than additional wrappers or a replacement ownership system. No numerical reduction target is agreed.
- **Owner experience:** During normal use after delivery, the owner can switch clients and run concurrent work without
  Session coordination becoming an obstacle. The failure-rate baseline and observation period are not measured; do
  not invent a reliability claim or build analytics solely for this proposal.

## Delivery

The useful release combines simple saved-history access, warning-only concurrency, and ACP disconnect/reattach. Do not
ship the removal of the live communication path while dropping reconnect as an alleged prerequisite for simplification.
A transport is still needed to reach a living execution; exclusive client or Session ownership is not.

Preserve existing saved Sessions through the change. Update the owning living PRDs, applicable ADRs, glossary, and
user-facing guidance with delivered behavior. After implementation, fold this proposal's lasting requirements into the
living PRDs and delete this transient proposal under repository policy.

Hand off to Planner for executable planning. No implementation Plan or delivery date is set by this document.

## Attached Research and Other Evidence

- **Owner interview:** The owner explicitly chose both reattachment and independent concurrent execution: “Only warn
  the user when we know the session is busy,” with nothing blocked or guarded on that basis. The earlier recommendation
  to retain single-writer admission was rejected and is not part of this direction.
- [Current persistence control](../../packages/session-runtime/persistence/file-session-control.ts) establishes writer
  exclusion, generation checks, and recovery behavior that the proposal changes.
- [TUI synchronization](../../apps/tui/managed-session-sync.ts) and
  [runtime queues](../../packages/session-runtime/runtime/queues.ts) show automatic refresh and waiting for Session
  availability. These are maintenance responsibilities, not proof of particular defects.
- [ACP connection lifecycle](../../packages/acp/server.ts) and
  [CLI ACP lifetime](../../apps/cli/cmd/acp/server.ts) show cancellation and cleanup on connection closure.
- [Live Session connection](../../packages/session-runtime/live/connection.ts) provides a route to a running execution
  and accepts multiple clients without a controller lease. Reconnect transport and exclusive ownership are distinct.
- [Official ACP Session setup](https://agentclientprotocol.com/protocol/session-setup) documents saved-history loading
  and explicit Session close. It does not make RunWield's cross-surface ownership policy a protocol requirement.

## Risks and Accepted Trade-offs

| Risk or consequence                                                                                 | Product response                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Independent agents use different context, save competing history, or make conflicting file changes. | Accepted consequence of user-directed concurrency. Warn when busy state is known; do not add locking, forced forks, or automatic reconciliation. No lossless-concurrency guarantee is made. |
| An open surface shows older information.                                                            | Explicit reload or reopening reads saved history. Do not restore automatic synchronization as a hidden prerequisite.                                                                        |
| More than one client sends input or Stop to the same agent.                                         | Allow attachment and input without exclusive control. Route each action to its selected execution or question.                                                                              |
| Detached work waits with no connected client.                                                       | Allow later reattachment. Disconnect is not cancellation, and unanswered questions need not be auto-answered.                                                                               |
| The client or operating system kills the execution process.                                         | Reconnect cannot restore a dead process. Report the actual state and retain available saved history; do not promise process-death survival.                                                 |
| Implementation replaces removed guards with equally complex coordination.                           | Judge the change against responsibility removal and the concurrent-start scenarios, not just renamed interfaces.                                                                            |

## Open Questions

No unresolved product decisions block planning. Storage mechanics, connection routing, protocol mapping, and exact
warning placement belong to planning within the requirements above. Missing implementation choices are not permission
to reinstate Session concurrency restrictions.
