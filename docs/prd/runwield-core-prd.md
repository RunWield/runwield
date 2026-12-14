# Product Requirements Document (PRD): RunWield Core

**Document role: Living central PRD.** Shared local workflow principles and lasting Core product requirements.

This PRD defines the user needs and outcomes for **RunWield Core**: local planning, execution, conversation, validation,
and recovery. [Domain language](../domain-language.md) defines the shared product terms. Architectural choices belong in
ADRs, implementation steps and remaining work in Plans, and delivery evidence in Work Records. Fold lasting requirements
from completed feature PRDs into this document.

Each capability states its scope and maturity. A listed capability does not establish that every journey using it is
complete.

## Vision & Strategy

**RunWield Core** is an opinionated, local-first coding harness for AI-partnered software planning and execution. It
replaces "chat-and-hope" AI with Plan-by-Default work: requests go to specialized Agents, project and Session context
persist, implementation work is validated, and durable Plan artifacts stay in the repository.

Core is the free local engine behind the broader RunWield product:

- local `wld` CLI
- interactive TUI
- local browser Workspace client
- Plan lifecycle and validation workflows
- local Markdown Plans, PRDs, ADRs, and Work Records
- Agent definitions, skills, tools, and model configuration
- consistent Sessions and workflows across TUI, ACP, and Workspace

Core stays compatible with `@earendil-works/pi-coding-agent` conventions, APIs, Session behavior, model and provider
configuration, and skill and tool ecosystem expectations. RunWield diverges only where its planning, lifecycle,
validation, memory, or Workspace goals need a distinct product surface.

## Core Philosophies

- **Plan-by-Default:** Material work becomes a reviewed Plan unless it is an `INQUIRY`, an `OPERATION`, or a `QUICK_FIX`.
- **Right ceremony for the request:** Router matches the workflow to the request, so simple tasks stay light and large
  work gets a complete specification.
- **Artifacts over vibes:** Plans, PRDs, ADRs, and Work Records are durable project memory.
- **Session continuity:** Fresh Sessions start with Router. Follow-up messages stay with the specialist that owns the
  topic until the user starts fresh or returns to Router.
- **Work protection:** RunWield preserves user work and asks before any action that could destroy it.
- **Tool-driven workflow:** Agents declare intent with workflow tools; orchestration code owns lifecycle transitions,
  execution, validation, and recovery.
- **Local-first control:** Core provides an independently useful local workflow.
- **Context parsimony:** Agents use targeted project context, memory recall, code intelligence, and Plan artifacts.
- **Pi compatibility by default:** RunWield follows Pi Coding Agent conventions where its product vision allows.
- **Extensible but guarded:** Users customize Agents, skills, prompt templates, and tools; protected workflow tools keep
  Core workflows intact.
- **Two workflow conclusions:** A delivery workflow ends with confirmed publication or the user's deliberate
  abandonment. RunWield repairs its own machinery. See
  [Workflow completion and automatic recovery](#workflow-completion-and-automatic-recovery).

## Capability Requirements

Each capability below owns its named requirements and acceptance scenarios. Scope labels record product commitments;
they are not a release audit. Other capabilities and surfaces link to these requirements and add only their own
behavior.

- [TUI conversation](#tui-conversation)
- [Agent mascots](#agent-mascots)
- [Request routing](#request-routing)
- [Plan review](#plan-review)
- [Plan authoring and external adoption](#plan-authoring-and-external-adoption)
- [Plan lifecycle](#plan-lifecycle)
- [Epic decomposition and hold](#epic-decomposition-and-hold)
- [Execution, validation, and recovery](#execution-validation-and-recovery)
- [Semantic review and repair](#semantic-review-and-repair)
- [Standalone code review](#standalone-code-review)
- [Frontend engineering and pair execution](#frontend-engineering-and-pair-execution)
- [Theme selection](#theme-selection)
- [Project context and initialization](#project-context-and-initialization)
- [Tutorial](#tutorial)
- [Compaction and image context](#compaction-and-image-context)
- [Image generation](#image-generation)
- [Work records](#work-records)
- [Agent and skill customization](#agent-and-skill-customization)
- [Models and providers](#models-and-providers)
- [Installation and updates](#installation-and-updates)
- [Remote connection](#remote-connection)
- [Work protection](#work-protection)
- [Session continuity](#session-continuity)
- [Capability-organized product requirements](#capability-organized-product-requirements)
- [Usage measurement and export](#usage-measurement-and-export)

### TUI conversation

**Scope and maturity:** Current baseline. The TUI is the primary interactive Core client. Core owns command meaning;
each surface owns which commands it offers and how it presents questions.

**Requirement: Keep follow-ups with the active specialist.** New Sessions start with **Router**. After Router hands off
to a specialist, that specialist stays the active root Agent for follow-up messages. Accepted task completion settles
the Agent turn and its transcript writes before Core releases the Session, so the next message is accepted on its first
submission.

Users can:

- use `/new` to start a fresh routed Session;
- use `/agent router` to route the next message in the same Session;
- use `/resume` to resume a chat Session;
- use `/load-plan <plan>` to resume a Plan workflow.

**Requirement: Agent selection replaces active instructions.** Switching Agents keeps the conversation history and
gives the model the selected Agent's system instructions and tools. Earlier Agents' instructions remain history only,
including after Session resume. A successful change to a different Agent produces one conversation notice.
Every provider request carries one leading system prompt from the active Agent session, including follow-ups,
tool continuations, and resumed Sessions. Historical system messages cannot replace it. Agent definitions own role
instructions; triage handoffs carry the user request and routing facts without assigning a role in conversation text.
Periodic reminders, workflow handoffs, delegation briefs, tool results, Skills, and prompt templates must not assign
or reassert an Agent identity. They carry task instructions, facts, and outcomes; Agent definitions own role behavior.
An Agent definition may include a **Compaction reminder** section. Core projects that section alongside compacted
context from the active system prompt, without storing a role assignment in the conversation summary.

**Acceptance scenarios:** After an INQUIRY handoff to Guide, selecting Engineer and asking it to act sends Engineer's
system prompt and tools. After a planning handoff to Planner, selecting Operator sends Operator's system prompt and
tools. Earlier handoff instructions and replies remain conversation history. These guarantees hold on subsequent
requests and after resume, including when stale system messages reach the provider dispatch boundary.
Long-lived conversations preserve the user's request on the sixth and later turns without inserting role reminders.
Slicer and delegated requests retain their artifact or brief context without duplicating their system role; Plan
review results report the outcome without declaring the Agent's role finished or forbidding future replies.

**Requirement: Preserve steering through an Agent handoff.** When a workflow event starts a handoff, Core settles the
outgoing Agent turn before the replacement Agent starts provider work. Steering Messages sent from that point go to the
replacement Agent once, in order, with their text, images, and notification destination intact. Core reports a message
as consumed when the replacement Agent receives it. If replacement setup fails, the previous Agent stays active and
keeps the pending messages. Canceling the Session clears pending messages and ends the handoff.

**Requirement: Commands are commands.** A leading slash that resolves to an available command runs that command.
Disabled or unknown commands fail visibly. A fully typed `/load-plan <plan>` opens that exact Plan with one Enter.
Completion suggests partial names from the active Session's Project. The Agent receives Background Task results as
information, preserving the unsent draft and the active specialist. These results never run as commands.

**Requirement: Restore complete saved conversation history.** Resuming a Session renders its committed history in
order through the final saved message, once per event, across any number of replay pages. Replay shows the transcript
without running saved requests or tools. Each Session's replay delivers only its own history.

**Requirement: Show workflow progress in the sidebar through delivery and resume.** The sidebar follows planning,
clarification, Plan review, implementation, the **Verification Command**, AI review, repair, Code Review, publication,
and completion. Each stage shows its status once. A running repair stays the current stage, with its failed check
visible. **Answer agent** and its question detail appear while a question is
pending and clear as soon as the user answers or cancels it on any surface. TUI shortcuts reopen review or resume saved
work.

Validation progress and the latest settled checkpoint survive panel dismissal and Session reopening. Newer phases and
confirmed completion always take precedence over older checkpoints. A new workflow starts with fresh progress. Confirmed
delivery to the configured target completes the sidebar; the onward merge or PR is the owner's responsibility.

Delivery cards label the automatic review **AI Code Review**, the user's review **Code Review**, the configured check
**Verification Command**, integration **Merge worktree**, and the owner's manual check **User verification**.

**Requirement: Offer the next Session action after delivery.** After confirmed Plan publication, the TUI removes the
review and publishing panel and keeps the outcome in the conversation. When the workflow settles, a focused selection
offers **Start a new session**, **Load a Plan**, or **Quit**. Load a Plan opens a fresh Session with the Plan picker.
Escape keeps the current Session for follow-up. The menu appears only for live, successful completion.

**Requirement: Open mentioned Project documents.** In hyperlink-capable terminals, Agent messages link existing
Project-relative Markdown files to a read-only local reader, with their visible labels intact. The reader shows the
current file with its title, type, and path, supports several tabs, and serves only the current Session's Project.
Other terminals show the plain paths.

The TUI lazily registers its reader on the process review host for concurrent tabs. Each request checks canonical
Project containment and reads current content, including local images. Session replacement rotates the token and Project
together; old links fail closed. TUI disposal revokes the reader registration. The host stops when its last registration
leaves. Close affects only the linked tab, with manual-close guidance if the browser blocks closure. Known document types
keep their labels and Work Record notices; other Markdown uses **Document**.

**Requirement: Identify the Session in the terminal title.** Named Sessions use `W. <session title>` with no hyphen.
Unnamed Sessions use `W.`. Session names are sanitized before display.

**Requirement: Copy selected TUI text on macOS.** Selecting text in the fullscreen TUI copies it through the native
clipboard command, shared with `/copy`. RunWield reports copy failure when the command fails. Copying does not depend
on the terminal accepting OSC 52 clipboard writes.

**Acceptance scenario:** Given selected TUI text on macOS, copying writes that text to the native clipboard. If the
clipboard command fails, the TUI reports failure instead of “Copied!”.

**Requirement: Keep the terminal responsive.**

- Returning focus to the terminal or pressing Ctrl+L repaints the screen and keeps the draft, scroll position, active
  interaction, and running turn.
- Ctrl+O toggles the tool groups in the current viewport. Each expanded block shows up to 500 lines, keeping the start
  and end and counting the omitted middle lines.
- Long conversations stay responsive during live updates. Scrolling moves the viewport while the Agent works, and
  Escape interrupts the turn.
- After a Session replacement, the view follows the new Session from its next frame.
- The busy activity string stays stable through one busy period, changes with the Agent, and falls back to
  `Working...`.
- Exiting the TUI restores the shell without leaving the input or its borders behind. Existing shell history stays
  intact.

**Acceptance scenarios:**

- Given an Agent cites `(README.md)`, an exact backticked path, or a relative Markdown link to an existing file,
  clicking opens that current file with Contents, title, type, and Project-relative path. Two tabs work independently;
  reload shows edits, and Close does not revoke the reader. Replacing the Session rejects old links; exiting revokes
  reader access without stopping other reviews on the host.
- Given a missing file, an escaping symlink, or a terminal without hyperlink support, Agent text stays readable and no
  local reader URL is printed.
- Given a new conversation, when the user submits a request, Router triages it; after a handoff, follow-ups stay with
  the specialist.
- Given Operator reports accepted task completion, when the user sends a follow-up, Operator receives it once on the
  first submission.
- Given a Session handled by Router and Ideator, when the user selects Engineer, the model receives Engineer's
  instructions and tools with the conversation intact, including after resume.
- Given Router has emitted a Triage Report, when the user sends messages before the specialist is ready, the specialist
  receives each message once, in order.
- Given a fully typed Plan name that is a prefix of a longer Plan name, one Enter opens the typed Plan.
- Given a Session named `Fix routing`, the terminal title is `W. Fix routing`; an unnamed Session shows `W.`.
- Given more than 200 saved events, terminal resume shows the final response.
- Given a pending question, when the user answers it on either surface, **Answer agent** disappears at once; a new
  question restores it. A running shell command shows progress without **Answer agent**.
- Given a canceled Code Review, the sidebar shows review as paused and its continuation reopens review without
  repeating completed checks.
- Given finished delivery, when the user dismisses the panel and reopens the Session, completion is intact. For older
  Sessions, the sidebar reads confirmed completion from the current Plan.
- Given an Agent cites an existing file as a path, inline code, or relative Markdown link, clicking opens the current
  file; links from a replaced Session stop working.
- Given erased terminal contents, returning focus or pressing Ctrl+L restores the input and conversation.
- Given tool groups inside and outside the viewport, Ctrl+O toggles only the visible groups.
- Given a visible input, quitting or interrupting the TUI restores the shell without copying the input or its borders
  into terminal history.
- Given a failing CLI command that never opened the TUI, its error remains visible in the shell and the launcher
  emits no terminal reset. Given a crash while the TUI is active, the launcher restores the terminal and shows the
  recent error output on the shell screen.

### Agent mascots

**Scope and maturity:** Current TUI and Workspace baseline.

**Requirement: Recognizable Agent activity across surfaces.** TUI and Workspace show the same monochrome W mascot with
role animations:

- Init and Router use Base. Custom named Agents use Base.
- Guide carries the direction sign; Operator rocks a lever; Architect builds three blocks; Reviewer reads a scroll.
- Slicer uses Planner; all Engineer variants use Engineer.
- Delegated Agents use their parent's mascot, including through nested delegation.
- Recorder and Tester stay invisible.

Mascots animate during live busy work, pause for owner input or idle, and hold an answering pose when assistant text
arrives. Ideator's filled bulb means an observed answer. The written Agent identity and status stay visible. Reduced
motion, hidden tabs, unmounting, and terminal disposal stop the animation. The TUI centers the mascot in the sidebar
above the Agent label; short or narrow terminals show a compact still face.

**Requirement: Owner-controlled visibility.** The `mascot` setting is on by default; `mascot: false` hides it in TUI
and Workspace, with project settings taking precedence. The TUI `/settings` menu toggles the global setting at once;
manual edits apply in the TUI after `/reload` and in Workspace when Session options are loaded. Hiding the mascot keeps
the written identity, conversation, and input.

**Acceptance scenarios:**

- Given an Agent change, the mascot changes to that Agent's prop; a delegated invocation keeps its parent's mascot.
- Given a busy turn, the mascot animates until an answer, an owner wait, or settlement, and restarts when work resumes.
- Given Code Review approval or skip, publication clears the selected Agent. The TUI shows Base and the default
  working text, not the previous repair Agent. A real publication repair turn shows its own Agent while it runs.
- Given a terminal resize, the mascot stays centered and the conversation and composer stay usable.
- Given `mascot: false`, the rail, compact dock, and Workspace composer show no mascot; toggling back restores it.
- Given a manual settings edit, reloading an active or deferred TUI Session, or reopening Session options in
  Workspace, applies the new visibility with the Project override still in effect.

### Request routing

**Scope and maturity:** Current baseline.

**Requirement: Match planning and checks to the request.** Router emits one **Routing Intent**:

- `INQUIRY`: Guide answers. Guide saves the answer as a Markdown document when the user asks for it.
- `IDEATION`: Ideator explores and shapes product direction.
- `OPERATION`: Operator performs a direct non-code repository or environment task.
- `QUICK_FIX`: Engineer implements bounded code work with Mechanical Validation.
- `PLANNED_CHANGE`: Planner prepares planned executable work. Work Kind (`BUG_FIX`, `FEATURE`, `REFACTOR`,
  `MAINTENANCE`, `DOCUMENTATION`) records its nature.
- `PROJECT`: Architect and Slicer shape Epic-scale work.

Only `PLANNED_CHANGE` and `PROJECT` produce Plans. After enough discovery, Router explains the chosen type of work, its
complexity, and its rationale, then hands off once to the responsible specialist.

**Requirement: Accept only current Routing Intents.** RunWield rejects `FEATURE` in either Triage Report routing field
and leaves the workflow waiting for a valid report. `FEATURE` remains a Work Kind for `PLANNED_CHANGE`. When the Plan
store reads or imports older Plan files with `classification: FEATURE`, it interprets the classification as
`PLANNED_CHANGE` and preserves any separately recorded Work Kind.

**Requirement: Evaluate routing against fixed repository context.** Router benchmark rows can pin a full commit hash.
Each pinned row sees that commit's files in a temporary worktree that the run removes at the end; the owner's checkout
stays as it is. Rows without a pin use the current checkout. An invalid pin records a row error, and later valid rows
still run. Result files keep the pin, and resume evaluates a row again when its pin changes. A pin fixes tracked files;
conversation history, global settings, memory, and external sources are separate evaluation inputs.

**Acceptance scenarios:**

- When the user asks how code works, Guide answers; when they ask for bounded code work, Engineer implements it with
  Mechanical Validation.
- When a request needs planned implementation, Planner prepares a Planned Change; when it needs coordinated independent
  deliveries, Architect and Slicer shape an Epic. A planned bug keeps the `BUG_FIX` Work Kind.
- A Triage Report with `FEATURE` in either routing field triggers no handoff. A new report with
  `routingIntent: PLANNED_CHANGE` and `workKind: FEATURE` hands off to Planner. An older Plan file with
  `classification: FEATURE` still loads as a Planned Change.
- Given rows pinned to different commits, Router sees each row's committed files, and the dirty checkout stays
  unchanged, including after row failures or timeouts.

### Plan review

**Scope and maturity:** Current baseline.

**Requirement: Apply the user's review decision to the saved Plan.** Planner or Architect presents a saved Plan for
review. Users can approve and run, approve for later, discuss the Plan, or cancel. Epics offer Approve & Slice.
Approval leads to a readiness check. A Plan that needs repair explains what blocks it. Formatting-only edits can
preserve existing approval. A live browser review checks the revision the tab displayed on submit. Refresh loads the
current version at the same review. Changes to Plan meaning, code, execution policy, or workflow evidence require
review of the current Plan. Approve & Run authorizes the Plan revision that passed readiness. For a Sequence it
authorizes the selected child while the reviewed family keeps its approved meaning and workflow authority. A real
change during confirmation or before recovered execution keeps the original approval in history and prevents that
run from starting. RunWield refreshes bookkeeping internally and preserves a pending approval when its owner is
temporarily unavailable.

**Requirement: Package review proves the complete input.** Local, Attached and managed SSH reviews check the
required documents and parent context before accepting a decision. Changes to resource membership,
validation content or execution policy require current review. Formatting-only review captures the new exact bytes.
A bookkeeping-only write, including a new controller timestamp or storage generation, keeps the displayed review
valid on every host. Unrelated sibling edits also leave it valid. Reply-only review keeps status unchanged. Single-Plan and Sequence decisions recheck the complete input after saving reviewed edits and before
acceptance. A refused stale review preserves editor bytes and permits a fresh review after restart without manual
journal repair. The managed owner verifies the reviewed input against the admitted Project.

If a retained checkout stops halfway through writing a Sequence decision, reopening it restores the whole family
to its verified state before the decision. If a concurrent edit or an incomplete older record prevents that repair,
RunWield preserves the files and reports the conflict. Once the whole decision is accepted, retrying a lost reply
returns the original decision and first-child handoff and preserves any subsequent edits.

**Requirement: Reply or revise in Plan review.** Planner or Architect replies in chat to explain, clarify, or ask back.
It revises the Plan and calls `plan_written` when the answer changes scope, behavior, a decision, or verification; when
in doubt, it revises. A reply-only turn writes nothing to the Plan file. RunWield keeps the same review and conversation
open at the same URL after the turn without requiring another tool call. A reply-only turn does not refresh reviewed
content; a Plan change publishes a revision at that URL. A long turn has no review timeout. These rules apply to
initial, direct saved-Plan, `/plan-review`, Epic, and Sequence reviews.

Opening review or discussing a Plan preserves its status. A meaningful revision by the Agent or a saved owner edit
returns an `approved`, `ready_for_work`, or `ready_for_decomposition` Plan to `draft`. Formatting-only changes preserve
its status. An Agent error or canceled turn appears in chat and RunWield restores the review. Explicit review
cancellation, including Escape while the Agent works, ends the review without reopening it.

**Requirement: Keep approval context.** Review input still queued at approval goes to the execution Agent or Slicer.
The browser queue and approval warning follow
[Workspace Browser Plan review](runwield-workspace-prd.md#browser-plan-review-and-workflow). Send Annotations is not a
review action when chat is available. A standalone surface without chat retains that feedback action.

**Requirement: Settle embedded Plan Questions on approval.** Browser approval replaces each valid `wld-question`
block in the reviewed Plan with its question and answer in place. An owner answer is marked “answered in review”. An
unanswered question uses its recommended default, marked “recommended; not answered in review”. Without a default, it
records “Not answered. Engineer decides.” This happens before the approved Plan is saved, for both approval actions.
Feedback leaves question blocks available for the planning conversation. Invalid blocks stay unchanged. The bundled
Agents do not write these blocks; local Planner instructions can opt in. Sequence approval applies the same settlement
rules to each reviewed document, including child Plans.

**Requirement: Discuss an Epic with Architect during review.** While an Epic is open for review, the user can chat with
Architect on the review page across rounds in the same live Session. Architect can reply without editing or revise
the Epic on the same page. Only approval or cancellation ends the conversational review. A model turn starts when the
user sends a message.

**Requirement: Open saved Plans directly for review.** Loading a draft, approved, or ready-for-work Plan with
a valid execution policy offers direct Plan Review. Users inspect and annotate the saved Plan, and the decision follows
the normal review flow. Non-Sequence Epics label this action **Open Epic review**. Draft Epics also offer
**Resume planning with Architect**, which starts a planning turn before review. Approved Epics do not show this second,
duplicate action. Sequence review actions stay unchanged.

**Requirement: Send a ready Plan back for re-review.** The load-plan menu offers **Send back to Planner for re-review**
for a ready-for-work Planned Change. A non-Sequence Epic at `ready_for_decomposition` or `ready_for_work` offers
**Send back to Architect for re-review**, with or without children. This explicit action returns the authoritative
Plan document to `draft` before starting its planning Agent. It opens no review page first and requires no submitted
feedback. A reply, error, or interrupted Agent turn leaves a resumable draft; new approval is required. Child documents,
statuses, IDs, order, dependencies, worktree records, and existing Epic branch history stay intact. Approve for Later
returns an Epic to `ready_for_decomposition`, even when children exist. Approve & Slice starts Slicer. Neither action
executes the Epic. Viewing or canceling the menu does not send the Plan back or reset approval.

**Requirement: Return to the most recent Plan review.** `/plan-review` returns the link to the Session's live review.
When the Session is idle, it opens the Session's most recently presented Plan for a new decision after checking its
identity and review eligibility. A Session with no earlier review, a busy Session, or a changed Plan receives an
explanation.

[Session Plan review and continuation](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-plan-review-conversations.md)
describes the shared Session behavior behind `load-plan` and `/plan-review`.

**Requirement: Keep long review waits responsive.** Plan Review can stay open for a long time. The waiting Session
stays light, terminal animations pause during human input, and the decision continues the same Session.

**Acceptance scenarios:**

- Given an individual Plan or Sequence open in two tabs, when the only intervening write updates bookkeeping, the original tab can still submit its decision. If required validation instructions or workflow evidence also changed, the owner rejects the old decision and preserves the draft.
- Given a saved review answer whose reply was interrupted, retrying the same answer returns the original decision once
  its saved evidence can be verified. Missing or mismatched result evidence keeps the decision pending.
- Given an approved Sequence, when its current approval, receipt, or saved decision is unavailable, or their
  identities disagree, RunWield keeps the saved answer pending. A fresh Session that submits or resumes that Sequence by name waits for current
  authority too. The same child can start when that authority becomes available again. A new Sequence can open for
  review while a different Sequence’s receipt or result is temporarily unavailable.
- Given an approved Sequence, when only bookkeeping or ordinary prose wrapping changes before execution starts, the
  selected child starts from the current storage revision and the attempt retains the exact current input. A changed
  requirement, protected code, hard line break, or an unsupported execution policy in any member prevents the old Run.
- Given an approved Sequence, when a member has independently reserved execution, a new start from the group approval
  stays blocked even before that member has a worktree. The authorized child can resume its own saved attempt.
- Given a saved Sequence approval, checking its status does not write frozen execution inputs.
- Given an Epic open for review, the user exchanges two messages with Architect and both replies stay on the review
  page; the review stays open until an explicit review action.
- Given a draft, approved, or ready Plan in review, when the owner asks a question and the Agent only replies, the
  Plan file and status stay unchanged, and approval remains available on the same page.
- Given an approved, ready-for-work, or ready-for-decomposition Plan, a meaningful Agent revision or saved owner edit
  returns it to draft. Formatting-only changes preserve the status.
- Given a conversation turn that finishes without `plan_written`, including an Agent error or canceled turn, RunWield
  restores the review with the same conversation and shows any error. Explicitly canceling the review does not restore it.
- Given a direct saved-Plan, Epic, or Sequence review, reply-only turns keep review available and approval keeps its
  existing readiness, group decision, and Agent handoff behavior.
- Given conversation and Plan revision rounds before approval, the same review URL stays active. A reply alone does not
  refresh the reviewed content; a Plan change publishes a revision.
- Given queued review input at approval, the next Agent receives that context.
- Given two valid Plan Questions, one answered and one open with a default, browser approval saves the owner answer and
  the recommended answer with their labels, with no raw question fences. Approval still rejects a changed Plan and
  applies a repeated decision only once.
- Given a Plan Question without an owner answer or default, approval records that Engineer decides. Feedback instead
  keeps the block in the saved Plan.
- When the user approves for later, the Plan waits; when they approve and run, readiness is checked first.
- Given an open review, when a commit hook reformats the Plan, the decision still applies; a change to instructions,
  code, links, or execution policy requires a new decision. This review comparison uses rendered document meaning;
  once execution reserves an approved input, its immutable documents retain exact bytes, including whitespace.
- Given a ready-for-work Plan, when the user loads it and chooses **Review plan**, the saved Plan opens for review
  directly.
- Given a draft Epic, the menu offers **Open Epic review** and **Resume planning with Architect** as separate actions.
  An approved or ready-for-work Epic offers **Open Epic review** without the duplicate planning action.
- Given a `ready_for_decomposition` Epic with no children, selecting **Send back to Architect for re-review** starts
  Architect with the saved parent already draft, before any review page opens. A reply-only turn keeps Architect active
  and the parent draft.
- Given a `ready_for_work` Epic with started and unfinished children, sending it back starts Architect on the draft
  parent and preserves child documents, statuses, IDs, order, dependencies, worktrees, and Epic branch history.
- Given a sent-back Epic, Architect submits it with `plan_written`. Approve for Later returns it to
  `ready_for_decomposition` and leaves Slicer available without starting it; Approve & Slice starts Slicer. Existing
  children remain visible after reapproval. Neither choice executes the parent.
- Given a ready Epic menu, viewing or canceling leaves approval intact. Sequences do not offer Architect send-back.
- Given an earlier review and an idle Session, `/plan-review` opens the current saved Plan for a new decision.
- Given a Sequence saved in its planning worktree, reopening its review checks the group against that worktree.
- Given Plan Review open in a browser for a long time, returning to submit a decision continues the same Session.

### Plan authoring and external adoption

**Scope and maturity:** Current baseline. The
[Plan lifecycle reference](../plan-lifecycle.md#plan-body-ownership-and-external-adoption) describes the mechanics.

**Requirement: Read the saved revision before submitting edits.** A planning Agent can use
`plan_written` with `readForRevision` to read the current prose and exact write token for a Plan in the canonical
Plan store without opening review.

**Acceptance: Protect concurrent edits.** Given a canonical Plan that changes after the Agent reads its revision,
RunWield rejects an edit submitted with the earlier token, preserves the saved prose, and asks the Agent to read
the current revision before retrying.

**Requirement: The user owns the Plan body.** Users edit Plan prose with any tool, at any time, in any style. RunWield
owns the lifecycle metadata and keeps the user's current body intact through metadata repair, failed transitions, and
rollback. A document save retains its assigned Plan identity and durable workflow decisions. Saving content protects edits made since that content was opened. Changes to the intended work follow normal
Plan review.

**Acceptance: Material edits reopen review.** A material change to an approved or ready Plan saves the new prose
and reopens review in one operation. Formatting-only edits preserve approval. Workspace and agent writes reject
an archived Plan or a stale revision and keep its current bytes. An action selected before a rename or archive must
reload the Plan before acting.

**Requirement: Canonical packages keep metadata beside editable documents.** Local and manual-SSH Project operations persist one ID-addressed package in home storage, with versioned
`plan.wld.json`, required `context.md` and `validation.md`, and optional QA and integration resources. Document hashes
and metadata revisions are independent: changing either cannot overwrite or unnecessarily stale the other. Markdown,
including YAML-looking prose, cannot assign identity or workflow state. Rename preserves identity, references and
ID-based relationships; archive visibility does not archive children. Strict passive reads distinguish missing,
damaged, unsafe and pending packages while keeping healthy packages available.
Creation and rename reject a destination whose existing directory spelling differs from the requested name on the
store's filesystem, preserving readable packages and the existing namespace.

Local and manual-SSH discovery and selected workflows use this personal home store. Checkout Plans are explicit
import sources or optional delivery copies; absence, damage or denial of home storage never selects a checkout copy.
`wld plans import <file-or-folder>` and explicit Markdown path loading preserve source bytes and import selected
artifacts. Name lookup never adopts a checkout document. New planning uses Markdown documents and typed definition
fields through `plan_written`; Core owns protected metadata. Managed remote launch selects the initiating laptop's
home-only Project store through the same public owner. Service loss cannot select an execution account's personal store.

**Acceptance: Linux login homes.** A physical login home and a symlink to a directory owned by the account select
the same personal store and locks when they reach the same directory. If the home is retargeted while an operation
is running, the operation stops and the replacement stays untouched. A symlink inside the store cannot redirect
writes. These rules apply to manual SSH and to execution state on a managed SSH host.

**Requirement: Managed Plans retain laptop authority.** A remote-only Project needs no laptop checkout or source sync.
Trusted startup binds the remote Project and repository to the laptop account. Personal Plan documents, controllers,
native locks, collaboration capabilities and canonical Work Records use that owner. Git registries, worktrees, repair
state and publication journals use the remote account home. Passive discovery creates neither registration nor runtime.

**Acceptance: Managed authoring and delivery.** Given a trusted managed connection and no laptop source checkout,
authoring, browser review and execution use one laptop Plan identity. Publishing changes only the execution repository
and configured target. Canonical records and searches use the laptop store; the remote checkout gains no personal
package or `.wld/internal/` fallback.

**Acceptance: Managed disconnect and reconnect.** A passive read keeps registration and runtime unchanged. If the
host disconnects during a read, the original store handle rejects that read and later requests. Opening the Project
store after reconnect resolves its canonical laptop owner. A write that committed before its response was lost
can recover the same outcome under its retained operation ID. A saved execution can resume after reconnect when
the personal owner, Project, repository, and attempt still match. A different owner or repository leaves both
stores untouched.

**Acceptance: Author a Plan over SSH.** A create request carries the proposed Plan and a retry ID. The personal
Plan store assigns the Plan ID and returns that same ID if the request is replayed after a lost response. A revision
names the existing Plan ID and the revision the author edited. A fresh stale revision leaves the Plan untouched.
Both local and managed `create` and `revise` return the document they committed, including its name, body, metadata
and revision. If a reply is lost and another writer edits, renames or archives the Plan, replaying a new managed
write returns its original document and preserves the later change. Historical receipts that contain only an ID and
revision keep their existing replay behavior. Requests saved by an older client finish with their recorded operation
and Plan IDs. A fresh read still returns the current document.

**Acceptance: Recover a Plan whose execution lives on an SSH host.** The laptop reads the saved Plan without
contacting the execution host. During recovery, the authenticated host reports what happened to the requested
attempt. Plans checks the personal owner, Project, repository, Plan and attempt against its saved records and checks
that the observation supports the requested action. A mismatch stops the operation before it changes the Plan.
The observation applies only to that recovery operation. When Recreate replaces a worktree, the same saved
recovery operation must identify both the old attempt and its distinct replacement. Plans verifies the old
reservation and the replacement before switching the Plan to the new attempt. If the reply is lost after the
switch, retrying the operation returns the same outcome. A journal that records the old registry entry and its removal
can prove abandonment after that entry is gone. Git must also confirm that the old checkout and branch registration
are gone. A changed replacement branch, checkout, or Git baseline preserves the original reservation.

**Acceptance: Original attempts survive adoption.** Given an unfinished pre-cutover managed attempt, admission verifies
staged personal bytes and original owner, repository, checkout, attempt, branch and base before source retirement.
Saved continuation resumes that original attempt. Its controller, publication and recording remain usable without
silently importing its repository Plan. Missing or conflicting evidence preserves recovery state.
After proven publication cleanup or deliberate abandonment, explicit import and renewed approval can reserve a new
attempt for the same Plan. Saved continuations for the completed original attempt cannot enter that replacement,
including handles saved after managed adoption. Another reservation cannot replace the live new attempt.

**Acceptance: Managed non-Git completion.** Given an approved Plan executed in a non-Git folder, validation and Recorder
acceptance complete through the laptop owner. The owner checks the reserved attempt and execution-host identity,
retains non-Git Delivery Evidence, and approves the canonical Work Record without inventing a Git commit or target.
Recording retries reuse the accepted record. A different attempt cannot settle the Plan or replace its evidence.

**Acceptance: Retained non-Git recording recovery.** Given a child’s verified in-place delivery and a terminal Epic,
resuming approves the Epic’s prepared Work Record using its recorded provenance. If index synchronization fails after
approval, a retry uses the same canonical Markdown and repairs the derived index. A changed checkout, Plan, attempt,
or record provenance leaves the record untouched. A terminal Epic that takes the original owner’s name cannot supply
a replacement record. Older child deliveries without a proven record link leave the current Epic’s pending record
untouched. Canonical in-place recovery requires the current delivery receipt. A saved handle from an older attempt
cannot report or repair a newer delivery. Concurrent supersession and index repair leave one derived entry for the
current canonical record.

**Acceptance: Resume a recovered in-place Work Record.** Given a verified in-place delivery whose Recorder initially
failed, a successful recording retry uses the saved source and reserved record ID. Reopening the same delivery reports
the linked Work Record and preserves the original delivery evidence. Ordinary Core validation records the original
Epic before post-verification recording begins. A delayed retry uses that child attempt’s reservation. Replacing the
Epic or changing its linked Work Record cannot redirect the retry.

**Acceptance: Publication policy and proof cross hosts.** Given different laptop and execution settings, the attempt
freezes the execution repository's independent Plan-copy and Work Record-copy choices before publication. Later settings
changes do not replace them. Lifecycle and record confidence remain pending until an independent execution-host probe
proves the matching Git candidate and target, or confirms the reserved non-Git execution. Reconnect reconciles the
original operation and proof; it does not repeat Git publication or substitute a matching commit string supplied by a caller.
If the host stopped after saving recording or final publication input but before acknowledging it in the Plan, a resumed
attempt uses the original policy, family inputs, and target. The same attempt may seal a newly reviewed Git commit with
those inputs. A retained final publication also preserves the Work Record decision and finished copy payload. After
settlement, a replay must match the receipt's exact candidate and target. A fresh seal request for the same settled
non-Git attempt returns its original receipt with empty candidate and target. Conflicting inputs leave the original
files and Plan references untouched.

**Acceptance: Composed delivery survives cleanup and relocation.** Given imported Epic siblings and a saved external-host
continuation, editing a sibling is visible to later planning without publication. A fresh host resumes the exact saved
workflow and reviewed revision. With both delivery-copy settings off, publication changes only implementation files.
If recording failed, the first successful retry after execution cleanup keeps the reserved record ID and sealed Plan
prose even when live prose changed. Moving the Project preserves its Session identity and native writer exclusion.
An eligible parent Epic remains the Work Record owner when a child supplied the sealed delivery; mismatched owners,
attempts and parent revisions are refused. Replaying a lost settlement acknowledgement preserves one publication and
one canonical record.

**Requirement: One Plan store owns persistence.** Every surface uses the same Plan operations for authoring, review,
lifecycle events, imports, resource access and execution input. One owner selects the admitted source and enforces
identity, revisions, lock ordering and durable writes. Callers do not arrange a sequence of raw reads and writes to
maintain those invariants. Lifecycle policy defines allowed events; the store persists their results. Retained legacy
execution sources and optional delivery copies remain distinct from live canonical Plans.

**Requirement: Keep managed file edits with their original Plan owner.** A single-file or multi-file edit sends its
Plan requests through the connection it started with. For a mixed Plan and source edit, a confirmed Plan save lets the
prepared source edits finish locally after disconnect. If the Plan reply is missing or uncertain, source files stay
unchanged until a deliberate retry in the same Project confirms the retained Plan operation. Source-only edits work
without a live Plan connection or personal mount.

**Acceptance: Reconnect during a mixed edit.** Given a dropped successful Plan reply, a retry preserves the original
Plan revision and finishes the source edit once. A retry can start from the original bytes or finish a partial source
write that matches its recorded progress. If a crash leaves partial bytes without a verified checkpoint, the retry
preserves those bytes, reports a conflict, and stops before changing any later source file. The confirmed Plan revision
stays the same. The retry also preserves a replaced file or an independent change, even if the bytes resemble an
interrupted write.
If one source file finishes and a later file conflicts, the retry also preserves independent changes to the finished file.
If a source file already contains its full replacement after an interruption, a retry settles it without rewriting it
and continues with the remaining source files.
Given a validated Plan reply before disconnect, the source edit can finish and the tool reports success without a
request on the replacement connection.

**Acceptance: Concurrent operations preserve one generation.** When two authors save from the same revision, one
complete context/validation generation succeeds and the other receives a stale-input result. Protected lifecycle fields
cannot be changed by a prose or definition save. Resolving an execution target and reserving the reviewed input happen
under one owner transaction; dispatch uses that reserved input even if editable documents later change.
[Deliberate workflow preparation](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-locations.md#deliberate-workflow-preparation)

**Acceptance: Empty store and explicit upgrade.** Given a checkout containing old Plans but no imported packages,
passive catalog/read/help shows an empty store without writes or an import question. Importing one selected file makes
that package visible across local surfaces, leaves unselected files invisible and preserves source bytes. A first
`plan_written` submission with Markdown prose creates a canonical draft without a planning-only checkout. A sibling
edit becomes visible on its next load without Git publication.

**Requirement: Explicit internal import preserves selected Plans and continuation evidence.** An established ordinary
Project can import a selected Markdown file or folder as one recoverable package batch. It preserves original files,
Plan IDs and age, canonical status, Sequence type, Tickets, delivery intent, closure/hold/archive facts and ID-based
relationships. Exact post-front-matter prose becomes `context.md`; generic YAML and plain Markdown retain all bytes as
external drafts. Epic QA and integration files remain resources of their selected Epic. Required `validation.md` points
to the retained context rather than moving verification prose.

Import retains immutable source bytes, source locators, relationship mappings and typed legacy controller/attempt
references. Unfinished Plans use registered documents or locally available target snapshots, with persisted controller
and repository evidence; uncertain authority never selects a stale primary. Retained checkpoints, receipts, pending
repair/Recorder work and publication attempts remain evidence owned by their existing runtime authorities. Import
neither advances them nor grants execution admission. Later lifecycle admission must revalidate that binding.

An ID-less source keeps its allocated ID across restarts and overlapping selections; changed bytes at that locator
produce a conflict. Reimporting an existing ID preserves current package edits and names. Conflicting identities,
ambiguous relationships and unavailable evidence block the affected Plan and any selected Plans that need it. A
folder import commits the remaining Plans together and reports each skipped file, the reason, and a recovery step
at the end. Folder imports exclude archived Plans unless the user selects an archive directly or passes
`--include-archived`. An explicit file import returns an error if its source cannot be imported. An explicitly
selected child may use its local target snapshot. A folder import can also find a required sibling in the same
target commit when the sibling's path is inside the selected folder. Import never fetches remote refs or includes
unrelated target-only siblings.
Original repository-relative paths remain available for later pruning; this operation performs no pruning or delivery
copy setup inside the import transaction. Public local commands expose explicit import and store-only discovery; the
separate post-import folder choice controls delivery copies. After importing a repository folder, Core offers that choice once with Yes preselected. The upgrade announcement directs existing users to run `wld plans import docs/plans/` once per Project.

Plan import reports when project storage preparation starts. If a stale Git worktree registration points to a folder
with a missing Git link, Core names the affected folder and explains how to review and prune obsolete registrations
before retrying. Core leaves the folder and its Git registration available for recovery.
Historical workflow names prefixed with `archived/` remain valid evidence for an archived source with the same
explicit Plan ID. A conflicting identity blocks that source and reports how to continue.
An older source under the repository archive imports as archived even when its archive date is missing. Core shows the
date as unknown and keeps these archive families out of age-based pruning. References to missing Plans in such an
archive remain in the retained source evidence. Core resolves available relationships and refuses ambiguous matches.
An archive remains importable after its verified publication's execution checkout has been removed. Its publication
record remains evidence for cleanup.

**Requirement: External Markdown Plans are first-class.** An external Markdown file becomes a canonical draft through
explicit `wld plans import <file-or-folder>` or pathname `/load-plan`. Import preserves the source bytes and records its
identity and original age. A name lookup never discovers or adopts checkout files. Reimport preserves current package
edits and lifecycle state; conflicting source identities retain both sides for resolution.

**Requirement: Inspect Plans without preparing them.** Listing, indexing, browsing, body reads and passive progress
reads inspect only admitted personal storage. They do not import checkout documents, change Plan or runtime files,
reconcile ignore rules, assign IDs, fetch Git data, change refs or worktrees, take writer locks, or schedule repair.
Fresh Projects and empty stores expose no saved Plans. Missing home authority has no checkout fallback. Unsafe or
unreadable authority retains a specific diagnostic rather than appearing as an authoritative empty result.

Recorded pre-cutover attempts retain their original document, registry, checkpoint and publication owners until proven
settlement. Their continuation rechecks that evidence before consequential actions. Managed-remote launch retains its
existing admitted contract. See [Work protection](#work-protection) and [automatic recovery](#execution-validation-and-recovery).

Doctor does not require a target branch for a draft Epic with no children, saved attempts, or execution evidence.
A missing target for an approved Epic or one with children or attempt history remains a diagnostic, as does unreadable
target evidence. If a cached child snapshot has no ID, Doctor retains the ID already assigned to the current document
with the same name and parent. An explicit target ID remains authoritative.

**Requirement: Generated Plans are easy to read.** Planner starts each section with its main point, keeps one idea per
short paragraph, and uses lists for separate points. Implementation Steps and the Verification Plan stay exact. Planner
can mark the few points a reader must not miss with a WARNING, NOTE, or TIP callout. Callouts are optional authoring
guidance; Plans in any style stay valid. New Plan filenames and headings are descriptive, without ordinal prefixes.
Child sequence belongs in typed Plan definition `order`. Reordering keeps filenames, Plan IDs, and dependency references stable;
existing numbered filenames remain valid. Top-level menus keep status/type priority. Child menus and child-filtered
completions use numeric `order`, independent of filenames and status. Display fallbacks for missing or equal orders do
not authorize automatic execution.

**Requirement: Domain reasoning fits the user's project.** For changes that affect domain behavior, Architect and
Planner identify the relevant concepts, identities, rules, owners, consistency needs, and external translations in the
project's own language and conventions. Architect sets the relationships and trade-offs; Planner carries the affected
rules into implementation and verification. The depth follows the change's needs and risk. This works for any
software type and language with the project's existing artifacts and architecture.

**Requirement: Architectural commitments are supported by evidence.** During Epic design, Architect explains each
consequential commitment, the cost of changing direction later, and the assumptions that could invalidate it. It
recommends a path from available evidence and focused experiments, justifies added flexibility, and records the
conditions for reconsideration. Routine choices receive brief treatment; individual ADRs follow the project's policy.

**Acceptance scenarios:**

- Given a selected Epic family with archived children and resources, import preserves exact originals, age, Tickets,
  statuses and ID relationships; generic YAML remains complete draft prose.
- Given a registered linked worktree root selected from the primary checkout, import attaches QA and integration
  resources to their Epic; repeated imports preserve the package's current name and edited resources.
- Given an imported ID or ID-less locator, a restarted or overlapping import returns the same package. Later package
  edits and rename survive repeats; changed ID-less source bytes require an explicit content decision.
- Given stale primary prose and a registered execution document, import retains the execution prose and exact
  controller/checkpoint/publication evidence. Missing, foreign or racing authority produces no committed batch.
- Given interruption during a family import, passive ID/name/catalog reads expose the whole committed family or pending
  evidence, never a partial family; deliberate recovery completes it without touching original workflow authorities.
- Given a pending import whose published documents match the retained batch, passive catalog and header reads report
  one recovery issue for the batch. Changed documents, unrelated incomplete packages, and unsafe links remain visible.
- Given an explicit package and an ordinary editor change, a metadata update preserves every document byte. A
  document save rejects an old document hash; a metadata update rejects an old metadata revision independently.
- Given an Epic package renamed or archived, its ID, Session references, children and dependency IDs stay stable;
  reserved QA and integration resources never become executable Plans.
- Given a saved Session Plan or Epic artifact reference and a replacement Plan using the original name, the Session
  reader continues to show the document owned by the original Plan ID, including after archive.
- Given `Epic/first` on a case-insensitive filesystem, creating or renaming another package to `epic/second` fails
  before publication. Existing packages remain readable, and a correctly spelled destination remains usable.
- Given package inspection in a missing or damaged store, no identities, locks, directories or repairs are created;
  healthy packages remain inspectable. Existing repository Plan discovery and saves retain their behavior.
- Given an external Plan without metadata, a listing or board shows it unchanged; loading it adopts it with its prose
  intact.
- Given `/load-plan` without an argument, the picker lists local Plan documents; Cancel leaves everything as it was.
  Selecting a saved Epic reads its Plan and child list from the Plan Store. Recovery starts when the user chooses a workflow action.

- Given a Session that moves to another Project, the next `/load-plan` completion uses the new Project. A picker
  selection from the previous Project is rejected, even if both Projects have a Plan with the same name and ID.
- Given a body edit during a metadata transition that fails, the latest body remains.
- Given malformed lifecycle metadata, recovery repairs RunWield's own state and keeps the user's prose.
- Given an adopted Plan, loading it again keeps its age, identity, and decisions.
- Given pending workflow details, a deliberate review or validation action prepares them automatically before using
  revisions or checkpoints; passive reads remain side-effect-free. A later prose save retains the prepared identity
  and Code Review policy.
- Given a fresh Project, repeated listing and body reads show local documents without creating runtime storage or
  changing `.gitignore`, Plan bytes, refs, or worktrees.
- Given pending adoption or controller import, browsing shows safe documents and a workflow-details notice without
  repair. A selected load prepares the Plan without requiring an earlier listing; a later read rechecks availability.
- Given missing local target evidence, browsing reports pending workflow details rather than claiming no children or
  fetching the target, including missing promised objects in a partial clone. Available target-only documents are read
  directly from local Git objects without temporary files.
- Given an unstarted draft Epic with no children or saved attempts, Doctor accepts a missing target without creating
  it. An approved Epic, an Epic with children or attempt history, an invalid target, or unreadable target evidence still
  produces a target diagnostic.
- Given a cached child snapshot without an ID and a current document with an assigned ID, Doctor retains that identity
  without rewriting either document. A target-only child without an ID still produces a missing-ID diagnostic; an
  explicit target ID is not replaced by a different local ID.
- Given a registered document worktree, ready reads use its current document and controller facts; missing or unsafe
  authority never authorizes fallback to stale primary workflow facts. An unattached directory or another repository
  cannot authorize a document or action. Other healthy Plans remain available.
- Given a retained execution with a malformed Plan copy in the primary checkout, naming the Plan in `/load-plan`
  opens the execution document and leaves the primary copy untouched.
- Given a new Plan from Planner, each section leads with its point, the key risk is easy to find, and every step and
  verification item is exact.
- Given new child Plans, their filenames have no generated ordinal prefix; changing only `order` changes child menu
  position without changing their paths, Plan IDs, or prerequisite references.
- Given an existing numbered child draft, regeneration keeps its path when it is the unique legacy name match;
  ambiguous matches and attempts to regenerate non-draft children are rejected before writes. Filename digits never
  supply missing order metadata.
- Given top-level Plans with explicit orders, their menus retain status/type priority; child-filtered completions use
  child order instead.
- Given a change to domain rules, the Epic or Plan names their owners and consistency needs and carries them into
  verification in the project's conventions.
- Given a consequential architectural choice, the Epic names affected dependencies, lasting effects, and what changing
  direction would involve. A proposed experiment states its observable result, its effect on the recommendation, and
  whether its code is disposable.

### Canonical document delivery to external hosts

Core's Connect document operations reuse the Plan and Work Record owners rather than granting hosts direct home
filesystem access. Plan reads select the workflow's Plan; Work Record search/read select stable record IDs within its
Project and preserve current/all role policy, status and supersession notices. Action identity and document revision
bind paged reads. Rejected requests disclose no document content and leave canonical bytes and workflow state intact.
Search may refresh its derived index without becoming canonical authority. See
[Connect outcomes](runwield-connect-prd.md#shared-plan-and-verification-outcomes) for host acceptance scenarios.

### Plan lifecycle

**Scope and maturity:** Current baseline. A status is not evidence that every validation journey succeeds. The
[Plan lifecycle reference](../plan-lifecycle.md) defines each technical status.

**Requirement: Distinguish readiness, validation, delivery, and manual acceptance.** Plan status tells users whether
work needs review, can start, is running, needs recovery, or is complete. Users can tell apart drafts,
approval, readiness, work in progress, implementation, review, delivery, manual acceptance, failure, and hold. UI, CLI,
Plan documents, dependencies, and Work Records use the same meanings.

The ordinary lifecycle is `draft → approved → ready_for_work → implemented → reviewed → verified`:

- **Implemented** means the work is done and validation is in progress or pending.
- **Reviewed** means review passed and delivery is pending.
- **Verified** means the reviewed work reached its recorded landing branch, or passed verification in place in a
  non-Git project.

Lifecycle rules:

- Planned Change Plans reach `ready_for_work` after approval and readiness.
- PROJECT Epics reach `ready_for_decomposition` after approval; Slicer finalization moves them to `ready_for_work` for
  child selection. Epics are containers; their child Plans execute and validate independently.
- `on_hold` pauses work and resumes from the previous stage.
- Board actions follow the same rules as CLI and TUI actions.

**Requirement: Plan lifecycle has one metadata authority.** An explicit established owner/Project, Plan ID
and revision selects the home package for shared lifecycle actions. Its definition/controller metadata changes
atomically without modifying Markdown; YAML-looking prose cannot assign status or identity. ID-based families and
Sequence review read live package documents without Git transport. Local and manual-SSH discovery use the canonical
home store described in [Plan authoring and external adoption](#plan-authoring-and-external-adoption).
An unfinished imported legacy attempt continues through its revalidated original owner.

**Requirement: Confirm archived Plan pruning.** The personal Plan store groups an archived Epic with its children.
Only units with Work Record coverage through `provenance.sourcePlans` qualify. The Project keeps the newest
`plans.archiveKeepLast` eligible units (default 10) and those within `plans.archiveRetentionDays` (default 14).
Zero days applies only the count floor. Retention settings come from the Project, including when using a linked
worktree. The archive reminder and `wld plans prune --dry-run` read the same eligibility without changing stored state.
Confirmation rechecks stable identities, family membership, approved contents, current policy and unfinished workflow inputs.
An approval with insufficient evidence to identify the observed files leaves them intact. Both prune commands verify
every token before saving a new approval. An interrupted batch keeps its saved approval. Core skips any malformed
token from an older batch bound to the same checkout and rechecks the remaining tokens. An empty saved batch from
the same checkout leaves newly eligible items visible and is cleared or replaced at the next confirmation.
Pruning an approved family removes its packages and milestone versions. An active child or its unfinished attempt
keeps its archived family intact, including when the child is saved only in its execution checkout under a flat
filename. If Core cannot verify an unfinished legacy attempt's parent, it keeps the legacy archives until that
relationship can be verified.

**Acceptance:** Given a due, covered archived Epic beside an uncovered Plan, confirmed pruning removes the
Epic and child histories. The uncovered Plan and its history remain readable. If a family member becomes
needed for recovery after preview, the whole family stays. If a legacy archive member changes or is replaced after
preview, the whole family stays. Restarting an interrupted prune resumes the saved approval without adding newly due
families. An interruption while creating an archive staging directory resumes the approved prune and removes its
unused empty directory. An archive directory without a parent Plan stays, and unrelated families can still be pruned.
A legacy family stays when any member has a filename Core cannot safely replay. Recovery preserves affected bytes
when a directory moves during staging or the final cleanup check finds a staged file changed by an editor. If the
original path cannot be restored, recovery saves the file separately, including when the original filename is
already at the filesystem limit. When two saves compete for the same path, Core preserves both and reports where
it kept the detached save. Core leaves unrelated staging files intact, even if they use a recovery filename, and
continues the approved batch.

**Requirement: Keep and restore Plan History.** Approval, confirmed delivery, manual closure and archive each keep
a frozen version of the Plan's Markdown under its stable ID. Each approved Sequence member has its own version.
Delivery uses the publication's retained documents, even after later edits or execution cleanup. Manual closure
keeps the owner's reason. A Plan can start with empty history. When an Epic passed integration before Core retained
its documents, publication confirms delivery without creating a historical version from later edits. Inspecting history
preserves Project ownership and leaves an uninitialized store untouched.

**Acceptance: Inspect and restore a milestone.** Given a renamed or archived Plan, its ID still resolves its history.
The user can inspect the named documents and restore the complete set on an editable Plan. Restore checks the
observed revision of every document and records one new revision. A meaningful edit to approved or ready content
returns the Plan to draft for review. The current name, relationships, execution binding and delivery evidence come
from the live Plan. Archived Plans require archive restore before editing. A stale restore preserves newer edits.

**Acceptance: Keep one version per event.** Given an interruption, retry exposes a complete version once. A later
approval gets a distinct version even when the documents repeat. Local and non-Git Projects use their personal
store. A managed remote Project reads large catalogs and document sets in bounded replies from its initiating laptop.
Retrying after a lost restore acknowledgement returns the original revision and preserves intervening edits.

**Acceptance: Read history after interrupted Sequence approval.** A history request for any member settles the
previous approval before returning milestones. If the complete approval was accepted, every member keeps its version.
Before acceptance, recovery clears the preparation even if no member metadata changed, or rolls back any approval
metadata already written. It preserves editor documents and leaves unrelated Plans untouched. The request uses the
ordinary history API. Subsequent reads leave the settled store untouched.

**Acceptance: Recover a submitted approval.** Workspace records the decision with Plans for the individual Plan or
the whole displayed Sequence before acknowledging submission. Attached does the same for its individual Plan reviews.
When the original Session resumes after a crash, Workflow uses the saved decision to finish readiness. Approve & Run
authorizes one execution attempt. If the attempt already exists, recovery continues it. Approve for Later leaves
the work saved. A changed review input before acceptance requires a fresh decision. Bookkeeping alone preserves an
open review and any decision already accepted.

- Given Plans committed a Sequence approval and the Session could not publish its handoff, retrying the accepted
  answer publishes one handoff for the saved child revision. The Sequence keeps its approval when the decision
  advances lifecycle status or persists the reviewed execution defaults and edits accepted in that decision.
  The same recovery works after direct terminal review or a Workspace answer. A new Session can continue the
  accepted answer without reapplying the tool's original proposal when the request selects that Sequence.
  A new, unrelated Router request goes to the Planner and leaves the earlier Run available. Deliberately
  opening Review Plan in Workspace or reopening direct terminal review shows the current Sequence. Sending a ready child back for re-review opens a Planner
  turn against its draft and leaves it unstarted. Approve for Later or final feedback replaces any pending Run.
  An interrupted Session can recover the handoff even after a Workflow consumer read its event. The same
  approval can start only one execution attempt. Bookkeeping alone keeps the original decision usable. A later
  edit to a member's meaning, execution policy or identity stays saved and blocks the stale handoff. The next review can display the current Sequence. A later
  independent Approve for Later supersedes an earlier Run authorization even if all member text is identical.
- Given an approved Sequence needs non-Git consent, a relevant member edit while consent is pending prevents a
  new execution attempt. Recovery of a matching attempt already reserved by the approval continues that attempt,
  including when Git preparation was interrupted before the worktree was recorded.

**Requirement: Conversation is not a Plan Status.** Review chat alone does not change status or write Plan front
matter. Legacy `feedback` and `in_review` Plans read as `draft` in every surface, including Epic, Sequence, dependency,
and load-plan paths. No user migration is needed. A later write uses `draft`. The board has no Feedback column or
manual `feedback` target. Review revisions follow [Plan review](#plan-review).

**Requirement: Record the owner's acceptance as User Verified.** Users can mark a Plan `user_verified` with a
verification note. This satisfies dependencies and Epic completion and stays visibly distinct from RunWield
verification. User Verification ends the execution workflow and carries the accepted Plan and note to the primary
checkout. RunWield asks before it removes the execution worktree; declining keeps the checkout, and Archive asks again.
Unmerged branch commits stay recoverable. A User Verified Plan can be archived when no recoverable work would be lost.
User Verified and RunWield Verified Plans share one terminal menu: Archive, Re-open for review, View, and Cancel.

**Requirement: Preserve Plan identity during catalog archive and restore.** Project-bound archive and restore
check the Plan ID and observed revision. Restoring a Plan returns its current saved content to the active catalog
under the same name and ID. Restoring a historical version is a separate document edit. A lifecycle transition
acknowledges the Plan ID and committed revision. Clients that display current content read it from the Plan store.
[Checkout archive contract](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-archive.md)

**Requirement: Archive without blocking the conversation.** After required confirmations, Load Plan runs Plan and
Epic archive writes and retention checks in the background. It reopens the Load Plan menu with pending archives
excluded, so the user can select another Plan without waiting. If no Plans remain, it returns to chat. It reports
completion or failure in the conversation. A repeat request for the same pending archive does not start a second archive.
Epic archive uses each child's authoritative document for its revision check and preserves that document in the archive.

**Requirement: Deliberate closure.** Users can mark an Epic done enough, with a summary, when its delivered children
meet the goal; this records a done-enough completion. `closed_without_verification` records the user's deliberate
abandonment of the remaining work. Both outcomes keep unfinished work available and are labeled as distinct from
verification.

**Acceptance scenarios:**

- Given a Plan changed since it was opened, a stale catalog archive or restore leaves its current catalog entry
  intact. A restore against the current archived revision returns the original ID to the active catalog.
- Given an exact-status bulk archive confirmation, a parent whose body changed and its children stay active while
  other eligible confirmed Plans can archive. The command reports the stale parent alongside successful moves.
- Given a retained Plan that has no ID and is replaced while archive confirmation is open, the replacement stays
  active and keeps its bytes. Confirming the unchanged document allows Core to record its identity and archive it.
- Given a bulk archive candidate whose classification or Epic parent changes before Core observes its revision,
  Core reports that child as changed and leaves it active. An unrelated interrupted Plan does not block a
  healthy match or trigger recovery for an empty bulk selection.
- Given a child changes identity, classification, or parent during a Load Plan Epic archive confirmation,
  Core reports the change in the background and leaves the family active.
- Given a named archive or restore in an unadmitted matching clone, linking the Project permits the requested
  action. Canceling leaves the clone unadmitted. Archive listing and an empty bulk selection leave identity untouched.
- Given a managed archive commits and its reply is lost, retrying the outstanding request acknowledges the original
  archive revision even if another client has already restored the Plan. The restored Plan stays active.
- Given a saved `feedback` or `in_review` Plan, the board and load-plan show and handle it as draft without changing
  its bytes on read. A later write saves draft.
- Given five reply-only review turns, the Plan file and status are unchanged.
- Given implemented work whose delivery failed, the Plan shows validation and publication as separate outcomes and
  offers a recovery action.
- Given a Plan marked User Verified with a note, dependency and Epic checks accept it, and every view labels it
  distinctly from RunWield verification.
- Given a Plan in an execution worktree, User Verification saves the Plan and note in the primary checkout, asks to
  remove the worktree, and generates the Work Record. Reloading offers the shared terminal menu.
- Given the user declines worktree removal, the execution files stay; Archive asks again.
- Given a confirmed Plan or Epic archive waiting for storage, Load Plan reopens its menu before the write completes,
  excludes pending archives, and reports the result later. If no Plans remain, it returns to chat. A repeat request
  reports that the archive is already running.
- Given an Epic child with a registered planning document and an older primary copy, Epic archive reads the revision
  from the registered document and preserves that document's content and metadata in the archive. A real metadata
  change after the read still blocks the write.
- Given a background archive that fails, the conversation reports the failure and does not claim completion.
- Given the user closes a Plan without verification, the Plan records that outcome and its reason.
- Given an unpublished workflow, User Verification labels it unpublished, and a canceled turn keeps the workflow open.

### Epic decomposition and hold

**Scope and maturity:** Current baseline. Automatic Epic publication is target scope in
[Epic Branch Publication Workflow](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/epic-branch-publication-workflow.md).

**Requirement: Deliver independent children and preserve paused work.** An Epic is a larger outcome whose child Plans
ship independently. After Epic approval, Slicer discusses boundaries, dependencies, priorities, and a useful MVP with
the user. **Write a draft** saves reviewable children; finalization makes child selection available. Each child gets its
own review and approval. The conversation can pause and resume. `load-plan` offers the right planning, decomposition,
child selection, execution, or recovery action and explains unfinished dependencies. `wld plans` shows Epic progress and
child status separately from standalone Plans. While a child's publication is pending, loading the parent Epic shows
that state and offers the child's publication continuation. Changed child scope after an Epic revision needs the user's
review. Ready Epics also offer the explicit Architect send-back action defined in
[Plan review](#plan-review); it preserves child work and requires new parent approval.

**Requirement: Resume an accepted Slicer handoff.** Approve & Slice starts Slicer in the Session that received the
review answer, with the approved ready revision, review annotations, and images. When that Session reattaches after
an interruption, RunWield retries a handoff that failed before dispatch. A recorded handoff stays in the existing
Slicer conversation. A live or resumed Slicer finalizes only the saved Project and Epic selected for that conversation.
If the Epic was renamed and another Plan took its former name, finalization leaves both Plans unchanged. Reopen the
original Epic under its saved name to continue. Slicer shows the approved document from the registered checkout
when it owns the Epic. The child handoff includes existing children on the locally available Epic branch.

**Requirement: Preserve saved child authority during decomposition.** RunWield inherits the Epic's target branch
when a child descriptor omits its branch. An explicit null remains effective when RunWield finalizes saved
drafts or retries branch preparation. A branch deliberately saved on a child is preserved. An opted-out child
opens from its own document and starts fresh execution against its selected target or the repository default.
An existing attempt keeps its recorded branch. Regenerating an ordinary
draft keeps its Work Kind when the descriptor omits it. A retained child already owned by a registered worktree
or an available Epic branch keeps that document and lifecycle. If a later child write fails, RunWield compensates
earlier writes that still hold their written revision and preserves concurrent editor saves. Branch preparation
uses the identity of the committed Epic. A repair decision applies to the draft observed before the user's choice,
with its saved ID and revision. After a passing review, the gate closes only the observed, unchanged repair drafts
before advancing the Epic. A replaced or edited draft stays open and the gate remains available for retry.

**Requirement: Every Epic starts and ends on its own branch.** Architect names an Epic branch, by default
`epic/<epic-name>`. Children inherit that branch as their delivery target by default. A child with an explicit
opt-out uses its own saved branch or the repository target. A retained independent child can start with its saved
Plan document at the target's current code baseline when the target has no copy. A conflicting Plan identity at the
target blocks preparation, including on the repository default. An interrupted setup keeps the attempt's branch
and checks any later explicit target change before resuming. Independent execution prepares its own Plan in its
worktree and keeps its deviations in that Plan. Epic QA and the Epic's generated deviation summary stay with work delivered to the Epic branch.
The integration gate confirms an independent child's delivery on its recorded target. It reviews the combined
changes delivered to the Epic branch before that branch can be merged into its final target. When its first inherited
child starts, RunWield prepares the Epic branch from the latest primary branch and records the starting commit
on the child's execution attempt. An independent child can publish before the Epic branch exists. If every child
delivers independently, RunWield prepares the Epic branch during delivery reconciliation before offering the
integration gate. An existing branch keeps its history. Saved Plans stay in the Plan Store and the user's checkout
stays as it is. Epics whose inherited children started before Epic branches existed keep their earlier behavior.

**Requirement: Browse saved Epics from the Plan Store.** `/load-plan` lists the saved child names, order, and status.
Opening the Epic, its child list, or Plan details does not fetch Git refs, prepare branches or worktrees, or reconcile
delivery. RunWield checks delivery after child publication and when the user starts the integration gate.

**Requirement: Read legacy checkout Plans from the Epic branch.** Legacy checkout mode uses available local Git
snapshots for child membership, names, and published content. This includes an existing default Epic branch when
its name is not yet recorded on the Epic, even if children have already started. Decomposition verifies branch
membership against the saved Epic in the primary or a linked worktree. Adding a missing branch Epic requires
independent evidence for each linked child already on the branch. Loading and finalization honor a published
rename and preserve compatible saved planning edits and the child's stable identity. Opening the earlier name
reports the published name and leaves the older checkout unchanged. Opening the published name resumes the same
unstarted planning worktree and carries compatible edits forward. Two committed names with the same child ID
block finalization and integration until the conflict is resolved. Finalization requires an
existing draft's saved family to match the selected Epic, including when its path matches a proposed child.
Slicer also stops at startup if a saved child and the committed Plan at its path have different Plan IDs.
The Epic's child list and integration gate show an active child's execution status and delivery evidence under
its published name. Active execution keeps its own document authority. If a child has no Plan ID when its
session starts, Core creates one during worktree preparation and saves it in the child's planning document.
Later sessions reuse that identity and worktree.
When a different checkout Plan occupies a committed child's path and prevents selecting the published child,
the integration gate reports the conflict and leaves the family pending.
Before successful worktree creation, the Epic branch or primary checkout owns the Plan document. After creation, the
worktree owns the document, even if the source copy changes or is removed. The registry owns attempt metadata keyed by
Plan ID; it does not replace document content. A failed creation that was rolled back does not transfer document
ownership.

**Requirement: Legacy checkout child selection reflects the authoritative document.** When the primary checkout is on the Epic target
branch, child discovery and selection include its local edits and valid untracked child Plans. On any other branch,
checkout files do not enter the target family. Registered planning and execution documents retain their content,
lifecycle, and order authority; a saved planning document does not restore a child removed from the target catalog.
The picker skips completed children in the next-child shortcut. For a legacy child marked `validated`, RunWield can
confirm delivery from its exact committed Plan on the Epic branch. When the Plan and controller name validation or
delivery commits, every distinct claim must be in that branch's history. Unpublished edits and active execution do
not count as delivery.
The picker shows distinct child-relative paths without repeating the Epic parent prefix and orders children by explicit
Front Matter `order`, never filename prefixes. Mixed numbered and descriptive child names follow that same rule,
including when statuses differ. Generated integration repairs take their next order from child metadata, including
children available only on the target branch, not from filename digits.
Missing or duplicate order blocks the next-child shortcut and automatic continuation with a clear explanation; manual
selection and reading remain available.

**Requirement: Each child starts with the preceding children's published code.** Before the next child is prepared,
Core fetches the latest Epic branch. The child's planning worktree starts from, or imports, that commit while keeping
its saved scope and status. The refreshed commit is the child's baseline. If the Epic history was rewritten, Core
carries only the child's planning changes onto the current target and retains the old planning head for recovery.
Committed files that already match the published target do not block refresh. Unpublished implementation changes are
never discarded. A failed fetch keeps continuation recoverable.

**Requirement: A child worktree starts only with a session.** Core creates a child's planning worktree only when
planning, review, re-review, execution, or automatic continuation starts a session in that child. It starts from the
latest fetched Epic branch. Plan location lookups are pure. Loading, selecting, viewing, canceling, pushing, or sharing
never creates a child worktree. A session-less write to an unstarted child without a worktree is refused: start planning
first, with no changes to the Plan or Git state. All Plans use the same session-start preparation, including standalone
Plans with a recorded delivery branch. Existing planning worktrees are reused and refreshed; no automatic cleanup
removes worktrees created earlier. [Checkout Workflow Plan locations](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/checkout-plan-locations.md)

**Requirement: Children are slices, and their boundaries can move.** A child moves the Epic forward; it need not be a
finished feature by itself. Planner plans each child just before it runs and can reshape any unstarted sibling: move
scope in or out, or split a new draft. A reshaped sibling that was approved returns to draft. Started and validated
children keep their scope. Core carries compatible edits into an unstarted sibling's planning worktree; only
conflicting requirements or started work need the user's decision.

Each child's review judges that child's own correctness, with the Epic as context. A reviewer can leave Integration
Notes for the later integration review in the Epic's `### Integration Notes` subsection. The saved-note message names
the parent Epic and states that the notes guide its integration review. Integration Notes and confirmed child deviation
blocks are written in the child's execution checkout and travel with its delivery to the Epic branch, not through a
write to the primary checkout.

**Requirement: An Epic finishes through its integration gate.** The Epic is implemented when every included child is
delivered to the Epic branch. The integration gate then checks the exact branch head as one change: the project's
checks, an integration review of the whole Epic diff, and Code Review per the user's `codereview` setting. Before
checks or review, the temporary checkout initializes submodules recursively and runs the configured
`worktree_setup_command`. Both reviews use the Epic document from that exact branch head, not the primary checkout.
Missing branch requirements or failed checkout setup pause the gate without creating a repair child. A pass
marks the Epic reviewed for that commit. Integration review treats confirmed child deviations as user-approved
replacements: a gap caused only by a deviation is not a finding. It names each affected Epic outcome and source child
in an advisory. Defects unrelated to the deviation, and work its replacement requires, remain findings.

The gate keeps a persistent Review Issue Ledger with stable finding IDs. Its first tracked review checks the whole
Epic; later reviews confirm or reject open IDs and check only changes since the last checked commit for regressions.
Reports and repair children retain those IDs and rejection reasons. Before the third review, findings create a draft
repair child that the user reviews like any child. From the third review onward, RunWield asks the user to plan another
repair, review the whole Epic in Code Review, or stop. Code Review takeover requires passing project checks. Approval
records the user's decision, not AI approval; open AI findings remain in the ledger. Code Review change requests create
a repair child without another limit prompt. An unanswered prompt pauses with the report and ledger saved. Existing
Epics without saved review state count their earlier integration repair children toward the limit; their first tracked
review still checks the whole Epic to establish the ledger.

A later commit on the Epic branch returns the Epic to implemented. The ledger and round count persist, and the next
review verifies findings and the new changes. The user merges the reviewed Epic branch or opens a pull request. Child
manual checks are collected in an advisory [Manual QA checklist](#manual-qa-checklist) for the Epic.

If an implemented Epic is blocked only by gate-created repair children still in draft, its load-plan menu offers
**Retry the integration gate** and names the drafts and report. A passing retry closes all open repair drafts without
verification, with a reason that names the checked commit; it does not delete them. New findings replace the newest
draft's Findings and checked commit while preserving its identity and other sections. RunWield adds the evidence
when the author has removed the generated layout. A pause leaves drafts unchanged.
A started repair or any undelivered non-repair child blocks retry. The automatic gate still requires every child to be
settled; it does not skip repair drafts.

**Requirement: Hold and resume.** **On hold** means paused and resumable. A held Plan keeps its previous stage and an
optional reason. **Resume from hold** checks for relevant changes or missing work, then resumes, warns, or offers
recovery choices. **Reset status to draft** keeps the Plan body and offers to keep unmerged work; deleting work needs
confirmation. Holding an Epic pauses access to its children and keeps their statuses; resume the parent before working
on a child. A child held on its own stays held after the parent resumes. Holding one child leaves its parent and
siblings active. Listings show held work separately from active and finished work.

**Acceptance scenarios:**

- Given a saved Epic without its branch, browsing the Epic and its children leaves Git and saved Plan state unchanged.
  First child execution creates the branch from the latest primary branch and keeps Plan documents in the Plan Store.
- Given a legacy Epic, branch preparation adds a missing Epic document and child drafts while preserving requirements
  already on the branch and leaving the user's checkout unchanged.
- Given Planner renumbers children on the Epic branch, `/load-plan` lists the new names, excludes removed names, and
  opens the selected branch Plan without restoring stale checkout drafts. A renamed child's saved planning edits stay
  in its planning worktree.
- Given an existing default Epic branch and completed children, but no recorded Epic target, `/load-plan` lists that
  branch's current children and opens its next child, not a stale primary-checkout name.
- Given that the Epic branch contains a completed legacy `validated` child, the picker opens the next incomplete child
  without updating the completed Plan or recording new lifecycle state.
- Given the primary checkout on the Epic target branch, a local child order edit and an untracked new child appear in
  the picker and selection opens those same documents. A known older remote snapshot does not hide them. First Resume
  planning transfers only the selected Plan to its registered planning worktree, assigns a missing ID on the copy, and
  uses the latest target snapshot for code. Source files and the target branch are unchanged; no draft is published.
- Given nested children `epic/frontend/setup` and `epic/backend/setup`, the picker shows `frontend/setup` and
  `backend/setup`, not identical `setup` labels or the repeated Epic prefix.
- Given missing or duplicate child order, the picker explains the ambiguity and offers no next-child shortcut;
  automatic continuation blocks, while viewing an individual child still works. Filename numbers never resolve the tie.
- Given an unstarted child, loading, selecting, viewing, or canceling creates no worktree and changes no Git refs.
- Given an accepted Approve & Slice answer and Slicer waiting for the user, reopening the Session restores the
  question without sending the original handoff again.
- Given an accepted Approve & Slice answer and a failure before the first Slicer turn, reopening the Session with
  Slicer available starts it with the original ready revision and review context without asking for another approval.
- Given completed Slicer decomposition, resuming a draft child in the same Session opens its planning worktree with
  Planner active. The handoff does not reload or restore the Epic-scoped Slicer as a selectable Agent.
- Given a target branch path occupied by a Plan outside the selected Epic, Slicer reports the Epic identity
  mismatch when asked to save or finalize a child at that path. If a saved child at that path has a different Plan ID,
  Slicer reports the mismatch at startup. The Epic, child drafts, and target branch stay unchanged.
- Given a target-branch child without a Plan ID, starting its session creates a durable identity and planning worktree.
  Repeated or concurrent session preparation reuses both without changing the primary checkout or publishing to the Epic
  branch.
- Given an unstarted child without a worktree, holding or pushing it without starting a session says to start planning
  first and changes nothing.
- Given a failed creation that removed its worktree before it saved an identified Plan, session start retries from the source
  automatically. A stale ownership reference from that failed creation does not block the retry.
- Given an established planning document, loading keeps its saved contents and identity even when its source copy is
  removed. A missing established document is not replaced by an older source copy.
- Given AI review rejects a child and repair then passes validation, continuation opens the next child once. A reply
  that completes the repair succeeds and returns the replacement Session, without retrying the closed child Session.
  Direct validation also continues once.
- Given a child published from another checkout, preparing the next child includes that publication.
- Given the next child already has a planning worktree with saved edits, continuation imports the published code and
  keeps those edits.
- Given the Epic branch was rewritten after the next child's planning worktree was created, continuation moves that
  worktree onto the new Epic branch, keeps saved scope and status, and does not merge the replaced code history. A retry
  settles the same refresh.
- Given saved committed changes whose files already match the published Epic branch, continuation imports publication
  and keeps saved Plan edits instead of reporting implementation changes.
- Given unpublished implementation changes in that child worktree, continuation preserves them and refuses the planning refresh.
- Given conflicting saved scope, continuation preserves both versions without leaving an unfinished merge.
- Given a last child that has validated but not finished publishing, the Epic is not yet implemented.
- Given the branch contains a `reviewed` child without delivery evidence or a child whose recorded validation commit
  is absent from that branch, the integration gate stays closed. A matching committed legacy `validated` child counts
  as delivered when it predates commit stamps or its recorded commit is present.
- Given a legacy child with different validation and delivery commits, dependency preparation leaves it unverified
  and records no verification timestamp until the Epic branch contains both commits. The gate also waits for both.
- Given an independently routed child with an older same-ID Plan on its target, validation uses the current owned
  Plan's claims. When an upstream is configured, dependency preparation and the gate require those commits on the
  upstream even when every commit is available in the local checkout.
- Given a confirmed non-Git project with an unstamped legacy `validated` child, dependency preparation can verify
  the child in place. An unavailable Git repository cannot prove non-Git completion.
- Given all children delivered, a passing integration gate marks the Epic reviewed for that branch head; the primary
  branch is unchanged.
- Given a fresh gate checkout with submodules and a configured setup command, submodules are initialized before setup,
  and setup completes before checks or review. Setup failure pauses the gate and removes the temporary checkout.
- Given different Epic requirements in the primary checkout and checked branch, review uses the checked branch document.
  If that document is missing, the gate pauses instead of using the primary copy.
- Given gate findings before the third review, the report and draft repair child list stable IDs; delivery runs a
  verify-only review that confirms or rejects those IDs and checks the repair delta for regressions.
- Given a verify result that omits an open ID, the gate requests a verdict on that ID instead of accepting the result.
- Given findings at or after the third review, no child is created before the user chooses. Another repair creates one
  child or updates the newest open repair draft; stop or no answer pauses with the report and ledger saved.
- Given passing checks at the review limit, the user can approve the whole Epic in Code Review. The Epic becomes
  reviewed with human takeover evidence, not AI approval. Failing checks exclude that choice.
- Given Code Review changes at any round, a repair child carries them without another limit prompt.
- Given an Epic with two earlier integration repair children and no saved review state, its first tracked full review
  counts as round three and findings require a user decision.
- Given an implemented Epic blocked only by an unstarted gate repair draft, including a draft only in the primary
  checkout, load-plan offers **Retry the integration gate** and names the draft and report. A passing retry marks the
  Epic reviewed and closes the draft without verification with a reason that names the checked commit.
- Given new findings on a retry, the newest open repair draft receives the findings and checked commit without a new
  child. Its Plan ID, order, status, target, and other sections stay unchanged. If its generated Findings section
  and context are missing, the next retry adds the evidence and subsequent retries refresh it in place.
  The retry preserves authored sibling sections with indented or underlined Markdown headings.
  A paused retry changes no draft.
- Given a started repair child or an undelivered ordinary child, no retry option is offered. An open repair draft still
  blocks the automatic gate.
- Given Planner moves scope into an approved, unstarted sibling, the sibling returns to draft with the change.
- Given a child review with Integration Notes, the notes appear in the execution checkout's Epic subsection, travel
  with child delivery, and reach the branch-head integration review; the primary copy is unchanged.
- Given a delivered child deviation that removes an Epic outcome, integration review reports the outcome and source
  child as an advisory, not a finding. Other integration defects still block approval.
- Given an approved Epic, saved draft children stay drafts until finalization and their own approval.
- Given an independently held child, holding and resuming the parent leaves it held.
- Given enough delivered children to meet the goal, the user marks the Epic done enough and the remaining children stay
  visible.

### Execution, validation, and recovery

The [shared validation workflow](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/workflow-validation.md#validation-execution) advances the recorded attempt for both live Sessions and saved host turns.

**Local home-store continuity:** Selected actions revalidate Project, repository, personal owner, Plan ID and revision. An imported unfinished attempt continues its recorded execution owner and checkpoint. Only proven publication with completed cleanup or deliberate abandonment records settlement; later canonical work no longer depends on the old checkout document. Changed or missing evidence cannot start a replacement attempt.

**Resuming a saved execution.** Workflow checks that a saved implementation report belongs to its original
attempt before checkpointing or acknowledging it. An exact saved attempt or a matching retained approval
receipt can prove that origin after restart. A newer execution cannot inherit a historical report. When recorded
evidence cannot establish the origin, RunWield keeps the report and files and does not complete the Plan or run
validation from that report. With only an unverifiable report pending, a bare resume stops for the owner before
the Engineer takes a turn. A named Quick Fix Plan follows this rule before Mechanical Validation even when a
Session has already restored the workflow. A separate ad hoc Quick Fix cannot consume the named Plan's report.
If the Plan owner is temporarily unavailable, RunWield keeps the report and explains how to retry. If the
report's origin cannot be verified, the owner can open the current Plan and resume with newly issued execution
evidence. If a semantic repair report could not be checkpointed, a retry looks for the report for
that exact repair before asking the Engineer to run again. New retained in-place handoffs carry an attempt ID in the controller and in the issued Session or Attached state.
A Session with only a Plan admission can still read the admitted document during compaction while its owner and
revision match. A saved execution or semantic repair handoff resumes only after validating its worktree evidence.
For worktree execution, the marker and the current Plan must agree on the attempt. An in-place marker records
explicitly that there is no worktree. Missing or malformed evidence leaves the handoff available for recovery.

**Acceptance.** Reopen a prepared worktree execution or semantic repair whose marker omits the worktree or names a
wrong attempt. The Session leaves the handoff pending and does not dispatch the Agent. A valid marker for the same
attempt resumes, as does a valid in-place marker with explicit no-worktree evidence.

**Resuming a saved segment handoff.** A pending execution or semantic repair resumes only in its original Session
with current Plan and attempt evidence at the recorded checkout. A replacement checkout or branch leaves the handoff
available for recovery. The first saved turn entry consumes the marker. A reopened Session can settle a saved report
for the same repair generation without dispatching the Agent again.

**Reading an imported Plan during a run.** Given an unfinished run whose Plan was imported, reading its ID shows
the latest edits in the original checkout. If that checkout is missing, a verified local Git snapshot can supply the
document. If ownership conflicts, the read reports the conflict and preserves both copies. Other Plans remain
readable by ID. After settlement, the same ID reads the canonical document. These reads leave files and Git refs
untouched.

If the original checkout is unavailable and a verified snapshot cannot supply the request, RunWield reports
that the source is unavailable and preserves its receipt for retry. A reachable checkout with a different owner
still fails the identity check.

**Linked checkout action evidence.** If another clone linked to the Project reads a Plan whose original registry
cannot confirm a saved reservation, the action reports recovery for the known original attempt without using the
clone's registry.

**Editing an imported Plan during a run.** In local and manual-SSH use, the Project editor can save the body in the
verified original checkout. RunWield checks the observed revision, including the source it came from, before saving
and checks any body hash supplied to the Project store or registered document API. The checkout editor supplies both
its displayed revision and body hash. The edit preserves the original checkout front matter byte for byte,
including historical runtime fields, and preserves the imported package. A local Git snapshot is read-only.

**Acceptance.** Open an unfinished imported Plan in the Project editor and save a body change. The resumed workflow
sees the new text in the original checkout. If two saves use the same revision, the first change makes the other
revision stale. If the checkout or branch no longer matches the original, the save fails. If the checkout disappears,
the verified snapshot remains readable. Save attempts neither recreate the checkout nor change Git refs or the package.

**Controller-only updates to a retained Plan.** Recording or clearing validation bookkeeping updates the controller
evidence while keeping the original document bytes and revision. This applies to older documents that still carry
embedded runtime fields. The first checked update can import those fields and apply the bookkeeping in one
operation. Current controller state takes precedence over the embedded fields. If another controller update has
committed since the caller read the Plan, the caller must read again before updating.

**Acceptance.** Given a retained Plan with a retry count and old failure reason embedded in Markdown, record
a new count and clear the failure reason through workflow bookkeeping. Reopening the Plan shows the new count
and no failure reason, with the same Markdown bytes and document revision.

**Acceptance: Recover a missing checkout at its registered location.** When a workflow resumes and Git still records
the physical checkout location, RunWield can rebuild the checkout from verified Git evidence if the saved path still
identifies that location. This includes paths through an alias. If a parent now redirects the saved path elsewhere,
RunWield preserves the attempt and leaves the unrelated directory untouched.

**Acceptance: Resume an interrupted worktree recreation.** When a historical SSH recreation has already discarded
the original checkout and registered the replacement, Load Plan verifies both Git effects and the named predecessor
journals. If the Plan still has the original revision and reservation, RunWield commits the replacement in the
mounted Plan Store. If the Plan Store already committed that operation, Load Plan uses its saved receipt and preserves
any prose saved since recreation. The next retry uses the same receipt to retire any remaining verified journals.
A missing predecessor, conflicting operation receipt, or changed checkout leaves the existing evidence intact.

**Acceptance:** A terminal registry label without target publication proof remains recoverable. After proven settlement, deleting legacy documents does not prevent canonical loading or later work.

**Completion report ownership.** Each Session settles its own accepted tool reports. If a root handler stops after claiming a report and before recording settlement, reopening the Session makes the report available again. A recorded settlement survives reopening.

**Acceptance.** Two Sessions can receive the same tool call ID. Settling one Session’s report leaves the other pending. Repeating settlement records it once. Replaying the same root completion after a lost acknowledgement leaves exactly one claimable report before settlement and none afterward. A report from an isolated Agent stays with that invocation.

**Attempt progress.** Opening progress by Project and Plan ID leaves storage untouched. An observer bound to a particular attempt receives only that attempt’s progress. Progress reports the publication recorded by the saved receipt. When a caller requests fresh delivery confirmation, Workflow also verifies that the receipt applies to the current Plan, candidate and target and that the target contains the published commit.

**Scope and maturity:** Current execution and validation baseline, with the owner's completion and automatic recovery
requirements. These requirements are the target for every failure path; they do not certify that every current path
already meets them. QUICK_FIX keeps its lighter behavior: Engineer implements without a Plan and RunWield runs
Mechanical Validation. The two-conclusion rule applies to delivery workflows; answering a question is a conversation.

```mermaid
graph TD
    A[ready_for_work] --> B[Isolated worktree]
    B --> C[Implementation]
    C --> D[Verification Command]
    D --> E[AI review]
    E --> F[Code Review]
    F -->|approve or skip| G[Publication]
    G --> H[verified]
    D -->|fails| R[Repair]
    E -->|findings| R
    F -->|patch changed| HR[Owner-requested repair]
    HR --> HC[Verification Command]
    HC --> F
    HC -->|fails| HR
    F -->|reply only| F
    R --> D
```

#### Workflow completion and automatic recovery

**Requirement: Publish successfully or end only by deliberate user abandonment.** RunWield carries an accepted delivery
workflow to confirmed publication unless the user chooses to abandon it. Failed checks, retry limits, internal errors,
canceled turns, waiting for a decision, and hold are recoverable intermediate conditions. Through all of them the
workflow, its work, and its continuation path stay available. A pause for approval, an external prerequisite, or a
user-requested hold keeps the same work and its next step.

**Requirement: Resume a blocked Quick Fix repair.** When Engineer stops before completing a Mechanical Validation
repair, the Session keeps the current Quick Fix attempt, its pending validation, and the source context for Manual QA.

**Acceptance:** Given a Quick Fix that fails Mechanical Validation and an Engineer repair turn that reports a blocker
without Task Completion, the Session keeps the repair pending. When Engineer later completes the repair, RunWield
runs Mechanical Validation before generating the Manual QA checklist for the same work.

**Requirement: RunWield repairs its own machinery automatically.** Locks, settings, storage, lifecycle metadata,
registries, and Plan synchronization are RunWield's responsibility. RunWield diagnoses, reconciles, repairs, and
continues automatically and out of the user's view. Detailed diagnostics stay available for deliberate support
inspection. Automatic repair keeps user content, truthful validation, real permissions, and user decisions intact. It
confirms the outcome of an uncertain external action before it repeats that action. Repair belongs to the deliberate
action or active workflow owner. Passive Plan inspection neither starts repair nor queues it for later; pending read
availability does not abandon the workflow or require a separate Doctor ceremony.

**Requirement: Share Plan Doctor across active workflows and support inspection.** The CLI and planned-change
validation use the same Plan maintenance operations. Doctor check reports current findings without admitting identity,
adopting runtime storage, fetching, or writing. Deliberate repair applies changes supported by evidence and reports
remaining issues. The CLI owns interactive identity choice and report presentation. Validation can repair proven
bookkeeping before claiming an attempt without invoking the CLI.

**Requirement: Package persistence recovers without inventing workflow progress.** Explicit package mutations settle
interrupted creation and rename under Project-scoped native locks. Passive reads report unresolved publication instead
of selecting an old or new location as authoritative. Durable metadata replacement preserves committed revisions across
restart; recovery cannot revert a later revision. A retained input commits all observed document bytes, membership,
hashes, Plan identity and metadata revision before returning a reference. Detected changes or missing required input
produce no usable reference. Retained bytes survive later live edits. Capture assigns no approval, execution or delivery
status; explicitly admitted lifecycle consumers separately bind and revalidate those inputs.

**Requirement: One package attempt survives clone races and interruption.** Ordinary local and manual-SSH package execution reserves
one unfinished attempt across the personal owner's linked clones. The binding identifies the repository that owns its
physical Git work. Retry reuses that attempt after interruption; another clone receives its recorded continuation.
Code remains isolated in a worktree without a package Plan copy. Implementation dispatch uses retained complete input,
and later editor changes neither rewrite that input nor erase code. Consequential continuation requires current
review/readiness. Checkpoints retain exact generations, review issues and repair receipts through restart. Recovery
respects native lock owners and compensates only owned metadata. Explicitly admitted packages continue through real
validation and publication using an immutable personal-store input. That input freezes metadata, family/Ticket sources,
copy policy and destinations. No payload or an unchanged proven prior payload creates no artifacts commit; changed
Plan copies and prepared Work Record payloads share one artifacts-only commit. A later delivery replaces only its own
prior copies, proven by the retained receipt, repository/path association, published ancestry and exact prior bytes.
Externally edited or unrelated destinations remain untouched. These copies are delivery documents, never live authority.
Ordinary local and manual-SSH package selection and independent copy settings are current behavior.

**Requirement: Package delivery settles from applicable proof before cleanup.** The existing publication record owns
all intermediate phases. Fresh target proof binds the reviewed candidate, exact copy bytes, owner, repository, Plan,
attempt and retained source. One atomic metadata settlement records verified delivery, clears the validation checkpoint,
and releases the owner-wide attempt before registry cleanup. Lost acknowledgements reconcile the same effect. Missing inputs, foreign identities,
a missing registry entry or an old receipt cannot substitute for proof. Publication scope checks the attempt in its
recorded repository before revalidation. Live documents survive both refusal and retry.
Changed code requires revalidation; an unpublished owned copies commit is separated from the new candidate so the final
ancestry still contains one copies commit. The Plan owner must have recorded validation evidence for the new Git
commit and the same target before sealing it. The attempt keeps its original delivery settings and any finished Work
Record and copy, including after a lost acknowledgement. Non-Git completion retains explicit in-place evidence.
The local and laptop owners expose the same settled publication reference for the exact Plan. Reading it leaves
the attempt, repository and Plan files untouched. Sealed inputs are available for publication and Recorder work
while the attempt is open. A settled reference becomes available only after the owner records delivery.

- Given a managed execution seals its candidate, the laptop reports no settled reference until publication is
  confirmed. After the owner commits the receipt, a resumed host can recover the same reference after registry cleanup
  without changing the target or replaying delivery.
- Given a finished Work Record and a lost seal acknowledgement, publication of a newly reviewed commit keeps that
  record and its single copy after the Plan owner verifies the new commit and original target. Missing or mismatched
  evidence leaves the retained inputs and Plan unchanged.
- Given a Git Plan is ready to record or seal its first candidate, the execution host verifies the exact commit and target against recorded Git evidence. An exact replay can use the existing immutable seal.
- Given a changed candidate, the publisher checks the execution checkout and its validation checkpoint before sealing. It compares the sealed Git tree to the reviewed diff, allowing RunWield's recorded Git ignore update and the exclusion of untracked RunWield runtime files. A late source edit or a mismatched commit or target preserves the Plan and original seal. This check runs where Git lives, including when the personal store is mounted over SSH.

**Requirement: Import publishes complete families and recovers the same identities.** One durable batch intent reserves
all new IDs and retains complete import inputs before publication. Until the batch commits, ID and name lookup report
pending for its members while unrelated packages remain readable. Catalog reads detect a whole batch that starts and
finishes during a scan, retry without locks or writes, and report pending after bounded retries. Deliberate recovery
finishes the recorded batch after staging, partial publication or lost acknowledgement, without replaying over newer
committed edits. Committed packages and retained evidence remain usable after original sources disappear. Import does
not reseal, advance or clean a legacy publication attempt.

**Requirement: Separate saved delivery evidence from fresh publication proof.** Passive progress reads show applicable
saved evidence without remote verification. A valid controller publication receipt can preserve established delivery
after attempt cleanup. Doctor uses the same controller evidence for Epic children read from cached target snapshots
as it does for ordinary Plan files. Deleting a delivered Epic branch does not invalidate an applicable saved receipt. Cached target snapshots do not
reactivate committed archived children that have no active document or unfinished attempt.
A receipt for another candidate, target, or live execution remains historical evidence, not current completion proof.
Missing or inapplicable proof leaves publication unconfirmed; neither absence of an attempt nor
a stale tracking ref proves completion. Reopening or a new execution invalidates prior completion evidence. Publication
and recovery actions still obtain the fresh target proof required by
[ADR-015](../adr/015-proof-bearing-publication-state-machine.md) before reporting new success or cleaning up work.

**Requirement: Treat an unknown state as live.** Automatic repair keeps a lock, run, worktree, Session, or publication
attempt when it cannot get a positive answer about that item. An empty, unreadable, timed-out, truncated, or unknown
result means "could not tell". It does not mean "dead", "finished", "clean", or "passed". RunWield never releases,
reaps, takes over, or retries an item because a query was empty or failed. It never reports success on that basis.

**Requirement: Test success requires current execution evidence.** RunWield's own isolated test runner counts a file
as passing only after a successful process exit and a fresh report of executed tests. Missing or empty evidence fails
validation; explicitly skipped tests remain skipped. Reusing a report directory cannot reuse evidence from an earlier
invocation, including for files that fail-fast leaves unexecuted.

**Requirement: Preserve work and report uncertainty.** Presentation, runtime, or remote loss is neither completion nor
abandonment. Local desktop recovery reads Core history and receipts before continuation; an idle repaired Session does
not prove an interrupted action succeeded. An unknown accepted outcome remains uncertain and cannot authorize replay.
Owned shutdown waits for canonical settlement, including retained Background Tasks; cancellation notification delivery
or process exit alone is not proof. Another process's observed work is not cancelled by the desktop close/drain path.
Desktop behavior and source evidence are in [Desktop Workspace](runwield-workspace-prd.md#desktop-workspace).

After remote loss, remote edits and project artifacts remain on the server; completed personal saves and history remain on
the laptop. Unreceived output is not claimed as saved. Reconnect restores saved context and checks remote workflow
evidence before further work. It reports proven or uncertain results without automatically repeating a model request,
tool effect, validation, repair, or publication. The user chooses workflow continuation; internal repair follows the
shared automatic-recovery rules. Session-save reconciliation follows the
[laptop-owned save contract](#laptop-owned-remote-session-saves); process shutdown follows
[Remote connection](#remote-connection).

**Local desktop recovery acceptance scenarios (source contract):**

- Given owned work or a retained Background Task, close/drain waits for committed generation and activation evidence.
  Unknown evidence reports unsettled and keeps shutdown retryable. A separate TUI/browser owner's work continues.
- Given runtime loss or main relaunch, re-admit the Project and inspect original submission receipts without executing
  saved payloads. An accepted receipt does not imply success without its recorded result; unknown stays uncertain.
  No prompt, answer, workflow decision, or publication action is replayed automatically.
- Given forced termination, restore saved Session evidence without inventing cancellation or workflow completion.
  Internal Session repair remains automatic; deliberate continuation does not require manual bookkeeping repair.

**Remote recovery acceptance scenarios:**

- Given an edit or publication attempt whose result was not saved on the laptop before loss, reconnect checks available
  evidence and reports its actual or uncertain result without blindly repeating the action.
- Given a saved delivery result, reconnect releases the execution owner only if current delivery evidence names that
  active Plan and attempt. When delivery is still current, the next ordinary managed turn uses the admitted Project
  path and resumes the latest selectable Agent unless the user selects another. Reopened work, a rewound publication
  target, and newer saved execution ownership survive recovery.
- Given a saved clear that ends a Session's execution, the next ordinary turn returns to its admitted directory and
  selectable Agent even when the old checkout still exists. Overlapping Session reads preserve the newer clear. A
  Session that never owned execution keeps its chosen directory and Agent.
- Given completed personal-data saves and remote edits, reconnect retains both without a remote profile merge-back.

**Requirement: Ask only for an outcome-level decision or a genuine external prerequisite.** When the user must act,
RunWield explains what happened, what it is protecting, what is missing, the action the user can take, what Retry will
continue, and what each choice means. It offers deliberate abandonment with work preserved at the safest recoverable
point. Commands are copy-ready with real values. Waiting for the user's action stays part of the open workflow.

**Acceptance scenarios:**

- Given an explicitly selected package and a poisoned checkout Plan, review/readiness and execution use only the home
  documents and metadata across ordinary public entry points.
- Given a reviewed package, changing required resource membership, parent context or policy rejects old readiness;
  formatting-only review preserves the decision and retains the new bytes, while reply-only leaves status unchanged.
- Given an editor changes a required document during single-Plan or Sequence approval, the decision is refused;
  restart preserves both saved review edits and editor changes, and a fresh review can approve the current input.
- Given simultaneous starts in two linked clones, one exact unfinished attempt wins. Fresh-process retry after intent,
  registry reservation or Git creation reuses it and preserves editor changes; a held native lock is waited on.
- Given an imported dirty unfinished legacy attempt, internal selection returns its original owner and checkpoint;
  changed or missing binding evidence cannot start a second attempt.
- Given a locally executed package, Engineer receives retained child/parent resources and writes isolated code.
  Implementation checkpoints persist, and real validation/review publishes code with no repository Plan required.
  Copies disabled produce no artifacts commit; enabled copies contain only frozen Markdown, not personal metadata.
- Given a sealed package, later editor changes, rename, settings changes and target advancement preserve its frozen
  payload and destinations, even when another Plan takes the old name. Invalid paths or unrelated target content refuse
  publication without overwriting either.
- Given interruption after publication or package settlement, a fresh process proves the existing target, finishes the
  same receipt and releases ownership before cleanup without pushing again. Corrupt/missing source or unavailable
  upstream remains recoverable; restoring the exact prerequisite permits the same attempt to finish.
- Given an interruption after the copies commit but before its receipt, ordinary validation resume reconciles the
  existing copies before checking for changed implementation; unchanged code does not repeat validation or copies.
- Given the last child of a ready Sequence, publication retains the staged parent completion and settles it only after
  target proof. Interrupted settlement resumes; a reopened parent keeps its newer status and editor work.
- Given a reopened Plan or a new execution, current delivery lookup reports no settled reference. The prior receipt remains available for historical recording and cannot complete the new work.
- Given a linked clone with a copied registry entry, publication still requires the recorded execution repository.
  Local and managed delivery lookups refuse a confirmed receipt when its Plan ID and name identify different Plans.
- Given competing package writers from worktrees or explicitly linked clones, one stale revision wins once; a
  metadata edit and document edit both survive. An active native lock is not stolen; process exit releases it.
- Given interruption during package publication, inspection reports pending recovery without writes. The next
  deliberate package operation settles one identity and location, preserving committed documents and metadata.
- Given a required or optional document change detected during capture, no retained-input handle is returned. After
  successful capture or loss of its acknowledgement, every resolvable input contains all committed bytes and hashes;
  staging alone never resolves as an input.
- Given passive progress reads and an unreachable upstream, no fetch or clone starts. Applicable saved completion
  remains visible after attempt cleanup; absent or invalidated proof stays unconfirmed.
- Given a proven recoverable bookkeeping issue, planned-change validation applies the same safe repair as CLI Doctor
  before claiming the attempt. Running Doctor check first reports the issue while preserving on-disk state.
- Given an Epic child with an applicable controller receipt, Doctor accepts that saved delivery when it reads a cached
  target snapshot and after the delivered target branch is deleted. Ordinary Plans follow the same receipt rules.
- Given a committed archived child and an old active copy in a cached Epic target, Doctor does not report a duplicate
  or request publication again. A real active document or unfinished attempt still requires inspection.
- Given an action after a successful read, the action repeats runtime admission and current evidence checks. Read
  availability cannot authorize execution, publication, or a lifecycle change.
- Given runtime transfer completing during passive inspection, journal retirement does not crash the read. Inspection
  uses the completed marker without performing repair; malformed or unreadable evidence remains an error.
- Given confirmed publication and a Git removal that detaches the recorded worktree but leaves files behind,
  cleanup verifies that the path is no longer attached and moves the remaining files to the attempt's saved-files
  directory before settling the branch and registry. A prior saved copy and an attached or dirty checkout stay
  intact. If branch cleanup fails, the saved files remain available and the attempt can retry cleanup.
- Given publication or transfer cleanup retiring a directory during passive enumeration, inspection continues over
  the remaining authority without recreating the directory or repairing runtime state. Unreadable directories,
  unexpected file types and authority symlinks remain errors.
- Given successive sibling worktree retirements interrupt one passive Git inspection, RunWield keeps the selected
  and primary checkout authority fixed while confirming each original sibling's retirement. A replacement path,
  a still-registered locked checkout, or a repeated interruption for the same sibling leaves the error visible.
- Given Git removes a sibling worktree's Git link before deleting its directory, passive inspection briefly
  rechecks the prunable checkout and proceeds once the directory is gone. If a concurrent prune drops another
  observed registration, a directory or replacement still at that path blocks inspection without being traversed.
- Given one Plan publishing while another removes its completed worktrees, a temporarily pending authority read
  releases the publishing Plan's lock before a bounded retry. Publication re-enters runtime admission and resumes
  its durable attempt without repeating completed checks or requesting a manual reload. Malformed authority remains
  an error, never an empty registry or proof of publication.
- Given a sibling detaching after Git's checkout inventory while another checkout enters the Project runtime,
  admission leaves the detached checkout's files in place, releases its locks, and checks a fresh inventory for any
  newly arrived checkout once Git confirms the sibling is unregistered or prunable with an absent directory. This
  applies when the directory disappears or the registration is pruned during the Git link check, even if the first
  inventory marked the sibling prunable. It also applies when the sibling loses its Git link during tracked-file
  inspection and when cleanup holds the registry lock while admission prepares a new layout marker. Admission
  rechecks the Git links under that lock before writing a transfer journal. It leaves prunable registrations for
  recovery. A current registration with a present checkout directory and a missing Git link or a different repository
  owner still blocks admission. The selected checkout must prove its identity.
- Given a repeat admission with unchanged Git worktree registrations and checkout links, admission reuses the Git
  inventory. If a checkout disappears or loses its Git link between admissions, or a new sibling registers, the next
  admission refreshes the inventory and applies the same recovery and ownership checks.
- Given local publication staging delivery metadata, its live ownership proof keeps the scratch checkout out of
  concurrent runtime inspection and admission while Git sets it up or removes it. A disconnected registration
  without live publication ownership still requires the usual checkout evidence.
- Given two Plans and a missing execution document for one, catalog reads and validation identity preparation for the
  other succeed. Neither operation changes the missing Plan's primary copy or registry entry.
- Given that missing document, loading its Plan reports the exact execution path and does not use the primary copy.
- Given a new Plan, identity assignment does not reuse the registered ID of a Plan whose execution document is missing.
- Given a same-name catalog copy and another Plan sharing its registered ID, authority replacement or removal selects
  the same-name copy regardless of filesystem order. With available authority, identity preparation and explicit
  backfill reject the collision without changing either document. Missing or archived authority hides only its own
  copy. Renamed Plans retain identity-based discovery when no same-name copy exists.
  **Requirement: Continue Attached delivery through the shared completion authority.**

After accepted semantic review, Attached validation continues automatically into configured Code Review, recording, and
publication, as Core execution does. It does not stop at `awaiting_delivery`. Saved child 05 `reviewed` records resume
the same delivery flow. Shared publication owns sealing, landing-branch proof, lifecycle settlement, and cleanup;
Attached coordination does not create a second publication authority.

Git Verified and Attached `delivered` closure require shared publication proof. Passed local checks, staged metadata,
host prose, or a successful subprocess alone are not proof. Non-Git work keeps consented shared in-place completion, not
Git publication; its host recording runs before Verified. An interruption retains Plans, work, records, and useful
recovery evidence. Recovery reconciles uncertain effects and does not repeat accepted work. Failed publication, retry
limits, cancellation, and quota loss leave continuation available, not automatic abandonment.

Attached delivery starts no Core model turns and needs no RunWield model preset. The external host owns Recorder and
repair reasoning. Core keeps its existing Recorder and Manual QA turns. Attached skips Core Manual QA, including the
Epic-child checklist artifact; its host can suggest checks after delivery without saving them or claiming they ran.
[Connect](runwield-connect-prd.md#shared-plan-and-verification-outcomes) owns the host interaction requirements.

**Attached delivery maturity:** Automated real-Git and fresh-process checks cover shared delivery and recovery. The
integrated Claude headless result, tested source identity, permissions limits, and Preview release boundary are owned by
[Connect Preview Acceptance](runwield-connect-prd.md#preview-acceptance). Attached review chat uses the host
conversation and restores pending turns after process loss; see
[Connect review experience](runwield-connect-prd.md#shared-plan-and-verification-outcomes). Core review chat keeps its
existing repair Agent behavior.

**Acceptance scenarios: Attached completion and recovery.**

- **Shared automatic continuation:** Given accepted semantic review or a saved child 05 `reviewed` record, Attached
  continues into Core's configured delivery gates without an `awaiting_delivery` stop or a separate delivery command.
- **Proven Git closure:** Given no publication proof, Attached cannot report Verified or close as `delivered`. Shared
  proof of landing permits both outcomes; it does not claim an onward merge from a Plan Branch.
- **Non-Git completion:** Given consented non-Git work, host recording precedes shared in-place completion and Verified.
  The result makes no Git publication claim.
- **Saved-point recovery:** Given interruption at Code Review, recording, accepted sections, sealing, publication, or
  cleanup, a fresh process resumes from durable evidence without repeating accepted effects. Uncertain publication is
  reconciled before retry. Recoverable work and artifacts stay available.
- **No hidden model turn:** Given Attached delivery without RunWield presets, all repair and Recorder calls use the
  external host. No Core Recorder or Manual QA turn starts, and no Attached checklist artifact is saved. Core execution
  retains its own post-verification turns.
- Given stale locks, inconsistent settings or storage, or mismatched Plan bookkeeping, RunWield restores its own state
  and continues.
- Given a restarted process or a reused PID, validation compares process birth evidence with its saved owner and
  resumes the preserved checkpoint when the original owner is provably gone. A live matching owner still excludes
  another validation run; unavailable process identity evidence never authorizes takeover.
- Given a lock whose run status query returns an empty or unreadable result, recovery keeps the lock and the work
  continues.
- Given a freshness or status check whose fetch fails or times out, RunWield does not report the checkout as current
  and does not act on that result.
- Given a previously passing test file replaced by an early successful exit or no tests, the next test run fails
  and does not retain the previous passing report.
- Given a file containing only explicitly skipped tests, the runner reports it as skipped rather than passed.
- Given exhausted automatic attempts, the same workflow stays open and recoverable.
- Given a genuine external prerequisite, the user receives a specific action plus Retry and abandonment choices; Retry
  continues the preserved workflow.
- Given a partially completed external operation, recovery establishes its outcome before retrying and reports only
  proven rollback or publication.
- Given publication pauses after automatic recovery, the Session shows the failure once with its cause, the preserved
  work, and a relevant next action.
- When the user deliberately abandons, RunWield ends the workflow with that outcome and keeps unmerged work unless
  loss-free cleanup is proven or the user authorizes deletion.

#### Execution worktrees and preparation

**Recover the reserved checkout.** Reopening an execution after the host process exits uses its saved attempt ID.
A retried checkpoint returns its recorded commit and leaves later edits available for the next step. A merge
conflict keeps the exact repair checkout so a restarted host can continue there. If the checkout has been replaced
or its branch has moved beyond the confirmed evidence, RunWield preserves the files and reports the conflict.

**Requirement: Execute approved work in isolation.** Executable Plan work starts from `ready_for_work` in an isolated
worktree. The user's checkout changes stay as they are, and execution keeps a useful recovery point.
The selected Plan and any materialized Epic family documents appear in the starting baseline and preparation commit
even if Git ignores them.

**Requirement: Prepare the worktree before Agent work.** RunWield runs the project's `worktree_setup_command`, or a
command the user confirms, before the first commit that runs the project's Git hooks. When hooks exist and no command
is configured, RunWield asks for a setup command or confirmation that fresh worktrees need no setup. Confirmed
answers and retry corrections are saved in project `.wld/settings.json` beside `verification_command`. An empty
`worktree_setup_command` means no setup is needed. The project default applies when a checkout has no explicit
override. Agent work starts after setup succeeds. A failed or canceled setup leaves the Plan ready, keeps the worktree and its output for retry, and keeps
setup output out of the preparation commit. Completed setup runs once per worktree, across Session resumes.
Unrelated working-file and staging changes, including partial staging, count as implementation work and stay out of
the preparation commit.

**Requirement: New worktrees carry the project's setup context.** New planning, execution, and Tutorial worktrees
receive the primary checkout's uncommitted `.wld/settings.json`, `docs/domain-language.md`, and RunWield's managed
`.gitignore` block. RunWield merges compatible target-branch changes to those files and reports conflicts before it
creates the worktree. Reused worktrees keep their own copies. Later edits to these files count as implementation work.
At publication, unchanged Init output and RunWield's own settings writes land with the Plan; unrelated user edits stay
protected. If local publication fails or is interrupted before integration, RunWield restores the original setup
files and staging for retry.

**Requirement: Planning uses relevant pending changes.** Planner and Architect inspect pending changes, use relevant
evidence, and leave unrelated edits out of discussion and Plans. A dirty checkout is ordinary context.

**Requirement: Planning work carries into execution.** Draft Plans, parent Epic edits, and metadata updates made in a
reused planning worktree carry into execution as part of its starting baseline. Planning checkpoints and target refreshes
do not run project Git hooks or require dependency setup. This exception applies only to planning; execution preparation
and implementation commits still run the project's hooks.

**Acceptance scenarios:**

- Given a confirmed setup answer or retry correction, project settings retain it for future worktrees without changing
  the verification command or unrelated settings. A checkout-specific setup override wins over the project default.
- Given Init discovery, the user confirms verification and setup independently or together; the same save tool preserves
  omitted commands. Canceling either choice leaves Init incomplete, and older projects can rerun Init to supply a
  missing setup choice.
- Given a fresh planning worktree with dependency-backed Git hooks, opening a child without a Plan ID saves its new
  identity without installing dependencies or running hooks. Refreshing the target preserves saved planning edits under
  the same rule. Normal commits still run the hooks.
- Given a dependency-backed Git hook and an approved setup command, setup runs before the first execution preparation
  commit, the hook passes, and one execution preparation commit precedes Agent work.
- Given a Plan excluded by the repository's local Git rules, starting it from a linked worktree records the Plan in
  the execution baseline and preparation commit. The source Plan stays untracked and its exclude rule still applies.
- Given failed setup, the Plan stays ready and the worktree and diagnostics remain; a corrected retry continues that
  attempt.
- Given a saved lifecycle write and a later staged executable-bit edit or an unstaged edit that Git honors, setup
  leaves the user's working file and staging intact and pauses before creating a preparation commit.
- Given a saved lifecycle write and a physical executable-bit edit Git ignores, setup can continue and preserves
  the Plan's working permissions if it rewrites the document.
- Given a prepared worktree, resuming keeps its baseline without a second setup or preparation commit.
- Given completed Init with uncommitted settings, glossary, and ignore rules, a new execution worktree contains them
  before Engineer starts, and Mechanical Validation uses the confirmed command.
- Given uncommitted Init output in the primary checkout, local delivery lands the validated versions with the Plan and
  keeps unrelated user edits.
- Given conflicting context edits on the target branch, worktree creation stops and both versions remain.
- Given existing checkout edits, starting execution isolates the approved work and keeps those edits.
- Given a reused planning worktree with Epic edits and draft Plans, execution preparation keeps them and starts.

#### Plan deviations

**Requirement: Plan deviations are always available during execution.** Plan Engineer, Frontend Engineer, and the
Validation Repair Engineer can record a Plan deviation in every collaboration style and Execution Backend, including
after Session restore, compaction, segment handoff, and validation repair. Recording requires an active execution Plan
and checkout. Execution ownership starts with the first execution turn and survives restore; an explicit clear, pause,
or Stop also survives.

**Requirement: Deviations need explicit confirmation.** A Plan requirement changes after dedicated user confirmation
records the superseded requirement, its replacement, and an optional reason in the execution Plan. Confirmed
deviations survive reload and take precedence over the original text in execution, Semantic Review, and Work Records.
Retrying the same call returns the saved entry. Ordinary feedback and direct Plan edits remain ordinary input.
Canceled, unsupported, or stale confirmation leaves the requirement as it was; a changed Plan revision or execution
identity invalidates a pending confirmation. A host without confirmation support keeps the work and stops the turn.

**Requirement: Epic readers see child deviations.** A confirmed deviation in an Epic child also appears in a managed
`### Child Plan Deviations` subsection under the Epic's Objective. Each child has one replaceable block. The child
Plan's `planDeviations` remains authoritative; neither the Epic's own deviation front matter nor Work Record aggregation
uses that projection as a second source. Recording and same-call retries synchronize the block in the execution
checkout. Publication retries synchronization before its checkpoints. A projection error does not revoke the saved
child entry. Missing or collaboration-locked parents are left unchanged. Standalone and Sequence Plans keep ordinary
recording without an Epic projection.

**Acceptance scenarios:**

- Given Pair or autonomous execution, when the user requests a conflicting requirement, the Agent asks for explicit
  confirmation, and acceptance records the replacement.
- Given a restored, compacted, or repair Session, the Agent records an accepted replacement in the active execution
  Plan.
- Given execution interrupted before its first checkpoint, resuming records a confirmed replacement in the execution
  checkout.
- Given a recorded replacement, reload, independent review, and the Work Record keep it.
- Given canceled confirmation or a changed Plan revision, the effective requirement stays as it was.
- Given an Epic child and accepted confirmation, both the child entry and its Epic block contain the exact superseded
  requirement, replacement, optional reason, and approval time; the Epic's front matter is unchanged.
- Given the same call retried after interruption, one child entry and one Epic block remain. A missing projection is
  restored before publication sealing.
- Given deviations from two children, replacing one block preserves the other and user-owned Objective text.
- Given canceled, unsupported, or stale confirmation, the Epic stays byte-identical.
- Given a standalone Plan or Sequence child, recording changes only the execution Plan.
- Given child delivery, its Epic block reaches the branch-head integration review and the Epic Work Record lists the
  child deviation once.

#### Validation

**Requirement: Validate the change against its checks and its Plan.** Workflow Validation runs the project's configured
checks, then reviews the change against the approved Plan. It distinguishes finished implementation from successful
validation. Failed checks and review findings are repaired in the execution worktree by a repair Agent that receives
the relevant findings and instructions. See [Semantic review and repair](#semantic-review-and-repair).

**Requirement: Confirm the Verification Command once.** Validation reuses the command confirmed during Init or an
earlier validation across execution worktrees, repairs, and resumed Sessions. RunWield asks when neither the execution
checkout nor the project has a command, then saves the answer as a project preference and in the execution checkout.
An explicit full-project command given during planning is kept with the Plan. A deliberate user selection replaces a
saved command; discovery fills only missing configuration. Exact shell syntax and checkout-specific repairs are kept.

**Requirement: One full validation run per handoff.** During managed implementation and repair, Agents run focused tests
and acceptance checks. RunWield runs the complete Verification Command after task completion, including after each
repair. Diagnosis and explicit user requests can call for earlier full runs. Standalone work keeps the Agent's own full
validation. Reports separate completed focused checks from pending full validation. Only the runtime gate permits
publication.

**Requirement: Keep the complete validation output.** Each Verification Command run saves its complete combined
stdout and stderr output in the execution checkout under `.wld/internal/validation-logs/`. Repair Agents, Delivery
Evidence, and progress receive a tail of at most 200 lines and 16,384 bytes plus the absolute log path. Repair guidance
tells Agents to read the log from the start when the tail can hide an earlier failure. Each checkout keeps the newest
20 logs. A failed log write is reported with the tail and does not change the validation result.

**Requirement: Fresh, focused repair verification.** Validation Repair Engineer instructions require rerunning every
previously failing test file identified in the repair context, plus focused checks for the repairs, after the final
edit using the project's supported runner. Non-test failures require the relevant failing checks. Later edits require
rerunning those checks before task completion. Reports give exact commands and results, identify unverified items, and
leave full validation pending. Repair guidance distinguishes assertion/build failures, timeouts or suspected hangs,
and interrupted/unstarted checks. Timeouts prompt wait and contention diagnosis rather than automatic deadline
increases; they do not alone prove deadlock. Missing reports after a timeout remain incomplete evidence. This is Agent
guidance, not an additional runtime admission gate; existing validation commands and repair limits remain unchanged.

**Requirement: Required checks fail closed.** A required check returns failure when its checker or prerequisites cannot
load, as well as when diagnostics fail. Workspace checking resolves its project root consistently under the supported Bun
runtime and cannot report success without running the Astro checker.

**Requirement: Repair the latest observed CI failure.** After repair exhaustion, Engineer follow-up retains the latest
failed run's diagnostics alongside the user's additional instructions. Host repair packets identify that run and its
Git candidate when available. Older Plan failure text must not replace that evidence. Follow-up completion still
requires the complete configured validation command.

**Requirement: Validation progress is accurate.** Interrupted validation shows as paused and keeps its continuation.
Passed checks are recorded, so a restart resumes at the next phase; a code repair runs the checks again. A stopped
validation host leaves pending validation and delivery work for a live host to resume. The final progress display
comes from the confirmed validation and publication results of the current attempt.

**Acceptance scenarios:**

- Given a missing or unloadable Workspace checker dependency, `workspace:check` exits nonzero with a recovery message.
- Given an intentional Astro type error, `workspace:check` executes checking and exits nonzero with its diagnostic.
- Given no configured command, validation asks once; repair and resumed validation reuse the saved command, and the
  project keeps it after worktree removal.
- Given a managed repair, after the Agent's focused checks, RunWield runs the full command against the repair checkout;
  a failure keeps the workflow in repair.
- Given edits after passing focused repair checks, the Repair Engineer is instructed to rerun every supplied failing
  test file and repair-focused check before task completion and report the fresh results.
- Given a failing Verification Command with more than 200 lines, the repair prompt, Delivery Evidence, and progress
  show the bounded tail and the same full log path. The repair Agent can read the first error from that file in the
  execution checkout. If the log cannot be saved, the tail reports why and the command keeps its real result.
- Given a timeout with no test report, repair guidance treats the report as incomplete evidence, investigates the
  waiting operation, and does not assume an assertion defect or increase the timeout automatically.
- Given a host that has already stopped, advancing its saved attempt leaves the validation checkpoint, pending
  cleanup, and in-place recording evidence available for a live host to resume.
- Given a host that stops after completing checkout cleanup, a live host resumes the same confirmed publication,
  exports its sealed Delivery Evidence, and then retires the attempt. An obstructed export retains the attempt for
  retry. A delivery without a sealed Work Record can retire after exporting its publication receipt and approved Plan.
- Given passed checks and a process restart, the Plan stays implemented and resumes semantic review.
- Given a Session that shows failed checks from an earlier attempt, a resumed delivery that publishes successfully
  reports completion with current results.
- Given failed checks or review, the user sees repair progress or a concrete recovery choice.
- Given successive CI failures with different diagnostics, Engineer follow-up includes the latest run and candidate
  plus custom user text, and does not substitute a previously repaired failure.

#### Manual QA checklist

**Scope and maturity:** Current advisory checklist generation. Automated Tester execution and QA Environment Profiles
remain deferred in the [Automated QA proposal](automated-qa-prd.md).

**Requirement: Give the owner concrete manual checks.** Checklist generation is part of the normal workflow; a
configurable QA mode remains proposed. After Mechanical Validation passes, a QUICK_FIX receives a short unchecked
checklist. Standalone Planned Changes receive it during publication preparation, after automated validation and the
applicable Code Review decision. Use the Plan's explicit manual checks first; otherwise infer the smallest observable
checks from the supplied context, aiming for one to six unchecked actions. The checklist contains manual user actions
rather than automated test, lint, type-check, or build commands. It appears in the Session and stays available in saved
history.

**Requirement: Keep Epic checks together.** Each child contributes a section to the Epic's durable Manual QA artifact
before delivery. Retries reuse its existing section and preserve user edits and checked boxes. The artifact stays with
the Epic through archive and restore. For home-store Plans, Core retains the exact reviewed inputs and records its
generated checklist separately with the child attempt, parent identity, prior document hash and generated bytes.
Publication includes that generated artifact evidence without treating arbitrary document edits as approved inputs.

**Requirement: Keep advice separate from proof.** The checklist describes checks for the owner to perform; generation
is not evidence that they ran. Publication proceeds without requiring completion of its items. A standalone generation
failure shows a warning and preserves successful validation. Operational failures during Epic checklist preparation
use normal publication recovery; their pause remains distinct from a failed implementation check.

**Acceptance scenarios:**

- Given a QUICK_FIX whose checks pass, RunWield shows and saves an unchecked checklist. If generation fails, it reports
  a warning while retaining the successful Mechanical Validation result.
- Given a standalone Planned Change with explicit manual checks, publication preparation turns them into a user
  checklist; the items are unchecked rather than presented as executed proof, and publication can continue.
- Given an Epic child whose checklist contains user edits and checked boxes, a publication retry keeps that section
  intact instead of replacing it or adding a duplicate.
- Given a crash between recording a generated home-store checklist and writing its document, retry restores the
  recorded bytes only if the prior document hash still matches. A concurrent edit is preserved and blocks replay.

#### Code Review gate

**Requirement: Offer Code Review before publication.** Code Review defaults to asking after automated validation
(`codereview: ask`). Explicit `none`, `ask`, and `always` settings and recorded review decisions stay authoritative.
Users can open the review, skip it, or close the offer to come back later. Closing keeps the review pending and the
implementation intact; continuing validation through `load-plan` offers the choice again.

**Requirement: Canceling a review leaves it pending.** Canceling an open Code Review, including with Escape, leaves
approval pending and records no decision or revision. The UI states that review is pending and offers Retry or Plan
resume; reopening presents a working review link. Completed checks and the implementation stay available.

**Requirement: Let the reviewed patch decide whether chat requests changes.** Engineer can answer, edit code, or both.
For Git execution, RunWield compares the full reviewed patch before and after each Code Review conversation turn, after
its own metadata writes. The patch itself decides, not the Agent's report:

- **Unchanged patch:** the conversation continues and Code Review reopens immediately with the same diff. No CI run
  starts. The review decision and timestamp, Delivery Evidence, Plan Status (`reviewed`), and CI results stay unchanged.
- **Changed patch:** RunWield records “Changes requested”, invalidates the prior approval and timestamp, records
  `changes_requested`, and returns the Plan to `implemented`. Once repair completes, RunWield records completed repair
  evidence, runs CI, skips automatic AI review, and reopens Code Review with the fresh diff and the same conversation.
  An edit that stops on a blocker keeps the repair pending; it does not reopen review over unfinished work.

A non-Git in-place project has no patch identity: every conversation turn uses the repair-and-check flow, even a
question. Non-conversation feedback from a no-chat surface also keeps that flow. Standalone Code Review (`wld review`)
is unchanged; see [Standalone code review](#standalone-code-review).

**Requirement: Scope changes need confirmed Plan authority.** If Code Review chat agrees to change the Plan's scope,
Engineer proposes a [Plan Deviation](#plan-deviations). Only dedicated owner confirmation makes the replacement
authoritative for execution, AI review, and Work Records. Agreement in chat alone does not replace the requirement.

Code Review keeps the same live URL through conversation and completed repair rounds until approval. Explanation-only
turns do not refresh the diff; a changed reviewed patch publishes a diff revision at that URL after checks.

**Requirement: Bind decisions to the displayed code.** A browser reload recomputes the proposed patch from the
reviewed worktree. Approval and feedback apply only to the displayed patch while it still matches the current patch.
If the patch changed or the checkout is unavailable, the review stays open and asks the user to reload.

**Requirement: Reach the live review from the terminal.** From launch until a decision arrives, the TUI shows
“Waiting for Code Review”. When the review surface is ready, the card also shows a clickable live review URL,
including for resumed and direct reviews and when the browser does not open automatically. The message input stays
available during Plan and Code Review. Immediate commands such as `/plan-review` work while the review waits; ordinary
messages queue until the current turn can accept them. During Code Review, the validation progress and results card is hidden so the review
message and live link stay visible. The card returns with its current results when review ends. The settled review
card shows the outcome.

**Requirement: Edit review policies in settings.** The `/settings` menu edits the Code Review and Guided Review policies
at project or global scope, with clear project-override behavior, and the global default project trust preference.
Guided Review keeps its `auto` option; stored review `none` is labeled **Never**.

**Acceptance scenarios:**

- Given a fresh project, the code-review offer appears before publication; explicit skip continues, no answer pauses,
  and `always` requires review.
- Given the user chooses Close and come back later, the Plan stays `reviewed`; a later `load-plan` continuation asks
  again.
- Given repeated terminal cancellation, the Plan stays `reviewed` with no recorded decision; Retry presents a working
  link, and approval records one decision.
- Given the reviewed worktree changes while the browser is open, approval from the old page fails before and after a
  second tab reloads. The refreshed tab displays the current target-relative patch and can submit a decision.
- Given a Git-backed Plan in Code Review, when the owner asks why a change was made and Engineer only replies, review
  reopens with the same patch and approval remains available. No CI starts, no Delivery Evidence changes, the decision
  and timestamp stay unchanged, and the Plan stays `reviewed`.
- Given Engineer reports a fix without changing the patch, the turn has the same reply-only result. An edit reverted
  within the turn also leaves the patch unchanged.
- Given the owner requests a fix and Engineer completes an edit, RunWield records “Changes requested” and completed
  repair evidence, invalidates approval, runs CI, skips AI review, and reopens Code Review with the new diff and earlier
  conversation.
- Given a non-Git in-place project, a chat question still starts repair and CI because patch identity is unavailable.
- Given a Code Review conversation followed by a code repair and fresh checks, the same URL stays active until approval;
  only the changed reviewed patch produces a diff revision.
- Given a no-chat review surface, submitted feedback still starts repair, checks, and another Code Review.
- Given chat agreement to drop a Plan requirement, the original requirement remains authoritative until the owner
  confirms a Plan Deviation. Canceling confirmation leaves it unchanged.
- Given policy edits, they survive reload; a global edit leaves an explicit project override in place.

#### Delivery and publication

**Requirement: Deliver validated work to its target and confirm it.** RunWield delivers validated work to its
configured target and confirms the outcome before it reports delivery. The execution Plan's current target applies to
every validation phase and to publication. The committed Plan records the validated commit and the actual target
branch, so delivery stays recognizable from Git. In non-Git projects, the completed status is enough.

When recovering a legacy publication, RunWield recognizes the sealed Work Record's approved form in the target commit,
including the stored bytes produced by the target path's Git clean filter. For upstream delivery, it reads the
target commit from the upstream repository and uses the project's Git filter configuration. Both the sealed
Work Record and the published copy must match the sealed Plan's record identity and source Plan link.
Unexpected published content leaves publication unconfirmed.

**Requirement: Keep standalone Plan delivery separate from the onward merge.** `plans.autoMergeIntoTargetBranch` is off
by default; project settings take precedence, and users choose Off or On in `wld settings`. For standalone
PLANNED_CHANGE Plans, `targetBranch` is the source and intended destination; an untargeted Plan records the repository
default branch.

- **Off:** RunWield creates or reuses `plan/<plan-name>`, records it as `deliveryBranch`, and delivers there. The
  completion report says **Ready for your merge/PR**, names that branch, and points to the intended target.
- **On:** RunWield delivers to `targetBranch`.

A recorded attempt keeps its landing branch through setting changes and retries. Confirmed publication to the landing
branch makes the Plan Verified. Epic and Sequence children deliver to their parent's branch; PROJECT, QUICK_FIX, and
non-Git execution keep their existing delivery behavior.

**Requirement: Keep execution preferences with the admitted Project.** The effective execution preferences use
Project settings over personal settings. SSH uses the authenticated laptop for personal preferences. A non-Git
Project can remember separate approvals for planned work and Quick Fixes. Approval for one applies only to that
Project and that kind of work. Publication records the effective Plan copy, Work Record copy, and automatic Work
Record generation preferences with its attempt before preparing delivery artifacts.

**Requirement: Identify publication blockers.** When local publication pauses for tracked or staged user changes, the
recovery notice lists the blocking paths and keeps those changes. The paths stay visible through retries. Before moving
a local target ref for delivery metadata, RunWield finds the checkout that holds that branch and checks its index and
files. User edits pause publication before the ref moves. If RunWield cannot read the checkout list, it keeps the ref
unchanged. After publication, it refreshes the checkout that holds the target branch, even in another worktree.

**Requirement: Publication conflicts resolve inside publication.** A publication-conflict repair belongs to the
publication attempt. When the repair Agent's completion is accepted, Git verification and publication continue
automatically, whether the Agent staged or committed the resolutions.

**Requirement: Continue in the right place after publication.** After a Plan publishes, follow-up messages go to
Engineer in the primary checkout, including after a Session restart. Commands also run in the current primary
checkout when committed Session history binds the removed execution checkout to the confirmed delivery. When a
published child has an active parent Epic continuation, the Epic continuation selects the next Agent.

**Requirement: Clean up after confirmed publication.** Cleanup finishes when the target branch still contains the
published commits, even after later commits and after temporary checkouts are gone. Leftover checkout files are saved
in a named folder that RunWield reports. When RunWield cannot confirm the published commits on the target, it keeps
the remaining files. Loading a Plan opens its picker or action menu; worktree and branch removal
after publication is an explicit user choice.

**Acceptance scenarios:**

- Given an untargeted standalone Plan with the setting Off, RunWield records the default branch as the target, creates
  a Plan Branch, delivers there, and names both branches in the report.
- Given the setting On, delivery goes to the default branch; an explicit `targetBranch` takes precedence with either
  value.
- Given dirty unrelated files in the primary checkout, publication to an unchecked-out Plan Branch keeps them, confirms
  delivery, generates the Work Record, and cleans up the worktree.
- Given one non-Git Project with remembered approval for planned work, starting a Quick Fix there or planned work
  in another Project still requires approval.
- Given publication that has frozen its policy, editing personal or Project preferences preserves its prepared
  copies and recording decision. A new publication uses the latest effective preferences.
- Given an Epic or Sequence child, delivery reaches the parent's branch.
- Given a dirty tracked file that blocks local publication, the recovery prompt names that file and its contents and
  the target branch stay as they were.
- Given staged or unstaged edits to delivery metadata in the target checkout, publication pauses before moving the
  target ref, lists the blocking paths, and keeps the index and files unchanged.
- Given the target branch checked out in another worktree, metadata publication refreshes that worktree's index and
  files to the new commit without creating staged reversions.
- Given a Git clean filter that changes the approved status's YAML formatting, recovery recognizes the matching
  Work Record in the target commit and retries leave that commit intact. A changed record whose stored bytes do not
  match the expected form leaves publication unconfirmed.
- Given an execution Plan edited to target `release/next` after the Session loaded it, validation and publication use
  `release/next`.
- Given a Plan targeting `main` while Git config points `main` at another upstream, publication updates and verifies
  remote `main`.
- Given a completed Plan without workflow records, loading it recognizes delivery when Git shows its validated commit
  on its target branch.
- Given a reviewed Epic that the user merged, loading it by name verifies its checked commit on the final target
  before marking it verified and generating its Work Record. Browsing the Plan picker leaves publication state alone.
- Given publication succeeded and leftover files have lost their Git registration, cleanup saves the whole directory to
  a named folder and reports it.
- Given a delivered Plan whose worktree is gone, restarting its Session continues follow-ups in the primary checkout.
- Given a renamed primary checkout and a closed repair Session whose committed handoff or sealed predecessor identifies
  its delivered execution, restarting the Session runs shell commands in the renamed checkout while preserving the
  transcript's historical location. The Session keeps that evidence across compaction. If the target no longer
  contains the delivery or the saved Session cannot identify its execution, it reports that the checkout is
  unavailable before starting a shell. Restoring the delivery lets the same Session run commands again.

Remote setup repair and connected-only process cleanup follow [Remote connection](#remote-connection).
Interrupted workflow recovery follows [Workflow completion and automatic recovery](#workflow-completion-and-automatic-recovery),
including evidence checks for uncertain edits or publication. A later connection repairs interrupted private runtime
staging without asking the user to remove internal files or alter a personal profile.

#### Recovery actions

**Requirement: Recover interrupted and failed work.** Loading an `in_progress`, `failed`, or `implemented` Plan opens a
recovery path. Users can continue, reset to baseline, re-open for review, retry validation, or address merge-back
failures. Failed Plans leave failure through these recovery actions. Interrupted validation resumes with its completed
work. Users confirm before RunWield deletes unmerged work or resets working changes. Messages are short and plain, with
detailed diagnostics available separately.

**Requirement: Replanning preserves the existing implementation.** Returning to Planner or reopening review keeps the
execution attempt. Approve & Run continues in the same worktree with its commits, staged changes, and untracked files,
under the newly approved Plan. Reapproval resets validation evidence. An explicit reset or abandonment retires the
attempt.

**Requirement: Rewritten candidates are validated again.** Before integration, a rewritten source history or changed
sealed files restart validation against the current execution checkout. Old review approvals and the validation stamp
are reset, and earlier publication evidence and repairs are kept. An unchanged candidate resumes its publication. An
integration that may already be pushed keeps its publication proof. A publication retry recovers unstaged
formatting-only Plan drift when the original seal and attached checkout prove the same Plan path. It keeps changed
definitions, arbitrary front-matter values, body text, and staged or committed changes. Git determines which
working executable-bit changes affect the candidate. Any checked Plan rewrite preserves the working file's
permissions.

Acceptance scenarios:

- Given a canonical sealed Plan with only unstaged YAML formatting drift, publication restores the sealed bytes in
  the same execution checkout. If the seal is missing or the Plan path is replaced by a symlink, recovery leaves the
  files untouched and follows the usual validation path.
- Given a retained Plan with an edited YAML collection tag or mapping key, publication preserves the edit and requires
  validation even if both versions decode to the same JavaScript values.
- Given a staged or committed executable-bit change on the retained Plan, or an unstaged change that Git honors,
  publication preserves it and restarts validation, including while the Recorder is pending.
- Given a sealed native publication with Git configured to ignore working executable bits, a physical mode change alone
  leaves the candidate unchanged. If RunWield restores formatting-only drift, it keeps the Plan file's current permissions.
- Given a native Plan checkout on a filesystem that projects a fixed executable bit, an unchanged candidate resumes
  when Git is configured to ignore that working bit.
- Given an implemented Plan with review findings and committed and uncommitted repairs, when the user revises and
  approves it again, execution continues in the same worktree with the approved revision and all repairs intact.
- Given a restarted Session without cached execution details, approval finds the existing attempt in the registry
  instead of creating a replacement. The primary checkout's unrelated edits remain unchanged.
- Given an explicitly abandoned attempt, approval does not reactivate it or discard its preserved files.

**Requirement: RunWield repairs its own machinery automatically.**

Internal inconsistencies involving locks, settings, storage, lifecycle metadata, registries, or Plan synchronization are
RunWield's responsibility. It diagnoses, reconciles, repairs, and continues automatically without requiring the user to
inspect files, choose storage strategies, run internal repair commands, or understand bookkeeping. These repairs stay
out of the ordinary user experience. Detailed diagnostics remain available for deliberate support/developer inspection;
an explanatory error message alone does not satisfy recovery.

Automatic repair preserves user content, truthful validation, and real permissions. It must not guess that work was
published, overwrite user decisions, repeat uncertain external side effects, or destroy work to make internal state
consistent. A broken internal state never removes the obligation to retain and recover the workflow.

**Requirement: Settle implementation effects before accepting completion.**

Shared completion holds the Plan and attempt locks while it checks issued document evidence, restores a missing
execution Plan from its recorded baseline, and settles lifecycle, Git checkpoint, journal, and registry effects. A
recorded `implementation_finished` event alone does not prove that checkpoint settlement finished. Retry completes
remaining effects without repeating the lifecycle event. Carriers may require the issued Plan revision and body;
ordinary Session completion does not acquire that extra requirement. A missing Plan can be restored only when
the baseline proves the original Plan ID, or when the original attempt’s registry and baseline identify a legacy
ready Plan. An issued body can authorize a restored Plan with a different revision only while the document still
matches the exact restored bytes.

**Acceptance scenarios (current shared execution preparation and completion):**

- Given a home-store child without an explicit target branch, preparation resolves its current-branch target before
  reserving the execution input. The attempt retains the reviewed document references, so its generated checklist and
  publication accept that resolved target while still rejecting unreviewed document changes.
- Given remembered planned-work consent in a non-Git project and process loss after preparation, when preparation is
  retried against the same `in_progress` Plan, Core continues in the same files without repeating the execution-start
  lifecycle transition. It reconciles proven settled preparation journals before retry. The Attached carrier uses this
  same authority; its host journey is owned by
  [Connect isolated implementation](runwield-connect-prd.md#isolated-implementation).
- Given process loss after a first Git worktree is registered but before its Plan is materialized, retry reconciles the
  original source preparation evidence before document selection and continues the same attempt. It still requires the
  approved source revision and the existing worktree safety checks.
- Given process loss after `implementation_finished` but before the Git checkpoint or registry settlement, completion
  retry saves the worker changes, settles the journal and registry, and only then accepts implementation.
- Given an Engineer-deleted execution Plan and an unchanged issued body, a restore can continue completion when the
  original baseline proves the Plan and the reloaded document matches the exact restored revision. A legacy baseline
  missing its Plan ID requires the original attempt's registry and a ready Plan. A concurrent creation or metadata
  edit is preserved and cannot count as the restored revision.
- Given completion bound to an issued Plan and a body edit while completion waits for the Plan lock, Core rejects the
  stale completion without recording implementation. Baseline restoration and replay after complete Core settlement
  still work when the issued body is unchanged.

**Requirement: Ask only for an outcome-level decision or a genuine external prerequisite.**

When the user genuinely must act, explain what happened, what RunWield is protecting, the specific missing evidence or
external prerequisite, the action they can take, what Retry will continue, and what each choice means. Offer deliberate
abandonment with work preserved at the safest recoverable point. Commands are copy-ready with real values when an
external action actually requires a command; never substitute internal labels, hashes, or a generic "restore from
backup" instruction. Waiting for that action remains part of the open workflow. Do not make repetitive retry clicks the
normal way to repair RunWield-owned inconsistencies.

**Requirement: Universal Plan Deviation availability.**

Plan Engineer and Frontend Engineer always have `record_plan_deviation` during Plan execution, independent of
collaboration style or Execution Backend. Availability remains intact after Session restore, compaction, segment
handoff, and validation repair. The focused Validation Repair Engineer also has this capability. Tool availability does
not grant authority to write without an active execution Plan and checkout, or after execution pauses or stops.
Execution ownership is durable from the first execution turn, before any Pair checkpoint. The next writable turn
restores it automatically under the Session Writer Lock. An explicit clear, pause, or Stop survives restore and
compaction; missing cached state must not undo those decisions. A legacy Pair report can restore its checkpoint only
after its saved attempt and checkout match the live execution. Older records without a durable attempt ID must agree on
the recorded Plan ID and execution start or baseline. A replaced or abandoned attempt's report stays in Session history.

**Acceptance: Restore a legacy Pair checkpoint.** A saved report and decision with the matching recorded Plan ID,
checkout, and legacy baseline can restore the Pair prompt and final assent. If the same Plan name, checkout, and
baseline are reused without a recorded Plan ID, the saved report and decision stay in history.

**Requirement: Explicit Plan Deviation confirmation and durability.**

An effective Plan requirement changes only after dedicated user confirmation records the exact superseded requirement,
replacement requirement, and optional reason in the authoritative execution Plan. Confirmed entries survive reload and
supersede conflicting original text in execution, Semantic Review, and Work Records. Retrying a committed tool-call ID
returns the saved entry without another write or transcript approval replay. Ordinary feedback and direct Plan-file
edits are not confirmed deviations. Canceled, unsupported, blocked, or stale confirmation leaves the requirement
unchanged. A changed execution identity or Plan revision invalidates pending confirmation. Unsupported confirmation
preserves work and stops the turn without creating Pair checkpoint state in autonomous execution.
**Requirement: Missing execution documents stay contained.** When one Plan's execution document is missing, other
Plans' catalog reads and validation continue. Loading the affected Plan reports the exact missing path and keeps all
work, runtime state, and its Plan ID.

**Requirement: Plan action lookup confirms absence.** An action lookup reports a missing Plan only after checking its
applicable saved sources. Unavailable documents, missing package metadata, or a pending registry prevent confirming
absence. Recovery keeps known attempt IDs for the requested Plan, including attempts still in planning. Looking up
a Plan action leaves its files, refs, and runtime state unchanged.

**Requirement: Continuation evidence does not wait on unrelated remotes.** Catalog and Plan action evidence reads use
existing local Git snapshots and registered execution documents without fetching Epic branches. Remote refresh stays
with the selected Epic's workflow preparation; continuing an existing implementation does not refresh other Epics.

**Acceptance scenarios:**

- Given a reopened Plan whose retained document is unavailable, reading its action evidence keeps the registered
  attempt ID and reports recovery. Given a child saved only on a target branch, a pending registry keeps the child
  lookup unavailable until the registry can be read.
- Given saved package documents with missing metadata, the local lookup and the managed owner report unavailable
  evidence. Given a retained Sequence with an inaccessible child directory, a lookup cannot confirm its child is
  missing, and other saved Plans remain available to browse.
- Given an implemented Plan with committed and uncommitted repairs, revising and approving it again continues in the
  same worktree with all repairs.
- Given a restarted Session, approval finds the existing attempt; an explicitly abandoned attempt stays retired.
- Given a rewritten unpublished candidate, validation checks the current files, then creates new publication evidence;
  a restart during this recovery finishes the same reset.
- Given a reviewed candidate whose push failed, the source Plan stays reviewed and recovery proves the published Plan
  and Work Record before cleanup.
- Given a paused Validation Repair Engineer conversation, a reply after compaction continues the same Session and
  repair worktree.
- Given execution started from a fresh Session, an interrupted repair accepts the next message in that worktree,
  including after compaction or reload.
- Given a committed archived Plan with no active attempt, Doctor reports no publication problem; an archived Plan with
  an unfinished attempt receives the normal recovery check.
- Given two Plans and a missing execution document for one, the other Plan's reads and validation succeed, and loading
  the affected Plan names the missing path.
- Given an in-progress Plan and unrelated Epics with remote branches, choosing Continue and Proceed loads execution
  evidence without fetching those branches and preserves the selected Plan's worktree authority.

### Semantic review and repair

**Scope and maturity:** Current baseline. The Code Review offer and cancellation rules are in the
[Code Review gate](#code-review-gate).

**Requirement: Resolve concrete findings through independent review.** AI review evaluates the change against the
approved Plan and finds concrete correctness, regression, and security defects. It inspects the actual change, covers
the material requirements, and reports every supported blocker. Reasonable interpretations of ambiguous requirements
pass with an advisory. Maintainability and style observations stay advisory.

Review also judges whether the change's tests would catch a plausible wrong implementation: whether assertions pin
behavior, whether the named boundaries are exercised, and whether a fake bypasses the product-owned code path. A
finding names the concrete wrong implementation that would still pass. Mechanical validation proves that tests ran. A
repair that weakens a test to resolve a finding is a repair-introduced regression.

**Requirement: Keep Reviewer active when AI review pauses.** In a live Session, an interrupted AI review keeps Reviewer
as the active Agent. The next message resumes the review and supplies any new direction. Reviewer accepts steering
while it runs. It keeps prior context and diff reads only for the same candidate and review round. An accepted
review decision returns control to the validation workflow.

**Requirement: Review one proposed branch patch.** For Git execution, review sees the branch's proposed change relative
to its recorded target branch: committed, staged, unstaged, and untracked work, with target-only changes excluded. The
same patch supplies AI review, repair context, and Code Review, including after reload. Before-file text uses the same
comparison base. Review follows the publication target's selected remote, not a stale local branch; local-only delivery
uses the local target. A recorded remote target cannot silently become a local comparison if its remote is unavailable.
A missing target, missing execution commit, or unrelated history is a recoverable comparison failure.
Review patches use one fixed format, independent of user Git settings for prefixes, colors, external diff programs, and relative paths.

**Requirement: Read the change before deciding.** The Reviewer receives the approved Plan. Rounds one and two read the
complete diff of every changed file; round two also verifies earlier findings. Round three onward reads the complete
repair diff and assesses every open issue. An approval or rejection with unread parts returns those parts and the
instructions to read them, in the same review. A non-empty patch with no readable file headers stops the review with a
clear reason before a Reviewer runs; it does not count as an empty change and cannot receive approval. Reading new
required diff bytes does not spend the repeated protocol-error allowance; the cumulative model-turn limit still applies.
For a paused validation checkpoint, `continue`, `resume`, or `retry` resumes validation before calling Engineer. In a
live Session, an unchanged candidate keeps its Reviewer conversation and read receipts in the same validation generation
and round. A changed candidate starts a fresh review context. An unfinished Engineer repair remains with Engineer.

**Requirement: Distinguish repair claims from confirmed fixes.** Issue states are `new`, `fix claimed`,
`fix confirmed`, and `fix rejected`. Each finding keeps its identity across rounds, with open and resolved items
visible. Repair completion claims a fix for each supplied issue; independent review confirms or rejects each claim
with a reason. Only confirmed fixes close issues. States and reasons survive recovery. Metrics separate first-round
findings, defects missed earlier, repair-introduced defects, and issues still open.

**Requirement: Focused repair.** Semantic and Code Review repairs run with focused, fresh context in the same Session
and Plan workflow, including for Frontend Engineer work. Feedback, annotations, images, and prior Code Review
conversation reach the Agent; unclear references lead to a clarification question. A Git-backed Code Review conversation
turn can end with a plain-text reply without a repair completion signal. It records no repair-start evidence. The
[Code Review gate](#code-review-gate) uses patch identity to distinguish a reply from a repair and requires a confirmed
[Plan Deviation](#plan-deviations) for scope changes; non-Git in-place turns always use repair.

**Requirement: Hand the decision to the user after automatic rounds.** After three automatic rounds and their repairs
and checks, users choose another verification round or Code Review. In Git-backed Code Review, only a conversation
turn that changes the reviewed patch returns to checks; a reply-only turn keeps the decision, evidence, status, and CI
results. After an owner-requested repair, CI runs and Code Review reopens in the same conversation without another AI
review. Non-conversation feedback and non-Git in-place turns retain repair and checks. User rounds have no automatic
limit. Users can nudge a stalled Reviewer or repair Agent in its existing conversation. Every pause explains what
continuing will do. The round limit bounds automatic effort; the workflow continues under
[Workflow completion](#workflow-completion-and-automatic-recovery).

**Requirement: Useful advisories.** Final nonblocking advisories go with the delivered Plan as labeled
post-validation context, once. Review quality is judged by useful convergence and escaped defects.

**Acceptance scenarios:**

- Given a missing Plan requirement, the finding stays visible through repair until the Reviewer confirms the fix.
- Given user Git settings that change diff prefixes, colors, external diff output, or relative paths, review lists every
  changed file with its repository path and requires reading it.
- Given a non-empty review patch with no readable file headers, the review round stops with a clear reason and no
  Reviewer approval is recorded.
- Given an unread diff chunk, a verdict attempt returns its path and read command; the review continues and completes
  after every required chunk is read.
- Given a Reviewer that reads new required diff chunks between plain-text replies, review continues past the protocol
  correction limit without accepting a verdict before coverage is complete.
- Given a provider disconnect or Stop during AI review, the live Session still shows Reviewer. `continue` or a new
  instruction resumes review with prior context and diff reads. Steering during the resumed turn reaches Reviewer.
  A changed candidate does not reuse earlier diff reads.
- Given a round-one rejection, round two checks the whole implementation and earlier findings; later rounds check open
  issues and repair regressions, including in a fresh process.
- Given an incomplete fix, review records `fix rejected` with a reason under the same issue; a later confirmed fix
  closes it.
- Given a finding about unchanged target content, repair reports it as already satisfied with evidence, and review can
  confirm it.
- Given a test that would pass with a plausible wrong implementation, review reports a blocking finding that names it;
  weak but honest assertions stay advisory.
- Given target work imported after execution started, the patch shows only the branch's own changes.
- Given a retained worktree and a local target behind the selected remote target, all review surfaces exclude work already
  delivered to that remote and retain every committed and uncommitted proposal. Before-file text matches that patch.
- Given a missing required remote target, a missing target branch, or unrelated histories, review stops with a recoverable
  comparison failure instead of substituting a stale local branch.
- Given a delivery target edit while Attached Semantic Review is pending, the old inspection and report are rejected
  when their evidence is stale. Restarting review offers the current target's patch, and reading and approving that patch
  advances to Code Review.
- After the automatic rounds, when the user chooses Code Review and Engineer completes a requested patch change,
  checks run and the same Code Review conversation reopens; automatic AI review does not resume.
- Given a Git-backed Code Review question, a plain-text answer with no patch change reopens review without repair
  evidence or another CI run, as specified by the [Code Review gate](#code-review-gate).
- Given an edit that stops on a blocker, the prior approval is invalidated and the repair stays pending with its blocker;
  review does not reopen over unfinished work.

**Requirement: Suggest code by editing the diff.**

The Reviewer receives the actual approved Plan content. Rounds one and two must read the complete diff for every changed
file. Round three onward must read the complete repair diff and assess every open issue; those rounds do not rediscover
unrelated defects in the original change. Both approving and rejecting require complete coverage of the relevant diff.
An incomplete decision returns the unread file chunks and instructions for reading them, in the same review context.
Listing files, rereading one chunk, or reading the wrong diff scope cannot satisfy coverage. Coverage proves that the
code was supplied to the Reviewer, not that the judgment is correct.

**Acceptance: Edits during Semantic Review.** Approval records the candidate supplied to the Reviewer. An edit
made while the Reviewer is still working requires revalidation before Code Review or publication.
If the checkout changes after the final review check, publication verifies the new Git checkpoint against the approved
candidate before it can use that checkpoint.
If the same worktree checkpoint later records only RunWield's own Git ignore update, the saved review remains valid
when its original tree and the exact update can be verified.

**Acceptance: Retry an interrupted Git checkpoint.** If a Git hook rejects a reviewed candidate, its pending receipt
keeps its original target. After repairing and reviewing changed files, the owner can record a separate candidate
in the same validation run. A checked retry of an older pending receipt retains its original target and verifies the
committed files against the accepted review, including after a Git hook changes the files. If the hook commits changed
files, the original receipt stays rejected. The owner can review those files as a separate candidate in the same
validation run, and later recovery leaves the rejected receipt intact.

**Requirement: Bind saved human approval to the current candidate.**

Attached Code Review uses the shared page and the project's `codeReview` mode (`none`, `ask`, or `always`). Core saves
its pending wait with the candidate diff hash. Approval must match the current hash; changed code cannot use stale
approval. In Core and Attached, a saved reviewed candidate that changes before approval returns to Mechanical
Validation, configured CI, and Semantic Review before a new Code Review. Revalidation compares the patch against the
Plan's current delivery target, as Semantic Review and Code Review do. Changing the target triggers revalidation when
it changes the patch. An edited branch uses its own configured remote or explicit local target. A saved remote ref
prevents silent fallback to a local checkout when the Plan still targets that branch. Plan-only edits such as a new
title preserve review. Before a publication reservation exists, the saved checkpoint can identify the candidate only when its Plan and attempt match an attached execution checkout in the
admitted repository. If RunWield cannot verify that checkout, it keeps Code Review closed. Publication requires its own
reservation. Older checkpoints without candidate identity keep their existing continuation behavior until the next
Semantic Review. Submitted Feedback becomes a `human_feedback` repair action for a fresh host worker. Core reruns
configured re-verification before a new human review round. The host owns repair reasoning, not review gates.

**Acceptance scenarios: Saved Attached Code Review.**

- **Revision-safe conversation:** Given an open Code Review that receives a newer saved diff, the page sends the
  displayed revision with the next conversation turn or decision. The same token URL stays usable; stale tabs remain
  rejected.
- **Diff-bound approval:** Given a saved human review and a changed candidate, Core rejects the old approval and does
  not publish. A fresh process restores the pending review without inventing a decision.
- **Changed candidate re-verification:** Given a reviewed candidate that changes before approval, the next validation
  run reruns Mechanical Validation, configured CI, and Semantic Review before presenting a new Code Review, in Core
  and Attached. A checkpoint whose attempt cannot be verified keeps Code Review paused.
- **Feedback re-verification:** Given submitted human Feedback, a fresh host worker repairs it. Core reruns configured
  re-verification, then presents the repaired diff in a new Code Review round before publication.

**Requirement: Distinguish repair claims from confirmed fixes.**

Issue states are `new`, `fix claimed`, `fix confirmed`, and `fix rejected`. Accepted repair completion claims a fix for
each supplied open issue. Independent review confirms or rejects each claim; rejection retains the issue identity and
explains what is still wrong. Only confirmed fixes close issues. These states and rejection reasons survive recovery.
Metrics separately distinguish first-round findings, defects missed in the original change, repair-introduced defects,
and existing issues still open. Origin is Reviewer attribution for diagnosis, not a new issue state or proof of cause.

Semantic and human-feedback repairs receive focused, fresh context in the same user-visible Session and Plan workflow.
Human feedback, annotations, and images must survive the handoff. Unclear references require clarification, not guesses.
Repair is about correctness; it does not introduce Pair design checkpoints.

After three automatic rounds and their repair/checks, users choose another verification round or Human Code Review.
Choosing human review transfers the decision to the user: feedback triggers repair and CI, then returns to human review.
No automatic round limit ends a human-driven review. A stalled Reviewer or repair Agent can be nudged in its existing
conversation with progress preserved; every pause explains what continuing will do.

When Code Review is offered, users can open it, skip it, or close the prompt to come back later. Closing keeps the
review pending and preserves the Plan and its implementation without publishing. Loading the Plan again with `load-plan`
and continuing validation offers the same choice again. If the reviewed code changed, validation runs again first.

Canceling an open Code Review, including Escape in the terminal, leaves approval pending. Cancellation status text and
unsubmitted draft fields never become revision feedback, approval, or counted review/revision receipts. The UI clearly
states that review is pending and offers Retry or Plan resume; reopening presents a current working review link.
Previously completed checks and the implementation remain available. Explicitly submitted feedback still starts repair
and records the corresponding review decision and revision, followed by checks and another Code Review.

The round limit bounds automatic review effort, not workflow life. The user can continue toward publication or
deliberately abandon; an exhausted or stalled review cannot become an automatic terminal outcome. Internal dispatch,
lock, and bookkeeping failures use [automatic workflow recovery](#execution-validation-and-recovery), not another review
decision for the user.

Final nonblocking advisories may accompany the delivered Plan as clearly labeled post-validation context, never new
approved requirements or a full review diary. Revalidation must not duplicate them. Review quality is judged by useful
convergence without more escaped defects, not approval rate alone.
Code Review settings provide an experimental **Edit code to suggest** switch, off by default. There is no announcement
or first-run prompt. When enabled, Edit is available in the all-files diff on both standalone and Workspace review
pages, one file at a time, but not in Guided Review. Finished edits become suggestion annotations in the feedback. The
browser never writes project files. The before text comes from the shared proposed-branch comparison; Workspace reads
the execution worktree, not the primary checkout.

**Acceptance scenarios:**

- Given the switch is off, opening Code Review shows no Edit control or announcement dialog.
- Given the switch is on, editing a modified or added file and clicking Suggest creates an annotation per changed
  region. Feedback includes the suggested code and the project files remain unchanged.
- Given a comment made on selected text during editing, discarding the edit keeps the comment and restores the diff.
- Given a Workspace review whose worktree differs from the primary checkout, the editor shows the worktree text.
- Given Guided Review, its diffs have no Edit control. Plan Review settings do not show the switch.
- Given an unavailable review comparison, the diff still renders and Edit shows its unavailable reason.

### Standalone code review

**Scope and maturity:** Current local CLI behavior. Standalone Code Review works without a Plan and leaves Plan
lifecycle and Delivery Evidence as they are. The validation gate is owned by
[Execution, validation, and recovery](#execution-validation-and-recovery).

**Requirement: Review three local sources.**

- `wld review` compares HEAD with staged, unstaged, and untracked changes.
- `wld review <branch>` compares a local branch with its merge base against the current checkout.
- `wld review <PR or MR URL>` compares the fetched head with the merge base of its target branch. The URL must match a
  remote of the current checkout. A missing or signed-out Forge CLI produces the `gh auth login` or `glab auth login`
  command.

**Requirement: Discuss and edit without a Plan.** The Code Review page provides Guided Review and chat with Engineer.
One saved Engineer Session serves the review and can be resumed. Branch and PR reviews create or reuse a review
worktree at the first Engineer request; uncommitted review uses the current checkout. Users direct Engineer commits and
pushes.

**Requirement: Refresh the selected Git source.** Reload reads the latest local patch from the current checkout,
selected branch, or existing review worktree, according to the review source. A PR or MR without a review worktree
continues to show the fetched head until Forge refresh updates it. The review checks the displayed patch before
accepting a decision and leaves the review open if the patch changed or became unavailable.

**Requirement: Source-specific actions.**

- **PR or MR review:** Post comments submits a neutral review; Approve submits annotations and approval. Global notes
  become the review body; file and line comments keep their scope and side. A partial GitLab submission reports the
  failed comments and leaves the submitted ones as they are. Posting is available while local edits
  match the PR head. When the remote head moves, the review refreshes, clears old annotations, and marks Guided Review
  prose stale. A clean review worktree fast-forwards to the new head; local work and rewritten history are kept with a
  recovery reason.
- **Branch review:** Engineer feedback.
- **Uncommitted review:** Approve & Commit. Operator follows the bundled commit rules, commits, and pushes, setting
  `origin HEAD` as upstream when needed. RunWield confirms a clean tree, a new HEAD, and upstream equality. A failed
  push keeps the commit; a retry publishes it without another commit. Detached HEAD disables the action.

**Requirement: Draft annotations with AI review.** Standalone Code Review offers a manual **Run AI Review** control
beside Guided Review. It discloses the additional LLM call, supports cancellation, and shows elapsed time, model,
usage, and cost when available. It runs the bundled `review` skill (including project overrides), not Semantic Review,
with sequential Standards, Spec, and Tests passes. It finds the spec without asking; without a spec, it grades no
invented requirements. Findings become ordinary editable, deletable annotations labeled **AI review**, with their axis
and blocking or advisory severity in the text. Line annotations must fit a diff hunk on the cited side; other findings
fall back to file or general annotations and retain their cited location. Completion shows per-axis counts and the spec
source, or reports no issues. Reruns replace only unedited AI annotations. Results from an older patch add nothing.
Validation-time Code Review does not offer this control.

**Requirement: Protect review work.** Closing the review publishes nothing. On completion, cancellation, or
interruption, RunWield closes its Sessions and removes only its own clean worktrees whose HEAD equals upstream. Dirty
or unpushed work stays, and RunWield reports its path and branch. Engineer starts after checkout setup completes. The
terminal prints the review link, progress, result, cleanup outcome, and Engineer Session ID.

**Acceptance scenarios:**

- Given staged, unstaged, and untracked edits, `wld review` shows all three. Guided Review starts only when the
  owner clicks its toolbar button, not when review opens or the diff refreshes, regardless of diff size.
- Given an edit after `wld review` opens, a reload shows the edit and approval from an earlier tab is rejected.
- Given a local branch, review opens without a worktree; an Engineer request creates one and the next diff includes its
  edits.
- Given a PR in a matching remote, Post comments and Approve reach the Forge; a foreign repository is rejected.
  In a checkout or linked worktree, a repository mismatch prints a concise error and exits with code 1, without a
  stack trace or runtime-crash recovery advice.
- Given a moved remote head, posting refreshes the review and marks Guided Review stale; local edits and commits stay
  protected.
- Given failed checkout setup, an unchanged unused worktree is removed and the next Engineer request retries; changes
  made during the failed setup stay protected.
- Given a review worktree created after the page opened, later Guided Review jobs use that worktree.
- Given uncommitted work, Approve & Commit succeeds after the commit and upstream checks pass; a push retry completes
  approval with the existing commit.
- Given review exit, clean created checkouts at upstream are removed, and dirty, unpushed, reused, and primary
  checkouts remain.
- Given an AI finding on a changed line, its annotation keeps the file, line range, and old or new side. A cited line
  outside the hunks becomes a file annotation; an unchanged file becomes a general annotation with the cited location.
- Given generated annotations, the owner can edit or delete them. Post comments and Approve keep their text, position,
  and side; Send to Engineer includes the remaining annotation text, including axis and severity.
- Given a rerun, owner annotations and edited AI annotations remain; unedited AI annotations are replaced.
- Given a patch change during a run, completion reports an older diff and adds no annotations.
- Given no discoverable spec, AI review reports no spec and makes no Spec findings against invented requirements.
- Given a compiled review command and a different `wld` installation on PATH, AI review and Guided Review use the
  running executable, not the other installation. Explicit provider command overrides remain available.
- Given malformed output or provider failure, the job reports an error and the owner can rerun it.
- Given validation-time Code Review, Run AI Review is absent; existing validation and Guided Review remain available.

### Frontend engineering and pair execution

**Scope and maturity:** Current baseline across TUI, Workspace, and ACP.

**Requirement: Let the user steer visible increments.** Frontend Engineer owns work whose main outcome is visual or
interactive, including supporting backend changes in the same slice. Users can configure its model separately. Planner
sets outcomes, behavior, key states, accessibility, responsive expectations, and design references, and leaves visual
treatment open when user taste is part of the work.

Pairing is optional. The Plan's recommendation and the host's capability select Pair or autonomous work;
noninteractive hosts work autonomously. In Pair mode, the execution Agent implements a coherent observable increment,
reports it in the normal conversation, and ends the turn. The user can ask questions while implementation stays
paused, request a revision, continue,
switch to autonomous work, or stop with work preserved, through the normal composer. Iteration keeps the same
workflow, execution Agent, worktree, tools, attempt, and conversation. A checkpoint does not switch Plan Engineer to
the Quick Fix Engineer.

**Requirement: Readable checkpoint reports.** Reports use Markdown with bold section titles and blank lines between
sections, with evidence, diagnostics, and proposed next increments in separate sections. The TUI shows reports
rendered and expanded.

**Requirement: Only a later user turn resolves a checkpoint.** A typed checkpoint resolution based on a later genuine
user turn resumes implementation or authorizes completion. Final approval uses the same report-and-reply flow. Reload
and compaction keep the active checkpoint. Material scope changes return to planning; ordinary refinements continue.

**Requirement: Validation stays in force.** Both styles verify in a real browser when one is available and follow the
project's existing tests. A new browser test framework needs an explicit Plan decision. Workflow Validation runs after
Pair feedback as usual. Passive metrics measure revision cycles, completion, and checkpoint fatigue without screenshots
or feedback text.

**Acceptance scenarios:**

- Given Pair on TUI, Workspace, or ACP, when an increment is ready, its report ends the turn and the conversation
  accepts questions, revisions, continuation, autonomous switching, or Stop.
- Given a report with evidence, diagnostics, and a next increment, the TUI shows it rendered and expanded.
- Given a Plan Engineer checkpoint, Plan Engineer stays active while waiting for feedback and after continuation.
- Given an open checkpoint, only a later accepted user turn resolves it.
- Given a final increment, Workflow Validation starts after the user accepts it and the Agent submits completion again.
- Given a stopped Pair execution, work and workflow state stay available for a later resume.
- Given a noninteractive host, the same Plan runs autonomously and validates normally.

### Theme selection

**Scope and maturity:** Current baseline.

**Requirement: Preview safely and keep the confirmed theme.** Users install or remove themes from npm, Git, or local
packages, preview them live in `/theme`, and confirm a choice that persists across Sessions. Previewing keeps the saved
choice. The built-in `catppuccin-mocha` theme takes over when a selected theme is missing or invalid. Installing a
theme activates only its theme content. See the [theme reference](../user-documentation/themes.md).

**Acceptance scenarios:**

- When the user previews a theme and cancels, the saved theme stays unchanged; confirming persists the choice for later
  Sessions.
- When a saved theme becomes invalid, the built-in fallback remains usable without activating unrelated executable
  extensions.
- Given a newly installed package with compatible extensions, when the consent prompt opens, the saved registration
  already has `extensions: []`. Refusal, EOF, a prompt error, or an interrupted install keeps executable code disabled
  while themes and prompts remain available.
- Given acceptance of that prompt, the saved filter enables exactly the compatible candidates before success is
  reported, and a later Session loads them. A failed settings save reports failure instead of enabled code.
- Given an existing registration, reinstalling through an equivalent relative or absolute path preserves its enabled,
  disabled, and filtered choices, unrelated packages, and other settings without another code-extension prompt.

<a id="61-current"></a>
<a id="62-future--open"></a>

### Project context and initialization

**Local storage admission:** Project-level storage authority is independent of selecting a Plan. Local CLI/TUI, Workspace, Connect and ACP reconstruct the same owner at their request boundaries, including empty Projects. Manual SSH uses the account running `wld`. Passive reads never register, repair or import. Settings and user overrides remain in the checkout; personal Plans and runtime state do not.

**Scope and maturity:** Current baseline; compressed Project Brief and further code-intelligence improvements are target
scope. Managed remote workflows keep Git-effect Project Runtime State under the remote account home and personal
Project state and Session records on the laptop. See
[Remote connection](#remote-connection) for location handling, the qualified matrix, and remote workflow placement.
Connection alone does not initialize a project or create a saved Session.

**Requirement: Confirm home and system folder use.**

Before local project CLI dispatch or direct TUI startup, RunWield warns “System or home folder detected. Continue?” with
the selected path and Continue/Quit choices. Quit is the default; cancellation stops before project work or Session
creation. The policy matches the current account home, filesystem roots, and a fixed cross-platform system-directory
list by exact normalized or canonical equality. Symlink aliases match; ordinary descendants and similarly named folders
do not. Consent applies only to the same inspected directory in this invocation, not a persistent trusted-folder
setting.

Noninteractive project commands refuse with nonzero status and stderr guidance unless a leading
`--allow-system-directory` flag acknowledges the directory. This flag does not consume piped request input, change
`--continue`, or bypass Init's file consent. Help, version, global commands, Workspace services, ACP, MCP, and remote
connections retain their existing behavior. This warning is consent, not a security sandbox or universal unsafe-path
detector.

**Requirement: Stable Core Project identity.** Deliberate Project entry assigns one cryptographically random UUIDv4 as the stable Project ID. Workspace registration, Plans, Sessions and default Memory collections use this ID, including before the first Plan exists.
Linked worktrees and subdirectory entry share that ID and one repository binding; each checkout has its own binding.
Moves and remote edits retain identity. The Git common directory's own configuration is authoritative, excluding
included, global, command-injected, and per-worktree identity values. For Sessions, ordinary and manual-SSH launches
keep a versioned identity and verified storage-locator record in the execution account's
`~/.wld/projects/<projectId>/project.wld.json`. Core entry needs no Workspace database. Workspace registration returns
this same ID. Previous Workspace registration URLs may expire.

A non-Git Project uses `.wld-project.json`. After Git initialization, entry verifies the same identity in Git before
removing the valid marker. Conflicting, malformed, user-owned, and symlink evidence is preserved and reported. Settings
and overrides remain unchanged. Identity admission never stages an identity file in Git.

A fresh clone's remote only suggests known Projects. The user selects one Project or creates a separate Project;
acceptance and decline are remembered on that repository. Cancellation saves no answer. Unavailable interaction returns
a pending choice, and changed candidate evidence requires a fresh choice. Passive lookup never creates identity, home
records, or locks. Directory consent alone does not admit identity or prepare runtime state. An empty TUI defers
admission until submitted work; a supplied startup request or continuation admits identity while runtime preparation
stays with its existing action owner. Interrupted entry retains committed Git identity and repairs missing home metadata
on retry.

**Requirement: Explicit owner context.** Ordinary `wld`, including manual SSH, uses the execution account for Session
storage and Session bindings. An explicit personal Plan Store mount in a manual shell selects the laptop account's
Project catalog, Plans, and Work Records. The execution account binds its Session storage to the checkout's committed
Project ID. Verified managed-remote activation retains the remote execution account home and uses the initiating
laptop's registered owner.

**Stable identity acceptance scenarios:**

- Given a Project entered from a new process, linked checkout, subdirectory, or moved folder, it retains its Project ID;
  linked checkouts share the repository binding and have distinct checkout bindings.
- Given a fresh or matching clone, CLI Plan listing, body reads, archive listing, and Doctor `--check` preserve
  Project identity, Git configuration, runtime evidence, and ignore rules without asking for a clone-link choice.
  Doctor repair and submitted work admit identity and can present the remembered clone-link choice.
- Given simultaneous first entry, both processes converge on the same committed identity. Missing home metadata is
  repaired without replacing the Git ID; corrupt evidence remains visible and unchanged.
- Given a matching fresh clone, no identity is selected until the user chooses. Linking shares Project identity and verified Session/Connect history lookup;
  declining creates a separate Project. Execution attempts and Workspace registration remain separate. Reopening either clone does not ask again.
- Given two pending prompts for one clone, if one commits a Project before the other submits a conflicting choice,
  the later choice reports the conflict and preserves the committed identity. Repeating the winning choice reuses it.
- Given a non-Git folder that is moved and initialized with Git, entry preserves its ID and settings and removes only
  its valid identity marker. Conflicting or malformed evidence is preserved.
- Given a non-Git Project whose marker was committed before a linked worktree was created, entry from either checkout
  preserves the Project and repository IDs. Entry from the linked checkout writes the primary checkout binding to Git
  before assigning the linked checkout its own binding, so the primary binding survives a branch change. Entry removes
  verified marker copies from the working trees without staging the deletions. If the primary branch stopped carrying
  the marker before first entry, a committed copy in a linked worktree can recover the same IDs when all three match
  the primary checkout's binding in the current owner's registry. Git's CRLF checkout conversion preserves that proof.
- Given Git worktrees with the same checkout ID, passive inspection and deliberate entry report the conflict from
  either checkout and preserve their identity evidence and registered storage.
- Given a manual SSH checkout with an explicit personal Plan Store mount, interactive entry offers matching Projects
  from the mounted catalog. Plans and Work Records use the selected Project there. Moving the checkout keeps its
  remote account's saved Sessions available, and a replacement checkout at the old path cannot inherit them.
- Given an explicit managed launch owner, ownership remains that owner after disconnection.
- Given a managed remote Session with a saved binding, passive Session reads use that binding and skip the remote
  execution account's local Project registry.

Plans and execution runtime use their responsible account’s home Project tree. Managed remote launches retain
personal Plan authority on the laptop and Git execution authority on the remote account. Adopted original attempts
continue through verified bindings to their actual execution directories. Session and Connect continuity retain
verified bindings to their original stores.

**Requirement: Keep project knowledge correctly scoped.** Keep the remote project locator separate from execution cwd.

Laptop history identifies a remote project by exact host identity plus its canonical remote project root. Host identity
uses the effective hostname, user, and port from OpenSSH configuration and the verified host key fingerprint. The typed
SSH alias is a display label, not identity. Aliases with all the same values reuse identity. A partly matching identity
asks once before the TUI opens: with the same root and user, either the non-null fingerprint matches but the hostname or
port changed, or the hostname and port match but the fingerprint changed. The question lists each matching saved project.
A key change shows both fingerprints and states that OpenSSH accepted the new key. Yes reuses the selected saved
project's identity, history, and Memory key. No keeps a distinct target. Both answers are saved. Cancellation or invalid
input stops startup without saving an answer. A different user, root, or address together with a different key never
asks and never reuses history. If OpenSSH reports a host certificate but no stable host key fingerprint, the fingerprint
is `null`; exact matching then uses hostname, user, port, and that `null` value. Two `null` fingerprints do not prove a
shared key. A change between `null` and a known fingerprint at the same address requires confirmation. OpenSSH host
verification still applies. A failed SSH handshake cannot establish identity; its diagnostic remains visible even if
SSH closes the resolver request pipe before reading it.

The root is remote `primaryRoot`, then `gitRoot`, then `cwd` when the preceding value is absent. A worktree shares its
primary checkout's project identity; each Session stores execution cwd separately. Neither temporary personal mount
paths nor laptop paths identify the project. Local history surfaces do not treat a remote root as a laptop directory.
Records without a remote locator remain local. Remote Memory binding is separate from Session identity and follows
[project knowledge](#project-context-and-initialization). A confirmed host uses the saved project's Memory key and any
existing collection binding.

**Remote project locator acceptance scenarios:**

- Given two remote hosts with same-named folders, their Session project identities remain distinct. Two aliases with
  the same effective hostname, user, port, fingerprint, and project root reuse history without a question.
- Given a saved DNS target and an IP target with the same user, root, and host key, Yes reuses the saved project's
  Sessions and Memory collection. A later IP connection does not ask again.
- Given a changed key at the same hostname and port, the question shows both fingerprints. No keeps history separate,
  and a later connection with that identity does not ask again.
- Given a different user or root, no confirmation appears and history stays separate, even with a matching host key.
- Given a host-verification failure before SSH reads the resolver request, startup rejects with the SSH diagnostic,
  not a request-pipe error, and establishes no host identity.
- Given a remote worktree, its history belongs to the primary checkout's project while tools use its own execution cwd.
- Given a certificate connection without a reported stable fingerprint, an exact hostname, user, port, and `null`
  fingerprint match reuses its host identity. A different hostname cannot match on `null` fingerprints alone; a change
  between `null` and a known fingerprint at the same address asks for confirmation.

- Given an exact home or listed system directory, when project startup begins, no project work starts before Continue.
  Quit, Escape, Ctrl-C, and cancellation stop startup. A later process asks again.
- Given Continue, automatic Init, Tutorial, and empty-folder starter offers are absent and their stored markers are
  unchanged. Explicit Init and Onboard remain available with their normal consent.
- Given an ordinary descendant such as `~/projects/app`, `/opt/app`, or `/tmp/app`, startup keeps its normal offers.
- Given piped `guided-review` input at home, startup refuses before reading it unless the leading acknowledgement is
  supplied.

**Requirement: Preserve useful project facts and retrieve relevant context.**

- **Mnemoteca:** project/global persistent memory for preferences, project facts, and critical context. The Memory tool,
  core injection, and local `/sleep` share one collection resolver. Git worktrees and subfolders use the main checkout’s
  collection; existing main-checkout names stay unchanged.
- **Init:** `wld init` / `/init` explores the project, confirms verification setup, writes context, stores memories, and
  records initialization. It does not search for fake test seams or require a test-seam risk report; that audit is an
  explicit bundled `/test-seams` Prompt Template invocation.
- **Sleep:** `wld sleep` / `/sleep` runs local memory and context cleanup prompts. Remote `/sleep` is deferred and
  reports that it is not available without a backup, Agent switch, or Memory operation.
- **Cymbal:** external semantic/structural code intelligence for search, symbol lookup, impact analysis, tracing, and
  related code queries.
  [Native capability ownership](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-native-capabilities.md)
- **Snip:** optional, fail-open filtering of command output into compact diagnostics. RunWield wraps only an eligible
  leading plain command, preserving shell syntax, exit status, and output destinations under the Snip filtering contract.
  Unsupported constructs, live expansions, and stderr redirections pass through unchanged.
- **Project context:** `docs/domain-language.md`, memories, settings, and Plan files provide durable project knowledge.

**Requirement: Read and update the same local memories.** Remote recall, store, delete, and core injection
use the authenticated laptop service. Writes are acknowledged after Mnemoteca completes; retries keep one request id.
Only the bound collection and global scope are available. Personal Memory requires no server-side Mnemoteca binary. The
remote key is the lower-case resolved SSH hostname, user, port, and primary project root, without the host key. A
confirmed host uses the saved project's collection binding. The default collection is the admitted Project ID.
The laptop independently verifies it before serving remote Memory. With no saved binding, an exact folder-name match to a local Session project asks whether it
is the same project. Yes shares the local resolver’s collection; No keeps the normal remote
collection. Several matches are listed separately. Either answer is saved before opening the TUI, and reconnect does not
ask again. A Memory collection without a local Session project never triggers a question. Shared Memory does not merge
Sessions. Each host maintains a derived Work Record search index under its own Project runtime. Search must include changes to canonical records made through the mounted store by another host, including when its index was already populated. [Work Record retrieval](#work-records) For managed SSH, a successful personal
save means the laptop has stored the change.

**Remote Memory acceptance scenarios:**

- A same-project Yes answer makes a local memory available remotely and a remote store available locally before
  disconnect.
- A No answer or no local namesake creates a separate collection. Reconnect reuses the saved binding. Without a local
  namesake, no question appears.
- A repeated write request adds one memory. A request for another project’s collection is refused.
- Given global and selected project memories, remote recall returns the correct scopes. A successful store or delete
  is visible locally before disconnect.
- Given unrelated same-named remote folders, their project memories remain distinct unless the user selects shared
  project memories.
- A core memory stored from the main checkout appears in a worktree prompt. Remote `/sleep` starts no backup, Agent
  switch, or Memory operation.

**Requirement: Discover and retain both project commands during Init.** Init discovers repository-supported verification
and fresh-worktree setup candidates, asks the user to confirm each (including no setup required), and saves them in
`.wld/settings.json` through one tool that accepts either command or both. Omitted commands remain unchanged. Discovery
must not run installers. Init cannot claim completion until both choices are saved. Explicit `/init` may run again for
an older initialized project whose setup command is missing.

**Requirement: Init asks before it writes project files.** Before Init starts its Agent or writes files, it asks
permission and lists `.wld/settings.json` (project settings, Verification Command, and worktree setup command),
`docs/domain-language.md`
(project glossary), and `.gitignore` (managed runtime ignore rules), and discloses internal state, indexing, and
project memories. This applies to CLI Init, `/init`, startup, and Tutorial entry. Init runs on surfaces that can show
this confirmation; elsewhere it stops and explains. Accepting continues. Declining or
canceling stops Init with its files as they were and tells the user to run `/init` later.

**Requirement: Keep memory current and subordinate to project authority.** Agent memory keeps current durable
decisions, preferences, constraints, rationale, and reusable lessons. Agents store a durable lesson when one exists and
keep routine bookkeeping such as release dates, commit hashes, PR inventories, test counts, and completion receipts out
of memory. Historical detail stays when it explains a current decision. Proposed work stays labeled as proposed.

Core Memories are strong guidance; other Memories are useful, non-authoritative context. Neither overrides the user,
current project documentation, the applicable Plan, or code as evidence of implemented behavior. The user decides
intent, docs and Plans define requirements and scope, and code shows what is implemented. Agents resolve memory
conflicts against those authorities and treat current implementation as context for requested changes, not a veto.

Sleep applies the same policy: it corrects outdated guidance, removes routine bookkeeping, and keeps useful decisions
and lessons, stating the current rule directly. Cleanup keeps a backup and deletion manifest, verifies replacements
before it removes source memories, and leaves unrelated memories unchanged.

**Requirement: Glossaries follow the project.** A project can keep one glossary for several contexts or a map of
separate glossaries. Agents discover model boundaries from behavior, terminology, and ownership.

**Requirement: Efficient, accurate code tools.** Failed edits report the underlying error, and Agents retrieve the
source they need. Agents can request up to five known source or outline reads at once; results keep request order and
each reports its own success, failure, and truncation within a shared response limit. Agents request narrower reads
for truncated content. Failed code queries report failure; a successful empty query reports success.

**Acceptance scenarios:**

- Given an existing project, when Init completes, the glossary and saved facts provide terminology and context for
  later work.
- Given a fresh project, Init lists the three files and their purposes before it writes or starts a model turn.
  Declining leaves the files as they were and suggests `/init`.
- Given a routine release or successful test run, the Agent stores at most a reusable lesson from it.
- Given a Memory that conflicts with the user, current docs, the Plan, or code, the Agent follows the authority and
  corrects the memory.
- Given a superseded or mixed Memory, Sleep keeps a verified current lesson and the backup keeps the old record.
- Given a glossary map, Agents follow its links regardless of code layout.
- Given batched reads where one target is missing, the successful results stay visible in request order.
- Given a shell loop, conditional, function, group, heredoc, or stderr redirection, Snip leaves the command unchanged.
- Given an eligible leading command followed by a pipeline or `&&`/`||` chain, Snip wraps only that command, runs it
  once, preserves its exit status and output destinations, and leaves the rest of the shell program unchanged.

**Target: concise project briefing.** Compressed project context where it is useful, without filling every prompt.
Future code-intelligence work addresses demonstrated gaps in finding code, understanding dependencies, and assessing
change impact.

### Tutorial

**Scope and maturity:** Current TUI baseline. Workspace-native Tutorial controls are deferred.

Home and classified system folders are not eligible for automatic offers, even after Continue.

**Requirement: Offer an optional guided first change.** On one eligible new TUI Session, RunWield offers a Tutorial
after model setup and the Init decision. The offer shows the current project and states that starting makes a real
project change, uses the configured model, needs Plan Review, and keeps normal checks and delivery approvals. Start and
Skip are explicit choices. The offer and Skip use no model and save no Session, Plan, or file; a separately accepted
Init writes its own files. Skip or cancellation turns off automatic offers for this user in all projects. `/onboard`
and interactive `wld onboard` stay available and show the same consent first; non-interactive `wld onboard` exits
without work. An Empty Project Directory receives the
same offer after model setup.

**Requirement: Teach through a real workflow.** After Start, Planner inspects a bounded area and suggests up to three
small changes; in an Empty Project Directory, up to three small starter projects. The selected change uses the normal
Plan Review, execution, checks, AI review, optional Code Review, delivery, and Work Record generation. Teaching messages
follow real workflow events and have no workflow authority. A RunWield Verified and published change receives the
Tutorial recap; other outcomes keep their own labels. At the Plan Review checkpoint, the user can continue with
guidance, continue without it, or cancel. Guidance state survives execution and repair transcript rollover; on resume,
RunWield asks before it restores guidance.

**Acceptance scenarios:**

- Given an eligible new TUI Session, the offer shows the warning and project path; Skip returns to ordinary input and
  ends automatic offers everywhere.
- Given a permanent Skip, `/onboard` still shows the warning before setup, Init, or model work.
- Given an Empty Project Directory, Start leads Planner to offer up to three starter projects before any Plan or file.
- Given Start and a selected improvement, one draft Plan enters Plan Review with its normal meanings.
- Given Init's placeholder Verification Command, teaching identifies it as a placeholder.
- Given confirmed RunWield Verified publication, the recap uses the Plan, Work Record, and review artifacts; reopening
  the Session restores the recap from delivery evidence.
- Given a completed Tutorial, the [next-step menu](#tui-conversation) appears at the input area.

### Compaction and image context

**Scope and maturity:** Current baseline. Long-run resilience is target scope in
[Session Context Resilience](session-context-resilience-prd.md).

**Requirement: Keep useful conversation context.** `/compact` summarizes a growing conversation, with optional emphasis
instructions. Automatic compaction relieves context pressure. Engineer-family Agents compact early, at 60% of the
context window or 120,000 tokens, whichever comes first; other Agents use the configured threshold. Users see progress,
completion, failure, and whether input is needed; Escape cancels. Compaction keeps the goal, constraints, decisions,
progress, relevant file context, recent activity, and saved [Named Invocation](#agent-and-skill-customization)
expansions. Failed or canceled compaction leaves the work available and reports its real outcome.

After compaction, RunWield adds a Plan or Epic re-anchor for supported Agents when their artifact is available.
Other Agent IDs receive no Plan or Epic re-anchor.
[Native Pi hooks](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-native-pi-hooks.md#registration-and-behavior)

Temporary turns that must preserve the existing history check capacity before dispatch, including the turn's
instructions and supported attachments. If the turn exceeds the model window, RunWield explains the capacity limit
and how to proceed. [Native prompt compaction](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-turn-control.md#native-prompt-compaction)

**Requirement: Images reach the model.** Vision-capable models receive images directly. With a text-only model, users
can select a vision fallback globally or in a model preset; the preset takes precedence. Users see which model describes
the image. Missing fallback setup explains the fix and keeps typed text and image previews, including after a model
change before Send. Standalone releases resize images cleanly. See [vision fallback
settings](../user-documentation/settings.md#visionfallback).

**Requirement: Paste clipboard images on demand.** In the TUI, Ctrl-V reads a clipboard image only when the user presses
it. RunWield does not read or watch the clipboard while idle, including across focus changes, Session replacement,
and concurrent Sessions. If an explicit paste finds no image, the composer shows "No image in clipboard" until the next
input or a successful image paste. The composer accepts edits while the clipboard read runs. Enter waits for the paste
so the message can include the image. Editing the draft cancels the pending send. A clipboard read that finishes after view
disposal adds no preview or attachment and requests no render. Keyboard help lists Ctrl-V for image paste.

**Requirement: Agents can inspect images.** The Agent can ask `see_image` about a saved Session attachment or a
referenced project image. Descriptions include readable text, visual state, and uncertainty. Resumed Sessions keep
access to their own attachments. **Target:** deleting a Session also removes its images.

**Acceptance scenarios:**

- Given an Engineer-family Agent with a 128,000-token window, its early threshold is 76,800 tokens; with 200,000 tokens
  or more, it is 120,000.
- Given a temporary isolated Claude CLI turn that must preserve history, the complete RunWield instructions and
  conversation sent to Claude CLI count toward the capacity limit, including messages saved before a Pi compaction.
  RunWield reports an oversized turn before launching Claude CLI. An attached image receives the existing
  unsupported-attachment guidance.
- Given a successful compaction, the resumed Session keeps its goal, decisions, constraints, Named Invocation expansion,
  and progress, and Pair checkpoints stay available.
- Given linked checkouts with different settings, resuming a saved Session without a runnable historical model uses
  that Session's admitted checkout for the fallback model window and compaction threshold. Canceling leaves the saved
  Session untouched. If the saved checkout is unavailable, RunWield reports it before offering compaction or opening
  the Session. An execution or repair Session whose checkout was released after verified publication continues in
  the registered Project.
- Given compacted context, an Agent's **Compaction reminder** from its current system prompt accompanies the summary
  on model requests, including after Session resume. Switching Agents replaces that reminder with the selected
  Agent's reminder, or removes it when none is defined. The stored summary stays unchanged and reminders do not
  accumulate across requests. Uncompacted conversations receive no reminder outside the system prompt.
- Given a saved Session with an Agent ID that has no supported re-anchor, the first model request after compaction
  continues without a Plan or Epic pointer, even if the Session retains a Plan name.
- Given a text-only model and no fallback, sending an image shows setup guidance and keeps the message and preview.
- Given a resumed Session with saved images, its own attachments stay available.
- Given a standalone release, resizing an image produces a valid image at the requested size.
- Given several idle TUI Sessions on macOS, no clipboard process starts until the user presses Ctrl-V.
- Given a slow image paste, typed text appears before the clipboard read finishes. Pressing Enter sends the draft with
  the image when the read finishes, unless the user continues editing.
- Given Ctrl-V with no image available, the composer shows "No image in clipboard"; the next input clears it.
- Given a clipboard image read that finishes after view disposal, no preview, attachment, or render is added.

### Image generation

**Scope and maturity:** Current through OpenRouter and Codex. The OpenCode Responses route is
experimental.

**Requirement: Generate images with a user-selected model.** Users set `imageGeneration.model`, with optional supported
`thinkingLevel` and `temperature`, globally, per project, or in a model preset. The conversation model can be any
model.

- **Pi image models** use the existing provider configuration and authentication.
- **`codex-cli/<model>`** and **`openai-codex/<model>`** use the local Codex runtime's ChatGPT sign-in. RunWield finds
  Codex on PATH or in the ChatGPT desktop app on macOS.
- **`opencode/<model>`** uses a Responses model with hosted image-tool access.

Each request uses the configured provider and billing route. Unsupported controls are reported. A model change starts
from that model's own controls. A failed request does not switch providers.

**Requirement: Produce a reusable project image with truthful success.** `create_image` takes a prompt, a required new
output path, and optional project or Session image references. File-writing Agents, write-capable delegates, Agents
that declare the tool, and Guide can use it; Guide keeps its docs-only editing tools. Read-only delegates work
without it. Claude CLI Agents receive it through MCP. Success means one decoded image
is saved at the new path in the format its extension names. The result names the model, path, format, and dimensions,
with a preview for image-capable callers; a text-only conversation model receives the metadata, and the image stays
available to `see_image`. Existing files and inputs stay unchanged, including a destination that appears during
generation, and paths stay within the project
or Session. Failures, text-only output, malformed bytes, cancellation, and timeouts report failure and publish no file.

**Acceptance scenarios:**

- Given an image-capable Pi model, an Agent creates an image at its path; a later edit uses that file and saves a new
  image, leaving the source intact.
- Given configured image generation, Guide and write-capable delegates create requested images.
- Given a signed-in Codex runtime, image generation uses the selected model and effort; an API-key account is
  rejected.
- Given Codex installed only in the macOS ChatGPT app, image generation starts it; given no Codex, the tool reports
  setup guidance.
- Given a Claude CLI conversation, the MCP tool accepts Session attachments and returns the saved path and preview.
- Given an existing or escaping destination, generation is rejected and existing files stay unchanged.
- Given a canceled request, the generation stops and no file appears.
- Given a destination created while generation runs, that file stays and the tool reports failure.

### Work records

**Local canonical retrieval:** Ordinary local/manual-SSH Work Record import, list, read, search and index operations use personal Project storage without requiring a selected Plan. Repository copies are publication outputs and are never ingested by ordinary reads. `wld wr import <path>` is explicit. Work Record delivery copies default on independently of Plan copies, which default off until selected.

**Acceptance:** With stale repository copies and a current personal record, read/search returns the personal record. An empty canonical store does not discover repository records.

**Scope and maturity:** Personal-store generation, retrieval, import and retention are current in local, manual SSH and managed launches. Richer authorship remains follow-up scope.

**Requirement: Confirm Work Record pruning.** The personal owner keeps the newest `workRecords.retentionKeepLast`
records (default 100) by creation time, using record ID to break ties. It also keeps records within
`workRecords.retentionDays` (default 90). Zero days applies the count floor alone. Every unpruned archived
Plan protects the records that cover it. Unfinished publication or recording protects its required inputs.
Ordinary listing can remind the user from the same eligibility used by `wld wr prune --dry-run`. Both prune commands
require confirmation and follow the [prune approval rules](#plan-lifecycle).
When a confirmed item has an unchanged repository copy at a recorded path in the bound checkout, Core removes
the file and leaves the deletion uncommitted. A missing, moved, edited or unavailable copy leaves the canonical
outcome intact. Managed pruning acts on laptop records and cleans copies on the execution host.

**Acceptance:** With default settings, 30 year-old records all stay, as do 400 records created in the last month.
After confirmation a pruned record disappears from list, read and search, including after rebuilding the derived
index. Declining leaves both the canonical record and its repository copy intact.

**Requirement: Preserve outcomes with truthful completion confidence.** Work Records are concise Markdown accounts of permanent facts: the delivered outcome, recorded Plan Deviations, out-of-scope facts, and durable
lessons. They keep source Plan and Ticket links, not validation receipts, delivery status, run events, to-dos, or known
defects. The Project store assigns the ID for each new Work Record. The Recorder uses that ID throughout preparation and recovery. Identity and links survive renaming, and search can be rebuilt from the documents.

- Eligible top-level completed Plans and Epics receive auto-approved records by default. An Epic record summarizes its
  relevant children, including deferred and archived work.
- Completion labels distinguish RunWield verification, user verification with its note, closure without verification
  with its reason, and done-enough Epics. Missing historical closure reasons are disclosed.
- A record written before publication stays pending until the merge finalizes, and a restart reuses it. Publication
  approves the record without rewriting its body. The delivered commit lives only in the source Plan's Delivery
  Evidence, reached through the record's source Plan provenance. A search-index failure is reported separately from
  successful delivery.

**Requirement: Recording is best effort and recoverable.** Recording failure leaves the completed Plan and its delivery
intact. The completion notice shows both outcomes and offers **Retry Work Record**, which regenerates only that Plan's
record (or its eligible parent Epic's) in the current Session. `wld wr retry <plan-name>` targets one Plan;
`wld wr backfill` previews missing records across completed Plans, asks before generating, and reuses existing linked
records. Recorder finishes by submitting its record; a turn that ends without it receives one corrective retry
(provider errors and cancellation end the attempt), and repeated omission leaves a concise protocol diagnostic on the
Plan, without model text or private reasoning. With automatic generation turned off, listing, reading, search, and
explicit backfill stay available.

**Requirement: Review backfill before writing.** `wld wr backfill` lists eligible completed sources, estimates whether
each one can link an existing record, and counts skipped sources by reason. The preview reads the current Plan and Work
Record owners. After confirmation or `--yes`, backfill rechecks the displayed eligible sources before recording. Plans that
became eligible after the preview need their own confirmation. Canonical active Plans require retained delivery proof
even when backfill starts without a selected Plan.

- Given an unregistered checkout or an eligible legacy archive without a Plan ID, the preview leaves project
  registration, Plan documents, Work Records, and the index unchanged. `--dry-run` ends after displaying the review.
- Given a current approved record whose provenance and completion confidence match a completed Plan, the preview shows
  its link estimate. If the link target disappears before recording, confirmed backfill decides from the current records.
- Given a replacement at a reviewed Plan's name, backfill reports the identity conflict and leaves the replacement
  untouched. This also applies to an anonymous active or archived Plan before the writer assigns its first ID.
- Given an eligible Plan whose scope or completion confidence changes while another item records, backfill reports
  the change when it reaches that Plan and leaves it untouched.

**Requirement: Package Recorder input outlives execution cleanup.** For explicitly admitted packages, a retained
publication manifest supplies exact delivered documents, metadata, relevant children and Tickets. A delivered child
keeps its own identity while its eligible terminal Epic remains the recording owner. Recorder retry reads that source
after checkout, branch and publication-clone removal; edits, rename or missing repository copies do not replace it.
Missing retained source or matching delivery proof makes retry/backfill fail recoverably without generating from live
package content, including for imported verified Plans. Retained bytes alone never promote an unconfirmed attempt to
verified. External recording/index failure preserves confirmed delivery and its source reference. Explicit internal
admission selects canonical Markdown under the personal
Project's `work-records/` directory. Identity discovery alone does not select that store. Missing admitted storage never
falls back to repository copies; legacy attempts retain their existing owner.

**Requirement: Prepare once and retain truthful delivery copies.** Admitted automatic recording freezes source,
copy policy and destinations before Recorder acceptance. Accepted sections, record identity and pending canonical bytes
survive interruption. Internal `plans.deliveryCopies` defaults off and `workRecords.deliveryCopies` defaults on,
independently of automatic generation. The existing publisher combines enabled Markdown into one artifacts-only commit.
After confirmed proof, backlinks, copy locations and declared supersession settle before approval exposes the canonical
record to ordinary retrieval. Approval preserves its body; the Git copy keeps its preparation-time pending
confidence. Importing that copy cannot approve it. No eligible source, disabled generation or Recorder failure produces
no fabricated record. A late recording retry never republishes code or adds a copies commit. Older sealed manifests
retain their original policy.

**Requirement: Import and locate records without a second authority.** Under ordinary local/manual-SSH owner admission,
`wld wr import <path>` accepts a file or directory, preserves exact Markdown and status, and resumes identical imports.
Conflicting same-ID content refuses without overwriting either source. Core retains source/copy paths and digests by
record ID independently of the derived index. External origins remain provenance, never repository-delete authority.
Admitted retrieval hydrates canonical files by ID, uses stable Project/personal-owner index identity, and returns home
paths. Linked clones share records while retaining distinct repository destinations.

**Personal store acceptance scenarios:**

- Given default copy settings, validation prepares one pending record, publishes its frozen copy, and approves only the
  canonical record after matching proof. With both copies off, the canonical record remains retrievable.
- Given process loss after Recorder acceptance or canonical persistence, retry reuses the reserved identity, original
  timestamp and accepted Markdown, including during legacy backfill. Later Plan edits leave the accepted record
  unchanged. Later Work Record editing, archive and supersession decisions survive settlement replay.
- Given a child's sealed publication with no eligible Epic, retry still skips after the live Epic becomes terminal.
  A bound checkout selection must match the requested Plan before the sealed delivery can redirect recording to its Epic.
- Given interruption while copy locations or multiple declared predecessors settle, list/search and index rebuild
  exclude the pending successor until those relationships finish; recovery approves the same record without republishing.
- Given exact imports with draft, pending or archived status, repetition preserves their bytes and creates no duplicate.
  Same-ID changed content and symbolic-link destinations refuse without overwriting existing records.
- Given a Project move, accepted linked clone or lost index, rebuild uses canonical Markdown with unchanged identity;
  stale index tags and edited repository copies cannot make pending or archived records current.
- Given an index collection that is absent or empty, search can bootstrap it from canonical Work Records. If the
  canonical catalog is also empty, search returns no matches without creating a database or collection. Existing
  stale candidates are reported when the index has them. If the index cannot be inspected or cleared, the attempt
  stops before adding entries and can rebuild from the same canonical records after recovery.

**Package source acceptance scenarios:**

- Given an imported verified Plan without retained publication input, targeted retry and backfill report missing
  evidence and leave canonical records and backlinks unchanged.
- Given a delivered child or Epic and removed code checkouts, a fresh Recorder read returns exact retained text,
  provenance and child Tickets, preserves live editor bytes, and creates no repository Plan.
- Given a renamed delivered child whose terminal parent takes its sealed name, publication retains the recording
  reference on the parent by Plan ID. Recorder reads and retry outcomes preserve the child and sibling metadata.
- Given a failed Recorder request, its failed outcome persists and a fresh-process retry addressed to the recording
  owner reads the same retained parent and child source, even after rename or live family edits, without revoking
  confirmed delivery or changing a reopened Plan's status or newer execution binding.
- Given another execution or publication, an older delivered source remains readable through its retained receipt
  history. That historical confidence does not verify the newer candidate.

**Requirement: Retrieve current records.** `wld wr` lists, searches, reads, rebuilds the index, and backfills. Default
retrieval returns current approved records. Pending, draft, superseded, and archived records appear in explicit
historical or maintenance views with clear notices. Records pending verification stay out of the search index.
Ideator, Planner, and Architect retrieve relevant current records; Guide and Recorder can inspect historical
records with their labels. Retrieval is Project-scoped; cross-Project
knowledge is a Workspace requirement. Older records with a `Result` section read as summaries; an invalid record stops
backfill with its filename and the required repair.

**Acceptance scenario: Search through approval.** Given an older index containing a Work Record that is still
pending verification, `wld wr search <query> --all` omits the record. After approval, the same search finds the
approved record without a manual rebuild.

**Requirement: Accept host Recorder sections through shared record rules.**

For Attached delivery, Core saves a Recorder action with canonical Plan, diff, and validation evidence. The host returns
structured `work_record_completed` sections. Shared Core validation, persistence, deduplication, and indexing remain
authoritative; host conversation text is not a record source. Accepted sections survive process loss and are reused
before publication sealing, not generated again.

An invalid submission returns its validation errors and allows one retry. A second invalid submission saves the record
failure and permits publication to continue. Recording failure never blocks or reverses proven delivery. The completion
notice shows both outcomes and the existing backfill option. Attached supersession proposals resolve as “decide later”;
the notice names `wld wr supersede`. A proposal alone does not replace a current record.

**Acceptance scenarios: Attached recording.**

- **Shared canonical recording:** Given valid host sections from canonical artifacts, Core persists and indexes the
  eligible record under its existing rules, without importing host transcripts or starting a Core Recorder Session.
- **Available check reports:** Given separate primary and execution checkouts, the Recorder can open the check reports
  listed in its request from the request's working directory. Reports without available evidence are omitted.
- **One invalid retry:** Given an invalid submission, Core returns errors for one retry. A second invalid submission
  saves failure, continues publication, and reports recording separately from delivery.
- **Reuse accepted sections:** Given process loss after accepted sections but before publication, recovery reuses the
  same sections and record identity. It does not repeat recording or fabricate publication proof.
- **Deferred replacement:** Given an Attached supersession proposal, the earlier record remains current. The completion
  notice names `wld wr supersede` for later confirmation.

**Acceptance scenario: Recorder recovery and partial completion.** Given a completed eligible Plan, when the Recorder
returns text without submitting its tool event, one corrective turn can finish the record. If both turns omit the event,
no record is fabricated; the Plan retains the failure reason and successful delivery is labeled with the remaining Work
Record failure and retry command. Failures while reading existing records are also retained on the source Plan before
delivery; remote publication reports that outcome from the sealed Plan even after worktree cleanup. When the last child
completes an Epic, final completion reports the parent Epic's recording outcome, including after remote cleanup.

Core retrieval is Project-scoped. Cross-Project knowledge and browser navigation are Workspace requirements. Richer
cross-artifact authorship, manual/imported record creation, and guidance for substantial retrospective edits remain
follow-up product questions.

**Target: explicit external provenance.** A maintainer may explicitly record substantial externally contributed work,
including the source change, contributor, reviewing maintainer, and validation that actually ran. These records are
opt-in and cannot claim RunWield validation. No merge is required to have a Plan or Work Record: Git owns commit-level
history, and RunWield-owned merges should clearly point back to their Plans. Optional record review, historical
compression/reorganization without changing source Plans, and richer authorship remain separately labeled follow-up
scope.
**Requirement: Maintain records deliberately.** Minor corrections update a record. A later record replaces an earlier
one through a user-confirmed relation, including a declaration in an approved Plan. Archival and restoration keep the
record and its completion meaning. Records come from completed Plans; QUICK_FIX work and ordinary external merges have
Git history.

**Acceptance scenarios:**

- Given an eligible completed Plan, the record links its source and labels how completion was established.
- Given no recorded Plan Deviations, the record has no Deviations from Plan section.
- Given publication, the approved record body equals its pre-publication body.
- Given user verification, the record states the attestation and cleaned note once.
- Given a Plan marked User Verified with a saved note and no separate publication, **Retry Work Record** uses
  that attestation to recover a failed recording. Repeating a successful retry returns the existing record ID
  without starting the Recorder again. A published delivery still requires its matching retained proof.
- Given a Plan deliberately closed without verification or an Epic marked done enough without publication,
  retry uses the saved completion evidence and keeps the original record identity.
- Given delivered code and a failed record, the completion menu offers **Retry Work Record**; a retry regenerates only
  that record, and repeating a successful retry keeps one record. If the saved attempt predates confirmation,
  the resumed attempt retains the source from the confirmed publication.
- Given Recorder returns text without submitting its record, one corrective turn can finish it; if both turns omit it,
  the Plan keeps the failure reason and delivery is labeled with the retry command.
- Given an Epic completed by its last child, final completion reports the Epic's recording outcome.
- Given a planning search, current approved records appear; an explicit historical view labels confidence.
- Given a Work Record written or edited through the mounted personal store, the next search uses the current
  Markdown in its host-local index. The Plan links the same record by ID from either host. A pending record
  remains outside search until verification approves it.
- Given a suggested replacement, the earlier record stays current until the user confirms supersession.

**Target: explicit external provenance.** A maintainer can record substantial externally contributed work with its
source change, contributor, reviewing maintainer, and the validation that actually ran. Git owns commit-level history,
and RunWield-owned merges point back to their Plans. Optional record review,
historical reorganization, and richer authorship are follow-up scope.

### Agent and skill customization

**Scope and maturity:** Current baseline. New specialization proposals follow the project’s document conventions.
Remote resource behavior uses the [Remote connection](#remote-connection) ownership boundary and qualified matrix.

**Requirement: Use one personal environment.** A remote connection mounts the laptop’s full `~/.wld` at a fresh private
remote root through stock SFTP/SSHFS. Enabled agents and installed package roots outside it can be mounted separately;
this is not support for arbitrary personal roots. The remote TUI uses laptop user settings, model selections, Agents,
complete Skill trees, and prompts without working copies. Remote project `.wld` overrides keep normal precedence and
stay on the server. Personal file edits and completed settings saves change laptop files directly, without copy-back,
synchronization, or a resource-save step. Reconnect reads current laptop data, not a stale remote profile.
[Remote Memory](#project-context-and-initialization) uses the laptop service.

**Requirement: Use customizations honestly.** Read complete mounted resources without accidentally selecting unrelated
remote files for laptop paths. Machine-specific scripts and dependencies are best effort, not a promise that every
laptop executable works remotely. Report the real limitation without omitting required tools, operating on laptop
project files, or weakening core capabilities. A failed custom Skill must leave subsequent core commands usable.
Trusted-host file access is not confinement; see the [connection notice](#remote-connection).

**Requirement: Layered Agent definitions.** Bundled Agents are Router, Guide, Ideator, Operator, Planner, Architect,
Engineer, Frontend Engineer, Recorder, Tester, the workflow-only Slicer and Reviewer, and the Init pseudo-Agent. Agent
definitions are Markdown files, layered in this order:

1. project: `./.wld/agents/<agent>.md`
2. home: `~/.wld/agents/<agent>.md`
3. bundled defaults

The first definition for an Agent requires YAML front matter. Overrides can use plain Markdown to add prompt
instructions and inherit metadata. Scalar front matter follows precedence. Prompt bodies append unless
`promptOverride: true` is set. User-facing labels use the effective `name`. The filename is the internal ID for
selection, routing, and persistence.

Given plain Markdown overrides for an existing Agent at home and in a project, Agent discovery and activation load
the inherited metadata and append the home prompt followed by the project prompt.

#### Metrics exporter approval

**Requirement: Resolve metrics exporter entries only after saved host approval.**

Current Core package discovery recognizes the top-level `wld.metricsExporter` declaration with contract `1`, a non-empty
ID, and a relative entry that stays inside the real installed package path. The entry cannot also be a Pi extension
resource. Core lists only user-scope installed exporters and their approval state; it resolves approved entries without
importing code. Session startup never loads an exporter entry through the Pi extension path.

The declaration can include up to eight credential fields. Each has a unique key matching
`^[A-Za-z][A-Za-z0-9_]{0,63}$`, a non-empty label of at most 64 characters, and a boolean `secret` value. Malformed fields
invalidate the declaration. Core exposes the field shape for Workspace forms without executing exporter code. Field
changes do not change approval identity.

`wld install` asks a separate default-no exporter approval question for any new or existing unapproved exporter. Only
`y` or `yes` saves approval. Core confirms the saved record before reporting approval. Host-global approval binds the
exporter ID, configured user source, real installed path, and package version; Project settings cannot grant it or
replace the approved package. `wld remove` deletes that source's approvals. Approval is not a sandbox and does not
control npm lifecycle scripts. Core delivery requires a separate [Export grant](#usage-measurement-and-export).

**Acceptance scenarios:**

- Given a valid installed exporter, before approval Core lists it as unapproved and resolves no executable entry.
  Refusal, empty input, EOF, a prompt error, or interruption before the approval write keeps it unapproved.
- Given exporter approval, Core re-reads the saved global record and resolves the matching entry. Approving code
  extensions does not approve an exporter; approving an exporter does not enable code extensions.
- Given a Project package with the same identity or a Project approval record, the user's exporter resolution and
  approval remain unchanged. An exporter-only package in an auto-discovered `extensions/` directory contributes no
  Session extension and has an invalid exporter declaration.
- Given a change to ID, source, real installed path, or version, Core reports the exporter unapproved without a settings
  write. Reinstalling asks again. Local file edits without a version change keep approval.
- Given removal, the source's approvals are deleted, other approvals remain, and a later reinstall asks again.
- Given valid credential fields, discovery exposes them. Malformed, duplicate, or oversized fields invalidate the
  declaration. Changing only valid credential fields preserves saved code approval.

Package update trust policy and reconciliation of historical code-extension consent remain deferred. Existing
unrestricted or filtered code-extension registrations are preserved, not relabeled as historical consent.

**Requirement: Customize tools while keeping workflow capabilities.** A definition names tools individually with
`tools`, by group with `toolSets` (`read`, `write`, `docs`, `shell`, `web`), or both; the highest layer that sets
either key defines the list. An Agent with neither key in any layer is conversation-only. Required workflow tools stay
available. An unknown set name fails with source-specific guidance. `delegate_agent_read` and `delegate_agent_write`
grant one delegation mode each. Guide saves ordinary Markdown documents on explicit request and generates
[images](#image-generation) when configured; Plans, ADRs, and Work Records stay with their own workflows.

**Requirement: Compose authorized tools with Codemode.** Pi-backed bundled root Agents expose codemode alongside
ordinary tools across TUI, Workspace, and ACP. Custom Agents opt in or disable it through their effective tool lists.
Delegated and isolated execution retains explicit ceilings and no inherited root MCP connection. Scripts discover only
callable tools, preserve normal validation and guards, and cannot batch workflow decisions. Presentation settings use
RunWield's existing project-over-global precedence. External CLI backends keep direct tools; Connect retains host-owned
model/tool execution. Codemode parity for those backends is deferred.

Successful script stores follow Session branches and resume. Failed scripts discard pending stores, retain partial
output, and do not roll back completed effects. Cancellation and worker admission preserve capacity until actual exit.
Non-chat model calls use configured credentials and retain model-attributed usage without double counting. Source and
standalone packaged execution must both run the actual upstream worker and WASM.
[Native Pi hooks](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-native-pi-hooks.md#registration-and-behavior)

**Acceptance scenarios:**

- Given authorized reads, one script combines parallel results and returns a filtered answer with nested activity.
- Given a restricted Agent, scripts cannot discover or execute excluded writes, shell calls, or workflow decisions.
- Given trusted MCP tools, root replacement and live discovery retain one connection and current authorization.
- Given a successful store, resume reads it and a branch before the store does not; failed scripts add no store values.
- Given cancellation or a queued deadline, no queued tool runs and later scripts can use released capacity.
- Given an auxiliary model call, configured credentials are used and its actual model receives one usage record.
- Given a relocated executable without checkout access, a script can invoke a local tool and return its result.

**Requirement: Limit shell commands per Agent.** `bashAllowedCommands` limits the shell commands an Agent starts through
RunWield; shell access itself comes from the Agent's tools. Lists add up across layers, `[]` allows no commands, and
`null` resets a definition to unrestricted. A delegate's limit always includes its parent's restriction, and a
delegate has shell access only when its parent has it. Guide and read delegates have inspection defaults; read
delegates also inspect PRs, MRs, issues, and repositories through `gh` and `glab`. The same check applies to foreground
and background shell starts. A denial states the reason, the allowed commands, and how to report a blocker. This is a
best-effort workflow guard for RunWield's own shell tools. See
[customization](../user-documentation/customization.md#agents) and the
[native tool interface](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-native-file-shell-tools.md#bash-options-and-shared-policy).

**Requirement: One Skill catalog.** Core uses one catalog for listing, model advertising, and invocation, in this order:

1. project `.wld/skills`
2. project `.agents/skills`
3. home `~/.wld/skills`
4. home `~/.agents/skills`
5. bundled skills

Project and home `.wld` skills can replace bundled skills. An `.agents` skill with a bundled skill's name or alias is
left out of the catalog. With external skills
disabled, the catalog uses project `.wld`, home `.wld`, and bundled skills. The bundled `review` Skill reviews a
user-selected PR or change against project standards, the requested behavior, and test strength; it complements the
workflow Reviewer.

**Requirement: Test authoring earns its coverage.** The bundled
[write-tests Skill](../../packages/bundled-assets/skills/write-tests/SKILL.md) guides Agents to establish expectations from requirements,
journeys, bugs, or contracts independently of implementation, then test meaningful module interfaces, Golden journeys,
and robustness with real internal machinery. The guidance applies to any target repository, using that repository's
terminology, test stack, fixtures, and validation workflow without requiring RunWield-specific infrastructure.
Agents may skip a new test that adds no meaningful protection, briefly
explaining why and identifying existing coverage when relied upon. This does not waive required validation or an
explicit user request. During requested pruning, important behavior retains protection through an appropriate
interface before its sole existing test is removed. Debugging establishes a failing reproduction before the fix and
verifies that the fix makes it pass; an existing test can supply that reproduction. These are authoring instructions,
not an automated quality gate or a claim that the existing test portfolio has been audited.

**Acceptance scenarios: Test contribution.**

- Given a trivial delegation change already covered by a meaningful contract test, the Agent adds no duplicate test
  and explains the existing protection.
- Given an uncovered recovery requirement, the Agent uses a deliberately broken fixture, runs real recovery machinery,
  and checks preservation and the observable recovery outcome against that requirement.
- Given a confirmed bug, the Agent reproduces it with a failing existing, extended, or new test before fixing it, then
  verifies the same expectation passes. An infeasible automated reproduction is reported as a coverage gap.
- Given a pruning request and a weak test that alone protects an important behavior, the Agent replaces that protection
  through a meaningful interface before removing the weak test.

**Requirement: Portable skills install independently.** Guide, Ideator, Review, and Write Tests are available from
[RunWield/skills](https://github.com/RunWield/skills) without downloading Core. They work in other coding agents and
projects without requiring RunWield-specific tools. Core maintenance detects changes to the portable skills, their
supporting documents, and the source definitions they adapt, so maintainers review wording drift before accepting it.
Write Tests retains the same instructions in its public and bundled packages, except for the relative license path.
RunWield includes the bundled package without a separate public Skills installation.

**Acceptance scenarios:**

- A user installs the portable skills from their dedicated repository without installing Core.
- A user lists `RunWield/skills`, finds `write-tests`, and installs only that Skill into a project without Core or
  another required Skill package. TDD guidance is optional.
- The public Write Tests instructions diverge from the bundled copy outside the license-path adjustment; the catalog
  parity check fails even if the sync hashes have been accepted.
- A user runs `/skill:write-tests check the recovery contract` from an installed executable with a clean HOME and no
  public checkout. Core selects the bundled Skill, expands its current instructions, and keeps the extra instruction.
  Package qualification checks the extracted instruction and license bytes against the runtime sources.
- A source definition or portable skill changes; the synchronization check fails and names the files requiring review.
- A new supporting document or unintended published skill is detected; validation reports it rather than silently
  accepting a stale inventory.

**Requirement: Named Invocations keep their full expansion.** Skill and Prompt Template invocations inject full
instructions when invoked and reach the active model with the current Agent's instructions and tools. The saved
expansion stays available through follow-ups, compaction, and resume. Prompt Templates display rendered content; Skills
display their compact invocation. Built-in command names take precedence on every surface.
TUI, ACP, desktop, and Workspace use the same discovery and selection. For a saved Session, Core checks the
current execution checkout against its Project and uses the same checkout for listing and invocation. A named
turn uses the generation admitted by the Session writer. Managed SSH also verifies the personal resource roots.
A second surface uses the active writer's catalog when available. If it cannot reach the writer, it asks the user to
retry and preserves their draft until the writer settles. Workspace checks current options on each slash submission.
After verified publication releases the execution checkout, named invocations use the admitted primary checkout
while the original attempt's delivery remains verified on its target.

**Requirement: Prompt Templates behave as typed messages with optional Session settings.** Core submits a rendered
Prompt Template through the ordinary user-message path. Its optional Agent, model, and thinking settings persist for
follow-ups and resume; omitted settings inherit from the Session. A new Session without selections uses Operator.
Invalid settings fail before submission. A template that requests a different Agent during an unfinished workflow
offers **Open in new session** or **Cancel**; the original workflow Session stays resumable. Clients that cannot show
the choice explain how to run the template in a new Session. Model or thinking changes
alone keep the workflow owner.

**Requirement: Bundled maintenance prompts.** `/commit` groups, commits, and pushes pending changes. It checks staged
changes for conflict markers before committing. If the configured upstream has new commits, it fetches and rebases
from a clean working tree, verifies each conflict resolution, and retries the push without forcing it. `/release` runs the
repository's release workflow and asks its release choices as structured questions, on clients that support them,
before any release command. `/code-optimizer` improves
maintainability. `/test-seams` runs with Engineer as an advisory audit of tests that replace product-owned behavior:
it reports concrete locations, ownership evidence, uncertainty, and real fixture alternatives, and asks the user's
disposition before it records findings. An empty result is a bounded observation, not a clean bill of health.

**Requirement: Trusted MCP tools.** Users configure optional stdio MCP servers once and call their tools from any root
Agent, including after handoffs and Session continuation. ACP-supplied servers are Session-scoped, and each Session's
servers are independent of other Sessions. Delegated and validation Agents keep their own tool ceilings. Results keep
text, images, structured output, and server errors, and progress reaches the active surface. Tool-list changes reach the
next model request, and root Agents can list and read server resources. A call canceled while queued never runs. MCP
adds prompt context only for tools in use. MCP failures leave the Session usable with redacted diagnostics. `/mcp` shows
server status and `/mcp reconnect <server>` reconnects. CLI tools remain the preferred integration path; see
[customization](../user-documentation/customization.md).

**Requirement: Bound external CLI bridge input.** The authenticated loopback MCP bridge accepts at most 1 MiB
(1,048,576 bytes) per HTTP request and 256 KiB (262,144 UTF-8 bytes of serialized JSON) per tool call's arguments.
Argument validation accepts at most 4,096 array elements and object members across the tree, counting container-valued
members too. The root object is excluded from that count. Nested containers can be at most 16 levels below the root.
These limits apply before tool validation, execution, queuing, or payload recording. Oversized HTTP bodies return
413; over-budget arguments return an invalid-parameters error without recording their payload. Rejection leaves the
bridge usable. Authentication, Origin checks, request cancellation, call serialization, lifecycle gates, and bodyless
GET/SSE and DELETE requests retain their normal behavior.

**Acceptance scenarios: External CLI bridge input.**

- Given an authenticated request body larger than 1 MiB, with Content-Length or streamed without it, the bridge returns
  413 before parsing or recording the payload; a later valid request succeeds.
- Given arguments above the byte, element, or nesting limit, the bridge rejects them without tool execution, Session
  messages, mirrored payloads, or runtime tool events, including when a lifecycle gate is closed or steering is pending.
- Given a wide array of empty containers or an object with container-valued members, each element or member counts
  toward the 4,096 limit. Arguments exactly at each limit still execute.
- Given multibyte text, the argument byte limit measures UTF-8 bytes. A valid GET/SSE or DELETE request still reaches
  MCP dispatch without receiving an artificial body.

**Requirement: Run MCP servers on their owning machine.** Personal definitions come from the laptop, not the remote
user’s home. Personal servers run on the laptop with home cwd, minimal inherited environment, and configured environment
values. Project servers run remotely with the Session execution cwd after normal safety, whole-entry replacement, and
disable checks. Unsafe project files and files whose Git index or ignore rules cannot be verified do not suppress
valid personal entries. Personal executable definitions,
arguments, and configured secrets are not sent as remote configuration. One remote Session-owned Pi integration handles
both origins, including discovery, naming, resources, live updates, progress, results, cancellation, and reconnect.
`/mcp` shows each server’s real status and `laptop` or `remote`; `/mcp reconnect <server>` restarts its owning transport
without a model request. Server output can contain secrets; forwarding does not filter arbitrary output.

Personal home cwd is not a sandbox or a selected checkout. Relative commands and file arguments resolve there. Remote
MCP roots and tool paths pass unchanged, not translated or copied to laptop files. Shared Memory does not map files,
branches, or worktrees or change cwd. Use project configuration for servers that need remote project files, or
server-supported absolute arguments for deliberate laptop-checkout access.

**Remote customization acceptance scenarios:**

- Given a personal Agent/model preset and a remote project override, effective settings follow normal precedence
  without overwriting either machine’s personal profile.
- Given a personal Agent, prompt, Skill, or setting changed through the remote TUI, the file change or completed save
  is present in local RunWield without copy-back. Project `.wld` changes remain remote. Laptop edits are visible to
  fresh remote reads.
- Given a personal Skill that calls a missing machine-specific command, the Session reports the real command failure
  and the next core command remains usable. Mounted resource paths must not select unrelated remote files.
- Given personal and project MCP tools, a root turn calls their actual laptop and remote processes and receives native
  results. Root Agent handoffs retain access; Delegated and isolated Agents inherit none. Shared local Memory does not
  change personal home cwd.
- Given project replacement or disable of a personal name, the personal process never starts. A replacement uses only
  the project executable, arguments, and configured environment. Failed startup or empty inventory leaves the root
  eligible for later discovery or reconnect without a model request.
- Given revocation during personal MCP discovery, the laptop withholds a catalog whose admission ended during its
  configuration read. The remote Session rejects any catalog that arrives after its connection was disposed, even
  when a new connection has already attached.
- Given an ignored project file whose index cannot be checked, the Session skips the project file and retains the
  personal definition. A fresh resolution after the Git check recovers applies the safe project replacement.
- Given an admitted cooperative personal call, cancellation reaches the laptop through native notifications. A queued
  cancellation dispatches no call; a non-cooperative server can finish an already accepted external effect.
- Given loss or Session disposal, owned laptop processes, pending starts, and transport streams close, pending calls
  fail, and final shutdown awaits cleanup. Reconnect uses a new transport without replaying failed sends or uncertain
  calls; another Session’s servers remain usable.

**Acceptance scenarios:**

- Given `planner.md` named `Plan Designer`, message headers and the footer show `Plan Designer` on every Execution
  Backend; routing uses `planner`.
- Given a project definition with `toolSets: [read]` over Operator, the Agent has read tools plus Operator's workflow
  tools; `toolSets: [reed]` fails and names the valid sets.
- Given a restricted parent, a delegate's shell commands stay within the parent's limit.
- Given a read delegate with authenticated forge CLIs, it lists and views PRs, MRs, diffs, and issues.
- Given a project `.agents` Skill, the catalog selects it before home skills; a project `.wld` Skill can replace a
  bundled one.
- Given a Skill or Prompt Template invocation, its full expansion reaches the model and survives follow-up and resume.
- Given different definitions of the same command in the primary and execution checkouts, a saved Session lists and
  runs the execution checkout's definition. While a writer is active, its selected checkout governs the catalog.
  A second Workspace surface asks the active writer for command names and descriptions. If the writer cannot
  respond, the surface reports the Session is busy and refreshes after settlement. If the selected path now belongs
  to another Project, Core refuses its commands on native and SSH surfaces. If another Git worktree takes the
  original path and branch, the local writer and dormant Session refuse the replacement's commands.
- Given another surface changes or clears the committed execution workflow without replacing the Session segment,
  a dormant surface lists and runs commands from the newly selected checkout. An open terminal refreshes its
  command suggestions and checks a submitted command against the current checkout.
- Given another writer changes the saved Session after command expansion and before the laptop admits the turn,
  Core preserves the submitted draft and saves no turn. Retrying uses the newly committed checkout and command.
- Given a new committed Session segment without saved execution ownership, the previous segment's execution
  checkout does not supply commands for the new segment.
- Given verified publication removed the execution checkout, the same Session lists and runs commands from the
  admitted primary checkout. This applies when the execution has its own transcript segment and when the planning
  segment recorded the execution checkout. An older Session that only recorded the worktree attempt can still use
  the primary checkout when its committed Plan association and current publication receipt identify that attempt.
  If the target was rewound, the checkout belongs to another Project, or the saved association is ambiguous, Core
  refuses its commands.
- After installation, `/skill:review` reviews a user-selected change.
- Given `/test-seams`, Engineer reports findings with evidence and alternatives and asks before recording them.
- Given `wld /commit` without settings, it runs with Operator's configured model and thinking level.
- Given `/commit` rebases onto upstream and hits a conflict, Operator lists the marker locations, resolves each hunk,
  and checks the staged resolutions before continuing. It retries the push without forcing it.
- Given `/release` while Planner is discussing a change, the user chooses a new Session or Cancel; the planning
  conversation stays resumable.
- Given `/release` from a Router Session, the release choices appear as a structured interview; canceling it leaves
  the repository as it was.
- Given configured MCP servers, root Agent handoffs keep the tools; a failing server leaves the Session usable with a
  redacted warning.
- Given a server announces new tools, the next root request includes them.

### Models and providers

**Scope and maturity:** Current baseline with explicitly labeled future tuning questions. Remote requests use laptop
model execution; the tested provider/platform matrix and unsupported CLI backends are listed in
[Remote connection](#remote-connection).

**Requirement: Change models without losing Session or workflow context.** Users choose models and providers while the
Session and workflow stay the same. The selected model and its requirements are visible across clients.

**Requirement: Curated model presets.** Core bundles `codex`, `opencode`, `claude-mixed`, `claude-opus`, and
`codex-claude` presets with visible model assignments and access requirements. Users pick them in the preset selector
or with `activeModelPreset`. Project presets take precedence over personal presets, and personal over bundled, by
name; each replaces the whole lower definition. Users can copy a bundled definition into settings to customize it.
Updates keep personal and project settings, and bundled presets stay selectable when their cache cannot be written.

**Preset selection acceptance scenario:** Given unreadable or malformed personal settings, selecting or clearing a
personal preset reports the failed save and leaves the original settings file intact.

**Requirement: Flexible model configuration.**

- RunWield stores model and auth configuration in its own settings paths and migrates older Pi configuration once.
- Users override models per Agent, with Agent, default, and provider resolution rules. A manual Session selection
  applies to the current Agent. Resolving an invocation in advance uses the same Project preferences and provider
  eligibility as an interactive turn.
- Validation Repair Engineer uses Engineer's model and thinking level when it has none of its own.
- Pi-authenticated providers, OpenAI-compatible discovery through `/models`, and local or custom providers through
  `models.json` are supported.
- OpenAI subscription sign-in creates one private installation UUID in `~/.wld/device-id` on first use. Later sign-ins
  reuse it across Sessions and launches. API-key login does not create it; existing Codex credentials stay unchanged.
- Claude CLI is available as `claude-cli/sonnet`, `claude-cli/opus`, `claude-cli/haiku`, and `claude-cli/fable`.
- Vision fallback covers text-only models.
- Prompt-cache warming stays off; a user-facing warming setting is deferred.
- The local TUI model picker offers an explicit catalog refresh that enables network access and bypasses Pi's cache.
  Normal picker opening remains cache-based. Refresh keeps the search text and updates the list in place. Errors and a
  15-second timeout keep cached models selectable and show the failure. Remote catalogs remain laptop-owned.

**Catalog refresh acceptance scenario:** Given a fresh cached catalog and a newly published model, the user opens
`/model` and selects **Refresh catalog** or presses Ctrl+R. The model appears without restarting the Session or
upgrading Pi. If the provider fails
or the refresh times out, the picker shows the failure, keeps the search text, and retains the cached choices.

**Acceptance scenario:** Given a fresh installation, OpenAI subscription sign-in reaches the browser authorization
prompt with a valid agent host UUID. Repeating sign-in after a restart uses the same UUID; another installation uses
its own UUID. An unreadable or invalid saved identity reports a storage error without replacing it or credentials.

**Requirement: Recover from temporary model-service failures.** Pi-backed requests retry temporary connection,
rate-limit, and server failures, including `Unexpected EOF`, under the [retry
settings](../user-documentation/settings.md#retry) (by default three retries after 2, 4, and 8 seconds). Completed tools
run once, and partial output and diagnostic evidence are kept. Notices show failures, scheduled retries, and exhaustion
in plain language; saved history shows a neutral notice. Authentication, quota, invalid-request, and context-overflow
failures get a clear notice and the user decides. Cancellation stops retries quietly. Exhaustion ends the current model
attempt and states how to try again; [Session continuity](#session-continuity) and [workflow
recovery](#workflow-completion-and-automatic-recovery) keep the Session and workflow.

**Requirement: CLI Execution Backends.** Claude CLI runs inside a RunWield Session, and RunWield
keeps the transcript, workflow, resume, and replay. Setup uses the installed CLI and its own sign-in; the first turn
reports missing executables or sign-in with the backend's setup action. History shows the RunWield-visible activity
of each backend. RunWield Connect is the separate mode in which an external host owns the conversation; see the
[Connect PRD](runwield-connect-prd.md).

**Requirement: Keep authenticated model execution local.** Remote project tools run on the server; supported model
requests, authentication, provider callbacks, and OAuth renewal run in the laptop runtime with the existing sign-in.
Renewal updates laptop credentials. Setup does not copy provider credentials, private SSH keys, or the whole laptop
environment to the server. Incompatibility must be explained before the affected turn starts, without a model,
provider, or billing substitution. Trusted remote hosts still have broad laptop-account access through standard SFTP,
including credential-bearing files in the full `.wld` mount. Local model execution is not credential confinement.

**Requirement: Use only the explicitly installed laptop model connection in a remote context.** Normal model consumers
must use the credential-free laptop catalog and runtime after connection setup. Before setup, during setup, after a
setup failure, and after connection cleanup, they must fail closed, not load mounted or remote-local model credentials.
Provider authentication and catalog mutations remain laptop-owned. Ordinary remote turns use this installed connection;
it must not fall back to another model runtime.

**Composition acceptance scenario:** Given an active personal mount and an authenticated laptop control connection, when
Core installs the connection, normal model consumers see the laptop's available Pi models and send requests through its
runtime. When setup fails or the connection is cleared, those consumers cannot fall back to local model setup.

**Remote conversation acceptance scenario:** Given a Pi provider authenticated only on the laptop, when a remote Agent
uses the model for a remote project edit, the laptop runtime sends the authenticated request without a second
sign-in or a model substitution. The trusted server can still access laptop-account files via SFTP; this is not
confinement. OAuth renewal, when needed, updates only laptop credentials.

**Remote compatibility acceptance scenario:** Given an incompatible provider or path-dependent integration, the Session
reports the specific limit before the affected turn, without silently substituting a provider or billing method,
omitting required tools, or moving project operations to laptop files.

- **Claude CLI steering:** Text Steering Messages reach the active Claude CLI turn, including turns with only native
  tools. Each message stays pending until Claude acknowledges it, then enters history once. Up recalls the latest
  pending message; Esc recalls pending messages and stops the turn.
  Future and open questions: provider-specific prompt or temperature tuning where it materially improves behavior, and
  provider support documented in terms of current configuration.

**Acceptance scenarios:**

- When the user changes a model, the Session and workflow stay the same and the model is visible across clients.
- Given no personal presets, Model Presets lists all five bundled choices with their models and required access.
- Given a personal preset with a bundled name, the personal definition takes effect in full.
- Given `Unexpected EOF` followed by a successful retry, the user sees the interruption and retry progress, then the
  answer, with completed tools kept.
- Given retries run out, the notice states the retry count and how to try again; history stays available.
- Given an authentication or quota failure, the user sees a clear notice for that failure.
- Given Validation Repair Engineer without its own model, repair uses Engineer's model and thinking level.
- Given a CLI backend without its executable or sign-in, the first turn shows that backend's setup action.
- Given an active Claude CLI turn, text steering reaches Claude before its next model step and appears once in history.
- Given Claude CLI finishes its response and closes stdout with steering still pending, RunWield settles the turn and
  keeps the unacknowledged steering available for the next turn.

### Installation and updates

**Requirement: Supported development runtime.** Local source, test, build, and release commands accept any stable
Bun in the supported range. CI and release artifacts use one exact Bun version for repeatable builds. Release source
checks install the real Stable Mnemoteca with checksum-verified native dependencies; an unavailable dependency download
fails setup rather than skipping Work Record integration checks.

- Given a stable Bun in the supported range other than the CI version, local commands and the full test suite pass.
- Given a Bun outside the supported range or another runtime, the check stops with the required range and detected runtime.

**Scope and maturity:** Current Linux/macOS shell installation and Candidate release baseline. The public macOS tap
provides RunWield and Mnemoteca packages. Windows releases and checks, including WinGet manifest preparation and
submission, are paused by owner decision. Existing Windows assets and runtime code remain available. Runtime layout
changes during upgrades follow [Work protection](#work-protection).

Remote runtime preparation follows the [qualified matrix and scope](#remote-connection).

**Requirement: Install through a shell installer or a package manager.** Users install RunWield as a standalone binary
with the shell installer or through the public `gandazgul/tap/wld` macOS formula. The retained packaging capability
includes the `Gandazgul.RunWield` WinGet package for Windows x64. `wld update` and `wld upgrade` update shell installs and print the
package-manager command for package-managed installs. Public docs distinguish available packages from paused or pending
listings.

For a `wld remote` development bundle, build the launcher and Linux artifacts explicitly from the same unchanged
checkout and compiler. A connection never compiles on demand or substitutes a released binary for
a missing development artifact. The launcher verifies matching build/protocol identity, human-readable `VERSION`, and
artifact checksum, then privately stages and preflights the executable on the remote host. An interrupted stage is
repaired on a later connection. It does not run the personal installer, change the remote profile or a package-managed
installation, or start a personal profile.

Homebrew:

- `gandazgul/tap/wld` for macOS Apple Silicon and Intel, and an independent `gandazgul/tap/mnemoteca`;
- package dependencies for Mnemoteca, Cymbal, Ketch (from Homebrew Core), agent-browser, and Git;
- Mnemoteca model setup and browser setup as first-use actions;
- Stable package installs update through the package manager; Candidate and exact-version installer options apply to
  shell installs.

WinGet (retained packaging capability; publication and checks paused):

- Windows x64 ZIP assets with `wld.exe`, package metadata, helper executables, and license notices;
- pinned helper URLs and SHA-256 values, with Git for Windows as a package dependency;
- bundled helpers available to RunWield and its child processes, with the global `PATH` unchanged;
- model and browser payloads downloaded to per-user locations at first use;
- `https://runwield.dev/privacy/` as the package `PrivacyUrl`;
- Stable manifests only. Automatic submission to `microsoft/winget-pkgs` is paused until the owner resumes it; while
  paused, releases prepare manifest artifacts.

**Requirement: Preserve independent Homebrew packages.** A RunWield release changes only its own formula and package
metadata. It qualifies against the tap's existing Mnemoteca formula, verifies the installed dependency version against
the manifest, and preserves independently owned formula bytes and manifest values. Publication uses the same tap base
that passed qualification. A concurrent update rejects the ordinary push; recovery takes a fresh snapshot and repeats
qualification without changing released asset bytes. Candidate checks use disposable copies and never update the Stable
tap. Source prevention and a repair of previously published dependency metadata are separate outcomes.

**Requirement: Honor the displayed Candidate update default.** For shell installs, `wld update --rc` and
`wld upgrade --rc` accept Enter at `[Y/n]` as Yes, and `y` or `yes` in any case. Any other answer, including
end-of-input, cancels before download. `--yes` skips the question.

**Requirement: Find Bash on Windows.** Native Windows Agent Bash commands use `shellPath` when it is set. Otherwise
RunWield finds system-wide and per-user Git for Windows, custom Git installations whose `cmd` directory is on `PATH`,
and Bash on `PATH`. A missing Bash is reported as an installation prerequisite.

**Requirement: Isolate Candidate stabilization from feature work.** Maintainers cut RC1 from an explicitly confirmed
commit and stabilize later Candidates on the series' Release Branch with reviewed release fixes, while feature work
continues on `main`. Stable promotion uses the exact tested Candidate.

**Requirement: Qualify packages before publication and keep published bytes.** Candidate and Stable releases pass
native Linux/macOS archive and macOS Homebrew package checks before GitHub publication; a failed or timed-out check blocks
publication. Candidate checks leave Stable channels unchanged. Package recovery keeps the released tag and asset bytes,
verifies the existing assets, and resumes package publication. Missing or inconsistent assets stop publication.
Workspace runtime packaging waits for the final server manifest and its imports; it does not bundle an intermediate
manifest placeholder. Unix archives include the source license notice; new MIT release publication rejects a missing
or incorrect notice while recovery preserves already published bytes.

**Acceptance scenarios:**

- Given a Homebrew-owned `wld`, `wld update` prints `brew upgrade gandazgul/tap/wld`; given a WinGet-owned `wld`, it
  prints `winget upgrade --id Gandazgul.RunWield --exact`.
- Given a standalone Unix install, `wld update` uses the tag-pinned shell installer.
- Given a loose Windows executable, `wld update` gives Windows package guidance.
- Given missing helpers in a package install, RunWield tells the user to repair the package.
- Given a new Homebrew install, Ketch comes from Homebrew Core.
- Given a tap with an independently updated Mnemoteca package and stale or absent local dependency inputs, a RunWield
  release updates only wld and its owned metadata; Mnemoteca and unrelated content remain unchanged.
- Given an installed Mnemoteca version that differs from the qualified manifest, the package check fails.
- Given a tap update after qualification, publication rejects the stale attempt without overwriting remote content.
  A retry qualifies a fresh snapshot and preserves the independent update.
- Given a source fix for dependency ownership, public repair remains pending until the separate verified tap change
  reaches its remote branch.
- Given a release while Windows publication is paused, it publishes only Linux/macOS assets, runs no Windows jobs,
  and prepares no WinGet manifests. Existing Windows releases remain unchanged.
- Given an available Candidate, Enter or Yes starts the update; No or Ctrl-D cancels it.
- Given Git under `%LOCALAPPDATA%/Programs/Git`, an Agent creates a branch through Bash without `shellPath`.
- Given RC1, the Candidate tag and new Release Branch point to the same committed source.
- Given feature work on `main` and a fix on the Release Branch, the next Candidate contains the fix and excludes the
  feature work.
- Given a tested Candidate and an advanced Release Branch, Stable uses the tested commit.
- Given a failed package check, no GitHub Release is created.
- Given a new MIT release archive with a missing or incorrect license notice, publication is blocked.
- Given an Astro server entry whose manifest is still being written, Workspace runtime packaging waits for the final
  manifest before it invokes the bundler.
- Given Stable assets published and a failed tap publication, recovery reuses the verified assets and the tag.
- Given a native Windows package check, the packaged Agent creates a Git branch and the Dashboard stream completes.

**Requirement: Prepare RunWield automatically.** Supply the remote runtime and helpers privately. A matching local Linux
artifact beside the launcher takes priority, including for release-tagged launchers. Otherwise, released launchers
obtain their exact VERSION-tagged Linux archive. Development launchers use `bin/remote-build/wld-launcher` with adjacent matching GNU target files and
`.build.json` files. Both supply pinned `cymbal` and `ketch` binaries and MIT notices privately; no system helper
installation or remote personal installer is required. Mnemoteca runs on the laptop.

The laptop checks the server before cache access, downloads, or transfers. Servers need glibc Linux x86-64 or ARM64,
`python3`, `sshfs`, `fuse3`, a usable `/dev/fuse` character device, writable private cache storage, and OpenSSH with
terminal allocation, TCP forwarding, and Unix-socket forwarding. Git is optional for a non-Git directory. Unsupported
systems fail explicitly; missing packages receive distribution-specific install guidance.

Verified release archives and helper archives with their notices stay in laptop `~/.cache/runwield/remote/`, outside the
personal mount. A verified current VERSION replaces older laptop runtime versions. Server executables stay under
`~/.cache/runwield/runtime/<buildId>/<triple>/<binary-sha256>/`; helpers stay under
`~/.cache/runwield/helpers/<name>/<version>/<triple>/<archive-sha256>/`. Server entries are retained across versions.
Preparation verifies, repairs, and reuses these private entries. The supervisor checks helper digests and puts private
helper directories first on its process tree's `PATH`. Profiles, system packages, and `/usr/local/bin` are unchanged.
A warm laptop can reconnect or populate an empty server cache without GitHub or server internet access. The remote
view does not check for launcher updates; the laptop owns its runtime version.

**Requirement: Gate releases on native SSH packaging.** Before publication, both Linux native-package checks connect the
candidate archive through real SSH and SSHFS, read a remote-only file through a synthetic model turn, and confirm
laptop-owned history and owned-process cleanup. A qualification-only branch dispatch cannot publish or promote assets.
The tested platform/provider matrix is defined in [Remote connection](#remote-connection).

**Acceptance scenarios:**

- Given a matching development bundle and a supported remote Linux host, connecting transfers or reuses a verified
  executable, mounts the laptop personal root, and opens the normal remote TUI for conversation turns. It does not
  initialize a remote personal profile or create a saved Session before the first message.
- Given a supported host without RunWield but with its system prerequisites, connection prepares the runtime and
  helpers without profile copying, a remote provider login, or changes to profiles or package-managed installations.
  Subsequent connections use verified laptop caches even without GitHub access or a populated server cache.
- Given a missing or mismatched artifact, incompatible executable, or missing remote prerequisite, connection fails with
  the cause rather than compiling, using another version, or starting a Session. A later attempt can repair an
  interrupted private staging file without overwriting a package-managed install.
- Given an unpublished release tag and a matching local bundle, connection uses that bundle without a release download.
- Given a damaged private helper at runtime startup, startup stops with reconnect guidance. Reconnect repairs it
  without a system installation.

### Remote connection

**Scope and maturity:** Connected remote development for an individual developer with an existing laptop RunWield setup
and SSH access to a trusted development server. The qualified live combination is **macOS arm64 laptop → Fedora Server
x64 (`sct`), `openai-codex/gpt-5.6-luna` through Pi**. Linux ARM64 remote runtimes are supported through the native SSH
release gate with a **synthetic provider**, not a real-provider ARM64 journey. Other glibc distributions with the stated
prerequisites are expected to work but are untested. This matrix does not qualify other providers or laptop platforms.
[Qualification evidence](https://github.com/RunWield/runwield/blob/45b2519efcd0b3f96f299a6c3efb572fc835fbff/docs/plans/remote-ssh-development/manual-qa.md#third-owner-packet-drop-and-real-saved-continuation-2026-10-30)
keeps original build identities, affected-path reruns, historical failures, and remaining validation limits separate.
It is not publication or proof that every recovery path is mature.

**Included:** Remote TUI, folders or home, automatic private runtime setup, laptop personal data, remote project tools,
local browser review, connected-only work, and saved Session resume. There is no second personal setup or saved remote
personal profile. Personal ownership follows [customization](#agent-and-skill-customization),
[models](#models-and-providers), [Memory and project identity](#project-context-and-initialization), and
[Session continuity](#session-continuity); project files, project settings, Git, worktrees, and execution runtime stay on the execution host. Remote source entering prompts or review is not a synchronized laptop checkout.

**Requirement: Use the personal Plan Store over SSH.** An individual developer can start `wld` over SSH and use the same personal
Plans and Work Records as on their laptop. The source checkout and Git operations stay on the execution machine.
For example, the developer approves a Plan remotely, reconnects, and reads the same approval and history by
Project ID and Plan ID locally. If the selected store disconnects, its next write cannot create a second store
in the remote account. [Plan Store decision](../adr/017-remote-ssh-local-personal-authority.md#plan-store-access-from-ssh)

**Acceptance scenarios:**

- Given one writing host, the developer can approve a Plan and save a Work Record through the mount. The laptop can look up the same record and milestone by stable ID without its own checkout.
- Given a disconnected store, operations preserve existing records. After reconnect, a retry of the same recording uses the same Work Record ID.
- Given an existing Linux SSH shell, an explicitly mounted personal store, and its owner, `wld wr retry` and `wld wr read` use the same records. A fresh invocation with a missing mount fails before opening a store.
- The individual SSHFS trial supports one writing machine at a time. A simultaneous writer on another machine can acquire the same advisory lock.

**Not included:** Unattended execution, source synchronization, a required laptop checkout, multi-user collaboration,
remote ACP clients, migration of an existing local Session to another checkout, automatic installation of every project
dependency, or hostile-server isolation. **Deferred/unsupported:** Windows laptops, the Claude CLI backend, remote `/sleep`, remote ACP, direct server browser review (`wld review`, `wld plans ui`), and hosted
Workspace registration. Remote `/sleep` reports its limit without maintenance; see
[project context](#project-context-and-initialization).

```sh
wld remote sct:~/my-awesome-project
wld remote sct
wld remote sessions
```

The last command reads laptop history without SSH; connect and use `/resume` to continue. See
[Session continuity](#session-continuity) for images, history, and saved workflow continuation.

**Requirement: Open the requested remote location.** `wld remote <host>[:<directory>]` uses OpenSSH aliases or hostnames
and preserves configured user, key, port, jump-host, and host-verification behavior. The default is the remote account’s
home. Relative paths and `~` refer to that account. Paths are data, not shell commands. The remote TUI shows host and
canonical directory. Git is optional; a symlink or worktree resolves canonically. An invalid or inaccessible target
fails clearly without creating it or silently using another directory. Project identity follows the
[remote project locator](#project-context-and-initialization), separate from execution cwd.

**Requirement: Use the connected terminal size.** The remote TUI uses the laptop terminal's full width and height at
startup. Resizing the terminal updates the remote layout without reconnecting.

**Acceptance scenario:** Given a 180-column, 54-row terminal, the remote TUI uses that size. When the terminal changes
to 212 columns and 62 rows, the connected TUI updates to that size.

**Connection prerequisites:** Follow [automatic private runtime preparation](#installation-and-updates), which owns
exact version/build/protocol/checksum checks, prerequisites, caches, and staging repair. A release uses its exact
VERSION archive; a development launcher needs an explicit matching bundle, never on-demand compilation.

**Requirement: Disclose broad laptop-account access.** At connection, warn that stock SFTP allows a trusted remote host
broad access to files permitted by the laptop account, not just the mounted full `~/.wld`, which includes credentials.
A private mount and Agent instructions express intended scope, not a sandbox, credential confinement, hostile-server
isolation, or forensic erasure. [Personal-resource edits](#agent-and-skill-customization) use laptop files directly.
Installed tools and project-owned state can remain on the server after exit, but no separate saved personal profile is
required there.

**Requirement: Complete normal Core work remotely.** Reads, edits, shell commands, code search, builds, tests, planning,
isolated execution, validation, repair, and publication use the remote project and environment, not a shell-only path
with other tools operating on the laptop. Apply normal [delivery](#execution-validation-and-recovery) and
[work-protection](#work-protection) rules. Permissions and external prerequisites still apply. RunWield does not supply
laptop Git credentials to remote Git or implicitly configure their use. Broad trusted-host SFTP file access still
applies; this is not credential confinement.

**Requirement: Review remote work locally.** Plan and Code Review show actual remote artifacts in the laptop browser
and return decisions to the same live Session without manual tunnels or a public review server. One loopback forward in
the main SSH connection reaches the remote host through its private `review.sock`. Closing the browser leaves review
pending and SSH connected. TUI actions reopen the same URL, including the Code Review sidebar action. The common
[Plan Review](#plan-review) and [Code Review](#code-review-gate) rules own conversation, revisions, approval, token
authorization, and revision-safe decisions.

TUI links and artifact actions use the remote `BrowserPort` through authenticated `/browser/open`. It permits this
connection’s review origin and public HTTP/HTTPS links, not other laptop services. Expanded files and diffs, images,
uploads, and polling reach the remote review host. Built-in Guided Review runs in memory in the remote view with the
remote worktree and laptop model bridge; it creates no saved remote Session. An explicit
`RUNWIELD_GUIDED_REVIEW_COMMAND` keeps its configured remote subprocess behavior. A successful custom command may
close unused prompt input; preserve its output rather than report a broken pipe. Failed commands retain their exit
failure and diagnostic output. Built-in jobs still require complete prompt delivery.

**Requirement: Do not continue unattended.** Normal exit stops the remote TUI and active RunWield-owned work.
Unexpected laptop or network loss stops new work and cancels owned active processes when detected, without requiring a
final laptop stop request. No detached Agent or Agent-started server continues or restarts automatically. The supervisor
tracks descendants, including detached subprocesses and adopted orphans after a forced TUI kill, independently of a
blocked save thread. Unrelated processes must survive. Laptop MCP shutdown and no-replay semantics follow
[customization](#agent-and-skill-customization); uncertain edits and publication follow
[workflow recovery](#workflow-completion-and-automatic-recovery).

**Cleanup limits:** Instant network-loss detection and rollback of completed effects are not promised. Cleanup covers
process descendants, not work handed to another service (`systemd-run`, a container daemon, `at`, an existing `tmux`
server, or a remote API), or work under another user. The supervisor must remain alive: SIGKILL or the out-of-memory
killer can leave work running. A descendant that survives the cleanup deadline is reported as termination unconfirmed,
not success. Exited adopted orphans can appear as `<defunct>` until connection end; the supervisor does not reap
Bun-owned child statuses. A best-effort stop request alone does not establish connected-only operation. Interrupted
setup preserves profile, project files, and verified caches; a reconnect repairs private staging. A stalled kernel mount
operation can leave a sealed private root after its live mount is detached; RunWield does not claim uncertain directory
removal as completed cleanup.

**Acceptance scenarios:**

- Given an SSH alias and an existing directory, connection shows the canonical remote directory and the broad
  laptop-account access notice. Reads, edits, and commands use remote files, not a same-named laptop folder.
- Given a remote home outside Git, omitting the path opens that home without inventing a repository. Connection and an
  empty composer create no saved Session; [Session continuity](#session-continuity) owns first-message persistence.
- Given a missing path, denied SSH access, missing `python3`, unsupported OS/CPU, incompatible executable, or mismatched
  artifact, startup fails with the cause and no target creation or fallback. Unsupported servers fail before artifact
  access; prerequisite guidance precedes transfer. [Installation](#installation-and-updates) owns private staging repair.
- Given warm verified caches or a damaged private helper, reconnect reuses or repairs private entries without system
  installation or a profile change; it can populate an empty server cache without GitHub access.
- Given a remote-only project, the user completes planning, browser review, isolated execution, validation, AI review
  and any repair, Code Review, and confirmed publication without a laptop checkout or a second personal setup. Every
  project effect and validation command runs remotely; laptop Session history records the results. Advertised supported
  combinations must pass the data-scope, wrong-machine, review, provider, and disconnect scenarios, not just chat.
- Given Plan or Code Review, the laptop browser shows remote content and sends approval or feedback to the same
  Session. Browser close and TUI reopen preserve the pending wait and URL. Conversation and revision keep that URL;
  explanation alone keeps reviewed content unchanged, while changed content produces a revision.
- Given remote Code Review, expanded files, images, uploads, and polling reach the remote host. In-memory Guided Review
  reads its remote worktree through the laptop model and creates no saved remote Session.
- Given a custom Guided Review command that closes stdin before consuming a large prompt, a successful exit preserves
  its output, while a failed exit reports its diagnostic. Built-in review jobs reject incomplete prompt delivery.
- Given a non-Git home or missing project build dependencies, ordinary non-Git behavior or specific prerequisite
  guidance applies. RunWield neither invents a repository nor validates on the laptop.
- Given an active Agent, a long-running owned subprocess, and an Agent-started server, normal exit stops them and
  retains saved work. No background Agent or server remains active.
- Given normal exit during a healthy personal-mount storage check, shutdown lets the bounded check settle before
  unmounting and removes the private mount root without reporting cleanup uncertainty. A timed-out kernel request
  still keeps the sealed root and reports cleanup uncertainty.
- Given abrupt laptop or network loss, detected loss stops owned work without a final client message, including
  detached descendants and orphans of a force-killed TUI. Unrelated server processes remain running. Unconfirmed
  termination is reported honestly within the cleanup limits above.

### Work protection

**Scope and maturity:** Current baseline. Additional command and governance controls are open questions.

**Requirement: Enter project runtime state safely.** Passive Plan readers check runtime authority without migration,
repair, writes, or writer-lock probes. Fresh Projects need no storage; unmigrated or interrupted authority leaves
workflow details pending without combining old and new stores. Adopted authority remains readable when legacy recovery
input returns. Path resolution alone is not permission to read runtime state.
If publication removes a linked checkout during its Git evidence read, inspection leaves details pending until a fresh
read establishes current authority. Git failures for an existing checkout remain visible errors.

Deliberate actions enter runtime state before mutation locks or writes. Ordinary local execution and manual SSH
execution adopt checkout runtime into the executing account's `~/.wld/projects/<projectId>/`, including unfinished
publications and saved repairs. Explicit managed-remote entry retains its versioned layout and laptop-owner boundary;
it cannot fall through to ordinary-account adoption. Unsafe layouts receive a retryable refusal with the reason and
safe paths, and all user work stays in place. Adoption is one-way; after it, use only the new version. Each action entry
rechecks changed runtime evidence independently of earlier reads. Nested inspection reuse ends with its operation;
new requests see newly tracked runtime paths, attached worktrees, and changed files. See
[ADR-016](../adr/016-project-runtime-state-under-wld-internal.md).

**Requirement: Keep adopted Projects usable after relocation.** Moving or renaming a primary checkout, including
leaving a symlink at its former location, must not prevent Plan reads or `load-plan` solely because the completed
layout marker records the previous path. Passive reads use the current checkout without writes. Action entry refreshes
the marker under its existing lock, preserving workflow state and checking current runtime authority as usual.
Before inspecting a retained execution checkout, including an Epic child's checkout, action entry repairs stale
initialized-submodule back-pointers caused by relocation. Working files, staged changes, branches, and commits survive;
a pointer to another existing checkout is preserved and reported as a conflict.

Doctor shares runtime safety inspections only within each passive scan. Each scan, including verification after
repairs, starts with fresh evidence even inside an existing read operation. Reuse ends before repairs or external
validation work; it does not cache Plan contents, admit writers, or replace any required validation before publication.

**Requirement: Keep ordinary runtime in home storage.** Controller records, secrets, indexes, migration receipts,
registries, staging, delivery evidence, diagnostics, backups, journals, and locks have explicit personal, repository,
and checkout owners in the home Project tree. Linked worktrees share repository resources; linked clones retain
separate attempts and Git authority. Copy verification and durable path publication precede retirement of unchanged
sources. Retirement checkpoints cover batches of files. After an interruption, relocation verifies the published
copies for files retired since the last checkpoint before continuing. Dirty fallback worktrees and repair clones
remain usable by Git. Normal external worktrees keep their paths.
No runtime marker, alias, or internal directory remains under project `.wld/`. Unavailable home access preserves work
and reports the prerequisite. Runtime relocation does not import canonical Plans or Work Records.

**Requirement: Reconcile leftovers automatically.** When a Plan is selected, RunWield reconciles files recreated by
older processes, stale runtime records, and concurrent migrations. Current progress, review decisions, and
publications stay authoritative, and original files stay recoverable.

**Requirement: Keep Project Runtime State out of repository changes.** The managed `.gitignore` block contains
`.wld/internal/`. User `.wld/settings.json`, `.wld/agents/`, `.wld/skills/`, and `.wld/prompts/` stay normal repository
content. When Git tracks or stages runtime state, or newly published history contains it, Core refuses checkpoint and
publication and reports safe cleanup paths. Core reports a broad user-written `.wld/` ignore rule, because it also hides
configuration, once per Project and change; `wld doctor` reports all current issues.

**Requirement: Preserve user work and require deliberate destructive actions.** Users keep control of their work
through reviewed intent, isolated execution, recoverable baselines, validation, independent review, optional Code
Review, and delivery checks. Shell guardrails respect the user's permissions and project instructions. Local browser
access is private by default; shared review uses explicit access.

Worktrees, branches, and Plan files can contain user work. Automatic cleanup requires proof that nothing can be lost;
otherwise the user decides. Unclaimed worktrees are kept. Settled journals, stale locks, and obsolete internal records
are RunWield's to clean automatically.

Open product questions:

- When does requiring a clean checkout protect user work enough to justify interrupting execution?
- What further controls over dangerous commands do users need beyond their project instructions?
- Is architecture governance useful as a dedicated workflow or as an optional policy?

**Acceptance scenarios:**

- Given ordinary runtime in primary and linked checkouts, entry moves every item into its home owner, preserves
  configuration bytes and legacy Plan authority, and leaves both checkout internal roots absent.
- Given a crash after copying, verification, Git repair, mapping publication, or source retirement, a fresh process
  resumes the same transfer without losing bytes, resetting review decisions, or advancing delivery proof.
- Given a held legacy controller, registry, Plan, or Work Record lock, cutover preserves source work until the writer
  settles. Competing migrations converge on one home authority.
- Given a dirty fallback worktree or publication repair clone, relocation preserves HEAD, index, unstaged and untracked
  work; registered worktrees remain registered and normal publication can resume.
- Given manual SSH environment variables, ordinary execution still selects that account's home. Given explicit managed
  ownership, it retains its admitted mode and does not adopt the ordinary personal store.

- Given untracked runtime state and changed user `.wld` configuration, checkpoints and publications include the
  configuration and leave runtime state out.
- Given runtime state already tracked or staged, Core refuses with safe paths and keeps the worktree, index, files, and
  refs.
- Given an adopted primary checkout moved with or without a compatibility symlink, passive Plan reads succeed
  without changing runtime files; the next action refreshes its saved location and preserves controller, registry,
  and transition state. Both the new path and a retained alias reach the same runtime authority.
- Given an implemented Epic child with initialized nested submodules after the primary checkout moves to a different
  folder depth, retrying validation repairs missing Git back-pointers before inspecting changes. Uncommitted submodule
  edits and the execution baseline remain intact; passive inspection does not repair Git metadata.
- Given a long-running process, a newly staged secret or attached worktree is detected at the next entry.
- Given a broad `.wld/` ignore rule, Core keeps it and reports what it hides.
- Given eligible 0.10 state, `wld plans doctor --check` reports pending adoption without writes or lock probes; Doctor repair
  adopts it once.
- Given an interrupted migration, passive inspection reports pending without joining partly moved stores or resuming
  the journal. The owning action resumes guarded migration.
- Given adoption completed by another writer during entry, Core rechecks authority under the migration lock before
  refusing a conflict; valid current locks remain intact, and genuine authority conflicts still block entry.
- Given adoption completes during passive inspection, Core rechecks changed marker evidence without writes or lock
  probes; valid current locks remain intact, and unmatched authorities still produce a conflict.
- Given publication removes a linked checkout between its filesystem check and Git read, passive polling waits for
  fresh evidence and then reads the remaining registry. A damaged index in an existing checkout still reports failure.
- Given adopted state with returning legacy files, passive reads keep current authority without recovery; selecting a
  Plan performs required recovery and preserves current decisions.
- Given a symlink escape, newer marker, identity conflict, or unreadable registry, passive reads keep the specific
  diagnostic rather than reporting an authoritative empty catalog.
- Given runtime evidence changes between Doctor scans inside one caller operation, the next scan detects newly
  introduced symlinks, unsupported markers, or tracked runtime paths without changing files. Post-repair verification
  reads fresh authority, and interrupted or failed scans leave no reusable inspection results.
- Given unfinished 0.10 publication, adoption keeps the publication copies and repairs, and publication resumes.
- Given an unsafe layout, Doctor keeps all named paths and explains the conflict.
- Given files recreated by an older RunWield process, selecting a Plan reconciles them while current progress and
  decisions stay authoritative.
- Given ordinary symlinks in the repository, publication keeps them as Git content.
- Given a legacy collaboration secret in a linked checkout, entry adopts it into the primary store.
- Given Git tracks a collaboration secret, Doctor names the path and explains untracking, history removal, and
  rotation, without printing the secret.
- Given an unclaimed worktree without proof of disposability, it stays until the user decides.
- When recovery would reset changes or delete unmerged work, the user confirms first.

### Session continuity

**Proposed change:** [Simple Sessions and Permissive Reconnection](simple-sessions-prd.md) replaces exclusive Session
writer admission and automatic cross-surface synchronization with warning-only concurrency. It also requires ACP
work to survive client disconnects. The requirements below describe the existing baseline until implementation
reconciles them with that proposal.

**Scope and maturity:** Current shared Session baseline; reliable end-to-end continuation remains required wherever gaps
exist. Remote history, images, workflow context, segment rollover, and connected resume use laptop authority. Offline
history is separate from local-client continuation. [Remote connection](#remote-connection) owns the tested matrix and
browser transport; that transport does not change Session continuity or review decisions.

Runtime boundaries are in [ADR-010](../adr/010-session-runtime-sibling-adapters-and-acp.md); storage and synchronization are in [ADR-014](../adr/014-file-authoritative-session-bundles.md).

**Requirement: Project move and linked-clone continuity.** After deliberate entry verifies a moved checkout or accepts a
clone link, fresh processes discover the same local Sessions through their original storage locators. History, legacy
Project and Session IDs, segments, committed generations, Plan Associations, settings, and archive state remain intact.
Continuation uses a verified current checkout for tools and historical cwd for transcript validation. An active execution
or repair segment retains its existing execution binding until normal workflow recovery authorizes a change.
Plan publication keeps the verified Project owner throughout delivery, including after cleanup removes a linked
execution checkout. An independently admitted submodule keeps its own Project and Plans inside a superproject.
Without a selected checkout, a planning segment keeps its recorded worktree cwd; its storage Project's root does not
replace that cwd. A planning segment recorded at the Project root follows that root's verified move binding.

Locator admission waits for existing Session writers to settle without replacing their native lock files. Conflicting
Session identities and missing established stores remain unavailable rather than creating replacement history. Passive
inspection never publishes bindings. Pending/declined clone choices, foreign owners, remote locators, reused roots, and
retargeted aliases do not grant access. Moves without prior identity/root evidence cannot infer history ownership.

**Move/link acceptance scenarios:**

- Given a saved Git or non-Git Session and admitted identity, moving the Project and entering it again lets a fresh
  process list and append to that same Session. Its prior transcript bytes and original bundle/lock remain unchanged.
- Given separate histories in two clones, accepting their link exposes both original Sessions without merging IDs,
  settings, writer ownership, or Git execution attempts. Explicit Core-ID and Pi-ID resume use the accepted membership.
  Declining keeps their histories separate.
- Given a Session created between successive admitted moves, resume and adoption use the current checkout while
  preserving its intermediate historical cwd, original storage path, and transcript bytes.
- Given a planning segment recorded in a worktree but stored under the primary Project, adoption and repair rollover
  retain the worktree cwd. Adopting a Project-root planning segment after a verified move uses the moved root.
- Given a Session resumed during worktree execution, resuming Plan validation through publication and cleanup presents
  verified delivery in that Session and leaves it ready for the next message in the primary checkout.
- Given an active writer during move admission, the binding waits without blocking the writer's own Project entry.
  After settlement, retry resolves the original bundle; aliases contend on its same native writer lock.
- Given Workspace relinking, registration retains its ID and enabled/disabled/removed policy. Removing Workspace SQLite
  leaves intact Core Sessions listable and writable; explicit re-registration restores browser visibility.

**Requirement: Continue the same saved work across clients.** Users work with several independent Sessions through
the TUI, ACP, and Workspace. Each Session keeps its project, conversation, selected Agent and model, and workflow
context. Starting, loading, sending, canceling, and reviewing history behave the same on every client. The same
developer can leave an idle TUI open, continue from a phone, and return to the new conversation; an open screen is a
view of the Session.

Required outcomes:

- a new Session enters history and the project runtime with its first submitted message;
- the planning Session chooser labels each Session with its title, or its first meaningful user message, and lists
  Sessions that have one of them; selecting a label continues that Session even when two labels match;
- the owner reopens and continues saved Sessions directly, with local use independent of Workspace registration;
- open surfaces update when another surface saves work, and unsent drafts stay;
- a long conversation or a completed Plan accepts the next user message;
- a retried submission after a connection failure runs once;
- automatic workflow and repair handoffs keep the original request as context, without repeating it as a new user
  message;
- running work continues when a browser leaves or reloads;
- after a process failure, saved history stays available with a clear next action, and unfinished work waits for the
  user's choice;
- Plan review and execution use the current Plan and the user's explicit approvals; see
  [Plan review](#plan-review) for `/plan-review`;
- saved [Named Invocation](#agent-and-skill-customization) expansions continue through follow-up, compaction, and
  resume;
- intact local Sessions stay usable through TUI and ACP when Workspace registration or pairing is rebuilt.

Current source desktop and HTTP adapters share Core history and continuation owners. Saved-history reads expose
verified committed segments and current configuration without provider access or Agent/MCP activation. Initialized
reads do not claim a writer or modify evidence; generation bootstrap/recovery uses existing Core checks. Each managed
operation hydrates fresh saved settings before deliberate selections. Reversible archive preserves durable identity,
transcript, and Plan Associations; opening or continuing archived work does not Unarchive it.

**Local continuation acceptance scenarios (source evidence):**

- Without provider setup, list saved names and page committed history/configuration. A newer committed generation
  invalidates an older history cursor; refresh instead of mixing generations.
- Retry an accepted continuation with identical receipt identity/content, including in a later ACP process: the
  recorded outcome yields one committed user message and one provider turn. Reusing that identity for different input
  fails. Current Project admission still applies, and preflight refusal does not consume acceptance.
- With ACP and a separate Runtime process using TUI ownership, continue the same durable Session from each, preserve
  current Agent/model/thinking and images, and enforce one writer per operation. Cross-owner answer/steer/cancel uses
  the existing live connection. This harness is not evidence of a manual real-TUI journey.
- Observe retained Background Tasks after the foreground response. A snapshot gap refreshes committed evidence without
  repeated prompts or duplicate messages; Stop can settle retained work without a pending foreground Promise.
- Run several desktop Sessions in one Project and across Projects. Switching views preserves each operation and
  pending question; another client still cannot become a second writer for the same operation.
- Reattach a view after close or renderer failure. Refresh current history, questions, staged configuration, and Core
  queued messages; do not replace newer evidence with a delayed response or append committed live output twice.
- Restore persisted unsent intent after process loss. Read receipt evidence first; only deliberate Send can submit
  input with no receipt under its original identity. Unknown outcomes require new deliberate continuation input.

Client-local queued drafts are unsent intent, not durable accepted work. Desktop persists text, images, queues, and
request identity privately; this store grants no writer authority. Parallel desktop bindings preserve independent
Project/Session identity, questions, configuration, and observations while views change or close. Core still admits
only one writer per operation. Local recovery re-admits bindings and reads receipts; it does not execute saved intent.
Desktop retention, Quit choices, preferences, and evidence limits belong to
[Desktop Workspace](runwield-workspace-prd.md#desktop-workspace). The
[window/process source evidence](../desktop-workbench-contract.md#window-and-process-source-evidence) does not establish
installed-app or manual headed acceptance. Ordinary local ACP history stays independent of Workspace
registration/SQLite. Desktop bounds and extension schemas belong to the
[Session contract](../desktop-workbench-contract.md#workspace-session-protocol-version-1).

**Requirement: Resolve project aliases consistently.** Opening a project through a symlink uses the same Session
identity and history as opening its canonical directory. An exact canonical project match takes precedence over
registered ancestor directories; genuinely conflicting project identities remain blocked.

Given a registered project and registered parent directories, starting or resuming through a symlink to the project
selects that project's Sessions without a locator conflict. An unregistered nested directory does not gain access to
the parent's Sessions through this rule.

**Requirement: Export or share the complete Session.** `/export` writes every committed Session Transcript Segment in
order, with Session identity, name, project path, timestamps, artifacts, and Plan Associations. HTML is a self-contained
RunWield page with segment headings, Markdown messages, expandable tools, and collapsed thinking. JSON preserves each
segment's raw entries in a versioned `runwield.session-export` document. `.jsonl` export is retired; the command points
to `.json` instead. Reads verify all segment evidence and do not change the Session. During a turn, they include only
committed history. A new empty Session can export without creating a saved Session.

HTML escapes transcript HTML and does not load transcript resources automatically. Markdown images become links;
links allow only HTTP, HTTPS, and mailto destinations without ASCII controls or spaces. Given an assistant message
with a remote Markdown image, the export shows a link and makes no image request.

`/share` uploads HTML and JSON to one secret GitHub Gist and reports the Gist URL and an HTML preview link. Both files
include thinking and full tool output. Anyone with the link can read them. Current scope excludes in-memory Delegated
Agent, validation, and AI review transcripts and Background Task logs; results recorded in the parent transcript stay
included. This Gist path is separate from the undelivered
[Workspace snapshot sharing](runwield-workspace-prd.md#session-snapshot-sharing) and
[browser download](runwield-workspace-prd.md#session-export) capabilities.

Given a saved Session whose current repair segment is stored under its execution worktree's Session directory, resuming
that segment by its Pi transcript ID from the primary Project root continues the same stable Session. The file catalog
must prove the segment belongs to that Project before accepting a cross-root transcript path. An uncataloged transcript
in another root's Session directory remains rejected.

Given a known managed Session ID returned by ACP load, a later process can load that ID in the same Project without a
transcript path. The runtime resolves it through the canonical Session store and retains committed history. A request
for that ID from a different Project is refused. The initial transcript locator and the managed Session ID remain
separate identities; clients retain the requested wire locator and the returned durable identity.

**Requirement: Preserve local history.** Read remote history offline and reconnect to continue saved work.

Remote history stays laptop-owned but is not offered in local TUI `/resume`, ACP Session lists, Workspace project scans,
or `/load-plan`. A connected remote `/resume` requires the exact authenticated host identity. A Git Project directory
can move when trusted inspection matches its previously retained Project, repository, checkout, execution-account
home and laptop personal-owner identity. This preserves the Session namespace and native writer lock while using the
current remote cwd. Retain that identity while the original root is authorized, including Guide conversations without
a laptop Plan owner. Never infer missing historical identity after the original path disappears. Legacy and non-Git
Sessions without retained identity require the exact [remote project locator](#project-context-and-initialization).
Resume restores saved Agent,
model, workflow and tutorial context, and pending segment continuation. It checks remote workflow evidence without
starting validation, repair, or publication before the user chooses. It never repeats unfinished tool effects.

`wld remote <target>` connects without choosing a saved Session. `wld remote sessions` is a laptop-only read-only
history command. It lists saved remote Sessions by target, title, and last update without SSH. Selection replays
committed history in the normal TUI transcript renderer with no composer and no Session Writer Lock. One footer names
the target and says to connect with `wld remote <target>`, then use `/resume`. Reading remains possible with the host
offline. Opening the remote TUI alone creates no bundle, catalog record, transcript, writer lock, or writer owner; the
first message creates laptop-owned history and is saved before the model request starts.

**Requirement: Use current saved settings across remote connections.**

Each new managed operation reads fresh laptop evidence under writer authority. An idle terminal must not replace newer
saved Agent, model, or thinking settings with its older snapshot. An explicit new selection for the current operation
applies after hydration and retains the same Session ID. A lost admission reply is cancelled by its request identity,
not retried as a second creation or turn; uncertainty must not leave an idle writer held.

**Requirement: Paste laptop clipboard images with stable Session references.**

On macOS laptops, Ctrl+V in the connected remote TUI reads the current laptop clipboard image through the authenticated
connection. Only image bytes cross this boundary, not laptop file paths. The Session saves those bytes on the laptop
before the transcript records `attachment:<id>` references. Image markers remain stable in offline history and after
reconnect. Closing the connection does not fall back to the server clipboard. Project-relative image reads still use the
remote project.

**Remote conversation acceptance scenarios:**

- Given an empty remote composer, connection and exit without a message leave no saved Session. The first message
  creates history on the laptop before the provider request.
- Given a saved remote conversation with the host offline, `wld remote sessions` renders the saved transcript without a
  composer, SSH, or a writer lock, and its footer gives the target and reconnect instructions.
- Given a reconnected target, `/resume` offers only its matching Sessions. Continuing appends to the same Session with
  saved Agent and model context, without a laptop clone or repetition of earlier model requests, tools, or remote edits.
- Given a saved managed Git conversation with retained identity, renaming its remote Project and reconnecting offers
  the same Session. A competing writer cannot acquire that Session until its current operation settles. A different
  host, personal owner, Project, repository or checkout cannot list or continue it.
- Given a legacy conversation with no retained identity, moving its remote directory does not authorize history at the
  new path. The transcript remains available offline; reconnecting to its original authorized path remains supported.
- Given a saved remote Session, local TUI, ACP, Workspace, and `/load-plan` lists omit it and do not inspect its root as
  a laptop directory.
- Given an image in the macOS laptop clipboard, Ctrl+V in the remote TUI reads that current image. Submission sends its
  bytes to the laptop provider and saves stable attachment references for history and resume.
- Given an idle remote terminal and newer Agent, model, or thinking settings saved by another connection, the next
  operation uses the fresh saved settings unless the user explicitly selects a new value for that operation.
- Given a lost create/begin reply, cancellation of that admission releases any acquired writer without repeating the
  turn or creating a second Session.

#### Laptop-owned remote Session saves

**Scope and maturity:** The registered-bundle save contract serves remote conversation and delivery workflows, including
artifact registration, Plan Associations, review references, saved-record reads, and segment rollover. A successor starts
under a fresh operation without releasing the laptop’s native writer lock; stale predecessor requests are refused.
[Remote connection](#remote-connection) owns matrix qualification; the
[qualification record](https://github.com/RunWield/runwield/blob/45b2519efcd0b3f96f299a6c3efb572fc835fbff/docs/plans/remote-ssh-development/manual-qa.md) separates automated save faults from live journeys.

**Requirement: A remote append returns only after its exact bytes are saved on the laptop.**

The save bridge operates on registered laptop-owned Session bundles. Remote Pi hydrates validated laptop evidence into
an in-memory manager and creates no transcript file. Each entry waits for authenticated write-and-sync acknowledgement
under the laptop's native Session Writer Lock. Neither a mounted personal directory nor a mounted lock grants writer
access. Model, tool, workflow, and generation-publication work cannot use an unsaved record as authorization. Session
attachments stay on the laptop; vision reads receive bytes and stable references without a connection-specific path.

**Requirement: Recover save uncertainty without repeating external work.**

A save fault remains sticky for the operation, including swallowed recorder errors. A late reply cannot restore health.
Identical request retries do not duplicate entries; conflicting or stale requests are refused. Recovery discards remote
memory and reconciles laptop evidence under the existing lock. It retains complete saved entries, handles an interrupted
final append or migration from exact evidence, and never replays a model request, tool call, or external effect.
Rollover retains laptop ownership while committing predecessor evidence and successor lineage. The writer must authorize
the rollover before it can change the transcript or settle the lock.

**Acceptance scenarios:**

- Given an acknowledgement held after disk synchronization, the append and dependent model, tool, or workflow action
  remain blocked until that acknowledgement arrives.
- Given a caught metadata-save error or a timed-out save, later reads, writes, model calls, tools, and publication
  remain stopped for that manager. A fresh operation hydrates only laptop evidence, without repeating the earlier
  effect or overwriting newer saved history on reconnect.
- Given a duplicate request, the saved bytes do not change; conflicting content or an old operation cannot alter a
  successor. A rejected writer proof cannot release the current writer. A second OS process cannot acquire its held lock.
- Given a saved attachment and a fresh remote manager, vision reads use laptop bytes without a remote Session path;
  project-relative image reads still use the remote project.
- Given a remote Plan review, its artifact, Plan Association, and last-review reference are saved on the laptop. A fresh
  runtime reads those records, including records saved by another laptop operation.
- Given an execution or semantic-repair rollover, the successor is saved in the remote project's laptop Session
  directory with identity, continuation, and lineage. Resume selects that successor; history includes sealed segments.

**Qualification records:** The [Remote SSH manual QA record](https://github.com/RunWield/runwield/blob/45b2519efcd0b3f96f299a6c3efb572fc835fbff/docs/plans/remote-ssh-development/manual-qa.md) retains
conversation, image, save-bridge, workflow, and recovery evidence with original build IDs and provider limits. These
records do not extend the [qualified matrix](#remote-connection) or claim power-loss durability. Run
`bun run scripts/verify-remote-session-save.ts` for the owned-scratch SSH save qualification.

**Acceptance scenario: Choose a planning Session by its title.**

When a Plan has multiple resumable planning Sessions, `/load-plan` shows their titles from committed history. An unnamed
Session shows its first meaningful user message instead. A Session with neither is omitted. Selecting a label continues
the corresponding Session, even when two labels are the same.

**Requirement: Archive a Session without losing saved work.**

Archive is a current, reversible Session state shared by ACP and Workspace. It hides the Session from ordinary history
and TUI resume lists, not from its associated Plans. Archive and Unarchive preserve the stable Session ID, every Session
Transcript Segment, Plan Associations, and Plan and workflow state. Older Sessions without archive metadata remain
active. Direct links and explicit loading remain usable; opening or continuing an archived Session does not silently
unarchive it. Workspace Project settings provides the recovery surface through
[Archived Sessions](runwield-workspace-prd.md#project-access-and-navigation).

**Requirement: Explain OS resource failures.** Each CLI command runs under a supervisor. When the working runtime
aborts, the supervisor restores the terminal, reports a nonzero exit, and explains recognized file-descriptor, memory,
or process exhaustion on stderr. Protocol stdout stays clean. Catchable submission errors show the same guidance and
restore the draft. The supervisor forwards termination signals and returns the command's own exit status. It keeps
saved work and workflow state as they were and never replays the failed command; after the user resolves the limit,
`wld --continue` reopens the last saved Session. Unsaved input from a native abort can be lost.

**Requirement: Route attention to the latest input surface.** Notifications go to the surface (TUI, Workspace, or ACP)
of the latest accepted user input: a message, steering, a queued follow-up, or an answer. Opening a Session,
reconnecting an observer, rejected input, and automated continuation keep the current destination. Workspace-originated
turns always send an Agent-stop event at settlement. Delivery follows the destination's permission and notification
settings. ACP reports turn completion through its protocol, and only the destination surface alerts.

**Requirement: Attempt native terminal notifications.** For enabled attention events, the TUI uses Kitty OSC 99,
iTerm2 OSC 9, or titled OSC 777 for all other terminals, including Warp and unidentified terminals. Focus suppression
and the optional terminal bell apply to each protocol. Terminal and OS notification permissions still apply. A
successful write confirms only that RunWield sent the request, not that a desktop alert appeared.

**Acceptance scenario:** Given a Warp or unidentified TUI terminal that is not known to have focus, an enabled
Agent-stop event sends an OSC 777 notification with the Session name, plus a bell when enabled.

#### Native turn cancellation

**Requirement: Preserve the canceled outcome.** A canceled native Agent prompt ends any open thinking stream
and suppresses provider error and retry notices arriving after the prompt is canceled. A later prompt can
report its own provider failures. [Native Pi Session events](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-turn-control.md#native-pi-session-events)

**Requirement: Settle native Claude execution before returning to idle.** A canceled Claude CLI request reports one
canceled outcome whether it reaches launch or is canceled during startup. A malformed stream reports a backend
failure. If Claude exits before completing the turn, Session Runtime reports its observed exit code and diagnoses
authentication failures from its diagnostics. Session Runtime stops any running child and releases the turn's
resources before returning the Session to idle. On Linux and macOS, settlement also stops work left in the
owned process group after Claude exits. [Native Claude CLI execution](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-claude-cli-execution.md)

**Acceptance scenarios:**

- Given a canceled Pi turn, a provider error arriving during settlement leaves the turn canceled. A later turn in
  the same Session reports an independent provider failure.
- Given a Claude CLI turn canceled before launch or while Claude is running, the Session reports one canceled
  outcome. An already canceled request stays canceled even if its input exceeds the model window. If Claude
  launched, it has exited when the Session returns to idle.
- Given Claude exits with an authentication error before reading the request, the Session reports that failure
  with Claude's exit code, including when a diagnostic arrives before the input is accepted. An explicit
  authentication failure with no terminal result is reported even when Claude exits zero. A tool deadline is
  reported as an execution failure.
- Given Claude CLI emits an invalid terminal result, the Session reports a stream failure. Given Claude exits
  without a result or visible reply, the failure preserves its observed exit code, including zero.
- Given Claude CLI closes stdout and keeps running, the Session stops the child and reports a stream failure.
  This includes blocked replay and a final result followed by stdin closure. Given Claude exits after starting a process in its owned group on Linux or macOS, the Session
  stops that process before returning to idle. On macOS, a separate cleanup process also releases the group and
  its private handoff files if RunWield is killed.

#### Bounded model and tool loops

**Requirement: Stop runaway model and tool loops.** Each Pi-backed request has a durable budget of 100 model
requests, counting each Pi turn start, including automatic tool continuations. A provider retry counts when its next
turn starts; the retry notification is not another request. The count is recorded before each request and remains
attached to the same request when its controller-owned task resumes after failure or process restart. Automatic retries
and corrective nudges of one unfinished review also share that review's request budget; a later review round starts a
new budget. A new user instruction starts a new request budget. Stop before starting another model request once the
budget is exhausted, preserve the Session, and show the reason and a clear action to send a new instruction. Also stop
the current request when an exact tool call and result repeats three times consecutively, or an exact cycle of up to
three tool call/result pairs repeats three times. Persist only hashes of tool names, arguments, and results for this
check; never duplicate raw tool inputs or outputs into guard records. A saved stop blocks that request after Session
reopen and does not mark the Session or its enclosing workflow complete.

**Acceptance scenarios:**

- Given a model repeatedly requests the same tool with the same result, when the third identical pair completes,
  RunWield stops before another model request and records a visible, recoverable stop reason.
- Given a model repeats a cycle of two or three exact tool call/result pairs three times, when the cycle completes,
  RunWield stops before another model request and records a visible, recoverable stop reason.
- Given one request reaches 100 model requests, when a retry or process restart continues it, RunWield stops before
  request 101. A provider retry contributes one count when its next turn starts.
- Given one unfinished automatic review, when a controller retry or a regenerated corrective nudge starts another
  backend attempt, RunWield keeps the same request budget and stops before model request 101; the corrective text still
  reaches the model. A new review round or a new user instruction starts a new request.
- Given an interrupted controller-owned task is explicitly resumed after process restart, RunWield keeps its request
  ID and count even if recovery regenerates the prompt; matching text from fresh user input starts a new request.
- Given a loop guard stops a request, when the Session is reopened, the stop remains in its transcript and the user can
  send a new instruction; replaying the stopped request does not call the model or complete successfully.

#### Background tasks

**Requirement: Run bounded background work.** An Agent with shell authority starts an independent command with
`background_task`, checks its status, or cancels it by task ID while it keeps working. `delegate_agent` with
`background: true` runs an isolated read-only Background Task; a background request for write delegation fails before
launch. Background
shell starts follow the Agent's [shell command limit](#agent-and-skill-customization). Each Session runs up to five
tasks in its host process; a sixth start fails at once. Task IDs control only their own Session's tasks. Completed
status includes the outcome, with short output inline and longer output in a local log. Tasks live in their host
process and end with it.

**Requirement: Receive task results without another user message.** A completed task sends its result to the parent
Agent during its turn or starts a managed result turn when the Agent can accept one. The current specialist receives
results after the starting turn settles. Task output is information for the Agent; questions, reviews, Pair
checkpoints, Plan approval, and workflow completion keep their own authority. Normal turn settlement and browser tab
closure keep tasks running. Stop and host shutdown cancel active tasks and their late results.

**Requirement: Finish cleanly with running tasks.** The first eligible `task_completed` call while tasks run is
rejected with the running task IDs and kinds and the explanation that the next eligible call cancels them. The Agent
can wait, cancel tasks, or call again. Accepted completion suppresses pending and queued results. A cancellation is not
a test result.

**Acceptance scenarios:**

- Given planning, execution, and repair segments, `/export` includes them in order with Session Manifest facts; JSON
  preserves their raw entries and HTML shows their messages and expandable activity.
- Given a changed seal or missing transcript, export fails without publishing a partial Session.
- Given `/export out.jsonl`, the command writes nothing and explains how to use `.json`.
- Given an empty Session, export succeeds without creating Session persistence.
- Given authenticated GitHub CLI access, `/share` creates one secret Gist with HTML and JSON and prints both the Gist
  URL and its HTML preview URL; recorded parent results stay included but in-memory helper transcripts do not.
- Given a saved Session archived through ACP or Workspace, ordinary history and TUI resume omit it, its Plans link to
  it as archived, and its transcript and state are unchanged; Unarchive restores the same Session.
- Given a fresh empty composer, opening it creates no runtime state; the first submitted work does.
- Given multiple planning Sessions for a Plan, `/load-plan` shows their titles or first messages, and selecting a
  label continues that Session.
- Given an idle open TUI, when the owner sends the next message from a phone, the same Session continues and the TUI
  shows it on return.
- Given a browser reload or a follow-up to a completed Plan, history stays usable and drafts survive.
- Given a resumed Prompt Template or Skill invocation, the follow-up receives the saved expansion and earlier tools
  stay as history.
- Given a repeated submission after a connection retry, the work runs once.
- Given a repair segment saved under its execution worktree, resuming it from the Project root continues the same
  Session.
- Given exhausted file descriptors, the supervisor restores the terminal and shows the open-file guidance and the
  continuation command.
- Given a detached service that keeps stderr open, the command returns its own status.
- Given a long command started with `background_task`, the Agent continues at once, status reports the outcome, and a
  sixth task start fails.
- Given a read-only background delegate, it finishes and reports after the parent turn ends.
- Given a task that finishes after the turn, the current specialist receives the result without a user message.
- Given a pending question or review, task output waits for a safe turn and leaves the notification destination as it
  was.
- Given running tasks, the first `task_completed` is rejected with the task list; the next one cancels them and is
  accepted.
- Given Stop, active tasks and their child processes end and late results are suppressed.

### Capability-organized product requirements

**Scope and maturity:** Current bundled authoring guidance. Model compliance is not certified.

**Requirement: Write and maintain observable requirements in the user's PRDs.** Ideator, Planner, and Architect describe
capabilities in a project's PRDs through named observable requirements and representative acceptance scenarios. They
follow the user's existing document structure and label current, target, and deferred behavior. Each shared requirement
has one owner; Plans and Epics link to it and carry the verification and document updates that changed behavior needs.
Each project keeps its own document names and layout, and bounded fixes proceed without a new PRD.

PRDs hold user needs, outcomes, and scope; ADRs hold architectural decisions; Plans hold implementation; Work Records
hold delivery evidence. Scenarios guide verification; test coverage is established in Plans.

**Acceptance scenarios:**

- Given a project with one PRD, Ideator writes an agreed feature as capability requirements and scenarios within that
  PRD's convention.
- Given a changed capability, Planner or Architect links its owner, keeps unaffected behavior, and includes
  verification and PRD updates in the implementation scope.
- Given an unimplemented proposal, the revised PRD labels it target.

### Usage measurement and export

<a id="usage-measurement-and-export"></a>

**Scope and maturity:** Current local recording is opt-in and stays on the device. The v2 observation layer includes
linked execution, usage, command, and workflow-outcome records. The journal writer implements bounded cross-process
locking, sync, epoch control, and repair. Core reporting, history deletion, exporter approval, and export coordination
are current. A first-party [Langfuse exporter package](../../packages/langfuse-exporter/README.md) implements the
Langfuse Cloud v4 protocol. The personal Workspace usage report and
[usage settings](runwield-workspace-prd.md#personal-usage-and-outcomes) are current.

Installed exporter discovery and [saved host approval](#metrics-exporter-approval) are separate from destination
consent. Workspace usage settings manage Export grants and write-only credentials through Core functions. Executable
code approval remains host-only through `wld install`; there is no command-line destination setup flow.

**Requirement: Record structured workflow observations locally, with opt-in and no sensitive content.** With
`workflowMetrics` enabled, RunWield records ordered tool usage, token usage, cost, context snapshots, compaction,
retries, response latency, and slash commands to a local JSONL file under `~/.wld/workflow-metrics/`, one per admitted
Project ID. Linked worktrees, symlink aliases, and verified checkout moves retain the Project's history. Recording is
off by default. Passive reporting and recorder startup leave unadmitted checkouts untouched. Core adopts an unshared
legacy journal from verified checkout roots without changing its bytes or grant offsets. A collided legacy journal
is left in place; each new history receives only attributable rows and an explicit gap, with existing grant starts moved
to the new end so copied rows do not export. If another process is adopting the legacy journal, export defers discovery
until a later cycle without changing consent or delivery positions. Owner reports keep canonical Project identities
and show unavailable history during that wait; settings remain readable without authorizing a grant. Other discovery
data errors remain errors.

Records hold metadata only: prompts, diffs, tool results, file contents, and credentials stay out. Bash commands are
reduced to coarse command labels; memory calls record their action and scope. Usage records keep exact token, cache,
and cost values. Each execution records its available tools. Background tasks and delegates keep links to their
parent. Missing measurements are marked unavailable or partial.

Each Code Review decision records a `code_review_decision` event with the decision, prior AI review round count,
AI approval or human takeover outcome, and Code Review round within the delivery attempt. Feedback presence and
annotation count are metadata only; feedback text, annotation content, and images stay out of metrics. Missing AI
review evidence is marked unavailable, not approved.

**Acceptance scenarios:**

- Given `workflowMetrics` off or unset, no metrics records are written.
- Given a Project with a root-hashed legacy journal, its verified move retains the journal and canonical Project ID.
- Given it is on, an Agent turn records ordered events with tool exposures, tool durations, model usage, and latency.
- Given a Bash command with arguments or pipelines, the record holds coarse command labels only.
- Given background delegated work, records keep the parent tool call, parent execution, and task identity.
- Given a tool error, rejection, cancellation, or incomplete call, the record shows the observed outcome.
- Given a template or Skill command that starts Agent work, one invocation ID links it to the execution; a picker
  closed without a choice records cancellation.
- Given manual `/compact` outside an Agent turn, the compaction is recorded under the Session and command.
- Given AI approval followed by Code Review changes requested, one decision event identifies both outcomes and the
  prior AI review round count without feedback or annotation content.
- Given human takeover at the AI round limit and a second Code Review request for changes, the event identifies
  human takeover and Code Review round two. Closing or skipping review records no decision event.

**Requirement: Usage observations describe only content-free Core activity observed while enabled.** A Usage observation
belongs to one primary Project history and collection epoch. Session and Plan links identify observed relationships;
they are not substitutes for Session Transcript or Plan Association evidence. A Usage observation is neither a
transcript nor a billing charge. Missing measurements remain unavailable, not zero.

**Requirement: Supported backends preserve their measurement detail and upstream limits.** Pi retains native per-request
measurements linked to assistant turns. Claude CLI retains each result's turn usage once with a distinct source identity;
turn cost is the change in the process running total. Request measurements and per-model detail remain alternatives
where they overlap. Core retains these alternatives locally but excludes redundant alternative rows from
all metrics exports. New Claude CLI usage rows identify input as excluding cache tokens. Historical rows keep their
recorded token counts, cost, measurement coverage, and input basis even after their provider is retired.
Upstream-reported cost stays distinct from calculated cost. Reasoning counts are a subset of output, not added to it.
Missing reasoning or cache-write counts stay unavailable.

Usage rows record start and end times only when observed for that row. CLI aggregate timing measures the subprocess
turn, not model-server latency. Pi assistant timing is captured during its turn, not at settlement. Claude alternative
request rows and other unobserved rows retain null timing. Old rows are not rewritten.

Runtime events, saved entries, replay totals, the terminal footer, and Guided Review distinguish supplied zero from
absent measurements. Replay reports compaction usage separately from assistant-message totals and marks partial category
coverage. Historical zero-filled CLI entries cannot be reconstructed as measured or unavailable.

**Requirement: Langfuse export preserves Core evidence without content or duplicate totals.** The first-party package
uses Langfuse Cloud v4 OTLP HTTP ingestion, not legacy ingestion. Each attempt sends one immutable observation. Model
requests become generations; CLI turn aggregates become one explicitly labeled generation. Workflow and tool facts use
fixed-name spans. Related facts have deterministic trace and parent IDs. No parent is resent to add a child. No prompts,
input/output content, events, exceptions, local paths, arbitrary text, or automatic resource attributes are sent.

Native usage buckets are non-overlapping. Cache-inclusive input is reduced only when both cache counts are known.
Unknown cache basis keeps counts in metadata only. Reasoning is split from output. Partial rows send only known buckets,
never zero for missing counts, and carry `usage_complete=false` with missing-bucket flags. Langfuse sums those sent
buckets: its partial-row token total is a known subtotal, not a complete measurement. Cost carries Core's reported or
calculated source. Partial or unavailable cost sends neither cost details nor a native model name. A known partial
subtotal stays in metadata with `cost_complete=false`, not in the vendor's native cost total. Cost coverage is separate
from token coverage: complete catalog cost can accompany partial tokens. Older rows keep their prior coverage rule.
Reported zero stays zero. A native model name is sent only with supplied complete cost. Langfuse can add its own
calculated cost to vendor totals without an estimate label; that is destination behavior, not additional RunWield cost
evidence.

Measured generation timestamps come from the row's observed edges. An unmeasured generation has zero duration at its
observation time and `timing_measured=false`; this does not establish measured zero latency. The package performs no
retries and installs no instrumentation. It distinguishes accepted, proven non-acceptance, and uncertain delivery under
Core's delivery policy. Bounded public-API readback compares observation identity, native usage and cost, and
availability; asynchronous absence is not rejection. A documented empty native map with a zero total, or empty native
model name, can represent absence when the original availability metadata still matches. This does not invent a
measurement. Native costs permit only floating-point roundoff; missing values and supplied zero remain distinct.
Identical unmerged readback versions can confirm one immutable fact only when every returned field agrees; conflicting
versions cannot. Vendor-added buckets, costs, or complete totals that contradict missing measurements remain mismatch
evidence. Protocol fixtures do not replace owner-authorized checks of native metrics in a disposable project.

**Requirement: Auxiliary calls use the same opt-in measurement history without duplicate accounting.** Each
RunWield-started auxiliary model call captures consent and collection and history epochs before invocation. External
Guided Review and manual compaction persist an `execution_started` before model work and settle with
`execution_finished`. Vision captures its active execution at call start or starts and settles an auxiliary execution
when none exists, locally or remotely. Auxiliary starts have `dispatchKind: "auxiliary"` and `userInitiated: false`;
they add no Active day. A start without a finish appears as incomplete.

Each `see_image` fallback records one request-basis observation. Error or aborted responses retain supplied usage with
partial or unavailable coverage; a thrown error without a response records unavailable usage with a content-free reason.
Guided Review uses existing runtime observations for `wld guided-review`, without a second job total. External guide
commands record one turn-basis aggregate per settled job, with unavailable categories when the command provides no usage.
Every guide job keeps its generation outcome with the start-time epochs. The explicit remote model proof turn is not a
Usage source; its vision fallback calls are.

**Requirement: Cross-process recording has bounded lock acquisition and truthful persistence.** All writers to the
primary Project journal take an OS file lock before the same `proper-lockfile` lock, including linked worktrees and
separate Core processes. The OS lock does not expire while a writer is paused. Current epoch checkpoints avoid scans of
retained history. If a checkpoint is missing or behind, each lock acquisition reads at most 256 KiB of new journal bytes
and commits recovery progress. A recording call reports non-persistence while recovery is pending and starts automatic
recovery without waiting for more observations. Recovery releases the guard between chunks. Export authorization and
history clear wait for a complete checkpoint before taking their action. Later recording resumes after recovery;
retained rows stay unchanged and skipped observations are not replayed. Each recording invocation bounds lock
acquisition to approximately one second. A persistence success requires synchronous append and file sync; it does not
promise complete coverage. Timeout, compromised lock, storage failure, disabled collection, and
stale collection boundaries return non-persistence without blocking delivery or claiming saved data. Captured
observation identity and epoch stay fixed during an acquisition retry. No failed observation is queued for replay.
Model usage becomes reconciled only after confirmed persistence; a failed append stays explicitly retryable. Once an
execution loses a usage row, its settlement coverage is partial or unavailable, never a complete zero.

**Requirement: Collection epochs reflect observed boundaries, not inferred disabled durations.** The normal Workspace
recording control commits a fresh host-level generation and the global setting under the recording guard. Disable and
re-enable therefore preserve a boundary even without intervening appends. Projects with project-scope recording overrides
keep their epoch across global changes only when they explicitly set enablement (a boolean or their own boolean
`enabled` field). An empty Project setting inherits global enablement and generation boundaries. Direct settings-file
edits remain lazily observed. Journal appends hold the journal guard and a shared recording guard from the effective
settings read through the write, within the existing
one-second acquisition budget. Invocation consent and epochs are captured before work starts; work started while off or
in a stale collection epoch cannot settle into a later interval.

A previously enabled history may retain a disabled `collection_epoch` control transition without recording a disabled
Usage measurement. Unobserved intervals do not prove disabled durations. Re-enablement never replays missed activity or
reconstructs it from Session Transcripts. History epochs identify local Project histories independently of Session and
Plan lifecycles. The initial-history alias accepts concurrent first writers only within that first history; any clear
invalidates older captures, including `initial` captures from another process.

**Requirement: Workflow outcomes count observed operations, not inferred delivery.** Each validation attempt and repair
round has its own operation identity. Attempt numbers and round numbers are labels, not deduplication keys. A confirmed
publication observation uses a deterministic identity from the delivery attempt. Repeated cleanup does not count that
publication twice. Committed transitions keep their transition identity, allowlisted operation, and known stable Plan identity; review findings remain observed findings, not
claims of prevented defects. Tool fan-out is not model-request fan-out.

**Requirement: Publication recording precedes removal of attempt evidence and cannot gate delivery.** Both cleanup paths
await a bounded, non-fatal recording attempt before pruning. Confirmed publication is observed even when cleanup keeps
user files or a branch. A retained controller marker distinguishes complete, incomplete, and unverified observation
coverage. Recording reuses classification from the retained delivery and its captured history epoch; redundant
metadata reads do not consume the append budget. Before recording, Core retains incomplete coverage with a content-free
reason. Only confirmed persistence makes it complete. Failed, timed-out, interrupted, and legacy unverified observations
are not queued for replay by later cleanup or restart. A recording failure does not block or reverse publication. A
process interruption cannot invent an observation. Git evidence and Plan Front Matter remain delivery authority under
[Execution, validation, and recovery](#execution-validation-and-recovery). Confirmed publication and deliberate user
abandonment remain the only delivery conclusions. An interrupted Agent turn is ongoing work, not abandonment. An open
Session without an observed delivery workflow is not an undelivered failure.

**Requirement: Plan attribution uses committed, time-scoped associations.** A Session observation links to a Plan only
when its committed Plan Association covers the observation time and transcript segment. A new association ends the
previous scope in that segment; a sealed segment ends its scope. General discussion has no Plan link. A Session that
touches multiple Plans does not assign each observation to every Plan. Model usage uses the known workflow Plan scope
and observed model time, not delayed reconciliation time. A later association cannot claim an earlier model call.
A checked implementation checkpoint or a delivery attempt's committed registry association can identify its Plan
independently of Session ownership. Missing attribution stays absent. Workflow outcomes use the observation time
supplied by the caller, or the capture time when omitted. The journal rejects an explicitly invalid time. Outcome records
retain operation, transition, or confirmed delivery identity and exclude free-form errors.
[Native Session recording](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-execution-recording.md) reads this committed
Session evidence and sends observations to the Workflow journal.

**Requirement: Repair preserves history and makes measurement gaps explicit.** Existing v1 rows stay unchanged; absent
v2 links or coverage are not inferred from adjacent rows. Locked repair truncates only an incomplete final line and
appends explicit `measurement_gap` evidence with reason `incomplete_append`. Interior corruption remains in the journal
and is surfaced with corrupt line numbers; it is not silently deleted or converted into measured zero.

**Requirement: Report collected usage with one Core query.** The caller provides authorized Project roots, a half-open
local-date period, and the host reporting time zone. Core reads only journals, including safe legacy fields. It returns
settled token subtotals, reported and estimated USD cost separately, latency, daily buckets, Project/backend/model
breakdowns, and stable local Session/segment/Plan identifiers. The recorded-through marker names the latest durable
included record, not the current clock. Worktree aliases count once. Queries do not read Plan contents or Session
Transcripts, construct writable Session managers, or contact models. A disposable cache reads new journal suffixes;
rebuilding it changes no source records.

**Requirement: Active days require human input evidence.** An Active day has an execution start marked by the Runtime as
user-initiated, or an explicit user command start. Automatic Plan dispatch, validation repair, generated background
results, isolated calls, and open windows do not count. Older execution starts without input provenance do not prove an
Active day. Usage belongs to the observation's completion day, whether or not that day is active. Completion time uses
`completedAt`, then `endedAt`, then the observation timestamp, not delayed storage or cleanup time. Incomplete operations
appear separately and receive no invented spend or latency totals.

**Requirement: Preserve delivery meaning in reports.** Published changes count distinct confirmed delivery attempts with
executable Plan identity. Epic containers and observations without known executable classification are excluded; the
report discloses those exclusions. Validation attempts and repair rounds remain separate counts. Ongoing workflows are
labeled as of their latest observation; only an explicit committed abandonment observation counts as abandoned. An
interrupted Agent turn is not abandonment. Delivery conclusions remain owned by
[Execution, validation, and recovery](#execution-validation-and-recovery).

**Requirement: Usage gaps differ from covered zero.** Disabled, legacy, unavailable, incomplete, and not-yet-collected
intervals are Usage gaps. They break a trend rather than draw zero. A complete enabled day bounded by recorded evidence
can show known zero. Absence alone proves neither enablement nor a disabled duration. Partial numeric fields retain
known subtotals with adjacent exclusion counts; missing cost is not zero. Alternative CLI representations do not add
usage twice. Local calendar boundaries remain correct across daylight saving transitions.

**Requirement: Keep and clear measurement history without changing development artifacts.** Records have no age-based
expiry and remain readable when collection is off or a Session is removed. Clear removes only selected Projects'
measurement rows, including legacy rows. It preserves Sessions, Plans, worktrees, configuration, and collection state.
Clear shares the writer lock, commits a fresh History epoch, and resets journal offsets and deduplication state. A
durable clear intent prevents crash recovery from exposing old rows. Delayed observations captured in an older epoch are
rejected across processes. Restart, cache rebuild, and legacy readers cannot restore deleted history. New activity
records normally after clear. Export reads pending payloads only from the journal. Clear preserves content-free delivery
fences and reports an already authorized delivery that cannot be recalled. Reporting marks a pending clear explicitly
in Project coverage while hiding old rows, so Workspace can offer a readable retry rather than treat it as settled data.

**Acceptance scenarios:**

- Given roots that differ only by a slash versus a hyphen, their reports, clear actions, and grants remain separate.
  Legacy adoption retains an unshared journal's bytes and grant offset. A collided legacy journal gives each Project
  only its attributable report rows, exports none of the copied rows, and leaves the legacy file unchanged. This also
  holds when the grant predates a legacy clear. A new grant after a later clear retains its own approval position.
- Given a held legacy adoption guard, export completes the cycle without sending. Owner reports show unavailable
  history, and settings remain readable without writing a grant. After release, reports show the retained rows and
  competing hosts adopt the journal and export only eligible observations once, with unchanged journal bytes, state,
  and grant positions.
- Given known token, cost, and latency observations, a query returns their exact settled values and backend/model
  breakdowns. An incomplete execution is listed separately and contributes no spend or latency total.
- Given model completion before midnight and cleanup afterward, usage belongs to the earlier completion day and period.
- Given a failed model-usage append followed by a saved execution finish, the report discloses usage exclusions, not a
  complete zero. A later successful retry cannot erase the degraded coverage.
- Given two Claude results in one stream, both turn measurements count once and cost equals the final running total;
  overlapping per-model alternatives add no totals.
- Given a disabled day, a legacy-only day, and a complete enabled day with no usage, only the covered day draws zero.
  Missing token categories or USD cost disclose exclusions beside their subtotals.
- Given the repeated hour at a daylight saving transition, each completed observation belongs to one local day. An
  observation at midnight belongs only to the next half-open day. Phone and desktop receive the same zone and marker.
- Given human input, an explicit command, and an automatic repair, only human input and the command make Active days.
- Given an observed delivery attempt that is interrupted, the report labels it ongoing as of its last observation, not
  abandoned. Explicit abandonment and confirmed publication are separate conclusions.
- Given selected Project history and a paused second writer, clear changes only that history. On resume the old writer
  is rejected. Restart shows no old or legacy rows; new observations persist and report. Other Projects and development
  artifacts remain unchanged.
- Given repeated queries and a growing retained journal, refresh parses only appended bytes. Cache rebuild leaves
  transcripts, models, Plans, and the journal unchanged.

- Given one Plan with a failed validation, a repair round, and confirmed publication, the journal records separate
  validation and repair identities and one confirmed-delivery attempt, including after restart.
- Given a canonical Plan package with a confirmed delivery, full cleanup and cleanup resumed at `cleanup_complete`
  use the sealed Plan classification and delivery attempt identity. Repeated cleanup produces no second journal row.
  Stalled coverage writes leave Work Record settlement and attempt pruning available. An older observation cannot
  replace the coverage or delivery evidence for a newer attempt.
- Given cleanup that keeps user files, the confirmed-publication observation remains available.
- Given disabled collection or an unwritable journal, publication still completes and prunes. Where controller evidence
  can be retained, coverage is incomplete with a content-free reason. A process death before recording leaves
  incomplete coverage and no invented outcome; restart does not backfill the missed measurement. A death after recording
  and before prune keeps the durable observation without resending it.
- Given either cleanup path and slow or failed auxiliary coverage storage, delivery and cleanup do not wait beyond the
  existing recording budget. Coverage stays incomplete unless its persistence was confirmed. Already retained delivery
  classification reaches append without another Git metadata read.
- Given disjoint committed Plan Association time scopes in one Session, observations link only to the matching Plan at
  that time. Unassigned discussion and uncommitted associations do not create Plan links.
- Given a completed in-place implementation without a managed Session, the implementation outcome links to the checked
  Plan. Given a workflow outcome with an empty or invalid observation time, the journal adds no outcome row.
- Given a model call before a Plan association and delayed usage reconciliation after it, the earlier call stays
  unlinked. A call in committed implementation links to its observed workflow Plan, even if reconciliation follows
  a later Plan association.
- Given an interrupted repair turn or a non-Plan Session, measurements do not label the workflow abandoned or count an
  open Session as an undelivered failure. A parallel tool batch creates no model-request fan-out claim.
- Given `workflowMetrics` disabled or unset with no prior enabled history, when turns, tool calls, or slash commands
  run, RunWield creates no metrics journal. With prior history, it may retain an observed disabled control transition,
  but writes no Usage measurements while disabled.
- Given `workflowMetrics` enabled in project or global settings, when an agent turn executes, RunWield records ordered
  events with monotonic sequences, tool exposures, tool durations, model usage, and latency.
- Given a bash command with flags, arguments, or pipelines, when recorded, RunWield stores only coarse safe command
  labels and excludes all raw paths and arguments.
- Given an execution with more than 40 tools, RunWield records individual tool exposure events without array truncation.
- Given background delegated work, RunWield preserves parent tool call identity, parent execution identity, and task
  identity across all recorded observation records.
- Given an execution that calls no tools, RunWield records its effective tool inventory and a zero call count.
- Given a returned tool error, rejection, cancellation, or incomplete call, RunWield records the observed outcome or
  missing end without turning it into a success. A failed turn keeps usage that its provider already reported.
- Given absent usage, cost, truncation, or context occupancy measurements, RunWield marks each unavailable or partial;
  it does not replace missing values with zero or add overlapping turn and request costs.
- Given Pi request usage or Claude request, turn, and per-model usage, RunWield retains available detail without
  adding alternatives to a reported turn total. Absent cache categories stay unavailable and supplied zeros stay measured.
- Given a new Claude CLI usage row, input and cache counts remain non-overlapping. Existing rows with unknown basis
  are not rewritten. Reasoning tokens remain part of the unchanged output total.
- Given a Pi assistant message that completes before settlement, its observed start and end stay inside its turn.
  Settlement time does not replace them. Unobserved rows keep null timing.
- Given a complete priced request, reported-zero request, unavailable-cost request, historical partial turn, and complete CLI
  aggregate, Langfuse receives one content-free observation per attempt with the corresponding native fields and flags.
  Partial buckets stay absent; the aggregate creates no child generations or second parent total.
- Given a Guided Review cost subtotal with partial cost coverage, Langfuse receives the subtotal in metadata with
  `cost_complete=false`, without native cost details or a native model name. A historical partial-token turn with recorded complete
  cost still sends native cost. Local cost coverage follows the separate cost fact.
- Given uncertain ingestion or delayed readback, the exporter does not retry. Matching native readback confirms
  presence, including equivalent empty native representations and fully identical unmerged versions. This does not
  authorize a retry or claim exactly-once ingestion. Vendor-invented buckets, costs, complete values, or conflicting
  versions that contradict Core evidence do not confirm it.
- Given assistant entries without usage and a compaction entry with usage, when a Session is replayed, assistant totals
  show unavailable while the compaction component shows its own measured values.
- Given a completed local or remote vision fallback, when usage is present, RunWield records it once. Error or aborted
  responses retain known usage with incomplete coverage; a thrown error records unavailable usage. Each call captures
  its measurement start first; without an active execution its auxiliary start adds no Active day.
- Given a clear during an external guide command, its delayed usage and generation outcome cannot enter the new history.
- Given a default `wld` guide job, when it settles, its existing runtime measurements and one generation outcome remain
  without a duplicate job total. An external guide job records one aggregate and one outcome. Null categories yield
  partial or unavailable coverage, not zero. Version-1 frames are not accepted as new measurements.
- Given a template or Skill command that starts Agent work, its one invocation ID links to the execution. A command
  picker writes an `opened` observation, then a `dispatched` observation only when a choice starts work. Its final
  result is succeeded, failed, canceled, or rejected under the same invocation ID. Closing a picker without a choice
  records cancellation, not a completed model change.
- Given manual `/compact` outside an Agent turn, RunWield awaits an auxiliary measurement start before model work and
  records compaction and context under its Session and command. Its auxiliary execution adds no Active day.
- Given separate Core processes and a linked worktree writing the same Project history, when observations overlap, the
  shared lock serializes journal mutation; contention ends within approximately one second with a truthful
  non-persistence result if the lock is not acquired.
- Given a synchronous append or sync failure, or a compromised lock, when recording settles, it does not claim
  persistence, stop delivery, or enqueue the observation for replay.
- Given prior enabled history, when Core observes disabled collection, it records only the disabled control transition.
  When Core later observes enablement, it starts an observed collection epoch without backfilling missed measurements.
- Given recording disabled then enabled through the normal control without intervening appends, an older capture is
  rejected at the committed collection boundary and a new capture persists. An empty Project setting inherits that
  boundary; an explicit Project enablement override keeps its own epoch.
- Given a settings-write failure after recording generation commit, the unchanged enabled setting permits fresh work,
  but captures from before the attempted control change are rejected.
- Given direct settings-file edits without Core observations, the interval has no recorded measurements and no inferred
  disabled duration. An observation from a stale observed epoch is not relabeled into the new epoch.
- Given a journal with v1 rows and a torn final append, when repair runs under the lock, the v1 rows remain unchanged,
  only the incomplete tail is removed, and an explicit `measurement_gap` records the lost bytes.
- Given corrupt interior lines, when repair runs, those lines remain and gap evidence surfaces their line numbers;
  successful persistence of a later observation does not claim complete historical coverage.
- Given a large history with a missing checkpoint, one recording call starts bounded automatic recovery. Recovery
  continues without new observations, and later work records without reconstructing skipped activity.
- Given recovery in progress, export authorization and clear wait for stable history. A clear does not restore removed
  rows when background recovery continues.

#### Export consent

**Requirement: Export only under explicit destination consent.** An Export grant binds an approved installed exporter
identity, endpoint, external project, and explicit allowlist of canonical Project IDs. Project settings cannot grant
export. A replacement checkout at a previously approved path requires its own consent. A legacy path-based grant can
deliver only when the existing journal establishes its original boundary or a verified collision-adoption boundary.
When Core cannot verify the legacy boundary, the owner can approve the Project again from its current journal position.
Each Project starts at its journal byte position when added. An execution that started before that position is never
exported, even if it finishes later. An execution-scoped row is eligible only with retained start evidence at or after
the grant boundary in the same history; missing start evidence fails closed. Rows without an `executionId`, such as
workflow outcomes, start at their own position. A new history after clear
starts at zero. Endpoint or external-project changes and re-enablement create new consent and start positions. HTTPS is
required except explicit permission for loopback HTTP. Credentials rotation preserves consent and fences.

**Acceptance scenarios:**

- Given no installed approved exporter, no grant, or an empty allowlist, a cycle sends nothing.
- Given an execution or manual compaction started before consent and finished afterward, none of its observations are
  sent. An execution-scoped usage row without retained start evidence is not sent. A new execution in a granted Project
  is sent; an unlisted Project is not sent. An outcome without an execution ID is eligible at its own post-grant position.
  Adding a Project starts only its future history.
- Given a new endpoint, external project, or re-enablement, old pending history is not swept into the new grant.
- Given a non-loopback HTTP endpoint, Core refuses consent. Loopback HTTP also requires explicit permission.
- Given a changed installed identity, the old grant authorizes nothing, even if the new package has been approved.
- Given a different Project at a granted path, that Project sends no observations until the owner adds it explicitly.

<a id="export-delivery-lifecycle"></a>

**Requirement: Core owns delivery authorization and lifecycle.** The TUI and owner Workspace host run export at startup
and every 60 seconds, independent of cwd, open Sessions, Workspace registration, or browser access. Remote personal
resource hosts do not start it. Core takes a non-blocking destination OS lock, then the configuration lock and journal
guard. Grant and exporter-approval edits share the configuration lock. Under the guard Core checks current consent,
installed approval, and history, and syncs the send intent. Core builds the observation and spawns the worker before
locking, then hands the authorized request to that worker with synchronous `postMessage` under the configuration and
journal guards. It awaits network results only after release. Failed authorization terminates the worker without a
request. Clear or revoke committed before dispatch prevents that request. Pending payloads exist only in journals; a
cursor retains scan positions and eligible execution starts, rebuilding older cursors without start evidence. A
content-free ledger retains durable intents and outcomes across host restarts. Recovery visits all destinations,
including revoked grants. In-flight status requires both an unsettled intent and a held destination send lock; a dead
process does not remain in flight.

**Acceptance scenarios:**

- Given an unregistered granted Project B while cwd is Project A, a cycle sends B's eligible rows.
- Given two simultaneous hosts, each observation reaches the destination once. Every request has a durable prior intent.
- Given clear or revoke committed before the lock-scoped dispatch, the prepared worker receives no request. An
  authorized request is handed to the worker before the locks release; its network result is awaited afterward.
- Given a dead send holder, clear reports no live delivery. The next cycle marks unsettled sending intents unconfirmed
  with `process_lost` and ends abandoned confirmations, including revoked destinations, without replay.

<a id="export-delivery-states"></a>

**Requirement: Export states preserve acceptance uncertainty.** Accepted means transport reports acceptance; Confirmed
means bounded read-back proves remote presence. Unconfirmed means acceptance is unknown and automatic resend is
forbidden. Retryable non-acceptance returns to Pending with capped backoff, at most one hour. Permanent non-acceptance
stays Rejected. Needs-correction rejection resumes only after credentials change. Later rows do not wait for backoff or
Unconfirmed rows. Optional confirmation checks Accepted and Unconfirmed items at most three times over successive
cycles. Not-found-yet or mismatch never changes an item to Pending or Rejected. Status shows
current-grant/current-history counts, approval, credential configuration, sanitized codes, and last attempt time,
without observation content. Local reporting remains independent of these remote delivery states.

**Acceptance scenarios:**

- Given a lost response after remote acceptance, later cycles and restart never send the observation again.
- Given a 503, later rows proceed while that item waits. A permanent rejection stays Rejected; a correction rejection
  becomes Pending only when the credentials revision changes.
- Given read-back presence, Accepted or Unconfirmed becomes Confirmed. Three unsuccessful checks leave it unchanged.

<a id="export-failure-isolation"></a>

**Requirement: Exporter failures cannot stop local work.** Core gives trusted approved exporter code one immutable
contract-1 observation, transport credentials, destination context, and a deadline. References are host-keyed hashes,
not raw local IDs. Only model usage, finished executions, finished tool calls, validation attempts, finished repair
rounds, confirmed publication, and abandoned-workflow observations are exported. Legacy rows, context, command, tool
exposure, latency samples, paths, names, prompts, and free text are excluded. Each call runs in a Worker, stopped at 30
seconds. Throws, malformed results, hangs, and worker exits become Unconfirmed. Shutdown terminates calls and waits at
most about two seconds without holding a Session writer lock. This is failure isolation, not a security sandbox.

**Acceptance scenarios:**

- Given an exporter throw, hang, or `process.exit`, the host continues and records new local observations.
- Given captured payloads, every reference is opaque and no path, Plan name, prompt, or raw local ID appears.

<a id="export-clear-and-revoke"></a>

**Requirement: Clear and revoke stop future authorization without recalling prior sends.** Clear serializes with export
authorization under the journal guard. It removes pending payloads and changes the history epoch, but keeps ledger
fences. A previously authorized delivery can settle afterward without restoring measurements. Revoke removes consent;
both operations report whether a delivery was already in flight. Re-enabling starts at new Project positions.

**Acceptance scenarios:**

- Given clear before authorization, no cleared row is sent. Given an already authorized request during clear, the result
  reports in-flight delivery and its later settlement restores no local rows.
- Given revoke during a request, the result reports in-flight delivery, and no later row is authorized.

<a id="export-credentials"></a>

**Requirement: Keep export secrets out of settings and measurement state.** Credentials live only in Core's
`~/.wld/metrics-export/credentials.json`, with owner-only file mode `0600` inside a `0700` directory. A separate `0600`
`host.json` retains the host reference key and owner identity across restarts. Settings, status, logs, errors, and
ledgers contain no credential value. Status reports only whether credentials are configured.

**Acceptance scenario:** Given configured credentials and a delivery, authentication receives the credentials, while
settings, status, ledger, and observation contain none. Credentials and host identity files have owner-only modes.

<a id="4-current-local-workspace-surface"></a>
<a id="5-current-collaborative-planning-surface"></a>

## Browser and shared-review requirements

Core includes the local browser client that `wld plans ui` launches and the CLI actions for Shared Plan collaboration.
The [Workspace local Plan management capability](runwield-workspace-prd.md#local-plan-management) and
[shared Plan collaboration capability](runwield-workspace-prd.md#shared-plan-collaboration) own their surface
requirements and use Core's [Plan lifecycle](#plan-lifecycle), [Plan review](#plan-review), and
[execution and recovery](#execution-validation-and-recovery). Local use needs no RunWield account or subscription.

## Delivery and Architectural References

Core is fully usable locally. Personal Remote Workspace adds access to the same work from another device. Hosted
collaboration and broader code-intelligence improvements are separate follow-up scope.

- [Session architecture](../adr/014-file-authoritative-session-bundles.md)
- [Transcript handoffs](../adr/011-segment-session-transcripts-at-execution-handoff.md)
- [Project runtime state](../adr/016-project-runtime-state-under-wld-internal.md)
- [ACP compatibility](runwield-acp-protocol-prd.md) and [implementation details](../acp-implementation-details.md)
- [Workspace requirements](runwield-workspace-prd.md) and
  [continuation readiness Plan](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/archived/workspace-session-continuation-readiness.md)

## Success Metrics

- Router produces the correct Routing Intent with proportionate exploration.
- Plans reach review quickly, with enough context for approval.
- Approved Plans complete validation and delivery with accurate, distinct outcomes.
- Recovery paths keep enough state to continue safely after failed execution, validation, or merge-back.
- QUICK_FIX runs stay bounded and validate mechanically.
- Local Workspace manages Plans with correct front matter and lifecycle rules.

Each capability defines its acceptance scenarios, especially [Session continuity](#session-continuity). Outcome
measures complement those journeys.
