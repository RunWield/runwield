# Native Claude CLI execution

Native root and isolated Sessions open the Claude CLI backend through
[`@runwield/session-runtime/host/claude-cli`](../../../packages/session-runtime/claude-cli/host.ts).
The application resolves the Agent, model, system prompt, and eligible tool definitions. It opens the backend
after selecting a Claude CLI model. Pi Sessions continue through their own construction path. Native TUI and
validation code use the same `ClaudeCliBackendError` class without loading the subprocess implementation.

## Host contract

| Entry | Responsibility |
| --- | --- |
| `openClaudeCliExecutionSession(options)` | Bind the selected model, Project directory, Agent labels, final system prompt, Session manager, optional hosted Session, and admitted tools. Read current messages and return a live Session. The process starts when the host submits a turn. |
| `ClaudeCliExecutionSession.runTurn(options)` | Accept the request and its cancellation, context-fit, and metrics attribution. Return the Session messages after settlement. Images remain unsupported. |
| `getMessages()`, `sessionManager`, `model`, `id`, and `isStreaming` | Supply message and live-state reads for the native host, while the Session manager remains the transcript authority. |
| `steer()`, `followUp()`, `getSteeringMessages()`, and `subscribe()` | Deliver text before or during subprocess startup, preserve queue order, and publish pending queue updates. Follow-ups use the same live input path. |
| `removeSteeringMessage()` and `clearQueue()` | Recall an individual pending message when Claude permits it, or clear the queue before the process takes ownership of delivery. |
| `abort()` and `dispose()` | Request cancellation of the active turn. The turn settles the child and cleans up its temporary resources. |
| `ClaudeCliBackendError` | Expose the stable failure kind, exit code when available, and sanitized message to native error consumers. |

## Execution and persistence

Session Runtime invokes the user's `claude` on `PATH` in print mode with streaming JSON input and output,
partial events, and Claude session persistence disabled. It reconstructs input from the authoritative RunWield
branch, including expanded named invocations and previous tool results. It records the new user request,
backend metadata, and final assistant message in the Session manager. Temporary isolated turns can preserve the
root model marker. A context-fit request checks the assembled prompt and replay before launching the executable.

[The native Session MCP turn](session-mcp-turn.md) owns bridge trust, tool exports, and lifecycle acceptance.
Claude execution uses the bridge's configuration, workflow aliases, and tool timeout alongside Claude's native
project tools. It writes the system prompt and optional bridge attachment to owner-only temporary files and removes them when the turn settles.
Application capability composition stays with the native host. Claude Code Connect uses the shared MCP prompt mapping
through its own attached host path.

The backend keeps stdout text and thinking deltas ordered around tool events, sends steering with stable message
IDs, and waits for pending steering acknowledgments while stdout stays open. If Claude closes stdout after a
result, Session Runtime closes any remaining input and preserves unacknowledged steering for the next turn.
It waits for the child's exit within the stream settlement window, including when stdin has already closed. Cancellation during startup or after
launch produces one canceled outcome. An already canceled request skips prompt validation.
Session Runtime reads both output pipes while writing the initial request. It publishes transcript effects after
the input is accepted. When a pipe closes early, the backend gives Claude a bounded chance to exit and report its code. A child that
closes stdout without finishing and stays alive produces a stream failure. A naturally exited child can report
exit code zero even if its turn failed to supply a result. The parser validates result text and reads authentication
diagnostics from structured failure fields, including stdout captured after an input pipe breaks. A structured
authentication diagnostic from Claude’s structured output or stderr remains a failure when Claude exits zero
without a terminal result. The backend recognizes the SDK assistant error code, terminal SDK error details, and
the Anthropic API's `authentication_error` envelope from diagnostic channels. It also recognizes Claude's SDK
cloud credential error code and explicit CLI diagnostics such as an expired Anthropic profile login. Credential expiry is an authentication failure. A tool deadline is an
execution failure. Ordinary assistant and user text remains conversation content. [Anthropic API errors](https://platform.claude.com/docs/en/api/errors)
Claude usage, native tool observations, and bridge calls reach the [execution recorder](session-execution-recording.md)
with their existing correlation keys. Per-result cost deltas and overlapping model alternatives keep their existing
accounting.

On Linux and macOS, [Resources](../../../packages/resources/foreground-process.ts) keeps its own leader in the
foreground process group until cleanup and preserves the direct command's exit code. On Linux the leader signals
its own group. On macOS a detached cleanup process uses the OS-provided Bash to stop forks and terminate the
group while the supervisor holds its identity. The cleanup process stays available after Bun exits, closes pipes that descendants still
hold, and removes the private files used to hand off the exit code. Windows uses its existing subprocess
termination path. Session Runtime
waits for this settlement before releasing the turn's resources and returning to idle.

## Dependency boundary

Session Runtime keeps command and process setup, stream parsing, conversation replay, and status redaction private.
The export loads the implementation when the opener runs. The package boundary check keeps Claude code out of
Workspace browser and SSH save graphs and follows its runtime dependencies for application imports.

[Native host composition](../../../packages/session-runtime/native-session.ts) ·
[Backend tests](../../../test-support/integration/session/backends/claude-cli/claude-cli-backend.test.ts) ·
[Root and isolated Session journeys](../../../test-support/integration/session/claude-cli-execution.test.ts) ·
[Private protocol tests](../../../packages/session-runtime/claude-cli/stream-parser.test.ts)
