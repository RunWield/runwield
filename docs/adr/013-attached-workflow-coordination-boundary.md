---
status: accepted
---

# Attached Workflow Coordination Boundary

## Context

Attached Mode lets an External Agent Host such as Claude Code own the user conversation, model access, and every agent
turn while RunWield remains authoritative for Plans, Plan Lifecycle transitions, review, execution isolation,
validation, recovery evidence, Work Records, and organizational memory.

ADR-011 established the TUI and Agent Client Protocol (ACP) server as sibling adapters over `SessionRuntime`. Those
adapters still ask RunWield to construct and execute a Hosted Session. Attached Mode is materially different: no
RunWield Hosted Session or Pi `AgentSession` exists for the host conversation, and importing the host transcript is
explicitly prohibited. Treating Attached Mode as another `SessionRuntime` adapter would either make RunWield the model
executor or force `SessionRuntime` to represent a conversation and transcript it does not own.

The current workflow orchestrator and validation loop interleave durable workflow decisions with Pi session turns.
Agent-neutral authorities already exist below that coupling, including the Plan Lifecycle state machine, Plan Store,
worktree registry, review ledger, merge safeguards, and Work Record generation. Attached Mode must reuse those
authorities without copying their state machines into a Claude-specific adapter.

Claude Code also exposes different integration surfaces for different responsibilities. A command starts the workflow,
Model Context Protocol (MCP) tools carry structured model-facing operations, and subagents supply isolated workers. No
one host transport covers the complete integration. The first release must remain local and on demand rather than
requiring an always-running RunWield daemon.

RunWield follows the Pi approach to agent tools: it gives the model good instructions and trusts it to follow them. In
Core, the Planner has unrestricted edit, write, and shell tools and is told to write only Plan files. Guide is
read-mostly: it can save explanations as ordinary Markdown or single-page HTML on request, and create requested
images when a configured capability is available. Connect preserves those role boundaries as instructions, not host
tool restrictions. Attached Mode uses the same trust model.

## Decision

Introduce an `AttachedWorkflowCoordinator` as a sibling runtime to `SessionRuntime`, not as a `SessionRuntime` adapter.

The coordinator owns only Attached Workflow concerns:

- binding one explicitly activated External Agent Host request to one durable Attached Workflow;
- capability preflight and disclosed fallback decisions;
- determining the next required RunWield role or external action;
- delivering versioned role and structured-outcome contracts to the host adapter;
- validating host-submitted outcomes against current durable state;
- checkpointing pending external effects and safe continuation after process loss; and
- invoking existing RunWield domain authorities for Plan, worktree, validation, review, recovery, Work Record, and
  memory transitions.

The coordinator must not construct a Hosted Session or `AgentSession`, invoke a model provider, persist a Session
Transcript, or mutate Plan Status directly. Host assertions are orchestration evidence, not authority to bypass domain
guards.

Use short-lived `wld attached ...` command-line interface (CLI) operations as the canonical local coordination boundary.
Each workflow operation loads durable state, validates the current checkpoint and ownership, performs one bounded
transition or reports the next action, then exits. Stateless role reads return instructions without loading or
advancing a workflow. This keeps Core on demand and makes workflow recovery depend on artifacts, not process memory.

Expose `get_role_instructions` for explicit Ideator and Guide conversations, alongside unchanged action-bound
`get_instructions`. The stateless contract accepts only the selected role and transport-owned host evidence; it
accepts no workflow identity, request text, or transcript. Success returns current role instructions under
`runwield.attached.conversation/1`, with no workflow. Direct entry creates no record or repository setup. This keeps
casual discussion outside delivery coordination while reusing current role resolution and compatibility checks.

Router also supports these roles: `IDEATION` selects Ideator and `INQUIRY` selects Guide. It closes only the routing
record with reason `role_handoff`, clears the pending action, and exposes the selected role through compact next-action
metadata. The host then fetches stateless instructions and answers the original request. Closing a route is neither
conversation completion nor delivery proof and does not advance a bound Plan. Existing operation identity and revision
checks protect replay. Receipts store no role prompt or dispatch settings; those are resolved on the next read.

The host owns all questions, replies, and conversation resume. Core creates no conversational Session, turn store,
completion tool, or worker-resume record. Closed routes are excluded from open delivery selection, so a newer Guide
question cannot displace older delivery work. An open conversational action with Core resume and completion was
rejected: the owner does not need conversation recovery in Core, and it would mix casual discussion with delivery
resume selection. Only an explicit planning request starts a new normal routed request with the agreed task and
artifact references, not the transcript; Router, `start_planning`, review, and execution gates remain authoritative.

Store each Attached Workflow Record in the user's home, at
`~/.wld/attached/<encoded primary checkout root>/workflows/<workflowId>.json`. The key uses the same encoding as
Sessions and execution worktrees, so every linked worktree of a repository finds the same records. Without a home
directory, Attached operations reject with `home_unavailable` and ask the user to set `HOME`. They write nothing to the
repository. Temporary storage is not used because records must survive process loss and restart. The record keeps the
original canonical primary checkout root as binding evidence. If that saved path remains an alias of the current
physical checkout, every caller reuses its original record directory and root binding. This preserves operation
identities, revision locks, and validation-holder receipts without migrating records during passive reads. Creating a
second directory under the new path would split ownership, so competing record directories are rejected. Without a
resolving saved alias, a changed project path remains a recovery case; unrelated projects are never matched by name.

Attached Workflow Records are not Project Runtime State under ADR-017. Like a Session, a record describes one host
request, not Plan controller state. Keeping it in home means that activation and Triage write nothing to the repository:
no `.wld/internal/` directory and no managed `.gitignore` block. Existing-Plan activation validates and binds an explicit
Plan name and ID without preparing a workspace. Before Planner dispatch, `start_planning` uses the shared Core session
planning preparation boundary; continuation can bind the same explicit selection to an older unbound workflow. It
serializes with the Attached record, preserves the pending action, and reuses preparation on retry. The record marks
the prepared action but does not own document paths: current-action reads resolve the authoritative cwd and Plan path
through Core. Passive inspection never prepares isolation. For a new Plan, the first repository write happens when the
workflow submits it; for an existing target-backed Plan, explicit planning preparation can write first. Submission previews the
repository setup it needs. The record does not claim exclusive ownership of the Plan: a Plan written in an Attached
Workflow is an ordinary Plan, and the user can later run it with `wld`. A later Plan Store change moves these records
together with Sessions.

Provide MCP as a thin protocol adapter over the same coordinator operation surface for model-facing structured tools.
The MCP adapter may translate framing and schemas but must not contain Plan Lifecycle, validation, worktree, or recovery
logic. Every MCP operation, including instruction, artifact, and pending-chat reads, is also a `wld attached` operation.

The CLI and MCP carriers and browser reviews share the coordinator at `@runwield/connect`. Workflow owns the Attached Workflow Record,
its codec, and the rules for replaying a saved operation and checking the current revision and pending action. The
shippable host packages are in `plugins/claude` and `plugins/codex`. The Core marketplaces reference those directories.

Claude and Codex share one MCP carrier for schemas, progress, bounded status waits, review hosting, and shutdown.
`wld attached mcp` preserves the Claude launch path; `wld attached mcp codex` selects the Codex package. Selection alone
is not host evidence: the carrier accepts only observed client initialization identities for that adapter. Claude's
resolved plugin root supplies installed manifest evidence. Codex's native plugin does not interpolate that root, so its
installed MCP launch passes `--adapter-version` and `--adapter-contract` together. Startup validates those arguments,
and package checks keep them synchronized with its manifest and descriptor. This transport-owned metadata overrides
model-supplied tool arguments. Direct development launches without metadata use the bundled descriptor.
Codex's native `.mcp.json` supports the long tool timeout required by Core checks; portable `mcp.json` does not support
that setting in the probed host. Reuse the synchronous operation and shared recovery path rather than adding a second
validation loop to compensate. Concrete host descriptors own
presentation, native entrypoints, and compatibility guidance, while the coordinator and existing domain authorities
retain every lifecycle rule. Codex prereleases are parsed without equating them to a tested stable version; no tested
matrix entry is created from a protocol-only probe.

Deliver role instructions at run time through the appropriate instruction read. Each read returns current instructions,
resolved from project, home, and bundled Agent Definitions in the same order Core Sessions use, with host tool mappings.
A routing handoff returns only the selected role; the host fetches its instructions separately. Roles whose Core prompt uses Skills also receive the
current effective Skill catalog with read paths, resolved from project, home, external, and bundled Skills. The
independent reviewer receives no Skills. Core and Attached share the catalog's visibility and text rules, so overrides
and disabled Skills behave the same way. The adapter package ships no generated role Skills or copied role
prompts, so no copy can go stale. Host-native activation guidance is separate from these runtime role definitions.
Instructions arrive as tool results rather than a host system prompt; that is an accepted compromise of the Attached
model. Subagents fetch current action instructions directly where required. Host names, tool mappings and browser
conversation labels follow the coordinating host without changing the underlying Plan or action identity. Cross-host
continuation is supported: compact status projects `originHost` from activation evidence, while current caller evidence
selects role presentation and is retained on new accepted operations. Older saved operation results receive the same
projection on return, without a record migration or rewritten activation history. The host discloses the saved Plan or
request and current step before continuing. `status {inspectOnly: true}` performs that initial read without
reconciliation, checks, publication, or review hosting. Its request preview is bounded to 160 Unicode characters from
the explicit activation request. Ordinary status retains recovery behavior after the host shows the summary; existing
revision and action checks remain authoritative.

Conversational instructions use host-native tools and a final addendum that overrides Core-only `artifact_written`
and `/agent` directions, including loaded document formats. A requested PRD is reported by path without claiming Core
registration; Guide still saves explanations as ordinary Markdown or single-page HTML only on request. The host can
use existing host or MCP Memory or image capabilities when available. This entry creates no new bridge or persistence
claim. Native permissions still apply.

Codex reuses per-field `connect.codex.roles` settings for Ideator and Guide on both entry paths. Both inherited fields
keep the current context; an explicit model or effort requires native controls and a fresh worker that fetches its own
instructions. The host continues subsequent replies in that same worker. Missing controls, fresh context, MCP access,
or continuation stop with a diagnostic rather than silently substituting a model or restarting per reply. Settings
resolution in Core does not make Core the model executor or conversation owner.

Do not add hooks or permission rules that restrict host tools during an Attached Workflow. Role boundaries, such as "the
Planner writes only Plan files," come from the role instructions, as they do in Core.

Before the Claude FEATURE Preview is implemented, extract the Workflow Validation sequencing, convergence policy, and
gate predicates from the Pi-coupled validation loop into a separately planned session-independent validation engine.
Both `SessionRuntime` orchestration and the `AttachedWorkflowCoordinator` must consume that engine. The extraction must
preserve existing Native and Managed behavior and is a hard prerequisite for Attached execution and validation.

## Consequences

- Attached Mode cannot reuse ACP as its coordination boundary: ACP remains a client protocol for RunWield-executed
  Sessions, while Attached keeps the External Agent Host as executor.
- `SessionRuntime` remains unchanged by the Attached integration and does not import Attached modules. Both runtimes
  depend downward on shared domain authorities; neither runtime may use the other as a source of truth.
- Plan Lifecycle, worktree, validation, review, and Work Record semantics remain shared structurally. A Verified Plan
  cannot acquire an Attached-specific meaning.
- The Attached coordinator needs its own durable request binding and external-action checkpoints, but these records must
  reference rather than duplicate Plan Status, Plan Events, worktree registry state, or validation evidence.
- Attached Review Rounds persist identity and the actual reviewed revision before opening Plannotator. Plans commits
  the answer against that revision before Attached acknowledges it. The Attached record references the submitted
  answer so a fresh process can recover the committed outcome and continue Workflow readiness. Approve for Later
  prepares the Plan for work. Approve & Run authorizes the reviewed Plan revision, and the host starts that work
  through Workflow's execution entry point. The MCP process hosts the surface, reuses its page across rounds, and
  stops it when the host transport closes. Transport close also cancels
  running Core checks and waits up to 10 seconds for in-flight operations before process exit. Interrupted checks keep
  their resumable checkpoint and record no CI failure; a fresh process runs them again. `status` rehosts a pending round
  after process loss or returns its saved outcome; `/wld:plan-review` can find the project's most recent open
  workflow in a fresh host conversation. No host transcript enters the payload or record. Core's local
  `waitForDecision()` promise remains a waiter, not Attached review authority.
- The adapter needs a versioned compatibility matrix and black-box coverage for supported Claude Code versions, subagent
  isolation, cancellation, and worktree handoff.
- The only runtime restriction on Attached code is that it never starts a model turn. Attached modules may import shared
  code that also loads Pi packages, such as settings and agent-definition loading, provided they do not construct a
  Hosted Session or `AgentSession` or call a model provider.
- Planning in Claude Code has the same guarantees as planning in Core: the Planner is instructed, not sandboxed.
  Documentation must not describe the instructions as a hard gate.
- Validation-engine extraction is delivered and verified independently before the Attached Epic can execute its
  validation journey. This avoids implementing and later discarding a second 2,000-plus-line validation loop.
- Codex reuses the same coordinator and CLI/MCP semantics through its own adapter and capability-specific Epic.
  Desktop and CLI qualification remain distinct evidence claims. OpenCode and Pi remain future adapters; none inherit
  Claude's live acceptance merely by sharing the carrier.
- The existing Claude CLI execution-backend project remains a distinct Managed-mode integration. Its MCP transport may
  later share protocol utilities, but neither project depends on the other's model-execution direction.
