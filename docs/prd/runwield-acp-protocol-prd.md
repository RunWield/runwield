# PRD: RunWield Session Host and ACP Integration

**Document role: Living central PRD.** Principles and lasting requirements for ACP clients, including first-party
Workspace access, external-client compatibility, and chat-channel integration.

Keep this document as current product guidance. Fold lasting requirements from completed feature PRDs here;
implementation steps belong in Plans, architectural choices in ADRs, and delivery evidence in Work Records.

**Status:** Working ACP integration with JetBrains AI Chat, the Air plugin, and OpenAB chat workflows\
**Author:** Gandazgul + RunWield Ideator\
**Last Updated:** 2026-11-01

---

<a id="1-objective"></a>

## Objective

Make RunWield usable from external clients through **Agent Client Protocol (ACP)** with the same conversations, Agent
behavior, and Plan workflows available in the TUI.

**Current compatibility (owner confirmed 2026-10-06):** JetBrains AI Chat and the Air plugin can drive RunWield. OpenAB
works end to end with Discord, Slack, and its other supported chat platforms. Other ACP-compatible clients are expected to work
through the same protocol. Internal conformance checklists do not make these working integrations future scope.

The continuing product requirements are:

1. **OpenAB/Telegram compatibility:** one trusted operator can complete and recover a RunWield workflow through
   Telegram, using OpenAB as a replaceable reference ACP client.
2. **Full ACP v1 compliance:** supported capabilities behave according to the protocol and interoperability claims are
   backed by evidence independently of Telegram.

Personal Workspace and ACP share the same user outcome: the owner can continue a saved Session from another screen
without closing an idle client. Neither channel introduces a separate conversation or approval model.

OpenAB is a replaceable validation host for the personal ACP workflow.

<a id="2-problem-statement"></a>

## Problem Statement

RunWield began as a TUI-first product. External-client support must prove more than sending a prompt: users need
progress, structured questions, browser Plan review, execution, validation, cancellation, and useful recovery after
interruption.

The [ACP implementation audit](../acp-implementation-details.md) records current capability coverage and remaining gaps.
Those gaps are delivery work, not permanent product restrictions.

OpenAB is the selected reference chat host because it connects chat channels to ACP. A RunWield-owned multi-channel
gateway is deferred until a demonstrated product need justifies it.

<a id="3-product-decisions"></a>

## Product Decisions

- ACP is the external-client contract; clients should not need bespoke RunWield integrations for ordinary workflows.
- OpenAB is the first reference chat host and remains replaceable. Prefer generic upstream contributions; a passing,
  reviewed contribution branch plus an open PR is sufficient for the first proof.
- OpenAB supports end-to-end personal workflows through Discord and its other supported chats.
- Use standard or generic ACP interactions where supported. Unsupported interactions must be visible rather than
  silently answered.
- Plan review remains in the browser. Telegram delivers the link and reports feedback or approval outcomes.
- Telegram access and Shared Plan links have separate permissions. No account-linking system is required.
- External clients preserve RunWield's execution, worktree, validation, and recovery behavior.
- Interrupted work with uncertain effects requires an informed next action; loading a Session does not authorize blind
  repetition of commands.

<a id="4-architectural-references"></a>

## Architectural References

- [Runtime and adapter boundaries](../adr/010-session-runtime-sibling-adapters-and-acp.md)
- [Session continuity](../adr/014-file-authoritative-session-bundles.md)
- [Protocol coverage and implementation details](../acp-implementation-details.md)

## Capability Requirements

ACP owns protocol access, external-client compatibility, and channel-specific journeys. Shared Session and Plan behavior
is owned by Core; Workspace owns the first-party desktop/browser journeys.
Stage labels below are delivery scope, not new lifecycle states or claims of shipped interoperability.

- [ACP Session access](#acp-session-access)
- [Protocol negotiation and interactions](#protocol-negotiation-and-interactions)
- [Workspace client access](#workspace-client-access) — development Project/Session slices; full workbench target
- [Chat workflow access](#telegram-workflow-access)
- [Interrupted-work recovery](#interrupted-work-recovery)
- [Reference-client portability](#reference-client-portability)
- [Advertised ACP conformance](#advertised-acp-conformance)

<a id="5-product-surface"></a>

### ACP Session access

**Scope and maturity:** Current RunWield ACP Session access. JetBrains AI Chat, the Air plugin, and OpenAB have
working integrations. Reattachment requires a client that can select a live Session ID and leaves the execution
process alive. The existing client evidence does not qualify every client's restart behavior.

**Requirement: Load and continue the same Session through compatible clients.**

`wld acp` and `wld --mode acp` expose RunWield to ACP clients. The core experience includes Session creation, discovery, and
loading, text and resource-link prompts, cancellation, closing, history replay, Agent and tool progress, usage, Plan
links, advertised slash commands, and structured questions. ACP executes all shared slash commands except `/copy`,
`/theme`, `/quit`, `/exit`, `/new`, `/resume`, and `/login`. A bare `/agent` opens Agent selection and is never routed
as a model request. Compatibility documentation must clearly state the capabilities actually available. A Background
Task may finish or a timer may fire after an ACP prompt response has ended: the same live ACP Session emits later updates
without a second client prompt or another response to the original request. Task limits and process-local ownership
follow [Core Background tasks](runwield-core-prd.md#background-tasks); loading after process exit restores saved
history, not a running task.

**Requirement: Distinguish saved history from live work.** `session/list` returns saved-history entries and separate
entries for reachable live operations. The RunWield metadata identifies their shared saved Session ID and the live
execution and operation. On a saved ID, `session/load` opens an independent context and replays history before the
response; `session/resume` opens without replay. An already-bound ID keeps its binding. Stable saved IDs and Pi aliases
remain usable. Use `session/new` with `_meta.runwield.persistedSessionId` for another independent context with a fresh ACP
ID, including on the same connection. Saved-history opens use normal MCP setup and do not wait for other agents.

**Requirement: Detach on connection loss and reconnect to the chosen execution.** An ACP disconnect removes that
client's updates and question presentation. The execution keeps its pending questions, shell watchers, read-only
background delegates, one-shot timers, and work already underway. When input to the owning `wld acp` process closes,
the host cancels recurring timers and discards undelivered recurring wakes before waiting for work to settle. The
host rejects new recurring timers during drain, including in replacement Sessions. Loss of a secondary observer does
not start drain. An idle host exits; a detached host exits after its work settles. Several clients can attach
without taking exclusive control. Use `session/resume` with the selected live ID to receive current state, pending
questions, new updates, and the final outcome. RunWield also accepts that live ID in `session/load` as a live attachment
without saved-history replay. Both preserve the running Agent, model, thinking level, and MCP tools. A live attachment
reports the current settings as read-only and rejects MCP overrides. Prompt input answers the pending question or
steers the selected execution; it does not start an independent agent.

Delivery failure alone does not answer or cancel a question. Attachment does not replay missed tokens or the original
request, and the final outcome arrives as an update. If the live target ends or its process dies, report unavailability.
Saved history remains available through its saved ID. Explicit cancellation, Session close, and process shutdown remain
stop actions.

**Requirement: Treat ACP deletion as reversible archive.** `session/delete` resolves the requested ID to the stable
saved Session and changes visibility without stopping or waiting for work or removing live bindings. Successful,
repeated, or unknown-ID deletion returns `{}`; a persistence failure returns an error. Ordinary saved lists omit
archived Sessions. A running agent can remain reachable, and explicit load does not unarchive the Session.
[Workspace Project settings](runwield-workspace-prd.md#project-access-and-navigation) offers Unarchive. `session/close`
stops/releases the selected live binding without archiving the saved Session.

**Requirement: Select models and reasoning levels through the client's native controls.**

New and loaded ACP Sessions expose the available models and active selection through standard `configOptions`.
Reasoning-capable models also expose the current reasoning level through the standard `thought_level` category.
`session/set_config_option` applies either choice to the same Session without making a model request or changing
defaults for future Sessions. Model, Agent, and reasoning changes keep the complete client selection current. Models
without reasoning support do not expose a reasoning selector. After a provider failure settles, the user can select an
available alternative and continue the conversation.

Shared requirements: [Core Session continuity](runwield-core-prd.md#session-continuity),
[Plan review](runwield-core-prd.md#plan-review),
[execution and recovery](runwield-core-prd.md#execution-validation-and-recovery), and
[local workflow metrics](runwield-core-prd.md#usage-measurement-and-export-id-prefix-core-usage). ACP adapts these outcomes rather than
defining another lifecycle.

**Acceptance scenarios:**

- Given JetBrains AI Chat or the Air plugin configured to use `wld acp`, the user can drive RunWield workflows from that
  client while retaining RunWield planning, review, execution, and validation.
- Given OpenAB connected to Discord or another supported chat platform, the user can complete the RunWield workflow end
  to end from that chat, following browser review links when needed.
- Given a no-form ACP chat client and two saved Plans, `/load-plan` (or its `/load-plans` alias) lists numbered Plan
  choices in chat without a loopback question link or form request. Replying `2` loads the second Plan and shows its action menu.
  This also works when OpenAB sends a separate `openab.sender.v1` sender-context block before the numeric reply. Replying
  `View plan details` shows the summary and menu again. Replying `Cancel` ends the command without changing the Plan
  file; a later ordinary prompt reaches the model.
- Given `/load-plan` starts an Agent turn through Resume planning, its `user_interview` questions arrive in chat and
  replies reach the same waiting tool with the interview answer rules.
- Given `/agent` in a no-form client, replying with the exact value `guide` switches to Guide, sends one Agent-change
  notice, and updates the native configuration selection. `/model` and other command menus use the same chat path.
- Given another ACP-compatible client, ordinary workflows use the advertised protocol without a client-specific fork.
- Given a mapped or persisted ACP Session ID, when the client sends `session/delete`, it receives `{}` and the owning
  stable Session is archived with all transcript segments and Plan Associations intact. Repeating the request or
  deleting an unknown ID also returns `{}`.
- Given two live agents for the same saved Session, `session/delete` hides its saved row without stopping either agent.
  Explicit loading still opens saved history. `session/close` stops the selected live execution without archiving it.
- Given a saved-history entry, load replays saved history and resume does not. `session/new` with the saved ID returns a
  fresh binding and starts no work until the client sends input. Two bindings can run before either finishes.
- Given a disconnected client and a living agent waiting on a question, a later client can attach and answer the same
  question. Another client can remain attached. The final outcome is an update; no response is sent for the old request.
- Given a live ID for an ended operation, load or resume reports unavailability. It does not reopen saved history or
  repeat work.
- Given a Session created through ACP, when the process exits and a compatible client loads the returned Session
  identifier, it reaches the same saved conversation. A later `session/load` using the stable RunWield Session ID
  returned in the load response restores the same conversation from the same Project without a transcript path.
- Given the same Session open in an idle TUI, when an ACP client continues it, the open screen does not reserve it or
  create another conversation.
- When a client receives Plan links without RunWield-specific presentation metadata, the ordinary text links remain
  usable.
- Given a live Plan review, when the ACP client sends `/plan-review`, the response includes its current browser link as
  text when available, or reports that it is starting, rather than opening a second review. Given an idle Session with a
  previous review, the same command requests a new review of the current saved Plan under
  [Core Plan review](runwield-core-prd.md#plan-review), not a replay of a pending interaction.
- Given no previous review, busy work, or a missing, replaced, or ineligible Plan, when the ACP client requests
  `/plan-review`, it receives an explanation instead of an automatic approval or a stale review link.
- Given a new or reloaded Session in Discord through OpenAB, `/models` presents model choices and the current model.
  Selecting a model makes the next message use it in that same conversation, including after a provider limit error.
- An invalid model or reasoning choice, an unsupported reasoning choice, or a choice submitted during an active turn
  fails visibly without changing the Session configuration.
- Given a reasoning-capable model, when the user selects a reasoning level, the next message uses it in the same
  conversation and the choice remains current after reload.
- When `/model`, an Agent switch, or a reasoning change updates the active Session, the client receives the complete
  current selection.
- Given an ACP Agent starts a Background Task, when its original `session/prompt` ends before the task, the client
  receives the later result as updates in that same live Session without sending another prompt. Reopening the Session
  in a new process restores delivered history but does not restart the task.
- Given a recurring timer and a one-shot timer, closing input to their `wld acp` host stops recurring wakes, including
  undelivered wakes. The one-shot result still reaches the Agent, and the process exits when finite work settles.
  An Agent still working during drain cannot start a new recurring timer.
- Given slash commands or agent turns executed via ACP with `workflowMetrics` enabled, RunWield records ordered command
  and execution observations under the primary project without sending metrics payload bytes over the ACP client
  protocol.

<a id="63-acp-compatibility-requirements"></a>

### Protocol negotiation and interactions

**Scope and maturity:** Current interactions support working external-client and OpenAB workflows. The dated
implementation audit retains technical observations, not a pending gate for user-facing availability.

**Requirement: Negotiate capabilities and settle interactions truthfully.**

Stage 1 proves the reference journey through the shared Session experience. Protocol requirements include:

- The standard `sessionId` returned by `session/new` remains loadable after the `wld acp` process exits and maps to the
  same saved RunWield Session.
- `initialize` negotiates the supported protocol version instead of echoing unsupported versions.
- Session creation and loading reject malformed MCP server configuration with an invalid-parameters error. They do
  not silently discard requested tools and report success.
- `usage_update.cost` uses the ACP cost object shape with cumulative USD Session cost. `usage_update.used` and `size`
  come from the Runtime's exact current context usage and effective capacity. If either value is unknown, RunWield does
  not send a context update or substitute a local estimate.
- ACP supports continuing the same saved Session used in TUI or Workspace. An idle open client does not prevent another
  client from continuing it. If work is currently running, the client reports that state without losing the user's
  input. Session storage and writer coordination follow ADR-015.
- Cancellation waits for Runtime settlement and final mapped updates before `session/prompt` returns `cancelled`.
  Cancelling a live Session also stops its owned Background Tasks; it does not send a late generated result turn.
- ACP sends `available_commands_update` for enabled built-ins, prompt templates, and Skills. Built-in names and aliases
  have precedence over prompt resources, including built-ins unavailable on ACP.
- Clients that advertise `clientCapabilities.elicitation.form` receive native forms for select, text, and approval
  interactions before any chat fallback. Without forms, these interactions, including all command menus and workflow
  questions, appear as chat messages answered by the next user message. No OpenAB form contribution is required.
- Pair Execution uses ordinary ACP prompt turns and messages, not form elicitation. A checkpoint report ends one ACP
  request; questions and a later natural-language decision continue the same saved Session and execution context.
- Each no-form chat question ends its ACP request with `end_turn` while the Runtime command or tool and Session writer
  lock stay live. The next prompt answers through the existing broker, not a new Agent turn. A lost process requires
  retry.
- Non-interview select and approval menus accept a number in range or a unique exact option label or value, trimmed and
  matched case-insensitively. A reply of `cancel` cancels the menu only when no option matches it. An invalid or ambiguous
  reply, including a slash command, leaves the menu waiting and repeats it with the reply rule. Approvals with no
  supplied options show Yes and No for accept and decline; approval choices retain their defined accept/cancel meaning.
- Chat replies exclude standalone `<sender_context>` text blocks that contain valid `openab.sender.v1` JSON metadata.
  Metadata alone, malformed metadata, multiple conflicting answers, and unsupported attachments do not select a menu option.
- Non-interview text questions accept nonblank text. `cancel` is ordinary text, not menu cancellation. Blank input and
  unsupported attachments do not answer chat questions.
- `user_interview` rules stay distinct: a number or unique exact label selects an option; other meaningful text selects
  Other with its full text. Bare Other gets one text follow-up. Blank required input and unsupported attachments do not
  answer. `cancel` remains an ordinary interview answer, not a cancellation word.
- Form cancellation, decline, and presentation failure settle the pending interaction so the same Session can accept
  another message without a manual cancel or reset. Multiple-choice forms preserve their labeled choices.
- Choice interviews include an optional Other-answer text field in the same ACP form. Selecting Other uses that text and
  requires a nonempty answer; selecting a listed choice ignores the text field.
- Unsupported interaction capabilities fail visibly and safely rather than selecting a default.
- Plan, Code, and Artifact Review keep browser review links. Artifact Review feedback, including empty acceptance,
  keeps its browser question page even when forms are supported. These review decisions do not use the generic chat
  fallback. Review links remain useful as normal text even when a client ignores `_meta.runwield` enhancements.
- Agent notices follow [Core conversation behavior](runwield-core-prd.md#tui-conversation): announce a real Agent switch
  once, without repeating it for activation, commands, or same-Agent rebuilds.
- Black-box compatibility coverage exercises the actual ACP wire behavior OpenAB depends on.

**Requirement: Admit mid-turn steering through the shared Runtime.**

RunWield supports `_session/steering` following Claude's ACP adapter extension, not an ACP v1 standard. Initialization
advertises top-level `_meta.steering.supported: true`. A supporting client can send steering without waiting for the
running prompt. Input uses ordinary ACP content conversion and the same Runtime steering owner as TUI and Workspace,
including Agent Handoff delivery.

`injected` confirms admission, not model consumption. A consumed message appears as `user_message_chunk`; its answer
uses a new assistant message ID and completes within the original prompt. Idle steering always returns
`promptRequired` with `noRunningTurn`, without queueing or delivering input. A waiting no-form question instead returns
`promptRequired` with `questionPending`, so the next ordinary prompt answers it. RunWield does not start a detached turn
from steering. Invalid parameters, unknown Sessions, and failed delivery return errors rather than claiming admission.
A waiting question takes precedence over slash-command detection; otherwise slash commands return errors. Normal
overlapping-prompt rejection and cancellation settlement remain unchanged.

OpenAB's immediate steering delivery and Discord reply placement are target client behavior; support for the extension
in RunWield does not establish OpenAB interoperability.

**Acceptance scenarios:**

- Initialization advertises steering at top-level `_meta.steering.supported` in a schema-valid response.
- Given a running ACP turn, steering returns `injected` before the original prompt settles. The next model request
  includes the correction once, chat shows one consumed user message, and a new assistant message ID carries the reply
  before the original prompt ends.
- Given an idle Session, steering returns `promptRequired` with `noRunningTurn` and makes no model request. A later
  ordinary prompt delivers the same input once.
- Given a waiting no-form interview, steering returns `promptRequired` with `questionPending` without bypassing the
  question. A later ordinary prompt answers it.
- Empty prompt arrays, missing Session IDs, unsupported idle behavior, and unknown or closed Sessions fail visibly
  without delivering their text to the model. Slash commands also fail unless a waiting question owns the reply.
- When a client requests an unsupported protocol version, initialization negotiates supported behavior instead of
  pretending that version is supported.
- Given a no-form ACP client, when `user_interview` asks three questions, each reaches chat before its ACP response.
  Later prompts answer them in order without another Agent turn. The same tool returns ordered typed answers, including
  full Other and text answers. Defaults do not answer for the user.
- Given a no-form select, text, or approval question, it appears in chat without a loopback question URL. A later user
  message answers that same live interaction. Plan, Code, and Artifact Review still use browser links, and Artifact
  Review feedback still uses its browser question page.
- Given a waiting Plan picker, replies `9` (out of range), `banana`, and `/agent` each produce one did-not-match message
  that repeats the menu and reply rule. A later `1` still loads the first Plan. Case and surrounding whitespace do not
  prevent an exact unique label or value match; ambiguous matches do not select an option.
- Given a menu with no option matching `cancel`, replying `cancel` settles it as canceled without selecting a default.
  A matching Cancel option instead keeps that option's meaning. Text and interview questions treat `cancel` as an
  ordinary answer. With workflow metrics enabled, a canceled command records `canceled` when it settles.
- Given `/model` with no argument and workflow metrics enabled, opening the selector records `opened`. A successful
  selection records `dispatched` before the successful finish, updates client model options, and changes the next turn's model.
- Given a waiting command menu, `session/cancel` settles the command before another prompt can start. The next ordinary
  prompt is accepted, and enabled workflow metrics record the command outcome as `canceled`.
- Given a no-form approval with no supplied options, the menu shows Yes and No; replies `1` and `2` map to accept and
  decline. Given a non-interview text question, a nonblank reply answers it; blank input and attachments leave it waiting.
- Given a client advertising forms, `/load-plan` uses `elicitation/create` for its Plan picker without chat menu text.
  Native interview forms retain their optional Other-answer field.
- When the user cancels a live turn, final updates and cancellation settle before the turn is reported available for
  another request. A task result that arrives after cancellation does not produce a new ACP turn.
- Given a result-driven ACP turn after the previous prompt returned, its updates and any required interaction use the
  same Session protocol channel; no extra response is sent for the earlier prompt, and task output cannot supply a user
  answer to an interaction.
- When a user cancels or declines an interview form, or the client reports that it expired, the pending turn settles and
  an ordinary follow-up message receives a response in the same Session.
- When an interview asks a multiple-choice or yes/no question, the form presents the supplied choices, Other, and an
  optional Other-answer field. Submitting Other with text returns that answer without a second form; submitting a listed
  choice ignores stray Other text. Blank Other submissions record no answer.
- When the client displays usage, `used` includes the Runtime's current context tokens, including cache counts, and
  `size` is the effective context window. After compaction or another unknown state, no estimated or false full-window
  update appears; a later exact Runtime value restores the update.
- When the client displays cost, the advertised ACP shape and cumulative USD Session cost are accurate.
- Given Pair Execution through ACP, the increment report returns `end_turn`. Later prompt requests can discuss it and
  then resolve it without a Pair form; final completion still requires a later accepted user turn.

### Workspace client access

**Scenario ID prefix:** `ACP-WORKSPACE`.

**Scope and maturity:** The source-development desktop Session client controls a separate source `wld acp` subprocess
through a persistent SDK 2.15.0 / ACP v1 connection. Discovery, passive paged history, images, configuration, unsent
queues, steering, form answers, Stop, and reversible archive use an explicit Core-admitted Project binding. The version 1 Workspace Project group
implements list, open, register, relink, enable/disable, remove, and rescan on that same connection. Version 1 Session extensions supply history, snapshots, options, semantic commands, configuration, answers, and
Unarchive, acknowledged owned-work drain, and read-only submission receipt resolution. Multiple independent Session
bindings share one connection; selecting a view never changes another binding. Full-workbench parity remains a target. See
[Desktop Workspace](runwield-workspace-prd.md#desktop-workspace), accepted
[ADR-020](../adr/020-electron-workspace-acp-client.md), and the
[protocol baseline and capability inventory](../desktop-workbench-contract.md).

Shared UI serves desktop now and future hosted SaaS. The old local browser workbench delegates reusable history and continuation to Core and remains supported during
this child; it will not be migrated to ACP. Standalone question, review, and
document hosts and Plan sharing survive the later cutover. Remote access and hosted identity remain future scope.

**Requirement: Carry the full workbench through the runtime contract.** A Workspace client can discover admitted
Projects and saved Sessions, read bounded history and current observations, converse, configure supported choices,
answer interactions, and perform revision-checked artifact/review/workflow operations without hosting Core execution
or writing canonical lifecycle state itself. Existing Core services own validation, access checks, request receipts,
persistence, and recovery. Browser and desktop use the same protocol semantics. The future workbench uses
[ACP Session access](#acp-session-access) to distinguish saved opens from live attachments; no client claims exclusive
Session control.

**Requirement: Prefer standard ACP and negotiate the remainder.** Use standard capabilities where they cover an
operation, including Session discovery when supported by the selected baseline. Remaining workbench features are
explicitly advertised, versioned extensions. Missing required capabilities are explained before dependent mutations.
Extensions that anticipate ACP v2 follow its semantics where practical while v1 interoperability remains supported;
draft alignment is not a v2 conformance claim. No client must understand Workspace extensions for ordinary ACP work.

Workspace opt-in fixes admission policy for the connection. Core issues its identity and checks connection,
registration, and canonical-root agreement on Session operations, plus saved-Session membership on load. Missing or
stale metadata cannot fall back to ordinary cwd access. Disabled, removed, relinked, or unavailable roots refuse new
effects; owned Stop/close can still settle work with its original binding. Project management uses registration IDs,
so unavailable roots remain manageable. A picker or launch argument is only a candidate. Ordinary external ACP
clients retain registration-free cwd behavior. Exact payloads and structured refusals are in the
[Project protocol contract](../desktop-workbench-contract.md#workspace-project-protocol-version-1).

Current Session reads carry Core-issued context and durable identity; new work carries context and request identity
before a saved ID exists. Wire IDs, JSON-RPC IDs, and durable receipt IDs remain distinct. Receipt-backed mutations
replay identical recorded outcomes without a second effect and reject conflicting content; retries must pass current
admission. Applicable generation checks reject stale writes. Configure exposes committed versus staged choices;
Agent/model changes during local work stage until settlement, while supported thinking changes can apply immediately.
Independent per-Project read contexts never change the bound execution context. Each parallel binding retains its
own Project, question, configuration, queue, and observation cursor.

A separate Plans v1 opt-in adds saved board and detail reads, revision-bound body saves, and typed Plan Review in the
negotiated client. Core binds a decision to the Project, Session, operation, interaction, displayed revision, and
selected member. Ordinary ACP and TUI retain standalone review. See the
[Plans protocol contract](../desktop-workbench-contract.md#workspace-plans-protocol-version-1).

Code Review v1 is a separate opt-in. It opens workflow Code Review in the negotiated client and binds source reads
and decisions to the displayed comparison. A receipt lookup never submits a decision. Connections without Code
Review v1 keep their existing Code Review transport. Artifact Review keeps its existing transport for all connections.
See the [Code Review protocol contract](../desktop-workbench-contract.md#workspace-code-review-protocol-version-1).

Workflow v1 is a separate opt-in. It adds passive Plan progress, revision-bound workflow actions, and a read-only
action receipt lookup. Every operation checks the admitted Project and any supplied Plan-to-Session association.
Review Plan opens a review; only Approve & Run starts execution. Lifecycle actions share Core writer and worktree
checks with or without a Session. See the [Workflow protocol contract](../desktop-workbench-contract.md#workspace-workflow-protocol-version-1).

Negotiated standard `session/close` awaits Core settlement and returns evidence in Workspace response metadata.
The version 1 `drain` extension takes an empty request and waits for all work this continuation owner owns, including
retained Background Tasks. Both paths preserve another TUI/browser owner's observed work. Drain blocks dispatch and
shares one in-flight operation. Only canonical generation and activation evidence can report `settled`; missing or
unknown evidence reports `unsettled`. A cancel notification or dead pipe is not an acknowledgement of settlement.
Ordinary external ACP clients do not need these extensions.

Standard list defaults to 30 with maximum 100. History is bounded to 200 events; observation retains at most 500 events
and trims against a 2 MiB serialized-operation budget, preserving a bounded tail of oversized live deltas until
canonical history supplies the full settled text. Opaque cursors bind their query/Session; history cursors also
bind generation. Gaps include event eviction between polls, detected by monotonic event sequence rather than retained
count alone. Gaps or generation changes refresh canonical history, not effects. The client observes idle and
cross-owner work, including background results after foreground return. Exact named schemas and input limits are in
the [Session protocol contract](../desktop-workbench-contract.md#workspace-session-protocol-version-1).

Current semantic commands use a bound wire Session and Core's Workspace registry, not model prompt text. Agent/model
selection routes through existing configuration; help/context return system text. Unsupported or busy commands fail
visibly. Shared question views retain text defaults and choice descriptions without submitting an implicit answer.

**Requirement: Recover observations without repeating effects.** A client can rebuild a current view after a dropped
subscription or process interruption. Stable runtime/Project/Session identity and authoritative revisions prevent
cross-host aliasing, stale decisions, and duplicate effects. Transport reconnect never independently grants permission
to replay a prompt or workflow action. File and review resources stay scoped to the selected runtime.

Current local recovery loads fresh snapshots/history for every binding before applying observations. Delayed results
from old connections, bindings, or read epochs cannot move generations backwards. Snapshot reconciliation retains
questions, staged configuration, Session information, and Core queued messages without confusing them with unsent
client intent. `eventsAfterGeneration` identifies the commit boundary of an operation's live buffer; history beyond
that generation replaces those events instead of duplicating their text.

The negotiated `resolveSubmission` read accepts original request identity, kind, expected generation, admitted context,
and a durable Session ID except for bootstrap. It accepts no input payload and cannot create or execute work. It returns
`accepted` with recorded evidence, `no_receipt`, or `unknown`. Accepted is not itself a success claim. Recovery never
resubmits input; a deliberate Send with no receipt retains the original identity and admission checks. Unknown or
unproven accepted outcomes remain uncertain and wait for deliberate new continuation input. Exact schemas and close
metadata are in the [local lifetime contract](../desktop-workbench-contract.md#window-lifetime-quit-and-recovery).
Desktop private draft retention and native Quit behavior belong to
[Desktop Workspace](runwield-workspace-prd.md#desktop-workspace).

**Requirement: Distinguish authentication domains.** Core model-provider configuration is independent of a future
Workspace account and of remote-host trust. Local ACP use does not require hosted Workspace identity. Runtime network
transport, authentication, and disconnect semantics are separately specified before claiming remote support.
Current desktop model work reads existing Core credentials and global/Project/linked-worktree defaults in place.
Missing setup directs users to external `wld login`, then restart; no credentials enter renderer views or storage.
In-app setup belongs to child 10.
Provider-independent history and Archived Sessions are implemented in source by
child 3, not a model-dependent load workaround.
History and negotiated load remain passive even for archived Sessions; model work checks its actual prerequisite.

**Acceptance scenarios:**

- **ACP-WORKSPACE-1:** An opted-in connection answers the displayed Plan review once. Stale or foreign evidence
  changes no Plan. A lost reply can be looked up without resubmitting the decision. An ordinary connection keeps
  standalone review.

- **ACP-WORKSPACE-2:** A Workflow v1 client applies a workflow action once to the displayed Plan revision. A lost
  reply can be resolved without replay, and an ordinary ACP connection keeps its existing behavior.

- **ACP-WORKSPACE-3:** A Code Review v1 client decides the displayed review once. Core refuses stale or foreign
  input. A lost reply can be resolved without replay, and ordinary ACP keeps standalone review.

- **Current development slice:** List Projects without a model or registration. Register/relink requires bound consent
  for protected directories before writes. Manage missing/disabled roots by ID; removal preserves files and history.
- **Current development slice:** A raw opted-in ACP request with missing, foreign, stale, disabled, or mismatched
  Project context fails before effects. Load rejects another Project's saved Session; owned Stop/close still settles
  after access withdrawal. A separate ordinary ACP connection continues without registration.
- **Current development slice:** Unsupported Workspace versions fail before mutation and cannot fall back. ACP/shared
  runtime code has no executable import path into Workspace server modules; browser adapters use shared Core owners.
- **Current development slice:** Existing Core defaults and credentials drive model work without rewritten settings.
  Missing defaults explain external setup and leave Project management usable, not gated by Workspace identity.
- **Current development slice:** A native desktop client streams a real source-runtime turn, returns an exact choice
  and optional Other text through the pending form request, stops a held stream or question, then accepts another turn.
  Main launches the checkout runtime, not a global CLI; neither main nor shared UI constructs `SessionRuntime`.
- **Current development slice:** Close and reopen the process, load a known ID, and continue the same committed history.
  Replay arriving before the load response is retained once. Connection loss shows interruption and does not replay input.
- **Current development slice:** Stop or Close during a pending non-turn command form cancels its client request and
  settles the command before availability is reported. This does not expand request-context cancellation semantics.
- **Current development slice:** Incompatible peers fail before dependent new/load/prompt mutations; unsupported forms
  fail visibly. These checks do not establish full ACP conformance. Scoped evidence is in the
  [engineering contract](../desktop-workbench-contract.md#acceptance-evidence).
- **Full-workbench target:** A desktop client completes Session and integrated Plan review through the runtime contract
  without hosting Core execution or mutating canonical workflow state itself.
- **Current development slice:** Discover active/archived Sessions without credentials, page committed history and
  current configuration, open archived history without Unarchive, and explicitly restore its same identity.
- **Current development slice:** Retry identical continuation receipts across process restart without repeating a
  provider turn; reject conflicting content, stale generations, malformed images, and wrong-Project requests.
- **Current development slice:** Read another Project during a question without retargeting the bound answer/draft or
  local unsent queue. Queue dispatch submits once when available; rejected input remains editable.
- **Current development slice:** Repeated/gapped observations refresh canonical history once per identity; retained
  background work remains stoppable after foreground return. A separate Runtime ownership harness checks cross-process
  continuity/configuration and writer exclusion. A separate headed macOS arm64 source check ran the full TUI under a
  PTY: desktop continued while TUI was idle, TUI selected Engineer and continued, and idle desktop observed both once
  without losing its unsent draft. This used a controlled provider, not installed qualification.
- **Current development slice:** Bind Sessions in two Projects and two in one Project. Concurrent work and questions
  keep their destination during navigation; ordinary writer admission still excludes a second writer per operation.
- **Current development slice:** Negotiated Close and drain wait for owned turn/background settlement, report canonical
  evidence, and leave another continuation owner's work running. Failed or unknown evidence cannot permit disposal.
- **Current development slice:** After runtime Restart or main relaunch, resolve original receipt identities without a
  prompt payload. Restore unsent queues without dispatch. Accepted outcomes do not repeat effects; unknown outcomes
  remain uncertain. Ordinary external ACP behavior stays available without Workspace negotiation.
- **Current development slice:** Evict events while a client falls behind without changing retained count; the sequence
  reports a gap. Delay history/snapshot replies across a newer generation or binding replacement; newer state wins.
  Once history crosses `eventsAfterGeneration`, even a delayed prompt response cannot duplicate live transcript text.
- **Evidence limit:** Native tests and headed macOS arm64 source checks cover parallel Sessions, window/process
  recovery, restored intent without replay, native Quit choices and settlement, Dock activation, and OS shortcuts.
  See the [source evidence](../desktop-workbench-contract.md#window-and-process-source-evidence) and
  [headed record](../desktop-workbench-contract.md#window-and-process-headed-checks-macos-arm64-source-build).
  These checks do not qualify an installed app or Windows/Linux behavior.
- **Sibling targets:** Integrated review/workflow parity, provider setup, hosted identity, remote runtime, browser
  retirement, updater installation, unattended service, and installed-platform qualification are not established by
  this slice.
- A desktop and a browser client complete the same Session and Plan review through real ACP connections; their hosts
  do not construct `SessionRuntime` or mutate canonical workflow state outside the runtime contract.
- A client discovers saved Sessions, reads bounded history, and starts an independent agent while the same Session is
  open in the TUI. It can separately attach to a chosen live operation and see that operation's current settings.
- An older runtime lacks a required workbench capability; the client explains incompatibility and sends no dependent
  mutation. An ordinary external ACP client continues working without the extension.
- A duplicate action, stale revision, or wrong-Project Session reference receives the same authoritative rejection or
  recorded result through either UI host, without a second execution.
- After lost observations, the client refreshes current evidence without duplicated transcript entries or replaying
  uncertain work. Provider setup failures identify provider setup rather than demanding Workspace cloud sign-in.

<a id="62-required-user-journey"></a>

### Chat workflow access

**Local canonical access:** Ordinary local/manual-SSH entry uses Core’s personal Project store, including an empty
store. New authoring submits Markdown prose and typed definition facts; hosts do not write protected metadata or rely
on checkout Plan copies. Read and review operations revalidate their own Project/action/revision authority. Restricted
hosts continue through authorized Plan and Work Record operations without requiring arbitrary home-directory access.
Managed-remote ownership activation remains deferred; its current admitted contract is preserved.

**Acceptance:** A Plan imported or authored through one local surface is the same ID and current revision when read
from another. Unimported checkout documents remain invisible and stale action evidence cannot authorize a save.

**Internally admitted package path:** The existing ACP Session workflow reads the same Core home Plan as Workspace and
the terminal workflow. Protocol `session/new` and `session/prompt` with `/load-plan` expose the current document after a
Core edit. ACP keeps reasoning and canonical reads inside Core; it does not require the client to read home Plan files.
Connect MCP document tools are a separate carrier, not new ACP methods. Existing capability negotiation and client
permission contracts remain unchanged. No client-root grant is inferred from package presence. Ordinary local and manual-SSH requests admit the personal Project store without changing client permission grants.

**Acceptance:** Load an admitted Plan through the ACP protocol and view its details after another Core surface edits
it with client filesystem capabilities disabled; the displayed text must be current without a client filesystem or
permission request. An invalid Session request returns no Plan content and leaves canonical bytes unchanged. No
repository Plan mirror may become authoritative.

**Scope and maturity:** Working end-to-end personal workflows through OpenAB with Discord and its other supported chat
platforms, confirmed by the owner on 2026-10-06. The Telegram journey below is a representative channel scenario, not a
restriction on currently working channels.

**Requirement: Carry the authorized operator through the shared Plan workflow.**

The authorized operator can reach the same RunWield planning, review, execution, and validation workflow through
Telegram. Plan review remains in the browser; Telegram supplies useful links, progress, questions, and outcomes. Channel
access and Shared Plan permissions remain independent.

#### Telegram workflow access

The representative chat workflow lets the operator:

1. Submit a bounded FEATURE User Request in Telegram.
2. Start a new RunWield Session or reload the durable Session associated with the chat.
3. Receive streamed Agent messages, tool progress, relevant status, and actionable failure information.
4. Answer select, text, and approval questions, including command menus, through native forms when supported or chat
   otherwise, following the [interaction reply rules](#protocol-negotiation-and-interactions). Browser reviews and the
   Artifact Review feedback question remain separate.
5. Receive the public Shared Plan URL in Telegram.
6. Submit Feedback or approve the Plan in Plannotator.
7. Resume the same Session after approval and execute the Plan in a RunWield-owned worktree.
8. Receive execution and Workflow Validation progress and the terminal outcome in Telegram.
9. Cancel a live turn and receive its settled final updates before the turn is considered available again.
10. Restart OpenAB or `wld acp`, reload the same durable session, and continue without losing settled conversation
    history.
11. Recover safely when the process fails during Plan execution.

**Acceptance scenarios:**

- Given an unauthorized Telegram user, when they contact the bot, they cannot start or mutate the configured RunWield
  Session.
- Given the allowed operator, when they follow a Plan link and submit feedback or approval in the browser, the same
  waiting Session receives the outcome without account linking.
- When a bounded planned change completes its checks and delivery, Telegram reports the actual outcome rather than
  treating an Agent’s completion message as verification.

<a id="64-recovery-and-retry-requirement"></a>

### Interrupted-work recovery

**Scope and maturity:** Shared recovery requirements apply to current ACP workflows.

**Requirement: Preserve partial work and avoid uncertain replay.**

After a process failure, the user can reopen saved history and see whether associated Plan work was interrupted.
RunWield preserves partial work and automatically reconciles its own locks, settings, storage, and Plan synchronization.
It offers applicable actions such as continue, reopen for review, hold, or deliberately abandon. Only unresolved
external uncertainty or a consequential user decision requires the operator's choice; internal repair stays hidden.

The [Core completion requirement](runwield-core-prd.md#execution-validation-and-recovery) applies through ACP: confirmed
publication or deliberate abandonment are the only delivery conclusions. Protocol turn cancellation, process loss,
failed attempts, and retry limits do not abandon the workflow.

Continuing uses the current Plan and preserved work. It must not silently delete changes, repeat uncertain operations,
or submit a duplicate request. If the process handling a live question has stopped, explain that the question needs to
be retried. Exact continuation of an interrupted token, tool call, or command is outside this promise.

**Acceptance scenarios:**

- When OpenAB and RunWield restart between settled turns, the chat can return to the same saved Session and history.
- When execution is interrupted, reopening preserves partial work and automatically reconciles available evidence;
  remaining external uncertainty requires an informed choice without blindly repeating a command or deleting changes.
- When the process handling a live question is gone, the client explains the need to retry while retaining saved
  conversation.

<a id="65-openab-contribution-policy"></a>

### Reference-client portability

**Scope and maturity:** Current interoperability principle for working ACP clients.

**Requirement: Prove compatibility without permanent client-specific dependence.**

The `user_interview` chat path needs no OpenAB contribution branch or merge. Other Stage 1 gaps may still need generic
upstream changes. Stage 1 does not depend on maintainer merge timing. Completion of the broader reference journey
requires:

- an upstream PR for the required generic compatibility work;
- a passing integration pinned to a reviewed OpenAB contribution branch or commit;
- no permanent RunWield-maintained fork;
- a documented tested OpenAB version or commit.

OpenAB's current permission-request behavior is a broader security concern because it can automatically select
permissive responses. RunWield currently emits no ACP `session/request_permission` requests; its workflow interactions
use elicitation instead. Stage 1 must verify that the reference flow never enters the automatic permission path and must
not claim safe general permission brokerage. Interactive, deny-by-default permission handling should be offered upstream
separately and becomes a blocker if RunWield begins emitting standard ACP permission requests.

**Acceptance scenarios:**

- Given a passing reviewed OpenAB contribution commit and an open upstream PR, when the Stage 1 proof is assessed,
  upstream merge timing alone does not block it.
- When another conforming ACP client uses RunWield, it does not require OpenAB-specific behavior for ordinary advertised
  capabilities.
- Given the Stage 1 permission limitation, when the reference journey runs, it never enters automatic permission
  approval; documentation does not claim general safe permission brokerage.

<a id="7-stage-2--full-acp-v1-compliance"></a>

### Advertised ACP conformance

**Scope and maturity:** Stage 2 target; optional extensions and later channels are separately scoped.

**Requirement: Back advertised protocol behavior with interoperability evidence.**

Full ACP v1 compliance covers every required behavior for the capabilities RunWield advertises, including stdio MCP
support, protocol negotiation, authentication, notifications, usage, and cancellation. Verify interoperability with more
than one ACP client and keep public claims aligned with evidence.

Current conformance evidence and unfinished checks belong in the
[implementation audit](../acp-implementation-details.md), not a second checklist here. Protocol hardening can proceed
independently of the Telegram proof.

Additional roots, rich media, embedded resources, and client filesystem or terminal delegation should
be evaluated on user value. Compliance does not require advertising unsupported options.

The CLI advertises `sessionCapabilities.list`, `resume`, `close`, and `delete`, plus `loadSession: true`. Its
implemented-method metadata lists the available calls. [ACP Session access](#acp-session-access) defines the
RunWield-specific distinctions between saved history and live targets and between archive and Stop.

RunWield currently advertises ACP image prompts. ACP image blocks use the shared Session image path: vision-capable
models receive the image directly, while text-only models can inspect the persisted attachment through `see_image` when
`visionFallback.model` is configured.

**Acceptance scenarios:**

- When a client initializes the CLI server, list, resume, and delete are advertised. Listing distinguishes saved and
  live targets, resume does not replay saved history, and archive returns an empty result on success.
- When RunWield advertises a capability, its required protocol behavior passes interoperability checks with more than
  one client before full compliance is claimed.
- When `session/new` or `session/load` receives a non-array MCP configuration, a stdio definition missing its required
  environment array, or an unsupported transport, it returns invalid parameters before creating or loading a Session.
- When an optional capability is unsupported, it is not advertised merely to satisfy a checklist; public coverage
  remains aligned with evidence.
- When an ACP client sends an image prompt, a vision-capable model receives the image. A text-only model with a
  configured vision fallback receives a persisted attachment reference and can inspect it with `see_image`.

## Historical Stage 1 Delivery Environment

The original Telegram-focused proof used the following environment. This is historical planning context, not a limit on
current JetBrains, Air, or OpenAB chat support:

- one Telegram bot created through BotFather;
- one private Telegram conversation;
- an explicit Telegram user allowlist;
- one configured RunWield project repository;
- OpenAB's unified service with public HTTPS webhook ingress;
- an independently reachable Shared Plan server;
- a pinned OpenAB release or contribution commit.

A development tunnel is acceptable for concept validation; the acceptance scope is one trusted operator.

## Historical Stage 1 Cross-Capability Acceptance

- An unauthorized Telegram user cannot start or mutate the configured RunWield Session.
- One authorized operator completes the required FEATURE journey from Telegram through a Verified Plan.
- At least one structured interaction is completed through OpenAB's generic elicitation support.
- Plannotator Feedback or approval resumes the waiting Session without Telegram account linking.
- Restarting OpenAB and `wld acp` between settled turns preserves the Telegram-to-session mapping and conversation.
- A forced interruption during execution preserves the workflow and automatically repairs internal state. It continues
  toward publication or deliberate user abandonment without discarding work or blindly replaying side effects.
- Live cancellation settles the Runtime turn and delivers final mapped updates before a new turn starts.
- RunWield remains usable by other conforming ACP clients without requiring OpenAB-specific behavior.
- The integration passes against a pinned OpenAB commit associated with an open upstream PR.

<a id="8-out-of-scope-for-stage-1"></a>

## Scope beyond personal client integration

Discord and other OpenAB-supported chats are already supported. Separate future scope includes:

- Multiple Telegram users, groups, topics, or concurrent project routing.
- A RunWield-owned multi-platform chat gateway.
- A permanent private OpenAB fork.
- Native Telegram transport in RunWield core.
- OpenAB-owned branches or worktrees for RunWield execution.
- Telegram-native Plan editing, Feedback, or approval that replaces Plannotator.
- Full RunWield slash/CLI command parity in Telegram.
- Media and attachment parity beyond what the validated ACP prompt path supports.
- Transparent replay of an interrupted model request, command, or tool side effect.
- Full ACP v1 compliance or stdio MCP server support before Stage 2.
- Full Workspace workbench protocol parity beyond the development Session slice.

<a id="9-risks-and-guardrails"></a>

## Risks and Guardrails

| Risk                                                               | Guardrail                                                                                                                                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **OpenAB is pre-1.0 and may change quickly.**                      | Pin the passing version or commit and maintain black-box compatibility coverage.                                                                                                                 |
| **Experimental ACP elicitation may evolve.**                       | Negotiate the capability, pin the tested ACP/SDK baseline, and isolate changes in the interaction adapters. Use a namespaced RunWield extension only if generic elicitation proves insufficient. |
| **Public Telegram webhook ingress expands attack surface.**        | Validate webhook authenticity, use explicit Telegram allowlists, and expose only the required route through HTTPS.                                                                               |
| **Shared Plan URLs can be forwarded.**                             | Treat them as capability links under the Shared Plan server's existing authorization and expiry policy; do not conflate them with Telegram identity.                                             |
| **Automatic ACP permission approval could authorize unsafe work.** | Confirm RunWield emits no permission requests in Stage 1, document the limitation, and pursue deny-by-default upstream handling before relying on the method.                                    |
| **A crash leaves ambiguous partial side effects.**                 | Preserve partial work, explain what is uncertain, and offer informed recovery choices without blind repetition.                                                                                  |
| **OpenAB's process-per-thread model may not scale efficiently.**   | Measure process and memory costs for the single-operator workflow. Preserve RunWield's multi-session Session Host for other clients.                                                             |
| **Reference-client accommodations could leak into core.**          | Keep OpenAB-specific transport behavior outside RunWield; core changes must improve standard ACP or adapter-neutral Runtime semantics.                                                           |

<a id="10-future-work-unlocked"></a>

## Future Work Unlocked

- Validate Slack and Discord through the same OpenAB ACP core.
- Add richer IDE integrations through conforming ACP clients.
- Let the owner start, resume, or monitor the same Sessions across Workspace, ACP, and TUI.
- Add richer ACP session discovery, configuration, and workflow-specific presentation without weakening standard
  fallbacks.
- Run multiple chat-backed Hosted Sessions in one RunWield process when the chosen host can exploit that architecture.

<a id="11-references"></a>

## References

- ACP implementation audit: `docs/acp-implementation-details.md`
- SessionRuntime architecture decision: `docs/adr/010-session-runtime-sibling-adapters-and-acp.md`
- File-backed Session continuity: `docs/adr/014-file-authoritative-session-bundles.md`
- SessionRuntime and ACP MVP Work Record: `docs/work-records/2026-07-17-sessionruntime-and-acp-v1-stdio-mvp.md`
- OpenAB: <https://github.com/openabdev/openab>
- ACP v1 extensibility: <https://agentclientprotocol.com/protocol/v1/extensibility>
- ACP elicitation RFD: <https://agentclientprotocol.com/rfds/elicitation>
