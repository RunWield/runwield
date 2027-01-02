# PRD: RunWield Session Host and ACP Integration

**Living central PRD** for the Agent Client Protocol (ACP), external clients, and chat integrations.

**Authors** Gandazgul and RunWield Ideator

<a id="1-objective"></a>

## Objective

Use RunWield from an IDE or chat client. Users can continue a Session, ask an Agent to plan a change,
review the Plan, and follow the work through verification and delivery.

JetBrains AI Chat and the Air plugin work with RunWield. OpenAB supports personal workflows through
Discord, Slack, and its other supported chat platforms. Support for individual features such as live
reattachment depends on the client. [Full ACP v1 conformance](#advertised-acp-conformance) remains a target.

<a id="2-problem-statement"></a>

## Problem Statement

A user who starts work in chat needs to know when the Agent needs an answer, what they are approving,
and whether delivery succeeded. After a disconnect, they need to distinguish an Agent still working
from a saved conversation they can reopen.

<a id="3-product-decisions"></a>

## Product Decisions

- RunWield runs the Agent. Clients present the conversation, available controls, progress, and questions.
  Use standard ACP interactions for ordinary workflows wherever possible.
- [Core Session continuity](runwield-core-prd.md#session-continuity), [Plan review](runwield-core-prd.md#plan-review),
  and [execution and recovery](runwield-core-prd.md#execution-validation-and-recovery) apply across clients.
  A progress update or Agent message alone cannot approve or verify work.
- Users review Plans, code, and artifacts in a browser. Review links work as ordinary text. Chat access
  and access to a Shared Plan have separate permissions.
- OpenAB provides the reference chat experience. Other compatible clients can offer the same workflow
  without depending on OpenAB.

<a id="4-architectural-references"></a>

## Architectural References

| Decision | Where to find the reasoning |
| --- | --- |
| How external clients share RunWield behavior with the TUI | [ADR-009](../adr/009-session-host-as-external-integration-boundary.md) and [ADR-010](../adr/010-session-runtime-sibling-adapters-and-acp.md) |
| How saved history and live work differ | [ADR-014](../adr/014-file-authoritative-session-bundles.md) and [ADR-021](../adr/021-detachable-acp-operations.md) |
| Why Workspace would use ACP | [Proposed ADR-020](../adr/020-electron-workspace-acp-client.md) |
| Why OpenAB was chosen and what the original integration covered | [OpenAB integration history](../acp-implementation-details.md#why-openab-was-the-reference-client) |

## Capability Requirements

- [ACP Session access](#acp-session-access)
- [Protocol negotiation and interactions](#protocol-negotiation-and-interactions)
- [Workspace client access](#workspace-client-access) (planned)
- [Chat workflow access](#chat-workflow-access)
- [Interrupted-work recovery](#interrupted-work-recovery)
- [Reference-client portability](#reference-client-portability)
- [Advertised ACP conformance](#advertised-acp-conformance)

<a id="5-product-surface"></a>

### ACP Session access

Clients connect through `wld acp` or `wld --mode acp`. Users can start a Session or continue one from
the TUI or Workspace. An idle screen elsewhere leaves the conversation available. Clients distinguish
saved history from each reachable live operation, even when several Agents share the same history.

| User action | Result |
| --- | --- |
| Load saved history | Reopen the conversation with its history, including after restarting RunWield. |
| Resume a saved Session | Continue in that Session without replaying its history. |
| Start separately from saved history | Work independently while another Agent continues. Opening the Session starts no work on its own. |
| Attach to live work | See current progress, pending questions, new updates, and the final outcome. Several clients can follow the same Agent. |
| Close live work | Stop the selected execution and keep the saved conversation available. |
| Delete a saved Session in ACP | Archive it reversibly. Existing work continues, and its history and Plan associations remain intact. |

An archived Session stays out of ordinary lists until the owner restores it in
[Workspace Project settings](runwield-workspace-prd.md#project-access-and-navigation).
Opening it directly leaves it archived.

**Reconnect to the chosen Agent.** Disconnecting leaves active work and unanswered questions in place.
A client that can select the live operation can reconnect while the Agent is still running. Users can
answer or steer that Agent without repeating the request. The current Agent, model, thinking level,
and tools stay in effect and are read-only through the attachment. If the operation has ended, explain
that live work is unavailable and leave saved history available separately.

**Follow background work.** A [Background Task](runwield-core-prd.md#background-tasks) can report
results in the same live Session after the Agent's reply ends. No extra prompt is needed. When the
client providing input to `wld acp` closes that input, recurring timers stop and pending repeats are
discarded. Work already underway and one-shot timers can finish. Disconnecting an observer has no such
effect. Reopening saved history never restarts a task.

**Choose the Agent and model.** A bare `/agent` opens the Agent picker. Clients announce each switch
once and show the current selection. Users can choose a model with `/model` or `/models`. Native client
controls offer model selection and, when supported, a reasoning level. The choice applies to the next
message, survives reload, and leaves defaults for other Sessions unchanged. If a choice is unavailable
or a turn is running, the client explains why the settings stayed the same. After a provider error,
users can switch models and continue.

<a id="63-acp-compatibility-requirements"></a>

### Protocol negotiation and interactions

**Show what works.** Clients and RunWield agree on supported capabilities. Explain unsupported requests
and invalid tool configurations before starting work. Users can send text, resource links, and images.
Vision models can inspect images directly. A text-only model can use a configured
[vision fallback](runwield-core-prd.md#compaction-and-image-context).

**Discover commands.** Users can see available commands, prompt templates, and Skills. Built-in command
names and aliases take precedence. Shared commands are available except `/copy`, `/theme`, `/quit`, `/exit`,
`/new`, `/resume`, and `/login`.

**Answer in the client.** Use native forms where supported. Otherwise, present questions and command
menus in chat. Each reply answers the pending question before the Agent continues. Never choose a
default for the user or accept a task result, sender information, or an unsupported attachment as consent.

| Interaction | User experience |
| --- | --- |
| Menu or approval | Choose by number or an unambiguous option name. Approvals without custom choices offer Yes and No. A mistaken reply keeps the menu open and explains how to answer. |
| Text question | Enter a nonblank answer. The word `cancel` is ordinary text here. |
| Interview | Answer in order. Choose a listed option or give a custom answer. Forms accept **Other** with text in one step. In chat, **Other** alone prompts for the text. |
| Cancellation | In a menu, `cancel` cancels unless it names an option. In an interview it is an ordinary answer. Canceling, declining, or losing a form lets the user continue the Session. |
| Pair execution | Discuss a checkpoint in the conversation and give a separate decision when ready, including at the final checkpoint. |

For example, a user in a chat without forms can open `/load-plan` or `/load-plans`, choose the second
Plan by replying `2`, inspect its details, and cancel without changing the Plan.

**Review in the browser.** Plan, Code, and Artifact Review keep their browser links even when forms are
available. Artifact feedback stays on the review page. During Plan review, `/plan-review` returns the
current link or explains that review is starting. From an idle Session with a previous review, it opens
a fresh review of the current eligible Plan. If review cannot start, explain why.

**Steer a running turn.** Supporting clients can send a correction while the Agent works. The client
distinguishes receipt from action. When the Agent uses the correction, the conversation shows it
once with the reply in the same turn. If the Agent is idle, ask for a normal prompt. If a chat
question is waiting, let the user answer it first. Steering never starts work on its own.

Steering is an optional extension. Immediate steering through OpenAB and reply placement in Discord
remain targets.

**Cancel work.** Canceling an active turn also stops its Background Tasks. The client shows the final
updates before accepting new work. A late result cannot restart a canceled turn or answer a question.

**Report usage accurately.** Show cumulative Session cost in US dollars and current context use and
capacity when known. Omit unknown context values until accurate figures return. Optional
[local workflow metrics](runwield-core-prd.md#usage-measurement-and-export) stay separate from client updates.

### Workspace client access

**Planned.** [Desktop Workspace](runwield-workspace-prd.md#desktop-workspace) comes first, with network
access later. Desktop and browser users should be able to find authorized Projects and Sessions, open
history, attach to live work, configure the Agent, answer questions, review artifacts, and manage Plans
with the same results. Reconnecting restores the current view without duplicating work.

Clients explain missing capabilities before attempting changes. A Workspace-specific feature must
leave ordinary ACP clients usable. Local access requires no hosted Workspace account. Users can tell
model-provider setup, remote-host trust, and Workspace sign-in problems apart.

<a id="62-required-user-journey"></a>

### Chat workflow access

**Use the same Project.** Locally or in a manual SSH session, authorized users can open current
[Plans and Work Records](runwield-core-prd.md#canonical-document-delivery-to-external-hosts)
without granting the client broad access to their home directory. A Plan edited elsewhere opens
with the latest saved changes. Unimported repository documents stay out of the list. Stale edits
cannot overwrite newer work. Managed remote access to the same personal store through ACP remains
deferred.

#### Telegram workflow access

Telegram illustrates the personal chat workflow through OpenAB. One authorized operator can use the
configured Session. Other chat users cannot start or change its work.

1. Start a Planned Change or return to the Session associated with the chat.
2. Follow Agent messages and tool progress, answer questions, and see actionable errors.
3. Open the Shared Plan link in Plannotator. Submit feedback or approve the Plan in the browser.
   The waiting Session receives the decision without linking Telegram and RunWield accounts.
4. Follow isolated implementation, validation, and delivery in chat. See whether the work reached
   its target and whether RunWield verified it.
5. After restarting the chat client or RunWield between turns, return to the same saved conversation.

<a id="64-recovery-and-retry-requirement"></a>

### Interrupted-work recovery

Reopening a Session shows interrupted Plan work and preserves partial changes. Users can continue,
retry, reopen review, hold the Plan, or deliberately abandon work when applicable. Canceling a turn,
losing a connection, or exhausting retries leaves unfinished work available.

If a command may have changed something outside RunWield, check the result before trying again. Explain
any remaining uncertainty and ask the user how to proceed. Reconnecting alone never authorizes repeating
the command. If the Agent that was waiting for an answer has stopped, explain how to retry the question
without losing saved history.

<a id="65-openab-contribution-policy"></a>

### Reference-client portability

Users can change to another compatible client without losing access to ordinary RunWield workflows.
Each client must make unavailable interactions clear. A workflow approval grants no general permission
to use tools. The OpenAB integration does not rely on automatic permission approval and cannot establish
safe handling of arbitrary tool permission requests.

<a id="7-stage-2--full-acp-v1-compliance"></a>

### Advertised ACP conformance

**Target.** Claim full ACP v1 compliance only after more than one client demonstrates the required
behavior for every advertised capability. This includes negotiation, authentication, notifications,
usage, cancellation, and support for MCP servers over standard input and output. Qualify each capability
independently of the Telegram journey. Advertise optional features only when supported.

<a id="8-out-of-scope-for-stage-1"></a>

## Scope beyond personal client integration

Multi-user Telegram access, groups, topics, concurrent routing across Projects, and richer media remain
outside the single-operator workflow. A RunWield chat gateway and native Telegram transport are deferred.
Browser review remains the place to edit and approve Plans. Full CLI parity in chat is outside scope.

<a id="9-risks-and-guardrails"></a>

## Risks and Guardrails

Only an authorized operator can control the chat workflow. A forwarded Shared Plan link grants only
the permissions of that link, subject to its expiry. Chat identity alone never grants review access.
A missing response, disconnect, or delivery failure cannot count as an answer or approval.

<a id="10-future-work-unlocked"></a>

## Future Work Unlocked

Future clients can offer richer IDE controls, Session discovery, and workflow views while retaining
ordinary text and browser interactions for clients without those features.

<a id="historical-stage-1-cross-capability-acceptance"></a>
<a id="11-references"></a>

## References

The [ACP implementation audit](../acp-implementation-details.md) records protocol details, compatibility
evidence, and remaining gaps. The [original ACP Work Record](../work-records/2026-07-17-sessionruntime-and-acp-v1-stdio-mvp.md)
covers the first integration. See the [Telegram trial criteria](../acp-implementation-details.md#why-openab-was-the-reference-client)
for the original scope of the OpenAB evaluation.
