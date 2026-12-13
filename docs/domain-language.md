# RunWield Domain Language

RunWield is collaborative software planning with AI. Its product family combines a local plan-by-default coding harness,
plugins for external agent hosts, and a personal browser Workspace. This glossary defines the project language used by
agents, docs, plans, and code. Entries cover RunWield-specific concepts, named tools and surfaces, and familiar words
whose meaning here needs disambiguation. Ordinary software terms need no separate entry unless RunWield gives them a
more specific meaning.

## Language

### Product and Runtime

**RunWield**: The umbrella product and public brand for collaborative software planning with AI. Its product family
includes RunWield Core, RunWield Connect, and RunWield Workspace. _Avoid_: RunWield Core when referring only to the
umbrella, Wield AI

**RunWield Core**: The free local plan-by-default coding harness and runtime, operated through the `wld` CLI and its
local interfaces. Core owns local workflow truth and may execute Agent turns through Pi or another Execution Backend.
_Avoid_: `wld` as a product name, Native Mode, Managed Mode

**RunWield Workspace**: The personal browser environment included in Core for Projects, Sessions, Plans, review, and
knowledge search. _Avoid_: A separate subscription requirement, browser IDE

**External Agent Host**: A coding-agent product such as Claude Code, Codex, OpenCode, or Pi that owns the user
conversation and model access for an Attached Workflow. _Avoid_: Provider, Session Host, host harness

**RunWield Connect**: The public product name for RunWield's plugin ecosystem for External Agent Hosts, beginning with
first-party plugins. A Connect plugin lets users explicitly invoke RunWield workflows inside an External Agent Host
while that host retains the conversation and makes every model call. _Avoid_: Plugin mode, always-on RunWield, trial
mode

**Compatibility Matrix**: Core-owned, versioned qualified release families, adapter contracts, minimum versions, and
separate exact acceptance-run evidence for a Connect adapter. Stable hosts share coverage within a major; pre-1.0 hosts
share coverage within a minor. New families require qualification. Policy coverage does not claim an individual run.
Every evidence-carrying operation checks compatibility; nonblocking assessments stay internal and work continues quietly.
_Avoid_: support list, capability manifest

**Attached Mode**: The internal architecture underlying RunWield Connect, in which an External Agent Host makes every
model call and users invoke RunWield explicitly for individual user requests. Use RunWield Connect in customer-facing
product language. _Avoid_: Public product name, RunWield Execution Backend

**Attached Workflow**: The per-request RunWield workflow active inside an External Agent Host through RunWield Connect,
with RunWield governing durable workflow truth while the host performs agent reasoning and execution. _Avoid_: Attached
Mode, Managed Mode, RunWield Session

An Attached Workflow can continue through another compatible External Agent Host in the same local repository. The
originating host remains provenance; the current host supplies reasoning. Continuation preserves Core's saved Plan,
action, and execution directory without transferring host conversation history.

**Attached Workflow Coordinator**: The Core runtime that advances Attached Workflows through short `wld attached`
operations. It is a sibling of `SessionRuntime`: it loads the Attached Workflow Record, checks it, makes at most one
change, saves, and exits. It never creates a Session, calls a model, or stores a host transcript. _Avoid_: Attached
adapter, attached Session, host bridge

**Attached Workflow Record**: The durable file that holds one Attached Workflow's state, revision, pending host action,
accepted operation results, and binding evidence. It lives under `~/.wld/attached/`, keyed by the primary checkout root.
It references its Plan but does not own it. The same Plan can be opened and run with `wld`. _Avoid_: Attached Session,
host transcript, controller record

**Attached Review Round**: The durable pending-review identity on an Attached Workflow Record: round, action ID, actual
reviewed Plan revision, and waiting reason. It keeps a browser decision and its outcome recoverable across process loss.
Core Plan review remains the authority for approval, Feedback, and readiness. _Avoid_: review promise, session-scoped
review

**Attached Execution Handoff**: The durable handoff of a Core-prepared execution directory, Plan path, issued action,
and current implementer role instructions to an External Agent Host worker. The Attached Workflow Record references
RunWield's registry and baseline evidence; it does not own a second worktree lifecycle. The host worker returns a bullet
report to the coordinating conversation, which submits Core's `task_completed` contract. With remembered non-Git
consent, the directory is the current checkout rather than a worktree. _Avoid_: worker session, host worktree

**Attached Role Instructions**: The effective layered Agent instructions Core returns either for a pending workflow
action through `get_instructions` or for explicit stateless Ideator/Guide entry through `get_role_instructions`. Each
response resolves current project, home, and bundled definitions, shared practices, and applicable Skills. Conversation
instructions use `runwield.attached.conversation/1` without a workflow; the host owns replies and resume. A Router
`role_handoff` closes only its routing record, not the discussion or delivery. Instructions are not saved in the
Attached Workflow Record; handoff receipts also omit conversation dispatch settings. _Avoid_: generated Skill, role contract copy, conversation store

**Headless Mode**: The non-interactive RunWield execution surface that emits machine-readable Agent Session events for
external hosts. _Avoid_: TUI mode, batch wrapper, remote UI

**Agent Client Protocol (ACP)**: The editor-oriented JSON-RPC protocol RunWield implements for IDEs and external hosts.
_Avoid_: Agent Control Protocol, Agent Communication Protocol

**Terminal Auth**: An ACP Client-launched setup process that opens `wld login` in a terminal so the user can configure
model-provider credentials and choose a default model before the Client reconnects to `wld acp`. Credentials stay in
`~/.wld/auth.json`; Terminal Auth is not Agent Auth, does not use ACP `authenticate`, and does not move the coding
Session into the terminal. _Avoid_: Slash Login, ACP token exchange, provider login session

**Session Host**: The non-TUI runtime boundary that owns one or more live RunWield Sessions and exposes them to external
clients. _Avoid_: TUI backend, daemon, adapter

**Session**: A durable user-facing conversation and workflow thread within one Project. A Session has its own history
and Session Name, persists across Agent handoffs, contains one or more ordered Session Transcript Segments, and may
contain multiple Agent Sessions. RunWield catalogs every local Session automatically; Workspace Project registration is
a separate access decision. _Avoid_: Managed Session, unmanaged Session, Agent Session, HostedSession, Task, Work Item

**Archived Session**: A Session with durable, reversible archive state in its file-authoritative Session Manifest.
Ordinary Session history and TUI resume omit it, but its stable ID, Session Transcript Segments, Plan Associations, and
workflow remain intact. Associated Plans retain its link and archived status. Workspace Project settings > Archived
Sessions offers Unarchive; opening a direct link or continuing work does not silently unarchive it. ACP `session/delete`
archives; `session/close` only releases live resources. _Avoid_: Deleted transcript, completed Plan, closed workflow,
closed ACP Session

**Session Transcript**: The private raw message and event history of one Session. Its owner may resume or search it, but
it is not shared project knowledge or a source for cross-Session Agent retrieval. Pi persists completed tool calls and
interaction results as committed transcript history; a live unanswered interaction is not committed history until its
result is written. _Avoid_: Work Record, planning memory, shared conversation

**Usage observation**: A content-free measurement that RunWield Core observes while `workflowMetrics` is enabled. It
records workflow activity, model tokens, measured or estimated costs, timing, or tool/context coverage, not user
conversation content or a provider invoice. It belongs to one primary Project history and collection epoch. It may link
to a Session and, when observed, a Plan; it does not replace Session Transcript or Plan Association authority. Missing
measurements are unavailable, not zero. See
[Core usage measurement and export](prd/runwield-core-prd.md#usage-measurement-and-export). _Avoid_: Transcript, billing
charge, invoice, complete activity history

**Metrics exporter**: An optional, destination-specific package entry point that receives approved Core observations.
Core owns its host-global approval and binds it to its installed identity: exporter ID, configured user-scope source,
real installed path, and version. Core dispatches one immutable, content-free observation under a separate Export grant.
The package handles transport, not permission, retries, or journal access. It is not loaded as a Session extension.
_Avoid_: model Provider, Pi Agent extension, RunWield Connect plugin

**Export grant**: Saved host-global permission to send future eligible observations to one approved exporter identity,
endpoint, and external project from an explicit Project allowlist. Each Project has its own journal start position.
Credentials are separate. A new endpoint or re-enablement starts new consent; it does not sweep earlier history. See
[Core export consent](prd/runwield-core-prd.md#export-consent). _Avoid_: collection opt-in, exporter package approval

<a id="delivery-accepted"></a>

**Delivery accepted**: The exporter reports acceptance of an observation. Read-back has not proved its remote presence.
_Avoid_: confirmed publication, Plan Status

<a id="delivery-confirmed"></a>

**Delivery confirmed**: Exporter read-back proves that the remote observation is present. This does not confirm workflow
publication. _Avoid_: published Plan, workflow success

<a id="delivery-rejected"></a>

**Delivery rejected**: The destination did not accept an observation. A permanent rejection stays rejected; a correction
rejection becomes pending only after credentials change. _Avoid_: failed Plan, abandoned workflow

**Delivery unconfirmed**: An exporter delivery state where acceptance is unknown. Core never resends it automatically.
Read-back can change it to [Delivery confirmed](#delivery-confirmed). It differs from
[Delivery accepted](#delivery-accepted) and [Delivery rejected](#delivery-rejected). It is not a Plan Status or a
workflow failure. _Avoid_: retryable send, failed workflow

**Active day**: A reporting-zone calendar day with accepted human input or an explicit user-started continuation,
recorded through user-initiated execution or command provenance. An open window, automatic repair, or background result
is not user activity. Usage can complete on a day that is not active. _Avoid_: Login day, model activity day, open tab

**Usage gap**: A reporting interval without complete measurement coverage. Disabled, legacy, unavailable, incomplete,
and not-yet-collected evidence are distinct gap reasons. A gap breaks the usage trend; it is not a measured zero. A
known zero requires an enabled interval bounded by recorded evidence. _Avoid_: Zero usage, disabled duration, failed
workflow

**Collection epoch**: The local identity for a collection interval. Normal recording controls commit a host-level
boundary with the setting; Projects with an explicit boolean recording override keep their epoch. An empty Project
setting inherits global enablement and its boundaries. Direct settings-file edits are
observed lazily by Core. An observed disabled transition can be retained as control evidence, but is not a Usage
observation. Unobserved intervals contain no recorded measurements and do not prove disabled durations. Collection
epochs are not Session lifetimes or Plan statuses. _Avoid_: Disabled duration, Session epoch

**History epoch**: The identity of one local primary Project measurement history. Usage observations and collection
control records link to it; Session and Plan links remain separate. It does not authorize replay or reconstruction from
Session Transcripts. _Avoid_: Session history, Plan revision, billing period
**Session Export**: A file copy of one Session's complete committed Session Transcript across all Session Transcript
Segments, with Session Manifest facts. `/export` writes HTML or JSON; `/share` uploads both to a secret GitHub Gist. It is
not a Shared Session Snapshot. _Avoid_: Pi export, segment export

**Execution Backend**: The model-selected runtime that executes one RunWield Agent turn, such as Pi AgentSession, Claude
CLI, or Antigravity CLI. It is distinct from a model provider and from an Agent Session object. Changing Execution
Backend does not transfer Session Transcript, Workflow Tool Event, Plan Lifecycle, or replay authority away from
RunWield.

**Session Transcript Segment**: An ordered durable portion of a Session Transcript that supplies one isolated
model-history context while remaining part of the Session's continuous user-visible history. _Avoid_: Sub-session, new
Session, Agent Session, JSONL file

**Session Transcript Segment Rollover**: The locked mutation that seals the current Session Transcript Segment, creates
its successor, moves the activation segment pointer, and publishes the successor's committed generation indivisibly. No
Aggregate Transcript Projection should observe a successor segment that no committed generation names. _Avoid_: Segment
switch, transcript swap, context reset

**Orphan Rollover Candidate**: A successor transcript file that carries Session Transcript Segment lineage but is not in
the committed Session manifest because the process stopped before rollover committed. It is invisible to readers and
discardable only while it contains no entries beyond its header, lineage marker, and continuation marker. _Avoid_:
Partial segment, dangling Session, recovery segment

**Session Writer Lock**: The exclusive operating-system file lock that permits one RunWield process to mutate a Session.
Core releases it when the active managed operation settles; the operating system also releases it on process exit. An
idle open TUI or browser does not retain it merely by remaining open. _Avoid_: Session lease, heartbeat takeover,
database lock

**Session Control**: The right of one attached client to submit user messages or answer process-local pending
interactions for a live Session; observation does not require control. Session Control is not mutation authority without
the Session Writer Lock. _Avoid_: Plan ownership, Session ownership, Agent ownership

**Session Manifest**: The atomic JSON record beside a Session's Pi transcripts that stores stable identity, ordered
segments, committed generation evidence, current writer state, and reversible archive state. Transcript-adjacent
recovery descriptors and Pi lineage can rebuild it without a Workspace database. It may carry projections of committed
transcript evidence, but the transcript remains the authority. _Avoid_: Session database, Workspace catalog authority

**Plan Association**: Append-only Session evidence that records that one Session worked on one Plan for one Association
Purpose. It uses the Plan's durable `planId`, the Plan name at the time of recording, and the current Session Transcript
Segment. RunWield writes it under the Session Writer Lock, and a Session generation commits it. The Session manifest
carries a read cache of committed Plan Associations, but the transcript entry is the authority. A Plan can have Plan
Associations in more than one Session, and a Session can have Plan Associations for more than one Plan. _Avoid_: Plan
owner Session, Session owner, planName link

**Association Purpose**: The reason a Plan Association was recorded: `planning`, `review`, `execution`, or `recovery`.
Only `planning` and `review` on an idle planning segment can make a Session a safe planning resume candidate. _Avoid_:
Plan status, Session status, ownership reason

**Session Name**: The persisted short human label for a Session, initially derived from Router Triage for fresh user
requests. It is distinct from the terminal window or tab title. _Avoid_: Tab title, conversation name

**Remote SSH connection**: Connected-only Core execution started with `wld remote` in an existing directory on a remote
Linux host. It prepares a matching runtime and personal mount, runs the normal TUI, Agents, project tools, and delivery
workflows remotely, and uses laptop models, Memory, and authoritative Session saves. The first submitted message creates
history, not connection alone. Personal MCP servers run on the laptop; project servers run remotely. Roots and paths are
not rewritten. Connection cleanup stops owned descendants, including detached processes and adopted orphans, within
[Core’s cleanup limits](prd/runwield-core-prd.md#remote-connection), without replaying uncertain effects.
`wld remote sessions` reads laptop history offline without a composer or writer lock. Connected `/resume` continues only
this target’s Sessions; local TUI, ACP, Workspace, and `/load-plan` lists hide them. macOS Ctrl+V reads current laptop
clipboard image bytes; saved attachment references survive reconnect. Reviews use one laptop-loopback forward in the
main SSH connection to the private remote `review.sock`; project assets stay remote. Plan and Code Review retain their
URL through conversation, revision, and approval. Built-in Guided Review runs in memory with remote files and the laptop
model; an explicit custom guide command remains a remote subprocess.

The qualified live matrix is macOS arm64 laptop → Fedora Server x64 (`sct`), Pi `openai-codex/gpt-5.6-luna`. Linux ARM64
remote runtimes use the synthetic-provider release gate. Other glibc distributions are untested; Windows laptops and CLI
backends are unsupported. This is a tested matrix, not proof of universal recovery maturity. See
[Core Remote connection](prd/runwield-core-prd.md#remote-connection). _Avoid_: Personal Workspace, unattended worker,
remote Session type

**Remote project locator**: The laptop history relationship between a Project and an exact remote host identity plus
canonical remote project root. Host identity uses the effective OpenSSH hostname, user, port, and verified host key
fingerprint; the SSH alias is only a display label. A certificate connection without a reported stable fingerprint uses
`null`, with exact hostname, user, and port matching. With the same root and user, a matching non-null key but changed
address, or a matching address but changed key, asks once whether it is the same server. Yes uses the saved project's
identity; No keeps a separate target. Both answers are retained. An unconfirmed identity difference never reuses history.
Two `null` fingerprints do not prove a shared key. The root is remote `primaryRoot`, or `gitRoot`, or `cwd` when the
preceding value is absent. A worktree shares its primary checkout's project identity while the Session keeps execution
cwd separately. Laptop paths and temporary mount paths are not remote project identity. A confirmed host also uses the
saved project's Memory key; local-project Memory sharing remains a separate choice. _Avoid_: SSH alias identity, mount
root, local checkout path

**Remote Memory key**: The normalized resolved SSH hostname, user, port, and canonical remote primary project root. It
excludes the host key and temporary mount paths. A confirmed host uses the saved project's key. A worktree uses its
primary root. _Avoid_: Session identity, SSH alias

**Remote Memory binding**: A saved laptop choice that maps a Remote Memory key to one Mnemoteca collection. The normal
collection is `<folder>@<hostname>-<hash>`. An exact folder-name match to a saved local Session project asks whether it
is the same project. Yes shares that local collection; No keeps the normal remote collection. Both answers are retained.
Sharing a collection shares memories, never Sessions. _Avoid_: Project relink, Session merge

**Remote personal mount**: A connection-owned SSHFS view of the laptop’s full `~/.wld` at a fresh private remote path.
Personal file edits through it change laptop files directly, not a copied resource tree. The remote project’s `.wld`
stays on the server. The path is private for normal use, but standard SFTP permits broad laptop-account access by the
trusted remote host; this is not a sandbox and does not grant Session writer authority. Supported extra mounts are the
agents root and installed package roots, not arbitrary personal roots. The
[Core qualified matrix](prd/runwield-core-prd.md#remote-connection) bounds support; this term is not a proof record.
_Avoid_: Resource sync, copied profile, confined mount

**Project Runtime State**: Machine-owned RunWield state owned by a Project, repository, or checkout. Ordinary local
and manual SSH execution stores it under the executing account's `~/.wld/projects/<projectId>/`. Explicit
managed-remote execution stores Git-effect runtime in the remote account home and personal controllers, secrets and
record state with the initiating laptop owner. User settings,
Agents, Skills, and prompts are configuration, not runtime. Remote discovery alone creates no runtime state.
_Avoid_: project settings, project config, all of `.wld/`

**Project Runtime Entry**: Action-owned admission before Project Runtime State mutation locks or writes. It can adopt
eligible legacy state, recover returning input, verify primary/selected checkout ownership, or refuse with a retryable
reason and safe paths. Each action rechecks authority independently of earlier reads. It is not Session activation,
path resolution, Workspace registration, or passive inspection. _Avoid_: startup, activation, registration, path getter,
read access

**Project Runtime Inspection**: Checked passive access to existing local runtime authority. It distinguishes fresh,
ready, pending, and blocked evidence without writes, writer-lock probes, migration, or recovery. A fresh Project needs
no runtime storage; adopted authority stays readable when legacy recovery input returns. Inspection reuse ends with
its bounded operation and never satisfies Project Runtime Entry. _Avoid_: entry, adoption, initialization, lock test

**Project Internal Root**: The shared layout's home directory for repository-owned legacy runtime, migration receipts,
and recovery. Ordinary execution leaves no `.wld/internal/` in a checkout. Resolving this path does not establish
admission or completed migration. Managed-remote version admission retains its separate layout.
_Avoid_: `.wld`, runtime directory when the resource owner matters

**Primary-Checkout Runtime State**: Runtime logically shared by linked checkouts of one repository. Its home paths
include legacy controllers, the registry and lock, staging, delivery evidence, and relocated fallback worktrees.
Project secrets and indexes belong to the personal Project owner. Explicitly linked clones retain separate registries
and attempts. Normal external execution worktrees keep their paths; unavailable home access never creates a fallback.
_Avoid_: global runtime state, selected-checkout locks

**Selected-Checkout Runtime State**: Project Runtime State owned by the selected checkout. It includes Plan locks, the
Plan catalog lock, transition journals, and Work Record supersession locks. _Avoid_: primary runtime state, shared
registry state

### Triage & Classification

**Triage**: Structured classification of a user request by workflow type and complexity, usually performed by the
Router.

**Triage Report**: The structured output of Triage containing routing intent, complexity, summary, and an optional
auto-generated Session Name. _Avoid_: Triage result, classification result

**Workflow Tool Event**: A RunWield-owned, typed, consume-once event published only after an accepted workflow Custom
Tool call. It carries the tool-call ID, owner, turn, workflow attempt or validation generation, semantic payload, and
accepted time. Workflow owners claim it once and settle it after a safe lifecycle or validation checkpoint. A Session
Transcript can show the same tool result for users, but it cannot route, approve, validate, or complete workflow state.

**Diagnostic Triage**: Read-only Triage for user-reported broken behavior that gathers enough evidence to estimate
likely blast radius without reproducing, instrumenting, or fixing the issue. _Avoid_: Diagnosis, debugging,
mini-debugger

**Routing Intent**: The Triage field selecting the workflow and Agent: `INQUIRY`, `IDEATION`, `OPERATION`, `QUICK_FIX`,
`PLANNED_CHANGE`, or `PROJECT`. _Avoid_: Classification, route type, request kind, category

**INQUIRY**: The fallback Routing Intent for non-materializing understanding work such as questions about repository
state, architecture, Plans, history, trade-offs, or casual discussion. _Avoid_: Question, investigation, research task

**IDEATION**: A Routing Intent for non-materializing product exploration where the user wants Socratic interviewing,
assumption stress-testing, current research, or PRD synthesis. _Avoid_: Inquiry, general help, planning workflow

**OPERATION**: A Routing Intent for direct repository or environment operations that do not require code implementation.
_Avoid_: QUICK_FIX, feature, coding task

**QUICK_FIX**: A Routing Intent for a bounded code implementation with no planning phase and no Plan file. _Avoid_:
Operational, hotfix, patch, feature

**PLANNED_CHANGE**: The Routing Intent and executable Plan Classification for material code work requiring a reviewed
Plan, independent of Work Kind. _Avoid_: FEATURE when referring to workflow, planned feature

**Work Kind**: The Plan front matter field describing requested work as `BUG_FIX`, `FEATURE`, `REFACTOR`, `MAINTENANCE`,
or `DOCUMENTATION`, independently from Plan Classification. `BUG_FIX` means restoring intended behavior; `FEATURE` means
adding or enhancing functionality. Neither determines whether work needs a Plan. _Avoid_: Routing Intent, Plan
Classification

**DOCUMENTATION Work Kind**: A Work Kind for planned executable work whose primary outcome is documentation creation or
substantial documentation updates. Use only after `PLANNED_CHANGE` routing has been selected; documentation questions
remain `INQUIRY`, direct repository/doc operations remain `OPERATION`, and bounded typo-level documentation edits can
remain `QUICK_FIX`. _Avoid_: INQUIRY, OPERATION, QUICK_FIX, Routing Intent

**Legacy FEATURE Classification**: A value in older Plan files that the Plan store reads as `PLANNED_CHANGE`. The
Plan's Work Kind, when present, describes the requested change. _Avoid_: Enhancement, new feature

**PROJECT**: The Routing Intent for architectural planning, and the non-executable container Plan Classification.
`type: epic` (the default when absent) uses Architect and Slicer; `type: sequence` contains complete Planner-authored
child Plans reviewed together. _Avoid_: Initiative, refactor, task DAG

**Complexity**: A `LOW`, `MEDIUM`, or `HIGH` rating assigned during Triage. _Avoid_: Difficulty, effort, severity

**Affected Paths**: The ordered set of files a Plan's front matter lists as expected to change for that Plan.

**Vertical Slice**: A narrow, end-to-end trace through the codebase from entry point to boundary for one request.
_Avoid_: Cross-section, code path

### External Work Sources

**External Work Source**: A non-RunWield system that owns demand management for requested work. _Avoid_: RunWield
tracker, Plan store, execution system

**Ticket**: A demand-management item in an External Work Source that may relate to zero or more Plans without
participating in Plan Lifecycle. _Avoid_: Plan, user request, Task

**Ticket Reference**: A structured relation on a Plan or Work Record whose required URL links to a related Ticket
without synchronizing content, state, or lifecycle. _Avoid_: Ticket copy, status mapping, external Plan

### Forge Delivery

**Forge**: A repository collaboration system such as GitHub or GitLab that governs branch publication, code review,
repository policy, and remote merge outcomes. _Avoid_: External Work Source, Ticket system, RunWield lifecycle owner

**Forge Change Request**: A provider-owned proposal to merge a published branch into a target branch, called a pull
request by GitHub and a merge request by GitLab. _Avoid_: FEATURE, Plan, Ticket, change request

**Repository Participation Declaration**: An upstream-authored, version-controlled policy that explicitly permits
contributed RunWield artifacts. _Avoid_: RunWield installation detection, inferred consent, contributor preference

**Release Candidate**: A prerelease build for one product version, identified by an `-rc.N` release tag and used to
validate that version before Stable publication. It is not a Publication Candidate from Planned Change delivery.
_Avoid_: Publication Candidate, Stable release

**Release Branch**: The version-specific Git branch used to stabilize a new RunWield release series after RC1. Later
Release Candidates use its pushed tip so unrelated work on `main` does not enter the series. Review limits it to release
fixes, and fixes are explicitly forward-ported to `main`. _Avoid_: Feature branch, Stable channel, Publication Candidate

**Publication Candidate**: The exact locally validated revision RunWield intends to publish through a Forge Change
Request. _Avoid_: Release Candidate, Execution worktree, unvalidated branch, implementation draft

**Change Request Finalization**: The post-merge RunWield action that proves Forge delivery and records terminal Plan and
Work Record evidence in the canonical repository. _Avoid_: Forge merge, contributor synchronization, local-only status

**Direct Delivery**: The default delivery mode that assembles validated commits with the latest target branch outside
the user's checkout, publishes the exact result to that target, and verifies it without a Forge Change Request. _Avoid_:
Local review, unreviewed delivery

**Change Request Delivery**: An explicitly selected delivery mode that verifies the canonical Plan only after a proven
Forge merge of the validated Publication Candidate. _Avoid_: PR mode, remote merge-back, Direct Delivery

**Dual Review**: A Change Request Delivery policy that requires both RunWield Code Review and review on the Forge Change
Request. _Avoid_: Semantic Review, duplicate review

### Plans & Review

**Tutorial**: Optional TUI guidance around one small real Planned Change. It explains normal Plan Review, approved
execution, Workflow Validation, and delivery as their real events occur. It is not Init, a separate Plan lifecycle, a
sample project, or a substitute for validation. _Avoid_: Onboarding workflow, training Plan, Workspace tutorial

**Plan**: The single live package in the admitted personal Project store. Editable Markdown context, validation,
and optional evidence sit beside Core-owned Plan Metadata. Imported Plans use this package even during an original
execution attempt. Managed SSH uses the initiating owner's store. _Avoid_: Blueprint, spec, design doc

**Plan Store**: The personal Project storage owner and its checked operations for live Plan documents and metadata.
All surfaces use the same admitted package. The store does not search checkout files or Git history for live content.
_Avoid_: Checkout Plan tree, Workspace Plan database

**Frozen Plan Input**: Immutable documents and metadata captured for a review, execution, publication, or recording
action. Later edits do not change the input. Import provenance records the selected originals separately. Neither
supplies live Plan prose. _Avoid_: Current Plan, backup copy

**Plan Delivery Copy**: Optional repository Markdown written from the frozen delivery input. It is a one-way output.
It supplies neither the live Plan nor proof of publication on its own. _Avoid_: Canonical Plan, checkout fallback

**Plan Execution Evidence**: The recorded owner, repository, attempt, checkout, branch, base, controller checkpoint,
and applicable publication proof. A deliberate action verifies the evidence before continuing the attempt. Missing
evidence blocks the action without changing the saved Plan's document source. _Avoid_: Plan authority, readable Plan

**Plan Metadata**: Core-owned identity, definition, relationships and workflow facts in `plan.wld.json`. Agent prose
cannot assign lifecycle state or identity. _Avoid_: editable front matter, agent-authored controller state

**External Plan Adoption**: Explicit file/folder import into the personal Plan store, including loading an external
Markdown path. It uses the selected bytes and preserves provenance and applicable identity and continuation evidence. Name lookup and passive browsing
never adopt documents. Runtime-layout adoption is separate. _Avoid_: automatic discovery, indexing, pending read

**Plan Read Availability**: Read-result metadata (`ready` or `pending`) carried separately from Plan Front Matter.
Pending means required workflow authority or preparation is unavailable, not that the Plan has changed lifecycle state,
failed, or been adopted. Safe local documents can remain browseable by name; pending facts cannot authorize actions or
stand in for current search evidence. _Avoid_: pending Plan status, migration complete, adoption status, approval

**Work Record**: A small canonical personal-Project Markdown retrospective planning-memory artifact that distills what completed planned
work actually produced. It holds only facts that stay true after later changes: the delivered outcome, recorded Plan
Deviations, out-of-scope facts, and durable lessons. _Avoid_: Review log, chat transcript, implementation diary, duplicate
Plan, known issues list, validation receipt

**Draft Work Record**: An external, manual, or imported Work Record awaiting human review before default search and
Agent retrieval. _Avoid_: Approved record, generated internal record, memory

**Pending Verification Work Record**: An internal Work Record generated before a terminal Plan outcome and excluded from
default search or Agent retrieval until then. _Avoid_: Draft Work Record, approved record, review guide

**Superseded Work Record**: A Work Record whose planning guidance has been replaced by a confirmed successor Work
Record. The successor must exist, and the supersession relation must be confirmed. A pending Supersession Proposal does
not make the earlier record superseded. _Avoid_: Archived record, deleted record, draft record

**Supersession Proposal**: A Recorder-proposed relation in a successor Work Record's `supersessionProposal` front matter
that requires a separate user decision for each proposed predecessor. While pending, it has no effect on default search
or Agent retrieval. _Avoid_: Superseded Work Record, automatic replacement, confirmed supersession

**Archived Work Record**: A Work Record hidden from default human search and Agent retrieval while remaining available
by explicit request. _Avoid_: Superseded record, deleted record, draft record

**External Work Record**: A Work Record imported or manually created for work performed outside RunWield or recovered
after the original Plan was lost. _Avoid_: Draft record, ad hoc note, memory

**Work Record Provenance**: Source evidence for a Work Record, including source Plans when available and stable
file-level code evidence when constructed from existing code. _Avoid_: Line references, raw diff log, chat evidence

**Plan Classification**: The Plan front matter workflow shape, limited to `PLANNED_CHANGE` and `PROJECT`. _Avoid_:
Routing intent, request type, work kind

**Plan Status**: The lifecycle state of a Plan: `draft`, `approved`, `ready_for_decomposition`,
`ready_for_work`, `in_progress`, `failed`, `implemented`, `reviewed`, `verified`, `user_verified`,
`closed_without_verification`, or `on_hold`.
_Avoid_: Phase, stage, read availability

**Plan History**: The frozen Markdown versions of a Plan kept at approval, delivery, closure and archive. Versions
belong to the stable Plan ID. Restoring one writes its documents as a new edit while preserving current identity and
workflow evidence. Private attempt inputs remain independently retained. _Avoid_: backups, Plan revisions

**Plan Lifecycle**: The state machine that decides how Plan Events change Plan Status and recovery metadata; see
`docs/plan-lifecycle.md`. _Avoid_: Status helper, plan status logic

**Plan Event**: A recorded workflow fact that the Plan Lifecycle uses to transition a Plan. _Avoid_: Next step, status
update

**Plan Action Evidence Check**: The action-time reload of selected Plan status, Plan revision, and worktree registry
evidence after required action-owned preparation and before a consequential Plan action runs under the Session Writer
Lock. Earlier passive inspection and pending projections do not authorize the action. For a targeted Epic child, the
selected Plan can be in a planning worktree before execution starts. _Avoid_: Plan ownership, durable Plan lock,
separate ownership record, cached read approval

**Approved Plan**: A Plan whose Review Loop ended in user approval but whose pre-execution preparation may still be
unfinished. _Avoid_: Ready plan, executable plan

**Approve & Run**: A Plan review outcome that both approves the Plan and explicitly authorizes the current Session to
continue through readiness, execution, and Workflow Validation. _Avoid_: Approve, auto-run

**Approve for Later**: A Plan review outcome that approves and prepares the Plan as Ready For Work without authorizing
immediate execution. _Avoid_: Save draft, approve and run

**Ready For Work**: The Plan Status meaning execution prerequisites are satisfied; PLANNED_CHANGE Plans are executable,
while Epics expose their finalized child Plans but remain non-executable. _Avoid_: Approved, runnable

**Readiness Gate**: The classification-aware lifecycle step after approval that promotes PLANNED_CHANGE Plans to Ready
For Work and PROJECT Epics to Ready For Decomposition. _Avoid_: Slicer phase, execution check

**Failed Plan**: A Plan that reached Ready For Work but could not complete execution successfully, with a durable
failure explanation. _Avoid_: Rejected plan, invalid plan

**In-Progress Plan**: A Plan whose execution has started and whose worktree may contain partial implementation work. A
planning worktree for an Epic child does not make the Plan In Progress. _Avoid_: Running plan, active plan

**On-Hold Plan**: A deferred non-verified Plan that preserves its prior Plan Status and staleness baseline for a future
Resume Check. _Avoid_: Archived plan, canceled plan, completed plan

**Archived Plan**: A Plan retained by its personal owner after it leaves the active catalog. Its documents and milestone
history remain available until the user restores it or confirms eligible pruning.

**Plan Archive Retention**: Project settings that keep recent archived Plan families. A family needs Work Record
coverage before it can be pruned. Unfinished publication and recording protect required evidence.

**Archive Prune**: The confirmed removal of eligible archived Plan families and their milestone history from the personal
store. Recorded repository copies can be removed from the bound working tree for the user to commit.

**Work Record Retention**: Independent Project settings that keep the newest Work Records and those inside the recent
window. Records covering retained archived Plans or needed for unfinished recording or publication remain available.

**Resume Check**: The pre-resume inspection for an On-Hold Plan that checks staleness and worktree risk before restoring
the held Plan Status. _Avoid_: Workflow Validation, plan validation, verify-and-resume

**Plan Recovery**: Choosing how to continue an In-Progress Plan or Failed Plan from the current worktree state. _Avoid_:
Resume, restart

**Implemented Plan**: A Plan whose execution work finished and is ready for the Mechanical Validation phase of Workflow
Validation; CI or review repairs return here for fresh CI. _Avoid_: Completed plan, done plan

**CI-Validated Plan**: A Plan at `validated_ci`, meaning Mechanical Validation passed and the next validation call
resumes at Semantic Review. _Avoid_: Verified plan, implemented plan

**Reviewer-Validated Plan**: A Plan at `validated_reviewer`, meaning Semantic Review passed and the next validation call
handles Code Review and publication. _Avoid_: Verified plan, code-review status

**Verified Plan**: A Plan whose execution and Workflow Validation both finished successfully. _Avoid_: Completed plan,
done plan

**Closed Without Verification Plan**: A terminal Plan accepted without successful RunWield Workflow Validation. _Avoid_:
Verified plan, archived plan, on-hold plan

**Review Loop**: The conversation where the owner and a planning Agent discuss a Plan until the owner approves it.
Revisions happen only when the Plan must change. _Avoid_: Feedback loop, approval cycle

**Semantic Review**: The internal state-machine term for the automated Reviewer check during Workflow Validation. It
compares the approved Plan with the full proposed branch patch from the recorded target/execution common ancestor to the
current execution-worktree files. TUI and Workspace progress copy calls this **AI review**. **Run AI Review** in
Standalone Code Review is not Semantic Review. _Avoid_: Code Review, Forge
review, automated tests

**Standalone Code Review**: Code Review of a PR, branch, or uncommitted changes without a Plan or Plan lifecycle.
Started with `wld review`. Run AI Review runs the bundled `review` skill and adds its findings as annotations.
The gate **Code Review** still means the Plan validation gate.

**Review Worktree**: A worktree created on demand for Standalone Code Review, outside the Plan worktree registry.
RunWield preserves it when it holds uncommitted or unpushed work. An existing branch checkout can be reused but is not
owned or removed by Standalone Code Review.

**Code Review**: The optional RunWield gate where a person reviews the same full proposed branch patch used by Semantic
Review before delivery. Reload recomputes it from the recorded target, execution HEAD, and current worktree files. The
user approves the diff or discusses it with Engineer. For Git execution, a conversation turn records “Changes
requested” only when the reviewed patch changes; a reply leaves the decision, Delivery Evidence, Plan Status, and CI
results unchanged. Non-Git in-place turns and non-conversation feedback always use repair. Internal compatibility
identifiers can still use `humanReview` or `human_review`, but user-facing copy calls this **code review**. _Avoid_: Human Review, Semantic Review, Forge review,
Plan Review Loop

**Review Issue Ledger**: The temporary per-attempt record of requirement coverage, Review Issues, repair claims, and
Reviewer re-verification. _Avoid_: Review log, durable Plan history, Work Record

**Review Issue**: A blocking Semantic Review finding that shows the proposed implementation fails an unambiguous
approved Plan requirement. It must be repaired, or resolved by a user-confirmed Plan Deviation that replaces the
requirement, before approval. If later evidence proves the finding was attributed to unchanged target context,
independent review can confirm it as already satisfied without a file edit; its identity remains stable. _Avoid_: Review
Advisory, style note, suggestion

**Review Advisory**: A non-blocking Semantic Review finding that explains an ambiguity in the approved Plan without
preventing implementation approval. _Avoid_: Review Issue, warning, waived defect

**Review Override**: A proposed one-delivery user decision to accept a specific Review Issue without changing the Plan
requirement. It is not a Plan Deviation and does not become future Plan authority. _Avoid_: Plan Deviation, Review
Advisory, permanent waiver

**PRD**: An independent durable product-requirements artifact that may inform multiple Plans and Agent Sessions without
participating in Plan Lifecycle. _Avoid_: Plan, Work Item, chat transcript

**Plannotator**: The browser-based artifact review UI where users approve, return feedback, or annotate Plans, Work
Records, and code-review diffs. _Avoid_: Plan-only review UI, approval screen

**Guided Review**: A Plannotator explanation of a PR or local diff presented in conceptual order with supporting prose
and visual aids. _Avoid_: Guide, review summary, file-order review

**Guided Review Policy**: The validation-time setting that decides whether RunWield never, conditionally, or always
generates a Guided Review for a human code review. _Avoid_: Diff size setting, guide preference

**Guided Review Widget**: A sandboxed interactive visual aid used when prose, diagrams, and live diffs cannot adequately
explain a Guided Review. _Avoid_: Default review block, arbitrary app extension, generated production UI

**Plan Board**: The browser surface for inspecting saved Plans and opening Core review, edit, and workflow actions.
It reads the admitted personal Plan Store. _Avoid_: Remote plan database, hosted board, task board

**Workspace**: The browser environment for RunWield Sessions, workflows, and durable artifacts across registered
Projects. Workspace uses Core's personal store for Plans and Work Records and reads repository artifacts from their
own files. _Avoid_: Project root, browser IDE, database-only knowledge base, replacement for Plans

**Project**: A repository or directory used as a boundary for Sessions, artifacts, code, and workflows. Core admits
Projects independently of optional Workspace registration. Distinct from the uppercase `PROJECT` Routing Intent.
_Avoid_: Workspace, workspace root, project space

**Project Identity**: An opaque Core Project ID, stable across folder moves and linked worktrees. A matching clone
shares it only after an explicit linking choice. Git's common configuration or a non-Git marker supplies local identity;
paths and remote URLs do not. Workspace registration IDs are separate identifiers associated with existing Core identity.
Verified personal locator bindings connect legacy Session IDs and Attached Workflow directories to this identity across
moves and accepted clone links. They do not own transcript generations, workflow revisions, or execution attempts.
Physical bundles and native locks retain their paths; Plan/runtime relocation remains separate.

**Repository binding**: One local repository instance associated with a Project ID. Linked worktrees share a repository
binding; explicitly linked clones share Project identity while keeping separate repository bindings.

**Checkout binding**: One execution checkout within a repository binding, distinct from its current cwd. Each linked
worktree has its own binding. A non-Git folder preserves both bindings when it adopts Git.

**Personal Project owner**: The explicit account whose personal Project state is authoritative. Ordinary execution,
including manual SSH, uses its execution account. Managed remote activation names the laptop owner separately from the
execution account home; a mount path is not ownership evidence.

**Home-only Project admission**: Trusted registration of a personal Project and repository in the current account's
home identity record, without a source checkout. Managed startup registers it from trusted remote identity; each
connection revalidates the owner binding. HTTP paths, mounts and serialized access handles cannot grant it.

**Store operation receipt**: Retained owner evidence binding one operation ID to its exact request and outcome.
Reconnection preserves the ID. Missing evidence does not authorize a replacement mutation; pending effects reconcile
under the native store locks.

**Attention Dashboard**: The Workspace surface aggregating work needing user judgment and active or recent workflow
state across Projects. It has Needs You, Ready to Continue, In Progress, and Recently Finished groups. _Avoid_: Project
grid, task board, notifications page

**Plan Home**: The existing Workspace Plan detail route that shows the readable Plan, workflow diagram, blocker, next
action, and proven working Session link. _Avoid_: Plan progress page, second Plan detail

**Workflow Sidebar**: The Session context tab that shows the same Plan workflow presentation used by Plan Home, adapted
for Workspace and TUI. It displays workflow facts; it does not own lifecycle transitions. _Avoid_: Progress page,
Session status mapper

**Code Surface**: The Workspace surface for inspecting or manually changing a Project's main checkout. _Avoid_:
Workspace shell, Plan worktree editor, Agent terminal

**RunWield Design System**: The shared tokens, components, and interaction language governing RunWield browser surfaces.
_Avoid_: Workspace styles, style guide, UI kit

**Plan Card**: A Plan Board representation of a top-level Plan or Epic and its lifecycle state. _Avoid_: Task card,
ticket

**Plan Editor**: The Plan Board surface for saving Markdown to the admitted package with revision checks. Protected
Plan Metadata stays under Core lifecycle control. _Avoid_: Raw Plan file editor, front matter editor

**Plan UI Server**: The local server that binds Plan Board requests to the current Project and its admitted Plan Store. _Avoid_: Hosted
collaboration service, daemon

**Feedback**: Review context the owner sends to a planning or engineering Agent in a review conversation turn:
annotations, attachments, direct edits, and question answers, with or without a message. Feedback is not a decision and
does not by itself change Plan Status. In Git-backed Code Review chat, only a changed reviewed patch records “Changes
requested” and starts checks. _Avoid_: Denial, rejection

**Review Queue**: The review context waiting in a review chat for the next send. Items enter it by default; the owner
can exclude them from one send without deleting them. Used in Plan review and validation-time Code Review.
_Avoid_: Attachments, context chip

**Revision**: A planning pass that changes the Plan during review. A reply without a Plan change is not a Revision.

**Origin**: A Plan front matter value of `internal` for RunWield-created plans or `external` for imported markdown.
_Avoid_: Source, provenance

### Agents

**Agent**: A specialized LLM work owner and thinking mode with its own context boundary, Agent Definition, model
binding, and behavioral policy. _Avoid_: Bot, assistant, model, skill

**Router**: The default Agent Definition prompted to perform Triage and emit a Triage Report. _Avoid_: Dispatcher,
orchestrator, classifier, triager

**Operator**: The execution Agent for `OPERATION` work. _Avoid_: Executor, fixer, worker

**Planner**: The planning Agent for `PLANNED_CHANGE` work and complete PROJECT Sequences. _Avoid_: Designer, strategist

**Architect**: The planning Agent for PROJECT Epics. _Avoid_: Designer, lead

**Guide**: The read-mostly Agent for `INQUIRY` work that answers directly from project evidence without a Socratic
interview. It can preserve an explanation as ordinary Markdown only when asked, or create a requested image when a
suitable capability is available. It does not author workflow artifacts or implement changes. Guide is not Guided
Review. _Avoid_: Explainer, investigator, researcher, Guided Review

**Ideator**: The strategic product and research Agent that conducts Socratic interviews to sharpen vague ideas before
planning or implementation, with requested PRD synthesis. In Connect, saving a PRD does not start planning.
_Avoid_: General helper, explainer, guide, Guided Review

**Slicer**: The Agent that helps decompose an approved PROJECT Epic into child PLANNED_CHANGE Plans and can materialize
those plans under `docs/plans/<epic-name>/`. _Avoid_: Task planner, splitter

**Recorder**: The Agent that generates Work Records from completed planned work. _Avoid_: Reviewer, summarizer, auditor

**Work Record Search Tool**: The tool for retrieving relevant Work Records with their status notices. _Avoid_: Memory
recall, plan search, Engineer context tool

**Project Knowledge Search**: Deliberate Agent retrieval over durable artifacts within the active Project. _Avoid_:
Session Transcript search, automatic context injection, code search

**Workspace Search**: Owner-only browser retrieval across eligible durable artifacts in enabled registered Projects,
plus Session entry points from the committed Session Name and first user message. It uses a rebuildable index but
rechecks canonical sources before display and navigation. Session entry text helps the owner resume a Session; it is not
shared knowledge, full Session Transcript search, or cross-Session Agent retrieval. _Avoid_: Workspace Intelligence
Search, Project Knowledge Search, global code search, transcript search

**Possible test-seam risks**: The advisory `/test-seams` prompt result section for evidence-backed candidates where
representative project tests appear able to replace product-owned behavior. Each candidate stays speculative until the
user classifies it, and RunWield asks before it writes an issue or Plan for the risk. _Avoid_: seam check, clean test
architecture report, automatic refactor

**Engineer**: The selectable full-stack Agent for bounded no-plan QUICK_FIX code changes. Engineer can work in any layer
by loading the relevant Skills, including browser UI Skills, but does not execute approved Plans. _Avoid_: Plan
Engineer, Coder, implementer, developer

**Plan Engineer**: The workflow-only execution Agent for approved PLANNED_CHANGE Plans whose dominant concern is not
browser-rendered UI. Plan Engineer is activated by Plan execution and stays through implementation, validation repairs,
and recovery. _Avoid_: Engineer, hidden subagent, Quick Fix Engineer

**Frontend Engineer**: The workflow-only execution Agent for approved Plans whose dominant concern is browser-rendered
UI and client-side behavior, with browser-first and design-system-aware work policy. It is not a QUICK_FIX Agent.
_Avoid_: Frontend mode, UI Engineer, Engineer with frontend Skill

**Tester**: The fresh-context verification Agent for behavioral QA, UI QA, PRD conformance testing, and adversarial
bug-finding. _Avoid_: Unit test writer, test framework specialist

**Agent Definition**: A markdown file with YAML front matter defining an Agent's display name, model, tools, and system
prompt. An optional `bashAllowedCommands` list limits RunWield-managed bash and background shell starts without granting
bash. Layered definitions inherit an omitted field, merge non-empty lists without duplicate entries, deny all with `[]`, or reset the definition's
inherited list with `null`; an absent list means unrestricted bash. This best-effort filter is not a sandbox and does
not limit external CLI native shells. _Avoid_: Agent def, agent prompt, agent config

**Skill**: A reusable instruction package an Agent can load for a specialized technique without changing work owner or
Agent Session. _Avoid_: Agent, workflow role, sub-agent

**Testing Skill**: A bundled, language- and framework-agnostic Skill that guides an Agent in writing or maintaining
tests for a specific testing style or installed project stack. _Avoid_: Tester agent, QA role, bundled stack policy

**QA Intervention Policy**: A user or project preference that controls whether the Tester reports findings only, adds
regression tests, or fixes defects during verification. _Avoid_: Tester mode, QA setting

**Documentation Skill**: The Skill that guides an Agent when creating or updating project documentation. _Avoid_:
documentation agent, documenter

**Agent Name**: The internal identifier for an Agent, derived from its Agent Definition filename without `.md`. _Avoid_:
Display name, label

**Agent Display Name**: The human-readable name in Agent Definition front matter used when rendering agent messages.
_Avoid_: Agent name, file name

**Agent Session**: One invocation of an Agent with merged Agent Definition data, bound tools, extensions, and message
history. _Avoid_: Run, interaction, conversation

**Steering Message**: A user message submitted while an Agent Session is streaming or during an Agent Handoff. It is
routed to the current foreground steerable Agent Session, or held for the replacement Agent, and injected at the next
safe boundary. The current tool is allowed to finish, but later pending tool calls can be skipped so the Agent can
reconsider with the user's input. _Avoid_: Provider-stream interruption, mid-tool cancellation

**Agent Handoff**: The change from one active root Agent Session to its replacement after an accepted workflow event.
The outgoing turn settles before replacement provider work starts. Pending Steering Messages transfer to the replacement
without becoming consumed during transfer. _Avoid_: Agent reload, message replay

**Agent Handler**: The runtime handler that runs an active Agent Session turn and interprets workflow Custom Tool
outcomes. _Avoid_: Agent-specific handler, special agent handler

### Execution & Tools

**Codemode**: Pi-backed JavaScript composition of an Agent's authorized tools in a QuickJS sandbox. Scripts filter output,
can call configured non-chat models, and retain successful small JSON stores on their Session branch. Codemode adds no
tool authority; workflow decisions remain direct calls. _Avoid_: Shell, arbitrary host JavaScript, MCP connection host

**Workflow Orchestrator**: The runtime coordinator that consumes workflow Custom Tool outcomes and starts the next Agent
Session. _Avoid_: Router, dispatcher agent

**Workflow Decision**: An ephemeral semantic instruction telling workflow callers what to do next without directly
changing Plan Status. _Avoid_: Workflow Outcome, status update, lifecycle event

**Delegated Agent Session**: A disposable context-isolated Agent Session that receives a bounded brief from a parent
Agent Session and returns only its result. Its bash tool access is narrowed by the parent and its effective read or
write role; any command list is the intersection of parent and child limits. Neither omitted nor `null` child policy
clears a parent limit. Read delegates default to inspection commands, while write delegates have no default command
list. A read-only delegation may run as a Background Task; a write delegation may not. Guide's explicitly requested
ordinary Markdown writing is a separate docs-only capability, not delegated shell authority. _Avoid_: Context-free
session, Task worker, workflow handoff

**Background Task**: A Session-local, host-process-owned shell command or read-only Delegated Agent Session started
without blocking the parent Agent. Its task ID permits status and cancellation in that same live Session owner. Core
sends its finished result to the parent Agent through steering or a later generated turn, not as a user Steering Message
or workflow Task Completion. Up to five may be active per Session in one process. A task may outlive a normal Agent turn
but does not survive process exit or replay on Session resume. Accepted Task Completion suppresses pending and queued
results; normal turn end does not. _Avoid_: Durable job, workflow Task Completion, user Steering Message, detached
`bash` command, validation evidence from cancellation

**Delegated Agent Role**: An optional specialization a parent selects on `delegate_agent`, composing a prompt overlay
onto the base delegated prompt and declaring an authority ceiling that can reduce the requested delegation mode.
Omitting it yields the unspecialized `general` role. _Avoid_: Subagent type, delegated persona, Agent subtype

**Verification Adversary**: The read-only Delegated Agent Role (`verification-adversary`) that receives a draft Plan and
looks for ways an implementation could satisfy its outcomes, steps, and verification claims without achieving the
intended behavior. Recommended for structural or high-risk Plans; never a required gate. _Avoid_: Plan reviewer,
Reviewer, red team, adversarial validation

**Epic**: A PROJECT Plan with `type: epic` or no type, containing design and decomposition context. Its approval action
is Approve & Slice. A new Epic has an **Epic Branch**, which owns current child progress. _Avoid_: Initiative, umbrella
task

**Plan Branch**: The landing branch for a standalone Planned Change when `plans.autoMergeIntoTargetBranch` is off (the
default). RunWield creates `plan/<plan-name>` from the Plan's `targetBranch`, or reuses it without resetting it.
`targetBranch` keeps the source and intended destination; `deliveryBranch` records the landing. With no authored target,
RunWield records the repository default branch. RunWield delivers to the Plan Branch but does not merge it onward; the
user merges it or opens a pull request. _Avoid_: Feature branch, Epic Branch

**Epic Branch**: The branch an Epic starts and ends on, recorded as the Epic's `targetBranch` (default
`epic/<epic-name>`). RunWield creates it from the latest primary branch when the Epic first needs it, records that
commit as `epicBaseCommit`, and puts child drafts on it. Children deliver to it. RunWield never merges it into the
primary branch; the user merges it or opens a pull request. _Avoid_: Release branch, feature branch

**Integration Notes**: What a child's Semantic Reviewer leaves for the **Integration Gate**: checks that only the
assembled Epic can show, such as an assumption about a sibling's work. RunWield keeps them in a managed
`### Integration Notes` subsection of the Epic's Verification Plan. They are places to look, not requirements, and they
never block the child. Notes are written in the child's execution checkout and reach the Epic branch with child
delivery. _Avoid_: Integration requirements, deferred findings

**Integration Gate**: The check that finishes an Epic with an **Epic Branch** once every included child is delivered to
it. It runs the project's checks, an integration review of the whole Epic diff, and Code Review per the `codereview`
setting, on the exact branch head. A pass makes the Epic `reviewed` for that commit. One full review opens a persistent
finding ledger; later reviews verify stable finding IDs and check the repair delta for regressions. Findings create draft
repair children before round three. From round three onward, the user chooses another repair, Code Review takeover
(only with passing project checks), or stop. Human takeover approval is not AI approval. Existing integration repair
children count toward the limit. When only unstarted gate repair drafts remain, the user can retry from the Epic menu.
A pass closes those drafts without verification and names the checked commit in the reason. New findings update the
newest draft after any required round-limit decision. The automatic gate still waits for repair delivery. _Avoid_: Epic validation run, final review

**Sequence**: A PROJECT Plan with `type: sequence` whose brief context and complete child Plans are authored by Planner
and reviewed together. Approve & Execute starts the first child; normal PROJECT continuation runs subsequent children in
order. Each child retains its own validation and delivery. A Sequence is lightweight on purpose: it has no aggregate
validation or **Integration Gate**, and it gets a branch only when the user asks for one. _Avoid_: Epic, separate chain
manifest

**Child PLANNED_CHANGE Plan**: An executable PLANNED_CHANGE Plan linked to a PROJECT container through `parentPlan`.
Targeted Epic children can have a planning worktree before execution; approval promotes that same checkout to execution.
_Avoid_: Child FEATURE Plan, subtask, ticket, DAG node

**Epic Artifact**: A reserved non-Plan Markdown file stored beside an Epic's Child PLANNED_CHANGE Plans:
`docs/plans/<epic>/manual-qa.md` and the latest failing **Integration Gate** report,
`docs/plans/<epic>/integration-report.md`. It is ordinary user-owned Markdown, has no Plan Lifecycle, and has no
verification, dependency, delivery, or Epic completion authority. _Avoid_: QA tracker, child Plan, artifact lifecycle

**Task Completion**: The `task_completed` signal an execution Agent emits when its assigned work is complete. The first
eligible call with running Background Tasks is rejected with their IDs and kinds; the next eligible call cancels any
remaining tasks and accepts completion. Every accepted call suppresses pending and queued Background Task results, even
with no running tasks. Cancellation is not successful test evidence; later work may start new tasks. An Agent that is
blocked ends its turn in plain text instead, and the workflow pauses. _Avoid_: Done message, final response, Background
Task result, cancelled task as passing test evidence

**Scope Escalation**: A conversational boundary where the active Agent states a concrete role or tool limit and offers
the user explicit options, such as a suitable `/agent <name>`, an in-role alternative, or returning to the prior
request. Only the user transitions control. _Avoid_: Surprise return, silent reroute

**Workflow Validation**: RunWield's independent validation pass after a completed executable Plan loop. One supervisor
reloads the primary Plan, worktree record, and Git facts before each run. _Avoid_: Agent self-check, final summary

**Validation Checkpoint**: A small, versioned Plan field that owns the current validation attempt, next step, repair
generation, consume-once completion receipt, and attempt-scoped Review Issue state that Plan Status alone cannot
express. Plan Status still selects the validation phase. Session workflow state only projects the checkpoint. It is
cleared when validation ends, review reopens, or the implementation attempt is replaced. _Avoid_: Second status, Session
state

**Session-Independent Validation Engine**: Workflow Validation sequencing, convergence policy, and gate predicates run
on the shared engine (`packages/workflow/validation-engine.ts` and its phase modules). Its supervisor and local CI
command runner also work without a Session. Core binds the live HostedSession. Workflow composes the host that runs
without a Session and returns typed reviewer, repair, decision, and Recorder requests. Matching reports and answers
resume from the Validation Checkpoint through the delivery gates. _Avoid_: Second validation implementation,
session-coupled engine

**Mechanical Validation**: RunWield's automated command validation loop. In no-plan QUICK_FIX work it runs local CI only
without semantic review or Plan status transitions; inside Workflow Validation for executable Plans it runs the
repository's configured CI before Semantic Review. _Avoid_: Workflow Validation, Reviewer review, agent self-check

**Plan Amendment**: A retired name for a broad automatic gate that tried to adopt execution-worktree Plan edits during
Workflow Validation. The active validation path does not show an automatic Plan Amendment approval gate and does not
silently adopt Plan body or definition edits from the execution worktree. Plan Status, worktree metadata, Delivery
Evidence, validation counters, and other lifecycle fields remain RunWield-owned. _Avoid_: active validation gate, silent
worktree Plan edit, lifecycle edit

**Plan Deviation**: An explicit user-confirmed replacement for an effective Plan requirement during Plan execution, in
autonomous or Pair style, including restored Sessions and validation repairs. The execution Agent proposes the
superseded requirement, replacement requirement, and optional reason through `record_plan_deviation`; a typed user
confirmation writes it to the authoritative execution Plan. Confirmed Plan Deviations supersede conflicting original
Plan text for execution, Semantic Code Review, and Work Records. An Epic child's confirmed entries also appear in the
Epic's managed `### Child Plan Deviations` subsection under its Objective. This is a projection; the child Plan stays
the authority. The projection travels with child delivery. Integration review treats these replacements as approved
and names affected Epic outcomes in advisories. Ordinary Pair feedback, transcript text, metrics,
arbitrary Plan-file edits, and one-delivery Review Overrides are not Plan Deviations. _Avoid_: automatic Plan Amendment,
checkpoint feedback, review waiver, silent Plan edit

**Pair Execution**: A user-steered Plan execution style where Plan Engineer or Frontend Engineer delivers coherent
observable increments and pauses through ordinary Session conversation. It is a collaboration style, not validation
evidence. If user feedback conflicts with the effective Plan, it becomes authority only through a confirmed Plan
Deviation. _Avoid_: Live pair-design, frontend mode, Manual QA

**Pair Checkpoint**: A durable Pair Execution report and its later typed resolution. The report ends the Agent turn so
the user can discuss the increment in normal conversation. Only a later accepted user turn can authorize continue,
revision, autonomous work, Stop, or final completion. _Avoid_: Checkpoint form, approval phrase, validation evidence

**Toolset**: A named bundle of tool names granted to an Agent Session. _Avoid_: Tool list, capabilities

**Custom Tool**: A RunWield-defined tool registered alongside built-in pi tools. _Avoid_: Internal tool, RunWield tool

**Web Tools**: The RunWield-owned Custom Tool family for web access: `web_search`, `web_fetch`, `web_code_search`, and
`web_docs_search`. RunWield pins every helper backend and reads the user `ketch` config for credentials only, so the
same Agent request uses the same web surface on each model backend. _Avoid_: Ketch Skill, native web tools,
backend-specific web access

**Web-Search Tool**: The `web_search` Custom Tool that searches the public web with the pinned search backend and can
optionally return fetched page content with each result. _Avoid_: Native WebSearch, code search, docs search

**Web-Fetch Tool**: The `web_fetch` Custom Tool that fetches one URL and returns Markdown from the page. _Avoid_: Web
search, scraper skill, crawl tool

**Web-Code-Search Tool**: The `web_code_search` Custom Tool that searches public internet repositories. It is separate
from Cymbal `code_*` tools, which search the current checkout. _Avoid_: Project code search, Cymbal search, local symbol
search

**Web-Docs-Search Tool**: The `web_docs_search` Custom Tool that searches current library and framework documentation
with the pinned docs backend. If credentials are missing, it returns setup guidance from the helper. _Avoid_: General
web search, local docs grep, package install lookup

**MCP Server Configuration**: A trusted server declaration in `~/.wld/mcp.json`, project `.wld/mcp.json`, or an ACP
Session request. RunWield starts stdio MCP servers from this configuration and exposes their tools to root Agents only.
In a Remote SSH connection, personal servers run on the laptop with home cwd; project servers run remotely with the
Session execution cwd. Project replacement/disable rules select entries before startup. One remote Pi integration
handles both origins through native transports; Memory collection sharing does not map files or change cwd.
_Avoid_: settings key, Custom Tool definition

**MCP Tool**: A tool discovered from a trusted MCP server. Pi gives it a stable `mcp__<server>__<tool>` name and keeps
the original server and tool names in the tool metadata. _Avoid_: RunWield built-in tool, Custom Tool

**Bridged Tool**: A RunWield Tool exposed to an eligible external CLI Execution Backend turn over an authenticated MCP
bridge. Claude CLI and Antigravity CLI are the current examples. Lifecycle Bridged Tools can advance workflow state.
`pair_checkpoint` keeps its internal name and a terminating report ends the external backend turn. Other lifecycle tools
keep the shared external `runwield_` aliases for `plan_written`, `task_completed`, and `review_complete`; Claude CLI
also keeps its existing `runwield_triage_report` alias. Capability Bridged Tools do memory, Cymbal code intelligence,
web access, Work Record, interview, edit, MCP, or caller-supplied work and use their internal names, avoiding new
aliases such as `runwield_memory` or `runwield_code_search`. A Session Transcript can display and audit the tool
exchange, but a Workflow Tool Event remains the workflow authority. _Avoid_: CLI native tool, MCP plugin

**Memory Tool**: The `memory` Custom Tool that recalls, stores, or deletes Mnemoteca memories through an explicit
`action`. `action: "recall"` searches project and global memories together and labels each result group.
`action: "store"` defaults to project scope and uses `scope: "global"` only for cross-project memories.
`action: "delete"` requires `scope` and refuses an ID that is not safely tied to one scope. _Avoid_: Separate memory
recall, store, or delete tools

**Triage-Report Tool**: The `triage_report` Custom Tool that emits a Triage Report and ends the current Agent turn.
_Avoid_: Classification tool, triage result tool

**Plan-Written Tool**: The `plan_written` Custom Tool that starts the Review Loop and returns the Plan outcome. _Avoid_:
Review tool, approval tool

**Plan Question**: The Plan-surface form of the **User-Interview Tool**: an embedded interview question written as a
`wld-question` block in a Plan, answered by the owner in browser review, and resolved into question-and-answer text on
approval. Unlike the User-Interview Tool, it is in the Plan body and answered asynchronously, not a blocking tool call
in the conversation.

**User-Interview Tool**: The `user_interview` Custom Tool for structured clarification questions. _Avoid_: Question
tool, clarification form

**Vision Fallback**: A configured vision-capable model used only when the active Agent model is text-only and needs a
textual description of an attached image. _Avoid_: Image mode, multimodal router, vision agent

**See-Image Tool**: The `see_image` Custom Tool that returns a Vision Fallback description of a retained image to a
text-only Agent. _Avoid_: Screenshot plugin, image reader, OCR tool

**Code-Batch Tool**: The Custom Tool that batches bounded Cymbal `show` and `outline` reads. _Avoid_: Multi-search tool,
smart project snapshot

### Memory & Persistence

**Mnemoteca**: The external semantic memory system for project and global memories. _Avoid_: Memory layer, memory store

**Memory**: Current durable understanding stored in Mnemoteca for future retrieval: a fact, decision, preference,
constraint, rationale, or reusable lesson. Ordinary Memories provide useful context, not authority over the user,
current project docs, the applicable Plan, or code as evidence of implemented behavior. _Avoid_: Note, record, entry

**Local Memory**: A project Memory retained only in its owner's local Mnemoteca collection. _Avoid_: Private memory,
personal memory

**Core Memory**: A Memory tagged `core` that is injected into every Agent Session. It provides strong guidance within the same authority limits as other Memories; injection does not turn it into
project truth or permission. _Avoid_: Critical memory, pinned memory, shared memory

**Global Memory**: A Memory stored in the cross-project collection. _Avoid_: Shared memory, universal memory

**Trusted Branch**: A configured repository branch whose reviewed Team Memories may become active local Mnemoteca
context. _Avoid_: Main branch, safe branch

**Sleep**: A local maintenance workflow that exports, analyzes, and improves the Mnemoteca collection. Remote `/sleep`
reports that it is not available and starts no maintenance. _Avoid_: Memory cleanup, memory maintenance

**Project Name**: For local Memory, the main checkout’s folder name, or the cwd folder name outside Git, with `global`
reserved and mapped to `default`. Remote Memory uses its bound collection. _Avoid_: Collection, namespace

**Cymbal**: The external code indexing and search system exposed to agents as codebase tools. _Avoid_: Search layer,
indexer

**Snip**: The external command-output compression proxy RunWield uses as an optional, fail-open runtime optimization for
eligible agent shell commands. _Avoid_: Required tool, agent tool, search tool

**Prompt Template**: A layered markdown template that defines a Core-owned named invocation available in TUI, Workspace,
and ACP Sessions. It renders into an ordinary user message. Its front matter can select persistent Session Agent, model,
and thinking settings; omitted settings inherit the Session, with Operator defaults for an unconfigured new Session.
_Avoid_: TUI command definition, prompt command

**Named Invocation**: A raw user slash request that Core resolves to a Prompt Template or Skill. RunWield displays the
rendered Prompt Template or compact Skill command and stores the exact resolved expansion for resume and model context.
_Avoid_: TUI expansion, client-side dispatch

**Sealed Session Transcript Segment**: A Session Transcript Segment that is no longer writable and has recorded byte
length, digest, and terminal-entry evidence for its final JSONL contents. _Avoid_: Archived transcript, old session,
closed file

**Aggregate Transcript Projection**: A read-only projection that renders verified sealed segments plus the committed
prefix of the current segment as one ordered Session timeline, including completed Pi tool calls and interaction
results. _Avoid_: Concatenated transcript, merged session, segment hydration

**Pending Structured Interaction**: A live in-process wait for a user answer, such as `user_interview` or Plan review
input. In a no-form ACP client, each chat question (interview, command menu, text, or approval) ends one ACP request while
Runtime work and its command or tool wait remain live; the next request answers that wait. Pending interactions are
process-local. The interaction becomes durable only when Pi writes the completed tool result; if the owner process is
lost first, the user asks the Agent to retry. A Pair Checkpoint is not a Pending Structured Interaction; its report and
resolution records are durable Session data.
_Avoid_: Durable prompt, recoverable continuation, database interaction record

## Relationships

- A **Remote SSH connection** uses Core for ordinary remote project execution, delivery workflows, and review. The
  connection alone is not a saved **Session**. A **Remote personal mount** gives direct access to laptop personal files
  while project `.wld` and Git-effect **Project Runtime State** stay remote, with runtime under the remote account home. The laptop is the authoritative Session writer under
  its native **Session Writer Lock**; the mount is not writer authority. Saved context and lineage continue after
  reconnect without automatic replay of uncertain effects.
- **Project Runtime Inspection** reads checked existing authority; **Project Runtime Entry** admits deliberate
  preparation and mutation. Path resolution and prior inspection do not substitute for entry.
- **Plan Read Availability** describes available workflow evidence independently of **Plan Status** and **Plan
  Lifecycle**. Pending inspection neither performs runtime adoption nor **External Plan Adoption**.
- Unimported Markdown is not a saved **Plan**. Pending store evidence withholds uncertain Plan facts from search
  while healthy Projects keep results.
- A **Tutorial** explains one real **Planned Change** through normal **Plan Review** and **Workflow Validation**. It
  does not replace **Init** or own Plan lifecycle state.
- One **Attached Workflow** governs one user request inside one **External Agent Host**.
- During an **Attached Workflow**, the **External Agent Host** owns model calls while RunWield owns durable workflow
  truth, review, validation, recovery evidence, Work Records, and organizational memory.
- An **Attached Workflow** persists structured evidence and durable artifacts without copying the host conversation into
  a **Session Transcript**.
- One **Attached Workflow Record** exists for each **Attached Workflow**. It is not a **Session**. Only the **Attached
  Workflow Coordinator** writes it.
- An **Attached Workflow Record** references **Plan** and worktree truth and never copies it. It stores the
  **Compatibility Matrix** activation assessment as evidence, not authority.
- An **Aggregate Transcript Projection** emits no part of a generation until every included **Sealed Session Transcript
  Segment** and the current committed segment prefix have verified.
- A **Verified Plan** has the same meaning in **RunWield Connect** and **RunWield Core**, regardless of which
  **Execution Backend** Core uses.
- An **External Work Source** owns **Tickets** and demand management; RunWield owns planning, execution, **Plan
  Lifecycle**, and delivery truth.
- A **Forge** owns **Forge Change Requests**, repository review policy, branch publication, and remote merge outcomes.
- **Tickets** and **Plans** have a many-to-many relationship expressed through **Ticket References**.
- A **Ticket Reference** provides provenance and navigation without synchronizing either system's content, state, or
  lifecycle.
- A completed **Plan** carries its **Ticket References** into its **Work Record**; an Epic Work Record also aggregates
  Ticket References from its child Plans.
- A contributed Plan requires a **Repository Participation Declaration** before RunWield artifacts enter the
  **Publication Candidate**.
- Planned work uses either **Direct Delivery** or explicitly selected **Change Request Delivery**.
- **Change Request Delivery** can produce a **Verified Plan** only after a proven Forge merge of a revision covered by
  **Workflow Validation**.
- **Dual Review** adds **Code Review** to Forge review without replacing **Semantic Review**.
- One user request produces exactly one **Triage Report**.
- A **Triage Report** contains one **Routing Intent**, one **Complexity**, and one summary.
- A **Plan** lists zero or more **Affected Paths** in its metadata; a directory with no meaningful project files
  therefore produces none.
- **Diagnostic Triage** remains read-only and produces a normal **Routing Intent**.
- An **OPERATION** belongs to the **Operator** and creates no **Plan**.
- A **PLANNED_CHANGE** is planned by the **Planner**, reviewed through a **Review Loop**, and executed after approval by
  **Plan Engineer** or **Frontend Engineer**.
- A **PROJECT** produces one **Epic**, which the **Slicer** decomposes into zero or more **Child PLANNED_CHANGE Plans**.
- **Work Kind** describes the nature of planned work independently from **Routing Intent** and **Plan Classification**.
- A **Plan** has exactly one **Plan Status** and one **Origin** in its package metadata.
- A **Plan Event** is the only input that asks the **Plan Lifecycle** to change **Plan Status**.
- A **Plan Action Evidence Check** reloads canonical **Plan Status**, Plan revision, and worktree evidence before any
  consequential Plan action mutates lifecycle or worktree state.
- **Session Control** may let a client submit an answer, but the **Session Writer Lock** is required before the owning
  process mutates Session history.
- An **Approved Plan** passes through the **Readiness Gate** before becoming **Ready For Work**.
- **Approve & Run** authorizes the current Session to continue after readiness; **Approve for Later** stops at Ready For
  Work until a separate Run action.
- Only a non-Epic Plan at **Ready For Work** can proceed to implementation.
- An **Epic** contains decomposition context; its **Child PLANNED_CHANGE Plans** are the independently executable units.
- An **Epic** with an **Epic Branch** is implemented when every included child is delivered to that branch, not when
  every child shows a finished status, and is reviewed only by a passing **Integration Gate** on the current head.
- An **Implemented Plan** must pass **Workflow Validation** before becoming a **Verified Plan**.
- An **In-Progress Plan** or **Failed Plan** may require **Plan Recovery** before workflow can continue safely.
- A **Verified Plan** or **Closed Without Verification Plan** may produce a **Work Record**. A Plan accumulates zero or
  more Work Records over its lifetime, of which at most one is the current retrievable record; the rest are **Superseded
  Work Records** or **Archived Work Records**.
- Every **Work Record** has **Work Record Provenance**.
- A **Draft Work Record** requires human approval before default Agent retrieval.
- A **Pending Verification Work Record** requires a terminal Plan outcome before default Agent retrieval.
- A correcting approved **Plan** can declare confirmed predecessor Work Record IDs in `supersedes`. Work Record
  generation applies these declarations when the successor Work Record exists.
- If the correction becomes clear only during execution or review, the **Recorder** can create a **Supersession
  Proposal**. RunWield asks for a separate decision for each proposed predecessor in the interactive TUI and after
  interactive backfill.
- Headless completion leaves each **Supersession Proposal** pending and reports `wld wr supersede
<successorRecordId>`
  for later confirmation or rejection. The command also lists pending proposals and their reasons.
- **Superseded Work Records** and **Archived Work Records** remain durable but are excluded from default planning
  retrieval. Supersession does not change a Work Record's completion mode or remove its applicable confidence notices
  from explicit retrieval.
- One implementation attempt has at most one temporary **Review Issue Ledger**.
- A **Review Issue** blocks Semantic Review approval until repaired, independently confirmed as already satisfied from
  unchanged target context, or resolved by a confirmed Plan Deviation.
- A **Review Advisory** does not block approval.
- A proposed **Review Override** applies to one delivery only and does not change Plan authority.
- A Plan review conversation turn can carry **Feedback**. It produces a **Revision** only when the Plan changes.
  A meaningful Revision returns an approved or ready Plan to `draft`; formatting-only changes preserve its status.
- A **PRD** may inform multiple Plans without participating in Plan Lifecycle.
- A **Workspace** contains zero or more registered **Projects** and may host live Sessions across them.
- A **Project** is the parent boundary for its Sessions, Plans, PRDs, ADRs, Work Records, and code access.
- A **Session** contains one user-facing history and one or more sequential or delegated **Agent Sessions**.
- A **Session Transcript** contains one or more ordered **Session Transcript Segments** while presenting one continuous
  user-visible history.
- A root Agent Session receives model history from only the active Session Transcript Segment.
- A live Session may have multiple observers, one holder of **Session Control**, and only one active mutation owner
  holding the **Session Writer Lock**.
- A Session Transcript is private to its owner and excluded from **Project Knowledge Search**. **Workspace Search** can
  use only the committed Session Name and first user message as an owner-only entry point; later messages, tool output,
  and reasoning remain excluded.
- A fresh Session receives prior conclusions through explicitly referenced durable artifacts, not another Session's
  transcript.
- Starting from a PRD, Plan, or Work Record creates a fresh Session; resuming re-enters the existing Session.
- Once a Session produces a Plan, the Plan becomes its primary durable workflow anchor.
- **Approve & Run** first passes **Plan Action Evidence Check**, readiness, and preparation, then activates a fresh
  execution Session Transcript Segment; **Approve for Later** creates no execution segment.
- The execution segment receives the approved Plan, approval annotations, and execution state without inheriting
  planning messages.
- The Plan execution Agent remains the runtime owner through Workflow Validation, repairs, recovery, and successful
  validation. The durable Plan owner remains `engineer` or `frontend-engineer`.
- **Project Knowledge Search** retrieves durable artifacts within one Project.
- The **RunWield Design System** governs **Workspace**, **Plan Board**, and **Plannotator** browser surfaces.
- Every **Agent Session** loads exactly one merged **Agent Definition**.
- An **Agent** may load one or more **Skills** without changing work ownership or Agent Session identity.
- A **Delegated Agent Session** receives a bounded brief without inheriting its parent's conversation history.
- A **Delegated Agent Role**'s authority ceiling bounds the requested delegation mode; the **Verification Adversary**
  runs read-only and advises Planner without gating any Plan Status transition.
- An execution Agent Session emits **Task Completion** before validation can begin.
- **OPERATION** work ends after Operator self-verification; **QUICK_FIX** work receives **Mechanical Validation**;
  executable Plan work receives Workflow Validation.
- **Engineer** owns QUICK_FIX work. **Plan Engineer** and **Frontend Engineer** own approved Plan execution. **Pair
  Execution** is an optional Plan execution style, not a validation substitute.
- **Scope Escalation** states a concrete limit and offers user-owned transition options; it never changes control by
  itself.
- The **See-Image Tool** uses **Vision Fallback** only for a text-only active model.
- Project Memories stay in the owner’s local **Mnemoteca** collection; Global Memories span Projects.
- Core Memories are injected into every Agent Session.

[Mnemoteca]: https://github.com/gandazgul/mnemoteca
