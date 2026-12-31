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
persist, RunWield validates the work, and each saved Project keeps its Plans, Sessions, and Work Records together.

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
- [Factory Router execution](#factory-router-execution)
- [Execution, validation, and recovery](#execution-validation-and-recovery)
- [Semantic review and repair](#semantic-review-and-repair-id-prefix-core-rev)
- [Standalone code review](#standalone-code-review)
- [Frontend engineering and pair execution](#frontend-engineering-and-pair-execution)
- [Theme selection](#theme-selection)
- [Projects, Plans, and Work Records](#projects-plans-and-work-records)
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
- [Capability-organized product requirements](#capability-organized-product-requirements-id-prefix-core-prd)
- [Usage measurement and export](#usage-measurement-and-export-id-prefix-core-usage)
    - [Recording and history](#recording-and-history)
    - [Usage reports](#usage-reports)

### TUI conversation

**Scenario ID prefix:** `CORE-TUI`.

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

**Requirement: Keep edits in their checkout when switching Agents.** In a local Git Session, selecting Engineer
returns to the checkout where the user launched the Session, including a linked worktree. RunWield does not switch
its branch or start a Quick Fix just because the user selects Engineer. A new routed Quick Fix uses the same launch
checkout for edits and validation. Planner and Architect use the eligible [planning checkout](#plan-authoring-and-external-adoption)
for the same work. Before the incoming Agent acts, a checkout change names the Agent, its destination, and where the
previous edits stay. A failed switch keeps the previous Agent, working directory, and workflow.

**Acceptance scenarios:**

- **CORE-TUI-11:** After planning from a linked checkout, Engineer reads and edits the launch files through direct
  selection or Quick Fix routing. Only the routed Quick Fix starts a workflow and validates there. The checkout notice
  appears before Engineer acts and does not repeat on the next turn.
- **CORE-TUI-12:** Planner and Architect see the same planning edits before and after a switch to Engineer. Engineer's
  edits stay in the launch checkout. A role change within the same checkout needs no checkout notice. If the planning
  checkout is missing, RunWield names the path and does not create a replacement.

**Requirement: Preserve steering through an Agent handoff.** When a workflow event starts a handoff, Core settles the
outgoing Agent turn before the replacement Agent starts provider work. Steering Messages sent from that point go to the
replacement Agent once, in order, with their text and images intact. Core reports a message as consumed when
the replacement Agent receives it. If replacement setup fails, the previous Agent stays active and
keeps the pending messages. Canceling the Session clears pending messages and ends the handoff.

**Requirement: Commands are commands.** A leading slash that resolves to an available command runs that command.
Disabled or unknown commands fail visibly. A fully typed `/load-plan <plan>` opens that exact Plan with one Enter.
Completion suggests partial names from the active Session's Project. The Agent receives Background Task results as
information, preserving the unsent draft and the active specialist. These results never run as commands.

**Requirement: Restore complete saved conversation history.** Resuming a Session renders its saved history in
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

**Requirement: Identify the Session in the terminal title.** The sidebar and terminal title show the same current
Session Name. Named Sessions use `W. <session title>` with no hyphen. Unnamed Sessions use `W.`. RunWield sanitizes
Session Names before display.

**Acceptance scenarios:**

- **CORE-TUI-NAME-1** When a named Session starts an execution or repair segment, the sidebar and terminal title keep
  the same name, including after resume.
- **CORE-TUI-NAME-2** When I resume a Session whose name is saved only in an earlier segment, the sidebar shows that name.
- **CORE-TUI-NAME-3** When I rename a live Session, the sidebar and terminal title show the new name without a restart.

**Requirement: Name Sessions when work starts.** When a user chooses to continue work on a saved Plan through
`/load-plan`, use the Plan's first level-one heading as the Session Name. If there is no level-one heading, use the
saved Plan name. When a Prompt Template or Skill starts work in an unnamed Session, use the resolved template or Skill name.
Only Agents available through `/agent` can call `set_session_name`. Workflow-only Agents and isolated Subagents cannot
call the tool.

**Acceptance scenarios:**

- Given a saved Plan, choosing Resume planning, Execute Plan, or Continue validation and publication sets the Session
  Name to the Plan title. Browsing or canceling the Plan menu leaves the name unchanged.
- Given an unnamed Session, invoking a Prompt Template or Skill sets its Session Name. A Skill alias uses the Skill's
  declared name. An existing Session Name stays unchanged.

**Requirement: Report Agent activity to the terminal.** The TUI reports the current Session's status through OSC 7501.
Terminals such as Rex can show when the Agent is working, needs input, or has finished. The terminal controls how the
status appears.

**Acceptance scenarios:**

- CORE-TUI-STATUS-1: When the Agent starts work, the terminal receives `working` with the Agent's display name. A Plan
  review reports `blocked` with `kind=permission`, and an Agent question reports `blocked` with `kind=question`.
  The terminal receives `done` after the live turn finishes.
- CORE-TUI-STATUS-2: Attaching to a resumed idle Session leaves the terminal showing `idle`.
- CORE-TUI-STATUS-3: With `terminalStatus` set to `false`, the TUI sends no activity reports.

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

**Requirement: Show Plan tool calls by title.** After a read or draft save finishes, the TUI shows the Plan title in
its tool group. The title comes from the first H1 in the Plan body or, if there is no H1, from the Plan name. Ctrl+O
expands the group to show the Plan name and ID. Review calls stay separate and expanded. Failed calls and older
Session results without a title keep their name or ID in the header, if available.

**Acceptance scenarios:**

- CORE-TUI-PLAN-BLOCK-1: Given an Agent reads a Plan whose body starts with `# Show Plan titles`, when `read_plan`
  finishes, its grouped one-line row reads `Read Plan: Show Plan titles`.
- CORE-TUI-PLAN-BLOCK-2: Given an Agent saves a Plan draft, the call appears as a one-line row in the tool group
  with header `Save Plan draft: <title>`. After Ctrl+O, the body shows `Saved <name> (<id>)` and the Hash.
- CORE-TUI-PLAN-BLOCK-3: Given an Agent submits a Plan for review, the block is standalone and expanded, with
  header `write_plan · Review Plan: <title>` and the review link in the body.
- CORE-TUI-PLAN-BLOCK-4: Given a resumed Session with earlier Plan reads and saves, replay shows the same title
  headers as the live turn.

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

- `INQUIRY`: Guide answers. Guide saves the answer as Markdown or single-page HTML when the user asks.
- `IDEATION`: Ideator explores and shapes product direction.
- `OPERATION`: Operator performs a direct non-code repository or environment task.
- `QUICK_FIX`: Engineer implements bounded code work with Mechanical Validation. Engineer can end a turn in plain text
  for user feedback or verification, and can pass `noRepoChanges: true` on `task_completed` to skip Mechanical
  Validation when no tracked or non-ignored repository files changed. See [checkout selection after planning](#tui-conversation).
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

### Projects, Plans, and Work Records

**Scope and maturity:** Available locally and for [supported remote connections](#remote-connection). Users can work locally without running a sharing server or registering with Workspace.

#### Project identity

A Project is a folder, with or without Git. Users see the same saved work from the Project’s subfolders,
branches and linked worktrees. The CLI and Workspace recognize the same Project.

If a folder loses its Project identity, RunWield looks for saved work with the same Git remote. Without
a Git remote, it looks for a Project last opened at that path. A single match opens automatically.
With several matches, the user chooses a Project or starts a new one. RunWield remembers that choice.
With no match, the folder starts a new Project and the user’s other saved work stays intact.

**Acceptance:** A user replaces a checkout with a different repository at the same path. The new repository
has a different Git remote. RunWield keeps the two Projects separate.

#### Moving a saved Project to another machine

Users can copy a saved Project to another machine, open a matching checkout and start work without
access to the original machine. The copy includes active and archived Plans, their children, Sessions
with or without a Plan, attachments, Work Records and files from unfinished work. A move preserves
approvals, progress and links between items.

**Acceptance:** A developer stops RunWield, copies the saved Project and opens a fresh clone under a
different username and path. With one matching remote, the first launch shows the saved work without
another import or setup step. The developer can read a conversation, open its attachment, find a
Work Record, edit a draft and create a Plan. Both changes remain after a restart.

An unfinished execution or publication may need the original checkout to continue. RunWield preserves
the copied files, shows what remains unfinished and lets the user work on other Plans.

#### One writer per Plan

Users can read a Plan in several clients at once. Only one client can edit or run that Plan at a time.
Users can work on independent Plans in parallel, including different children of the same Epic or Sequence.

**Acceptance:** A user opens a Plan for editing in a second client before the first save. RunWield
uses the same takeover prompt in every client, with **Cancel** first. Canceling leaves the first client
in control. Confirming lets the second client continue from the last save and prevents the first from
overwriting it. A user can take over immediately after a crash.

#### Plan identity and contents

Each new or imported Plan gets a stable ID. Users can find a Plan by name or ID and edit the Markdown
in their preferred editor. If a sibling already has the same name, RunWield keeps both Plans and adds
a suffix such as `-2` to the new name. Renaming a Plan preserves its ID, associated Sessions, worktree, Work Records
and dependencies. A new Plan with the former name cannot take its place.

An Epic or Sequence can contain child Plans. Each child has its own identity and progress. A child
cannot contain further Plans. Users can see how a Plan started, what remains to do, whether validation
passed, and whether and where the work was published.

#### Dependencies and concurrent execution

Users can read and plan dependent work at any time. Before execution, RunWield identifies every
missing or unfinished prerequisite. Independent work can proceed.

**Verified** and **User Verified** both satisfy dependencies, count toward parent progress and allow
the same next actions. Completion evidence and metrics distinguish who verified the result.
[Plan lifecycle](#plan-lifecycle) explains what each outcome means.

**Acceptance:** A and B run independently. C requires both. A is Verified and B passes validation
but fails to publish. RunWield names B as the blocker. If the user verifies B, C can start and the
parent counts two completed children. B still shows that publication failed.

#### Listing, direct deletion, archiving, and pruning

Users can archive a Plan and its children together. Each child keeps its workflow status. Restoring
the family brings back the same names, links, progress and delivery evidence. Archiving removes the
family from the active list and preserves unfinished work. Planner and Architect can also archive one child without
moving its parent or siblings. Restoring that child makes it a standalone Plan with the same ID. A restore never
overwrites an active Plan. Existing dependency links still resolve by ID; archiving unfinished work does not complete it.

Users can preview and confirm permanent removal after the configured time in the archive.
RunWield skips unpublished work, prerequisites needed by active Plans and entries that
changed after the preview.

Users can also permanently delete a Plan by name or ID without archiving it first. Deleting a parent
includes all its children. RunWield identifies all affected dependents and warns about any unpublished
work that would be lost, including worktrees and files awaiting publication. Canceling preserves all
work and dependencies. Associated Sessions and Work Records remain available after deletion.

**Acceptance:** B depends on A and C depends on B. When the user deletes A, RunWield lists B and C.
By default it keeps both and removes B’s dependency on A. Choosing cascade deletes all three.
Neither choice removes unrelated work or A’s prerequisites.

**Requirement: Remove obsolete Plans during planning.** Planner and Architect use `write_plan` and the target's
stable ID in the current Project. `delete` accepts only an active draft with no children, dependents, or unpublished
work. `archive` moves an active non-draft without changing its status or evidence. `verify_and_archive` requires
explicit User Verification and the user's nonblank note. It records completion on the selected Plan only and keeps
existing validation and publication evidence. It cannot replace RunWield Verification. Cleanup respects Plan writers
and does not offer takeover, cascade, or discard. It reports which Plans moved or were deleted.

### Plan review

**Scope and maturity:** Current baseline.

**Requirement: Review a saved Plan in one conversation.** Users can open and annotate a draft, approved, or ready
Plan. They discuss Plans and Sequences with Planner and Epics with Architect. Asking a question leaves the text and status
unchanged. Revisions appear in the same review, where users can continue the discussion, approve, or cancel.
Stopping an Agent’s reply leaves the review open. Canceling the review ends it.

**Requirement: Read, save, and review separately.** Agents use `read_plan` (directly or from `codemode` on Pi) to inspect
a saved Plan without claiming a writer or changing the Session. Native `read_plan` lists an Epic's or Sequence's
children with their status and order, and names a child's parent. Agents use `write_plan` directly to save a draft
quietly. Only `write_plan` with `mode: "review"` opens review. It saves supplied changes first, or reviews the existing
Plan as saved. Cleanup does not open review or start execution.

**Acceptance (CORE-PLAN-READ-1):** An Epic has three children. When the Agent reads the Epic with `read_plan`, it sees
all active children in order, with their IDs, titles, and statuses. It does not need to open the Plan Store folder.

**Acceptance:** A Sequence has three drafts. Planner deletes the obsolete leaf by ID, then submits group review.
The review shows the two remaining children in order. The parent keeps its saved evidence. The deleted draft does not
appear in the active list or the archive.

**Requirement: Choose what approval starts.** RunWield checks readiness and explains any blockers.

- **Approve & Run** starts the approved work once it is ready.
- **Approve for Later** leaves the work waiting for the user to start it.
- **Approve & Slice** starts planning the Epic’s children with Slicer. Each child runs separately.

For a Sequence, approval covers the whole group. **Approve & Run** starts only the selected child. If a dependency
of the execution candidate is incomplete or missing, RunWield saves approval, reports the dependency and its state,
and does not dispatch.
Review feedback still waiting at approval goes to the next Agent. See
[Workspace browser review](runwield-workspace-prd.md#browser-plan-review-and-workflow) for feedback options.

**Requirement: Complete a Sequence from its child results.** An approved, active Sequence becomes RunWield Verified
when it has at least one child and every current child is RunWield Verified. The parent does not run validation,
publish, or create a separate Work Record. If any child is User Verified and all children are complete, show
**All children complete** without awarding the parent RunWield Verification. Closing a child without verification
counts toward neither result.

**Acceptance (CORE-PLAN-SEQ-1, CORE-PLAN-SEQ-2, CORE-PLAN-SEQ-3):** Verifying the last child saves the parent's Verified
status. Opening or listing an already-finished Sequence saves the same result without rerunning a child. A Sequence
with a User Verified child or a child closed without verification does not become RunWield Verified.

**Requirement: Show delivery before approval.** Next to the approval controls, show the intended Git target and
whether RunWield merges the finished work there or leaves a Plan Branch for the user to merge. Show the selected
child’s policy in a Sequence. Non-Git work does not show a branch or a merge promise. Opening a review does not
create a checkout or reserve a landing branch.

**Requirement: Act only on the work shown.** If the Plan or its displayed delivery policy changes during review,
RunWield preserves the user’s edits and asks for a fresh decision. For a Sequence, this includes a child being added, removed,
changed or taken over. A stale answer cannot approve part of the group or start the selected child.

**Acceptance:** While a user reviews a Sequence, someone changes a child’s validation requirements. RunWield
keeps the user’s edits and asks them to review the updated Sequence before starting the selected child.

**Requirement: Return work to planning.** Users can send a ready Plan or a held Sequence back to Planner, or a ready
Epic back to Architect. In `/load-plan`, **Return to planning** covers ready Plans, held Plans without
execution, implemented Planned Changes that are not yet published, and started Planned Changes with no recorded
worktree. It asks first, then opens the draft. The Plan or Epic becomes a draft and needs fresh approval. Existing child Plans,
their progress, and completed work stay intact. Users can also resume planning a draft Epic with Architect. When a user
resumes or returns to planning, the Agent's first reply explains the Plan before asking what to do next. The Agent waits
for the user's answer before editing.

**Acceptance (CORE-PLAN-RESUME-1):** A user chooses **Resume planning** for a saved draft child. The Agent's first reply
summarizes the purpose, status, and place in the Epic, including the parent and the other children's statuses. It points
out open or stale details, recommends a next step, and asks one focused question without editing the Plan.

**Acceptance:** A user sends a ready Epic back to Architect, then leaves before receiving a reply. When they
return, they can continue editing the draft Epic without restarting any child’s work.

**Requirement: Return to a review.** Users can leave a review open and return later in the same Session.
`/plan-review` returns to the open review. In an idle Session, it reopens the most recently presented Plan
for a new decision or explains why the Plan is unavailable.

**Requirement: Record Plan Questions at approval.** When a user approves a Plan in the browser, RunWield
records each answer beside its question. For an unanswered question, RunWield labels the answer as a
recommended default. If there is no default, the Plan says the question remains unanswered and Engineer
will decide. The same rules apply to every Plan in a Sequence.

#### Approval and Plan Deviations

Approval covers the meaning of the Plan text the user reviewed. Changes to formatting, progress,
attachments, or run settings alone leave approval intact. RunWield uses the current run settings.

During review, users can compare an Agent’s latest revision with the immediately preceding draft.
Approval ends that comparison. Users review external edits directly. The Plan Store keeps one current
Plan with its approval and [delivery evidence](#delivery-and-publication). Users cannot restore earlier drafts.

If approved work changes materially, RunWield pauses for confirmation. `/load-plan` and execution ask the same question.
Accepting records a [Plan Deviation](#plan-deviations) and makes the revised requirement the basis for future work. Declining stops work and
preserves the current text, prior decision and unfinished work for recovery. Restarting cannot
silently accept the change.

**Acceptance:** A user approves support for two platforms. During review the Plan changes to one.
RunWield waits for a decision. If the requirement changes again while the user decides, RunWield
asks about the latest text before continuing.

### Plan authoring and external adoption

**Scenario ID prefix:** `CORE-PLAN`.

**Scope and maturity:** Current. Users can write and edit Plans without a Git repository.

**Scenario ID prefix:** `CORE-PLAN`.

**Requirement: One current version of each Plan.** The Project’s Plan Store keeps Plans outside the repository.
Users see the same Plans, edits, and status in every Session and interface, regardless of branch or worktree.
The store keeps the saved ID and lifecycle status separate from the Markdown body. Agents can read a Plan
without opening review.

**Requirement: Plan from committed code.** Before the first Planner or Architect turn in a Git Project, RunWield
opens a separate planning checkout at the committed tip of the branch where the user started. This includes starting
in a linked worktree. Staged, unstaged, and untracked application changes in the starting checkout do not enter
planning. The first draft save links the checkout to the saved Plan. When the Agent submits a change or Epic with
`write_plan` for review, RunWield assigns its branch without moving the checkout or losing changes. Non-Git planning
uses the current Project files.

**Acceptance (CORE-PLAN-10):** `wld agent planner`, `wld agent architect`, and selecting either Agent with `/agent`
open the planning checkout before the first planning file tool runs. From a linked checkout, the tool reads its
committed branch files without the launch checkout's staged, unstaged, or untracked edits. `/agent` keeps the history.

**Acceptance (CORE-PLAN-11):** The review opens with the same planning checkout on `plan/<plan-name>` for a change
or `epic/<epic-name>` for an Epic. The checkout keeps its committed, staged, and unstaged planning work. The launch
checkout stays unchanged.

**Acceptance: Keep reading the same code after a branch switch.** A user starts planning on `feature/login` and switches
their checkout to `main`. After RunWield restarts, Planner still reads the committed login code and any edits made in
the planning checkout. The user can save the draft and approve it for later without losing that checkout.

**Acceptance: See saved edits across Sessions.** A user saves an edit in Workspace and opens the Plan from
another worktree on a different branch. They see the latest text and status without a Git commit or merge.

**Acceptance: Protect a changed Plan.** If a Plan changes after a user opens it in Workspace or an Agent reads it,
a stale edit cannot overwrite it. The user or Agent must read the latest text first. Archived Plans reject edits.
After a rename or archive, users must reopen the Plan before acting on it.

**Requirement: Keep other Plans available.** If one Plan is damaged, users can still open the others.
If personal Plans are unavailable, RunWield explains the problem without opening a repository copy.

**Requirement: Use personal Plans with a remote Project.** A developer connects through `wld remote` to a Project
they’ve never cloned onto their laptop. They can write and review a Plan from the laptop, execute it against the
remote Project, and publish to the chosen target there. Their Plan and searchable Work Record stay with their
laptop account. Users can read their saved Plans on the laptop while the remote host is offline.

**Acceptance: Resume remote execution after a disconnect.** After a disconnect, the user can resume the same execution
when RunWield confirms the account, Project, repository, and execution attempt match. If any differ, RunWield leaves
the saved work on both machines untouched.

**Acceptance: A connection drops during a save.** Users can check which changes were saved before
trying again. If the edit also affects source files, RunWield preserves independent changes and
reports conflicts. A different checkout cannot silently take over unfinished work.

**Requirement: Import selected Plans.** Users can import one Markdown file they wrote or received.
No RunWield metadata is required. Only that file becomes a draft in the selected Project, with a new saved ID.
The original stays intact. Old IDs and statuses in the Markdown remain part of the body and do not set the
saved ID or status. The saved Plan remains available after the original is moved or deleted. Importing the
same path again keeps the existing Plan, edits and decisions.

Users can also import a folder, optionally including archived Plans. Importing an Epic and its children
together keeps them together. A previously imported Plan keeps its location. Selecting an archived file
within the Project keeps it archived. After a single-file import, users can open the saved Plan directly.

**Upgrading from 0.15.0.** Finish pending work before upgrading. Users
[run `wld import` once per Project](../user-documentation/workflows.md#upgrading-from-0150) to copy repository
Plans and Work Records and bring folder-based memories into the Project ID collection. Users can preview
the import and retry without duplicating unchanged data. The originals stay in place. Plans start as drafts.
Approval, execution progress and publication status do not transfer. On interactive startup, a Project with
no active or archived Plans shows the import reminder once. New Projects can skip the import.

**Requirement: Browse Plans without changing them.** Users can list Plans, read a Plan, or check its progress
without changing the Plan or Project, importing files, or starting work. A new Project shows an empty list.
If RunWield can’t read the saved Plans, it explains why. For [Guide inquiries](#request-routing) about Plan
status, Guide reads the current Project’s Plan Store by stable saved ID and cites the saved ID and status.
Guide identifies archived Plans as archived. If the saved ID is unclear, Guide asks for it or points the user
to `wld plans list`. If Guide cannot read the saved Plan, it says it cannot verify the status.

**Acceptance (CORE-PLAN-10):** After importing an Epic whose Markdown says `ready_for_work`, a user asks Guide
about the new saved ID. Guide reports that ID and `draft` without changing the Plan or opening review.
The import preserves the original Markdown.

**Acceptance (CORE-PLAN-11):** When a user gives only a retired ID with no matching saved Plan in the current
Project, Guide says it cannot verify the status. Guide does not report a status from the repository, imported
front matter, or retired workflow records. The lookup creates no Plan or Project.

**Requirement: Generated Plans are easy to read.** Generated Plans are easy to scan, explain important risks,
and provide precise implementation and verification steps. Users can reorder child Plans without breaking their
relationships.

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

- When a user opens `/load-plan`, the picker lists the current Project’s top-level Plans. Each row shows the
  first level-one heading (or Plan name), the kind (Epic, Sequence, or Planned Change), and the status in
  plain language. The title fills the available space and ends with `...` when shortened.
- The picker and command suggestions show failed, implemented, and reviewed Plans first. Ready Plans come
  next, followed by drafts, approved work, work in progress, verified work, closed work, and Plans on hold.
  Within each status, Epics and Sequences come before Planned Changes. Each group sorts by title.
- Opening an Epic or Sequence lets the user choose a child in its assigned order. Canceling leaves the
  Project as it was.
- The Plan menu lists the next useful step first, so Enter continues the Plan. Ways to review and inspect it come
  next, then **Return to planning** and resetting the worktree. **Stop or finish this Plan** comes last and holds Hold,
  User Verified, Close, and Archive. A lone choice appears directly in the menu. Drafts do not offer User Verified. An
  unfinished worktree reset comes first because the user must confirm it before work can continue.
- Inspecting a worktree, or canceling the child picker, the stop choices, or a question the menu asks, returns to the
  Plan's menu with nothing changed. Resuming a held Plan asks first only when RunWield has a warning to show.
- An Epic in progress lists its children before integration review until every child is complete or closed.
- When a Session switches Projects, the picker shows the new Project’s Plans and rejects selections from the
  previous Project, even if the names match.
- Given a new Plan from Planner, each section leads with its point, the key risk is easy to find, and every step and
  verification item is exact.
- When a user reorders an Epic’s children, the Plan picker reflects the new order and existing dependencies
  remain intact.
- Given a change to domain rules, the Epic or Plan names their owners and consistency needs and carries them into
  verification in the project's conventions.
- Given a consequential architectural choice, the Epic names affected dependencies, lasting effects, and what changing
  direction would involve. A proposed experiment states its observable result, its effect on the recommendation, and
  whether its code is disposable.

### Canonical document delivery to external hosts

External hosts can read the selected Plan and find permitted Work Records in the same Project. Users
can tell whether a record is current or has been replaced. If a document changes during a read, the
host must not present parts of different versions as one document. A refused request reveals no content
and leaves the work unchanged. See [Connect outcomes](runwield-connect-prd.md#shared-plan-and-verification-outcomes).

### Plan lifecycle

**Scope and maturity:** Current. The [Plan lifecycle reference](../plan-lifecycle.md) explains each status.

**Requirement: Show what can happen next.** Users can tell whether a Plan needs approval, is ready for
work, is running, needs recovery or is complete. A Plan on hold can resume from the stage where it paused.
All interfaces offer the same actions for the same circumstances.

- **Implemented** means work is complete and validation is pending or in progress.
- **Reviewed** means review passed and delivery is pending.
- **Verified** means RunWield confirmed delivery to the chosen branch or verified work in place in a
  Project without Git. A child can land on its Epic’s branch before the whole Epic ships.

**Requirement: Preserve decisions across interruptions.** A user who returns after approval can continue
without approving the same work again. Approve & Run starts the selected work at most once. If a dependency
is incomplete, RunWield saves the approval, names the dependency and its state, and does not start execution. Approve for
Later leaves the work waiting, even if the user previously chose to run it. A new request in another
Session cannot start waiting work. See [Plan review](#plan-review).

**Requirement: Show how work ended.** A user can mark a Plan **User Verified** with a note, close an
Epic as **Done enough** with a summary, or close work without verification and give a reason. Closing
without verification keeps unfinished work and leaves dependents blocked. Users can distinguish each
outcome from automatic verification and see whether publication succeeded.

See [dependencies](#dependencies-and-concurrent-execution) and
[archiving and deletion](#listing-direct-deletion-archiving-and-pruning).

### Epic decomposition and hold

**Scenario ID prefix:** `CORE-EPIC`.

**Scope and maturity:** Current baseline. Automatic Epic publication is target scope in
[Epic Branch Publication Workflow](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/epic-branch-publication-workflow.md).

**Requirement: Deliver independent children and preserve paused work.** An Epic is a larger outcome whose child Plans
ship independently. After Epic approval, Slicer discusses boundaries, dependencies, priorities, and a useful MVP with
the user. **Write a draft** saves reviewable children; finalization makes child selection available. Each child gets its
own review and approval. The conversation can pause and resume. `load-plan` offers the right planning, decomposition,
child selection, execution, or recovery action and explains unfinished dependencies. `wld plans` shows Epic progress and
child status separately from standalone Plans. While a child's publication is pending, loading the parent Epic shows
that state and offers the child's publication continuation. Changed child scope after an Epic revision needs the user's
review. See [Plan review](#plan-review) for returning an Epic to Architect.

**Requirement: Continue planning after approval.** Approve & Slice opens Slicer in the same Session
with the approved Epic, its existing children and the user’s review feedback. After an interruption,
the user can continue the same discussion without repeating approval or creating duplicate children.
If the Epic was renamed, users can reopen it under its new name. Another Plan with its former name
stays untouched.

**Requirement: Preserve existing child Plans.** Revising an Epic’s breakdown preserves each child’s saved edits,
Work Kind, progress, and delivery choices unless the user changes them.

**Requirement: Integrate the Epic’s code.** RunWield assigns `epic/<epic-name>` to the Architect’s checkout at
review, unless the user names a different integration branch. Slicer and the Integration Gate reuse that checkout.
Each child starts planning from the Epic branch, gets its own Plan Branch at review, and delivers to the Epic branch
by default. The user can direct an individual child to another target. Integration review and the Integration Gate
Report show confirmed child deviations with their sources.
Users can see which children reached their chosen targets and which they verified themselves.
RunWield reviews the combined changes before the user merges the Epic branch. A child with a separate target can ship before the Epic branch exists.

**Requirement: Browse an Epic and its children.** Users see the saved children in order, with their current
status. The first option in the child list opens the actions for the next incomplete child, skipping verified and closed
children. If the order is unclear, users can still open individual children and RunWield explains why
automatic continuation is paused.

**Requirement: Prepare code when work starts.** Each child gets its own checkout at its target before Planner first
reads code. Unoverridden Sequence children use the saved common target. First execution refreshes the child’s
checkout against its target, including earlier children’s published changes. RunWield preserves unpublished work.

**Acceptance:** After child A publishes and its checkout is removed, child B’s Planner can read code introduced by A
when both use the same target. Engineer continues in B’s checkout.

**Requirement: Children are slices, and their boundaries can move.** A child moves the Epic forward; it need not be a
finished feature by itself. Planner plans each child just before it runs and can reshape any unstarted sibling: move
scope in or out, or split a new draft. A reshaped sibling that was approved returns to draft. Started and validated
children keep their scope. Planner asks the user to resolve conflicts with existing requirements or started work.

Each child’s review judges that child’s work in the context of the Epic. Reviewers can leave Integration Notes
on the Epic for the final review. Readers can see which child each note or confirmed deviation came from.

**Requirement: An Epic finishes through its integration gate.** Once all included children are Verified
or User Verified, RunWield checks the combined code against the approved Epic. It runs the full Verification Command unless Mechanical Validation is off. It then runs an integration
review of the whole diff and Code Review according to the user’s settings. The reviewer request and report identify
skipped Project checks. A setup failure pauses the gate without
saving a report or creating a repair child. A pass marks the Epic reviewed for that commit.

The gate builds a scenario table at the Epic branch head. Each row shows the result, matching tests or files, and every
source that claims the ID: the Epic or an included child. The Integration Reviewer uses an Epic claim with `no tagged test`
as a place to look, like an Integration Note. A missing tag alone does not block review. The reviewer reports a finding
if the Epic outcome is missing or broken, or if a tagged test does not exercise its scenario. Later rounds verify prior
findings and check the repair for regressions without another scenario sweep.

Each run that reaches integration review saves an Integration Gate Report on the Epic. The report names the checked
commit and shows Project checks, the integration review round and result, Code Review, and the scenario table. A new
report replaces the previous one. After a pass, the Session shows a message with a link to the report. Users can also
run `wld plans report <epic>`.

Integration review and the Integration Gate Report list confirmed Epic and child deviations, including the source,
changed requirement, replacement, and reason when available. The reviewer names each affected Epic outcome and the
source in an advisory. Defects and missing work against the revised requirements remain findings.

**Requirement: Let the owner defer or decline integration findings.** While planning a repair child, the owner can
confirm several finding decisions at once, with a reason for each. RunWield saves them on the Epic. Later review
rounds ask for verdicts only on open findings and keep owner-decided findings closed. The Integration Gate Report
and Epic Work Record list the decisions. RunWield does not create a follow-up Plan for deferred findings. If no
findings remain, Planner can submit the repair child for review as a Plan that needs no repository changes. The
gate waits for the child to finish, including a [no-change completion](#workflow-completion-and-automatic-recovery).

Users can follow each finding from the first review through repair. Later reviews explain which
findings remain open and whether the changes introduced regressions. A new commit on the Epic branch
needs another review. Earlier findings and the review count stay visible.

Before the third review, findings lead to a draft repair child. From the third review onward, the
user can plan another repair, take over the whole review in Code Review if Project checks passed or were off, or
pause with the report saved. The report distinguishes human approval from AI approval and keeps
unresolved findings visible. A change request in Code Review starts repair without asking twice.

If only unstarted repair drafts block the Epic, users can retry integration review. A successful retry
closes the drafts it checked and records why. Drafts edited during review stay open. New findings update
the latest repair draft and preserve the author’s other edits. Started repairs must finish before retry.
Users can merge the reviewed Epic branch or open a pull request. They can reopen the children's saved
[Manual QA checklists](#manual-qa-checklist).

**Requirement: Hold and resume.** **On hold** means paused and resumable. A held Plan keeps its previous stage and an
optional reason. **Resume from hold** checks for relevant changes or missing work, then resumes, warns, or offers
recovery choices. **Reset status to draft** keeps the Plan body and offers to keep unmerged work; deleting work needs
confirmation. Holding an Epic pauses access to its children and keeps their statuses; resume the parent before working
on a child. A child held on its own stays held after the parent resumes. Holding one child leaves its parent and
siblings active. Listings show held work separately from active and finished work.

**Acceptance scenarios:**

- A user adds a child to an Epic in one Session. Another Session sees the new child immediately, even before
  any code has been published.
- If the order of two children is unclear, the user can inspect either child. Automatic continuation
  waits for the user to resolve the order.
- A user resumes planning after an interruption. Slicer returns to the open question and preserves
  existing children. Choosing a draft child opens Planner.
- A child passes validation but publication fails. The Epic waits until delivery succeeds or the user
  verifies the child. The child’s publication result remains visible in either case.
- After a child ships, the next child on the same target starts with those changes.
- A user retries integration review. If the review finds more problems, RunWield updates the existing
  repair draft and keeps the user’s other edits. If the review passes, the Epic shows the reviewed commit.
- **CORE-EPIC-1** Given an Epic whose children claim scenarios, when the Integration Gate runs, then the Epic report
  lists each claimed scenario’s result at the Epic head commit with every source that claims it.
- **CORE-EPIC-2** Given an Epic scenario with no tagged test, when the Integration Reviewer reviews, then the gate does
  not block for that reason alone.
- **CORE-EPIC-3** Given a gate pass, when the run ends, then the user sees the pass message and can open the Integration
  Gate Report.
- **CORE-EPIC-4** Given two open integration findings, when the owner confirms in Planner that one is deferred,
  the next review needs a verdict only on the other. The deferred finding stays closed even if the reviewer names it.
- **CORE-EPIC-5** Given a Planner Session for an Epic child, when the owner confirms an Epic requirement replacement,
  the Epic stays approved and the next integration review receives the old and new text.
- **CORE-EPIC-6** Given a delivered child with a confirmed deviation, the integration review and report name the
  child and show the old and new requirement. The reviewer checks the revised requirement.
- **CORE-EPIC-7** Given an Epic with deferred and won't-fix findings, its Work Record lists each decision and reason
  under **Deferred findings**.
- A user puts a child on hold, then pauses and resumes the parent. The child stays on hold.

### Factory Router execution

**Scope and maturity:** Standalone Router operation with optional GitHub issue-comment publication for a trusted
single-user factory worker. General factory
workflow execution, unattended PR publication, and Pi Durable checkpoint integration remain proposed work.

**Requirement: Route without starting the selected workflow.**

The factory Router reuses RunWield's Router instructions, configured model and credentials, and `triage_report`
normalization. The first operation classifies supplied input only; its sole tool is the typed report. The working
directory is private runtime space, not a repository checkout. It does not inspect repository files, invoke shell
commands, write project files, or transition to another Agent. It states material uncertainty in its summary instead
of claiming repository discovery. Freeform model prose is not a successful routing result. Confined repository
discovery will be added with checkout support.
This bounded worker uses direct Pi model providers, disables optional extensions and Skills, and neither installs
helper binaries nor reads desktop Mnemoteca memories. Explicit shared-memory integration and external CLI model
backends are outside this first slice.

**Requirement: Save operation identity before reasoning and the result before acknowledgement.**

Operation records under `~/.wld/factory/` retain the explicit Project ID and admitted inputs. A native file lock
serializes the same operation across processes; atomic synchronized replacement publishes its receipt. Replacement
workers need the same persistent HOME. Saved results replay without repeating reasoning. Interrupted reasoning may
run again before its typed result is saved; reasoning itself has no implementation/publication effects. This is not
an interrupted model checkpoint. This guarantee covers process/pod replacement with intact storage, not host or disk
loss.

**Requirement: Publish a routing comment through a deterministic Core-owned transition.**

When the admitted operation requests a GitHub issue comment, Core saves the typed routing result before making the
publication request. The model cannot choose the destination, invoke GitHub, or access the credential. Core verifies
the pinned repository and issue IDs through the fixed GitHub API origin, identifies the authenticated user, and saves
the comment body and publication intent before POST. The comment contains the routing intent, complexity, escaped
summary, and an operation marker. The worker reads a deployment-configured credential file; callers cannot select
credential paths or API hosts. Redirects are refused rather than forwarding credentials to another destination.

After a lost POST acknowledgement, Core searches all accessible comment pages for its authenticated author's exact
marker and body. Other authors' copied markers are not publication evidence. One matching comment supplies the durable
comment ID and URL; conflicting or multiple own comments remain unresolved. If a prior POST might have happened but
no matching comment is visible, retry reconciles again without another POST. A definitive rejected POST response
permits a later creation attempt after repairing the external prerequisite. Network failures, timeouts, malformed
successful responses, and server errors do not grant that permission. Rate-limit headers persist a retry time so
worker restarts do not repeatedly call GitHub during backoff. There is no unbounded in-process retry loop.

The operation is Completed only when its requested comment has a saved publication receipt. A completed receipt
replays without another model turn or network call. Routing completion and comment publication do not authorize or
claim implementation, Plan approval, or code delivery. This first publisher requires a user token that supports
GitHub's authenticated-user endpoint; GitHub App installation identity and enterprise API hosts remain outside scope.

The explicit Project ID is checked against the original operation and must match the active Project registered during deployment. The controller checks the namespace binding before issue intake or dispatch. The worker independently checks it before receipt access, routing, or publication.
[ACP Factory operations](runwield-acp-protocol-prd.md#factory-router-operations) owns the wire contract and acceptance
journeys. Routing completion is distinct from the delivery conclusions below.

### Execution, validation, and recovery

After approving a Plan, I can run the work, follow validation, and see whether delivery finished. I can
resume interrupted validation from a saved Core Session or an external host.

A Quick Fix can start without a Plan. Engineer makes the change and RunWield runs Mechanical Validation when repository
files changed, unless checks are off. Auto runs affected tests when available, using the checkout before Engineer
starts as the baseline. Earlier user edits do not add tests. If a full check fails, the next check after repair is full.
Engineer may end a turn in plain text without calling `task_completed` to present a root-cause diagnosis
and proposed fix before editing, share an exploratory artifact for feedback, ask the user to verify something only they
can check, or ask a question; RunWield keeps the Session with Engineer without labeling that pause a blocker. When a Quick Fix touches no tracked or non-ignored repository files (for
example, only gitignored artifacts or external config), Engineer may call `task_completed` with `noRepoChanges: true` to
skip Mechanical Validation.
See [Agent checkout selection](#tui-conversation) for the Quick Fix directory and [Session continuity](#session-continuity)
for the checkout checks on resume.
If delivery stops, RunWield recovers automatically when possible and explains any decision the user needs to make.

```mermaid
graph TD
    A[Approved and ready] --> B[Isolated worktree]
    B --> C[Implementation]
    C --> D[Mechanical Validation]
    C -->|Git Plan with no changes| N[Owner confirmation]
    N -->|confirm| U[User Verified]
    N -->|follow-up| NR[Engineer follow-up]
    NR --> C
    D -->|passes or skips| E[AI review]
    E --> F[Code Review]
    F -->|approve or skip| G[Publication]
    G --> H[Verified]
    D -->|fails| R[CI repair]
    R --> D
    E -->|findings| AR[AI review repair]
    AR --> AC[Mechanical Validation: affected, full, or skipped]
    AC -->|passes or skips| E
    AC -->|fails| R
    F -->|patch changed| HR[Owner-requested repair]
    HR --> HC[Mechanical Validation: affected, full, or skipped]
    HC -->|passes or skips| F
    HC -->|fails| R
    F -->|reply only| F
```

#### Workflow completion and automatic recovery

**Confirm delivery or preserve a way to continue.** RunWield carries an accepted delivery workflow to confirmed
publication unless I choose to abandon it. If an approved Git Plan changes no repository files, I can confirm
completion as User Verified without publication. A Project without Git completes verification in place. Failed checks,
retry limits, internal errors, canceled turns, and pauses preserve my work and the next step. If I abandon the
workflow, RunWield keeps unmerged work unless I authorize deletion or cleanup can finish without losing it.

**Repair a rejected implementation checkpoint in the execution checkout.** In Core or through Connect, RunWield
sends the Git hook output to the Repair Engineer in the same checkout. The Plan stays in progress until the checkpoint
succeeds. RunWield retries the checkpoint after each repair and starts CI and AI review after success. If the repair
limit is reached, RunWield asks before starting another repair.

**Repair rejected publication commits where they ran.** RunWield sends a rejected source seal to CI repair in the
execution checkout. After the fix, RunWield runs validation and review again. For a rejected staging merge,
reintegration, or conflict-repair seal, the Engineer gets the Git hook output in the saved staging checkout.
RunWield preserves the merge parents and retries publication within the existing repair limit.

**Repair failed worktree setup in the checkout where it ran.** In Core and Connect, RunWield gives the Repair
Engineer the setup command and output. RunWield retries setup after the repair. The Plan stays ready until startup
setup succeeds. After two automatic startup repairs, I can allow another repair, edit the Project command, or stop.
If I stop, a later start in Core or Connect asks me to confirm or correct the command and keeps my changes.
If startup setup moves Git history, RunWield keeps the checkout and asks me to edit the command or stop.
For staging, RunWield keeps a rejected setup's merge state and retries within the publication repair limit.
If staging setup moves Git history or changes the conflict stages, RunWield saves the checkout and rebuilds staging.
It gives one repair turn for this failure and pauses if setup moves history or changes the conflict stages again.

**Validate new execution edits in the same run.** If an edit outside a Git hook changes the execution worktree,
RunWield checks the updated candidate in the same run. It does not reuse CI results, AI review, or Code Review approval
from the previous candidate. If a repair report, Reviewer response, or Code Review answer arrives for the previous
candidate, RunWield ignores the answer and validates the new candidate in the same call. If CI changes the worktree
again after one automatic retry, RunWield pauses.

**Open saved progress and continue the same work.** I can open a Plan by ID and see its saved execution,
validation, and publication status without changing the Plan or checking a remote. I can read the Plan
from another client or [take over the work](#one-writer-per-plan). A missing worktree can pause execution
while the Plan and other saved work remain available.

**Resume the work that was approved.** RunWield resumes an interrupted execution or repair in the Session and
checkout where it was left. When Validation Repair Engineer stops for input during interactive Plan validation, my
next message goes to the same Engineer with the repair conversation and tool results. I can reply again after I reopen
the same Session. Reopening alone does not rerun the check or send the repair instructions again. If the checkout or
branch changed unexpectedly, RunWield preserves the work and explains what I can do next. A saved implementation or
repair report can finish that same work after restart.
If RunWield cannot tell which work a report belongs to, the report and changes remain available and execution
pauses for my decision. This also applies to named Quick Fix Plans. When Engineer stops a Quick Fix repair
with a blocker, I can continue the repair. Mechanical Validation runs before any optional
[Manual QA checklist](#manual-qa-checklist) starts.

**Recover automatically where possible.** RunWield fixes its own internal problems and resumes from the last
completed step, preserving user content, approvals, and permissions. Opening saved progress leaves work as
saved. If RunWield cannot verify that an action finished or that work is safe to replace, it keeps the work and
reports what remains uncertain. It checks the result of an interrupted edit or publication before attempting
the action again. Detailed diagnostics are available on request.

**Give the user a concrete choice when needed.** When RunWield needs an outcome decision or an external
prerequisite, it explains what happened, which work is safe, what the user can do, and what Retry will continue.
If the user needs to run a command, RunWield provides the command with the actual values. The workflow stays
open while it waits.

**Recover after disconnect.** Remote edits and Project work remain on the server. Completed personal saves and
Session history remain on the laptop. Reconnecting restores the saved context, checks what finished remotely,
and reports what is still uncertain. I choose whether to continue. If delivery is confirmed for the current
work, my next ordinary turn returns to the Project and the last selectable Agent unless I choose another.
If I ended execution before disconnecting, reopening respects that choice. A Session that never entered
execution keeps its chosen directory and Agent. See [Laptop-owned remote Session saves](#laptop-owned-remote-session-saves)
and [Remote connection](#remote-connection).

**Continue delivery from an external host.** After accepted Semantic Review, RunWield Connect resumes through
the configured Code Review, recording, and publication steps. Confirmed Git delivery earns Verified. When I
approve work in a non-Git Project, the host records the work before verification completes in place. A restart
preserves completed decisions and work through validation, Code Review, recording, publication, and cleanup.
Connect uses the external host for repairs and Work Records and needs no RunWield model preset. An external host can
suggest manual checks in its conversation after delivery, except for Epic repair Plans. Core's
[Manual QA checklist](#manual-qa-checklist) setting does not control Connect suggestions.
See [Connect review and verification](runwield-connect-prd.md#shared-plan-and-verification-outcomes) and
[Connect Preview acceptance](runwield-connect-prd.md#preview-acceptance) for availability.

**Acceptance scenarios**

- If two clients try to start the same Plan, only the current writer proceeds. An independent Plan can still start.
- If a Project moves and the worktree is unavailable, I can open saved work and start other Plans.
- If validation stops and the checked files still match, retry resumes at the saved step. A material change to the
  code reruns the checks and Semantic Review before a new Code Review decision.
- If a failed check leaves Validation Repair Engineer waiting for a decision, I can ask an ordinary question and
  reopen the same Session to answer it. The Engineer sees the earlier exchange. One accepted report resumes validation
  for that repair. A message or a report from a different repair does not advance validation.
- If the landing branch advances during publication repair, RunWield keeps the accepted resolution and merges the new
  commits into it. A clean merge continues to publication without repeating validation or review. If new conflicts
  occur, RunWield resumes repair in the same staging checkout with the earlier resolution preserved.
- If the network drops after delivery may have finished, reconnect reports what RunWield can confirm before I retry.
  A report from earlier work cannot finish a newer execution.
- If all automatic retries fail, the Session shows the cause, the work it preserved, and the next available action.

#### Execution worktrees and preparation

**Scenario ID prefix:** `CORE-EXEC`.

**Execute approved work in isolation.** Approved Git work starts from **Ready for Work** in an isolated worktree.
Existing changes in the user's checkout stay in place. First execution reuses the Plan's planning checkout, refreshes
the saved target, and keeps local-only or local-ahead target commits. Only commits made since the planning base replay
onto the refreshed target. Pending files and their staging state stay intact. A conflict or failed refresh leaves
execution unstarted. RunWield takes the baseline after refresh and setup; reopening a started execution keeps its
original baseline.

**Prepare the worktree before Agent work.** RunWield runs the Project's configured worktree setup command, or a
command the user confirms, before the first commit that runs the Project's Git hooks. If hooks exist and there
is no command, RunWield asks for a command or confirmation that setup is unnecessary. RunWield remembers that
choice and any correction for future worktrees. After a setup repair, RunWield can use a command edited in that
checkout if the Project already has a nonempty approved command. A command from the repository cannot replace a
missing approval or an explicit skip. If preparation fails or is canceled before first execution, the Plan stays
ready. The worktree and setup output remain available for retry. After recreation, resuming retries unfinished
setup without asking to recreate the worktree again. Resuming a prepared worktree reuses its setup. RunWield records
only the edits made by setup and includes them in the next commit. Earlier user edits remain available for implementation.

**Carry the Project's setup into new worktrees.** New planning, execution, and Tutorial worktrees carry the
primary checkout's uncommitted Project settings, domain glossary, and RunWield-managed Git ignore rules.
RunWield merges compatible changes from the target branch and reports conflicts before creating a worktree.
A reused worktree keeps its own setup. Validated Init output and RunWield's settings changes land with
the work. Unrelated user edits and staging stay intact, including if local publication stops midway.

**Pick up the same worktree after an interruption.** If the worktree is still available, RunWield keeps the same
attempt, baseline, and files. Before first execution, RunWield can restore a missing planning checkout without
asking. After an interrupted SSH worktree replacement, opening the Plan can recover the replacement once RunWield
confirms it is safe. Missing code does not prevent opening or editing the saved Plan.

**Ask before recreating a started execution's worktree.** When the user resumes execution in `wld` and the worktree
is missing, RunWield shows the path, warns that it cannot recover uncommitted changes, and says whether it found
commits it can keep. **Yes** is the default. RunWield recreates the worktree, keeps verified commits or starts from
the saved baseline, and continues in a new attempt. The approval and review baseline stay. Earlier completion and
validation results no longer apply. **No** or closing the question leaves the Plan and repository unchanged. If
RunWield cannot verify that recreation is safe, it reports the problem without changing the files.

**Acceptance scenarios**

- I can confirm the Verification Command and worktree setup independently during Init. I can reopen Init to
  complete a missing choice. A corrected setup command leaves the Verification Command and other settings intact.
- Opening a draft child or refreshing its planning context preserves saved planning edits without requiring
  dependency setup or Git hooks. Execution preparation and implementation commits run the Project's hooks.
- If a Git hook needs dependencies, the approved setup finishes before that hook runs and before Engineer starts.
- If a checkout has local edits before execution, I can start the approved work in isolation and keep those edits.
- **CORE-EXEC-23** Given a started Plan whose worktree is missing, when I execute it and accept the default answer,
  then RunWield recreates the worktree, keeps the commits it can verify, and continues execution as a new attempt.
- **CORE-EXEC-24** Given a started Plan whose worktree is missing, when I decline to recreate it, then the Plan and
  repository stay unchanged and I can choose again later.
- If I have approved planned work in a non-Git Project and setup is interrupted, I can resume in the same files.
  [Connect isolated implementation](runwield-connect-prd.md#isolated-implementation)

#### Plan deviations

[Approval and Plan Deviations](#approval-and-plan-deviations) describes how users confirm or decline
changes to the saved Plan after approval.

**Record a change during execution.** Plan Engineer, Frontend Engineer, and Validation Repair Engineer can propose
a Plan Deviation during an active execution in every collaboration style and Execution Backend, including in a
resumed or compacted Session. I confirm the requirement being replaced, its replacement, and an optional reason.
The saved decision applies in execution, Semantic Review, and Work Records. Closing the prompt or canceling leaves
the approved requirement in place. If the Plan or execution changes while the prompt is open, RunWield asks for a
current decision. If the host cannot ask for confirmation, the turn stops and the work stays available.
A uniquely quoted requirement can go to confirmation even if the saved Plan wraps the text differently. If the quote
cannot identify one passage, RunWield returns the saved Plan text so the Agent can correct the quote without searching
the Plan Store.

**Record a change on the parent Epic.** In native RunWield, Planner can use `record_plan_deviation` for the current
Plan's parent Epic without an active execution. Execution Agents can also select that target. The owner can confirm a
requirement replacement, one or more finding decisions, or both in one prompt. RunWield uses the saved parent and
checks the Epic and parent relationship again before saving. The default target remains the active execution Plan.

**Show child deviations with Epic evidence.** Each confirmed deviation stays on its source Plan. Integration review,
the Integration Gate Report, and the Epic Work Record list the child deviations. RunWield leaves the Epic body unchanged.

**Acceptance scenarios**

- Given Pair or autonomous execution, a request to replace an approved requirement prompts for confirmation.
- CORE-PLAN-DEV-1: A unique quote with different line wrapping prompts me to confirm the saved passage on the first call.
- CORE-PLAN-DEV-2: A paraphrased or ambiguous quote does not prompt me. The Agent gets the saved text for a retry.
- Given a restored execution or repair Session, I can confirm a deviation and see it after reopening the Plan.
- If the Plan changes again while I decide, my answer only applies to the Plan I saw.
- If confirming a child deviation is interrupted, retry keeps one saved entry on the child. The Epic reads that entry
  for integration review and reporting. A standalone Plan or a Sequence child keeps its own entry.

<a id="validation"></a>

#### Validation (ID prefix: CORE-VAL)

**Check the change against the approved Plan.** Workflow Validation applies the Project’s Mechanical Validation policy, then
reviews the change against the approved Plan. The Plan shows whether implementation finished and whether
validation passed. Failed checks and review findings go to a repair Agent in the execution worktree.
See [Semantic review and repair](#semantic-review-and-repair-id-prefix-core-rev).

**Confirm the Verification Command once.** Validation reuses the command confirmed during Init or an earlier
validation across worktrees, repairs, and resumed Sessions. If checks are enabled and there is no command for the checkout or Project,
RunWield asks and remembers the answer. A full-Project command chosen during planning stays with the Plan.
A new user choice replaces a saved command. Discovery fills in missing settings and preserves confirmed
commands, including their shell syntax and checkout-specific fixes.

**Choose which checks run.** Agents run focused checks and report the commands and results. RunWield uses
`mechanicalValidation` from the primary checkout, with a Project setting taking precedence over a personal setting.
I can ask for a full run earlier. Outside managed work, the Agent runs the Project’s checks.

| Mode             | Mechanical Validation                                                                                                                                                                                                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto` (default) | Run the full Verification Command for the first Plan check, after a failed Plan check, and at the Epic Integration Gate. For Quick Fixes and Plan review repairs, run affected tests when available. Review repairs compare against the last passing full check. An independent change to the candidate requires a new full Plan check. |
| `full`           | Always run the full Verification Command. An invalid setting also uses this mode.                                                                                                                                                                                                                                                       |
| `off`            | Skip Project checks without asking for a command. Review and delivery continue.                                                                                                                                                                                                                                                         |

For affected tests, RunWield substitutes the selected files for `{tests}` in `affected_tests_command`. When selection
or command preparation fails, including when this setting is absent, RunWield runs the full Verification Command and
shows why. Cymbal may miss tests affected by callbacks or dynamic calls. An affected run can pass even when a test it
did not select would fail. See [Mechanical Validation settings](../user-documentation/settings.md#mechanical-validation).

**Confirm a Git Plan with no repository changes.** When Engineer reports completion and the execution worktree has no
repository changes, RunWield shows the report and asks whether the Plan is complete. **Mark verified** records User
Verified with the owner's confirmation and the report. RunWield skips Project checks, AI review, Code Review, and
publication. The Delivery Report shows which steps did not run. RunWield records a Work Record if automatic recording is
enabled and continues an Epic as for other completed children. RunWield cleans up the worktree and owned branch when
cleanup is safe. A cleanup warning does not change the Plan's status.

**Send follow-up to Engineer** resumes the work without using an automatic repair or review allowance. When Engineer
reports again, RunWield checks for changes. **Come back later**, cancellation, or a host that cannot ask leaves the Plan
Implemented with the saved question. RunWield checks for changes again before accepting an answer. If files changed,
RunWield discards the answer and runs normal validation. Saved Quick Fix Plans and non-Git Plans keep their usual paths.

**Keep complete validation output available.** Users can read the end of the latest output and open
the full log. They can also inspect earlier runs. If the log cannot be saved, RunWield shows the available output
and reports the problem while keeping the actual check result.

**Show what the repair verified.** After the final edit, Validation Repair Engineer reruns the checks that
failed and focused checks for the repair. Its report gives the commands and results, identifies unverified
items, and identifies RunWield’s pending check. A timeout or interruption is reported as incomplete
evidence. If I ask for more help after the automatic repairs end, Engineer sees my instructions and the
latest failure and commit, when available.

**Report current results.** The status and Delivery Report distinguish a full pass, an affected pass with its test
file count, and a skipped check. A check that cannot start reports failure. Skipped tests remain skipped. RunWield
only uses test results from the current run. Interrupted validation shows as paused. After restart, saved checks keep
their results and validation resumes on unchanged work. Code repairs use the check selected by the Project setting.

**Show evidence for claimed scenarios.** RunWield checks each claimed Scenario ID against tests at the checked
commit. Affected runs also include test files tagged with claimed IDs. AI review and the Delivery Report show matching
fresh JUnit results. Without individual results, only a passing full check can report `tagged; suite passed`.
RunWield reports a missing tag, and delivery can continue. A test that carries the ID without exercising the scenario
makes a false evidence claim that blocks AI review.

**Ask before doing more automatic repair work.** Each executable Plan, including each Epic child, gets three
CI repairs automatically. When enabled, the full check after a CI repair runs, even after repair three or a user-approved
extra repair. If the check still fails after the allowance runs out, RunWield saves the failure and asks before
another repair. The [Recovery actions](#recovery-actions) apply in a live Session and when reopening the Plan or
resuming without a Session. A changed candidate must pass a new check. Changing files does not restore allowances.
If RunWield cannot start a repair, it retries the handoff once. The handoff retry does not count as a CI repair.
If both attempts fail, RunWield keeps the failed check and work, explains why the repair could not start, and offers
**Resume repair**.

**Keep validation counts with the implementation.** Plan metadata records completed full or affected checks,
CI repairs started, full and short AI reviews accepted, and AI repairs started. Review rounds record the numeric
findings for that round. Missing commands, operational interruptions, skips, rejected verdicts, Code Review
revisions, and publication repairs do not add to these counts. A completed command with a nonzero exit or timeout
counts as one run. The counts survive Session changes, retained-work replanning, reapproval, publication, and
archive or restore. A successful destructive reset that returns the Plan to draft clears the counts. A pending or
failed reset retains them. Counts do not depend on optional [Usage recording](#usage-measurement-and-export-id-prefix-core-usage).

**Keep the Delivery Report with the Plan.** After RunWield confirms publication, the Session shows the Delivery Report.
The report records the checked candidate, the delivered commit, the review decisions, Mechanical Validation results
and log paths, and the Work Record outcome. The report shows the same totals and per-round findings as Plan metadata,
including after a Code Review takeover. Use `wld plans report <plan>` after the worktree is removed. Add `--json`
to print the structured counts and saved evidence. A report failure preserves Plan counts and does not stop confirmed
delivery.

**Acceptance scenarios**

- **CORE-VAL-1** Given a Plan that claims a scenario and a passing test named with its ID, and JUnit results at
  `test_results_path`, when validation passes, then the Delivery Report shows `test passed` with the test name.
- **CORE-VAL-2** Given no configured results, when the full Verification Command passes, then a tagged scenario shows as `tagged; suite passed`.
- **CORE-VAL-3** Given a claimed scenario without a tagged test, when validation passes, then the report shows
  `no tagged test` and delivery continues.
- With checks enabled and no configured Verification Command, validation asks once. Repairs and resumed validation reuse the choice,
  which remains in Project settings after worktree removal.
- When Validation Repair Engineer reports a completed code repair, RunWield applies the Project’s check policy. If the
  check fails, the workflow stays in repair. For a publication conflict, RunWield checks the staged merge before
  publishing. A repair report does not make a check pass or grant permission to publish.
- If a long validation run fails, I can find the complete log from progress and Delivery Evidence. The repair
  Agent can read the same log, including early errors that are outside the preview.
- If two CI runs fail with different errors, Engineer follow-up uses the latest failure and includes my instructions.
- If the checks passed before a restart and the files are unchanged, validation resumes at Semantic Review.
- **CORE-VAL-7** After the third automatic CI repair completes, the check still runs, including after a restart.
  A pass advances to the next gate. A failure saves the result and asks before repair four.
- **CORE-VAL-4** When I load an Implemented child with an exhausted failed check, Validate shows its saved choice
  before running CI or starting an Agent. Dismissal keeps the decision. Typed retry does not approve more work.
- **CORE-VAL-5** Continue sends the latest saved failure; follow-up sends it with my instructions. The repair gets
  its full check. The same answer cannot start two repairs, and an answer for a changed candidate cannot start a repair.
- **CORE-VAL-8** When I resume validation and the recorded local target and its upstream configuration are missing,
  RunWield can restore the branch from its same-name `origin` tracking ref if a fresh fetch confirms the branch still
  contains the recorded target commit. The saved worktree stays intact. A stale tracking ref alone does not let
  validation continue.
- **CORE-VAL-23** When a Git hook rejects the implementation checkpoint in Core or Connect, the Repair Engineer
  receives the hook output in the saved execution checkout. RunWield retries the checkpoint before CI or AI review.
  If the repair limit is reached, RunWield offers the existing repair choices and preserves the work, even when
  Project checks are off.
- **CORE-VAL-24** When a repair report or review answer arrives for a candidate that changed, RunWield does not use the
  answer and runs validation on the new candidate in the same call.
- **CORE-VAL-6** Retained work keeps its counts through reapproval, publication, archive, restore, and report
  failure. The report matches Plan metadata. An interrupted reset retains the counts; a destructive reset that
  finishes in draft clears them.
- **CORE-VAL-9** When the Verification Command fails after Engineer reports completion, RunWield starts the repair in
  a new segment without asking me. The full command runs again after the repair.
- **CORE-VAL-10** When the repair handoff fails once, RunWield retries it and starts the repair. The retry does not use
  a CI repair.
- **CORE-VAL-11** When the repair handoff fails twice, RunWield pauses validation and explains the reason. The TUI
  does not show a send failure or restore the submitted draft. **Resume repair** starts the saved repair.
- **CORE-VAL-12** Given `auto`, a valid `affected_tests_command`, and a Plan whose full check passed, when an AI review or Code Review repair completes, then RunWield runs only tests affected since the full check and tests that carry the Plan's claimed scenario IDs.
- **CORE-VAL-13** Given `auto`, when a full or affected Plan check fails, then the check after the CI repair runs the full Verification Command, including after a restart.
- **CORE-VAL-14** Given `auto` and a valid `affected_tests_command`, when Engineer completes a Quick Fix or its repair, then RunWield runs affected tests, including new untracked test files. Files the user changed before the Quick Fix started do not add tests.
- **CORE-VAL-15** Given `auto`, when RunWield cannot select or run affected tests, then it runs the full Verification Command and shows the reason.
- **CORE-VAL-16** Given `off` and no Verification Command, when a Plan is validated, then RunWield does not ask for or run a command. AI review and delivery continue, the Delivery Report says `Skipped`, and the count of completed checks stays the same.
- **CORE-VAL-17** Given `full` and a valid `affected_tests_command`, when any check runs, then RunWield runs the full Verification Command.
- **CORE-VAL-18** Given `auto`, when the Epic Integration Gate runs, then it runs the full Verification Command. Given `off`, the integration review continues and its request and report say that Project checks did not run.
- **CORE-VAL-19** Given a Plan that waits after failed CI repairs, when I set `mechanicalValidation` to `off` and resume, then validation continues to AI review without another check or repair. An edit to the setting in the execution worktree alone has no effect.
- **CORE-VAL-20** When Engineer completes an approved Git Plan without changing repository files, RunWield asks me
  once with the completion report. My confirmation records User Verified without checks, reviews, or publication.
- **CORE-VAL-21** If I come back later or RunWield restarts before I answer, the Plan stays Implemented. Continuing
  validation returns the same question without running checks or starting an Agent.
- **CORE-VAL-22** If repository files change before RunWield saves my answer, the answer does not verify the Plan.
  RunWield validates the updated work as usual.

#### Manual QA checklist

Core can suggest manual checks today. Automated Tester execution and QA Environment Profiles remain deferred.
[Automated QA proposal](automated-qa-prd.md)

**Give the owner concrete manual checks.** Automatic generation is off by default. In
[/settings](../user-documentation/settings.md#manual-qa-checklist), I can turn on **Generate Manual QA checklist**
for all Projects or for this Project. An explicit Project choice takes precedence. When on, Core shows a short
unchecked checklist after a Quick Fix passes or skips Mechanical Validation, or a standalone Plan finishes verified delivery.
The checklist uses the Plan's manual checks first when available. I can reopen a saved checklist from the Session
with generation off.

**Keep Epic checks together.** When generation is on, Core saves a checklist attachment for each delivered Epic child
except repair Plans created by the Epic Integration Gate. Repair Plans still run Project checks, AI review, and Code
Review under the usual settings. A retry preserves the saved checklist, including any edits, and creates no duplicate.
Saved checklists stay with the Epic through archive and restore. Turning generation off keeps saved attachments available.

**Keep advice and validation results clear.** The checklist suggests checks I can perform. Successful validation,
verified delivery, Work Records and Epic continuation do not depend on generating or using a checklist. If generation
fails, Core shows a warning and keeps the successful result.

**Acceptance scenarios**

- With no preference, a Quick Fix passes its checks and returns to Engineer. A standalone Plan or Epic child finishes
  verified delivery with a Delivery Report and no QA turn. Work Record eligibility does not change.
- I turn generation on for all Projects and off for this Project. A delivered child here adds no checklist and the Epic
  continues. A Project without an override inherits On and gets a checklist after verified delivery.
- I turn generation off after receiving a checklist. I can still open the saved Session entry or Epic child attachment.
- **CORE-VAL-25** Given Manual QA generation is on, when a repair Plan from the Epic Integration Gate finishes
  verified delivery, then Core starts no Manual QA turn and saves no checklist. The Epic can continue.

#### Code Review gate

**Offer Code Review before publication.** By default, RunWield offers Code Review after automated
validation. Users can change this preference. When offered a review, I can open it, skip it, or close
the offer to come back later. Closing or canceling an open review, including with Escape, keeps the implementation,
checks, and review pending. Retry or `load-plan` reopens the review with a working link.

**Keep the conversation with the reviewed change.** I can ask Engineer a question, request an edit, or do both.
If the Git patch stays the same, Code Review reopens with the same diff, decision status, and CI results. If Engineer
changes the patch, RunWield shows **Changes requested** and resets approval. After repair completes, RunWield runs
CI and reopens Code Review with the new diff and the existing conversation. This repair path proceeds from CI to
Code Review. A blocker keeps repair pending and keeps my changes. The live review URL stays the same through
these rounds until approval.

In a non-Git Project, even a question follows the repair-and-check flow. Feedback from a review surface
without chat also follows that flow. See [Standalone code review](#standalone-code-review) for `wld review`.

**Apply the user's decision to the displayed code.** On browser reload, the review shows the current patch.
Approval or feedback from an older page applies only while its patch still matches. If the checkout is
unavailable or the patch changed, RunWield keeps review open and asks me to reload. Scope changes agreed in
chat need a confirmed [Plan Deviation](#plan-deviations).

**Reach the live review from the terminal.** The TUI shows **Waiting for Code Review** and a clickable link
once the review is ready, including on resume or when the browser does not open automatically. The message
input stays available during Plan and Code Review. Immediate commands such as `/plan-review` work while the
review waits. Ordinary messages queue until the turn can accept them. The validation progress and results
card returns when review ends, and the review card shows the outcome.

**Change review policies in settings.** In `/settings`, I can set Code Review and Guided Review at Project or
global scope and set the global default Project trust preference. Project overrides take precedence. Guided
Review offers **Auto**, and Code Review's `none` setting appears as **Never**.

**Acceptance scenarios**

- With default settings, I can skip Code Review or leave it pending. Setting Code Review to `always` requires it.
- If I close a Code Review, the Plan stays **Reviewed**. Resuming with `load-plan` offers review again.
- If the patch changes while two browser tabs show the review, only the refreshed tab showing the current patch
  can submit a decision.
- If Engineer answers a question without changing the patch, the same patch reopens and approval is still
  available. If Engineer changes the patch, the same link shows the new diff after fresh checks.
- If I request a scope change in chat and cancel the Plan Deviation prompt, the approved scope still applies.

#### Delivery and publication

**Scenario ID prefix:** `CORE-PUB`.

**Deliver validated work and confirm where it landed.** RunWield reports which commit it validated, which
branch received it, and whether publication finished. I can check whether the validated commit reached the
chosen branch. Until then, I can see that validation passed and delivery is pending. After confirmation,
the result stays visible even if the branch or worktree is removed. A new execution has its own
delivery status. A non-Git Project shows the result of verification in place.

**Choose where a standalone Planned Change lands.** Automatic merge into the target branch is off by
default. I can change it in `wld settings`. Project settings take precedence over personal settings.
For newly planned work, the starting branch is the intended target unless the user or Project names another branch.
RunWield remembers the target even if the user switches branches. A legacy ready Plan that has no saved target or
planning checkout keeps its earlier target fallback.

- **Off.** RunWield publishes to `plan/<plan-name>`. The completion report says **Ready for your merge/PR**
  and shows both the Plan Branch and the intended target.
- **On.** RunWield publishes to the target branch.

Retry keeps the selected landing branch. Confirmed publication to that branch makes the Plan **Verified**.
Children use the parent’s branch unless the user chooses a different target. If I merge a reviewed Epic myself, I can ask
RunWield to verify the reviewed commit on the final target and generate the Epic Work Record. Browsing the
Plan picker leaves publication status as saved.

**Keep delivery choices with the work.** RunWield remembers the delivery choices for work already in
progress. New work uses current preferences. In managed SSH, personal preferences come from the laptop.
A non-Git Project can remember approval for planned work and for Quick Fixes separately.

**Target: Publish optional document copies.** Users can choose whether to include a Plan or Work Record
with the code they deliver. They continue to edit the saved Project’s documents. RunWield preserves any
independent edits to the destination and reports conflicts.

**Name the files that block publication.** If staged or working changes in the checkout holding the local
target block delivery, RunWield lists the paths and pauses without changing those files or the branch.
After delivery, that checkout shows the published work, even if it is another worktree. If publication
requires a conflict repair, RunWield continues verification and publication once the repair is accepted.
If the repository publishes the selected branch to an upstream, RunWield confirms delivery there.

**Publish after successful Git hook edits.** This rule covers implementation checkpoints, source seals, clean staging
merges, repair reintegration, conflict-repair seals, and approved worktree setup. Before RunWield finishes a clean staging
or reintegration merge with `git commit`, it runs the Project's `pre-merge-commit` hook, and `git commit` then runs
`pre-commit`. A conflict-repair seal runs `pre-commit` only. RunWield publishes the adjusted commit with the same parents
and records the changed files and both trees in the publication receipt. Files that commit hooks leave, before or after
the commit, are part of the recorded Hook Adjustment. RunWield adds these files without running the hooks again.
RunWield does not repeat CI or AI review or ask for new Code Review approval for a recorded Hook Adjustment.

**Prepare staging before a publication commit.** RunWield uses the Project's approved
[worktree setup](#execution-worktrees-and-preparation) in the staging checkout before a merge commit or a repair
handoff that can commit. Preparation in the execution checkout does not prepare staging. A retry reuses completed
setup in staging when the landing tip is unchanged. RunWield restores staged resolutions when setup unstages them,
even if another path is still in conflict.
RunWield combines compatible setup edits with publication and asks for a conflict resolution when edits overlap and
cannot be combined. Cancellation preserves the checkout. Publication skips setup and setup prompts when it can
fast-forward, confirm delivery, or publish an existing commit.

**Save stray staging files and continue publication.** RunWield saves files outside a recorded resolution before
resetting its publication checkout. This includes files left in staging after a fast-forward. It reports where it saved
the files and continues in the same run. RunWield keeps recorded resolutions and leaves the user's landing checkout
untouched by staging recovery. If the landing branch moves before RunWield publishes a saved staging merge, a retry
merges the reviewed source onto the new tip.

**Remove worktrees and merged branches after delivery.** RunWield removes a delivered Change's worktree and
merged local branches when `cleanupMergedWorktrees` is `true` (the default). RunWield keeps the landing branch.
When automatic merge is off, the standalone Plan Branch stays available for my merge or pull request. Set
`cleanupMergedWorktrees` to `false` to keep the worktree and branches. This setting does not prevent staging cleanup.

**Preserve local work during cleanup.** RunWield keeps anything it cannot confirm is safe to remove and reports its
location and why it stayed. Ignored setup files outside submodules do not block cleanup. Local edits, ignored files,
and unpublished commits in submodules block cleanup. Cleanup problems do not change a Verified result.

**Check and repair old delivery leftovers.** `wld plans doctor` reports leftovers from active and archived delivered
Changes without changing files. `wld plans doctor --repair` removes safe leftovers and skips Plans in use. Both
commands respect `cleanupMergedWorktrees` for Plan worktrees and branches.

**Continue in the right checkout.** After publication, follow-up messages go to Engineer in the primary
checkout, including after a Session restart. If an active parent Epic has a next step, the Epic determines
which Agent responds. A renamed primary checkout can still receive follow-up commands when RunWield
confirms the connection to the delivered work. If RunWield cannot identify the checkout or confirm
delivery, it reports the checkout as unavailable and keeps the Session history.

**Acceptance scenarios**

- With automatic merge off, a standalone Plan shows its Plan Branch and intended target after delivery.
  With automatic merge on, the validated commit lands on the intended target.
- If I change delivery settings during publication, a retry keeps the choices I already made.
  The next publication uses the new settings.
- If the target checkout has blocking edits, I see the paths and can address them and retry without losing
  the edits. Publication to a separate Plan Branch can proceed while unrelated edits remain in the primary checkout.
- **CORE-PUB-10** When publication needs a merge commit, the repository's commit hook can use dependencies
  installed by the approved command in the staging checkout.
- **CORE-PUB-11** When setup fails with a resolution already staged, I can retry setup and publish the same resolution
  with its original merge parents. I do not need to resolve or stage the files again.
- **CORE-PUB-12** When publication can fast-forward, confirm delivery, or publish an existing commit, RunWield
  does not run staging setup or ask for a setup command.
- **CORE-PUB-13** After confirmed delivery, ignored setup files alone do not leave a staging checkout behind.
- **CORE-PUB-14** After confirmed delivery, clean initialized submodules do not block staging cleanup, even if
  they are still at an earlier published pin. RunWield keeps staging if a submodule has local edits or commits
  that are not reachable from its remote-tracking refs.
- **CORE-PUB-15** After confirmed delivery of an Epic child or an automatically merged standalone Plan, RunWield removes
  its clean worktree and merged branches. The landing branch stays.
- **CORE-PUB-16** After confirmed delivery of a standalone Plan with automatic merge off, RunWield removes its clean
  worktree and keeps the Plan Branch available for my merge or pull request.
- **CORE-PUB-17** When `cleanupMergedWorktrees` is `false`, confirmed delivery leaves the Plan worktree and branches in place.
- **CORE-PUB-18** If the worktree or a submodule has local work that delivery or the submodule remote does not contain,
  RunWield keeps the worktree, reports its location, and leaves the Plan Verified.
- **CORE-PUB-19** `wld plans doctor` lists delivered leftovers without changing files. With `--repair`, RunWield removes only the safe ones.
- **CORE-PUB-20** When setup unstages a resolved path while another path is still in conflict, RunWield restores the
  staged resolution.
- **CORE-PUB-21** When startup setup needs a command in Connect, including after I stop at the repair limit, RunWield
  asks me to confirm or correct the command and keeps my changes.
- **CORE-PUB-22** When RunWield finishes a clean staging or reintegration merge, it runs the Project's
  `pre-merge-commit` hook before the commit and `pre-commit` during it. A rejection from either hook starts a staging
  repair with the hook output. Edits from either hook are recorded in the Hook Adjustment.
- **CORE-PUB-23** When a commit hook reformats and re-stages files during publication, RunWield publishes the commit,
  records the adjusted files, and does not run validation again.
- **CORE-PUB-24** When a commit hook leaves unstaged edits, RunWield adds them to the same commit with the same parents
  and does not run the hooks again.
- **CORE-PUB-25** When a commit hook rejects a publication commit, RunWield sends the hook output to repair in the
  checkout where the hook ran. RunWield does not report a merge conflict for a hook rejection.
- **CORE-PUB-26** When a hook leaves stray files in the staging checkout, RunWield saves them at a reported location
  and continues publication in the same run.
- **CORE-PUB-27** When the approved setup command changes files, RunWield records the change and continues.
  When setup fails, a repair turn gets the setup output.
- **CORE-PUB-28** When a hook leaves files in staging after a fast-forward publication, RunWield saves them at a
  reported location, publishes without them, and removes the staging checkout.
- **CORE-PUB-29** When the landing branch moves after RunWield saved a staging merge that it did not publish, the retry
  merges again onto the new tip and publishes, or starts a conflict repair.
- If I reopen a Plan after confirmed delivery and cleanup, the publication result remains available.
- If files remain after worktree cleanup, I can find the saved files at the reported location.
- If a reviewed worktree has been removed after delivery, a resumed Session can run follow-up commands in
  the primary checkout.

See [Remote connection](#remote-connection) for remote setup and cleanup, and
[Workflow completion and automatic recovery](#workflow-completion-and-automatic-recovery) for interrupted delivery.

#### Recovery actions

**Choose how to recover the Plan.** When I load an in-progress, failed, or implemented Plan, RunWield offers
the applicable actions. I can continue validation, reset to the starting point, reopen for review, or resolve a
merge failure. I can get detailed diagnostics separately. When a push fails, the Plan stays reviewed and I can retry
publication.

**Continue from the saved validation decision.** If the current check already failed and no automatic repair remains,
RunWield asks before running CI or dispatching an Agent. **Continue validation** sends the saved failure to Engineer.
**Send follow-up to Engineer** asks for instructions and sends them with that failure. **Come back later**, Escape,
a blank follow-up, or an unsupported answer starts no work. Reopen the Plan to return to the decision. Ordinary chat
and typed resume commands cannot approve more work. If RunWield detects changed files, it checks the updated work
before sending any failure to Engineer.

**Replan without losing the implementation.** For an implemented Plan, including a child, I can return
the Plan to draft and re-review it with Planner in its worktree. Returning to Planner or reopening review
keeps the current worktree, commits, staged and unstaged changes, and untracked files. If the recorded worktree
is missing or on another branch, RunWield stops before changing the Plan. Later turns, including after
a restart, stay in that worktree. If no worktree was recorded, the
confirmation says so and existing files stay as they are. Approve & Run resumes with the
newly approved Plan and runs validation again. Confirmation for an older Plan cannot approve material edits made while review
was open. An explicit reset or abandonment ends that execution. A later approval leaves the abandoned
execution and its saved work alone.

**Confirm a reset before discarding work.** I can reset an in-progress or implemented Plan, including a
child, to its starting point and return it to draft for fresh approval. RunWield names the affected
checkout and asks me to confirm.
If the checkout changes before I confirm, RunWield asks again. A reset clears the prior execution's
validation and publication status. Validation counts clear only when a destructive reset finishes in draft. If the reset stops partway through, the Plan shows the pending reset
until I confirm a retry. The primary checkout, ignored files, and other worktrees stay intact.

**Validate updated code before publication.** If the code changes before integration, RunWield runs new
checks and asks for any required review decisions again. It keeps prior repair work and publication
history. If the code is unchanged, publication can continue from where it stopped. When publication may
already have happened, RunWield checks the result before retrying.

**Keep unrelated Plans available.** A missing checkout or unreadable Plan pauses the affected action and
RunWield reports what is unavailable. It keeps the affected Plan's ID and saved work so I can retry when
the source is available. Other Plans remain available to browse and run. Continuing existing work does not
depend on remote branches for unrelated Epics. An archived Plan without unfinished work does not require
publication recovery.

**Acceptance scenarios**

- If the host stops just before implementation finishes, I can reopen the Plan and recover the same work.
  Implementation is accepted only once the changes are saved. A report from an earlier attempt cannot complete the current one.
- If an Engineer or validation repair Session is interrupted, the next reply can continue in the same
  worktree after a restart or Session compaction.
- If a user approves a revised Plan with committed and uncommitted repairs, both remain available in the
  same worktree.
- If an unpublished change has been rewritten, a retry validates the new changes. If a push may already have
  succeeded, RunWield confirms publication before retry or cleanup.
- If the evidence for a missing Plan is unavailable, RunWield reports the problem while preserving the saved
  work. A separate Plan stays available to browse and validate.

<a id="semantic-review-and-repair"></a>

### Semantic review and repair (ID prefix: CORE-REV)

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
same full patch supplies AI review, repair context, and Code Review, including after reload. Optional reads in AI review
leave the patch unchanged. Before-file text uses the same comparison base. Review follows the publication target's
selected remote, not a stale local branch; local-only delivery uses the local target. A recorded remote target cannot
silently become a local comparison if its remote is unavailable.
A missing target, missing execution commit, or unrelated history is a recoverable comparison failure.
Review patches use one fixed format, independent of user Git settings for prefixes, colors, external diff programs, and relative paths.

**Requirement: Read the change before deciding.** The Reviewer receives the approved Plan. Rounds one and two read the
full diff; round two also verifies earlier findings. A later round reads a repair diff when one is available for the
candidate; otherwise it reads the full diff. A full review must cover every changed file except those labeled
**Inherited change**. RunWield adds the label only when Git proves that the file change came unchanged from a merged
parent already on the Project's default branch. RunWield checks the origin tracking ref if it exists, or the local
default branch otherwise. If RunWield cannot prove a change is inherited, the change stays required. Reading an
inherited change is optional, and `review_diff show` still returns its full diff. Repair reviews require every file in
the repair diff. Each round assesses every open issue. An approval or rejection with unread required parts returns
those parts and the instructions to read them in the same review. A non-empty patch with no readable file headers stops
the review with a clear reason before a Reviewer runs; it does not count as an empty change and cannot receive approval.
Reading new required diff bytes does not spend the repeated protocol-error allowance; the cumulative model-turn limit
still applies.
In a live Session, an unchanged candidate keeps its Reviewer conversation and read receipts in the same validation
generation and round. A changed candidate starts a fresh review context without restoring the automatic allowance.
An unfinished Engineer repair remains with Engineer.

**Requirement: Distinguish repair claims from confirmed fixes.** Issue states are `new`, `fix claimed`,
`fix confirmed`, and `fix rejected`. Each finding keeps its identity across rounds, with open and resolved items
visible. Repair completion claims a fix for each supplied issue; independent review confirms or rejects each claim
with a reason. Only confirmed fixes close issues. States and reasons survive recovery in the temporary ledger. In an
accepted round, each blocking issue counts once: new, still failing, or reopened after a confirmed fix. Still failing
and reopened findings are recurring. Confirmed fixes and advisories do not add to either count. A full review reads the
required full diff, regardless of round number. A short review reads the required repair diff.

**Requirement: Focused repair.** Semantic and Code Review repairs run with focused, fresh context in the same Session
and Plan workflow, including for Frontend Engineer work. Feedback, annotations, images, and prior Code Review
conversation reach the Agent; unclear references lead to a clarification question. A Git-backed Code Review conversation
turn can end with a plain-text reply without a repair completion signal. It records no repair-start evidence. The
[Code Review gate](#code-review-gate) uses patch identity to distinguish a reply from a repair and requires a confirmed
[Plan Deviation](#plan-deviations) for scope changes; non-Git in-place turns always use repair.

**Requirement: Hand the decision to the user after automatic rounds.** Each executable Plan gets three automatic
AI reviews and their repairs, separate from the three automatic CI repairs. Once CI passes and the AI allowance is
spent, I can choose **Continue validation**, **Send follow-up to Engineer**, **Open code review**, or **Come back later**.
One Continue permits up to one extra CI repair, one extra AI review, and its repair. RunWield uses each stage's automatic
allowance first. Remaining permission survives a restart but does not stack with a new choice. A repeated over-limit
operation requires another choice. Engineer follow-up approves only the requested repair and its check. Code Review
can take over from AI review only after CI passes. Subsequent Code Review changes go through CI and return to Code
Review without restarting AI review. The [Code Review gate](#code-review-gate) still applies.

**Requirement: Useful advisories.** Final nonblocking advisories go with the delivered Plan as labeled
post-validation context, once. Review quality is judged by useful convergence and escaped defects.

**Acceptance scenarios:**

- **CORE-REV-7** Extra CI permission does not spend automatic AI reviews. Extra AI work does not spend automatic
  CI repairs. If both allowances are spent, one Continue covers one extra operation of each kind. Restart keeps
  the unused permission. A repeated extra operation needs a new choice. After passing CI, Code Review can take over.
- **CORE-REV-8** Accepted full and short rounds save their required scopes. A new issue counts once on entry;
  subsequent rejections count as still failing or reopened under the same ID. An accepted approval with no blockers
  records zero findings. Rejected or replayed verdicts, confirmed fixes, and advisories add no blocking findings.
- **CORE-REV-9** When the local target branch commits and diverges from the recorded upstream execution base while
  sharing Git history, validation and all review surfaces (including AI review, repair context, Code Review, and
  before-file reads) compare against the common ancestor closer to execution `HEAD`, excluding both upstream and
  local-only target commits without pausing or changing local branches. Unrelated target histories still stop review
  with a recoverable comparison error.
- **CORE-REV-10** Given a full review of a candidate that merges commits already on the default branch, and a file
  change that matches the imported parent's change exactly, the Reviewer sees the file labeled as an Inherited change.
  The Reviewer can read it, and RunWield accepts a verdict without reading it.
- **CORE-REV-11** Given the same merge with a conflict resolution and edits made after the merge, a verdict with
  unread bytes in those files returns their read commands, and the review continues until they are read.
- **CORE-REV-12** Given a merged parent that is not on the default branch, a missing default-branch ref, or a failed
  inherited-change check, every changed file stays required, and non-merge candidates keep their current coverage.
- Given a missing Plan requirement, the finding stays visible through repair until the Reviewer confirms the fix.
- Given user Git settings that change diff prefixes, colors, external diff output, or relative paths, review lists every
  changed file with its repository path. The same coverage rules apply.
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

**Acceptance: Retry an interrupted Git checkpoint.** A pending receipt keeps its original target. On retry,
RunWield checks the committed files against the accepted review and any recorded Hook Adjustment. If a publication
hook commits adjusted files, RunWield records the adjustment and keeps the original review approval. If the source
seal hook rejects the commit, the pending receipt retains its target and RunWield sends the work to CI repair.
RunWield checks and reviews the repair as a new candidate in the same validation run.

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
The Guided Review details button (eye icon) opens a status panel at any time. The panel shows the pre-run LLM-call
disclosure and available run details. It opens when generation starts and closes on success. One saved Engineer Session
serves the review and can be resumed. Branch and PR reviews create or reuse a review worktree at the first Engineer
request; uncommitted review uses the current checkout. Users direct Engineer commits and pushes.

**Requirement: Refresh the selected Git source.** Reload reads the latest local patch from the current checkout,
selected branch, or existing review worktree, according to the review source. A PR or MR without a review worktree
continues to show the fetched head until Forge refresh updates it. RunWield checks the displayed patch and Git pair
before accepting a decision. Source reads use that pair without creating a review worktree; see
[Workspace review](./runwield-workspace-prd.md#browser-plan-review-and-workflow) for the shared reader and its fallbacks.

**Requirement: Source-specific actions.**

- **PR or MR review:** Post comments submits a neutral review; Approve submits annotations and approval. Global notes
  become the review body; file and line comments keep their scope and side. RunWield uploads only pictures owned by
  the review through GitHub repository attachments or GitLab project Markdown uploads. Posting requires credentials
  that the Forge accepts for uploads. A failure leaves the draft open and never submits a text-only substitute.
  An active retry reuses confirmed uploads and skips confirmed submissions. If the Forge could not confirm the result,
  the reviewer checks the Forge before retrying. Posting is available while the reviewed comparison matches the PR
  head. If the head moves, the review refreshes, keeps unsent drafts, and marks old line anchors and guide prose stale.
  A clean review worktree fast-forwards; local work and rewritten history stay with a recovery reason.
- **Branch review:** Engineer feedback.
- **Uncommitted review:** Approve & Commit. Operator follows the bundled commit rules, commits, and pushes, setting
  `origin HEAD` as upstream when needed. RunWield confirms a clean tree, a new HEAD, and upstream equality. A failed
  push keeps the commit; a retry publishes it without another commit. Detached HEAD disables the action.

**Requirement: Draft annotations with AI review.** Standalone Code Review offers a manual **Run AI Review** control
beside Guided Review. It discloses the additional LLM call, supports cancellation, and shows elapsed time, model,
usage, and cost when available. The disclosure and details appear in a status panel that opens when the run starts.
The toolbar details button (eye icon) opens the panel at any time. The run uses the bundled `review` skill (including
project overrides), not Semantic Review, with sequential Standards, Spec, and Tests passes. It finds the spec without
asking; without a spec, it grades no invented requirements. Findings become ordinary editable, deletable annotations labeled **AI review**, with their axis
and blocking or advisory severity in the text. Line annotations must fit a diff hunk on the cited side; other findings
fall back to file or general annotations and retain their cited location. On success, the panel closes. Reopen the
panel to see per-axis counts and the spec source, or a report that the review found no issues. Reruns replace only
unedited AI annotations. Results from an older patch add nothing. Validation-time Code Review does not offer this
control.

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
- Given a moved remote head, posting keeps unsent drafts, marks old line anchors and Guided Review stale, and protects
  local edits and commits.
- Given an authorized upload, each picture appears in its own comment. Given an upload failure or a partial GitLab
  post, the reviewer can remove or retry unsent work without repeating confirmed uploads or comments.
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

Users can open a saved Project before it contains any Plans. The
[Project identity rules](#project-identity) apply across CLI, TUI, Workspace, Connect, and ACP.

Project context and Init are available today. A shorter Project Brief and further code-intelligence improvements
are planned. Opening a remote connection alone creates neither an initialized Project nor a saved Session. See
[Remote connection](#remote-connection) for supported setups.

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

Opening a subdirectory or linked worktree opens the same Project. If two clients open a new Project at the
same time, both find it under the same ID. A different repository opened at a previously used path must meet
the same [Project matching rules](#project-identity) before it can access the saved Project.

Running `wld` directly in an SSH shell uses that account's saved Sessions. With an explicitly mounted
personal Plan Store, the user can open the matching laptop Project's Plans and Work Records. Moving the remote
checkout preserves its saved Sessions when RunWield can match the Project. A different repository in the old
location cannot open those Sessions.

With `wld remote`, users access their laptop's Plans, Work Records, and Sessions. Commands and Git changes run
on the remote host. A dropped connection leaves saved work available on the laptop. See
[Session continuity](#session-continuity) for saved remote history.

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
Sessions. [Work Record search](#work-records) includes changes another host saved to the same Project.
With managed SSH, a save reports success once the change is saved on the laptop.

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

#### Init offers (ID prefix: CORE-INIT)

**Requirement: Offer Init once per Project.** Startup and the Tutorial share the same Init decision. RunWield records
an answer for the Project ID, so the decision applies in all checkouts and subfolders of that Project. Successful
Init also ends automatic offers. RunWield leaves old directory-based Init decisions in place and ignores them. An
existing Project can receive one new offer.

An answer to the offer does not grant permission to write files or mark Init complete. If the primary checkout has no
nonempty glossary or still needs a setup command, the user can run `/init` or `wld init` without another automatic
offer. If no Project ID is available, RunWield can ask in the current Session without creating a Project to save the
answer.

**Acceptance scenarios:**

- **CORE-INIT-3:** Given an eligible Project, when I decline Init at startup or in the Tutorial, then neither asks
  again in another Session, subfolder, or linked worktree of that Project.
- **CORE-INIT-4:** Given an old path record or a different Project at the same path, when I open a Project with a new
  ID, then it inherits neither offer nor completion. The original ID keeps its decisions across locations.
- **CORE-INIT-5:** Given successful Init, when I open a worktree, then RunWield recognizes completion using the primary
  checkout’s glossary. If that glossary is missing or empty, I can run Init explicitly without another automatic offer.
- **CORE-INIT-6:** Given I accept the Init offer but refuse permission to write files, when I reopen the Project, then
  Init remains incomplete and available explicitly without another offer.

### Tutorial

**Scope and maturity:** Current TUI baseline. Workspace-native Tutorial controls are deferred.

Home and classified system folders are not eligible for automatic offers, even after Continue.

**Requirement: Offer an optional guided first change.** On one eligible new TUI Session, RunWield offers a Tutorial
after model setup and the Init decision. The offer shows the current project and states that starting makes a real
project change, uses the configured model, needs Plan Review, and keeps normal checks and delivery approvals. Start and
Skip are explicit choices. The offer and Skip use no model and save no Session, Plan, or file; a separately accepted
Init writes its own files. Skip or cancellation turns off automatic offers for this user in all projects. `/onboard`
and interactive `wld onboard` stay available and show the same consent first; non-interactive `wld onboard` exits
without work. An Empty Project Directory receives the same offer after model setup. After Start, the optional Init
step follows the shared [Init offer rule](#init-offers-id-prefix-core-init) before Tutorial discovery.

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

<a id="work-records"></a>

### Work records (ID prefix: CORE-WR)

Users can list, search, read, and import a Project's Work Records from the CLI, including from a manual SSH
shell with the personal Plan Store mounted or from a managed remote launch. No Plan needs to be open.
`wld wr` lists current approved records and `wld wr search` searches their names and text. Pending records stay
out of search until approved. Archived and superseded records appear on request with their completion labels.
Search includes new and edited records, including changes saved to the same Project from another host.
Cross-Project knowledge and browser navigation are [Workspace requirements](runwield-workspace-prd.md).

`wld wr import <file-or-folder>` imports a Markdown file, a single Work Record folder with `body.md`, or the
Markdown files directly inside a folder without `body.md`. Repeating an import of unchanged files keeps their saved
IDs. Reading and searching never import repository copies.
Every Work Record has a stable ID and links to its source Plans. Renaming, archiving, or deleting a source Plan
leaves the record available by ID and through search if the record is current.

**What a Work Record says.** Work Records are concise Markdown accounts of the delivered outcome, recorded Plan
Deviations, out-of-scope facts, and lasting lessons. They link to source Plans and Tickets. The source Plan's
Delivery Evidence shows the delivered commit. A Work Record leaves out check reports, delivery status, run
events, open tasks, and known defects. Completion labels distinguish RunWield verification, user verification with
its note, closure without verification with its reason, and done-enough Epics. The record says when a historical
closure reason is missing.

**Automatic recording.** Eligible completed standalone Plans, Sequence children, and Epics get a Work Record by
default. The Sequence itself does not get a record. One Epic record covers its children, including deferred and archived
work and lasting lessons from repairs. The record links only the Epic and lists confirmed child deviations by name.
Automatic recording and backfill skip individual Epic children, including repairs. Existing child records stay available.
A record prepared before publication stays pending until publication is confirmed. The same record survives a restart,
and approval preserves the text. Listing, reading, search, and backfill remain available with automatic recording off.

**Retry and backfill.** If recording fails, delivery stands and the completion notice gives the reason and
offers **Retry Work Record**. `wld wr retry <plan-name>` retries only the requested Plan, including a named Epic
child. Repeating a successful retry finds the same record. A retry for published work uses confirmed delivery
evidence even after worktree cleanup. If that evidence is unavailable, RunWield reports what is missing.
Retry can also use a saved user verification, reason for closing without verification, or done-enough Epic
decision.

`wld wr backfill` previews eligible completed Plans without a Work Record. `--dry-run` shows the preview without
writing. RunWield asks before writing and checks that each
reviewed Plan still qualifies. `--yes` confirms the displayed candidates. A newly eligible Plan needs its
own confirmation. RunWield reports a replaced or changed Plan and skips it.

**Attached delivery.** An external host can submit a Work Record for eligible delivered work. Connect does not ask
for a record for an Epic child. If a submission
fails validation, the host receives the errors and can try once more. If recording still fails, publication can
continue and the completion notice reports both outcomes and the backfill option. A proposed replacement leaves
the earlier record current until the user confirms with `wld wr supersede`. See
[RunWield Connect](runwield-connect-prd.md).

**Acceptance scenarios**

- **CORE-WR-1** Given automatic recording is on, when an ordinary or repair child of an Epic finishes, then
  RunWield creates no separate record and backfill does not offer the child.
- **CORE-WR-2** When RunWield records a completed Epic, one record covers its active, archived, closed, and repair
  children. The record lists each confirmed child deviation once with the child's name.
- **CORE-WR-3** When I run `wld wr retry` for a completed Epic child, RunWield creates or finds the child's own record.
- **CORE-WR-4** When Connect delivers an Epic child with automatic recording on, no Recorder action is requested.
  The Delivery Report shows **Skipped** and explains that the Epic record covers the child.

**Editing, archiving, and pruning.** Users can make minor corrections, confirm that a record replaces an earlier
one, and archive or restore a record without changing how the work was completed. A reviewed Plan can declare a
replacement.

`wld wr prune --dry-run` previews which archived Work Records can be pruned. Pruning requires confirmation and
rechecks the displayed records before removal. RunWield keeps records within `workRecords.retentionDays`
(default 90) and the newest `workRecords.retentionKeepLast` records (default 100). A setting of zero days keeps
the count minimum. References from archived Plans, pending replacement decisions, and links between records
also protect a record from pruning.

**Planned.** A maintainer will be able to record substantial work contributed outside RunWield, including its
source change, contributor, reviewer, and the checks that ran. These records will be optional and can credit
only the validation performed. Substantial retrospective edits, optional record review, and richer authorship
remain follow-up scope. QUICK_FIX work and ordinary external merges have Git history.

### Agent and skill customization

**Scope and maturity:** Current. See [Customization](../user-documentation/customization.md) for
file locations and configuration examples.

**Requirement: Use personal customizations remotely.** In a [remote Session](#remote-connection),
users keep their laptop settings, models, Agents, Skills, prompts, and [Memory](#project-context-and-initialization).
Personal edits made remotely update the laptop directly. Reconnecting uses the latest laptop settings.
Project files and overrides stay on the server.

Users must trust the remote host with the files their laptop account can access. See
[remote access and prerequisites](../user-documentation/customization.md#remote-access) and
[ADR-017](../adr/017-remote-ssh-local-personal-authority.md#decision-and-rationale).

**Requirement: Explain unavailable customizations.** If a Skill needs a command or file missing on the
server, RunWield explains what is missing. Other commands remain usable. RunWield never substitutes
unrelated server files for personal files or runs remote Project work on the laptop.

**Requirement: Choose an Agent.** Users can select Router, Guide, Ideator, Operator,
[Product Planner](#product-planner-and-technical-handoff), Planner, Architect, Engineer, and Tester.
RunWield starts Plan Engineer, Frontend Engineer, AI Reviewer, Recorder, Slicer, Reviewer, and Init
as part of workflows. Users cannot select these roles directly.

**Requirement: Customize Agents.** Users can add Agents or change an existing Agent’s display name,
settings, and instructions. Project settings take precedence over personal settings, which take
precedence over bundled defaults. Users can [extend or replace inherited instructions](../user-documentation/customization.md#how-layers-merge)
without redefining the rest of the Agent.

**Acceptance scenarios:**

- A user adds personal instructions to Planner. A Project adds its own instructions. Planner follows
  the bundled instructions, then the personal additions, then the Project additions.
- A Project renames Planner to Plan Designer. Conversations show Plan Designer across backends, and
  requests for Planner still reach the same Agent.
- A user changes a personal prompt in a remote Session. The laptop shows the edit immediately. A model
  override for the remote Project applies there and leaves the personal default unchanged.
- A Skill needs a command the server lacks. RunWield identifies the missing command and the user can
  continue working in the same Session.

#### Metrics exporter approval

**Requirement: Approve exporter code on the host.** Users can see installed exporters and their approval
status without running them. Only an explicit yes to the exporter prompt in `wld install` grants approval.
Approving a code extension and approving an exporter are separate choices. A Project cannot approve or
replace the user’s exporter. Sending measurements also requires [destination consent](#export-consent).

Approval applies to the installed exporter, its source, location, and version. If any of these change,
the user must approve it again. Editing files in place without changing the version keeps approval.
`wld remove` revokes approval for the removed package. Approval does not isolate exporter code or
control package installation scripts.

**Acceptance scenarios:**

- A user installs a package and approves its extension but skips the exporter prompt. The exporter
  stays unapproved. Starting a Session never runs it as an extension.
- A user removes and reinstalls an approved exporter. RunWield asks for approval again.

Package update trust policy and reconciliation of historical code-extension consent remain deferred. Existing
unrestricted or filtered code-extension registrations are preserved, not relabeled as historical consent.

**Requirement: Customize tools while keeping workflow capabilities.** A definition names tools individually with
`tools`, by group with `toolSets` (`read`, `write`, `docs`, `shell`, `web`), or both; the highest layer that sets
either key defines the list. The `read` set includes `git_status` and `git_diff` alongside the other read-only
inspection tools. An Agent with neither key in any layer is conversation-only. Required workflow tools stay
available. An unknown set name fails with source-specific guidance. `delegate_agent_read` and `delegate_agent_write`
grant one delegation mode each. Guide saves ordinary Markdown or single-page HTML documents on explicit request.
Guide generates [images](#image-generation) when configured. Plans, ADRs, and Work Records stay with their own workflows.

**Requirement: Compose authorized tools with Codemode.** Pi-backed Agents can include `codemode` across TUI,
Workspace, and ACP. When Codemode is active, authorized `code_*`, `web_*`, and `git_*` tools are callable only from
scripts. The prompt's available tools list names them and points to their TypeScript declarations in `<codemode>`.
The default inline budget is 3,000 estimated tokens. A budget of `0` uses namespace discovery with `api()`.
Successful calls to these tools return typed results to scripts and readable text to direct callers. Failed calls
reject in scripts with the tool's error message.

`codemode.mode` defaults to `"on"`. `"only"` moves other script-callable tools out of direct model requests as well.
`"off"`, an Agent tool list without `codemode`, or an external CLI backend keeps the authorized inspection tools
available directly. Resolve `mode` and `inlineBudget` independently: active preset's Agent override, base Agent
override, active preset, project, global, then defaults.

Scripts discover only callable tools and retain normal validation and guards. `read_plan` is callable from scripts on
Pi; `write_plan` and other workflow decisions stay direct. Delegates retain parent tool restrictions and do not inherit
root MCP connections. Connect retains host-owned model and tool execution.

Successful script stores follow Session branches and resume. Failed scripts discard pending stores, retain partial
output, and do not roll back completed effects. Cancellation and worker admission preserve capacity until actual exit.
Non-chat model calls use configured credentials and retain model-attributed usage without double counting. Source and
standalone packaged execution must both run the actual upstream worker and WASM.
[Native Pi hooks](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-native-pi-hooks.md#registration-and-behavior)

**Acceptance scenarios:**

- **CORE-CODEMODE-1:** A default Pi Agent with Codemode lists its authorized code, web, and Git tools only for
  scripts, provides all 17 inline declarations when authorized, and keeps them available to eligible delegates.
  A budget of `0` lists these namespaces without inline declarations.
- **CORE-CODEMODE-2:** An Agent without Codemode or using the Claude CLI backend sees its authorized inspection
  tools as direct tools, without a Codemode-only pointer.
- **CORE-CODEMODE-3:** A Session with an effective preset mode of `"off"` starts without Codemode and exposes its
  authorized inspection tools directly. Agent overrides and inline budgets resolve independently.
- **CORE-CODEMODE-4:** Scripts receive typed results from authorized code, web, and Git tools without parsing text.
  Errors reject with the tool's message. Direct calls retain readable text.
- **CORE-CODEMODE-5:** Tools excluded from an Agent's list are absent from its system prompt's tool lists and script
  discovery and cannot run from a script.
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
TUI, ACP, and Workspace use the same discovery and selection. The proposed desktop client will use the same contract.
Core checks the execution's selected checkout against its Project and uses that checkout for listing and invocation.
An existing execution keeps its own command context when another execution saves or rolls over. Explicit reopen reads
saved context. Managed SSH also verifies the personal resource roots.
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

**Remote MCP acceptance scenarios:**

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

- Given a project definition with `toolSets: [read]` over Operator, the Agent has read tools plus Operator's workflow
  tools; `toolSets: [reed]` fails and names the valid sets.
- Given a restricted parent, a delegate's shell commands stay within the parent's limit.
- Given a read delegate with authenticated forge CLIs, it lists and views PRs, MRs, diffs, and issues.
- Given a project `.agents` Skill, the catalog selects it before home skills; a project `.wld` Skill can replace a
  bundled one.
- Given a Skill or Prompt Template invocation, its full expansion reaches the model and survives follow-up and resume.
- Given different definitions of the same command in the primary and execution checkouts, each execution lists and runs
  the definition from its selected checkout. Another execution's saves or rollover do not change that selection.
- Given a selected checkout that now belongs to another Project, or a replacement worktree at the same path and branch,
  Core refuses its commands. An older conversation view alone does not block submission.
- Given a new segment without saved execution ownership, the previous segment's execution checkout does not supply its
  commands.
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

#### Built-in Git inspection tools (ID prefix: CORE-GIT)

**Scope and maturity:** Current. When Codemode is active, `git_status` and `git_diff` are script-only and return
typed objects. Other Sessions expose them directly. Direct status and summary calls retain compact JSON text;
direct patch calls retain unified diff text and notices.

**Requirement: Read-only structured Git status and diff inspection.** Core provides `git_status` and `git_diff` as
built-in, read-only Custom Tools that run Git directly without a shell against the Session execution `cwd` (including
linked Worktrees), with `--no-pager`, `--no-optional-locks`, `LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`, and
`GIT_NO_LAZY_FETCH=1`. Both tools are customizable through the `read` Toolset and layered Agent Definition overrides,
not protected workflow tools. `review_diff` stays the sole diff authority for Semantic Review and Integration Review.
`router`, `manual-qa`, and both review subagents exclude `git_status` and `git_diff`.

- `git_status` returns compact JSON with branch, OID, detached/unborn state, upstream ahead/behind counts, active Git
  operation (`merge`, `rebase`, `cherry-pick`, `revert`, `bisect`, or `null`), conflicted paths, staged and unstaged
  entries, and untracked paths capped at `maxUntracked` (default `200`, max `1000`) with `untrackedTotal` and
  `untrackedTruncated`.
- `git_diff` uses deterministic diff flags (`--no-color`, `--no-ext-diff`, `--no-textconv`, `--no-relative`,
  `--src-prefix=a/`, `--dst-prefix=b/`) across `unstaged`, `staged`, `all` (falling back to Git's empty tree hash on an
  unborn `HEAD`), and `range` (accepting a commit, ref, `a..b`, or `a...b`).
- `git_diff` in `summary` mode (default) returns compact JSON file statuses, line counts (`null` for binary files),
  rename/copy `oldPath`, and totals without skipping default generated files.
- `git_diff` in `patch` mode skips default lockfile and generated-artifact patterns unless `includeGenerated: true` or
  the path matches an explicit `paths` entry; explicit `exclude` patterns always apply. Output is bounded by a 2 MiB
  internal capture cap and paged by UTF-8 `offsetBytes` and `maxBytes` (default `32768`, range `256..65536`), with
  concise notices for skipped files, excluded files, byte window, next `offsetBytes`, and omitted files after a cut.
- Both tools reject NUL bytes, leading `-` options on `target` endpoints and pathspecs, `target` outside
  `scope: "range"`, missing `target` on `scope: "range"`, non-Git directories, and unresolvable revisions with
  explicit error results.

**Acceptance scenarios:**

- **CORE-GIT-1:** Given a repository with a tracking upstream, an active merge conflict, staged and unstaged changes,
  and untracked files above `maxUntracked`, `git_status` returns valid JSON reporting the branch, upstream counts,
  `operation: "merge"`, grouped entries, path filter support, `untrackedTotal`, and `untrackedTruncated: true`.
- **CORE-GIT-2:** Given unstaged, staged, committed range, binary, renamed, and unborn-`HEAD` changes, `git_diff` in
  `summary` mode returns valid JSON with accurate statuses, numeric counts, `null` binary counts, `oldPath`, and
  totals.
- **CORE-GIT-3:** Given custom repo diff config (`diff.noprefix`, `color.diff`, `diff.external`), edits to `bun.lock`
  and source files, and a small `maxBytes`, `git_diff` in `patch` mode produces deterministic unified diff headers,
  skips `bun.lock` with a notice unless overridden by `includeGenerated: true` or explicit `paths`, and pages cleanly
  by UTF-8 byte offsets with truncation notices.
- **CORE-GIT-4:** Given a non-Git directory, an unknown revision, or option-like inputs such as `--output=/tmp/x`,
  `git_status` and `git_diff` return `isError: true` with an error message rather than an empty success payload.
- **CORE-GIT-5:** `toolSets: [read]` expands to include `git_status` and `git_diff`; `ai-reviewer` and delegated
  read/write subagents receive them; `router`, `manual-qa`, and Semantic/Integration Review subagents exclude them;
  Codemode scripts receive typed objects directly and respect Agent tool restrictions; direct calls keep their JSON
  status and summary text, and the Claude CLI MCP bridge keeps both exact names without `runwield_` aliasing.
- **CORE-GIT-6:** A layered Agent Definition override can remove `git_status` and `git_diff`, and both tools inspect
  the Session's linked Worktree `cwd` rather than the host process `cwd`.

### Models and providers

**Scenario ID prefix:** CORE-MODEL.

**Scope and maturity:** Current baseline with explicitly labeled future tuning questions. Remote requests use laptop
model execution; the tested provider/platform matrix and unsupported CLI backends are listed in
[Remote connection](#remote-connection).

**Requirement: Change models without losing Session or workflow context.** Users choose models and providers while the
Session and workflow stay the same. The selected model and its requirements are visible across clients.

**Requirement: Curated model presets.** Core bundles `codex`, `claude-codex`, `claude`, `claude-opus`, `opencode`,
`gemini`, and `gemini-codex` with visible model assignments and access requirements. Preset names put the planning
provider first and the execution provider second. A preset that uses the same provider for both uses one name;
`claude-opus` distinguishes the all-Opus preset from the `claude` mix. Users select a preset in `/settings` or set
`activeModelPreset`. A project preset replaces a personal preset with the same name, and a personal preset replaces a
bundled one. Users can copy a bundled definition into settings to customize it. If no project or personal preset uses
the old name, a saved `codex-claude` selection opens `claude-codex` and `claude-mixed` opens `claude`. Updates leave
personal and project settings intact, and bundled presets remain selectable if their readable copies cannot be written.

**Requirement: OpenAI speed.** When signed in to OpenAI or Codex, users can choose Standard, Fast, or Ultrafast in
`/settings` for all Projects, including in an SSH Session. The next request uses the new choice without a reload. An
Agent or active preset can override the personal choice. Other providers are unaffected. Faster speeds can cost more or
use more of a ChatGPT plan. RunWield uses the fastest available speed up to the choice, estimates the cost at the speed
used, and shows one notice per model and speed change when it uses a slower speed. The request keeps the chosen model,
provider, and billing method.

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

- **CORE-MODEL-1:** With an OpenAI or Codex sign-in, the user selects Fast in `/settings`. RunWield saves the choice for
  all Projects, and the next request uses it without a reload. Without either sign-in, the item is absent.
- **CORE-MODEL-2:** Given speeds set for the user, a preset, and an Agent, an Agent request uses the most specific valid
  choice: the Agent in the preset, the base Agent, the preset, then the personal setting. If none is valid, it uses Standard.
- **CORE-MODEL-3:** With Ultrafast selected, an OpenAI model used through another provider sends the same request and
  reports the same cost as before.
- **CORE-MODEL-4:** If the model or account does not offer the chosen speed, the request uses the next available speed.
  RunWield reports the matching cost and shows a notice once for that model and pair of speeds.
- **CORE-MODEL-5:** In an SSH Session with Fast chosen on the laptop, the laptop sends the Agent's request at Fast when
  available. A slower-speed notice reaches the remote Session when needed.
- **CORE-MODEL-6:** A saved `codex-claude` or `claude-mixed` selection opens `claude-codex` or `claude` respectively
  without a settings write. If the user has a preset under the old name, that preset still takes precedence.
- When the user changes a model, the Session and workflow stay the same and the model is visible across clients.
- Given no personal or project presets, Model Presets lists all seven bundled choices with their models and required access.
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
- CORE-INSTALL-1: Given existing helper files in the shell install directory, rerunning the installer replaces them
  with the versions pinned in `install.sh`, even if newer upstream releases exist.
- CORE-INSTALL-2: Given a helper symlink in the shell install directory, or a helper available only on `PATH`, the
  installer keeps the existing helper unchanged.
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

**Use the personal Plan Store over SSH.** With an explicitly mounted personal store, users can run `wld`
in an SSH shell and use the same Plans and Work Records as on the laptop. Users can approve a Plan or save a
Work Record over SSH and find it locally without a laptop checkout. `wld wr retry` and `wld wr read` work
through the mounted store. If the mount is missing or disconnects, RunWield reports the problem and preserves
saved work. Users can retry after reconnecting to the same store. A recording retry keeps the same Work Record ID.
[Plan Store decision](../adr/017-remote-ssh-local-personal-authority.md#plan-store-access-from-ssh)

The individual SSHFS trial supports one writing machine at a time.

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

[Projects, Plans, and Work Records](#projects-plans-and-work-records) describes how to reopen a saved Project,
including after a move. Project settings, agents, skills, and prompts stay with the checkout. Users control
access to their saved Sessions, unpublished work, attachments, credentials, and backups. If RunWield cannot open
the saved Project, it reports the affected path and preserves existing files.
If one Plan is unreadable, RunWield identifies it and keeps the other Plans available.

**Requirement: Preserve user work and require deliberate destructive actions.** Users keep control of their work
through reviewed intent, isolated execution, recoverable baselines, validation, independent review, optional Code
Review, and delivery checks. Shell guardrails respect the user's permissions and project instructions. Local browser
access is private by default; shared review uses explicit access.

RunWield cleans up worktrees, branches, and Plan files automatically only when it can establish that the cleanup
would leave all user work intact. Unclaimed worktrees stay until the user decides. RunWield asks before recovery
resets changes or deletes unmerged work. If a Plan stays marked in use after a crash, the user can confirm
[takeover](#one-writer-per-plan) and continue from the last save. The previous client cannot overwrite the new work.

Open product questions:

- When does requiring a clean checkout protect user work enough to justify interrupting execution?
- What further controls over dangerous commands do users need beyond their project instructions?
- Is architecture governance useful as a dedicated workflow or as an optional policy?

### Session continuity

**Scenario ID prefix:** `CORE-SESSION`.

**Scope and maturity:** Current in the TUI, ACP, and Workspace. [Remote connection](#remote-connection)
lists supported remote environments. [ADR-010](../adr/010-session-runtime-sibling-adapters-and-acp.md)
and [ADR-014](../adr/014-file-authoritative-session-bundles.md) describe how Sessions run and save history.

**Requirement: Resume planning in the same checkout.** A user who resumes planning in a saved Session
continues in the same checkout, even before saving a Plan. Independent work started from the same history
uses its own checkout. Once a draft exists, [Plan editing rules](#one-writer-per-plan) apply.

**Requirement: Continue a saved conversation.** A Session enters history with the first submitted message.
Reopening or reloading the Session shows its saved history, Project, Agent, model, and workflow progress.
An open conversation keeps its own context until the user reloads it. Unsent Workspace drafts survive refresh.
Users can follow up in long conversations and after a Plan finishes.

**Requirement: Resume in the right checkout.** A local Session reopens with its saved Agent. Direct work
continues where the user started it. Planning and unfinished execution use their assigned checkouts.
RunWield recognizes verified Project moves and completed publication. If the required checkout is
unavailable, RunWield identifies the Session and expected location without starting work elsewhere.

**Acceptance scenarios:**

- **CORE-SESSION-13:** An unrelated Project has a broken checkout. With `/resume` or a Session ID,
  Engineer still sees the original working files and a planning Agent sees the saved planning files.
- **CORE-SESSION-14:** A required checkout is missing. The user sees the expected location and can
  continue the current conversation without running an Agent in another checkout.

**Requirement: Work independently in the same Session.** Users can start work from an older view while
another Agent is running. If RunWield already knows the Session is busy, it warns the user and proceeds
without waiting for confirmation. Each Agent keeps its own conversation, settings, working directory, and
pending questions. One Agent saving progress does not change another Agent’s active context.

Concurrent edits can conflict or overwrite saved changes. RunWield does not merge conversations or guarantee
the order of concurrent saves. Project permissions, [Plan editing](#one-writer-per-plan), [approval](#plan-review),
and [publication](#delivery-and-publication) rules still apply.

**Requirement: Choose a running Agent.** In [Workspace](runwield-workspace-prd.md#browser-sessions) and
[supported ACP clients](runwield-acp-protocol-prd.md#acp-session-access), users can connect to a specific
Agent to follow its activity, answer questions, steer, or stop it. Several clients can connect. Opening saved
history or starting independent work never connects to a running Agent automatically.

**Requirement: Preserve progress through interruptions.** Closing or refreshing a browser leaves work running.
Retrying a submission after a disconnect runs the request once. Workflow and repair handoffs keep the original
request as context without repeating the user’s message. Saved [Named Invocations](#agent-and-skill-customization)
survive follow-ups, compaction, and resume. Resuming keeps earlier tool calls in history without running
them again. After a process failure, users can see saved progress and choose what to do next.

**Requirement: Keep Sessions with their Project.** After [moving a saved Project](#moving-a-saved-project-to-another-machine),
users can open standalone and Plan-linked conversations, read attachments, and start new work even if an old
checkout is gone. Local TUI and ACP access remains available when Workspace registration or pairing changes.
Upgrading preserves saved Sessions, links, reviews, and archive status. Older RunWield versions may be unable
to reopen or update Sessions after the upgrade.

**Acceptance scenarios:**

- Two Agents work in the same Session. One saves a reply. The other can continue from its open conversation
  without refreshing. Reopening the Session shows the saved reply.
- A user chooses a running Agent that has just stopped. The client reports that the Agent is unavailable
  and leaves the other Agents running without starting a replacement.
- A user starts a repair in a worktree and later reopens the Session from the Project root. They can
  continue the same conversation with the repair history intact.

**Requirement: Resolve project aliases consistently.** Opening a Project through a symlink shows the same
Session history as opening its folder directly. When a nested folder is a Project in its own right, its Sessions
remain separate from those of the parent Project.

**Requirement: Export the complete saved conversation.** Users can export a Session with `/export` as HTML
or JSON. Both formats preserve the saved conversation in chronological order, including the Session ID and
name, Project path, timestamps, artifacts, and related Plan references. Export leaves the Session unchanged.
During a turn, the export includes only saved entries. Exporting an empty Session leaves history empty.

HTML opens as a self-contained page with expandable tool activity and Thinking collapsed by default.
Opening the page never loads external content automatically. JSON preserves the original conversation entries.

**Acceptance scenarios:**

- A user exports a Session that spans planning, execution, and repair. If RunWield cannot verify the complete
  history, it reports the problem and produces no partial export.
- A user opens an HTML export containing a remote image. The image appears as a link and loads only if
  the user follows it.

**Requirement: Share a Session through GitHub Gist.** `/share` publishes the HTML and JSON files to a secret
GitHub Gist and returns links to the Gist and an HTML preview. **Anyone with the link can read both files,
including Thinking and full tool output.** RunWield excludes separate Delegated Agent conversations,
validation and AI review transcripts, and Background Task logs. Results saved in the main conversation
are included.

[Workspace snapshot sharing](runwield-workspace-prd.md#session-snapshot-sharing) and
[browser downloads](runwield-workspace-prd.md#session-export) remain undelivered.

**Requirement: Choose a planning Session by title.** `/load-plan` lists resumable planning Sessions by title
or first meaningful user message. It omits Sessions with neither. Choosing a Session opens the right conversation
even when two titles match.

**Requirement: Archive without stopping work.** Archive hides a Session from ordinary history and TUI resume
lists. Linked Plans still show the Session as archived. Users can open it without restoring it or changing
workflow progress. Archive and Unarchive leave running Agents and live connections alone. Users can
restore the same Session in [Workspace Project settings](runwield-workspace-prd.md#project-access-and-navigation).
Stop ends a selected Agent’s work independently of archiving.

**Requirement: Explain resource failures.** If a command hits a system limit on memory, open files, or processes,
RunWield explains which limit stopped the command and how to continue. It preserves saved work
and workflow progress. If a submission fails, the user keeps their draft. An abrupt shutdown can lose
unsaved input.

**Acceptance:** A command fails because too many files are open. After resolving the problem, the user
runs `wld --continue` to reopen the last saved Session. The failed command stays stopped.

**Requirement: Notify users when an Agent stops.** Alerts identify the Session and respect user permissions
and preferences, including the optional terminal bell. RunWield skips alerts for the Session the user is
viewing and for events in restored history. Notification failures leave work uninterrupted. ACP clients
still receive turn completion reports.

#### Laptop-owned remote Session saves

**Scope and maturity:** Current for [supported remote connections](#remote-connection). RunWield does not
guarantee recovery after power loss.

**Requirement: Read remote history offline.** The laptop keeps the remote conversation, attachments, artifacts,
Plan links, and review references. `wld remote sessions` lists Sessions by target, title, and last update.
Users can read them while the host is offline. Local Session and Plan lists omit remote Sessions.
Connecting and leaving before sending a message creates no saved conversation.

**Requirement: Resume on the right host.** Users connect with `wld remote <target>` and choose `/resume` to
continue a Session for that account, host, and Project without a local clone. After a move, users can resume
when RunWield recognizes the same Git repository and checkout. Otherwise, the user needs the original authorized
location. Saved history remains readable offline.

Resuming restores the saved Agent, model, Thinking setting, workflow, and tutorial progress. The user decides
when to continue validation, repair, or publication. Another connection can work independently in the same
Session without changing an open Agent’s settings or conversation.

**Requirement: Keep attachments available.** On macOS, `Ctrl+V` in the connected remote TUI pastes an image
from the laptop clipboard. Saved images remain available offline and after reconnecting. Project file
references still open images from the remote Project.

**Requirement: Report failed saves.** Work that depends on a save waits for it to succeed. If the save fails,
RunWield reports the failure and pauses that work. Users can reopen the last saved conversation on the laptop
without repeating completed requests, tool calls, or remote edits.

**Acceptance scenarios:**

- A user pastes an image into a remote Session, reads the saved conversation offline, then reconnects and
  continues the same conversation with the image available.
- A connection drops after a remote edit. Resuming shows saved progress and leaves the edit in place.
  The user can decide how to continue.

#### Native turn cancellation

**Requirement: Stop the selected Agent.** Users can cancel a request while the Agent is starting or working.
RunWield stops that work before showing the Agent as idle. The request stays canceled, and users can send
a new instruction in the same Session.

**Requirement: Explain failures.** If an Agent cannot sign in, exits unexpectedly, or fails to finish a
request, RunWield reports what went wrong. Users can distinguish these failures from a cancellation.

**Acceptance:** A user stops an Agent and sends a new instruction. If the new request fails, the Session
shows the failure on that request and still shows the earlier request as canceled.

#### Bounded model and tool loops

**Requirement: Limit model calls.** Users can set the global
[model request limit](../user-documentation/settings.md#maxmodelrequests) for Pi in `/settings`.
Agent settings override the active preset’s limit, which overrides the global limit.
An Agent setting specific to the active preset takes precedence over the Agent’s general setting.
RunWield stops a request before it exceeds its limit, even after a retry or restart.

**Requirement: Stop repetitive tool use.** RunWield stops requests that repeat the same tool actions and
results without progress. Checking on a running Background Task is allowed. Setting the model request limit
to `0` disables the cap while keeping protection against repetitive tool use.

RunWield explains why the request stopped and invites the user to send a new instruction. The Session
keeps the work so far. Stopping a request leaves the workflow unfinished.

**Acceptance:** An Agent repeats the same search and gets the same result until RunWield stops the request.
The user reopens the Session, sees why the search stopped, and can suggest a different approach. The search
does not restart on its own.

#### Background tasks

**Requirement: Keep working while a task runs.** An Agent with shell access can run a command in the
background under its usual [shell permissions](#agent-and-skill-customization). Agents can delegate
background investigations to another Agent, who can read the Project but cannot change it.

Agents can check progress and cancel tasks in their own Session. Up to five tasks can run at once.
RunWield explains when the limit prevents another task from starting. Saved local Sessions keep their
task logs across conversation segments. SSH task logs remain temporary on the execution host.

**Requirement: Schedule a reminder.** An Agent can set a one-time or recurring timer in whole seconds
without running a command. The timer shows its schedule and state. A recurring timer counts as one
task until canceled. If several intervals pass while the Agent is busy, only one reminder waits.
Checking a running timer leaves the reminder pending. Canceling it withdraws any undelivered reminder.
See [ACP Session access](runwield-acp-protocol-prd.md#acp-session-access) for what happens when input closes.

**Requirement: Deliver results automatically.** Users can inspect a task’s outcome and output. The active
Agent receives results and reminders without another user message, even after the original turn ends.
Reading a finished task’s result prevents a second notification. Reopening history never restarts tasks.
A result or reminder cannot answer a question, resolve a Pair checkpoint, approve a Plan, decide a
review, or complete a workflow.

**Requirement: Account for unfinished tasks.** Ending a turn or closing the browser leaves tasks running.
Before finishing, the Agent must wait for outstanding tasks or cancel them. Stop cancels the selected
Agent’s tasks. Shutting down the host cancels all tasks running there. A canceled check cannot count as
successful verification.

**Acceptance scenarios:**

- A delegated Agent finishes a read-only investigation after the original turn ends. The active Agent
  receives the findings while the user’s draft stays intact.
- A recurring timer fires several times while the Agent is busy. The Agent receives one reminder,
  then receives the next one at the next interval. Canceling the timer frees a task slot.
- A background check finishes while the user is reviewing a Plan. The review still waits for the user’s
  decision.
- A user stops an Agent during a background test run. The test run stops and the workflow remains unfinished.

### Capability-organized product requirements (ID prefix: CORE-PRD)

<a id="capability-organized-product-requirements"></a>

**Scope and maturity:** Current bundled authoring guidance. Model compliance is not certified.

**Requirement: Describe what users and integrations can do.** Ideator, Planner, and Architect follow the
project’s PRD structure. Each capability has one owner, a clear status, observable requirements, and
representative acceptance scenarios. PRDs describe the interactions and accessibility users rely on.
Agents keep implementation details out of every section.

**Requirement: Keep PRDs in step with delivery.** Plans and Epics link to relevant capabilities. Only a change
to a product promise or its availability calls for a PRD update alongside the code. Plans hold implementation
and verification steps, ADRs record architectural decisions, and Work Records document delivery.

**Requirement: Link Plans to scenarios.** When a capability uses scenario IDs, Planner keeps existing IDs
and assigns IDs to new or changed scenarios that lack one. The Verification Plan lists the affected IDs
under `### Scenarios`. Projects can omit IDs. For projects without PRDs, Planner defines scenarios in the Plan.

**Acceptance scenarios:**

- **CORE-PRD-1** Given a Plan that changes a PRD capability that uses scenario IDs, when Planner writes the Plan,
  then the affected scenarios have IDs and the Plan claims them under `### Scenarios`.
- **CORE-PRD-2** Given a project without PRDs, when Planner writes a Plan, then the Plan declares its own scenarios
  with a Plan prefix.
- Planning uncovers a new capability. The change that delivers it adds the capability and a representative
  scenario to the owning PRD.
- A Plan delivers two proposed capabilities and part of a third. The same change updates each status and
  adds or revises scenarios where needed. The unfinished behavior stays labeled target or deferred.
- A fix restores documented behavior. The Plan covers the regression and the PRD stays unchanged.

### Usage measurement and export (ID prefix: CORE-USAGE)

<a id="usage-measurement-and-export"></a>

**Scope and maturity:** Current. Users can record usage locally, view
[Workspace reports and settings](runwield-workspace-prd.md#personal-usage-and-outcomes), clear history,
and authorize exports, including to [Langfuse Cloud](#langfuse-export).

Users [approve exporter code](#metrics-exporter-approval) on the host and choose
[export destinations](#export-consent) in Workspace.

#### Recording and history

**Requirement: Record usage only with consent.** Recording is off by default. Users can turn it on or off
globally or for individual Projects. A Project’s choice overrides the global setting. Measurements stay
on the device unless the user separately [authorizes export](#export-consent). When recording resumes,
only newly started work counts.

**Requirement: Keep history until the user clears it.** Measurements never expire. Users can still read
them after turning recording off or deleting a Session.

**Requirement: Clear selected Projects’ history.** After confirmation, RunWield removes the selected
Projects’ measurements and pending exports. Other Projects, Sessions, Plans, worktrees, and settings
stay unchanged. Clearing cannot recall requests already sent or delete data at a destination. RunWield
reports each Project’s result and flags any export already in progress.

While clearing is incomplete, old measurements stay hidden. RunWield explains any failure and lets
the user retry even with recording off. New work follows the existing recording and export choices.

**Acceptance scenarios:**

- A user enables recording globally. A Project with recording explicitly turned off stays off.
- A user turns recording off and back on. Work started before or during the pause adds no new measurements.
- A user clears history during Guided Review. When the review finishes, its usage stays out of the
  new history.
- A user clears one Project while an export is in progress. That request may finish, but cleared
  measurements stay deleted and no pending exports from that history are sent.
- A Project’s history is unavailable. Users can still inspect settings. RunWield waits until the history
  is available before allowing a clear or a new export grant.

#### Usage measurements

**Requirement: Measure resource use and outcomes.** RunWield records token and cache usage, costs, response
times, retries, context usage, compaction, and workflow outcomes. Measurements show which tools were available,
which tools and commands ran, their order, duration, and outcome. They distinguish success, failure, rejection,
cancellation, and unfinished work. Delegated work and Background Tasks stay linked to the work that started them.

**Requirement: Keep work content private.** Measurements exclude prompts, file contents, diffs, tool results,
credentials, images, review comments, and annotation text. Shell activity shows command categories without
arguments or paths. Memory activity shows the action and scope without the stored content.

**Requirement: Record review decisions.** For each Code Review decision, RunWield records the AI and human
review rounds, whether AI approved the work or a person took over, whether reviewers gave feedback, and the
number of annotations. Missing AI review evidence never counts as approval.

**Requirement: Keep each Project’s history together.** A Project retains its usage history across linked
worktrees, alternate paths, and verified checkout moves. Other Projects’ activity stays separate. If older
measurements cannot be attributed reliably, reports flag the gap.

**Requirement: Show incomplete measurements.** Users can distinguish a measured zero from partial or
unavailable data. A failed turn keeps any usage the provider reported. Recording problems leave saved history
intact and never block work or delivery. RunWield resumes recording when possible without inventing missing
activity. Usage figures describe observed activity and do not establish a billing charge.

**Acceptance scenarios:**

- A reviewer requests changes after AI approval. Measurements capture both decisions and exclude the feedback.
- A user reopens a Session after reaching the model request limit. With recording enabled, the stop counts once.

**Requirement: Count model usage once.** RunWield keeps Pi usage by request and Claude CLI usage by turn.
RunWield keeps available request and model breakdowns without adding them to turn totals in reports or
exports. Totals count cached input and reasoning tokens only once. Reports distinguish provider-reported
costs from estimates and whole-turn duration from model latency. Historical usage keeps its recorded
counts, costs, and gaps even after RunWield stops supporting a provider.

**Requirement: Include other model work.** The same recording consent covers Guided Review, compaction,
and local or remote vision fallback. RunWield records the outcome of each guide generation, including
external guide commands, and counts its usage once. Compaction usage stays separate from assistant replies.
When testing a remote model, RunWield counts only the vision fallback calls. Failed or interrupted
calls keep known usage and show gaps.

**Acceptance scenarios:**

- Claude CLI reports a turn total and a breakdown by model. The total counts once. A reported zero stays
  zero and a missing cache count stays unavailable.
- A user runs `/compact` and later reopens the Session. They can see compaction usage even when usage for
  assistant replies is unavailable.
- An Agent has access to tools but uses none. RunWield records zero calls. If the count is unknown, RunWield
  marks it unavailable.
- A user starts work from a template or Skill. The command and resulting work appear together. Closing the
  picker without choosing anything counts as cancellation.

#### Usage reports

**Requirement: Show consistent results.** For the same Projects, dates, and recorded history, every
RunWield usage report shows the same totals, daily values, and gaps. Reports include token usage,
costs in USD, and response times, with breakdowns by Project, model, and backend.

Reports stay responsive as history grows. Opening or refreshing a report uses recorded measurements
without reading Plan or conversation content, changing saved work, or calling a model.

**Requirement: Include only authorized Projects.** Users can see which Projects contributed and why
others were excluded. When a Project and its worktree both appear, users can identify both entries.
Selecting either shows the same usage, and the combined total counts it once.

**Requirement: Count Active days from user activity.** A day counts as active only when a user starts work
or runs a command. Automatic work and open windows alone do not count. Usage belongs to the day the work
finishes in the host’s time zone, even if that day is inactive.

**Requirement: Explain gaps.** Reports show when the latest measurement was recorded, how many days
are partial, and how many measurements were excluded. A fully recorded day with no usage shows zero.
Missing history breaks the trend. Partial totals include only known amounts. Pending work stays
separate from final costs and durations.

**Requirement: Distinguish delivery outcomes.** Reports count validation attempts, repair rounds, and
confirmed publications separately. Each published change counts once, even if cleanup fails. Epic
containers do not add a publication. Reports flag changes they cannot attribute to an executable Plan.
A review finding alone cannot establish that a defect was prevented.

Reports show ongoing work as of the last measurement. Interrupting an Agent leaves delivery ongoing.
Only an explicit user decision counts as abandonment. A Session without a delivery workflow does not
count as a failed delivery. See [Execution, validation, and recovery](#execution-validation-and-recovery).

**Requirement: Measure accepted validation work.** Reports show completed full or affected Mechanical Validation checks,
CI and AI repairs started, and accepted full and short AI reviews. For each accepted round, users can
see new, still failing, and reopened blocking findings. Reports show totals by Plan and across the
selected period. Retries and handoffs count once. These counts exclude rejected calls, Code Review
revisions, and publication repairs and stay separate from validation attempts and repair rounds.

Measurements and exports exclude finding text, code, command output, log references, and prompts.
Resetting or deleting a Plan leaves recorded usage intact.

**Requirement: Attribute usage to the right Plan.** Usage belongs to the Plan the work concerned when it
happened, even if RunWield receives the measurement later. General discussion and work without a known Plan
stay unassigned. Measurements never replace the Session history or the Plan’s delivery evidence.

**Acceptance scenarios:**

- **CORE-USAGE-9** A user validates two Plans locally and from an external host. Each accepted
  operation counts once and rejected verdicts add no rounds. When recording is off, Plan counts
  still advance. Usage shows a gap and never fills it from Plan history.
- A user starts work just before midnight. An automatic repair finishes the next day. The report shows
  the repair on the second day, which stays inactive unless the user starts work or runs a command.
- Recording was off on Monday. On Tuesday it was on all day and no work ran. Monday shows a gap and
  Tuesday shows zero.
- A Plan fails validation, goes through repair, and reaches publication. Users see separate counts for each
  stage. Reopening the Plan or retrying cleanup leaves the publication count unchanged.
- A Session switches from one Plan to another. A delayed measurement from the first Plan stays with it.
  Work done before either Plan remains unassigned.

#### Langfuse export

**Requirement: Export usage to Langfuse Cloud.** Users can send measurements through the
[Langfuse exporter](../../packages/langfuse-exporter/README.md) under Core’s [export consent](#export-consent)
and [privacy and delivery rules](#export-delivery). RunWield counts usage once, distinguishes reported
costs from estimates, and marks partial or missing measurements. It confirms delivery only when the
measurements in Langfuse match what RunWield sent.

Langfuse may add its own cost estimates to totals without labeling them as estimates. RunWield keeps
those amounts separate from its recorded costs.

**Acceptance scenarios:**

- A model reports a turn total and a breakdown of the same usage. The export counts the turn once.
- Guided Review reports only part of its cost. The export labels the known subtotal as partial.
  Users can distinguish a reported zero from a missing cost or an unmeasured duration.
- The response to an export is lost. RunWield can confirm delivery later if the measurements match.
  A missing or conflicting result leaves delivery unconfirmed and does not trigger another send.

#### Export consent

**Requirement: Choose what each destination receives.** The owner selects an
[approved exporter](#metrics-exporter-approval), an endpoint, an external project, and the RunWield
Projects allowed to send measurements there. This permission is an Export grant. Without it, RunWield
sends nothing. Project settings cannot grant consent. New Projects require explicit selection, even
when they reuse a previous Project’s location. Changing Workspace access leaves export consent unchanged.

**Requirement: Export only future activity.** Each Project’s consent starts when the owner adds it.
RunWield excludes work that began earlier or whose start it cannot verify. Independent workflow outcomes
qualify when they occur after consent. Changing the endpoint or external project requires fresh consent.
Pending measurements stay out of the new destination. Replacing credentials preserves consent.
A different exporter needs its own grant.

**Requirement: Protect the connection.** Destinations require HTTPS. The owner can explicitly allow
HTTP for local development on a loopback address only.

<a id="export-credentials"></a>

**Requirement: Keep credentials private.** RunWield protects saved credentials on the host so only the
owner can access them. Users can replace or clear credentials and see whether they are configured.
RunWield never shows saved values or includes them in settings, measurements, status, logs, or errors.

<a id="export-clear-and-revoke"></a>

**Requirement: Revoke export consent.** Revoking consent stops new sends. RunWield tells the user if
a request is already in progress and cannot be recalled. Re-enabling export covers only future activity.
Users can [clear local history](#recording-and-history) separately.

**Acceptance scenarios:**

- An owner adds a Project to a destination while a task is running. That destination receives usage
  from the next task and none from the task already in progress.
- An owner moves a Project. The move neither authorizes a new destination nor resends past activity.
  A different Project at the old location needs its own consent.
- An owner approves a new exporter version. The previous version’s grant cannot authorize it.
- An owner revokes consent during an export. The current request may finish. Re-enabling export later
  leaves previously pending measurements unsent.

#### Export delivery

<a id="export-delivery-lifecycle"></a>

**Requirement: Send approved measurements automatically.** The TUI and the owner’s Workspace host
export eligible measurements while running, even when the Project is closed or absent from Workspace.
Hosts that use remote personal resources do not start exports. Pending exports survive a restart.
Running both hosts does not send the same measurement twice. Each send requires
[current consent](#export-consent) and [exporter approval](#metrics-exporter-approval).

**Requirement: Limit what leaves the device.** RunWield exports only model usage, completed executions
and tool calls, validation attempts, completed repair rounds, confirmed publications, and explicit
workflow abandonments. Exports exclude work content, commands, free text, local names, paths, and
identifiers. Context usage, lists of available tools, separate latency samples, and legacy measurements
stay local.

<a id="export-delivery-states"></a>

**Requirement: Explain delivery status.** For each destination, RunWield counts measurements by status
for the current Export grant and retained history.

- **Pending** means a measurement is waiting to be sent. After a temporary failure, RunWield retries
  automatically only when it knows the destination did not accept the measurement.
- **Accepted** means the destination acknowledged the request.
- **Confirmed** means RunWield verified that the destination has the measurement.
- **Delivery unconfirmed** means RunWield cannot tell whether the destination accepted the measurement.
  RunWield does not resend it, even after a restart.
- **Rejected** means the destination refused the measurement. A rejection caused by invalid credentials
  returns to **Pending** only when the owner replaces them. Permanent rejections stay rejected.

An accepted or unconfirmed measurement can become confirmed without another send. If RunWield cannot
verify its presence, the status stays unchanged. Delayed or uncertain deliveries do not block later ones.

<a id="export-failure-isolation"></a>

**Requirement: Keep local work running.** Even if an exporter fails or stops responding, users can
continue working, recording usage, and reading local reports. Export problems never count as workflow
failures. If an export stops before RunWield learns the result, the delivery shows as unconfirmed.

**Acceptance scenarios:**

- A destination receives a measurement but the response is lost. RunWield shows **Delivery unconfirmed**.
  Later, RunWield verifies the measurement and shows **Confirmed**. The destination received it once.
- An owner replaces invalid credentials. RunWield retries the affected measurements and leaves
  permanently rejected ones alone.
- The owner revokes consent or clears history while a measurement is pending. RunWield never sends it.

### Retained Local Prototype Storage and Tooling

**Requirement: Store and serve sealed local prototype revisions on saved Plans.** `@runwield/plan-store` provides
Plan-scoped `submitPrototype`, `listPrototypes`, `readPrototype`, and `retirePrototype` operations with versioned
metadata (`version: 1`), SHA-256 integrity checks, content + manifest deduplication, optimistic `expectedRevision`
checks, and atomic writes under `<planDir>/prototypes/<prototypeId>/<revisionId>.html`. The `plan_prototype` tool
exposes `submit`, `list`, `read`, and `retire` while enforcing workspace containment and cross-Plan isolation (parent
Plans may only be read by themselves or their direct children). Prototypes are retained across Plan rename, archive,
and restore, removed on family deletion, and excluded from Git commits, delivery copies, and Plan sharing.

**Acceptance scenario:** Submitting a contained HTML file seals `rev-1`, deduplicates identical re-submissions, rejects
stale `expectedRevision` or path escapes, retains revisions across rename/archive/restore, and omits prototype bytes and
metadata from shared payloads and delivery copies.

### Product Planner and Technical Handoff

**Scope and maturity:** Current for local product planning. Shared product review, annotation by
other people, and publishing or retaining prototypes on the Plan share server are deferred.
Existing Plan sharing remains available.

**Requirement: Agree on product behavior.** Users can select Product Planner directly or accept
an optional handoff from Ideator. The Product Agreement describes who will use the capability,
what they can do, and how they will know it works. An independent, read-only feasibility review
distinguishes what works today, what needs new work or a scope decision, what an external constraint
rules out, and what remains uncertain. The owner decides the trade-offs.

**Requirement: Hand off the accepted draft.** In [Product Review](runwield-workspace-prd.md#product-review-and-technical-handoff),
the owner accepts the current Product Agreement and its active prototype revisions and chooses Planner
or Architect. The Plan stays a draft. The chosen Agent receives the agreement, prototypes, feasibility
findings, decisions, and open questions. Feedback queued for immediate handoff goes to that Agent.
RunWield keeps raw review comments out of the saved Plan and shared copies.

Only the chosen Agent can submit the technical Plan for the accepted agreement. Architect can turn a
standalone Planned Change with no children into an Epic while keeping the same Plan and its history.

**Requirement: Approve implementation separately.** Product acceptance alone never authorizes execution.
The owner can approve work or start Epic decomposition only after the chosen Agent submits a matching
technical Plan for [Plan review](#plan-review).

Changing the agreement or its active prototype revisions reopens Product Review. Earlier acceptances
remain available. New work waits for fresh product acceptance, technical submission, and approval.
Work already running can continue unless RunWield cannot verify the product history.

**Acceptance scenarios:**

- A feasibility review finds that a requested feature needs new work. The owner keeps the feature in
  scope and accepts the agreement. The technical Plan still needs separate approval.
- CORE-PRODUCT-HANDOFF-1: The owner sends feedback in Product Review chat, then accepts the revised
  agreement and chooses Architect. Architect starts in the same Session with the accepted revision. The Plan stays a draft.
- The owner chooses Architect, who turns the draft into an Epic. The owner can find the accepted
  agreement on the same Plan and review the Epic before any children start.
- The owner revises a prototype after acceptance. Product Review reopens, and the earlier acceptance
  cannot authorize new work on the revised design.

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
- [Portable Project storage](../adr/019-home-project-state-and-launch-mode-ownership.md) and
  [execution state](../adr/016-project-runtime-state-under-wld-internal.md)
- [ACP compatibility](runwield-acp-protocol-prd.md) and [implementation details](../acp-implementation-details.md)
- [Workspace continuity requirements](runwield-workspace-prd.md#tui-and-phone-continuity)

## Success Metrics

- Router produces the correct Routing Intent with proportionate exploration.
- Plans reach review quickly, with enough context for approval.
- Approved Plans complete validation and delivery with accurate, distinct outcomes.
- Recovery paths keep enough state to continue safely after failed execution, validation, or merge-back.
- QUICK_FIX runs stay bounded and validate mechanically.
- Users see the same Plan text, progress and available actions in Workspace and the CLI.

Each capability defines its acceptance scenarios, especially [Session continuity](#session-continuity). Outcome
measures complement those journeys.
