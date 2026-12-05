# Native Session MCP turns

Native hosts use [`@runwield/session-runtime/mcp/turn`](../../../packages/session-runtime/mcp/turn/host.ts)
to serve eligible RunWield tools for a Claude CLI turn or format tool guidance for a Claude Code or Codex prompt.
Session Runtime owns the aliases, credentials, request handling, transcript messages, and terminal decision.
The caller selects tool definitions from the active Agent's capabilities and owns the external process.
The [native Resources HTTP listener](native-http-server.md) owns the underlying Bun TCP or Unix socket.
The Claude turn uses an ephemeral IPv4 loopback TCP port.

## Host interface

| Operation                                      | Input                                                                                                                                                                                        | Result                                                                                                                                                                                              |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionMcpTurn.openClaude(options)`           | `ClaudeMcpTurnOptions` supplies the admitted tools and Session context.                                                                                                                      | A `Promise<ClaudeMcpTurn>` with the Claude launch configuration, accepted terminal state, and a close operation. Empty tool lists or aliases and duplicate aliases fail before a listener opens.    |
| `sessionMcpTurn.promptAppendix(options)`       | `McpTurnPromptOptions` supplies `host` as `"Claude Code"` or `"Codex"`. Optional `bridgedTools` contain the names served this turn. Optional `declaredTools` narrow the native tool mapping. | A string containing host-specific native tool guidance, advertised MCP names, and lifecycle guidance where applicable. Attached role instructions pass the declared tools and omit the bridge list. |
| `sessionMcpTurn.claudeIdleTimeout(inherited?)` | An optional string from `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`.                                                                                                                                 | A string containing the 24-hour floor in milliseconds or the integer part of a longer finite value.                                                                                                 |
| `sessionMcpTurn.isClaudeToolName(name, turn)`  | A tool name from Claude output and the `ClaudeMcpTurn`, or `null` when no listener opened.                                                                                                   | Identifies exact names admitted for the active turn, including Claude's RunWield-qualified forms and qualified Pi names that were explicitly admitted. Other names retain native observations.      |

`ClaudeMcpTurnOptions` requires a read-only array of Pi `ToolDefinition` values, the execution `cwd`,
the Pi `sessionManager`, and `assistantBase` with the selected model's API, provider, and model ID.
Optional `signal` cancels the turn. Optional `hostedSession` receives live tool events.
The optional `onMessage(message)` observes a `ClaudeMcpTurnMessage`, either a canonical assistant
tool call or a canonical tool result, after Session append. `beforeRuntimeToolEvent()` flushes pending
display deltas. `readPendingSteering()` returns any user messages awaiting delivery.
`onTerminalAccepted()` tells the host to stop its process. `onUnexpectedDisconnect()` tells the host
when the listener settles before the owner calls close.

`ClaudeMcpTurn.config` is a `ClaudeMcpTurnConfig` whose `mcpServers.runwield` has `type: "http"`,
the loopback `url`, `headers.Authorization` with the per-turn Bearer credential, and a 24-hour
`timeout` in milliseconds. The Claude adapter writes this launch data to an owner-only additive
configuration file and removes it at turn settlement. If an exclusively created launch file fails to write
or close, the adapter closes and removes the partial file. `allowedToolNames` contains each exact MCP alias
followed by its `mcp__runwield__` form, for Claude's tool allowlist. `acceptedTerminal` reports whether a lifecycle tool
returned a terminating result. `close()` returns a promise that settles after teardown. Repeated calls
await the same teardown.

## Tool calls and shutdown

1. The bridge requires the per-turn Bearer credential on every request. It permits an absent Origin
   or the exact loopback Origin. It limits HTTP bodies to 1 MiB and tool arguments to 256 KiB,
   4,096 values, and 16 container levels before invoking Pi validation or recording a call.
2. The bridge advertises only the supplied definitions, with their input and optional output schemas.
   The lifecycle names `plan_written`, `task_completed`, `review_complete` and `triage_report`
   are prefixed with `runwield_`. `pair_checkpoint` and capabilities keep their existing names.
   The prompt uses the same aliases. MCP configuration and admission for tools from other servers
   remain in the [Session MCP admission interface](session-mcp-admission.md).
3. Calls run in arrival order. Request and turn cancellation can stop a queued or running call.
   The bridge runs the same tool definition and records the canonical internal name in the Session.
   Results carry the fixed `claude-cli-mcp` provenance. Hosted Sessions receive tool start, progress,
   and end events. Text, image, and structured results use the existing MCP response fields.
4. Pending user steering gates lifecycle calls. A lifecycle result with `terminate: true` closes the
   gate and signals the host. Later lifecycle calls record a rejection without advancing workflow
   state. Capabilities remain callable while the listener is alive. Assistant prose has no effect
   on the gate.
5. On settlement, the host removes the temporary launch files and closes the bridge. Closing
   releases the MCP transport, listener, and active connections. The Workspace browser and Session
   wire and worker entries stay independent of the native MCP turn code.
