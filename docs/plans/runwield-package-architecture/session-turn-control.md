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

## Active Agent handler

In-process hosts use `AgentHandler` and `AgentTurnResult` from `@runwield/session-runtime/host`.

```ts
type AgentHandler = (
    userRequest: string,
    images: ImageAttachment[],
    sessionManager: SessionManager,
    signal?: AbortSignal,
) => Promise<AgentTurnResult>;

interface AgentTurnResult {
    kind: "complete";
    validationResult?: WorkflowValidationResult;
    executionToStart?: RuntimeExecutePlanOptions;
}
```

Agent activation installs the handler for the selected root Agent. HostedSession stores one active handler and
returns it from `getActiveOnMessage()`. Passing `null` to `setActiveOnMessage()` clears it. The runtime calls the
handler with the prepared model request, persisted attachments where applicable, the current root Pi
`SessionManager`, and the prompt's cancellation signal or managed operation's signal if available. If the turn
rejects, Runtime follows its existing error and cancellation paths and settles the turn.
[Host interface](../../../packages/session-runtime/host.ts) · [Activation](../../../src/shared/session/agent-switching.ts) ·
[Runtime turns](../../../packages/session-runtime/runtime/turns.ts)

A result with only `kind: "complete"` ends the turn. With `executionToStart`, the managed prompt releases its
planning writer before starting the approved execution. Those execution options can carry the Plan name and content,
package selection, triage fields, transcript manager, Router and user request text, review feedback and image data,
approval evidence and image segment ID, expected Session generation, and segment handoff or resume flags.
`validationResult` carries the [Workflow validation outcome](workflow-validation.md#validation-result). Runtime
continues a pending Semantic Repair or an Epic when the enclosing prompt can do so. Runtime handles these results
within the turn and reports the ordinary prompt result, including a replacement Session ID when an Epic opens one.
[Execution inputs](../../../packages/session-runtime/runtime/workflow-options.ts) · [Managed prompt](../../../packages/session-runtime/runtime/turns.ts)

The native handler implementation still lives in the application. It checks the root identity, runs the Agent,
and dispatches follow-up Workflow actions from accepted tool outcomes. Runtime owns the handler slot and invocation.
Workflow owns the validation outcome and Epic decision.
[Native handler](../../../src/shared/session/agent-handler.ts)

## Installed root Agent state

`HostedSession` owns one installed root binding. The host builds and registers the backend, then records Agent
selection in the existing transcript format. Before invoking the backend for a turn, the host reads the installed
turn configuration, validates required tools, handles steering, and tracks request attempts.
[Backend composition](../../../src/shared/session/session.ts)

| Caller           | Interface                                                                                                        | Behavior                                                                                                                                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host             | `setRootAgentSession(session, capability?, registration?)`, `getRootAgentSession()`, writable `rootAgentSession` | All share one binding, initially `null`. The registration method checks the writer capability when binding a managed root. Assigning a different handle through the property binds that handle alone. Reassigning the same handle without a new registration preserves its state. |
| Host             | `setRootAgentName(name, capability?)`, `getRootAgentName()`                                                      | Store and read the configured root name. For a managed Session, setting a name requires the writer capability.                                                                                                                                                                    |
| Host             | `RootAgentRegistration`                                                                                          | Combines rebuild options and turn configuration with the Agent name and display name, optional model reference, MCP tool names, live message reader, observer cleanup callback, and steering target.                                                                              |
| Agent switching  | `rootAgentState.readSelection()`                                                                                 | Returns the installed Agent name, model reference, and working directory, or `null` without a registration.                                                                                                                                                                       |
| Reload           | `rootAgentState.readRebuildOptions()`                                                                            | Returns the working directory, optional subagent definition, custom tools, selected tool names, and project state context defined by `RootAgentRebuildOptions`. Filters MCP tools by name so reload can discover the current catalog. Returns `{}` without a registration.        |
| Context report   | `rootAgentState.readContextProjection()`                                                                         | Returns the prompt projection, live message token estimate, Agent name, and display name, or `null` without a projection.                                                                                                                                                         |
| Session snapshot | `rootAgentState.readStaticContextTokens()`                                                                       | Reads stored static tokens without loading conversation messages. Returns `null` without a projection.                                                                                                                                                                            |
| Root turn        | `rootAgentState.readTurnConfiguration(session)`                                                                  | Returns working directory, selected tool names, and optional projection as `RootAgentTurnConfiguration` for the currently registered handle, or `null` otherwise.                                                                                                                 |
| Token estimate   | `codingAgent.estimateMessageTokens(messages)`                                                                    | Sums the Pi SDK's token estimates for a read-only message array.                                                                                                                                                                                                                  |

[Host entry](../../../packages/session-runtime/host.ts) · [Hosted Session methods](../../../packages/session-runtime/hosted-session.ts) ·
[Registration and read types](../../../packages/session-runtime/root-agent.ts) · [Pi adapter](../../../packages/pi-ai/coding-agent.ts) ·
[Reload](../../../packages/session-runtime/runtime/agent-settings.ts) · [Context reads](../../../packages/session-runtime/runtime/reads.ts)

The binding stays installed until its replacement is ready. Replacement clears the old registration and steering
target and runs the registration's cleanup callback. For a native Pi root, the callback unsubscribes the RunWield
Session event and metrics observers. In-flight work keeps its original backend. Closing the Session, including a
TUI `/new` replacement, or dehydrating a managed Session detaches and disposes the backend installed at that point.
[Hosted Session lifecycle](../../../packages/session-runtime/hosted-session.ts) · [Root installation](../../../src/shared/session/session.ts)

## Native Agent turns

Native callers use `runIsolatedAgentSession` through `@runwield/session-runtime/host/native-agent-turns` with
the owning `HostedSession`. Session Runtime registers a foreground invocation as a transient Agent, attaches its observers, binds the
request attempt and recording, dispatches the selected Pi or Claude CLI backend, and releases the Agent and
observers on settlement. Background invocations use the same execution path without taking foreground
ownership. The package's native Pi prompt runner also serves the installed root. It prepares images and
late handoff steering, checks prompt capacity, and settles the request guard and event subscription.

The native turn entry loads the application builders when an isolated invocation or an in-memory Guide needs
a backend. Those builders still select the backend and bind eligible application tools. The Guide keeps its
existing entry through `@runwield/session-runtime/services`. The boundary check permits one deferred import of
the application Session builders, restricts the turn entry to declared imports, re-exports, functions, and types,
and checks the remaining dependency graph for access to application code. The boundary check also follows every
runtime dependency of the native Epic gate and omits that one edge until Session Runtime owns the builders.
A cold subprocess test checks that loading the host entry alone leaves the application builders unloaded. The
root's installation and Workflow handler stay in the application.
[Native turn entry](../../../packages/session-runtime/native-agent-turns.ts) ·
[Pi prompt runner](../../../packages/session-runtime/native-pi-prompt.ts) ·
[Application builders](../../../src/shared/session/session.ts)

## Native Pi Session events

Native hosts call `nativePiSessionEvents.attach(options: AttachNativePiSessionEventsOptions): NativePiSessionEventSubscription`
from `@runwield/session-runtime/host/native-session-events`. Attach once to each native Pi `AgentSession`.
Root replacement detaches the previous subscription. An isolated invocation detaches its subscription before
disposing its backend. This entry point is separate from the durable worker's Session Runtime entry.
[Native host entry](../../../packages/session-runtime/native-session-events.ts) · [Native host composition](../../../src/shared/session/session.ts)

```ts
interface AttachNativePiSessionEventsOptions {
    session: AgentSession;
    agent: Pick<AgentDefinition, "name" | "displayName">;
    debugLogPath?: string;
    hostedSession?: HostedSession;
}

interface NativePiSessionEventSubscription {
    resetTurn(signal?: AbortSignal): void;
    drainInvokedToolNames(): string[];
    endTurn(): void;
    unsubscribe(): void;
}
```

| Operation | Behavior |
| --- | --- |
| `attach` | Observe Pi turns, assistant messages and thinking, usage, tools, provider retries, and automatic compaction. When a `HostedSession` is supplied, publish semantic event drafts to it and record the existing v1 tool observations for its project. Isolated background invocations omit the host for this subscriber. The observer still tracks invoked tools and can log to the debug path. |
| `resetTurn` | Clear the invoked tool list and associate the current prompt's cancellation signal. A prompt can include several Pi turns. |
| `drainInvokedToolNames` | Return and clear the ordered names, including repeated calls, for the native invocation log. |
| `endTurn` | Close an open thinking stream if Pi leaves one pending on settlement and release the prompt's cancellation signal. The host calls this on success, cancellation, and failure. |
| `unsubscribe` | Remove the Pi listener and clear its pending correlation state. |

The observer adds an initial turn ID for events before Pi starts its first turn. Each Pi turn begins its own
message ID sequences and ends with the same turn ID. Assistant and thinking deltas stay grouped by message ID.
Tool events preserve the call ID and optional parent call ID, share the same tool identity from start through
completion, normalize output and details, and report elapsed time when the call start was seen. `plan_written`
closes pending thinking before publishing attention for Plan review. `user_interview` also publishes attention.

The subscriber publishes safe provider notices while retaining the diagnostic on a terminal error. Aborted
prompts suppress provider error and retry notices. A subsequent root prompt gets its own cancellation signal.
Automatic compaction publishes start and outcome notices. The manual compaction command owns its messages.
Session Runtime installs the hosted sink and handles validation and fanout to clients.
[Event contract](../../../packages/session-runtime/events.ts) · [Publication](../../../packages/session-runtime/event-publication.ts) ·
[Execution recording](session-execution-recording.md#pi-and-auxiliary-calls) · [Observer tests](../../../packages/session-runtime/native-session-events.test.ts)

Native Session setup, activation, and invocation share `appendDebugLog(path, text)` and `shouldWriteDebugLog(path)`
from `@runwield/session-runtime/host/debug-log`. The writer appends newline-terminated entries when a path is
configured and tolerates filesystem errors. The enabled check also honors `DEBUG=1`. Stream details are written
only when a path is supplied.
[Debug log helpers](../../../packages/session-runtime/session-debug-log.ts)

## Native Pi request guards

Native hosts use `nativePiRequestGuards` from `@runwield/session-runtime/host/native-request-guards` when
they build a Pi `AgentSession` or run a request through it. Session Runtime owns these guards because they
observe Pi turn and tool events, write request evidence into Pi's active transcript branch, and preserve Pi's
tool-call hook. The host still selects the backend and binds the request identity. [Native host entry](../../../packages/session-runtime/native-request-guards.ts) ·
[Request attempt identity](session-request-attempts-and-pair-checkpoints.md#request-attempts)

```ts
const nativePiRequestGuards: {
    attachRunawayLoopGuard(options: RunawayLoopGuardOptions): RunawayLoopGuard;
    preserveToolCallHook(session: AgentSession): void;
};

interface RunawayLoopGuardOptions {
    session: AgentSession;
    requestId: string;
    hostedSession?: HostedSession;
}

interface RunawayLoopGuard {
    dispose(): void;
    throwIfStopped(): void;
}

class RunawayLoopGuardStoppedError extends Error {
    constructor(reason: string);
}
```

- `attachRunawayLoopGuard` subscribes to model turns and completed tool calls. On the first stop, it records
  the reason, publishes a warning when the host supplied a `HostedSession`, and asks Pi to abort. Hosts call
  `throwIfStopped()` before dispatch and after Pi settles. It throws the exported
  `RunawayLoopGuardStoppedError` for a stop recorded on this run or restored when the guard attached.
  `dispose()` removes both event subscriptions when the request settles.
- `preserveToolCallHook` wraps the installed SDK hook once per Pi session, forwarding its receiver, arguments,
  and outcome. Pi finishes the tool group before delivering queued steering. The existing hook can still block
  individual calls. Pi controls when steering enters the next model turn. Claude CLI uses its separate live
  steering and recall behavior. Pi Durable also runs through its own dispatch path.

The guard restores counters, recent tool fingerprints, and a prior stop from records for the same request ID
on the active transcript branch. Provider retries through the same Pi request count toward the same budget.
An independent request starts with its own history. The guard writes turn counts, fingerprints derived from
tool name, arguments, result, and error status, and a stop reason with its time. Tool arguments and results
stay in their ordinary transcript records. Committed replay emits a warning for a stop and keeps the guard
counters and fingerprints out of the event stream. [Guard implementation](../../../packages/session-runtime/native-request-guards/runaway-loop-guard.ts) ·
[Committed replay](../../../packages/session-runtime/session-transcript-projection.ts) ·
[Native Pi fixtures](../../../packages/session-runtime/native-request-guards.test.ts)

## Native prompt compaction

In-process hosts use `nativePiPromptCompaction` from `@runwield/session-runtime/host/native-prompt-compaction`.
The host chooses the backend and prepares text, images, and steering. Session Runtime checks capacity and preserves
transcript records across Pi automatic compaction. Pi generates and persists the summary and runs its extension,
retry, and queue handling. [Native host entry](../../../packages/session-runtime/native-prompt-compaction.ts) ·
[Pi compaction reference](https://docs.pi.dev/latest/compaction) ·
[Native Session recording](session-execution-recording.md#pi-and-auxiliary-calls)

| Stage | Operation | Input and result |
| --- | --- | --- |
| Pi Session construction | `install(options: InstallNativePromptCompactionOptions): void` | Supply the Pi `AgentSession`, Agent name, and optional `HostedSession`. Installs the checks once for the Pi Session. Skips the compaction check for an assistant response containing `task_completed`. For Engineers, first allows Pi's configured and overflow checks, then applies the 60% or 120,000-token threshold. After any successful compaction, the Engineer check re-arms below the early threshold or after new context grows by 5% of the window, capped at 8,000 tokens. After successful automatic compaction, an attached host re-records the Pair report and resolution, the active workflow snapshot, and any started request attempt. |
| Pi prompt admission | `preparePrompt(options: PrepareNativePromptContextOptions): Promise<void>` | Supply the Pi `AgentSession`, Agent name, and prepared text and images. Includes the incoming prompt in the estimate and awaits eligible threshold compaction before the host dispatches. Uses Pi's usage when available and estimates from the saved projection and active instructions when usage is unavailable. The host still rechecks cancellation and late steering before dispatch. |
| Temporary Pi turn admission | `requirePromptFit(options: RequireNativePromptFitOptions): void` | Supply the Pi `AgentSession`, prepared text and images, and selected model. Throws capacity guidance when the estimate exceeds the model window. |
| Temporary native turn capacity | `requireContextCapacity(options: RequireContextCapacityOptions): void` | Supply the selected model and the backend's estimated input token count. Throws the same capacity guidance when the estimate exceeds the model window. Claude CLI calls this after its image admission check and before launching the subprocess. It estimates the instructions file, including the bridged-tool appendix, and the serialized initial conversation, including messages saved before a Pi compaction. The estimate covers the input RunWield supplies to Claude CLI. |

The pinned Pi SDK exposes manual compaction publicly. Native Session Runtime confines access to its private
automatic check and runner to this policy, preserving Pi's threshold and overflow reasons. Execution recording
continues to observe those events and the saved entries. The manual `/compact` path uses the existing recorder.
[Pair and request recovery](session-request-attempts-and-pair-checkpoints.md) ·
[Pi host compaction tests](../../../src/shared/session/session-engineer-compaction.test.ts) ·
[Pair transcript reload tests](../../../src/tools/__tests__/pair-checkpoint.test.ts) ·
[Claude CLI capacity tests](../../../src/shared/session/claude-cli-execution.test.ts)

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
