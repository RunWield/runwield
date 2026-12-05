# Session turn control

Session Runtime routes input to the Agent running in a Session and tracks queued input until delivery or removal.
TUI, Workspace, ACP, and the SSH live connection call the existing Runtime methods. The in-process
[Agent turn controls](../../../packages/session-runtime/agent-turn-control.ts) use a small backend contract for
steering, follow-up, queue inspection and clearing, and aborting. The standalone reviewer and the root Workflow
handoff use the same control module through `@runwield/session-runtime/host/turn-control`.
[Session Runtime contract](../../../packages/session-runtime/contract.ts) · [Interactive Runtime](../../../packages/session-runtime/session-runtime.ts)

| Runtime operation                                | Result                                                                                                                                               |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `steerSession`                                   | Sends input to the streaming foreground Agent or falls back to the root. During an Agent handoff, the Session holds steering for the incoming Agent. |
| `queueNextTurnMessage` and `takeNextTurnMessage` | Add input for a later turn and claim the oldest entry. Managed sessions can drain those entries as soon as the writer is available.                  |
| `getQueuedMessages`                              | Reads pending input with the message ID, attachments, delivery mode, and originating surface.                                                        |
| `dequeueLastQueuedMessage`                       | Recalls the newest queued message. Already delivered input follows the backend's recall rules.                                                       |
| `clearQueuedMessages`                            | Releases input that can be discarded and publishes each queue change.                                                                                |
| `cancelSession`                                  | Requests cancellation and reports whether the Session interrupted work.                                                                              |

## Delivery and recall

`RuntimeQueues` retains the Session queue, submission order, and backend subscriptions. Steering is tracked before
input preparation begins. The runtime checks that the message and its target are still current before delivery.
The backend controls when it accepts or consumes the message. Runtime uses backend queue events and queue reads at
delivery and settlement to publish `queued`, `consumed`, and `dequeued` events. While an Agent changes, HostedSession
holds the input in submission order. A terminal Workflow event clears the captured outgoing backend queue after the
handoff has recorded pending steering.
[Runtime queues](../../../packages/session-runtime/runtime/queues.ts) · [Workflow handoff](../../../src/shared/session/root-workflow-turn.ts)

Only a directly exposed streaming root receives live background completions. A wrapped Claude CLI root uses a
managed follow-up. Foreground Claude CLI steering, targeted recall, and cancellation use its live backend.
Queue cleanup uses targeted removal when available. Pi exposes steering and follow-up text when clearing its
queue. Runtime reconstructs tracked steering from original input when it can match that input to the cleared text.
Fresh steering uses the active Session's image settings. Queue restoration uses the original target's model and
project settings. Runtime uses the shared [native Session image attachment API](session-persistence.md#native-session-image-attachments)
for preparation and persistence. [Runtime turns](../../../packages/session-runtime/runtime/turns.ts) ·
[Runtime image routing](../../../packages/session-runtime/runtime/images.ts)

Clear-and-restore can lose image bytes when Pi adds a reference marker to the text. Recall can drop native input
queued by an extension during an input hook. Missing queue notifications can also leave stale tracking until a
later reconciliation. The [steering follow-up](../../../TODO.md#session-runtime-steering-follow-up) records these
existing bugs and links the user-facing requirement.

## Cancellation and storage

Cancellation marks Plan review state, suppresses background completions, then handles the active managed operation,
interactions, and compaction. The runtime clears tracked input and settles the Agent transition before asking the
Agent controls to stop the stream. A pending Plan or Code Review alone can be canceled without stopping its
recovery turn. The Agent controls attempt the root abort only while streaming, clear the root queue even while
idle, then attempt to abort each registered transient Agent. A synchronous failure in one attempt leaves later
attempts in place. Runtime publishes the cancellation event after cleanup and classifies the interrupted work.
[Runtime cancellation](../../../packages/session-runtime/runtime/turns.ts)

The managed operation retains its existing writer capability and transcript lifecycle. HostedSession continues to
own live Agent registrations and handoff state. The host controls act on an existing Session or captured target.
[Session persistence](session-persistence.md)

The host entry exposes `AgentTurnTarget` and `ClearedAgentQueue`. `steer(target, input)` accepts a prepared
`TurnInput` with text and optional images and returns the target when it accepts the call, or null when the target
cannot steer. The backend may handle the input through an extension before queueing. `clearOutgoingQueue(root)`
clears the supplied root or its native backend. `abortActive(session)` reports whether the root was streaming or
the host had a transient Agent to abort.
