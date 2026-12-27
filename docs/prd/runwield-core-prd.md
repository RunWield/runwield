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
persist, implementation work is validated, and each saved Project keeps its Plans, Sessions, and Work Records together.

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
replacement Agent once, in order, with their text, images, and notification destination intact. Core reports a message
as consumed when the replacement Agent receives it. If replacement setup fails, the previous Agent stays active and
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

**Requirement: Identify the Session in the terminal title.** Named Sessions use `W. <session title>` with no hyphen.
Unnamed Sessions use `W.`. Session names are sanitized before display.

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

Users can work on independent Plans in parallel, including different children of the same Epic or
Sequence. Users can read the same Plan in several clients while one client works on it.
Only one client can change that Plan at a time, from the start of work until the user leaves it.

**Acceptance:** A user opens the same Plan for work in a second client before the first save.
Canceling takeover leaves the first client in control. Confirming takeover lets the new client continue
from the last save. Every takeover asks the same question and lists Cancel first. The first client can no longer
overwrite changes. After a crash the user can take
over immediately, without waiting or fixing files by hand.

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
a saved Plan without claiming a writer or changing the Session. They use `write_plan` directly to save a draft quietly.
Only `write_plan` with `mode: "review"` opens review. It saves supplied changes first, or reviews the existing Plan as
saved. Cleanup does not open review or start execution.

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
their progress, and completed work stay intact. Users can also resume planning a draft Epic with Architect.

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

Approval covers the Plan text the user reviewed. RunWield uses the current run settings. Changing
settings, progress or an attachment alone leaves approval intact. So do line-ending changes, ordinary
paragraph wrapping and table padding. Indentation that changes a code example or moves a requirement
under a different list item can change the meaning and requires a new decision.

During review, users can compare an Agent’s latest revision with the immediately preceding draft.
Approval ends that comparison. RunWield keeps the current Plan without a restorable version history.
For a change made in an external editor, users review the current text without a comparison.

If approved work changes materially, RunWield pauses for confirmation. `/load-plan` and execution ask the same question.
Accepting records a Plan Deviation and makes the revised requirement the basis for future work. Declining stops work and
preserves the current text, prior decision and unfinished work for recovery. Restarting cannot
silently accept the change.

**Acceptance:** A user approves support for two platforms. During review the Plan changes to one.
RunWield waits for a decision. If the requirement changes again while the user decides, RunWield
asks about the latest text before continuing.

### Plan authoring and external adoption

**Scenario ID prefix:** `CORE-PLAN`.

**Scope and maturity:** Current. Users can write and edit Plans without a Git repository.

**Requirement: One current version of each Plan.** The Project’s Plan Store keeps Plans outside the repository.
Users see the same Plans, edits, and status in every Session and interface, regardless of branch or worktree.
Agents can read a Plan without opening review.

**Requirement: Plan from committed code.** Before the first Planner or Architect turn in a Git Project, RunWield
opens a separate planning checkout at the committed tip of the branch where the user started. This includes starting
in a linked worktree. Staged, unstaged, and untracked application changes in the starting checkout do not enter
planning. The first draft save links the checkout to the saved Plan. Non-Git planning uses the current Project files.

**Acceptance (CORE-PLAN-10):** `wld agent planner`, `wld agent architect`, and selecting either Agent with `/agent`
open the planning checkout before the first planning file tool runs. From a linked checkout, the tool reads its
committed branch files without the launch checkout's staged, unstaged, or untracked edits. `/agent` keeps the history.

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
No RunWield metadata is required. Only that file becomes a draft in the selected Project. The original
stays intact. The saved Plan remains available after the original is moved or deleted. Importing the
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
If RunWield can’t read the saved Plans, it explains why.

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

**Requirement: Integrate the Epic’s code.** Decomposition reuses the Architect’s planning checkout as the Epic
integration checkout. Children deliver to its branch by default. The user can direct an individual child to another
target. The child’s deviations remain visible in the Epic alongside its QA guidance.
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
or User Verified, RunWield checks the combined code against the approved Epic. It runs the Project’s checks, an integration
review of the whole diff, and Code Review according to the user’s settings. A setup failure pauses the gate without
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

Integration review treats confirmed child deviations as user-approved replacements. The report names the affected Epic
outcome and source child. Reviewers flag defects and missing work against the revised requirements.

Users can follow each finding from the first review through repair. Later reviews explain which
findings remain open and whether the changes introduced regressions. A new commit on the Epic branch
needs another review. Earlier findings and the review count stay visible.

Before the third review, findings lead to a draft repair child. From the third review onward, the
user can plan another repair, take over the whole review in Code Review if Project checks passed, or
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
- A child’s accepted deviation changes an Epic outcome. The integration report explains the change and
  names the child. The reviewer checks the revised requirement.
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
files changed. Engineer may end a turn in plain text without calling `task_completed` to share an exploratory artifact
for feedback, ask the user to verify something only they can check, or ask a question; RunWield keeps the Session with
Engineer without labeling that pause a blocker. When a Quick Fix touches no tracked or non-ignored repository files (for
example, only gitignored artifacts or external config), Engineer may call `task_completed` with `noRepoChanges: true` to
skip Mechanical Validation.
See [Agent checkout selection](#tui-conversation) for the Quick Fix directory and [Session continuity](#session-continuity)
for the checkout checks on resume.
If delivery stops, RunWield recovers automatically when possible and explains any decision the user needs to make.

```mermaid
graph TD
    A[Approved and ready] --> B[Isolated worktree]
    B --> C[Implementation]
    C --> D[Verification Command]
    D --> E[AI review]
    E --> F[Code Review]
    F -->|approve or skip| G[Publication]
    G --> H[Verified]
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

**Confirm delivery or preserve a way to continue.** RunWield carries an accepted delivery workflow to confirmed
publication unless I choose to abandon it. A Project without Git completes verification in place. Failed checks,
retry limits, internal errors, canceled turns, and pauses preserve my work and the next step. If I abandon the
workflow, RunWield keeps unmerged work unless I authorize deletion or cleanup can finish without losing it.

**Open saved progress and continue the same work.** I can open a Plan by ID and see its saved execution,
validation, and publication status without changing the Plan or checking a remote. A second client can browse
the work or ask to take over. If I confirm takeover, the previous client cannot overwrite my newer work.
A missing worktree can pause the affected execution while the Plan and other saved work remain available.
See [Projects, Plans, and Work Records](#projects-plans-and-work-records).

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
suggest manual checks in its conversation after delivery, independently of Core's [Manual QA checklist](#manual-qa-checklist).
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

**Execute approved work in isolation.** Approved Git work starts from **Ready for Work** in an isolated worktree.
Existing changes in the user's checkout stay in place. First execution reuses the Plan's planning checkout, refreshes
the saved target, and keeps local-only or local-ahead target commits. Only commits made since the planning base replay
onto the refreshed target. Pending files and their staging state stay intact. A conflict or failed refresh leaves
execution unstarted. RunWield takes the baseline after refresh and setup; reopening a started execution keeps its
original baseline.

**Prepare the worktree before Agent work.** RunWield runs the Project's configured worktree setup command, or a
command the user confirms, before the first commit that runs the Project's Git hooks. If hooks exist and there
is no command, RunWield asks for a command or confirmation that setup is unnecessary. RunWield remembers that
choice and any correction for future worktrees. A worktree can override the Project default. If preparation
fails or is canceled, the Plan stays ready and the worktree and setup output remain available for retry.
Resuming a prepared worktree reuses its setup. User changes already present in that worktree remain available
for implementation and stay out of the preparation commit.

**Carry the Project's setup into new worktrees.** New planning, execution, and Tutorial worktrees carry the
primary checkout's uncommitted Project settings, domain glossary, and RunWield-managed Git ignore rules.
RunWield merges compatible changes from the target branch and reports conflicts before creating a worktree.
A reused worktree keeps its own setup. Validated Init output and RunWield's settings changes land with
the work. Unrelated user edits and staging stay intact, including if local publication stops midway.

**Pick up the same worktree after an interruption.** RunWield continues in the original worktree, including
when a repair was resolving a merge conflict. If it can safely recover a missing worktree at its original
location, it does so and continues. If the location is now used for unrelated work or the branch cannot be
confirmed, RunWield preserves the changes and reports the problem. Missing code does not prevent opening or
editing the saved Plan. After an interrupted SSH worktree replacement, opening the Plan can recover the
replacement once RunWield confirms it is safe. Later Plan edits stay intact.

**Acceptance scenarios**

- I can confirm the Verification Command and worktree setup independently during Init. I can reopen Init to
  complete a missing choice. A corrected setup command leaves the Verification Command and other settings intact.
- Opening a draft child or refreshing its planning context preserves saved planning edits without requiring
  dependency setup or Git hooks. Execution preparation and implementation commits run the Project's hooks.
- If a Git hook needs dependencies, the approved setup finishes before that hook runs and before Engineer starts.
- If a checkout has local edits before execution, I can start the approved work in isolation and keep those edits.
- If a worktree is interrupted or missing while I am retrying, I keep the same saved Plan and recoverable work.
- If I have approved planned work in a non-Git Project and setup is interrupted, I can resume in the same files.
  [Connect isolated implementation](runwield-connect-prd.md#isolated-implementation)

#### Plan deviations

**Confirm a change to an approved Plan.** If the saved Plan changes materially after approval, RunWield pauses
and asks me to accept the current Plan. If I accept, RunWield records the Plan Deviation and continues under the
updated approval. If I decline, the Plan and unfinished work remain available and execution stops. A formatting
change that leaves the meaning intact preserves approval. See [Approval and Plan Deviations](#approval-and-plan-deviations).

**Record a change during execution.** Plan Engineer, Frontend Engineer, and Validation Repair Engineer can propose
a Plan Deviation during an active execution in every collaboration style and Execution Backend, including in a
resumed or compacted Session. I confirm the requirement being replaced, its replacement, and an optional reason.
The saved decision applies in execution, Semantic Review, and Work Records. Closing the prompt or canceling leaves
the approved requirement in place. If the Plan or execution changes while the prompt is open, RunWield asks for a
current decision. If the host cannot ask for confirmation, the turn stops and the work stays available.

**Show child deviations in the Epic.** A confirmed deviation appears on the child Plan and in the parent Epic.
Readers can see which requirement changed, what replaced it, and why. The Epic keeps my own text and other
children's deviations. Integration review sees the accepted change, and the Epic Work Record lists it once.

**Acceptance scenarios**

- Given Pair or autonomous execution, a request to replace an approved requirement prompts for confirmation.
- Given a restored execution or repair Session, I can confirm a deviation and see it after reopening the Plan.
- If the Plan changes again while I decide, my answer only applies to the Plan I saw.
- If confirming a child deviation is interrupted, retry keeps one entry on the child and one in the Epic. A
  standalone Plan or a Sequence child keeps its own entry.

<a id="validation"></a>

#### Validation (ID prefix: CORE-VAL)

**Check the change against the approved Plan.** Workflow Validation runs the Project's configured checks, then
reviews the change against the approved Plan. The Plan shows whether implementation finished and whether
validation passed. Failed checks and review findings go to a repair Agent in the execution worktree.
See [Semantic review and repair](#semantic-review-and-repair-id-prefix-core-rev).

**Confirm the Verification Command once.** Validation reuses the command confirmed during Init or an earlier
validation across worktrees, repairs, and resumed Sessions. If there is no command for the checkout or Project,
RunWield asks and remembers the answer. A full-Project command chosen during planning stays with the Plan.
A new user choice replaces a saved command. Discovery fills in missing settings and preserves confirmed
commands, including their shell syntax and checkout-specific fixes.

**Run full validation after implementation and repair.** During managed work, Agents run focused checks.
RunWield runs the full Verification Command after each completed implementation or repair. I can also ask for
a full run earlier. Standalone work uses the Agent's own validation. The report identifies completed focused
checks and any pending full validation. Delivery waits for the full run to pass.

**Keep complete validation output available.** Users can read the end of the latest output and open
the full log. They can also inspect earlier runs. If the log cannot be saved, RunWield shows the available output
and reports the problem while keeping the actual result of the Verification Command.

**Show what the repair verified.** After the final edit, Validation Repair Engineer reruns the checks that
failed and focused checks for the repair. Its report gives the commands and results, identifies unverified
items, and shows that full validation remains pending. A timeout or interruption is reported as incomplete
evidence. If I ask for more help after the automatic repairs end, Engineer sees my instructions and the
latest failure and commit, when available.

**Report current results.** Required checks must run and pass for validation to pass. A check that cannot start
reports failure. Explicitly skipped tests remain skipped. If a run produces no test results, RunWield cannot
report those tests as passing based on an earlier run. Interrupted validation shows as paused. After restart,
completed checks remain available and validation continues at the next step if the files are unchanged. Code
repairs rerun the checks. Progress and the final report reflect the current work.

**Show evidence for claimed scenarios.** After the Verification Command passes, RunWield checks each claimed Scenario
ID against the tests for the checked commit. AI review and the Delivery Report show matching test results when the run
produces fresh JUnit results. Without fresh results, RunWield reports a tracked tag and the suite result separately.
RunWield reports a missing tag, and delivery can continue. A test that carries the ID without exercising the scenario
makes a false evidence claim that blocks AI review.

**Ask before doing more automatic repair work.** Each executable Plan, including each Epic child, gets three
CI repairs automatically. The full check after a repair always runs, even after repair three or a user-approved
extra repair. If the check still fails after the allowance runs out, RunWield saves the failure and asks before
another repair. The [Recovery actions](#recovery-actions) apply in a live Session and when reopening the Plan or
resuming without a Session. A changed candidate must pass a new check. Changing files does not restore allowances.

**Keep validation counts with the implementation.** Plan metadata records completed Verification Command runs,
CI repairs started, full and short AI reviews accepted, and AI repairs started. Review rounds record the numeric
findings for that round. Missing commands, operational interruptions, skips, rejected verdicts, Code Review
revisions, and publication repairs do not add to these counts. A completed command with a nonzero exit or timeout
counts as one run. The counts survive Session changes, retained-work replanning, reapproval, publication, and
archive or restore. A successful destructive reset that returns the Plan to draft clears the counts. A pending or
failed reset retains them. Counts do not depend on optional [Usage recording](#usage-measurement-and-export-id-prefix-core-usage).

**Keep the Delivery Report with the Plan.** After RunWield confirms publication, the Session shows the Delivery Report.
The report records the checked candidate, the delivered commit, the review decisions, the Verification Command runs
and log paths, and the Work Record outcome. The report shows the same totals and per-round findings as Plan metadata,
including after a Code Review takeover. Use `wld plans report <plan>` after the worktree is removed. Add `--json`
to print the structured counts and saved evidence. A report failure preserves Plan counts and does not stop confirmed
delivery.

**Acceptance scenarios**

- **CORE-VAL-1** Given a Plan that claims a scenario and a passing test named with its ID, and JUnit results at
  `test_results_path`, when validation passes, then the Delivery Report shows `test passed` with the test name.
- **CORE-VAL-2** Given no configured results, when validation passes, then a tagged scenario shows as `tagged; suite passed`.
- **CORE-VAL-3** Given a claimed scenario without a tagged test, when validation passes, then the report shows
  `no tagged test` and delivery continues.
- With no configured Verification Command, validation asks once. Repairs and resumed validation reuse the choice,
  which remains in Project settings after worktree removal.
- When Validation Repair Engineer reports a completed code repair, RunWield runs the full Verification Command. If the
  command fails, the workflow stays in repair. For a publication conflict, RunWield checks the staged merge before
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
- **CORE-VAL-6** Retained work keeps its counts through reapproval, publication, archive, restore, and report
  failure. The report matches Plan metadata. An interrupted reset retains the counts; a destructive reset that
  finishes in draft clears them.

#### Manual QA checklist

Core can suggest manual checks today. Automated Tester execution and QA Environment Profiles remain deferred.
[Automated QA proposal](automated-qa-prd.md)

**Give the owner concrete manual checks.** Automatic generation is off by default. In
[/settings](../user-documentation/settings.md#manual-qa-checklist), I can turn on **Generate Manual QA checklist**
for all Projects or for this Project. An explicit Project choice takes precedence. When on, Core shows a short
unchecked checklist after a Quick Fix passes Mechanical Validation or a standalone Plan finishes verified delivery.
The checklist uses the Plan's manual checks first when available. I can reopen a saved checklist from the Session
with generation off.

**Keep Epic checks together.** When generation is on, Core saves a checklist attachment for each delivered Epic child.
A retry preserves the saved checklist, including any edits, and creates no duplicate. Saved checklists stay with the
Epic through archive and restore. Turning generation off adds no new attachment and keeps saved attachments available.

**Keep advice and validation results clear.** The checklist suggests checks I can perform. Successful validation,
verified delivery, Work Records and Epic continuation do not depend on generating or using a checklist. If generation
fails, Core shows a warning and keeps the successful result.

**Acceptance scenarios**

- With no preference, a Quick Fix passes its checks and returns to Engineer. A standalone Plan or Epic child finishes
  verified delivery. There is no QA turn. The Plan still gets its Delivery Report and any configured Work Record.
- I turn generation on for all Projects and off for this Project. A delivered child here adds no checklist and the Epic
  continues. A Project without an override inherits On and gets a checklist after verified delivery.
- I turn generation off after receiving a checklist. I can still open the saved Session entry or Epic child attachment.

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

**Prepare staging before a publication commit.** RunWield uses the Project's approved
[worktree setup](#execution-worktrees-and-preparation) in the staging checkout before a merge commit or a repair
handoff that can commit. Preparation in the execution checkout does not prepare staging. A retry reuses completed
setup in staging. If setup fails, is canceled, or changes HEAD, the index, project files, or the recorded merge parents,
RunWield stops before committing or publishing. RunWield keeps the checkout and reports the problem and the checkout
path. Publication skips setup and setup prompts when it can fast-forward, confirm delivery, or publish an existing commit.

**Preserve files during cleanup.** RunWield confirms that the published commits are on the current target
before cleaning up. If it cannot confirm delivery, it keeps the remaining files. If files remain after
Git detaches the worktree, RunWield saves them in a named folder and reports its location. I choose whether
to remove a worktree or branch when I open a published Plan's action menu.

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
same patch supplies AI review, repair context, and Code Review, including after reload. Before-file text uses the same
comparison base. Review follows the publication target's selected remote, not a stale local branch; local-only delivery
uses the local target. A recorded remote target cannot silently become a local comparison if its remote is unavailable.
A missing target, missing execution commit, or unrelated history is a recoverable comparison failure.
Review patches use one fixed format, independent of user Git settings for prefixes, colors, external diff programs, and relative paths.

**Requirement: Read the change before deciding.** The Reviewer receives the approved Plan. Rounds one and two read the
complete diff of every changed file; round two also verifies earlier findings. A later round reads a repair diff
when one is available for the candidate; otherwise it reads the full diff. Each round assesses every open issue. An approval or rejection with unread parts returns those parts and the
instructions to read them, in the same review. A non-empty patch with no readable file headers stops the review with a
clear reason before a Reviewer runs; it does not count as an empty change and cannot receive approval. Reading new
required diff bytes does not spend the repeated protocol-error allowance; the cumulative model-turn limit still applies.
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

### Work records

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

**Automatic recording.** Eligible completed top-level Plans and Epics get a Work Record by default. An Epic
record summarizes its relevant children, including deferred and archived work. A record prepared before
publication stays pending until publication is confirmed. The same record survives a restart, and approval
preserves the text. When the last child completes an Epic, the completion notice reports the Epic's recording
outcome. Listing, reading, search, and backfill remain available with automatic recording turned off.

**Retry and backfill.** If recording fails, delivery stands and the completion notice gives the reason and
offers **Retry Work Record**. `wld wr retry <plan-name>` retries only the requested Plan or its eligible parent
Epic. Repeating a successful retry finds the same record. A retry for published work uses confirmed delivery
evidence even after worktree cleanup. If that evidence is unavailable, RunWield reports what is missing.
Retry can also use a saved user verification, reason for closing without verification, or done-enough Epic
decision.

`wld wr backfill` previews eligible completed Plans, which could reuse an existing record, and why other
Plans were skipped. `--dry-run` shows the preview without writing. RunWield asks before writing and checks that each
reviewed Plan still qualifies. `--yes` confirms the displayed candidates. A newly eligible Plan needs its
own confirmation. RunWield reports a replaced or changed Plan and skips it.

**Attached delivery.** An external host can submit a Work Record for the delivered work. If the submission
fails validation, the host receives the errors and can try once more. If recording still fails, publication can
continue and the completion notice reports both outcomes and the backfill option. A proposed replacement leaves
the earlier record current until the user confirms with `wld wr supersede`. See
[RunWield Connect](runwield-connect-prd.md).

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
control npm lifecycle scripts. Core delivery requires a separate [Export grant](#usage-measurement-and-export-id-prefix-core-usage).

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
either key defines the list. The `read` set includes `git_status` and `git_diff` alongside the other read-only
inspection tools. An Agent with neither key in any layer is conversation-only. Required workflow tools stay
available. An unknown set name fails with source-specific guidance. `delegate_agent_read` and `delegate_agent_write`
grant one delegation mode each. Guide saves ordinary Markdown documents on explicit request and generates
[images](#image-generation) when configured; Plans, ADRs, and Work Records stay with their own workflows.

**Requirement: Compose authorized tools with Codemode.** Pi-backed bundled root Agents expose codemode alongside
ordinary tools across TUI, Workspace, and ACP. Custom Agents opt in or disable it through their effective tool lists.
Delegated and isolated execution retains explicit ceilings and no inherited root MCP connection. Scripts discover only
callable tools, preserve normal validation and guards, and cannot batch workflow decisions (`read_plan` is callable
from scripts on Pi; `write_plan` stays direct-only). Presentation settings use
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

**Scope and maturity:** Current baseline. Both `git_status` and `git_diff` are exposed directly and in Codemode when
active on a Session; conditional Codemode-only exposure with typed output schemas is deferred to a separate change.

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
  Codemode scripts parse their JSON output and respect Agent tool restrictions; and the Claude CLI MCP bridge exposes
  both tools under their exact names without `runwield_` aliasing.
- **CORE-GIT-6:** A layered Agent Definition override can remove `git_status` and `git_diff`, and both tools inspect
  the Session's linked Worktree `cwd` rather than the host process `cwd`.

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

A planning checkout can belong to a saved Session before there is a Plan. A resumed planning turn uses that checkout
again, including after a client replaces the runtime. An independent live operation opened from the same history does
not inherit the original checkout. After a draft claims the checkout, another Session must obtain the Plan writer
before it edits the Plan.

**Scope and maturity:** Current shared Session baseline; reliable end-to-end continuation remains required wherever gaps
exist. Remote history, images, workflow context, segment rollover, and connected resume use laptop authority. Offline
history is separate from local-client continuation. [Remote connection](#remote-connection) owns the tested matrix and
browser transport; that transport does not change Session continuity or review decisions.

Runtime boundaries are in [ADR-010](../adr/010-session-runtime-sibling-adapters-and-acp.md); file storage is in [ADR-014](../adr/014-file-authoritative-session-bundles.md).

**Session continuity after a move.** After copying a saved Project and opening its matching folder,
users can find their saved conversations, including standalone Sessions, transcripts, attachments, and Sessions
linked from Plans. Old working directories can be gone. Users can start a new Session in the current checkout
even when a running Agent or an unfinished Git operation cannot resume. Registering a Project in Workspace
controls browser visibility. Local Sessions stay available independently. See
[moving a saved Project to another machine](#moving-a-saved-project-to-another-machine).

**Requirement: Reopen saved Sessions and choose which agent to use.** TUI, ACP, and Workspace can reopen the same
saved conversation, with its Project, history, Agent and model selection, and workflow context. Reopening or explicitly
reloading reads saved history. An open view does not automatically follow changes saved by another agent.

**Requirement: Verify the checkout before resuming work.** A local Session reopens with its saved Agent. RunWield uses
its recorded launch location for direct work, its eligible planning checkout for planning, or the assigned checkout for
unfinished Plan execution. RunWield checks that the selected checkout belongs to the saved Project and honors verified
Project moves and completed publication. A broken worktree from another Project does not block resume.

**Acceptance scenarios:**

- **CORE-SESSION-13:** An unrelated Project has a broken Git pointer. `/resume` and resume by ID still restore the
  selected Session's history. When opened from the primary checkout, Engineer reads the linked launch files and a
  planning Agent reads the saved planning files.
- **CORE-SESSION-14:** If the selected Session needs an unavailable checkout, RunWield identifies the Session and
  expected path. The current conversation remains usable, and no Agent runs in a substitute checkout.

**Requirement: Allow independent work with a warning when busy state is known.** Two or more agents can use the same
saved Session ID at the same time. Each keeps its own conversation context, selected transcript segment, working
directory, and pending questions. Another agent's saves or rollover do not invalidate that context. A start uses the same
Session ID even if its view is older. When RunWield already knows another agent is busy, it warns and proceeds without
confirmation. Unknown busy state does not require discovery before starting. Session concurrency alone does not cause
refusal, waiting, forced reload, a new saved Session, redirection to an existing agent, or a recovery step.

Concurrent agents can make conflicting file changes or overwrite a concurrent transcript rewrite or metadata save.
RunWield does not merge their contexts, reconcile their saves, or promise a total order. Actual storage failures still
report an error. Project access, Plan revisions and approvals, and publication checks continue to apply. Older saved
Sessions keep their IDs, transcripts, artifacts, associations, reviews, and archive state. Older versions of RunWield
may not read or write metadata after conversion.

**Requirement: Target live actions explicitly.** Supported clients can choose a reachable agent to receive current
activity, answer its pending question, steer, or stop it. More than one client can connect. Starting independent work
never connects to another agent automatically. Live connection details are in
[Workspace Browser Sessions](runwield-workspace-prd.md#browser-sessions) and [ACP Session access](runwield-acp-protocol-prd.md#acp-session-access).

**Concurrency acceptance scenarios:**

- While one agent works, a second agent starts work against the same saved ID before the first finishes. Known busy
  state causes an advisory warning. An older open agent can continue without refreshing, including after the other
  agent rolls over to a successor segment.
- Opening saved history needs no running agent. Choosing a live agent reaches only that execution. If the execution
  ends, the client reports unavailability and does not start replacement work.

Required outcomes:

- a new Session enters history and the project runtime with its first submitted message;
- the planning Session chooser labels each Session with its title, or its first meaningful user message, and lists
  Sessions that have one of them; selecting a label continues that Session even when two labels match;
- the owner reopens and continues saved Sessions directly, with local use independent of Workspace registration;
- explicit reopen reads current saved history, and unsent Workspace drafts survive refresh;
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

**Requirement: Resolve project aliases consistently.** Opening a Project through a symlink shows the same
Session history as opening its folder directly. When a nested folder is a Project in its own right, its Sessions
remain separate from those of the parent Project.

**Requirement: Export or share the complete Session.** `/export` writes every saved Session Transcript Segment in
order, with Session identity, name, project path, timestamps, artifacts, and Plan Associations. HTML is a self-contained
RunWield page with segment headings, Markdown messages, expandable tools, and collapsed thinking. JSON preserves each
segment's raw entries in a versioned `runwield.session-export` document. `.jsonl` export is retired; the command points
to `.json` instead. Reads do not change the Session. During a turn, they include saved entries and omit unsaved
live output. A new empty Session can export without creating a saved Session.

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

**Requirement: Preserve local history.** Read remote history offline and reconnect to continue saved work.

Remote history stays laptop-owned but is not offered in local TUI `/resume`, ACP Session lists, Workspace project scans,
or `/load-plan`. A connected remote `/resume` requires the exact authenticated host identity. A Git Project directory
can move when trusted inspection matches its previously retained Project, repository, checkout, execution-account
home and laptop personal-owner identity. This preserves the Session namespace while using the
current remote cwd. Retain that identity while the original root is authorized, including Guide conversations without
a laptop Plan owner. Never infer missing historical identity after the original path disappears. Legacy and non-Git
Sessions without retained identity require the exact [remote project locator](#project-context-and-initialization).
Resume restores saved Agent,
model, workflow and tutorial context, and pending segment continuation. It checks remote workflow evidence without
starting validation, repair, or publication before the user chooses. It never repeats unfinished tool effects.

`wld remote <target>` connects without choosing a saved Session. `wld remote sessions` is a laptop-only read-only
history command. It lists saved remote Sessions by target, title, and last update without SSH. Selection replays
saved history in the normal TUI transcript renderer with no composer. One footer names
the target and says to connect with `wld remote <target>`, then use `/resume`. Reading remains possible with the host
offline. Opening the remote TUI alone creates no bundle, catalog record, or transcript; the
first message creates laptop-owned history and is saved before the model request starts.

**Requirement: Read saved settings on explicit open.** A remote execution hydrates from laptop data when it opens or
resumes a Session. The execution then keeps its own Agent, model, thinking settings, and selected segment across turns.
Another connection does not force a reload or change the running execution's context.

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
  composer or SSH, and its footer gives the target and reconnect instructions.
- Given a reconnected target, `/resume` offers only its matching Sessions. Continuing appends to the same Session with
  saved Agent and model context, without a laptop clone or repetition of earlier model requests, tools, or remote edits.
- Given a saved managed Git conversation with retained identity, renaming its remote Project and reconnecting offers
  the same Session. A different host, personal owner, Project, repository or checkout cannot list or continue it.
- Given a legacy conversation with no retained identity, moving its remote directory does not authorize history at the
  new path. The transcript remains available offline; reconnecting to its original authorized path remains supported.
- Given a saved remote Session, local TUI, ACP, Workspace, and `/load-plan` lists omit it and do not inspect its root as
  a laptop directory.
- Given an image in the macOS laptop clipboard, Ctrl+V in the remote TUI reads that current image. Submission sends its
  bytes to the laptop provider and saves stable attachment references for history and resume.
- Given two remote executions for one saved Session, both can work before either settles. Explicit `/resume` loads saved
  settings and context; no save from another connection replaces an already-open context.

#### Laptop-owned remote Session saves

**Scope and maturity:** Current remote transcript and metadata saves, including artifacts, Plan Associations, review
references, and segment rollover. [Remote connection](#remote-connection) owns matrix qualification.

**Requirement: A remote append returns only after its exact bytes are saved on the laptop.** Pi uses an in-memory
manager on the execution host and does not create a remote transcript file. An authenticated laptop save channel binds
one execution to its selected transcript. The laptop writes and synchronizes each accepted append before acknowledging
it. The acknowledgement describes that request's bytes; it makes no claim about the whole file after a concurrent save.
The personal mount is separate from this save path. Session attachments stay on the laptop; vision reads receive bytes
and stable references without a connection-specific path.

**Requirement: Report save failure without repeating work.** A save fault stops dependent progress, even if a recorder
catches the error. A late reply does not clear the fault. Identical retries on the same channel use the request receipt;
conflicting requests are refused. A fresh open reads the saved laptop evidence without repeating model requests, tool
calls, or external effects. RunWield does not fall back to a transcript on the execution host.

**Acceptance scenarios:**

- Given a held save acknowledgement, dependent work waits for that acknowledgement. Given a save error or timeout,
  dependent work stops and the client reports the error.
- Given the same save request twice on one channel, the laptop does not append the same bytes twice.
- Given a saved attachment or review image, a fresh authorized remote runtime reads the original bytes from the laptop.
  Project-relative image reads still use the remote Project.
- Given one execution rolls over, its next writes go to its successor. A concurrent execution can still save to its
  predecessor. A later open selects the manifest's default segment, and history reads the saved segments in order.

**Qualification records:** The [Remote SSH manual QA record](https://github.com/RunWield/runwield/blob/45b2519efcd0b3f96f299a6c3efb572fc835fbff/docs/plans/remote-ssh-development/manual-qa.md) retains
conversation, image, save-bridge, workflow, and recovery evidence with original build IDs and provider limits. These
records do not extend the [qualified matrix](#remote-connection) or claim power-loss durability. Run
`bun run scripts/verify-remote-session-save.ts` for the owned-scratch SSH save qualification.

**Acceptance scenario: Choose a planning Session by its title.**

When a Plan has multiple resumable planning Sessions, `/load-plan` shows their titles from saved history. An unnamed
Session shows its first meaningful user message instead. A Session with neither is omitted. Selecting a label continues
the corresponding Session, even when two labels are the same.

**Requirement: Archive a Session without losing saved work.**

Archive is a current, reversible Session state shared by ACP and Workspace. It hides the Session from ordinary history
and TUI resume lists, not from its associated Plans. Archive and Unarchive preserve the stable Session ID, every Session
Transcript Segment, Plan Associations, and Plan and workflow state. Older Sessions without archive metadata remain
active. Direct links and explicit loading remain usable; opening or continuing an archived Session does not silently
unarchive it. Archive and Unarchive do not cancel or wait for agents, and do not change their live connections. Use
explicit Stop to stop a selected agent. Workspace Project settings offers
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

**Requirement: Stop runaway model and tool loops.** Each Pi-backed request has a durable model request count. The limit comes
from the Agent, the active preset, global settings, or the default of 100, in that order. A preset-scoped Agent setting
wins over the base Agent setting. `/settings` can change the global limit. An effective value of `0` turns off the
model request cap. Tool loop guards and saved stops still apply. Count each Pi turn start, including automatic
tool continuations. A provider retry counts when its next turn starts; the retry notification is not another request. The count is recorded before each request and remains
attached to the same request when its controller-owned task resumes after failure or process restart. Automatic retries
and corrective nudges of one unfinished review also share that review's request budget; a later review round starts a
new budget. A new user instruction starts a new request budget. Stop before starting another model request once the
budget is exhausted, preserve the Session, and show the reason and a clear action to send a new instruction. Also stop
the current request when an exact tool call and result repeats three times consecutively, or an exact cycle of up to
three tool call/result pairs repeats three times. Persist only hashes of tool names, arguments, and results for this
check; never duplicate raw tool inputs or outputs into guard records. A status check that confirms its Background Task
is still running breaks the repeat sequence, but the model request limit still applies. A saved stop blocks that request
after Session reopen and does not mark the Session or its enclosing workflow complete.

**Acceptance scenarios:**

- Given a model repeatedly requests the same tool with the same result, when the third identical pair completes,
  RunWield stops before another model request and records a visible, recoverable stop reason.
- Given a model repeats a cycle of two or three exact tool call/result pairs three times, when the cycle completes,
  RunWield stops before another model request and records a visible, recoverable stop reason.
- Given one request reaches the default of 100 model requests, when a retry or process restart continues it, RunWield stops before
  request 101. A provider retry contributes one count when its next turn starts.
- Given an effective limit of `0`, RunWield continues without a model request cap and still stops repeated tool loops.
- Given a configured positive limit, RunWield stops before the next model request would exceed the effective limit. When
  `workflowMetrics` is enabled, RunWield records one observation for the new limit stop. Reopening does not record another.
- Given one unfinished automatic review with the default limit, when a controller retry or a regenerated corrective nudge starts another
  backend attempt, RunWield keeps the same request budget and stops before model request 101; the corrective text still
  reaches the model. A new review round or a new user instruction starts a new request.
- Given an interrupted controller-owned task is explicitly resumed after process restart, RunWield keeps its request
  ID and count even if recovery regenerates the prompt; matching text from fresh user input starts a new request.
- Given a loop guard stops a request, when the Session is reopened, the stop remains in its transcript and the user can
  send a new instruction; replaying the stopped request does not call the model or complete successfully.

#### Background tasks

**Requirement: Run bounded background work.** An Agent with shell authority can start an independent command with
`background_task`. Background shell starts follow the Agent's [shell command limit](#agent-and-skill-customization).
`delegate_agent` with `background: true` runs an isolated read-only Background Task; a request for background write
delegation fails before launch. `background_task` can also start a one-shot or recurring timer at a positive interval
in whole seconds. A timer does not run a command. Up to five tasks can run per Session in its host process; a recurring
timer holds one slot until cancelled. A task ID permits status and cancellation only in its owning Session. Timer status
shows its schedule and state. Completed shell and delegate status includes short output inline or a link to the local log.
For a saved local Session, new logs live under `~/.wld/projects/<project-id>/sessions/<session-id>/logs/`.
The folder uses the stable Session ID across transcript segments. SSH task logs stay in temporary storage on the
execution host. Tasks do not survive host process exit.

**Requirement: Receive task results without another user message.** The current specialist receives a result or timer
wake through steering during a turn or through a generated turn when the Agent is available. A one-shot timer fires
once. A recurring timer first fires after one interval. While one wake is pending, later intervals add no wakes. After
consumption, the next interval can send a new wake. Reading running status does not consume a wake. Cancelling a timer
withdraws any undelivered wake; reading terminal status consumes the pending result. Results and wakes give information
and do not answer questions or grant review, approval, or workflow authority. Replay shows delivered history without
running tasks. Normal turn end and browser tab closure leave tasks running. Stop and host shutdown cancel tasks and
suppress late delivery. [ACP Session access](runwield-acp-protocol-prd.md#acp-session-access) defines the recurring timer
exception when the input to `wld acp` closes.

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
- Given a permitted shell watcher, the Agent starts it once, continues work or ends the turn normally, and reports
  the final result without polling or a new user message.
- Given a saved local Session, its background command writes stdout and stderr logs under the Project's stable
  Session ID, separate from the current transcript segment.
- Given five running tasks of any supported kind, a sixth start fails. A one-shot frees its slot when it fires; a
  recurring timer frees its slot on cancellation.
- Given a one-shot timer, the Agent gets one wake after the interval. Given a recurring timer with five intervals
  elapsed while the Agent is unavailable, the Agent gets one pending wake and the next eligible interval delivers a
  distinct wake. Status remains running and does not consume the pending wake.
- Given a queued wake, cancellation prevents delivery even if the host is preparing a generated turn. Other task
  results and queued user input remain available.
- Given a read-only background delegate, it finishes and reports after the parent turn ends.
- Given a task that finishes after the turn, the current specialist receives the result without a user message.
- Given a pending question or review, task output waits for a safe turn and leaves the notification destination as it
  was.
- Given running tasks, the first `task_completed` is rejected with the task list; the next one cancels them and is
  accepted.
- Given Stop, active tasks and their child processes end and late results are suppressed.

### Capability-organized product requirements (ID prefix: CORE-PRD)

<a id="capability-organized-product-requirements"></a>

**Scope and maturity:** Current bundled authoring guidance. Model compliance is not certified.

**Requirement: Write and maintain observable requirements in the user's PRDs.** Ideator, Planner, and Architect describe
capabilities in a project's PRDs through named observable requirements and representative acceptance scenarios. They
follow the user's existing document structure and label current, target, and deferred behavior. Each shared requirement
has one owner; Plans and Epics link to it and carry the verification and document updates that changed behavior needs.
Each project keeps its own document names and layout, and bounded fixes proceed without a new PRD.

PRDs hold user needs, outcomes, and scope; ADRs hold architectural decisions; Plans hold implementation; Work Records
hold delivery evidence. Scenarios guide verification; test coverage is established in Plans.

**Requirement: Give affected acceptance scenarios stable IDs and claim them in Plans.** Current bundled guidance:
when a Plan changes a PRD capability, Planner gives the affected scenarios IDs and claims them under `### Scenarios`
in the Verification Plan. Projects that do not use scenario IDs can omit them. When the project has no PRD, Planner
declares scenarios with a Plan prefix in the same subsection.

**Acceptance scenarios:**

- **CORE-PRD-1** Given a Plan that changes a PRD capability that uses scenario IDs, when Planner writes the Plan,
  then the affected scenarios have IDs and the Plan claims them under `### Scenarios`.
- **CORE-PRD-2** Given a project without PRDs, when Planner writes a Plan, then the Plan declares its own scenarios
  with a Plan prefix.
- Given a project with one PRD, Ideator writes an agreed feature as capability requirements and scenarios within that
  PRD's convention.
- Given a changed capability, Planner or Architect links its owner, keeps unaffected behavior, and includes
  verification and PRD updates in the implementation scope.
- Given an unimplemented proposal, the revised PRD labels it target.

### Usage measurement and export (ID prefix: CORE-USAGE)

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

**Requirement: Measure accepted validation work.** Core Usage reports completed Verification Command runs, CI and AI
repairs started, full and short AI reviews accepted, and each accepted round's new, still failing, and reopened blocking
findings. Reports sum the occurrences and recurrences across Plans in the selected period and show each Plan's totals
and rounds. Stable operation IDs prevent duplicates on retry or handoff. These measures are separate from broader
validation attempts and repair rounds. They exclude Code Review revisions, publication repairs, and rejected calls.
Journals and permitted exports contain no issue text, code, command output, log references, or prompts. A missing
observation is never rebuilt from Plan metadata. Reset and deletion do not clear recorded Usage history.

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

- **CORE-USAGE-9** Given native and host validation across two Plans, Core Usage reports each accepted operation
  once and preserves its round counts. The journal omits content and rejected verdicts add no rounds. Plan reset and
  deletion leave the observations available. With collection off, Plan counts still advance and Usage shows its gap
  without backfilling the missing observations.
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
most about two seconds. This is failure isolation, not a security sandbox.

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

**Requirement: Separate product planning and acceptance from technical planning and execution authorization.**
RunWield provides a directly selectable `product-planner` Agent (Router rules stay unchanged; Ideator may offer an
optional handoff) and a distinct read-only delegated role `product-feasibility-reviewer` whose authority ceiling is
enforced as `"read"` in Core even when write mode is requested. Feasibility findings distinguish `supported`,
`unavailable_today` (new work or a scope decision), `impossible` (a hard external constraint), and `uncertain`.

`@runwield/plan-lifecycle` owns `## Product Agreement` extraction, `productAgreementHash` (computed from normalized
agreed text and stably ordered active `PrototypeRevisionRef`s, distinct from `planRevision` and `approvalHash`),
product-history validation, and the shared `evaluateProductEligibility` guard. `@runwield/plan-store` stores one
optional, typed, versioned product-planning history (`productOrigin: true` and `product`) per product-origin Plan,
exposes `beginProductDraft`, `acceptProductRevision`, `readProductAcceptance`, `submitTechnicalPlan`,
`reopenProductReview`, and `productEligibility`, and writes digest-addressed acceptance snapshots to local Plan
attachments without copying raw review comments into the Plan or sharing payloads.

Accepting a product revision keeps `status: "draft"`. Submitting a technical Plan requires a matching accepted product
revision, valid structure, and the chosen destination Agent's (`planner` or `architect`) live trusted submission turn;
same-ID `change` → `epic` conversion runs only through `submitTechnicalPlan` (Architect only, exclusive `"catalog"`
lock, no parent or children). The shared eligibility guard blocks unsubmitted or reopened product Plans across
approval, deviation, multi-document review, manual advancement, preflight, execution start, resume, decomposition,
Connect coordination (checking every member before the first mutation), and Epic decomposition. Running work survives a
reopened product agreement unless product history is invalid. Prototypes stay local on the Plan across active life and
out of repository commits; cross-machine portability is an internal MVP limitation with no missing-capability UI notice.

**Acceptance scenario:** A `product-planner` draft captures a `## Product Agreement`, accepts with digest-addressed
evidence while staying `draft`, dispatches one turn to `planner` or `architect` on **Accept and continue** (or none on
**Accept and save for later**), converts `change` → `epic` on the same ID only through Architect's live trusted
submission turn, blocks unsubmitted/reopened execution across every gate, and lets already-running work survive
reopening.

**Deferred scope:** Uploading prototypes to the Plan share server, review and annotations by other people, and shared
prototype retention are deferred and excluded from this delivery. Existing Plan sharing remains unchanged.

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
- [Workspace continuity requirements](runwield-workspace-prd.md#tui-and-phone-continuity) and the archived
  [continuation readiness Plan](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/archived/workspace-session-continuation-readiness.md)

## Success Metrics

- Router produces the correct Routing Intent with proportionate exploration.
- Plans reach review quickly, with enough context for approval.
- Approved Plans complete validation and delivery with accurate, distinct outcomes.
- Recovery paths keep enough state to continue safely after failed execution, validation, or merge-back.
- QUICK_FIX runs stay bounded and validate mechanically.
- Users see the same Plan text, progress and available actions in Workspace and the CLI.

Each capability defines its acceptance scenarios, especially [Session continuity](#session-continuity). Outcome
measures complement those journeys.
