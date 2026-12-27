---
status: accepted
---

# SessionRuntime Sibling Adapter Boundary for ACP

## Context

ADR-010 established Session Host as the external integration boundary and moved
session-scoped runtime state into `HostedSession`. After the Slice 1 refactor,
the TUI is no longer supposed to own root session lifecycle, but important turn
orchestration, UI prompting, event rendering, and handoff loops still live near
the interactive TUI adapter.

RunWield now needs ACP support without making ACP a wrapper around TUI code.
Future clients such as Workspace WebUI, Takopi/Telegram, IDE integrations, and
other transports should attach to the same core runtime surface as the TUI.

## Decision

Introduce a `SessionRuntime` layer above `SessionHost`/`HostedSession` and below
all user-interface adapters. Applications use the public entries of
`@runwield/session-runtime`. The root entry defines the session operations.
Private TypeScript owners under `packages/session-runtime/runtime/` divide events, queues, managed operations,
lifecycle, turns, reads, settings, workflow, image, and local-shell behavior
without exposing those implementations to consumers. `SessionRuntime` owns
adapter-neutral session operations such as create, load, prompt, cancel,
close/dispose, event emission, and interaction requests. The TUI and ACP stdio
server are sibling adapters over `SessionRuntime`. Workspace's selected
direction is an ACP client of a separate `wld` process, not another runtime
inside its UI host. External clients such as IDEs or chat bridges also reach the
runtime through ACP. These clients are never children of the TUI. The existing
in-process Workspace adapter is a migration baseline; the
[desktop Epic](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/local-workspace-desktop.md) tracks its removal, and
[proposed ADR-020](020-electron-workspace-acp-client.md) details the
client/process design.

Session-scoped capabilities must attach to a specific `HostedSession`. Shared
agent switching and pending root-swap application are session-layer behavior,
not TUI behavior, so core workflow modules and tools should use a session-layer
helper rather than importing the TUI adapter. Adapter-specific rendering,
transport framing, and user input collection stay outside the core runtime. The
ACP adapter maps `SessionRuntime` events and interaction requests to ACP v1
messages, using standard ACP primitives where possible and RunWield-specific ACP
extensions/fallbacks where no standard primitive exists.

The command registry owns shared built-in command names, aliases, descriptions,
hints, and surface availability. ACP and Workspace consume that registry instead
of keeping separate command policy, while TUI-only presentation and process
controls stay unavailable outside the TUI. Built-in names remain reserved before
prompt-template or Skill expansion.

Pair checkpoints are normal multi-turn Session conversation on TUI, Workspace,
and ACP. Adapters render the checkpoint report through the ordinary event stream
and accept follow-up messages through their normal prompt path. They do not
advertise or collect a Pair checkpoint form. The shared runtime restores the
durable checkpoint and execution context before root Agent activation.
Background Task results and timer wakes are generated Session input. They do not resolve the checkpoint or answer
an interaction.

The Hosted Session owns a bounded, process-local Background Task registry
independently of a disposable root Agent turn. SessionRuntime delivers shell and delegate results and timer wakes
through root-targeted steering or managed generated turns. The task ID controls the task. Each wake has a separate
receipt for delivery and attribution; a recurring timer retains at most one unconsumed wake. Adapters show generated
turns in the existing conversation. Replay shows delivered input without starting work. The shared runtime
rejects the first eligible `task_completed` call while Background Tasks run and
reports their IDs and kinds. It explains that the next eligible call cancels
remaining tasks and accepts completion. Every accepted completion suppresses
pending and queued task results, even when no tasks run; normal turn settlement
still permits result delivery. Cancellation is not successful test evidence, and
later work may start new tasks. ACP may emit updates after an earlier prompt
response, without extending that response or fabricating a client request.
Workspace can keep its Session owner while tasks remain after a browser tab
closes. Neither adapter takes over task control from another process. [ADR-021](021-detachable-acp-operations.md)
defines the recurring timer cutoff at `wld acp` input closure.

Each Hosted Session carries an absolute project root. Shared catalogs, layered
settings, Plans, workflow metrics, memory commands, validation, and Worktree
operations resolve from that root rather than the server process cwd. A Hosted
Session id is an in-process runtime identity and is deliberately distinct from
both persisted SessionManager ids and transport-facing ACP session ids, so
loading the same persisted conversation never aliases mutable runtime state.

Adapters open a new Session with `createSession()` and can select its initial agent.
They use `resumeSession()` to reopen a saved Session and receive its replay events.
Adapters consume ordered semantic events and install a typed interaction adapter.
During the remaining workflow migration,
`SessionRuntime` owns a private compatibility presentation port that translates
legacy engine output calls into the same event stream; this port is not an
adapter extension API. Runtime adapters use `getSessionSnapshot()`, runtime
events, runtime actions, and interaction requests only. Workspace clients
consume their negotiated ACP representations, including workbench extensions,
without importing the runtime implementation.

Saved-Plan review uses the same Session interaction and Agent handoffs for direct
load, idle reopen, and conversation continuation. Session Runtime opens and
re-arms the review, and applies execution handoffs after the review writer
settles. Plans owns persisted review approvals, evidence, and lifecycle
transitions. The adapter owns rendering and the review surface.

## Consequences

- ACP must not import or call `apps/tui/chat-session.ts` TUI internals to
  submit prompts.
- TUI-specific orchestration that is actually session behavior should move into
  `SessionRuntime` or lower-level shared modules.
- Adapter-neutral event and interaction contracts become first-class and
  reusable by future WebUI/Takopi integrations.
- The first ACP MVP carries medium complexity because it includes the shared
  runtime seam, not just JSON-RPC method handlers.
- Rich external workflow UX can evolve incrementally on top of the interaction
  contract without requiring another TUI-to-core refactor. ACP uses native forms
  when the client advertises them. Otherwise, all select, text, and approval
  questions, including command menus, use ordinary chat messages. Built-in
  commands and Agent turns share one live operation: the ACP response for a
  question ends before the Runtime operation does, and the next ACP prompt
  answers through the existing broker. This adapter presentation creates neither
  a new Session nor a new workflow authority. The generic path avoids
  command-specific fallbacks and works where loopback question pages cannot be
  reached. Menus require a number in range or a unique exact label/value match,
  trimmed and case-insensitive; only unmatched `cancel` cancels a menu. Text and
  `user_interview` retain their own answer rules. Plan, Code, and Artifact
  Review keep browser links, and the Artifact Review feedback decision keeps its
  browser question page.
- Same-session turn exclusion and cancellation settlement are runtime
  invariants. Cancellation does not release the turn or permit disposal until
  the underlying Agent Session prompt settles; different Hosted Sessions remain
  independently promptable.
- Production modules under `src/shared` and `src/tools` keep their dependencies
  independent of `apps/tui`, `src/ui`, `@runwield/acp`, and the CLI's ACP adapter in `apps/cli/cmd/acp`.
- TUI composition, terminal integration helpers, and their tests live under
  `apps/tui`. The `src/shared` tree is reserved for reusable runtime, session,
  model, workflow, Plan, tool-support, and platform policy.
- Core requests user attention through semantic runtime events. Desktop
  notification delivery and terminal activation are TUI adapter behavior, so ACP
  or future server adapters never target the host terminal implicitly.
