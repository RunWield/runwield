# Native Session composition

Session Runtime builds native Pi and Claude CLI Sessions. It selects the backend and effective tools, installs and
reuses interactive roots, and dispatches root turns. It preserves the same transcript, request attempt, steering,
execution recording and event paths for each backend. In-memory prompts and isolated turns use the same construction.

## Native host interface

Import from `@runwield/session-runtime/host/native-session`.

| Operation | Contract and callers |
| --- | --- |
| `buildAgentSession(options)` | Builds a Pi Session and returns model, tools, and prompt state without sending a request. Used by native probes, the in-memory Guide, and non-interactive prompt execution. |
| `buildExecutionSession(options)` | Admits the chosen backend and returns the backend plus the configuration it will run. Root installation and disposable turns share this path. |
| `composeClaudeCliBridgedTools(options)` | Resolves the tool bindings available through a Claude CLI MCP bridge for this invocation. Used during Claude CLI admission and exercised by the tool composition tests. |
| `ensureRootAgentSession(options)` | Installs the prepared root and its observers in the supplied Hosted Session. Agent switching uses it after settling an outgoing turn. |
| `markRootAgentSwitch(hostedSession, state)` and `shouldReuseExistingRootSession(options, rootAgentName)` | Record the pending switch log and determine whether the active root still matches the effective configuration. Used by Agent switching. |
| `runRootTurn(options)` | Dispatches a request against the installed root. Active Agent switching, the workflow turn helpers and SSH qualification use this operation. |
| `runNonInteractiveAgentPrompt(options)` | Runs one disposable Pi prompt without creating a Hosted Session. Native prompt and provider tests exercise this path. |

The interactive CLI registers the root through its [Agent switching](../../../packages/session-runtime/active-agent.ts)
handler and invokes it from the [root workflow turn](../../../packages/session-runtime/root-workflow-turn.ts) and
[workflow orchestrator](../../../packages/session-runtime/interactive-routing.ts). Managed and remote entry points continue to
route through the same Hosted Session and its verified SSH save bridge.

`@runwield/session-runtime/host/native-agent-turns` exposes `runIsolatedAgentSession(options)` to background tasks,
native validation, role invocations and Work Record recording. `generateInMemoryGuide(prompt, options)` is also
exposed through `@runwield/session-runtime/services` for Guided Review. Both load composition on invocation. The
Attached commands use the same CLI registry and defer interactive command implementations. Role prompts use the
skill catalog and tool mapping directly. Attached MCP startup and workflow operations before opening a browser
review load neither native Session composition nor the Pi Agent SDK. Opening a browser review loads Workspace;
the delivery test checks that the full route starts zero Core model turns.

## Tool bindings

The [Tools registry](../../../packages/tools/registry.ts) supplies declarations and pure validation. Session Runtime's
native bindings execute eligible tools. The host binds Pi and Claude CLI tools with the existing role, backend,
custom tool, Bash policy, and model capability rules. Direct native callers such as the bounded SSH model session use
the declared `/host/native-tools/see-image` entry. `/host/native-images` exposes the existing image wrapper for
the compiled package smoke check. Image settings and Codex executable discovery have their own native host entries.

The multi-file editor calls `@runwield/plans/agent-files` for canonical target resolution, guarded Plan file
operations and transactional Plan document saves. The existing Plan-safe adapter and Plan qualification tests use
the same operations. Artifact registration uses Plans' Session artifact store. Work Record read and search use
Plans' Work Record index. `@runwield/plans/work-record-result-format` formats the returned records for native
tools, Attached Work Record reads and the CLI without loading native Session code.

[Native composition](../../../packages/session-runtime/native-session.ts) ·
[Native tool bindings](../../../packages/session-runtime/native-tools) ·
[Plan file operations](../../../packages/plans/agent-files.ts) ·
[Attached delivery privacy](../../../apps/cli/cmd/attached/delivery-privacy.test.ts)
