---
status: accepted
---

# Detachable ACP operations

## Decision and Rationale

**Closing an ACP transport detaches the client and leaves the execution running.** `wld acp` removes the disconnected
client's update delivery, response gates, and question presenters. The execution process keeps its turns, pending
questions, finite Background Tasks (including one-shot timers), and work already underway alive. Closing input to
`wld acp` stops recurring timers and discards undelivered recurring wakes before drain. The host refuses new recurring
timers during drain, including in replacement Sessions. Closing a browser tab or losing a secondary observer does not
trigger this cutoff. An idle host exits. A detached host exits when its work settles. Explicit `session/cancel`,
`session/close`, and process shutdown still stop work.

**Saved history and live attachment have different targets.** [ADR-014](014-file-authoritative-session-bundles.md)
defines the stable saved Session. `session/list` exposes that saved history and each reachable live operation as
separate entries. `session/load` replays history for a saved ID; `session/resume` opens without history replay.
`session/new` with `_meta.runwield.persistedSessionId` opens another independent context with a fresh ACP ID. Load or
resume of a live ID connects to that operation without replay; an ended target reports unavailability. Several clients
can attach to the same operation, and several agents can work against the same saved Session. No transfer of control
or exclusive writer admission is required. Live attachment preserves and reports the original execution's settings
and tools. See the [ACP implementation details](../acp-implementation-details.md#current-session-discovery-and-reattachment).

**The operation process owns the live endpoint and its questions.** It publishes a temporary descriptor after the
private Unix socket or Windows pipe is ready. The descriptor identifies the saved Session, Project, runtime execution,
operation, cwd, and wire version. Discovery probes endpoints only on request, with a bounded wait. Stale or incompatible
endpoints cannot block saved-history access or independent starts. Settlement removes only that operation's descriptor.
There is no heartbeat, permanent presence service, or Session-wide active pointer.

Attachment registers for updates and captures current state together. The client receives the current activity and
pending interactions, later Runtime events, and a terminal outcome after work and saves settle. Missed live tokens are
not replayed. A slow or failed subscriber cannot delay the execution or other subscribers. Answers, steering, and Stop
reach the selected operation and, for answers, the selected question. Failed form delivery or a failed question-link
notification leaves the broker's pending wait intact. A later client can present and answer the same question.

## Alternatives considered

| Option                                                             | Why not chosen                                                                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Cancel on connection loss                                          | Interrupts work when the client transport closes.                                                                              |
| Permanent runtime daemon                                           | The owner chose a process lifetime bounded by work.                                                                            |
| Require the client to implement a new transport                    | ACP clients can use ordinary stdio to a new `wld acp` process. The private live endpoint stays between RunWield processes.     |
| Replay missed tokens or restore in-memory work after process death | Requires a durable event log or execution checkpoints. Saved transcript and workflow evidence do not reconstruct a live agent. |

## Implications

- A client must leave the execution process alive to reattach. A restart policy that kills `wld acp` ends the agent.
  This decision does not qualify any external client's restart policy.
- A question can wait without any clients. Explicit answers, declines, or Stop still settle the intended question or
  execution. A reconnecting client receives a final outcome update, with no response sent for the old request ID.
- After process loss or settlement, users can reopen saved history. RunWield does not recreate a dead target or repeat
  uncertain tool calls, prompts, or publication effects.
- This decision covers local detach and reattachment. It does not ship the [proposed desktop workbench](020-electron-workspace-acp-client.md),
  network runtime access, or public ACP protocol-package distribution.
