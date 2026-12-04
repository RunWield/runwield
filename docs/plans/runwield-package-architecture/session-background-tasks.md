# Session Runtime background tasks

Session Runtime owns the live task registry, shell and isolated Agent execution, task logs, and completion delivery.
The [Core background task requirements](../../prd/runwield-core-prd.md#background-tasks) define what users can expect.
The registry belongs to the Hosted Session in its current process. Workspace can retain and reuse that owner across
browser connections. Opening saved history in another process restores recorded results through transcript replay.
A new process starts with an empty task registry.

## Typed entry points

Tools binds `background_task` and `delegate_agent` to `HostedSession.backgroundTasks` through
[`@runwield/session-runtime/host`](../../../packages/session-runtime/host.ts). The
[`@runwield/session-runtime/background-tasks` entry](../../../packages/session-runtime/background-task-api.ts)
exports the task and delegation types and the native remote log lifecycle functions.

| Contract                                                                                                                                                                  | Inputs and result                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BackgroundTaskStatus`                                                                                                                                                    | Carries `task_id`, `kind` (`shell` or `delegate`), `state` (`running`, `completed`, `failed`, `cancelled`, or `timed_out`), `log_path`, `err_log_path`, `byte_count`, and `line_count`. A settled task can also carry `exit_code` (number or null), `error`, and `output`.                             |
| `startShell(options: BackgroundShellOptions): BackgroundTaskStatus`                                                                                                       | Takes `command`, `cwd`, and optional `timeoutMs`. Returns the reserved task immediately. The caller checks shell authority and the effective command allowlist.                                                                                                                                        |
| `startDelegate(options: BackgroundDelegateOptions): BackgroundTaskStatus`                                                                                                 | Takes the prepared read-only Agent request and returns the reserved task immediately. The binding resolves the role and authority via the Agents registry and rejects background write delegation. The task owner supplies the owning Session, cancellation signal, background mode, and task ID.      |
| `status(taskId): BackgroundTaskStatus`                                                                                                                                    | Reads a snapshot from the current owner. An unknown or foreign ID fails.                                                                                                                                                                                                                               |
| `cancel(taskId): Promise<BackgroundTaskStatus>`, `wait(taskId): Promise<BackgroundTaskStatus>`                                                                            | Cancel requests termination of running work. Both wait for settlement and return the final snapshot. Both reject unknown or foreign IDs.                                                                                                                                                               |
| `activeCount`, `runningTasks(): BackgroundTaskStatus[]`                                                                                                                   | Expose the number and snapshots of running tasks. `SessionRuntime.getSessionBackgroundTaskState(sessionId)` exposes `{ active, pending }` to clients and returns null for an absent owner.                                                                                                             |
| `setCompletionHandler(handler)`, `pendingCompletions(): BackgroundTaskStatus[]`, `isPending(taskId): boolean`, `canDeliver(taskId): boolean`, `acknowledge(taskId): void` | Runtime registers a `(status: BackgroundTaskStatus) => void` listener, or removes it with null. Registering a listener prompts it for pending results. Runtime drains the pending snapshots and acknowledges consumption. The delivery check also rejects work suppressed after an earlier acceptance. |
| `cancelAllAndSuppress(): Promise<void>`, `resumeDelivery(): void`                                                                                                         | Suppression clears pending delivery and awaits active work. Resumption enables delivery for fresh tasks. Earlier records remain queryable within their owner and remain suppressed.                                                                                                                    |
| `remoteBackgroundTaskLogDirectory(): string \| undefined`, `disposeRemoteBackgroundTaskLogs(): void`                                                                      | The remote host obtains the process's transient directory lazily. Local callers receive undefined. Remote shutdown disposes the directory after Session shutdown, with a process-exit fallback.                                                                                                        |

`DelegatedAgentSessionOptions` carries `hostedSession`, `agentName`, `userRequest`, `cwd`, `toolNames`,
`subAgentDefinition` (a delegated definition ID and delegated role from the Agents registry), `includeEditFallback`,
and `projectStateContext`. It also accepts `inheritedBashAllowedCommands?`, `modelOverride?`,
`thinkingLevelOverride?`, `parentToolCallId?`, `parentExecutionId?`, `signal?`, `background?`, and
`taskId?`. `BackgroundDelegateOptions` omits the four fields the owner supplies.
`RunDelegatedAgentSession` takes the full options and resolves to the Agent message sequence.
The [transcript entry](../../../packages/session-runtime/transcript.ts) provides
`extractAssistantOutput(messages: readonly AgentOutputMessage[]): string | null` for native Agent messages and
legacy assistant and tool-result records. It reads the last usable assistant text and falls back to a
`task_completed` message when the transcript has no usable assistant text.
[Typed delegation](../../../packages/session-runtime/delegated-agent.ts) ·
[Task registry](../../../packages/session-runtime/background-tasks.ts) ·
[Tool bindings](../../../src/tools/background-task.ts) · [Delegation binding](../../../src/tools/delegate-agent.ts)

## Execution, logs, and result delivery

Each Hosted Session reserves a maximum of five active tasks before asynchronous setup. Up to three delegated
readers share the lease with foreground read delegation. Failed lease acquisition releases the reserved task
slot. Running tasks settle after their streams and logs close. The delegate releases its lease before
publishing settlement. Cancellation aborts the owned shell process tree or isolated Agent turn. Native Agent
construction and turn execution still run through the Session's temporary
[isolated Agent bridge](../../../packages/session-runtime/runtime/isolated-agent.ts) to
[the native Session host](../../../src/shared/session/session.ts). This is the remaining direct repository source
edge from the extracted task execution path.

Local logs use `~/.wld/sessions/<project>/<session>/<task>.out.log` and `.err.log`. The project component is
`local` for an unmanaged Session. Managed Sessions use their stable Session ID. Remote Sessions use a private
temporary root outside the remote account's `~/.wld`. Remote Workflow validation diagnostics share the same
connection-owned root. Log files keep the raw bytes. Status counts stored bytes and lines across stdout and
stderr, including an unterminated final line in either stream. Up to 8,192 bytes of UTF-8 output are shown inline
with terminal controls removed. Larger results include the log paths and counts.
[Remote log lifecycle](../../../packages/session-runtime/background-task-logs.ts)

Runtime emits `background_task_settled` with the task ID and state. During a turn it steers the root Agent and
acknowledges delivery when the input leaves the steering queue and appears in the transcript. Pending results
can start a managed `background_task_result` turn once the owner is ready. The generated request records the
task ID and origin for replay. Runtime checks for suppression during writer alignment and before the turn
reaches the model. Ordinary turn completion, view closure, and root dehydrate preserve the running task owner.
Explicit Stop, accepted Task Completion, and host shutdown suppress late delivery. Task Completion clears its
queued task steering and awaits cancellation before recording acceptance.
[Runtime delivery](../../../packages/session-runtime/runtime/turns.ts) ·
[Workspace owner retention](../../../src/ui/workspace/server/session-continuation.ts) ·
[SSH cleanup](../../../src/shared/remote/entry.ts)
