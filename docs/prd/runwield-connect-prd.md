Feedback from Claude after using the runwield connect plugin:

Findings for improving RunWield

1. Chained work: the new Plan Branch was cut from main, not from the unmerged earlier Plan Branch. I only saw the
   problem because the Plan flagged it, and I had to merge and re-baseline by hand. A guard or a warning at
   start_execution would help.
   I had the information but not the right trigger. The Plan format file does mention
   targetBranch, in a comment: "source branch and intended onward destination when explicitly requested by the user."
   The Planner instructions add "Include targetBranch only when the user explicitly specifies a target execution
   branch."

    That rule hid the option from me. I noticed the dependency while planning. main lacked the files, and I wrote an "Edge
    Cases" line about it. But I read the rule as "don't set targetBranch unless the user asked," so I recorded an assumption
    instead of making a decision. Nothing told me that the default base is main, or that the branch with my files was
    unmerged. I also can't tell from the docs whether setting targetBranch to the old Plan Branch would have based the
    worktree on it or only changed where the result lands. The comment says "source branch and intended onward destination",
    which could mean either.

    What I'd want RunWield to do

    1. Show branch facts in the Planner action. Include the current branch and the default base the worktree will use. Also
       list unmerged plan/* branches, with their Plan names and status, and the paths each one changed. This is all
       mechanical data Core already has. Here it would have shown that plan/shell-greeting-command changed test-greet.sh and
       main has no such file.
    2. Say what targetBranch does, in one sentence in the Planner instructions. For example: it sets the base the worktree
       starts from, and the branch the Plan Branch merges into afterward. The existing wording doesn't say which.
    3. Re-check at start_execution. Do the same path check against the real base. I only found the problem by looking at the
       worktree myself.

2. Status payload: review.outcome: approved and status: applied carried over from the earlier Plan review while a code
   review was pending. Only chat and nextAction.kind told me the true state. The full status payload is also 56–65K
   characters and overflows context.
3. Waiting on the browser: I can't block on a review, so you have to tell me when you've acted.

---

# Product Requirements Document: RunWield Connect

**Document role: Living central PRD.** Principles and lasting requirements for using RunWield inside external agent
hosts.

Keep this document as current product guidance. Fold lasting requirements from completed feature PRDs here;
implementation steps belong in Plans, architectural choices in ADRs, and delivery evidence in Work Records.

Last updated: 2026-11-12

## Objective

Make RunWield's planning, verification, and organizational-memory workflow available inside the coding agent a user
already prefers, without making RunWield the user's default interface or model execution layer.

**RunWield Connect** should let a user keep Claude Code, Codex, OpenCode, or Pi, explicitly invoke RunWield for one User
Request, and receive the deepest workflow that the External Agent Host can honestly support. Every LLM call remains
owned and made by the External Agent Host. RunWield Core remains authoritative for durable workflow truth: Plans,
review, Plan Lifecycle, execution isolation, validation outcomes, recovery evidence, Work Records, and organizational
memory.

RunWield Connect is the public name for this plugin ecosystem, beginning with first-party plugins. **Attached mode**
remains the internal architectural term, and an **Attached Workflow** remains the per-request domain object coordinated
through a Connect plugin. Public installation, distribution, compatibility, and documentation surfaces should say
RunWield Connect or RunWield Connect for the relevant host.

Connect is both a low-friction acquisition surface and a durable first-class part of RunWield. Users who never adopt
RunWield Core as their primary interface or RunWield Workspace must still receive a complete, trustworthy product.
Adoption of other RunWield surfaces should be earned through stronger integration and convenience, not forced through
deliberate feature withholding.

The product-family promises are:

| Product            | Promise                                                  |
| ------------------ | -------------------------------------------------------- |
| RunWield Connect   | Keep your agent. Add RunWield planning and verification. |
| RunWield Core      | Run the complete local workflow through `wld`.           |
| RunWield Workspace | Use the personal browser workflow across projects.       |

When Core drives a workflow but delegates agent turns to Pi, Claude through `claude -p`, or another harness, those are
Execution Backends within Core. They are siblings at the runtime boundary and do not need separate product names.

## Problem Statement

RunWield currently provides an opinionated Plan-by-Default workflow through its own TUI, Workspace, Agent definitions,
and Pi-backed Session runtime. This delivers strong lifecycle and verification guarantees, but adopting a new harness is
a meaningful barrier for users and teams already working effectively in Claude Code, Codex, OpenCode, or Pi.

A prompt or Skill alone cannot provide RunWield's value. Instructions may encourage planning, but they do not own Plan
state, approval, worktree baselines, validation, merge-back, recovery, Work Records, or durable memory. Conversely,
running a hidden RunWield Agent behind a host slash command would preserve the host's interface but not the promise to
"keep your agent."

RunWield Connect therefore needs a cooperative boundary:

- the External Agent Host owns the conversation, model access, and all Agent reasoning;
- RunWield supplies role prompts, Skills, deterministic workflow gates, durable artifacts, review surfaces, validation,
  recovery, and memory;
- the user explicitly activates this cooperation for one request;
- ordinary host use remains unchanged when no Attached Workflow is active.

The integration must reuse RunWield's existing domain authorities rather than implement a second host-specific Plan
Lifecycle. It must also distinguish truthful product parity from enforcement capabilities that a particular host does
not expose.

## Target Users

RunWield Connect primarily serves:

- existing Claude Code users who want stronger planning, review, verification, recovery, and project memory without
  replacing Claude Code;
- existing Codex desktop and CLI users who want the same workflow through their host's native skill and plugin UI;
- teams evaluating RunWield who want to begin within familiar tools before using Core directly or adopting Workspace;
- users who prefer to remain permanently on Connect and accept host-specific UX or enforcement limitations while keeping
  RunWield's verification semantics intact.

Claude Code and Codex are the current first-party Connect hosts. OpenCode and Pi are later adapter targets, in that order.

## Capability Requirements

These are agreed Connect product requirements, not evidence that each adapter has shipped. The release strategy below
sets Preview and stable acceptance. Core owns shared workflow behavior; Connect owns host activation, model ownership,
compatibility, privacy at the host boundary, and host-specific continuation.

- [Shared behavior across hosts](#shared-behavior-across-hosts)
- [Explicit per-request activation](#explicit-per-request-activation)
- [Host-owned role conversations](#host-owned-role-conversations)
- [Host-owned reasoning](#host-owned-reasoning)
- [Shared Plan and verification outcomes](#shared-plan-and-verification-outcomes)
- [Isolated implementation](#isolated-implementation)
- [Artifact privacy and records](#artifact-privacy-and-records)
- [Lazy project setup and recovery](#lazy-project-setup-and-recovery)
- [Compatibility and honest availability](#compatibility-and-honest-availability)
- [First-class Connect use](#first-class-connect-use)

### Shared behavior across hosts

**Requirement: Keep shared Connect capabilities available on both hosts.**

Claude Code and Codex use one Connect MCP server and one Core workflow coordinator. Implement shared workflow rules
there. Keep differences in host entrypoints, worker dispatch, and other host APIs in the adapters. RunWield's Claude
CLI execution backend runs turns for Core-owned Sessions and is separate from Connect.

**Acceptance scenario: Change a shared Connect capability.**

Given a change to a shared Connect operation, verify the applicable outcome through both host adapters in the same
change. When a host API prevents the same experience, document the limitation and supported path. Shared automated
checks do not replace live acceptance for each host and surface.

<a id="per-request-opt-in"></a>
<a id="installation-and-inactive-use"></a>
<a id="starting-an-attached-workflow-with-connect"></a>

### Explicit per-request activation

**Scope and maturity:** The Claude Code FEATURE implementation includes a marketplace install, per-request activation,
Core-owned adapter-contract and host-version preflight, and ordinary Plan submission. Stable packages are distributed
through `RunWield/plugins`; unpublished source behavior can be tested through a local checkout. The [Claude guide](../user-documentation/connect-claude-code.md) gives the commands
and tested scope. The [acceptance evidence](#preview-acceptance) identifies the source snapshot and permissions used.

The Codex package exposes `$wld:run` for routed requests and delivery continuation, plus explicit Ideator and Guide
Skills described under [Host-owned role conversations](#host-owned-role-conversations), in the desktop app and CLI.
Its native repository marketplace bundles the Skills and local MCP configuration, with a one-hour tool timeout and
installed adapter metadata. It requires compatible Core on `PATH` and the host's own model access. Installing the
package does not establish complete workflow acceptance; Codex's desktop and CLI evidence must be qualified separately.

`wld attached activate` binds one host request to one Attached Workflow Record. Current Router instructions are
available explicitly by action ID. `triage_report` hands a `PLANNED_CHANGE` request to the Planner or closes a conversational
route with a role handoff. A submitted Plan appears as a draft with a stable ID and its work classification.
Claude and Codex make the RunWield tools available when the plugin loads. Before a tool call, Core inspects no prompt or repository
and writes no workflow state.

**Requirement: Keep the marketplace brand and short plugin identity distinct.**

The public marketplace is **RunWield** (`runwield` in install commands), and both distributed host plugins are `wld`.
Users install `wld@runwield` from `RunWield/plugins`. Codex exposes `$wld:run`, discoverable by typing `$wld`;
Claude Code exposes `/wld:request` and the `/wld:` continuation commands. Host-native syntax remains authoritative;
Claude does not use Codex's `$` prefix. Distribution must preserve Core's MCP identity and adapter compatibility metadata.
The Codex plugin details link to `https://runwield.dev/downloads`, where users can install Core and either host plugin.

**Acceptance scenario: Install and invoke the short name.**

Given either distributed package, its marketplace entry and plugin manifest agree on `wld`, the marketplace retains
its RunWield identity, and packaged instructions refer to the matching host's `wld` commands. Refreshing from an
upstream release preserves this naming. Migration guidance removes the former `connect@runwield` plugin before
installing `wld@runwield`, without deleting saved Core workflows.

The upstream source-checkout packages retain their `runwield` identity for development and pinned prereleases.
The release exporter maps that identity to `wld`; public invocation examples below describe the distributed package.
Historical acceptance evidence retains the package identity actually tested.

**Requirement: Keep CLI and MCP operations equivalent.**

Every MCP operation is also a `wld attached` CLI operation. Both carriers use the same input checks and return the same
content, including current-action instructions, bounded artifacts, and pending review chat.

**Acceptance scenario: Read through either carrier.**

Given a current action, `get_instructions`, `get_artifact`, and `get_pending_chat` return the same content through CLI
and MCP. Invalid read arguments return an `invalid_input` rejection through either carrier.

**Requirement: Leave ordinary host work unchanged outside explicit activation.**

- Installing a RunWield Connect plugin must not alter ordinary External Agent Host behavior.
- A user explicitly starts one Attached Workflow for one User Request, conceptually through
  `/wld:request <request>` or the closest host-native equivalent.
- Workflow prompts and lifecycle claims apply only within that Attached Workflow. Explicit conversational entries
  apply their role instructions only to the selected host discussion; they create no delivery workflow.
- The host returns to ordinary behavior after the workflow reaches an outcome.
- Existing RunWield closure and recovery choices govern an active workflow; Connect does not introduce a separate
  partially governed lifecycle.

**Requirement: Offer one explicit Codex entrypoint for routed requests and delivery continuation.**

`$wld:run <request>` starts a new request; `$wld:run resume` restores the most recent open workflow in the repository.
The Skill uses the user's intent and asks only when new work versus continuation is ambiguous. Native Skill policy
disables implicit invocation. Resume uses durable status, does not require an internal workflow ID for ordinary use,
and never silently activates new work when no workflow is found. Approve for Later stops the current run; a later
explicit resume or implementation request can start that saved Plan.

**Requirement: Make cross-host continuation recognizable.**

Before continuing in Codex, show the Plan name, current step, and originating host. Before planning, identify the saved
request instead. A workflow started in Claude Code may continue in Codex using its existing action, revision, Plan,
and execution directory. The explicit resume authorizes this handoff without a second host-switch confirmation. Fetch
canonical artifacts and current role instructions; do not import another host's transcript or restart its workflow.

The user installs the first-party RunWield Connect plugin through the External Agent Host's normal extension mechanism.
Installation must establish or obtain compatible local RunWield Core dependencies without requiring separate model
authentication. Executable hooks and local Core access must be disclosed through the host's normal trust and permission
experience.

After installation:

- normal host prompts behave exactly as they did before installation;
- RunWield does not inspect prompts, inject context, or block tools unless an Attached Workflow is active;
- RunWield-specific actions are discoverable through the host's normal command or Skill UI;
- uninstalling or disabling the adapter returns the host to its prior behavior without removing canonical project
  artifacts.

The primary experience is conceptually:

```text
/wld:request <request>
```

The exact spelling may adapt to host command conventions. Activation should:

1. identify the current trusted Project root;
2. preflight the host and local Core capabilities required for the request;
3. establish the association between the host request and one Attached Workflow;
4. supply the appropriate RunWield Triage role and tools to the host model;
5. leave unrelated host sessions and future ordinary prompts untouched.

A user can explicitly initialize richer project context through a namespaced action such as:

```text
/wld:init
```

Initialization is optional and may occur before or after the first Attached Workflow.

**Acceptance scenarios:**

- Given Connect installed but inactive, when the user sends an ordinary host prompt, RunWield does not inspect it,
  inject instructions, or restrict tools.
- When the user explicitly invokes RunWield for a trusted Project request, only that Attached Workflow becomes active;
  unrelated conversations and later ordinary prompts remain unaffected.
- When the user disables or uninstalls the adapter, ordinary host behavior returns and canonical project artifacts
  remain intact.
- Given the Codex plugin installed, ordinary prompts do not implicitly invoke its Skill. Explicit `$wld:run` new-work
  requests activate only their named request; the package adds no hooks or permission changes.
- Given an open workflow and a fresh Codex conversation, `$wld:run resume` finds it through repository-scoped status,
  shows its Plan or request, current step, and originating host, then continues the saved action. Missing conversation
  context does not create a replacement workflow.
- Given a workflow originating in Claude Code, an explicit Codex resume preserves the Plan and pending worktree/action
  identity while Codex performs subsequent model calls. The user sees the handoff before the next worker is dispatched.
- Given no open workflow, a Codex resume reports that result and does not call `activate`. Given ambiguous start/resume
  intent, the Skill asks a concise question before changing workflow state.

### Host-owned role conversations

**Scope and maturity:** Current source implements Ideator and Guide in Claude Code and Codex, through both dedicated
entry and Router handoff. Automated coordinator and MCP tests cover the boundary. Live source-role dialogue is observed
in both hosts; see [Conversation acceptance](#conversation-acceptance) for scope and remaining checks. This does not extend
historical FEATURE evidence.

**Requirement: Offer direct and routed entry to the same current role.**

- Dedicated source commands are `/wld:ideator` and `/wld:guide` in Claude Code, and `$wld:ideator` and
  `$wld:guide` in Codex. They skip activation, status, and Router.
- Normal `/wld:request` or `$wld:run` requests retain Router. `IDEATION` hands off to Ideator; `INQUIRY` hands off to
  Guide. The host retains the original request and answers it as the selected role.
- Both paths fetch `get_role_instructions`. It accepts only `role: ideator | guide` and host evidence; MCP supplies the
  evidence. It rejects request text, history, and workflow/action identifiers. Success returns current instructions with
  contract `runwield.attached.conversation/1`, not a workflow. Action-bound `get_instructions` remains unchanged.
- Each fetch resolves layered Agent Definitions, shared practices, and effective Skills. Packages do not copy roles.
  Missing tools or unsupported contracts stop with Core/plugin update guidance, not a substitute implementation flow.

**Requirement: Keep discussion and continuation in the host.**

The host gives a substantive answer or the role's next question, then continues across user replies. Core creates no
Session, conversation store, conversation-resume operation, or completion report. Direct instruction reads write no
workflow record or repository setup. Routed entry closes only its routing record with reason `role_handoff`, clears
`pendingAction`, and exposes compact `nextAction.kind: role_handoff` and `role`. That closure is not a completed answer,
Verified Plan, publication, or Work Record event. It does not advance a bound Plan. Closed routes are excluded from
open delivery resume. Handoff receipts save neither role prompts nor dispatch settings; later reads resolve them fresh.

**Requirement: Preserve role meaning without claiming unavailable tools.**

Ideator retains its interview, research, and requested PRD synthesis. Guide remains read-mostly: it answers from
project evidence and writes an ordinary Markdown explanation only when asked. Guide does not edit source, settings,
Plans, PRDs, ADRs, domain glossaries, Work Records, or other workflow artifacts. Its role boundaries are instructions,
not a host permission sandbox. Native file, search, web, delegation, and plain-text questions provide available host
equivalents. Work Records can be read as project artifacts with their status notices intact.

Already available host/MCP Memory or image capabilities may be used only when they provide the requested function.
Missing capabilities require an honest limit, not a persistence or image-file claim. This entry adds no tool bridge.
The conversational addendum overrides Core-only `artifact_written` and `/agent` instructions, including those in loaded
document formats. A saved PRD is reported by path without claiming Core registration. Offer actual supported Connect
entrypoints instead of invented Agent switches.

**Requirement: Start planning only on an explicit request.**

A saved document or conversational answer starts no Plan, implementation, commit, or publication. An explicit planning
request starts a new normal Connect request with the agreed task and relevant artifact references, never the host
transcript. Preserve Router, `start_planning`, Plan review, and execution gates. Agents use `read_plan` for authorized
reads and `write_plan` to save a draft. Draft saves keep the pending planning action. Only `write_plan` with
`mode: "review"` submits a linked Plan or new Plan for review. Inquiry and Ideation do not write Plans.

**Acceptance scenarios: Role conversations.**

- **Direct entry:** In each host, invoke each dedicated role. It fetches current instructions without activation or
  Router, answers the original request, and gives a relevant answer to a follow-up without Core completion calls.
- **Routed entry:** In each host, submit an idea and a repository question through the normal request entrypoint.
  Router hands off to Ideator and Guide respectively. Closing the routing record does not end the discussion.
- **Fresh definitions:** Change a project Agent or Skill override between reads. The next role response uses the new
  content and shared practices, not a saved handoff prompt or packaged copy.
- **Tool limits:** Guide cites project evidence, creates no unsolicited file, and preserves an explanation as ordinary
  Markdown only when asked. An unavailable image or Memory capability produces a limit, not a false success claim.
- **PRD to Plan:** Ideator interviews across replies and saves a PRD only when asked, without Core registration.
  Only a later explicit planning request enters normal Router/Planner preparation and review using task and references.
- **No conversation resume:** Keep an older delivery workflow open, then use both conversational entry paths. Connect
  resume still selects delivery with unchanged Plan/action identity. Host resume, not Core, restores the discussion.
- **Privacy and replay:** Direct reads create no record. A routed handoff replay changes no record or revision, stores
  no prompt, settings, or later dialogue, and leaves an explicitly bound Plan unchanged. Invalid extra fields are inert.

<a id="host-owned-model-execution"></a>

### Host-owned reasoning

**Scope and maturity:** Implemented for the Claude FEATURE journey with the source and permissions scope recorded in
[Preview Acceptance](#preview-acceptance). The shared coordinator also adapts runtime roles and native file tools for
Codex; this shared boundary is not evidence of a completed live Codex journey. Every adapter retains host-owned model
calls, fresh worker instructions, and direct independent-review inspection.

**Requirement: Use the external host for every model call.**

- Every LLM call is made by the External Agent Host using the user's existing host model access.
- This includes Triage, planning, ideation, implementation, semantic review, repair, recording, and delegated worker
  calls.
- RunWield Connect does not require separate RunWield model credentials or a RunWield account.
- RunWield may inject its Agent prompts and Skills or ask the host to create isolated workers, but it must not silently
  substitute a RunWield-owned Agent Session.
- Each role response whose Core prompt uses Skills includes the effective Skill catalog with names, descriptions,
  and read paths. The catalog resolves project, home, external, and bundled Skills at run time. The independent
  reviewer receives no Skills. Claude's plugin ships no Skill files. Codex's host-native entrypoint Skills carry workflow
  guidance without copying role definitions or the effective role Skill catalog.

**Acceptance scenarios:**

- Given a complete attached change, when planning, implementation, review, repairs, and recording run, every model call
  uses the host’s model access.
- Given a project Skill override, the next role response lists that Skill's project description and read path, rather
  than the bundled version. Independent reviewer instructions contain no Skill catalog.
- When an isolated worker is needed, the adapter uses a host-owned worker or discloses the limitation; it does not
  substitute a hidden RunWield model session or ask for separate model credentials.

**Requirement: Persist independent Codex role preferences with native inheritance.**

Users can save model and thinking-level preferences for Router, Ideator, Guide, Planner, Engineer, Frontend Engineer,
independent reviewer, review-feedback Engineer, and Recorder in personal or project settings. Each field resolves project,
personal, then native inheritance. Explicit inheritance resets that field for the selected scope. Core's model
presets remain separate. The current calling host owns application and capability validation; a preference never
grants permissions, starts a Core model Session, or bypasses a workflow gate.

Preferences apply at the next role dispatch, including after restart or cross-host resume, without restarting a
running worker. Compact action metadata supplies preferences without exposing independent reviewer instructions to
the coordinator. Explicit Router and initial Planner overrides use fresh host workers; required fresh review,
implementation, repair, feedback-planning, and recording contexts remain independent. Delivery workers return outcomes
to the coordinator for lifecycle submission. Ideator and Guide instead use fresh `instructions.dispatch` from the stateless
read on both entry paths. With both fields inherited, they converse in the current Codex context. If either field is
explicit, a fresh worker receives native model/effort controls, no inherited transcript, the request, cwd, and artifact
references. That worker fetches its own instructions through MCP and continues across user replies in the same worker.
Missing native controls, fresh-context guarantees, worker MCP access, or continuation stop with a diagnostic; no silent
substitution or per-reply worker restart is allowed. Core stores no worker-resume record.

**Scope and maturity:** Source settings resolution, action metadata, and Codex dispatch guidance implement this
contract. Native model/effort availability and accepted spawn controls depend on the client. These changes do not
extend the [Codex qualification evidence](#codex-acceptance) or claim an unobserved live model selection.

**Acceptance scenarios: Codex role preferences.**

- Given saved personal preferences, a new chat or process resumes the same workflow with those preferences on the
  next dispatch. Each supported role receives its own values.
- Given a personal model and a project thinking level, the worker receives both. Given project `model: "inherit"`,
  the model spawn argument is omitted while the separately resolved effort remains. Removing that project field
  reveals the personal value. With no overrides, Codex's native defaults apply.
- Given an explicit model without an effort override, Codex resolves the effort natively, which can mean the chosen
  model's default rather than the parent's effort.
- Given a Claude-origin workflow resumed in Codex, Codex preferences apply while action and Plan identity remain
  unchanged. A Claude caller does not receive Codex preferences.
- Given either Ideator or Guide entry path, inherited preferences keep the current context. An explicit preference
  uses accepted native spawn controls and a worker that fetches its own instructions. A question, user answer, and
  follow-up continue in that same worker. Missing controls or continuation stop with a diagnostic, not a replacement
  worker or a claim that Core can resume the discussion.
- Given a malformed preference or an unavailable host model, effort, or spawn control, the user receives an actionable
  diagnostic. Delivery actions stay resumable; discussions use host continuation only. No silent substitution, second
  workflow, or false usage claim occurs. Updating a setting affects the next dispatch.

<a id="runwield-owned-workflow-truth"></a>
<a id="one-verification-meaning"></a>
<a id="shared-product-behavior"></a>
<a id="review-experience"></a>

### Shared Plan and verification outcomes

**Open the same saved work across clients.** Connect and other RunWield clients show the same saved Plans and
Work Records for the Project. A Plan imported from Markdown opens as a draft. Browsing a Project with only
unimported checkout documents shows an empty Plan list. If saved text has changed, submitting a stale edit
prompts the user to refresh.

Saved documents remain available when the execution checkout is missing. Resuming unfinished work still
requires RunWield to confirm the original attempt. Running RunWield directly in an SSH shell uses the remote
account's store by default. With an explicit mount or a managed remote connection, saved Plans and Work Records
stay with the laptop account, including after a disconnect. See [Core remote connection](runwield-core-prd.md#remote-connection).

**Read saved documents without home directory access.** The external host can read the selected Plan and find
permitted Work Records for the current action. Search shows whether a record is current or has been replaced.
If a document changes during a read, the host asks for a fresh read. If the host refuses access and no permitted
route remains, the worker stops the affected work.

**Remove obsolete Plans during planning.** Connect uses the [Core cleanup rules](runwield-core-prd.md#listing-direct-deletion-archiving-and-pruning)
for `delete`, `archive`, and `verify_and_archive`. The current prepared planning action authorizes the call. A stable
ID selects the cleanup target in the same Project, even when the workflow is linked to a different Plan. A cleanup
receipt lists the affected IDs. Retrying an accepted operation returns the same receipt. Cleanup preserves an active
linked Plan. If cleanup removes the linked Plan, the workflow clears that selection and can save a new Plan.

**Acceptance scenarios**

- A Plan saved through one client opens in another with the same ID and current text, including when the
  execution checkout is missing.
- A host restricted from reading home files can still read the selected Plan and search permitted Work Records.
  Rejected requests reveal no content and leave saved documents and workflow untouched. Recorder can find
  archived and superseded records. Roles limited to current records see only those records.
- After reconnecting, the host opens the same Project and sees the latest saved edits.
- With an active planning action linked to Plan A, Planner deletes an obsolete child B by ID. The host receives B's
  ID and the next planning action still points to A. Planner archives A and retries the accepted operation. The host
  receives the same receipt. Planner can save and submit a new Plan for review without reopening A.

**Scope and maturity:** The Claude FEATURE Preview delivers Plan review, Feedback, approval, and readiness through
Plannotator and Core. Review decisions are durable before browser acknowledgment. Claude retrieves Feedback and image
paths explicitly with current instructions, revises the Plan, and submits the next round into the same browser page. Cancellation returns to
Claude with a review-canceled note and leaves the workflow open. The Preview also implements the guarded execution
handoff, implementation checkpoint, and shared validation continuation below. Validation coordination has automated
coverage and live Claude Code verification of direct reviewer MCP access, fresh repair workers, independent
re-verification, restoration after MCP loss, and a CI call longer than five minutes. The current delivery implementation
continues into saved Code Review, Claude recording, and shared publication. Automated real-Git and fresh-process tests
cover delivery and recovery. Headed MCP checks confirm feedback, a refreshed diff, approval, and pending-review restore.
Live Claude Code 2.1.299 confirms fresh Recorder dispatch, section submission, proven publication, and indexed
recording; a private conversation sentinel stays out of RunWield artifacts and the memory index. The integrated
headless result and release evidence boundary are recorded under [Preview Acceptance](#preview-acceptance). Attached
Plan and Code Review chat uses the coordinating host session. Core owns shared delivery and record requirements.

**Draft follow-up consideration — deliver review decisions to an idle host session:** When the host is actively waiting
through bounded `status`, a browser decision returns to that turn for the next workflow action. If the host turn has ended,
the user resumes the workflow to retrieve the saved outcome. A future Connect capability could deliver Plannotator
Feedback or approval into an idle host session as a host message, without starting a model call in Core or changing Core's
authority over the decision and workflow state.

**Requirement: Keep host status and artifact handoffs bounded.**

- MCP status is compact by default: workflow identity, state, revision, pending action identity, chat presence, and
  decision status. It retains the metadata needed for execution, recovery, and delivery without repeating Plans, diffs,
  prompts, reports, or role instructions.
- A worker fetches its complete current Core instructions by workflow and action ID. Reviewer instructions are not
  copied or condensed by the coordinating conversation. Explicit bounded reads provide prompts and reports; Core's
  diff tool remains the inspection authority.
- An active turn waits for browser decisions through a bounded status call that returns on change or timeout. Restart
  retrieves the saved decision; it never invents approval.
- A validation-command question is shown exactly. Claude may reuse an answer explicitly supplied in the request or
  approved Plan after showing its source; otherwise it asks the user rather than guessing.

**Acceptance scenarios: Bounded host handoffs.**

- Given MCP status waits while the browser commits a Plan decision, status reads the settled Plan and returns the
  decision through the normal workflow handoff.
- Given a large Plan, diff, or execution report, repeated MCP status omits its content. A current action can fetch the
  complete instructions or bounded artifact pages, and an old action cannot retrieve a newer action's content.
- Given no configured validation command, Core returns a durable text question and runs no CI before a valid answer.
  An explicitly supplied command is saved and executed unchanged.

**Requirement: Keep Core approval and verification authoritative.**

RunWield Core remains the sole authority for:

- canonical Plan files and Plan Lifecycle transitions;
- approval and readiness decisions;
- Plan Lifecycle authority and recovery evidence;
- execution baselines, worktree registration, merge-back, and cleanup decisions;
- Mechanical Validation and Workflow Validation outcomes;
- canonical Work Records and their provenance;
- project memory and derived search/index state.

The External Agent Host submits requests, structured outcomes, completion evidence, and review results. Host prose or a
host-local task state cannot independently make a Plan Ready For Work, Implemented, or Verified.

- A Verified Plan means the same thing in RunWield Connect and RunWield Core, regardless of Core Execution Backend.
- RunWield Connect must not introduce host-specific "verified-ish" Plan statuses.
- If a host cannot satisfy a required invariant, disclose the limitation and offer an explicit supported continuation or
  deliberate abandonment. An active delivery workflow does not end automatically with a non-verified failure.
- Host capability differences belong in a disclosed compatibility matrix rather than weaker durable truth.

The [Core capability requirements](runwield-core-prd.md#capability-requirements) owns the lasting requirements for Epic
decomposition, holding and resuming Plans, bounded semantic review and human review, frontend Pair execution, and Work
Records. Connect preserves their applicable user outcomes with host-appropriate controls and disclosed limitations. It
must not duplicate their policies or import TUI-specific theme, attachment-storage, or compaction implementation into
the external host. The host continues to own its conversation and model calls.

- Plannotator remains the rich Plan and code-review surface.
- Attached adapters should open or present the same review outcome rather than rebuild host-specific review products.
- Feedback and approval must return as structured workflow outcomes, not inferred from chat prose.
- The External Agent Host may summarize review progress, but RunWield remains the authority for the resulting lifecycle
  transition.

**Requirement: Preserve the selected Plan approval action.**

Plans checks the displayed Plan and its workflow evidence under the Plan lock. It saves the decision before the
Attached browser acknowledges it. Normal status recovers that decision after process loss and finishes readiness
through the shared Workflow. Inspect-only status is read-only.

Approve & Run authorizes immediate execution of the revision that passed readiness. Approve for Later leaves the
Plan `ready_for_work` until the user invokes `/wld:implement`. An approval with no saved Run action remains saved
for later. A newer Core decision supersedes a stale Attached round. A bookkeeping write preserves the open review
and its chat. Reopening refreshes the review basis without replacing the pending round. Pending draft review follows
the [Core Plan lifecycle](runwield-core-prd.md#plan-lifecycle).

**Acceptance scenarios:**

- **Core draft feedback:** Given Core feedback during a pending Attached review, the Plan stays `draft` and status
  keeps the review open without writes. Reopening preserves the round and action identity, refreshes controller
  evidence, and rejects approval against an older basis.

- **Save for later:** After Approve for Later, status reports `plan_saved`, no execution worktree exists, and
  `/wld:implement` starts the ready Plan. Approve & Run still reports `plan_ready` and continues immediately.
- **Approval recovery:** Given Plans saved an Attached decision before the process stopped, a fresh host finishes
  readiness and reports `plan_saved` for Approve for Later or `plan_ready` for Approve & Run. Status creates no
  execution attempt. After Approve & Run, the host's execution request starts the reviewed revision and replay
  returns the same attempt. Inspect-only status leaves the pending workflow and Plan unchanged.
- **Approval from another surface:** Given Core independently approved the Plan, Attached reports `plan_saved`
  unless it has a saved Run action for that approval.
- **Concurrent review:** After Core records a newer decision, the older Attached round is rejected without changing
  the Plan or its pending Attached outcome.

<a id="saved-sequence-review"></a>

**Requirement: Review a saved Sequence in the external host.**

When the user supplies a saved Sequence's parent Plan ID, Connect opens the shared grouped Plan Review for that
Project through Core. The browser shows the overview and the child Plans in execution order. The reviewer can chat
with the coordinating host, edit or annotate individual Plans, and refresh the group when any member changes. Core
owns the [Plan Lifecycle](runwield-core-prd.md#plan-lifecycle), review freshness, and durable decisions. An ordinary
Plan Review resume without a parent ID first inspects existing work and does not create a workflow.

Approve for Later saves the group. Approve & Run selects the first eligible child as the only authorized execution.
The host continues that child's ordinary implementation, validation, recording, and delivery. After Core confirms
publication, the host reports the next eligible child when there is one. Each further child requires separate user
authorization. Compact status returns the Sequence identity and continuation information without repeating the Plans.

**Acceptance scenario: Open, save, and run a saved Sequence.**

Given a saved Sequence without an open Connect workflow, the user opens it by parent Plan ID in Claude Code or
Codex. The children appear in their saved order. A chat exchange leaves review open. Feedback saves the submitted
edits against their own Plans, while a stale tab set cannot change the group. Reopening shows the latest full group.
Approve for Later leaves the group saved without an execution attempt. In a later review, Approve & Run authorizes
only the first eligible child's ordinary workflow. After publication, Connect names the next eligible child and stops
before starting it. A resume without a parent ID does not open a new workflow.

**Requirement: Answer review chat in the coordinating host session.**

Both Attached review pages offer chat. Compact status reports chat presence; an explicit current-action read returns
the oldest queued message and its selections. The host answers with `review_reply`. A question changes no Plan status,
validation gate, or review decision. A Plan change ends the round without recording Feedback and requests a revised
Plan. The pending Planner action keeps
the host’s short change summary across process restarts until the revised Plan is submitted. The next submission opens a
new round on the same page. Only structured browser decisions approve or reject.

**Acceptance scenario: Ask this session on both review pages.**

Given an Attached Plan or Code Review round, when the user sends two messages before the host replies, the host receives
them in order. The page shows each answer without deciding the review. A queued message survives a fresh Core process
and page restore: the new page shows the saved user message, resumes waiting, and displays the answer without another
submission. Stale, answered, closed-round, and out-of-order replies cannot change the workflow. A Plan change opens
the next Plan revision on the same page; a code change runs a fresh host repair and re-verification before the new diff
opens. Approval, Feedback, and further chat use the displayed revision without reopening the page. Earlier diff approval
does not carry over. A Plan change survives a fresh process as a pending Planner action with its change summary.
Retrying `review_reply` with the same operation ID returns the saved result without another effect, even with the old
revision. Core starts no model turn for chat.

**Requirement: Return saved Code Review decisions for the current diff.**

- The project's `codeReview` setting keeps its Core meaning: `none` skips the page, `ask` offers it, and `always`
  requires it. The MCP server hosts the shared `/review/code` page and saves the pending wait with its diff identity.
- Approval is structured and bound to the current candidate diff hash. A changed candidate rejects stale approval.
- Send Annotations records structured browser Feedback, not a chat turn. Browser Feedback becomes a `human_feedback`
  action for a fresh host repair worker. Core reruns configured re-verification before opening a new Code Review
  round. Core starts no model turn for that repair.
- Code Review chat is answered by the coordinating host session. A question leaves the review open. A code change
  uses the host’s change summary in the shared `human_feedback` repair path, then re-verification and a new
  diff-bound review. Chat prose cannot approve code or replace a structured decision.

**Requirement: Close Attached delivery only on shared completion proof.**

Git delivery uses Core's publication authority, recorded landing branch, sealing, and recovery. Local checks, staged
metadata, host prose, or a successful subprocess alone cannot claim publication. Only shared publication proof permits
Verified and closure with reason `delivered`, which removes active host restrictions. Non-Git work instead uses
consented shared Core in-place completion: host recording runs before Verified, and the outcome makes no Git
publication claim. Canonical Plans, Work Records, and recovery evidence remain. Normal proven cleanup can remove the
execution worktree; interrupted or uncertain delivery retains work and recovery artifacts.

A repairable publication conflict issues a durable repair action for a fresh host worker in the publication root.
The worker resolves and stages conflicted files; Core completes the merge and publication. Completion resumes delivery
without repeating passed CI, Code Review, or recording. The shared merge-repair budget persists across processes.

**Acceptance scenarios:**

- **Saved current-diff decision:** Given `codeReview: always`, status returns the saved Code Review page. A fresh
  process restores the pending wait. Approval of a different diff is rejected and does not authorize publication.
- **Human Feedback repair:** Given browser Feedback, a fresh host worker repairs the issued `human_feedback` action.
  Core reruns configured re-verification, then opens a new Code Review round for the repaired diff.
- **Publication conflict:** Given a repairable conflict, a fresh host worker receives the publication directory.
  After it resolves and stages the files, Core confirms publication and closes delivery without rerunning CI. Two
  unresolved repair completions exhaust the shared repair budget and retain recovery evidence; no third repair is
  issued.
- **Proof before closure:** Given passed local checks but no publication proof, the Attached workflow stays open. Proven
  Git publication closes it as `delivered` and releases host restrictions without claiming an onward merge.
- **Consented in-place completion:** Given consented non-Git execution, host recording precedes shared Core completion
  and Verified. The outcome reports in-place completion, not Git publication.
- Given a host message claiming completion, when required checks or delivery evidence are missing, the Plan does not
  become Verified.
- When the user submits browser review feedback, the host retrieves the durable Feedback and image paths, revises, and
  submits the next round into the same Plannotator page. Browser edits are saved once, not repeated by the Planner.
- Given an unchanged semantic Plan revision, approval records Core approval and readiness and leaves the Plan
  `ready_for_work`. A meaningful edit rejects a stale decision; formatting-only changes do not discard approval.
- Given process loss during review, the host’s resume entrypoint (`/wld:plan-review` in Claude Code or `$wld:run resume`
  in Codex) restores the most recent open workflow. A pending round reopens. The host retrieves an applied outcome
  without repeating transitions.
- When the user cancels or exits browser review, the host receives a cancellation note. Closing a tab or losing the MCP
  process does not fabricate cancellation or abandon the workflow.
- When a host cannot satisfy a required verification condition, it exposes the limitation and a supported continuation
  or deliberate abandonment without weakening Verified or silently ending the workflow.

<a id="isolation-first-planned-execution"></a>

### Isolated implementation

**Scope and maturity:** The Claude FEATURE Preview implements approved execution handoff, durable non-Git consent,
worker recovery, and guarded implementation completion through Core. Automated real-Git and fresh-process tests cover
these coordination guarantees. Host-native worker dispatch is instructed by the plugin, not sandboxed. Live acceptance
on Claude Code 2.1.293 confirms automatic handoff after browser approval, coordinator-owned completion, and fresh-host
restoration of the same worker action and worktree. No wider host-version range is declared. Validation coordination now
has automated real-Git, fresh-process, and shared-engine coverage. Delivery now continues through the shared Core
engine. Automated recovery, headed MCP review, and live Claude Code 2.1.299 Recorder checks cover this delivery slice.
The integrated evidence and release boundary are under [Preview Acceptance](#preview-acceptance). Other hosts,
QUICK_FIX, and safe-handoff fallback beyond non-Git consent remain targets.

**Requirement: Automatically hand approved work to its isolated implementer.**

- After Approve & Run and readiness, Claude immediately starts execution; no separate execution confirmation is
  required. Approve for Later stops at Ready For Work until `/wld:implement`.
- Core prepares a RunWield-owned worktree, branch, baseline, and registered execution attempt through the same authority
  used by Core Sessions. Claude discloses the directory, branch, and RunWield-owned `.gitignore` block.
- The invoking checkout is preserved, including dirty and untracked user work, except that disclosed `.gitignore` block.
- The coordinating conversation dispatches a fresh host-native worker with the Plan path, execution directory, and
  current engineer or frontend-engineer instructions. All worker model calls belong to Claude. RunWield starts no model
  Session or execution backend.
- The worker uses the execution directory, not the invoking checkout. It returns a Markdown bullet report to the
  coordinator and makes no RunWield lifecycle calls. Role instructions are guidance, not a host tool sandbox.
- External hosts must not create competing worktree isolation. RunWield's registry owns the one-live-attempt invariant.

**Requirement: Obtain durable conversational consent for non-Git execution.**

- Without remembered Core consent, Claude asks the durable disclosure question in plain text. Proceeding edits current
  files directly and skips Git-only isolation and recovery. Core remembers explicit consent for planned Plan work.
- Declining leaves the Plan ready and the workflow open; Claude must not automatically restart or ask again.
- A Git handoff failure does not silently select in-place execution. Other fallback capabilities remain targets.

**Requirement: Accept only the issued structured implementation outcome.**

- The coordinating conversation submits `task_completed` with `actionId` and the Core bullet-point `message` report.
- Core checks workflow revision, action identity, live registry identity/path/branch, and the issued Plan identity and
  revision. A changed Plan body, missing worktree, stale action, or prose claim outside the operation cannot advance
  work.
- Shared Core finalization restores a deleted execution Plan from its recorded baseline, checkpoints implementation, and
  records `implemented`. Accepted operations replay without repeating effects.
- `implemented` means implementation is recorded, not validated, Verified, or published. The workflow stays open for
  validation and publication, under [Core recovery](runwield-core-prd.md#execution-validation-and-recovery).

**Requirement: Continue shared validation with fresh host-owned workers.**

- `start_validation` runs the shared Core attempt owner and validation engine without a Core Session or model turn. Core
  owns CI, semantic convergence, finding identities, recovery, and all gate predicates. These remain authoritative under
  [Core semantic review and repair](runwield-core-prd.md#semantic-review-and-repair-id-prefix-core-rev).
- The Attached record persists each reviewer, repair, or user-decision request and its action identity. An outcome is
  saved before Core runs CI, outside the Attached record lock. A fresh process can restore the request or resume the
  saved outcome. Concurrent calls report that validation is running instead of starting competing host workers.
- A fresh Claude reviewer calls MCP `review_diff` directly. Core records returned byte ranges against that pending
  action. Listing does not count as inspection; host-supplied coverage is not accepted. The coordinating conversation
  submits the reviewer's structured outcome through `review_complete`. Core rejects incomplete coverage and stale
  candidates through its shared guards.
- A fresh repair worker receives the current focused repair instructions and existing execution checkout. It returns its
  per-item report; the coordinating conversation submits `task_completed`. A user-decision request is asked in Claude
  and returned through `validation_decision`, not guessed by the host.
- Repair workers can call MCP `review_diff` directly for their current action to inspect the checkout's full
  target-relative diff, including after restoring a pending repair. Instructions and compact artifact references expose
  this capability. Workers finish paged reads before editing and return the latest revision with their report. Repair
  reads never satisfy independent reviewer coverage; obsolete actions remain rejected.
- `/wld:validate` restores this flow. An active MCP call sends progress every 30 seconds, stopping when it returns.
  The plugin sets a one-hour per-server timeout as a backup. Start Claude with `MCP_TOOL_TIMEOUT=600000` or a higher
  value suitable for the configured check (milliseconds).
- Passed semantic review continues automatically into configured Code Review, recording, and delivery, as in Core. There
  is no `awaiting_delivery` stop. A saved child 05 `reviewed` record resumes delivery through `status` or
  `start_validation`. Review alone does not claim Verified or close the workflow.

**Acceptance scenarios:**

- After the user stops validation or closes Code Review, losing the host acknowledgement and resubmitting the same answer returns the saved pause. Running validation again requires a fresh request.
- Given an approved ready Plan, Claude automatically starts execution, reports the isolation disclosure, and dispatches
  a fresh host worker with its role and Plan path. The invoking checkout stays intact except the managed ignore block.
- Given a non-Git project without remembered consent, a fresh conversation retrieves the same question. Proceed uses
  Core's consent memory and in-place preparation; decline makes no implementation handoff and does not trigger a
  restart.
- Given a returned worker report against the issued action and unchanged Plan, Core records implementation and a Git
  checkpoint. A repeated accepted operation advances nothing twice; changed authority rejects completion.
- Given a deleted execution Plan with a recorded baseline, Core restores it and completes through its shared guards.
- Given failing CI, Core issues a repair request. A fresh Claude repair worker fixes it and the coordinating
  conversation reports completion. Core reruns CI before issuing a fresh reviewer request.
- Given a reviewer that lists files but does not read every required diff byte, Core requests a correction instead of
  accepting approval. A stale action or changed candidate cannot advance review.
- Given fresh review findings and a repair packet requiring full-diff inspection, the repair worker fetches its own
  instructions and reads every diff page directly through MCP. It can complete the repair without coordinator-proxied
  reads or shell-diff workarounds. The next reviewer must independently inspect the repaired candidate.
- Given a Core process lost during CI, another conversation reads status and resumes validation from durable claims. A
  live validation call does not block reading Attached status. Replaying an accepted completion repeats no effects.
- Given Core advances its checkpoint but the final Attached write is lost, retry reconciles the durable claim without
  reapplying the old outcome. Its original operation name and evidence remain available in the completion receipt.
- Given a final Attached write fails while the MCP process stays alive, the settled call releases its operation claim; a
  later validation call can recover without restarting that process.
- **Automatic delivery continuation:** Given accepted semantic review, Core continues into its configured Code Review
  and delivery gates without a separate delivery command. A saved child 05 `reviewed` record resumes the same flow;
  review alone is not Verified.
- Given worker or process loss, `/wld:implement` restores the same directory, action, and current role
  instructions. A lost Attached write after preparation adopts the same Core attempt; a lost write after completion
  settles the result on retry. Proven settled preparation journals heal without a second live worktree.
- Given process loss before first Plan materialization or during completion settlement, retry uses
  [Core's shared preparation and completion authority](runwield-core-prd.md#execution-validation-and-recovery). A
  partial completion retains its issued action until Core saves the checkpoint and completes registry settlement.
- Given a Plan body edit while completion waits for Core's lock, the issued completion is rejected; it cannot accept a
  newer scope. Given Core archives the execution Plan, Attached status returns `plan_advanced_in_core`, not a worker
  handoff to a missing document.

<a id="structured-evidence-not-transcript-import"></a>

### Artifact privacy and records

**Scope and maturity:** Implemented for the Claude FEATURE journey; Core owns record semantics. The integrated
headless evidence is linked under [Preview Acceptance](#preview-acceptance).

**Requirement: Record structured outcomes without importing host transcripts.**

- Ordinary host conversations remain completely outside RunWield.
- During an Attached Workflow, RunWield persists only the explicit request, structured workflow outcomes, canonical
  artifacts, review decisions, worktree evidence, validation evidence, and derived Work Records or Memories needed for
  the workflow.
- RunWield does not copy or index the raw External Agent Host conversation transcript.
- Raw host conversations remain private working space. Organizational knowledge continues to come from explicit durable
  artifacts and synthesis rather than chat-history ingestion.

**Requirement: Keep review chat temporary.**

Raw review messages, selections, and replies live only on the open Attached review round, including across restart.
Closure removes them, including from operation receipts. They never enter the Plan validation checkpoint, Work Record,
memory index, telemetry, or publication evidence. A code change stores only the host’s short change summary in repair and
delivery evidence. A Plan change records no Feedback. It keeps only the host’s short change summary on the pending
Planner action until the revised Plan is submitted, then removes it from the action and operation receipts. The revised
Plan is the durable result.

**Requirement: Use a fresh host Recorder with canonical artifacts only.**

Core issues a saved `recorder` action with Recorder instructions and canonical Plan, execution diff, and validation
evidence. A fresh host worker returns sections; the coordinator submits them unchanged through
`work_record_completed`. No RunWield model preset or Core Recorder Session is required. Core owns validation,
persistence, deduplication, and derived indexing under [Work records](runwield-core-prd.md#work-records).

One invalid submission returns validation errors and allows one fresh Recorder retry. A second invalid submission
records failure and does not block publication. The delivery notice separates delivery from recording failure.
Supersession proposals remain “decide later” during Attached delivery; the notice names `wld wr supersede` for later
use. The earlier record remains current until explicit confirmation.

**Requirement: Suggest manual checks without a Core Manual QA turn.**

Attached delivery starts no Core Operator or Manual QA model turn and saves no Epic-child Manual QA artifact. After
`delivered`, the host suggests manual checks from the Plan in the conversation. RunWield does not save these checks as
documents, Memories, or Work Records. The suggestions do not claim user verification. Core's
[Manual QA checklist setting](runwield-core-prd.md#manual-qa-checklist) does not control these suggestions.

Shared requirements: [Core Work records](runwield-core-prd.md#work-records) and
[capability-organized PRD authoring](runwield-core-prd.md#capability-organized-product-requirements-id-prefix-core-prd).
Attached planning uses the same guidance within each user project’s own PRD structure.

**Acceptance scenarios:**

- **Canonical-only recording:** Given a pending Recorder action, a fresh host worker receives canonical artifacts, not
  the host conversation. Core accepts valid sections through the same record rules as Core execution, without a Core
  model turn or preset. Private host text is not copied into records, indexing, telemetry, or publication evidence.
- **Bounded invalid recording:** Given two invalid Recorder submissions, the first returns errors for one retry; the
  second records failure. Publication continues and the notice reports both delivery and recording outcomes. If the
  process stops after publication but before the response is saved, recovery still reports the Recorder submission as
  rejected and delivery as complete. Retrying that submission returns the saved rejection, not success.
- **Deferred supersession:** Given a Recorder supersession proposal, Attached delivery leaves the earlier record current
  and names `wld wr supersede` for a later user decision.
- **Conversation-only manual checks:** Given delivered work, the host suggests checks from the Plan without a Core Manual
  QA turn or any saved checklist artifact. The suggestion does not claim that the checks ran.
- When an attached change completes, eligible Work Records are synthesized from its explicit request, artifacts, and
  structured outcomes without importing the host transcript.
- Given ordinary host conversations outside RunWield, when project memory or record search runs, those conversations
  have not been passively ingested.

<a id="lazy-project-onboarding"></a>
<a id="local-on-demand-core"></a>
<a id="recovery-experience"></a>

### Lazy project setup and recovery

**Scope and maturity:** The Preview uses short Core operations for activation, Triage, planning, durable browser review,
and execution handoff. Activation and Triage write nothing to the repository. Plan submission previews required runtime
and ignore setup; execution discloses its worktree and branch. Fresh processes restore review decisions, consent
questions, implementation actions, and accepted results. No always-running service is required. Saved validation and
delivery actions use shared Core recovery, with automated fresh-process checks and headed MCP review restore.
[Preview Acceptance](#preview-acceptance) owns the integrated evidence and release boundary.

The Codex adapter uses the same saved actions and recovery authority. Its `$wld:run` skill selects
start or resume from the user's intent; a resume first presents the latest open local workflow's Plan and current step.
[Cross-host continuation](#compatibility-and-honest-availability) owns the required originating-host disclosure and
artifact-based handoff. Shared runtime tests do not qualify either Codex surface's complete live journey.

**Requirement: Verified Project move and link continuity.** Deliberate Core Project entry binds original Attached
Workflow directories to stable identity. Status by ID, latest-open restore, current instructions, callbacks, and accepted
next operations follow those verified bindings and retain the original record and lock path. Lookup changes no revision,
request, pending action, or accepted-operation receipt. Historical request evidence remains historical; current checkout
paths are resolved separately. Planning and review may continue in an accepted linked clone; first execution binds to
that clone's repository, independently of the request's origin. Other linked repositories can discover the workflow but
cannot take over its execution attempt. Compatibility, consent, current-action, and revision checks continue to apply.

**Move/link acceptance scenarios:**

- After RunWield confirms a Project move, re-entering the Project lets a fresh process restore the same
  workflow and action IDs. Its next accepted operation advances the existing revision once; replay changes no bytes.
- Given accepted linked clones, lookup reaches their bound histories. A declined clone or foreign workflow ID grants no
  mutation authority, and incompatible hosts retain their existing refusal.
- Given a workflow created between successive confirmed moves, restore and continuation retain its intermediate
  historical root and original storage directory.
- Given an unrelated directory reusing a moved Project's old root, status reports the location mismatch, latest-open
  restore excludes the old workflow, and instructions and callbacks retain the foreign-Project refusal.
- Given a workflow created in clone A and planned, reviewed, and first executed in accepted linked clone B, B can read
  current instructions, complete the action, and replay accepted operations without changing historical request evidence.
  A and other linked repositories cannot advance that execution attempt.
- Given a retained execution attempt, another linked repository cannot silently become its execution checkout.

**Requirement: Distinguish active validation from recovery.** Read-only inspection identifies an owned, unsettled
validation operation as running, with its operation identity, start time, and available checkpoint progress. It does
not suggest starting another validation operation. Recovery guidance appears after the operation has settled or its
owner is gone; elapsed time alone does not establish interruption. Shared Core owns
[latest-failure repair context](runwield-core-prd.md#validation-id-prefix-core-val) and full validation before publication.

**Requirement: Start with necessary setup and preserve work after interruption.**

- Large reviews retain each immutable validation request once. Reading another diff page adds its replay result and
  coverage receipt, not another copy of the entire candidate. Exact operation replay and candidate identity remain
  unchanged after process restart.
- Core reads existing expanded records with memory bounded by individual requests and replay results. Passive reads
  leave the record untouched; the next guarded write converts it to compact storage without changing its action,
  revision preconditions, historical operation responses, or review coverage. Missing or altered retained request
  evidence refuses continuation rather than weakening review.

- A user must be able to run the first Attached Workflow in an uninitialized trusted repository.
- Full `wld init` is not an entrance requirement.
- Attached operations require a home directory for durable records. Without `HOME`, they return `home_unavailable`
  with guidance to set it, and write nothing to the repository. There is no repository or temporary-storage fallback.
- RunWield creates only the artifacts required by the invoked workflow and clearly previews material repo-local changes.
- Richer context and memory seeding remain available through a namespaced host action such as `/wld:init`.
- Supporting actions may be namespaced under RunWield, but internal lifecycle transitions must not become a cluttered
  command suite.

- The first Connect release does not require an always-running daemon or Session Host.
- The host adapter may invoke local RunWield Core capabilities on demand.
- Saved Plans, work, review outcomes, and recovery evidence must allow useful continuation or explicit retry after
  process loss.
- Moving a checkout while retaining its old path as a symlink must preserve Connect continuation through either path.
  Passive reads leave saved records unchanged; mutations share the original revision, lock, and operation receipts.
  A missing alias or a different checkout does not establish continuity, and competing record locations must not be
  silently combined.
- A persistent local service may be added later for performance or cross-client continuity, but it is not part of the
  acquisition prerequisite.

- Closing the host stops running Core checks. The next resume runs interrupted checks again without recording a failure
  for the stopped run.
- Process loss must preserve Plans, implementation work, completed results, and useful recovery evidence.
- RunWield must distinguish safe continuation from uncertain external side effects.
- Recovery first reconciles partial effects from available evidence. RunWield automatically repairs its own locks,
  settings, storage, and Plan synchronization without asking users to operate that machinery. Only a remaining external
  prerequisite or consequential user choice requires input; uncertain external effects are never blindly repeated.
- Connect follows [Core execution and recovery](runwield-core-prd.md#execution-validation-and-recovery): publication or
  deliberate user abandonment are the only delivery conclusions. Host turn cancellation and retry limits preserve the
  workflow for continuation.
- RunWield Connect does not promise exact continuation at an interrupted token or exactly-once replay of arbitrary host
  tool calls.

**Acceptance scenarios:**

- Given a trusted uninitialized repository, when the user starts their first attached change, full `wld init` is
  optional and material required repository changes are previewed.
- Given no home directory, activation, status, and current-action reads return `home_unavailable`. No `.wld` directory
  or other repository artifact is created.
- Given a saved workflow and a checkout moved with its old path retained as an alias, inspection by workflow ID and
  latest-open-workflow lookup find the same saved action. Continuing through either path uses one record directory,
  preserves operation replay, and rejects stale revisions. A move without that alias still reports recovery.
- When host or Core processes stop, saved Plans and work remain available for useful continuation or explicit retry.
  `/wld:plan-review` restores browser review; `/wld:implement` restores the execution handoff described in
  [Isolated implementation](#isolated-implementation), including the same registered worktree after worker loss.
  Codex uses its single RunWield skill for the saved step instead of requiring separate commands or an internal ID.
- Given CI held at an external boundary during a validation call, concurrent inspect-only status reports running and
  leaves durable records unchanged. A duplicate start is rejected. After actual interruption, native recovery resumes
  safely and replay does not duplicate completed CI or receipt application.
- **Saved planning context:** Given process loss before Triage or planning completes, `/wld:plan-review` restores
  the pending action. `get_instructions` returns the saved explicit request and, for the Planner, the saved Triage
  outcome. A new conversation does not need the old conversation's text.
- **Continue planning an existing Epic child.** Starting or resuming work on a chosen draft child opens that
  saved Plan for editing. A child stored only in Git needs an explicit import. If planning needs an isolated
  checkout, RunWield checks the target branch and preserves unrelated changes in the user's checkout. Checking
  status, reading instructions, and viewing the Plan leave worktrees untouched. If preparation fails, the user
  can retry the same child after resolving the issue.
- **Saved delivery recovery:** Given process loss during Code Review, recording, artifact sealing, publication, or
  cleanup, a fresh host conversation uses the host’s resume entrypoint to continue from shared durable evidence.
  Accepted sections and decisions are not repeated. Plans, work, Work Records, and recovery evidence remain available;
  uncertain publication is reconciled before retry. If Core settled a repair completion into a CI decision but the
  final Attached write was lost, recovery shows the same saved decision without running CI again.
- **Interrupted checks:** Given a running Core validation command, closing the host stops the owned command process tree
  and MCP process. Resuming in the host runs the checks again; the stopped run records no CI failure, repair
  attempt, or user pause.
- **Interruption is not abandonment:** Given failed publication, retry limits, turn cancellation, or host quota loss,
  the workflow remains resumable. Closing the host or the review page does not abandon delivery or delete retained work.
- When an interrupted command may already have changed external state, recovery reconciles available evidence and asks
  for a user decision only if external uncertainty remains; it never blindly replays the command.

<a id="host-compatibility"></a>
<a id="product-constraints-and-compatibility"></a>
<a id="documentation-and-positioning"></a>

### Compatibility and honest availability

**Scope and maturity:** The Core-owned [Compatibility Matrix](../../packages/connect/compatibility.ts) recognizes
Claude Code and Codex. Claude's tested entries and [host guide](../user-documentation/connect-claude-code.md) retain the
source and permission limits in [Preview Acceptance](#preview-acceptance). Codex has no tested-version entries yet;
policy coverage includes Codex `0.164.x` separately from its exact-run ledger. Protocol probes do not qualify a complete desktop or CLI
workflow. Other hosts and stable support remain targets.

Core checks every evidence-carrying operation before dispatch. Unrecognized hosts reject with `unsupported_host`.
An incompatible adapter contract or host below its tested floor also rejects without changing the workflow, Plan, or
worktree. Unqualified or unreported versions continue quietly. Core retains internal assessments and evidence, while
model-facing results omit nonblocking compatibility assessments, including saved legacy notices. Prerelease
ordering still applies to the minimum-version check. Current-action instruction, artifact, and pending-chat reads require
current host evidence and reject under these same rules without returning work content.

Both adapters use the shared MCP carrier. It derives host identity from recognized MCP initialization names. Claude
supplies its installed manifest path; Codex supplies bounded version and contract arguments in its installed MCP launch
configuration. Package checks keep those arguments synchronized with its manifest. A launch option or model-supplied
evidence cannot make an unrelated client a supported host. Status remains readable with a stale adapter for recovery, reports the current assessment when evidence
is supplied, and does not continue validation for a rejected host. Fresh role instructions and browser labels identify
the coordinating host; the adapter does not persist copied prompts or start a Core model session.

A user may resume a Claude-started workflow in Codex or a Codex-started workflow in Claude. The host shows the Plan name
(or saved request before a Plan exists), current step, and originating host before continuing; it does not ask for a
second approval merely because the host changed. An initial `status` inspection returns that summary without
reconciliation, validation, publication, or review hosting; normal status continues only after disclosure. Compact status
projects the activation host and a request preview of at most 160 characters from the existing record.
Original evidence remains intact, current operations record the caller, and revision/action guards apply unchanged.

**Requirement: Disclose tested host support and limitations.**

Each integration uses the host's reliable capabilities to deliver the same RunWield behavior. Unsupported actions and
weaker guarantees must be disclosed before users depend on them. A host's API list alone is not evidence that a RunWield
journey works there.

Connect keeps the external host responsible for every model call while RunWield supplies consistent planning,
validation, recovery, and records. ACP serves a different journey: an external client talks to a RunWield-executed
Session. Users must understand which mode they are choosing.

Before starting work, disclose whether the host can:

- run isolated implementation and independent review;
- use the required tools and review interactions;
- cancel and recover work reliably;
- install, update, disable, and remove the integration cleanly.

Role boundaries during an Attached Workflow come from RunWield's role instructions, as they do in Core. For example, the
Planner is told to write only Plan files; neither Core nor Connect blocks its other tools. Do not describe these
instructions as a hard restriction, and do not claim independent verification when review lacks independence. Preserve
the user's host permissions. A model's claim of completion cannot replace actual validation and delivery evidence.

Maintain qualified release families separately from exact acceptance-run entries and clear Preview or stable labels.
Stable hosts (`1.0.0` and later) share coverage within a major; pre-1.0 hosts share coverage within a minor. Claude
major `2` and Codex minor `0.164` are covered. Claude’s minimum remains `2.1.303`; Codex has no minimum. Prerelease and
build suffixes retain their numeric family. New stable majors and pre-1.0 minors need acceptance qualification before
coverage expands; stable minor/patch and pre-1.0 patch updates need no individual acceptance entry. Coverage never
claims an exact-version run or a completed desktop/CLI journey. Routine compatibility notices are suppressed in both
plugins, including notices from older compatible Core. Actionable blocking diagnostics remain visible. Architecture and implementation Plans choose
transports, role dispatch, tool contracts, and host-specific hooks; this PRD defines the outcomes those choices support.

- The README must position RunWield as the planning, verification, and organizational-memory layer for AI software
  development and explain Connect, Core, and Workspace together.
- RunWield Connect must appear as a distinct plugin ecosystem, with current Preview or stable availability shown per
  External Agent Host.
- Host-specific guides must cover installation, `/wld:request` activation, optional `/wld:init`, review,
  permissions, local artifacts, privacy boundaries, recovery, updates, disablement, and uninstall.
- Documentation must distinguish available adapters from planned targets and must not imply parity based only on a
  host's listed APIs.
- Core and Workspace comparisons may explain genuine workflow, integration, and collaboration advantages without
  suggesting that Connect is an intentionally incomplete trial.

**Acceptance scenarios:**

- Given an unrecognized host with a tested version number and supported adapter contract, activation rejects with
  `unsupported_host` before changing any workflow, Plan, or worktree. Selecting the Codex adapter or supplying claimed
  Codex evidence in tool arguments does not bypass the host check. Status remains readable for recovery.
- Given Claude `2.1.304` or `2.99.0`, or Codex `0.164.0-alpha.11.1`, `0.164.0`, or `0.164.1`, Core records
  compatible family coverage and returns no routine compatibility material. The exact acceptance ledger stays unchanged.
- Given Claude `3.0.0`, Codex `0.165.0`, or an unreported version, work continues quietly with an internal unqualified
  or unreported assessment. Codex `0.165.0` requires separate qualification; it does not inherit `0.164.x` coverage.
- Given a prerelease below Claude’s `2.1.303` minimum, Core rejects with actionable update guidance.
- Given an open workflow from either supported host, the other host restores its same identity, Plan and pending action,
  shows the handoff summary, and continues with current-host instructions. Stale outcomes remain rejected, and a host
  change neither creates a new workflow nor resets approval.
- Given a saved action and a rejected current host or adapter, instruction, artifact, and pending-chat reads return
  the compatibility rejection and no work content. Status returns the current assessment without continuing validation
  or changing the workflow revision.
- When a user chooses an adapter, its guide shows tested versions, Preview/stable availability, permission requirements,
  and unsupported interactions before they depend on them.
- When compatibility is presented, role instructions such as the Planner's Plan-only writes are not described as hard
  enforcement, and a host that cannot run independent review is not presented as providing it.
- When the user compares Connect with Core execution backends or ACP clients, documentation identifies who owns the
  conversation and makes model calls.

<a id="first-class-product-organic-conversion"></a>

### First-class Connect use

**Scope and maturity:** Lasting product commitment; delivery follows the adapter stages below.

**Requirement: Support users who choose to remain in their external host.**

- RunWield Connect is a supported destination for users who never adopt another RunWield surface.
- Connect journeys stay in the External Agent Host and its browser review surface. They must not require users to
  operate the `wld` CLI or TUI. Claude restores review through `/wld:plan-review` and host tools; Codex uses the
  explicitly invoked RunWield skill. Compatible local Core on PATH is the shared installation prerequisite.
- Each host guide documents native installation, activation, continuation, updates, disabling and removal. It separates
  source-checkout use from published marketplace and released binary availability. Codex desktop and CLI qualification
  remain separate; success in one does not establish the other.
- Primary product outcomes are successful verified work, retained use, and trustworthy recovery.
- Movement to direct Core use or Workspace is a secondary organic outcome.
- Product-family messaging may explain genuine integration and collaboration advantages but must not reserve feasible
  Connect capabilities solely to manufacture conversion pressure.

**Acceptance scenarios:**

- Given a user who stays permanently in their external host, when an applicable workflow is supported, they receive its
  full feasible behavior without being forced into Workspace or direct Core use.
- Given a Codex desktop or CLI user, when they follow the [Codex guide](../user-documentation/connect-codex.md), they
  can identify the native entrypoint, local Core prerequisite, current qualification limits, and recovery path without
  adopting Core's Session interface or configuring another model provider.
- When adoption is evaluated, successful verified work, recovery, and retained use matter directly; conversion is not
  manufactured by removing feasible features.

## End-to-End Preview Acceptance Journey

**Maturity:** The saved headless Claude Code result covers all 16 steps below, installation lifecycle checks, privacy,
and operation provenance. See [Preview Acceptance](#preview-acceptance) for the exact source and permissions boundary.
A complete default-permissions walkthrough is also required before Preview release; historical slice runs do not
replace that proof.

The Claude Code Preview is complete only when a user can perform this bounded end-to-end journey:

1. Install the first-party Claude Code adapter and compatible local Core dependencies through one documented onboarding
   flow.
2. Start from a trusted but otherwise uninitialized Git repository.
3. Invoke RunWield for a FEATURE-sized User Request in an existing Claude Code conversation.
4. Have Claude perform RunWield Triage and plan under the RunWield Planner instructions.
5. Have Claude produce a canonical RunWield Plan and submit it through Core-owned lifecycle operations.
6. Ask Claude a question from Plan review, receive its answer on the page, then request a Plan change and review the
   revised Plan on the same page. Structured Plannotator Feedback remains available.
7. Approve the Plan through Plannotator and pass the normal Readiness Gate.
8. Create or reuse a RunWield-owned execution worktree and capture the execution baseline.
9. Have a Claude-hosted implementation worker complete the approved Plan in the worktree.
10. Run the configured local validation command and independent Claude-hosted Semantic Code Review.
11. Return blocking Review Issues to a Claude-hosted repair worker and independently re-verify repairs under the normal
    bounded convergence policy.
12. Complete optional human review when configured. Ask Claude from Code Review, then request a code change. Review the
    re-verified diff and make a structured decision; chat itself never approves.
13. Merge validated work back through RunWield's existing worktree safeguards and record the Plan as Verified only after
    merge-back succeeds.
14. Generate the canonical Work Record and eligible memory outcome without importing the Claude transcript.
15. Cancel, restart, or lose either host or Core processes at supported boundaries and recover or retry without blind
    replay or silent lifecycle corruption.
16. Continue using the same Claude Code installation normally for requests that do not invoke RunWield.

## Release Strategy

### Preview and stable releases

Release the Claude Code and Codex adapters together through `RunWield/plugins`. Qualify a host surface for FEATURE
Preview after its complete FEATURE journey passes end to end. A Preview states the capabilities and host surfaces that
passed acceptance. It may include lighter Routing Intents that meet their usual requirements. Preview coverage does
not imply support for all Routing Intents.

An adapter becomes stable only when:

- every canonical Routing Intent is supported or explicitly proven irrelevant to Connect;
- lifecycle, review, isolation, validation, recovery, Work Record, and memory behavior meet the shared RunWield semantics;
- supported host versions pass repeatable black-box integration coverage;
- upgrade, disable, uninstall, and stale-workflow recovery behavior are documented and tested.

Qualify each host and surface separately. The [Claude Code guide](../user-documentation/connect-claude-code.md) and
[Codex guide](../user-documentation/connect-codex.md) list evidence and limits. A package in source is not proof of a
published release. Future adapters reuse the shared Core contract.

## Success Criteria

### Preview Acceptance

**Recorded evidence:** [Claude Code 2.1.303](../../test-support/connect/claude/acceptance/results/claude-code-2.1.303.json)
passes the 16-step headless journey and the extra lifecycle, safety, and provenance checks. The result identifies its
Core commit, dirty-source digest, adapter contract, plugin version, and bypassed permissions in a throwaway repository.
The [Compatibility Matrix](../../packages/connect/compatibility.ts) and
[Claude guide](../user-documentation/connect-claude-code.md) name exactly that tested version and its limits.

Preview release also requires a complete default-permissions headed journey against the final source. The saved
headless result does not prove its permission prompts or later source changes. Stable and later-host support remain
targets.

- A user can install RunWield Connect for Claude Code without configuring a second model provider or RunWield account.
- A normal Claude Code request made after installation without explicit Connect invocation receives no RunWield prompt
  injection, restriction, or workflow state.
- A first `/wld:request` FEATURE request works in an uninitialized trusted Git repository.
- No LLM call in the journey is made outside Claude Code.
- Plan review and Feedback use canonical RunWield artifacts and Plannotator.
- Implementation occurs in a RunWield-owned worktree and does not begin before approval and readiness.
- Workflow Validation uses the normal configured CI, semantic review, repair, optional human review, and merge-back
  semantics.
- The Plan becomes Verified only after all existing verification requirements pass.
- A Work Record is produced from structured evidence without copying the Claude transcript.
- At least one interrupted planning/review wait and one interrupted execution/validation boundary recover or require
  explicit retry safely in black-box tests.
- Disabling the Connect plugin leaves canonical Plans, Work Records, and recovery evidence intact while restoring
  ordinary host behavior.

### Codex acceptance

The Codex adapter must qualify its own host behavior. Claude evidence does not qualify Codex. The acceptance runner
separates native installed-package protocol checks from real ephemeral host skill execution with explicit package configuration.
Neither scope alone proves the desktop UI journey or permits a tested-version compatibility entry.

Observed evidence is saved for Codex `0.164.0-alpha.11.1` at source `a2ff2ef73`: the
[installed protocol summary](../../test-support/connect/codex/acceptance/results/codex-0.164.0-alpha.11.1-installed-protocol.json)
and [source-skill summary](../../test-support/connect/codex/acceptance/results/codex-0.164.0-alpha.11.1-source-skill.json) both pass
their stated scopes. The live run uses explicit package configuration and full access in disposable repositories.
Installed complete-workflow, desktop UI, default-permissions and stable-version qualification remain open.

- Native qualification must observe the actual MCP client identity and version, installed tool discovery, stale-action
  and transcript rejection, and restoration after process loss and plugin reinstallation in disposable repositories.
- Live qualification must observe Codex-owned model calls, execution in Core's checkout, real validation and recovery,
  direct independent reviewer reads, repairs, browser decisions, publication and Work Records. Parent reads and worker
  prose cannot substitute for fresh-context, candidate-bound review evidence.
- Worktree isolation preserves invoking source bytes, branch, HEAD and protected Git status through delivery. Only the
  current Plan, Core lifecycle files and `.gitignore` setup may change in the invoking checkout.
- The live runner correlates worker threads with native spawn events. It records spawn settings, identifiers
  and diff-byte receipts, while discarding raw conversation content and disabling inherited MCP servers for the run.
- Saved summaries identify the exact source digest, adapter, host surface, permissions and remaining gaps. Missing
  authentication, incomplete provenance and unavailable desktop evidence remain explicitly unproven. Raw conversation
  text and credentials do not belong in committed summaries or Core artifacts.

**Acceptance scenarios:** A protocol-only passing result cannot qualify a complete Codex version. A missing executable
or absent/rejected host authentication produces blocked, unproven evidence without storing account details or raw errors.
A completed parent review or inherited-context worker without independently observed fresh worker reads fails qualification.
A private transcript sentinel found in durable artifacts fails qualification even when the workflow delivered.

### Conversation acceptance

[Automated conversation tests](../../apps/cli/cmd/attached/conversation.test.ts) cover direct and routed roles through
both MCP adapters, current overrides and Skills, settings inheritance, storage/privacy, replay, bound-Plan preservation,
and selection of older open delivery work. These checks do not prove live host dialogue or native model selection.

**Source-role observations, 2026-11-12 (America/New_York):** Claude Code `2.1.322` and Codex app-server
`0.164.0-alpha.11.1` each completed both roles through both entry paths: eight combinations, each with a substantive
initial answer or interview question and a relevant response to the next user reply. These checks used full access
only in disposable Git projects. Core ran from this dirty source worktree, based on
`919b03a4b3e4c0f5f9630eab8d248c3caa1e3c42`. Claude loaded the source plugin with its native commands. Codex used the
packaged Skill files by explicit path and native MCP; installed discovery was checked separately by the package test.
A temporary Codex installation supplied `0.164.0-alpha.11.1`; the system CLI was `0.167.0-alpha.4.1`.
The role-dialogue source probes used Claude plugin metadata `0.2.3` and Codex `0.1.0` before the cache-version bumps;
the subsequent planning probes used `0.2.4` and `0.1.1`. These are dirty-source observations, not claims for older
published packages.

Observed outcomes:

- Guide cited the fixture README accurately, answered a follow-up, and saved ordinary Markdown only after a request.
  Claude reported the absent image capability without a file claim. Codex used its available native image capability;
  the direct-entry output was verified as a real PNG.
- Ideator interviewed across two user replies and wrote the requested PRD after reading the current document format.
  It reported the file path without claiming Core registration or Memory writes. Saving the PRD started no planning.
- Inherited Codex preferences kept role work in the current thread. Explicit `model: gpt-6.1-sol` and
  `reasoning_effort: high` were observed in native `spawn_agent` arguments with `fork_turns: none`. The fresh worker
  fetched its own role instructions and continued through the interview and requested PRD. Its thread ID remained
  `01a1d0a7-fb82-7472-be97-9ef035420514` across subsequent `followup_task` calls. An unsupported `gpt-5.4` probe
  returned an explicit diagnostic and made no substitute role changes.
- An explicit planning request after PRD synthesis started a new normal request in each host. Router returned
  `PLANNED_CHANGE`, Core prepared planning through `start_planning`, and `plan_written` opened the normal pending
  browser review at revision 4. Claude workflow `dbab076c-2ba1-e431-b19b-2da626263247` and Codex workflow
  `d5e875a3-47af-e33a-6997-690e54323eec` remained at review. Neither run approved, executed, or published the Plan.
- With older planning work open, each host answered a newer routed Guide question and then inspected the older open
  workflow at revision 2. Claude selected `07044353-3917-9a08-8563-50e52b0be317`; Codex selected
  `54db6d08-6a9c-d4c5-ef7c-60f0abf7aa6c`. Inspection started no planning or review.
- Direct entries left no Core workflow record or Session. Each routed discussion left one closed revision-2 routing
  record with no pending action or Plan. Its stored bytes contained no role instructions, dispatch settings, or later
  user replies. Host transcript logs stayed outside Core storage and are not included here.

**Verification gaps:** these observations do not qualify complete installed-plugin conversations, desktop UI, or
normal permission prompts. The planning probes stopped at pending browser review; review decisions and downstream
execution were not part of these conversation probes. Automated delivery tests retain coverage of those gates.
Historical evidence above is unchanged, and these observations add no Compatibility Matrix entry.

### Stable Product Outcomes

Measure:

- successful installation and capability preflight rate;
- first Attached Workflow activation rate;
- time from installation to first reviewed Plan and first Verified Plan;
- Attached Workflow completion, failure, cancellation, and recovery rates;
- percentage of planned workflows that preserve worktree isolation;
- validation and semantic-review convergence outcomes;
- retained Connect use across Projects and time;
- frequency and cause of host-capability fallbacks;
- voluntary adoption of direct Core use or Workspace as a secondary metric.

Metrics must be privacy-safe and must not contain raw prompts, host transcripts, source content, secrets, or sensitive
paths. Adoption of other RunWield surfaces must not be optimized by reducing Connect capability.

## Risks and Mitigations

### Host API Churn

Plugin, hook, permission, worker, and worktree APIs may change independently. Maintain pinned compatibility ranges,
black-box adapter tests, explicit Preview labels, and fast-failing preflight diagnostics.

### False Enforcement Claims

Role boundaries are instructions, not sandboxes, in Connect as in Core. Do not describe them as enforcement. The
guarantees that matter are enforced where RunWield owns the fact: Plan Lifecycle guards, approval and readiness,
RunWield-owned worktrees, validation evidence, and merge safeguards.

### Split-Brain Workflow State

The host and Core may both appear to track plans or completion. Core must remain the sole Plan Lifecycle authority.
Users must see the current Plan and outcome consistently, and approval must apply to the version actually reviewed.

### Untrusted Host Assertions

A model may claim it planned, completed, repaired, or reviewed work without sufficient evidence. Core must validate
artifacts, lifecycle state, diffs, CI results, review-result consistency, and merge outcomes before recording durable
transitions.

### Worktree Handoff Failure

The parent host conversation may not be able to move safely into a RunWield worktree. Prefer host-native isolated
workers and tested worktree hooks. Use explicit in-place consent only when supported by existing Core semantics and
disclose the recovery trade-off.

### Permission and Trust Friction

Adapters contain executable local code. Use host-native install and trust review, disclose local Core access, keep hooks
inert outside Attached Workflows, never auto-loosen host permissions, and make disable/uninstall behavior clear.

### Workflow Deadlock

A host turn, browser review, local Core process, or worker may wait indefinitely for another surface. Show what is
waiting and why, support cancellation, and offer recovery when an interaction is interrupted without assuming uncertain
actions completed.

### Host Quota and Cost

Independent planning, implementation, review, repair, and recording roles consume the user's host quota. Use context
parsimony, bounded retries, and clear progress reporting. Do not hide the fact that stronger verification may require
multiple host model calls.

### Product and Control-Direction Confusion

Users may interpret Connect as RunWield taking over the host, as a weaker verification tier, or as the same
thing as Core invoking Claude as an Execution Backend. Documentation must consistently explain who makes model calls,
when RunWield is active, which system owns workflow truth, and why direct Core use or Workspace may offer a smoother
experience without changing Verified semantics.

## External Feasibility Evidence

The following research references informed the product direction. They are feasibility evidence, not a fresh
host-version compatibility audit:

- [Claude Code hooks](https://docs.anthropic.com/en/docs/claude-code/hooks-guide) can inject context, block tool use,
  continue stopped turns, participate in permission decisions, and package through plugins or active Skills. Hook
  denials can tighten policy even under permissive host modes.
- [Claude Code Skills](https://docs.anthropic.com/en/docs/skills),
  [plugins](https://docs.anthropic.com/en/docs/plugins), and [subagents](https://docs.anthropic.com/en/docs/sub-agents)
  provide first-party distribution and host-owned role or worker surfaces.
- [Codex customization](https://developers.openai.com/codex/customization/overview) supports Skills, plugins, MCP, and
  subagents. [Codex hooks](https://developers.openai.com/codex/hooks) can inject context and intercept many local tools,
  but official documentation warns that specialized paths may not use the default hook path.
- [OpenCode plugins](https://opencode.ai/docs/plugins/) provide event hooks, custom tools, SDK access, and npm or local
  distribution.
- [Pi extensions](https://pi.dev/docs/latest/extensions) and [Pi packages](https://pi.dev/docs/latest/packages) provide
  broad command, tool, event, UI, and package extension surfaces.

These are feasibility facts, not a guarantee of parity. Each qualified host release family requires capability
evidence under the [compatibility policy](#compatibility-and-honest-availability); coverage does not imply an exact-version run.

## Out of Scope

- Replacing the External Agent Host's model, authentication, billing, or ordinary conversation experience.
- Running RunWield-owned LLM calls during an Attached Workflow.
- Passive inspection or governance of host requests that do not explicitly invoke RunWield.
- Importing raw Claude Code, Codex, OpenCode, or Pi conversation transcripts.
- Creating a weaker Attached-specific Plan Lifecycle or verification status.
- Rebuilding Plannotator review interactions independently inside every host.
- Requiring an always-running daemon or Session Host for the first release.
- Promising exactly-once replay of arbitrary interrupted host commands, model turns, or filesystem side effects.
- Tamper-proof enterprise enforcement when users or administrators can disable the adapter or its hooks.
- Shipping shallow simultaneous adapters for all External Agent Hosts before the Claude FEATURE vertical slice works.
- Withholding otherwise feasible Connect capabilities solely to encourage direct Core or Workspace adoption.
- Replacing External Work Sources or adding ticket lifecycle synchronization.

## Open Questions

- **Claude version and limits:** The matrix records the passing headless journey on Claude Code 2.1.303. The guide
  discloses the Planned Change route for code work, host-instructed role boundaries, no hooks or `/wld:init`, timeout settings, and
  the exact source and permission mode. Which prompts appear in a complete default-permissions headed journey remains
  an acceptance question. Other host/version ranges need their own evidence.
- **Claude installation and update:** Use the `runwield` marketplace and `wld@runwield` plugin, with Core installed
  separately through its installer or package manager. Core owns compatibility checks and exact update guidance. Stable
  packages come from `RunWield/plugins`; local source-checkout packages also use `wld@runwield`.

Transport, internal workflow contracts, and worker coordination belong in architecture and implementation planning.
