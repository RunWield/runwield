# ACP Implementation Details and Gaps

The reusable [ACP package](../packages/acp/index.ts) owns the protocol bindings. The [CLI adapter](../apps/cli/cmd/acp/index.ts)
runs the local server on stdin and stdout. Session behavior below reflects the current implementation. The September
2026 audit records its original evidence and limits; this update does not claim a new full conformance audit.

## Current compatibility — 2026-10-06

The owner confirmed working ACP integration with JetBrains AI Chat and the Air plugin, and end-to-end OpenAB workflows
through Discord and its other supported chat platforms. Other ACP-compatible clients are expected to work as well.

This owner confirmation covers the original integration journeys. It does not establish that those clients expose live
target selection or keep the execution process alive on restart. Current requirements live in the
[ACP PRD](prd/runwield-acp-protocol-prd.md).

## Why OpenAB was the reference client

RunWield chose [OpenAB](https://github.com/openabdev/openab) to exercise a complete personal workflow
over chat. One ACP integration could reach several channels while RunWield kept planning, execution,
and verification consistent with the TUI. Building a separate gateway or a native Telegram transport
could wait until a channel needed something an existing client could not provide. The
[shared runtime decision](adr/010-session-runtime-sibling-adapters-and-acp.md) explains why ordinary
clients should work without depending on a particular chat bridge.

The original Telegram trial covered one authorized operator. It tested whether a chat could carry
progress and questions while Plannotator handled review. Keeping approval in the browser let the
operator use existing Shared Plan permissions without linking a Telegram account to RunWield.
The trial called for authenticated webhook delivery and an explicit list of allowed operators.

**What counted as evidence.** For a gap that needed a generic OpenAB change, the original plan accepted
a passing test against a documented, reviewed commit with an open upstream pull request. That let the
team evaluate compatibility without waiting for a merge or maintaining a private fork. In particular,
[interviews gained a chat fallback](work-records/2026-09-24-conversational-pair-checkpoints-and-acp-interview-chat-fallback.md)
that required no OpenAB change. The original trial asked the operator to finish a verified change,
answer a structured question, and return a browser decision to the waiting Session. It also covered
restart between turns, cancellation, and preserving interrupted work. The audit records the evidence
for each capability separately.

**Permission boundary.** The initial review flagged that OpenAB could automatically grant a tool
permission. RunWield does not send ACP `session/request_permission` requests. The reference workflow
uses questions and browser decisions instead. Before relying on client permission requests, verify
that the operator has to grant access explicitly and unanswered requests grant nothing.

The broader [ACP v1 conformance target](prd/runwield-acp-protocol-prd.md#advertised-acp-conformance)
requires independent evidence across clients. The original design references were
[ACP extensibility](https://agentclientprotocol.com/protocol/v1/extensibility) and
[the elicitation proposal](https://agentclientprotocol.com/rfds/elicitation).

## Current Session discovery and reattachment

The CLI advertises `loadSession: true` and `sessionCapabilities.list`, `resume`, `close`, and `delete`. The reusable
server advertises listing only when the caller supplies a saved Session catalog and deletion only when the Runtime
can archive. The `implementedMethods` extension lists the methods available on that connection.

| Client action                                          | Result                                                                                                                                                                                                               |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session/list`                                         | Lists saved history and separate reachable live operations. Optional `cwd` must be absolute. The list has no pagination cursor.                                                                                      |
| `session/load` with a saved ID                         | Opens an independent context and sends replay `session/update` notifications before its response.                                                                                                                    |
| `session/resume` with a saved ID                       | Opens an independent context without replaying saved history.                                                                                                                                                        |
| Load or resume with a live ID                          | Attaches to the selected operation without replay. After the response, the client gets pending questions, new updates, and terminal status. An ended target returns `-32001`; there is no fallback to saved history. |
| `session/new` with `_meta.runwield.persistedSessionId` | Opens another context from saved history without replay and returns a fresh ACP `sessionId`, even on the same connection.                                                                                            |

Saved entries use `_meta.runwield.kind: "saved"` and `persistedSessionId`. Live entries use `kind: "live"` and add
`projectId`, `runtimeSessionId`, `operationId`, and `cwd`. Treat both sorts of `sessionId` as opaque. Saved load and
resume accept stable IDs and legacy Pi aliases. An already-bound wire ID keeps its binding; `session/new` from saved
history is the explicit independent-start request. Keep the returned ACP ID for subsequent requests.

Saved opens support the ordinary stdio MCP setup. For a live target, pass the listed `cwd` and omit transcript-path
and MCP overrides. The binding preserves the existing Agent, settings, and tools. The response reports
`_meta.runwield.settingsReadOnly`, the active Agent and model, thinking level, and available MCP tool metadata.
`configOptions` reports the current values; mutation through that live binding is refused.

On disconnect, the adapter removes the client's subscriptions and question presenters. It does not cancel execution.
An unanswered question can wait until another client presents it. Form request rejection, lost output, or failed link
notification does not answer or cancel the broker's wait. Several clients can attach at once. The selected operation
receives answers, steering, and cancellation. For a live binding, a normal prompt can answer a chat question or steer
when the operation accepts steering. An accepted steering prompt returns `end_turn` with `_meta.runwield.queued: true`
to acknowledge admission; it does not claim the live operation finished. The `_session/steering` extension provides
an explicit `injected` result instead.

When input to `wld acp` closes, the host cancels recurring timers, discards their undelivered wakes, and rejects new
recurring timers. The host then drains finite Background Tasks, including one-shots, and other work before exit. A
secondary observer can disconnect without starting drain. An idle host closes normally. Missed tokens are not replayed. A reconnecting client gets a text status with
`_meta.runwield.type: "live_operation_outcome"` on settlement, not a response to another connection's request ID.
A restart that kills or signals the execution process cannot reconnect to that work. See
[ADR-021](adr/021-detachable-acp-operations.md).

Implementation: [CLI lifecycle and saved catalog](../apps/cli/cmd/acp/server.ts),
[ACP handlers](../packages/acp/server.ts), and [live binding](../packages/acp/live-binding.ts).

## Mid-turn steering extension

RunWield supports `_session/steering`, following
[Claude's ACP adapter](https://github.com/agentclientprotocol/claude-agent-acp/blob/1420994ced20919aad127a8bd0294de022449e35/src/acp-agent.ts#L4295-L4388).
This is an extension, not a standard ACP v1 requirement. `initialize` advertises top-level
`_meta.steering.supported: true`. The method also appears in
`agentCapabilities.sessionCapabilities._meta.runwield.implementedMethods`.

Send the request while `session/prompt` is running; do not serialize it behind that prompt:

```json
{
    "jsonrpc": "2.0",
    "id": "steer-1",
    "method": "_session/steering",
    "params": {
        "sessionId": "<sessionId>",
        "prompt": [{ "type": "text", "text": "Use the existing implementation." }],
        "_meta": { "steering": { "idleBehavior": "promptRequired" } }
    }
}
```

`sessionId` must be a nonblank string and `prompt` a nonempty content array. Content conversion uses the ordinary
prompt path: text, images, and resource links. `_meta` is optional; `idleBehavior` must be absent or `"promptRequired"`.

| Result                                                         | Client action                                                                                   |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `{ "outcome": "injected" }`                                    | Do not queue or resend the input. The Runtime admitted it to the active Agent or Agent Handoff. |
| `{ "outcome": "promptRequired", "reason": "noRunningTurn" }`   | Send the input as `session/prompt`. Steering did not queue or deliver it.                       |
| `{ "outcome": "promptRequired", "reason": "questionPending" }` | Send `session/prompt` to answer the waiting chat question.                                      |

Unlike Claude's default idle behavior, RunWield always requires a normal prompt when idle. It never returns
`startedNewTurn` or starts a detached turn from this method.

`injected` confirms admission, not consumption. When the Agent consumes the steering message, ACP emits a
`user_message_chunk`. The response continues on the original prompt with a new assistant `messageId`; that prompt
settles after the continuation. Clients control whether this becomes a new chat reply. An ambiguous transport failure
is not proof of rejection: do not blindly resend input.

Invalid parameters or unsupported content return `-32602`, including while a chat question waits. Unknown or closed
Sessions return `-32001`. A waiting question takes precedence over slash-command detection: valid reply content returns
`questionPending`. Otherwise, slash commands return `-32002` rather than steering or queueing. Runtime rejections and
delivery failures return JSON-RPC errors, not `injected`. Overlapping `session/prompt` still returns `-32002`;
cancellation and chat question answers are unchanged.
OpenAB steering delivery and Discord reply placement require client support and remain target behavior, not confirmed
interoperability.

## Historical audit — 2026-09-21

**Audit date:** 2026-09-21\
**Repository baseline:** ACP reasoning and exact-context implementation on the active Plan branch.\
**Verdict:** The audit found the main **ACP v1 stdio** Session path, model and reasoning selection, exact context
updates, shared commands, and form questions. This is not proof of full ACP v1 compliance. Cross-execution waiting
from the audited version has since been removed.

This is a source review with focused ACP test evidence, not a multi-client compatibility test. Recommendations below are
opinions, not approved scope or delivery commitments.

## Audit baseline

The September audit compared the implementation at that time against:

- ACP v1 overview, initialization, session setup, prompt turn, schema, transport, content, tool call, and extensibility
  documentation: <https://agentclientprotocol.com/protocol/v1/overview>
- ACP v1 stdio transport rules: <https://agentclientprotocol.com/protocol/v1/transports>
- ACP v1 initialization rules: <https://agentclientprotocol.com/protocol/v1/initialization>
- ACP v1 session setup rules: <https://agentclientprotocol.com/protocol/v1/session-setup>
- ACP v1 prompt-turn and cancellation rules: <https://agentclientprotocol.com/protocol/v1/prompt-turn>
- ACP v1 schema reference: <https://agentclientprotocol.com/protocol/v1/schema>
- ACP v1 content and tool-call references: <https://agentclientprotocol.com/protocol/v1/content> and
  <https://agentclientprotocol.com/protocol/v1/tool-calls>
- ACP v1 extension rules: <https://agentclientprotocol.com/protocol/v1/extensibility>
- Current ACP v1 form and URL elicitation: <https://agentclientprotocol.com/protocol/v1/elicitation>
- Session configuration: <https://agentclientprotocol.com/protocol/v1/session-config-options>
- Client filesystem access: <https://agentclientprotocol.com/protocol/v1/file-system>
- RunWield's `@agentclientprotocol/sdk` dependency in `package.json` (`1.4.0`, pinned in `bun.lock`).

The upstream v1 pages were checked on the audit date. Protocol version `1` does not mean every optional feature is
implemented. SDK version `1.4.0` is a separate version number. Current upstream v1 documents include elicitation;
calling all elicitation experimental is no longer an accurate description of those pages.

The implementation evidence comes from these source files:

- `src/cli.ts`
- `src/cmd/registry.ts`
- `src/cmd/acp/index.ts`
- `apps/cli/cmd/acp/server.ts`
- `packages/acp/session-map.ts`
- `packages/acp/event-mapper.ts`
- `packages/acp/interaction-mapper.ts`
- `packages/session-runtime/index.ts`
- `packages/session-runtime/events.ts`
- `packages/session-runtime/interactions.ts`
- `packages/acp/protocol-smoke.test.ts`
- `packages/acp/session-map.test.ts`
- `apps/cli/cmd/acp/server.test.ts`

## Short answer: is RunWield up to ACP v1?

**The main path works in the implementation; full compliance remains unproven.** The adapter:

1. negotiates `protocolVersion: 1` and reports the generated RunWield version;
2. creates Sessions and reloads saved conversations with history replay;
3. accepts client-supplied stdio MCP servers on new/load;
4. streams text, thoughts, tool activity, status, and review links;
5. waits for a cancelled active turn and its pending updates before returning `cancelled`;
6. reports cumulative mapped usage cost in the ACP object shape;
7. exposes model and reasoning selection through `configOptions`, with complete selection updates;
8. reports exact Runtime context usage and capacity without presenting estimates as exact;
9. accepts ACP image prompt blocks through the shared Runtime image path; and
10. advertises shared commands and uses native forms first, or chat for all select, text, and approval questions,
    including command menus, when forms are not supported.

Evidence: `packages/acp/server.ts` (`createInitializeResponse`, `createRunWieldAcpServer`), `packages/acp/event-mapper.ts`,
`packages/acp/interaction-mapper.ts`, and `apps/cli/cmd/acp/server.test.ts`.

**Still missing:** A native Agent selector, embedded resources, audio prompts, additional roots,
HTTP/SSE MCP, client filesystem/terminal use, standard Plan and Session-info updates, and rich tool diffs/locations.
Agent switching itself works through `/agent`; only its native selector is missing.

**Fix before adding breadth:** Stop-reason detail. Active-turn model changes also
differ from current upstream guidance. See
[Required and high-priority gaps](#required-and-high-priority-gaps) and [Suggested next work](#suggested-next-work).

ACP makes many features optional. Missing an unadvertised optional feature is not, by itself, a compliance failure.
Browser Plan review is an intentional RunWield choice, not a missing standard ACP Plan editor.

## Architecture and transport

RunWield exposes ACP through two CLI entry points:

```bash
wld acp
wld --mode acp
```

`apps/cli/cli.ts` routes `--mode acp` before the ordinary terminal dispatch. `apps/cli/cmd/acp/index.ts` passes stdin
and stdout to `startRunWieldAcpServer` and sends diagnostics to stderr with a `[RunWield ACP]` prefix.
`packages/acp/server.ts` uses the SDK's `ndJsonStream`, so stdout carries only newline-delimited UTF-8 JSON-RPC frames.

ACP is not a wrapper around the TUI. It is a sibling adapter over `SessionRuntime`, following
`docs/adr/010-session-runtime-sibling-adapters-and-acp.md`:

```text
ACP JSON-RPC stdio
    -> apps/cli/cmd/acp/server.ts
    -> packages/acp/server.ts
        -> SessionRuntime for local contexts
        -> Private operation endpoint for live attachments
```

The reusable server binds saved contexts through `SessionRuntime` and relays live bindings to their operation owners.
`connectAcpServer` detaches presentation on transport loss. The CLI waits for the retained Runtime to drain before
closing Sessions and the file store. Explicit process signals use the cancelling shutdown path.

## Initialization and advertised capabilities

`createInitializeResponse()` in `packages/acp/server.ts` builds the initialize result.

| Capability or field                                                        | Current wire behavior                                                                                                                                                                                                    | Standard or extension                                                                                                       | Evidence                 |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `protocolVersion`                                                          | Always returns the SDK `PROTOCOL_VERSION` value, currently `1`.                                                                                                                                                          | Standard ACP v1 negotiation.                                                                                                | `packages/acp/server.ts` |
| `agentCapabilities.loadSession`                                            | `true`.                                                                                                                                                                                                                  | Standard stable v1 capability.                                                                                              | `packages/acp/server.ts` |
| `agentCapabilities.promptCapabilities`                                     | Advertises `image: true` and `_meta.runwield.contentTypes: ["text", "image", "resource_link"]`; no `audio` or `embeddedContext`.                                                                                         | Text, image, and resource-link support use standard content blocks; the explicit content-type list is a RunWield extension. | `packages/acp/server.ts` |
| `agentCapabilities.sessionCapabilities.close`                              | `{}`.                                                                                                                                                                                                                    | Standard stable v1 capability.                                                                                              | `packages/acp/server.ts` |
| `agentCapabilities.sessionCapabilities.list` / `resume`                    | `list: {}` with a saved catalog; `resume: {}`.                                                                                                                                                                           | Optional Session capabilities.                                                                                              | `packages/acp/server.ts` |
| `agentCapabilities.sessionCapabilities.delete`                             | `{}` when the Runtime supports archive.                                                                                                                                                                                  | Reversible archive.                                                                                                         | `packages/acp/server.ts` |
| `agentCapabilities.sessionCapabilities._meta.runwield.implementedMethods`  | Names the implemented calls, including `_session/steering`. Listing, archive, and configuration are conditional on the server setup.                                                                                     | RunWield extension.                                                                                                         | `packages/acp/server.ts` |
| `agentCapabilities.sessionCapabilities._meta.runwield.updateNotifications` | Lists `session/update`.                                                                                                                                                                                                  | RunWield extension.                                                                                                         | `packages/acp/server.ts` |
| `authMethods`                                                              | `[]` by default. When the Client declares `clientCapabilities.auth.terminal === true`, or the registry probe declares `_meta["terminal-auth"] === true`, RunWield advertises one terminal method with `args: ["login"]`. | Standard stable v1 field plus narrow registry compatibility.                                                                | `packages/acp/server.ts` |
| `agentInfo`                                                                | `{ name: "RunWield", version: VERSION }`, where `VERSION` is the generated build version used by `wld --version`.                                                                                                        | Standard stable v1 field.                                                                                                   | `packages/acp/server.ts` |

The adapter stores `clientCapabilities` from `initialize` for later interaction mapping. Current production use covers
Terminal Auth capability detection during `initialize` and `clientCapabilities.elicitation.form` in
`packages/acp/interaction-mapper.ts`.

Terminal Auth is out of band. The ACP Client starts RunWield, reads the terminal auth method, launches the configured
command with `login` appended, waits for that terminal process to finish, and reconnects to `wld acp`. `wld login` uses
the same Login command handler as `/login`, but the setup-only TUI exits instead of creating a Session. The process
succeeds only after credentials and a usable default model are configured. Credentials remain in `~/.wld/auth.json` and
are not sent through ACP.

### Registry release follow-up

[Registry PR 580](https://github.com/agentclientprotocol/registry/pull/580) remains open and points to v0.10.0 release
archives. Do not describe registry installation as available yet. After the release that contains this ACP change
exists, update `runwield/agent.json` on that PR to the shipped version, change every supported archive URL, and replace every
SHA-256 value with the checksum of its matching archive. For v0.14.0 and later set `license: "MIT"`. Keep the lowercase `runwield` ID,
binary commands, supported platform entries, and the 16x16 monochrome `currentColor` icon. Older entries retain their
release license; do not update the registry version until matching published archives and checksums exist.

Validate the updated PR from a fresh registry checkout with release URL checks available:

```bash
uv run --with jsonschema .github/workflows/build_registry.py
python3 .github/workflows/verify_agents.py --auth-check --agent runwield
```

The metadata cannot be finalized before those release archives exist. Merge of PR 580 is the publication boundary.

### Initialization behavior

ACP v1 version negotiation says the Agent must respond with the requested protocol version if it supports it; otherwise
it must respond with the latest version it supports. RunWield imports `PROTOCOL_VERSION` from the SDK. That constant is
`1`, so RunWield answers `1` for supported request `1` and unsupported request `99`.

## Implemented stable methods

| Method           | Advertised?                  | Behavior                                                                                                                                                                |
| ---------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`     | Required baseline            | Negotiates protocol version and stores client capabilities.                                                                                                             |
| `session/list`   | `sessionCapabilities.list`   | Returns saved entries and reachable live entries when a saved catalog is available.                                                                                     |
| `session/new`    | Required baseline            | Creates a prompt-ready context. Optional `_meta.runwield.persistedSessionId` opens existing history with a fresh wire ID.                                               |
| `session/load`   | `loadSession: true`          | Replays saved history before the response, or attaches without replay when the ID names a live operation. Saved loads can supply `_meta.runwield.sessionPath`.          |
| `session/resume` | `sessionCapabilities.resume` | Opens saved history or attaches to a live operation without replay.                                                                                                     |
| `session/prompt` | Required baseline            | Converts text, resource links, and images. Streams updates and handles questions or returns a stop reason. Input to a live attachment answers or steers that operation. |
| `session/cancel` | Required notification        | Stops the selected active work, including owned Background Tasks. Unknown IDs are ignored.                                                                              |
| `session/close`  | `sessionCapabilities.close`  | Stops the selected execution, waits for settlement, removes that binding, and returns `_meta.runwield.closed`.                                                          |
| `session/delete` | `sessionCapabilities.delete` | Archives saved history without stopping live operations or removing bindings. Returns `{}` on success, including unknown and already archived IDs.                      |

A Session subscription stays active after `session/prompt` returns `end_turn` while the host owns Background Tasks. The
Runtime can start a later result turn without a new client prompt. Its output and interactions use `session/update` and
the existing interaction mapping on the same ACP Session ID. The earlier prompt receives only one response. An idle
`session/cancel` stops owned tasks; `session/close` also releases their host owner. The tasks are not saved jobs and do
not resume after process exit. See [Session background work](user-documentation/sessions.md#background-tasks).

`session/set_config_option` accepts the `model` option with a provider-qualified model value from the shared selectable
model catalog. For a reasoning-capable active model, it also accepts the standard `thought_level` option with `off`,
`minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Both options use the same Session owners as the terminal and
Workspace, return the complete ordered `configOptions`, and emit `config_option_update`. They make no model request and
preserve future Session defaults. Unknown, unavailable, or unsupported choices return `-32602`; an active turn or failed
mutation returns `-32002`. Shared model commands, Agent changes, and reasoning changes also emit complete config
options. Repository wire tests cover next-turn reasoning, refusal without mutation, unsupported models, and reload.

### Deletion is reversible archive

`session/delete` resolves mapped IDs and stable or Pi-based saved IDs to the RunWield Session. A reachable or already
bound live ID can also identify its saved Session. Archive changes saved visibility only; it does not cancel, wait for,
or close agents. Persistence errors return an error instead of archive success.

Archive preserves the Session ID, transcript segments, Plan Associations, and workflow state. Ordinary saved lists omit
archived Sessions, but a live execution can still be listed and attached. Associated Plans keep their saved links.
[Workspace Project settings](prd/runwield-workspace-prd.md#project-access-and-navigation) offers Unarchive. Direct links
and explicit load do not unarchive a Session. ACP has no Unarchive method.

## Unsupported agent methods

`packages/acp/server.ts` registers structured `-32004` errors for these methods:

- `authenticate`
- `logout`
- `providers/list`
- `providers/set`
- `providers/disable`
- `session/fork`
- `session/set_mode`
- `nes/start`
- `nes/suggest`
- `nes/close`

For optional methods such as `logout` and `session/set_mode`, this is an
optional coverage gap when the method is not advertised. It is not itself a baseline conformance failure. Provider, NES,
and fork methods are SDK surfaces outside the stable agent-method list checked in the current
[v1 schema](https://agentclientprotocol.com/protocol/v1/schema). They are not required v1 gaps. Form elicitation is
covered by current v1 documentation and must not be grouped with those methods.

## Session identity model

| Identity             | Purpose                                                                               |
| -------------------- | ------------------------------------------------------------------------------------- |
| ACP `sessionId`      | Wire address or connection binding for a saved or live target.                        |
| `runtimeSessionId`   | An independent `HostedSession` context. More than one can use the same saved history. |
| `operationId`        | One running operation within a context; identifies the live endpoint.                 |
| `persistedSessionId` | Stable saved RunWield conversation across transcript segments.                        |
| Pi Session ID        | One persisted transcript segment; accepted as a legacy saved-history alias.           |

`session/load` and `session/resume` keep the caller's wire ID and return no new `sessionId`. Ordinary `session/new`
returns a generated wire ID. New-from-saved returns a fresh one per open. Use `_meta.runwield.persistedSessionId` to
relate independent bindings to the same saved Session, not as a substitute for their individual wire IDs.

## Prompt content handling

`convertAcpPromptToText()` accepts only these prompt content blocks:

| ACP prompt block | Current handling                                                        | Interop note                                                                                                        |
| ---------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `text`           | Appends `block.text` to a newline-joined text prompt.                   | Baseline supported.                                                                                                 |
| `resource_link`  | Appends `[Resource: label <uri>]` text using `title`, `name`, or `uri`. | Baseline accepted, but support is lossy because metadata is flattened into text and no resource fetch is performed. |
| `resource`       | Rejected as unsupported.                                                | Optional, gated by `promptCapabilities.embeddedContext`; RunWield does not advertise it.                            |
| `image`          | Converts base64 data and MIME type to a Runtime image attachment.       | Advertised through `promptCapabilities.image`; direct vision and `see_image` fallback use shared Runtime behavior.  |
| `audio`          | Rejected as unsupported.                                                | Optional, gated by `promptCapabilities.audio`; RunWield does not advertise it.                                      |

The Runtime receives converted text as `initialRequest` and image blocks as `initialImages`. It persists image bytes in
the Session. Vision-capable models receive them directly. Text-only models receive attachment markers and `see_image`
when `visionFallback.model` is configured. Other ACP prompt metadata is not forwarded. Built-in slash commands are
dispatched before this conversion; attachments beside a built-in command do not become model context.

### Shared commands

ACP advertises enabled built-ins, Prompt Templates, and `skill:<name>` entries through `available_commands_update` on
new, saved load or resume, and catalog changes. Built-in names and aliases take precedence. `/agent` opens Agent selection without a model
turn. `/model` and other supported shared commands remain usable. There is no direct thinking-level slash command in the
registry. Reasoning control is exposed through the standard ACP `thought_level` configuration option.

ACP excludes `/copy`, `/theme`, `/quit`, `/exit`, `/new`, `/resume`, and `/login`. The shared `/logout` command is
available; the distinct ACP `logout` method is not.

Built-in commands and ordinary Agent turns share a live operation. Without forms, `/load-plan`, `/agent`, `/model`, and
all other command menus appear in chat. A question ends the current ACP request with `end_turn` while the command waits;
the next request answers it. An Agent turn started by a command uses that same question path. Command output and catalog
updates stay ordered across requests, and Runtime Session replacement moves the operation's adapter and subscription to
the adopted Session. Command metrics finish when the command settles, not when its first ACP response ends.

Evidence: `apps/cli/cmd/acp/server.ts` (`buildAcpAvailableCommands`, `dispatchAcpBuiltinCommand`), `apps/cli/cmd/registry.ts`, and
`apps/cli/cmd/acp/server.test.ts` command/catalog tests.

## `session/update` event mapping

`packages/acp/event-mapper.ts` maps adapter-neutral Runtime events into ACP `session/update` notifications.

| Runtime event                                     | ACP update                                      | Current details                                                                                                                                                  |
| ------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user_message`                                    | `user_message_chunk`                            | Sends text content and message id; replay metadata remains under `_meta.runwield`.                                                                               |
| `assistant_text_delta`                            | `agent_message_chunk`                           | Sends text content and message id; agent name, message kind, workflow marker, and approval marker are extension metadata.                                        |
| `assistant_thinking_delta`                        | `agent_thought_chunk`                           | Sends text content and agent-name metadata.                                                                                                                      |
| `tool_start`                                      | `tool_call`                                     | Sends id, title, kind, status `in_progress`, raw input, and tool-name metadata.                                                                                  |
| `tool_update`                                     | `tool_call_update`                              | Sends id/title/kind/status `in_progress`, full content snapshot, and `rawOutput`.                                                                                |
| `tool_end`                                        | `tool_call_update`                              | Sends status `completed` or `failed`, full content snapshot, `rawOutput`, and duration metadata.                                                                 |
| `usage`                                           | `usage_update`                                  | Sends exact current Runtime context tokens as `used` and effective capacity as `size` only when both are known. Optional cost is cumulative for the ACP Session. |
| `plan_review_link`                                | `agent_message_chunk`                           | Sends the review-link message as text and includes Plan/review metadata under `_meta.runwield`.                                                                  |
| `agent_changed`                                   | `agent_message_chunk`                           | Sends `Active agent: <name>` only for a committed root handoff; activation and same-Agent rebuilds are suppressed.                                               |
| `system_status`, `cancellation`, `terminal_error` | `agent_message_chunk` when a message is present | Status and cancellation events without a message are dropped.                                                                                                    |
| Other Runtime events                              | no ACP update                                   | Other unmapped events are dropped; see the additional mappings below.                                                                                            |

Additional mappings in `packages/acp/event-mapper.ts`:

- `model_changed` and `thinking_level_changed` send readable text notices.
- `command_catalog_changed` sends `available_commands_update`.
- `interaction_resolved` and `interaction_canceled` send text when a message is present.
- Status events can carry validation progress under `_meta.runwield.validationProgress`.

The server also sends `config_option_update` after model or reasoning selection and relevant model, Agent, or reasoning
changes. Session naming, workflow context, busy/input state, task lists, and other unmapped events have no standard ACP
update here.

Runtime tool content supports text and images. ACP diffs, terminal handles, and file locations are not emitted. The
programmatic tool name is in `_meta.runwield.toolName`, not the current v1 standard `name` field. Upstream recommends
sending `name` when available, so this omission misses a protocol recommendation even though the field is optional.
Initial status is `in_progress`; this is valid for an already-running tool, not a compliance defect by itself.

Evidence: `packages/acp/event-mapper.ts`, `apps/cli/cmd/acp/server.ts`, and
[ACP tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls).

### Usage update behavior

ACP v1 defines `usage_update.cost` as an optional object with `amount` and `currency`. RunWield keeps a cumulative USD
total on each ACP Session record. Live, setup, and replayed Runtime `usage` events add their per-message `costUsd` to
that total before mapping. The wire value is `cost: { amount: <Session total>, currency: "USD" }` when the total is
greater than zero. If no priced message exists, `cost` is omitted.

Cost is accumulated from mapped events in memory and rebuilt from replay on load. It is not a direct read of durable
Session totals; accurate totals depend on receiving each relevant usage event once.

Context reporting uses `SessionRuntime.getSessionSnapshot()` at each live, setup, or replay mapping point. A
`usage_update` is sent only when `contextUsage.tokens` is an exact nonnegative number and `contextWindow` is positive.
`used` therefore includes the Runtime's cache-aware current context total, and `size` is the effective model capacity.
The mapper does not use the latest message's `inputTokens` and does not use `used` as a fallback capacity. A missing
snapshot, `tokens: null` after compaction, or unavailable capacity suppresses the update until a later usage event has
exact values. Cost still accumulates while a context update is suppressed.

Evidence: `packages/acp/event-mapper.ts` (`mapRuntimeEventToAcpUpdate`), `apps/cli/cmd/acp/server.ts` (`mapEventWithSessionCost` and
Runtime subscriptions), `packages/acp/session-map.ts` (`addUsageCost`), and the exact-context wire test in
`apps/cli/cmd/acp/server.test.ts`.

## Prompt completion and stop reasons

ACP v1 stop reasons are `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, and `cancelled`.

RunWield currently returns:

- `cancelled` when the active ACP prompt was cancelled or the Runtime reports that stop reason;
- `end_turn` for successful Runtime results;
- a JSON-RPC error (`-32002`) for a rejected turn.

There is no explicit mapping for `max_tokens`, `max_turn_requests`, or model `refusal`. Do not describe ordinary
execution/provider errors as model refusals. Evidence: `apps/cli/cmd/acp/server.ts`, `session/prompt` handler.

An independent context does not queue behind another execution on the same saved Session. A prompt to an explicitly
selected live binding can acknowledge steering before that operation settles, as described under
[Current Session discovery and reattachment](#current-session-discovery-and-reattachment).

## Cancellation behavior

`session/cancel` is a notification. RunWield handles it by:

1. finding the Runtime session id for the ACP session id;
2. calling `sessionMap.markCancelled(sessionId)`, which only sets the active prompt's `cancelled` flag; and
3. calling `runtime.cancelSession(runtimeSessionId)`.

`session/prompt` awaits the Runtime prompt promise. It then awaits all pending `session/update` sends. If the prompt
record was marked cancelled, it returns `{ stopReason: "cancelled" }`. The Runtime cancellation message, such as
`Agent run canceled.`, is sent before the prompt response.

A second `session/prompt` for the same ACP Session is still rejected with `-32002` while the cancelled turn is settling.
After the cancelled response is sent, the next prompt can start.

## Interactions and Plan review

RunWield's ACP interaction adapter maps Runtime interaction requests into client requests when possible.

| Runtime interaction           | Current behavior                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `select`                      | Native `elicitation/create` form with labeled choices and an optional Other-answer field; chat menu without forms.       |
| `text`                        | Native form with an answer field, optional default, and placeholder description; chat question without forms.            |
| `approval`                    | Native choice form or chat menu without forms; accepted values approve, others cancel. This is not ACP tool permission.  |
| `plan_review` / `code_review` | Sends a normal text link and waits for the RunWield browser review decision.                                             |
| `artifact_review`             | Sends the artifact link; feedback or empty acceptance uses the browser question path even if native forms are supported. |
| Pair Execution checkpoint     | Uses ordinary ACP messages across prompt turns; no form elicitation is advertised or requested.                          |
| Other interaction types       | Unsupported.                                                                                                             |

Native forms are part of the current
[v1 elicitation documentation](https://agentclientprotocol.com/protocol/v1/elicitation). RunWield does not use URL-mode
elicitation or `elicitation/complete`; its browser links are normal text plus metadata.

The adapter sends form elicitations first when the client advertises `clientCapabilities.elicitation.form`. Native
interview forms keep their optional Other-answer field. Without forms, every select, text, and approval interaction,
including command menus and workflow questions, uses ordinary ACP chat messages and later prompt replies. The question
update precedes an `end_turn` response, but the Runtime operation remains live. The next request attaches
before the broker gets its answer. Each new question gets another ACP response.

Chat answer rules stay distinct:

- Non-interview select and approval menus list numbered labels and any option descriptions. A number in range or a
  unique exact option label or value selects the option, ignoring case and surrounding whitespace. Only `cancel` that
  matches no option cancels the menu. Invalid or ambiguous replies, including slash commands, produce one did-not-match
  message with the menu and reply rule, without answering. Approval choices keep their defined accept/cancel meaning;
  an approval with no supplied options shows Yes and No for accept and decline.
- Non-interview text questions accept nonblank text. Blank input does not answer; `cancel` is ordinary text. Optional
  text questions also need nonblank text in chat.
- `user_interview` keeps its existing rules: a number or unique exact label selects a choice; other meaningful text
  selects Other with its complete text. Bare Other gets one text follow-up. Blank required input and attachments do not
  consume the question. `cancel` is an ordinary interview answer.

Unsupported attachments do not answer chat questions. Transport loss leaves the question pending. Cancellation, close, and process exit settle or discard this
process-local wait, not a durable suspended tool or command. Undelivered updates from remote answers stay on the
connection for the next request. Pair checkpoints instead end their Runtime operation and use ordinary prompt turns.

Plan, Code, and Artifact Review keep browser review links. Only the Artifact Review feedback decision, including empty
acceptance, uses the browser question page, even when forms are supported. That page needs its token and rejects answers
that do not carry the same local Origin. If the page is unavailable, ACP gets an actionable unsupported response; remote
reachability of that loopback page is not claimed. Native form decline/cancel responses settle as cancellation; invalid
answers return unsupported.

RunWield emits no `session/request_permission` calls. Workflow approval forms and Plan review are not substitutes for
client-controlled tool authorization. Pair checkpoints use ordinary ACP prompt turns and do not use permission requests.

RunWield does not provide an ACP-native Plan editor. Review stays in RunWield browser pages, as the
[ACP PRD](prd/runwield-acp-protocol-prd.md#product-decisions) intends. Standard ACP `plan` updates are progress lists,
not a replacement for RunWield Plan Feedback and approval.

Evidence: `packages/acp/interaction-mapper.ts` (`createAcpInteractionAdapter`, `requestBrowserQuestion`, `buildSchema`),
`packages/acp/chat-interaction.ts` (`formatChatQuestion`, `parseChatReply`), `apps/cli/cmd/acp/server.ts` (`createLiveOperation`), and
`apps/cli/session-interactions/browser-question.ts` (`startBrowserQuestionServer`).

## Error behavior

The adapter uses these JSON-RPC error codes in `apps/cli/cmd/acp/server.ts`. Some are standard protocol errors, not
RunWield-specific codes.

| Code     | Name in source        | Current use                                                                                                                                                                           |
| -------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-32000` | `ACP_AUTH_REQUIRED`   | Login/default-model setup is missing.                                                                                                                                                 |
| `-32602` | `ACP_INVALID_PARAMS`  | Invalid IDs, relative `cwd`, unsupported prompt content, invalid/non-stdio MCP config, additional roots, or invalid model selection. Valid non-empty stdio `mcpServers` are accepted. |
| `-32001` | `ACP_NOT_FOUND`       | Unknown ACP Session, unavailable live target, or unable to load a saved Session.                                                                                                      |
| `-32002` | `ACP_INVALID_STATE`   | Overlapping/rejected turns, active-turn model change, or failed model activation.                                                                                                     |
| `-32004` | `ACP_NOT_IMPLEMENTED` | Registered-but-unimplemented methods.                                                                                                                                                 |

Unexpected runtime failures propagate through the ACP SDK as internal errors.

## Required and high-priority gaps

These are accuracy, compatibility, or RunWield journey gaps, not a list of mandatory missing methods. Priority is this
audit's recommendation.

| Priority | Remaining gap                                                           | Why it matters                                                                                                                                                                             | Evidence                                                                                                                                                                     |
| -------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Medium   | Model config changes reject active turns.                               | Current upstream config docs allow changes while generating. RunWield deliberately requires idle state; resolve or document this compatibility difference before a full-conformance claim. | `apps/cli/cmd/acp/server.ts`, `session/set_config_option`; [ACP config options](https://agentclientprotocol.com/protocol/v1/session-config-options#setting-a-config-option). |
| Medium   | No explicit token-limit, request-limit, or refusal stop mapping.        | Clients cannot reliably explain all reasons a turn stopped.                                                                                                                                | `apps/cli/cmd/acp/server.ts`, prompt response mapping.                                                                                                                       |
| Verify   | Multi-client and cross-surface journeys remain unproven by this review. | Source and fixture tests do not establish successful IDE/remote workflow use.                                                                                                              | [ACP PRD: Advertised ACP conformance](prd/runwield-acp-protocol-prd.md#advertised-acp-conformance).                                                                          |

The old negotiation, generated-version, reload, stdio MCP, cancellation-order, cost-object, reasoning-control, and
context-accuracy issues are addressed in current source and covered by `apps/cli/cmd/acp/server.test.ts`. That does not close the
separate issues above.

## Optional stable v1 coverage gaps

These omissions are not baseline violations when the related capability is not advertised or the optional method is not
used. Once supported, that feature's protocol rules apply.

| Missing area                           | Current state                                                         | User value / limit                                                                                                         |
| -------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Agent config option                    | Model and reasoning selection are exposed; Agent selection is not.    | A native Agent control would make existing `/agent` behavior easier to discover.                                           |
| Legacy modes / `current_mode_update`   | No `session/set_mode` or mode updates.                                | Useful only for clients that still require modes instead of config options.                                                |
| Additional directories                 | Non-empty lists rejected.                                             | Multiple repositories/roots in one Session; requires correct Core scope, not just another request field.                   |
| Embedded resources                     | `resource` blocks rejected; no `embeddedContext`.                     | Exact client-supplied file content, including content unavailable on local disk.                                           |
| Audio prompts                          | Rejected; no `audio` capability.                                      | Voice input or audio analysis; not needed for ordinary coding requests.                                                    |
| HTTP/SSE MCP                           | Rejected; only stdio accepted.                                        | HTTP enables hosted MCP tools. Upstream recommends HTTP for new Agents; SSE is deprecated by MCP.                          |
| Client file reads/writes               | No ACP filesystem requests.                                           | Editor buffers, unsaved changes, and client-side change tracking; local tools currently use the process filesystem.        |
| Client terminal methods                | No delegation or terminal handles.                                    | IDE-native command output; local command execution already exists.                                                         |
| `session/request_permission`           | Never emitted.                                                        | Client-native approval of sensitive tool calls, if RunWield adopts that interaction. Not required for every tool.          |
| Standard `plan` update                 | Not emitted.                                                          | A simple client-visible progress list; not a Plan editor or approval record.                                               |
| `session_info_update`                  | Not emitted.                                                          | Keep the displayed Session title/metadata current.                                                                         |
| Tool diffs, locations, standard `name` | No native diff/location output; tool name is extension metadata only. | Show changed files, jump to locations, and identify tools without RunWield-specific parsing.                               |
| URL elicitation / completion           | No native URL-mode requests or completion notifications.              | Better client handling of external interaction links; current browser links are text.                                      |
| Protocol `logout` / Agent Auth         | Unsupported; Terminal Auth is implemented instead.                    | Native logout or in-protocol login only where a client needs it. Terminal Auth intentionally does not call `authenticate`. |
| Boolean/grouped config controls        | Not exposed by the model-and-reasoning option builder.                | Optional presentation choices, not a need by themselves.                                                                   |

Implementation evidence: `apps/cli/cmd/acp/server.ts` capability declarations and unsupported handlers,
`packages/acp/model-options.ts`, `packages/acp/event-mapper.ts`, and `packages/acp/interaction-mapper.ts`. Protocol basis:
[schema](https://agentclientprotocol.com/protocol/v1/schema),
[content](https://agentclientprotocol.com/protocol/v1/content),
[Session setup](https://agentclientprotocol.com/protocol/v1/session-setup),
[tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls), and
[config options](https://agentclientprotocol.com/protocol/v1/session-config-options).

MCP prompts remain outside the current integration (`packages/pi-ai/mcp.ts`). MCP server resources are available
on request through Pi resource tools. These are MCP features, not separate mandatory ACP v1 agent methods. Provider
management, Session fork, and NES are not counted as missing stable v1 requirements here.

## Standard behavior and RunWield extensions

- `elicitation/create` form mode is standard capability-gated behavior in current v1 docs. It does not imply that every
  client supports forms or every RunWield interaction.
- `_meta.runwield` carries saved/live addressing, terminal outcomes, steering admission, replay, tool, validation, and review details. Clients may
  ignore it. Ordinary messages and outcomes must remain useful without it.
- Browser review links and the Artifact Review feedback question page are RunWield behavior. The local feedback URL
  requires its per-question token and same-origin submission. A loopback URL does not prove remote browser reachability;
  ordinary no-form select, text, and approval questions use chat instead.
- Browser Plan review remains separate from standard ACP Plan progress and tool permissions. Adding either standard
  feature would not replace the browser approval workflow.

Evidence: `apps/cli/cmd/acp/server.ts`, `event-mapper.ts`, and `interaction-mapper.ts`; current
[elicitation](https://agentclientprotocol.com/protocol/v1/elicitation) and
[extensibility](https://agentclientprotocol.com/protocol/v1/extensibility) docs.

## Current automated coverage

The repository contains these checks:

- `packages/acp/protocol-smoke.test.ts`: SDK 1.4.0 imports, protocol version, elicitation names, standard `thought_level`,
  cost/usage schemas, and Terminal Auth shapes.
- `packages/acp/session-map.test.ts`: ACP/Runtime mapping, cancellation records, and cost state.
- `apps/cli/cmd/acp/server.test.ts`: real Runtime wire tests for initialization, stdout purity, generated version, stdio MCP,
  new/load/replay, model and reasoning selection, provider-failure recovery, exact context usage, commands/catalog
  reload, forms, cancellation ordering including request ID `0`, close, event metadata, and serialized schemas.
- `packages/acp/interaction-mapper.test.ts`: native forms, generic no-form chat presentation, unsupported Pair checkpoints,
  Artifact Review feedback browser cancellation, and origin checks.
- `packages/acp/chat-interaction.test.ts`: menu number and exact unique label/value matching, approval defaults, menu
  cancellation, nonblank text answers, and unchanged interview answer rules.
- `apps/cli/cmd/acp/managed-session.integration.test.ts`: saved-history loading across segments, and retained context
  when another execution rolls over.
- `apps/cli/cmd/acp/connection-ownership.integration.test.ts`: same-ID binding, independent aliases, and connection-scoped
  cleanup. `apps/cli/cmd/acp/shutdown.test.ts` covers actual process lifetime and reattachment.
- `packages/acp/segment-stable-identity.test.ts`: an explicitly supplied stable ACP ID is stored separately from Pi IDs.

Important limits:

- Exact-context wire tests cover the real fixture Runtime path, but do not prove every provider's context accounting or
  complete cross-surface cost accounting.
- The stable-ID unit test supplies its own ID; the real new/load test is the evidence for client-returned IDs.
- Artifact Review feedback browser tests can take an unavailable-page path and do not prove remote access to that page.
  Chat question wire tests exercise the real Runtime and ACP requests, not an OpenAB deployment.
- The ACP import check tests direct imports, not every transitive dependency.
- Process-level reattachment tests use RunWield ACP fixtures. They do not qualify an external client's restart policy,
  packaged installations, or remote review links. The [ACP PRD](prd/runwield-acp-protocol-prd.md#advertised-acp-conformance)
  requires multi-client evidence before claiming full compliance.

Work Record search failed on a malformed record during this audit. No retrospective completion claim here depends on
that search; the cited source and test files establish the inspected state. Existing-feature gaps need stronger checks
as well as tests for any newly advertised capability.

## Suggested next work

**Opinion, not a delivery plan:** improve trust first, then make RunWield's existing strengths accessible through normal
client controls. Do not implement every optional method just to lengthen the feature list.

### Fix existing behavior first

Improve stop reasons and resolve the active-turn config difference. Verify the advertised behavior, including
reattachment, with more than one real client before making a full interoperability claim.

These are correctness and compatibility work, not optional feature expansion. See the evidence in
[Required and high-priority gaps](#required-and-high-priority-gaps).

### High-value optional features

| Feature                                        | My recommendation                           | Why RunWield benefits                                                                                                             |
| ---------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `session_info_update`                          | Improve live Session naming in ACP clients. | Keep the displayed title current after discovery.                                                                                 |
| Embedded resources                             | Prioritize for IDE use.                     | File mentions should carry the exact content the user selected, not only a URI the model may or may not read.                     |
| Agent config option                            | Extend the model and reasoning list.        | Expose existing Agent choices without requiring users to learn slash commands. Preserve shared defaults and override behavior.    |
| Tool diffs, locations, and standard tool names | Add for better IDE feedback.                | Users can inspect changes and follow file activity without custom `_meta` support.                                                |
| Standard `plan` updates                        | Useful after correctness fixes.             | Show a small progress list for long work. Derive it from actual workflow state; do not create another Plan or approval authority. |

These are optional in ACP, but I would not treat them as low-value extras for an IDE-facing coding product.

### Useful when a concrete client needs them

| Feature                  | Recommendation                                                                                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client filesystem reads  | Valuable for unsaved editor buffers. Embedded resources can cover explicitly attached content first; client reads cover later Agent-initiated reads.                              |
| Client filesystem writes | Add only with clear handling of editor buffers, worktrees, and saved files. Native editor tracking is useful, but blindly redirecting all writes could target the wrong checkout. |
| HTTP MCP                 | Worth adding for hosted tools. Prefer it over legacy SSE; current upstream guidance recommends HTTP even though it is optional.                                                   |
| Tool permission requests | Useful if sensitive tool operations need native client approval. Keep this separate from Plan approval and verify client handling before relying on it.                           |
| URL elicitation          | Useful for client-native external-interaction handling. It does not by itself make localhost review links remotely reachable.                                                     |
| Additional roots         | Add when real multi-repository work requires it; preserve one clear project/worktree context.                                                                                     |

### Truly optional for current RunWield use

- **Audio:** defer unless voice/audio work becomes a real need; text and screenshots cover the usual coding journey.
- **Client terminal delegation:** local execution and tool output already exist. Add only for a demonstrated IDE
  terminal or remote-execution need.
- **Legacy modes:** prefer config options. Add `session/set_mode` only for a target client's compatibility; upstream
  says config options supersede modes and recommends both during transition when exposing mode-like settings.
- **SSE MCP:** defer legacy transport unless a required server supports nothing else; prioritize HTTP.
- **Additional auth flows/native logout:** Terminal Auth and shared commands cover the current local setup. Add another
  flow only when a client cannot use that route.
- **Boolean/grouped config controls:** choose them only for an actual setting or a large option list.
- **MCP prompts/resources, provider management, fork, and NES:** assess separately when needed; none should block the
  advertised v1 path merely because the SDK contains related APIs.

Keep browser Plan review. The missing standard progress display is worth adding; replacing RunWield's review and
approval workflow with a custom ACP Plan editor is not necessary.

Recommendation basis: the inspected behavior above; the
[ACP PRD's Session-continuity and browser-review goals](prd/runwield-acp-protocol-prd.md); accepted
[ADR-010](adr/010-session-runtime-sibling-adapters-and-acp.md) and
[ADR-014](adr/014-file-authoritative-session-bundles.md); and the linked upstream optional-capability rules.

## Related documents

- [RunWield Session Host and ACP Integration PRD](prd/runwield-acp-protocol-prd.md)
- [ADR-010: SessionRuntime Sibling Adapter Boundary for ACP](adr/010-session-runtime-sibling-adapters-and-acp.md)
- [SessionRuntime and ACP v1 stdio MVP Work Record](work-records/2026-07-17-sessionruntime-and-acp-v1-stdio-mvp.md)
