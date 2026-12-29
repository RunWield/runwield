---
title: RunWield Workspace
status: living-roadmap
createdAt: "2026-07-06T00:00:00.000Z"
updatedAt: "2026-11-01"
---

# RunWield Workspace PRD

**Document role: Living central PRD.** Principles and lasting requirements for Workspace across browser and desktop,
including continuity with the TUI and paired browser devices. Desktop has source-development Project entry and Session slices;
installed-app and hosted-account capabilities remain targets.

**Status:** The personal local Workspace is delivered in its first iteration and remains free and open source.
External-client and chat access are owned by the [ACP PRD](runwield-acp-protocol-prd.md); external
Agent hosts are owned by the [Connect PRD](runwield-connect-prd.md).

Architectural choices belong in ADRs, implementation steps and remaining work in Plans, and delivery evidence in Work
Records. Shared lifecycle, validation, and Session behavior are owned by the [Core PRD](runwield-core-prd.md); this
document owns the Workspace experience.

## Objective

RunWield Workspace is the primary browser environment for working the RunWield way across several registered Projects.

It serves one developer on their own machine through a private network. The developer can start work in the TUI, walk
away with a phone, continue in Workspace, and reopen the saved conversation in the TUI. They move among
Projects, review and execute Plans, receive alerts, and search project knowledge. The browser keeps Core's Plan
approval, validation, recovery, and local developer control.

## Problem Statement

Before Workspace, RunWield work lived in one terminal process per checkout. The owner had:

1. **No multi-Project home** to see attention, active work, Sessions, Plans, and recent outcomes across Projects.
2. **No reliable way to change screens** and continue the same conversation on a phone while an idle TUI stayed open.
3. **No complete browser workflow** that carried one Session through ideation, Plan review, execution, validation, and
   recovery with clear progress and next actions.
4. **No knowledge retrieval across Projects** for Plans, PRDs, ADRs, and Work Records.
5. **No remote trust boundary**, because a loopback launch token is not enough for a persistent, reachable Workspace.

Workspace answers these gaps as a Plan- and workflow-first RunWield product.

## Product Thesis and Principles

RunWield Workspace is **AI-native software planning and workflow continuity**. Its core loop:

```text
ideate or inquire
    -> materialize durable artifacts when useful
    -> review and approve a Plan
    -> execute and validate locally
    -> distill the outcome into a Work Record
    -> use durable records to plan better
```

- **Workspace is the primary browser shell.** Plans, Sessions, workflows, review, knowledge, and attention define the
  product.
- **Projects are explicit trust boundaries.** Registration is the only grant of Project access, and each Project's
  data, Agent tools, and failures stay within that Project.
- **One saved conversation across screens.** Browser, TUI, and ACP keep the same Session identity. The owner can read
  saved history, start independent work, or connect to a selected live agent where supported.
- **Familiar behavior across screens.** Session commands, Agent defaults, and override rules match the TUI. Browser
  conveniences such as dropdowns and an image picker make the same actions easier to reach. Changing Agents resets
  model and thinking choices to the selected Agent's settings.
- **Plans own planned work.** Once a Plan exists, its workflow surface is the center for review, execution,
  validation, recovery, changes, and associated Sessions.
- **Approval and execution are separate choices.** The owner approves and runs now, or approves for later.
- **Artifacts outrank transcripts.** Plans, PRDs, ADRs, and Work Records are durable knowledge. Session Transcripts are
  owner-private history.
- **Saved work is available across clients.** The browser, CLI, TUI, and ACP show the same saved Plans and Work
  Records for a Project. Repository documents such as PRDs and ADRs stay in the repository. Local TUI and ACP work
  without Workspace.
- **Work continues without the browser.** Running work stops only at completion, cancellation, failure, or the next
  required human decision.
- **Continuity is ordinary.** Reopen or refresh to read saved history. Workspace keeps unsent drafts through refresh.
  Long histories and completed Plans accept follow-ups.
- **One design system.** Workspace, Plan Review, Code Review, and related browser surfaces use the
  [RunWield Design System](../design-system.md).

## Product Model

**Workspace** is the browser environment that contains registered Projects, durable Sessions, Plans, PRDs, ADRs, Work
Records, review surfaces, search, and alerts. Its home is the cross-Project **Attention Dashboard**.

A **Project** is a trusted repository or project directory registered with Workspace. Each Project has its own
Sessions, Plans, knowledge, and health. Several Projects can progress at once; an inactive Project keeps its saved
work. Projects are local roots on the owner's machine.

A **Session** is the durable conversation and workflow thread within one Project. It spans Router triage and specialist
handoffs and has a stable identity and a human-readable Session Name. An **Agent Session** is an internal specialist
invocation inside a Session; Sessions, not Agent Sessions, are what the owner navigates. The owner reviews the full
history of a Session, even when a phase receives only the context relevant to its task.

A Session can begin without a Plan for ideation, inquiry, operation, or QUICK_FIX work. When a Plan materializes, the
Session becomes associated with it and the Plan workflow becomes the main route. Starting from an existing artifact
creates a fresh associated Session; **Resume** re-enters the same Session.

Durable artifacts:

- **Plan:** owns the planned implementation lifecycle; one or more Sessions can be associated with it.
- **PRD:** product intent, with capability requirements and acceptance scenarios.
- **ADR:** an authoritative architecture decision.
- **Work Record:** a retrospective account of completed planned work and its lessons.
- **Session Transcript:** owner-private raw history for resume and navigation.

Workspace lets users find saved Plans, Work Records, and repository documents from the Project.

## Audience

- one trusted developer;
- on their own machine, or a persistent container they own;
- through Tailscale, WireGuard, or an equivalent private network;
- from owner-approved paired browser devices;
- across several registered local Projects.

This is a durable personal self-hosted product included in RunWield Core.

## Capability Requirements

Each capability owns its browser requirements and links to Core for shared behavior.

- [Container hosting](#container-hosting)
- [Desktop Workspace](#desktop-workspace) — development Project/Session slices; full local application target
- [Workspace identity and cloud services](#workspace-identity-and-cloud-services) — future target
- [Network runtime access](#network-runtime-access) — future target
- [Browser appearance and themes](#browser-appearance-and-themes)
- [Local Plan management](#local-plan-management)
- [Shared Plan collaboration](#shared-plan-collaboration)
- [Attention dashboard](#attention-dashboard)
- [Personal usage and outcomes](#personal-usage-and-outcomes)
- [Project access and navigation](#project-access-and-navigation)
- [Installable app and alerts](#installable-app-and-alerts)
- [Browser Sessions](#browser-sessions)
- [Session snapshot sharing](#session-snapshot-sharing) — undelivered
- [Session export](#session-export) — undelivered
- [Document reader](#document-reader)
- [TUI and phone continuity](#tui-and-phone-continuity)
- [Browser Plan review and workflow](#browser-plan-review-and-workflow)
- [Durable knowledge search](#durable-knowledge-search)
- [Device pairing and remote trust](#device-pairing-and-remote-trust)

### Desktop Workspace

**Scenario ID prefix:** `WS-DESKTOP`.

**Scope and maturity:** The source-development Electron client opens Projects without an argument, registers and
manages existing directories through Core, and reuses existing provider settings. A separate source runtime supports
streamed conversation, structured answers, Stop, controlled shutdown, discovery, provider-independent paged history,
reversible archive, images, configuration, unsent queues, steering, and retained background observations. Any number of
Sessions can run in parallel within or across Projects. Selecting one view never stops or retargets another binding.
The source app also reads Project Plans, edits eligible saved bodies, and opens Plan Review in the same window.
The single-instance supervisor keeps work alive without a window and restores persisted drafts and navigation after
view or process loss. It is not an installed or released application.
Full-workbench parity and free local installation on Windows, macOS, and Linux remain targets. See accepted
[ADR-020](../adr/020-electron-workspace-acp-client.md) and the
[capability inventory and scoped evidence](../desktop-workbench-contract.md). Native mobile applications are deferred.

Shared UI serves desktop now and future hosted SaaS. The existing local browser workbench remains supported in this
child; it will not be migrated to ACP. Standalone question, review, and document hosts and Plan sharing survive the
later cutover. The current public Workspace browser glossary is unchanged.

**Requirement: Work locally without a Workspace account.** A user installs the application, opens a Project, and uses
local Workspace without signing up, subscribing, or connecting to hosted Workspace. Existing Core provider credentials
and saved work remain usable. Provider setup is distinct from a Workspace account, and provider usage may carry its
own costs. A missing provider does not prevent browsing saved local work or configuring the application.

Current scope keeps Project listing/settings, Session discovery, committed history/configuration, and Archived Sessions
available without provider configuration. Model work requires external
`wld login` and a desktop restart; credentials and layered defaults stay in Core's existing store. This temporary
child 2 journey does not narrow the
clean-install target. Child 3 supplies
provider-independent saved-history reading and Archived Sessions settings, paging, open, and Unarchive in source.
Child 10 owns in-app provider
authentication, default selection, and fresh readiness after setup. In-app provider setup remains a target, not a placeholder control.

**Requirement: The installed app owns the workbench.** Desktop supplies the Workspace application and native desktop
integration, sharing product components and the design system with future hosted SaaS. It controls a
separate `wld` runtime through ACP and negotiated extensions. `wld` remains independently useful as the TUI and runtime.
Desktop supports the existing local workbench, including Sessions, Plans, review, workflow actions, knowledge, and
settings; an embedded launch of `wld workspace serve` alone does not meet this requirement.

**Requirement: Preserve work across desktop and existing surfaces.** Desktop uses the same canonical Projects, Sessions,
artifacts, and Core approval/recovery rules as TUI and browser clients. Changing or closing a view does not duplicate a
Session or authorize execution. Window close allows running local work to continue while the application remains
running. Explicit application exit handles owned active work deliberately and leaves saved continuation recoverable.
Interrupted or disconnected presentation is never successful completion evidence. One desktop instance owns the local
runtime; a second launch focuses or recreates its window. A renderer crash replaces presentation without stopping work.
Native Quit offers **Stay open** or **Stop and quit** for active or uncertain work. Stop and quit preserves drafts,
blocks dispatch, and exits only after Core confirms owned settlement, including retained Background Tasks. A failed or
unsettled drain keeps the app open for retry and does not cancel another process's observed work.

Main privately persists unsent text, image bytes, queues, and request identity per Project/Session, including composers
without a saved ID. Persisted intent survives window close, renderer loss, Quit, and main/runtime restart. Edits not yet
written at forced termination can be lost. Restored intent requires deliberate Send; uncertain accepted input is not
resent. A corrupt store preserves its bytes and shows a notice. Core remains the only authority for accepted work.
Runtime loss offers **Restart runtime**; Restart and main relaunch rebuild from Core evidence without automatic replay.
Window bounds, sidebar collapse, expanded Projects, and selected Project/Session restore from main-owned preferences.
Unavailable destinations fall back to Projects without granting access. Native menus provide New Session, Close window,
Quit, and standard edit/window shortcuts.

**Requirement: Install and update a compatible application.** Desktop includes a compatible runtime without requiring a
separate CLI or development toolchain. It preserves existing data and keeps the independent shell installation usable.
App/runtime compatibility is checked before dependent actions. A published platform claim requires installed-app
evidence for that platform; a development build is not a signed or published release.

Protocol behavior belongs to [Workspace client access](runwield-acp-protocol-prd.md#workspace-client-access). Shared
runtime authority remains in [Core Session continuity](runwield-core-prd.md#session-continuity) and
[execution, validation, and recovery](runwield-core-prd.md#execution-validation-and-recovery).

**Development acceptance scenarios (current slice):**

- **WS-DESKTOP-6:** Read the saved board and Plan Home without starting work. Named read warnings do not hide healthy
  cards. Project changes, ordinary reads, and refresh do not change another Session's binding.
- **WS-DESKTOP-7:** Edit a writable saved body from Plan Home and save explicitly against its displayed revision.
  A competing change refuses the save and keeps the unsent draft at its original base.

- **WS-DESKTOP-8:** Open or refresh a saved Plan to see the same workflow stages, blocker, and next action as the
  browser. Reads change no saved work. A live decision opens the review or owning Session in the same window.
- **WS-DESKTOP-9:** Put an eligible Plan on hold, resume it, mark it User Verified, or close it without verification
  from Plan Home, with or without a Session. Core records one transition. Repeated and stale requests cannot add one.
- **WS-DESKTOP-10:** Open files and images in a live Code Review. Reads come from the displayed comparison inside
  the reviewed Project.
- **WS-DESKTOP-11:** Discuss the code or request repairs in the open review. Replies and any new diff arrive in the
  same window with the review state kept. Approval or final feedback returns to the originating Session.
- **WS-DESKTOP-13:** With registered Projects and saved Sessions, navigate Desktop using the shared Workspace theme,
  sidebar, contextual headers, and Projects and Project Settings cards. Saved rows show live status when relevant.
  Healthy Projects show their names and root labels without runtime status tuples or duplicate Session rows.
- **WS-DESKTOP-14:** Open a saved Session, read its history, compose a message, and open the Session or Workflow tab
  in the right sidebar. The view shows Session context without internal IDs or test controls. Clearing the text and
  removing all images retires the saved draft and its request ID.

- Launch without a Project argument and see Projects. Open Project offers a native directory picker; cancellation
  makes no registration write. Review the path and optional name, then Link Project. An optional development
  `--project` supplies a candidate through the same Core checks, not authorization.
- Manage missing or disabled roots through Settings: relink, enable/disable, full Session rescan, and remove. Removal
  preserves repository files and saved Sessions. Home/system-root confirmation starts on Quit; Escape cancels and
  restores focus. Failed actions keep inputs and permit explicit retry.
- With no provider/default, use Project settings and see Core's specific New Session prerequisite with external
  `wld login` and restart guidance, not Workspace sign-in. With existing Core configuration, complete model work
  without credential import or settings copies. Provider outages retain their actual error.
- Run two Sessions in one Project and another in a second Project. Switch views and visit settings without Close;
  work continues independently, questions keep their destination, and sidebar indicators show running/waiting work.
- Given an admitted Project and configured provider, create a Session and see output
  before the turn finishes. Project identity, active saved ID, connection state, and waiting questions remain visible.
- Answer a listed choice or Other in the shared form; the exact answer reaches the waiting tool and the next provider
  request once. Stop a held stream or question, wait for settlement, then send another prompt.
- Close and reopen the window during work, including by a second launch. The same runtime and operations continue;
  fresh history and observations show output once. Kill the renderer; its replacement restores the selected binding.
- Quit during work: Stay open keeps work unchanged; Stop and quit waits for canonical settlement. Slow or failed
  drain keeps the application open, and concurrent Quit requests cannot dispose twice.
- Lose the runtime during a turn, then use Restart runtime; relaunch after main loss. Restore persisted text, images,
  queues, and navigation without sending them. An unknown receipt result stays interrupted until deliberate new input.
- Restore drafts in two Sessions after window close, renderer loss, Quit, and main loss. Send reuses the original
  request identity only after receipt reconciliation; acceptance, discard, and Project removal retire matching intent.
  Corruption preserves a private copy with a notice; unavailable navigation falls back to Projects.
- Without provider setup, discover named Sessions, page committed history and read saved configuration/images.
  Opening an archived conversation leaves it archived; explicit Unarchive keeps its ID, transcript, and associations.
- Use the mounted Project/Session sidebar across conversation, Projects, and settings. Each Project loads five recent
  Sessions independently; Show more adds five without duplicates. A failed Project offers retry without blocking others.
  Settings remains available for unavailable roots without granting history access.
- Read Project B's sidebar while Project A has a draft, images, queue, or pending answer. The binding and answer
  destination stay in A. New Session opens an empty composer or Project chooser without saving or sending a turn.
- Configure supported choices, send images, queue/edit/remove unsent intent, steer eligible work, and Stop retained
  background work after foreground return. Rejected input retains the draft; a local queue is not durable acceptance.

These saved-Session scenarios have automated source evidence. Headed macOS arm64 source checks also cover
provider-free history/configuration and draft refusal, two-Project five-row paging, archived open/Unarchive,
image-only acceptance, and a real full-TUI PTY round trip on the same durable ID. Desktop observed the TUI's Engineer
selection and new content once while preserving its unsent draft. These checks used a controlled local HTTP provider.
See the [saved-Session evidence](../desktop-workbench-contract.md#saved-session-headed-checks-macos-arm64-source-build).
Local lifetime and recovery have separate [automated source evidence](../desktop-workbench-contract.md#window-and-process-source-evidence)
and [headed macOS source checks](../desktop-workbench-contract.md#window-and-process-headed-checks-macos-arm64-source-build).
The headed checks cover three parallel Sessions across two Projects, window/renderer/runtime/main recovery, idle Quit,
and restored drafts/navigation. A focused rerun verified the history-read repair. After macOS permissions were granted,
a separate native retry verified actual Stay open and Stop and quit sheet choices, no exit during suspended-runtime
settlement, canonical receipts, OS Command-N/W/Q, Dock activation, second-launch reopening, and byte-identical restored
image/draft/queue intent without provider replay. This is macOS source-build evidence, not installed-app or three-platform
qualification. The current desktop source includes Plan Home workflow progress and actions and integrated workflow Code
Review. Guided Review, dashboard/attention navigation, in-app provider setup, browser retirement, updater installation, and
installed-platform qualification remain with their sibling Plans. An unattended service and remote runtime remain future scope.

Automated native and shared-DOM evidence and a manual macOS arm64 real-provider check are recorded in the
[engineering contract](../desktop-workbench-contract.md#acceptance-evidence). They do not qualify installed platforms.

**Full application acceptance scenarios (targets):**

- Given a clean installation without a Workspace account or global `wld`, open the desktop app, register a Project,
  configure a supported provider, and complete local work while Workspace cloud endpoints are unavailable.
- Given existing provider settings and saved Sessions, open the app and resume the same work without importing it into
  a second authoritative store. With provider access unavailable, browse saved work and see its actual prerequisite.
- Given an approved Plan saved for later, open it in desktop and browser; neither action starts execution. A stale
  review decision is refused by the same Core checks on both surfaces.
- Given the same Session open in desktop and TUI, start independent work in either without waiting. Reopen to read
  saved history, or explicitly connect to a selected running agent through the desktop client.
- Given active work, close and reopen the desktop window and see its current progress. Explicit Quit and unexpected
  runtime exit preserve truthful saved state and never cause automatic replay of an uncertain action.
- Install and update compatible desktop artifacts on macOS, Windows, and Linux without a development toolchain;
  retain Projects, settings, and Sessions and identify which artifacts are actually published.

### Workspace identity and cloud services

**Scope and maturity:** Future target after the local application. Hosted Workspace account identity, authentication,
service deployment, and account-based cloud features are not delivered by the current personal Workspace or self-hosted
Shared Plan protocol. Detailed cloud capabilities and entitlements require subsequent product planning.

**Requirement: Add optional identity and cloud capabilities.** A user can sign in to hosted Workspace from the desktop
application to obtain an identity and use available cloud features. Sign-in adds capabilities to the same workbench;
it does not make free local operation contingent on an account. Provider credentials, runtime access, and Workspace
identity are separate permissions.

**Requirement: Keep local work independent and private.** Signing out, expired account credentials, or a cloud outage
does not remove local Projects or prevent supported local work. Account sign-in does not automatically share local
transcripts, repository contents, provider credentials, or grant another person runtime control. Sharing remains a
deliberate action under the owning feature's access rules.

**Acceptance scenarios:**

- Given a working local installation, sign in and gain the cloud capabilities available to that identity while the
  selected local runtime and existing work remain usable.
- Sign out or lose cloud access and continue supported local work; cloud-specific operations show their actual access
  state without being reported as complete.
- Sign in with no sharing action and observe no implicit upload of private local work or authorization of another
  runtime. These scenarios remain future acceptance until the relevant service exists.

### Network runtime access

**Scope and maturity:** Future target after local desktop acceptance. The application will control a `wld` process on
another network machine through ACP plus negotiated extensions. This is distinct from paired browser access to the
current Workspace server and from [Core Remote SSH](runwield-core-prd.md#remote-connection).

**Requirement: Select where work runs.** The user can connect to an authorized runtime and operate its Projects,
Sessions, and review workflows with the same Workspace UI. The selected machine and connection status stay clear;
paths are resolved by that runtime and equal paths on different machines do not identify the same Project.

**Requirement: Preserve authority through disconnection.** Host trust, access grants, observation recovery, runtime
lifetime, and storage ownership must be defined before delivering remote attachment. A lost connection is not proof
that work stopped, failed, or completed, and reconnect does not blindly resubmit work. Connecting to a runtime is not
implicitly authorized by a hosted Workspace identity.

**Acceptance scenarios:**

- Connect to an authorized `wld` on another network machine, select one of its Projects, and run/review work there
  without accidentally reading or executing against the desktop's same-named path.
- Open a Session remotely, disconnect, and reconnect; observe its actual durable/live state and preserve its identity
  without duplicate turns or decisions. Execution lifetime follows the subsequently defined remote-host policy.
- Reject an untrusted host or unauthorized Project before exposing its data or performing work.

### Container hosting

**Scope and maturity:** Container packaging and an offline Kubernetes example are available. Cluster deployment is a
separate owner decision. The setup is work in progress and is not yet in the user documentation.

**Requirement: Run personal Workspace in a persistent container.** The owner builds a Linux image with Podman and runs
Workspace on a private Kubernetes server. Projects, `~/.wld` (including memory data), and `~/.agents` have separate
persistent mounts. Replacing the image keeps saved Sessions, device pairing, settings, skills, and registered Projects
when the mount paths stay the same. One Workspace instance writes this state. HTTPS and device pairing are required for
remote access. Deployment and image publication are deliberate owner actions.

**Acceptance scenarios:**

- Build the image, mount the three folders, and start Workspace behind a trusted HTTPS proxy. Pair a browser and
  register a repository from the projects mount.
- Replace the container with the same mounts and paths. Saved state and project files remain; an interrupted Agent turn
  waits for a follow-up message.
- Render the Kubernetes example locally with cluster resources and Flux configuration unchanged.

### Browser appearance and themes

**Scope and maturity:** Current dark identity. Light and custom themes and a theme picker are deferred.

**Requirement: A consistent dark browser workbench.** Workspace, Plan Review, and Code Review use the approved RunWield
brand colors and website typography: compact controls, a mint sidebar brand rail, blue selected context and actions,
and distinct semantic status colors. Browser appearance is independent of OS color preferences and the TUI theme.

**Requirement: Ready for future browser themes.** Browser colors are separate from layout, spacing, and typography. A
future light or custom token set replaces the dark set through the same browser theme renderer, including shared review
components, without restyling each surface. See the [RunWield Design System](../design-system.md#browser-themes).

**Acceptance scenarios:**

- Given a light OS setting or a light TUI theme, Workspace, Plan Review, and Code Review use the dark browser identity.
- Given an alternate browser token set supplied to the renderer, Workspace and review components use its semantic
  colors with their layout, typography, and component styles unchanged.

### Local Plan management

**Find current work in the registered Project.** Workspace shows the same saved Plans and Work Records as
other RunWield clients, even if a repository copy is stale or absent. Browsing leaves unimported files in the
checkout and shows an empty board when the Project has no saved Plans. Each Project shows its own saved work.

A user who tries to save or approve a Plan changed in another client sees a conflict. The browser keeps
any unsaved draft and lets the user refresh and review the current text. Restoring the draft still requires
resolving the conflict before saving. A Sequence keeps its child tabs and group decisions when the user
opens a related document.

**Scope and maturity:** Current local browser baseline.

**Requirement: Edit and navigate Plans safely.** `wld plans ui` opens a local browser board for the current Project.
The board shows Plans by stage, separates active, held, and finished work, and presents Epics as top-level cards with
child progress. A Plan opens for reading. A separate edit action lets the user make changes and save explicitly.
Refresh recovers an unsaved draft. Body edits keep Markdown usable from the CLI. Core can clear pre-execution
approval after a material edit; equivalent formatting keeps the approval.
Users open and edit imported drafts like new drafts. A saved Plan remains editable if its execution checkout is lost.
[Core execution and recovery](runwield-core-prd.md#execution-validation-and-recovery) governs whether work can resume.

Manual board moves record the owner's choices without claiming automated review or verification. Users can reflect
externally started or completed work, close without verification, or hold work. Failure and hold offer recovery or
resume. Plan, Epic, and filtered-view links survive renaming. Local links need a running Workspace, and sharing access
stays explicit. Lifecycle rules follow [Core Plan lifecycle](runwield-core-prd.md#plan-lifecycle). Child
navigation and cards within each status column keep the saved child order through filename changes. Desktop Plan Home
keeps Put on hold, Resume from hold, Mark as User Verified, and Close without verification when the local browser board
retires. The desktop action dialogs do not require a working Session.
Top-level board and sidebar priorities and dashboard activity-date sorting remain unchanged.

**Requirement: Browse without hidden Project changes.** Opening the board or a Plan leaves saved work intact
and never starts execution. Saved Plans stay readable when execution cannot continue. A notice explains the
problem separately from the Plan's status. The board keeps healthy Plans visible, names each unreadable
document, and shows the reason. See [Core Plan authoring](runwield-core-prd.md#plan-authoring-and-external-adoption).

**Requirement: A clean board layout.** The local board shows its W. logo and heading; the board embedded in a Project
shows only the board. View tabs and search share the header row, with search after the tabs. Columns use separators,
and an empty column shows one consistent empty message. Drag-and-drop feedback appears during the interaction.

**Acceptance scenarios:**

- Given healthy and malformed active Plans, the Board keeps healthy cards and names each malformed document with its
  parse explanation. Correcting or deleting a document clears its warning on refresh without repairing files during a read.
- Given a Plan opened from the board, when the owner edits its body and saves, the Markdown stays usable from the CLI
  and Core applies its approval invalidation rules.
- After importing a Markdown draft and removing its original file, the owner can still open and edit the saved
  Plan. A stale edit reports a conflict and keeps the draft.
- When the owner moves or manually closes work, the board records that choice without claiming verification; failure
  and hold offer recovery or resume.
- When a Plan or Epic is renamed, its existing links resolve and child progress stays visible.
- Changing the saved order of children with numbered and descriptive names updates their navigation order and
  preserves their links and status columns.
- Repeated board and detail reads leave the Project and worktrees unchanged. Unimported Markdown does not appear.
- If execution cannot continue, the board and detail show the reason without adding a status column. The notice
  stays visible when the workflow sidebar is closed. After the user resolves the problem, a refresh shows the
  current state.

### Shared Plan collaboration

**Protect shared work from stale updates.** A shared Plan stays locked against independent edits.
Maintainers can pull the shared revision, revise the Plan, and publish an update. If another maintainer publishes
first, RunWield rejects the stale push and keeps the user's saved edits.

**Scope and maturity:** Current self-hosted collaboration protocol. The container definitions are for testing; runtime
isolation for production hosting is deferred.

**Requirement: One share operation across clients.** The CLI and Desktop share through the selected Project’s Plan
owner. The owner uses its configured default Plan Server for the first share unless the caller supplies an override.
A retry continues on the original server with the original credentials, and an existing share keeps its saved
server. Today, signed-out users share encrypted Plans through reviewer and maintainer links. The target for a
signed-in user is encryption using their account key and association of the share with their profile. Account
sign-in and hosted profiles are future work.

**Requirement: Share review revisions with explicit access.** The self-hosted Plan Server supports encrypted Shared
Spaces:

- `wld plans share`, `pull`, `push`, and `unshare` run the review and publishing cycle;
- reviewer and maintainer links are distinct, and Plan documents hold no secrets;
- the browser supports comments, resolving and reopening, and Revision switching;
- one agreed shared review version, with clear publishing and unsharing actions.

**Requirement: One link through successive Revisions.** Reviewers use a stable browser link without accounts or local
tooling. Comments attach to selected text or the whole Revision and stay with that Revision. A maintainer pulls the
latest Revision and feedback into Planner or Architect, revises locally, and publishes the next Revision at the same
link. A maintainer link allows deliberate handoff to another maintainer. Publishing protects newer shared work from
stale local changes. Unshare deletes the remote content and returns the local Plan to independent use, with recovery
guidance if remote content is already gone.

**Requirement: Private content and visible retention.** The hosting service cannot read Plan bodies, comments, display
names, or annotations. Guidance distinguishes reviewer and maintainer links and explains their bearer access. When
expiry is enabled, users see when the Shared Space will expire. Operators receive setup, access, abuse-control,
retention, and backup/restore guidance in the [collaboration documentation](../user-documentation/collaboration.md).
Shared review follows [Core Plan review](runwield-core-prd.md#plan-review) and
[Plan lifecycle](runwield-core-prd.md#plan-lifecycle).

**Deferred:** public creation credentials and their rotation/recovery, signed multi-architecture image publication,
activity/audit feeds, Revision diffs, comment attachments, and closed-Space export.

**Acceptance scenarios:**

- When a client tries to share a new Plan on an older server, it reports that an upgrade is required and creates
  zero spaces. After upgrade, retrying a lost reply recovers the same space and links.
- When a share is deleted or expires, a delayed create with its original request ID leaves it deleted. Only the
  random ID remains on the server. A user can deliberately start another share with a fresh ID.
- Given a Plan with a pending or completed share, changing the default server leaves its original server and Shared
  Space in use. A client that supplies a different server to the Project sharing interface gets a refusal.
- Given a shared Plan, a reviewer following their link can comment and switch Revisions within that access, without
  receiving maintainer secrets.
- When the maintainer publishes a new review version or unshares, participants see that outcome, and repository
  documents stay free of sharing secrets.
- Given a shared Plan in the selected Project, pulling it by ID or name uses its saved server and returns its latest
  Revision and that Revision’s comments, even after the default server changes. Opening its maintainer link again
  refreshes the same local Plan. Opening the link in a Project without a matching Plan imports it and lets the
  maintainer choose its local name.
- Given a shared Plan edited in the selected Project, publishing by Plan ID sends the edit to its saved Shared Space
  and returns the previous and accepted Revisions. If the remote is ahead or the body is unchanged, the push creates
  zero Revisions. If the managed owner accepted the push but its reply was lost, retrying returns that same Revision.
- Given comments on an earlier Revision, publishing a new one keeps the same review link and leaves each comment with
  its original Revision.
- When a client asks to unshare, the owner supplies the saved Plan and Shared Space details for confirmation.
  Declining leaves the local and remote copies intact. Approval applies to the displayed server, space, revision
  and status. Another publication or a different binding requires fresh approval. If the space is already gone,
  the maintainer can confirm cleanup of the matching local binding and credentials. The local Plan keeps its content.
- Given optional expiry, the maintainer sees the expiry time; restoring a Shared Space from backup restores access to
  its Revisions and comments.

### Attention dashboard

**Scope and maturity:** Current.

**Requirement: Surface the owner's next consequential action.** The Workspace home is an attention-first queue across
registered Projects. It answers one question:

> What do I need to work on next?

It ranks work by workflow consequence:

1. **Pinned:** Sessions, Projects, Plans, or workflow items the owner pinned to find them easily.
2. **Needs You:** a current human decision or external prerequisite: an unanswered question, a Plan review, a Code
   Review, or an associated Agent stopped with unfinished execution, including a Pair checkpoint. Answering it removes
   the signal. Active TUI Sessions count without first being opened in the browser. Plan status, review settings, old
   repair flags, and Project diagnostics alone are not attention items.
3. **Ready to Continue:** Plans ready for work, paused workflows, ready child Plans, and other safe next actions.
4. **Recently Finished:** delivery workflows that published or that the owner abandoned, and completed non-delivery
   requests.
5. **Running Quietly:** work in progress that needs no decision.

Needs You has the strongest visual priority, and Running Quietly stays secondary. Projects, filters, Session
transcripts, Plan details, validation evidence, Work Records, and Project health stay explorable from the Dashboard.
Each row links to the Session or Plan where the owner acts; the Dashboard itself grants no approval or execution.

**Requirement: Readable sections.** Each section starts with the five most recently updated items, has a header button
to reverse the sort, and offers **Read more** and **Show less**. Sort and expansion survive automatic refreshes. Rows
show their update time, and finished rows also show their completion time. Row titles use the Plan name, or the Session
name for questions without a Plan; the secondary text gives the waiting reason and the next step.

**Requirement: Show the Dashboard before checks finish.** The first page shows all four attention cards in a loading
state. Verified rows appear as their checks finish, independently of other Projects and Plans. Counts stay marked
incomplete until checks finish. A section says "Nothing here" only after all its checks succeed. A failed check shows
an error with Retry and keeps verified rows. A failed refresh keeps earlier rows, labeled as not updated, until a
successful retry replaces them. When a Project cannot be read, the Dashboard says its list may be incomplete and links
to Project settings. Focus stays on a refreshed row, or moves to its section heading when the row is gone. The
Dashboard refreshes automatically while visible.

**Requirement: Observe workflow evidence without repair.** Dashboard and progress reads inspect checked local evidence
without source writes, lock probes, fetch, clone, or queued repair. Pending Plan facts are not ready-action or completion
signals. The Project diagnostic links to Plans for deliberate selection while healthy rows remain available. Progress
shows a pending/degraded notice when workflow authority is unavailable. It displays applicable saved delivery evidence,
not new remote proof; missing proof stays unconfirmed. Core owns
[publication proof and automatic recovery](runwield-core-prd.md#execution-validation-and-recovery).

**Acceptance scenarios:**

- Given two Projects with blocked, ready, finished, and running work, the owner sees what needs attention without
  opening each Project.
- Given a live question, Plan review, Code Review, or a Pair checkpoint, it appears in Needs You and links to its
  Session; answering it removes the signal.
- Given a ready Plan with old repair or review flags, it appears in Ready to Continue.
- When the owner pins work, it becomes easier to find and keeps its existing permissions.
- Given a slow read, all four cards appear at once as loading, and verified rows appear before unrelated checks finish.
- Given completed checks with no work, a card says "Nothing here"; given a failed check, it shows an error and Retry.
- Given more than five items, the five newest appear; reversing the sort and expanding survive refresh.
- Given a Project with thousands of archived Sessions, the Dashboard and sidebar open promptly and reflect newly
  completed work on refresh.
- Given pending Plan facts in one Project, the Dashboard reports incomplete workflow information and links to Plans,
  without treating those facts as actionable or hiding healthy Projects' rows. Progress shows the availability notice.
- Given attempt cleanup and an applicable saved publication receipt, progress retains established delivery without
  contacting the remote. Without applicable proof, it reports publication as unconfirmed, not completed or settled,
  even if saved document metadata says verified. It performs no repair.

### Personal usage and outcomes

**Scope and maturity:** Current personal owner Workspace reporting and usage settings. Core owns the
[measurement, consent, and delivery rules](runwield-core-prd.md#usage-measurement-and-export-id-prefix-core-usage).

**Requirement: Keep usage separate from attention and Sessions.** `/usage` is an owner-only sidebar destination. It does
not replace the [Attention dashboard](#attention-dashboard) or Session navigation. The report shows active days,
reported tokens, estimated USD cost, published changes, validation attempts, repair rounds, ongoing delivery, and
abandoned delivery, with Project, model, and backend breakdowns.

**Requirement: Report only authorized Project histories.** Each request resolves registered, enabled, available
Projects, then uses one Core query over their roots. Disabled, removed, unavailable, and unregistered Projects cannot
contribute totals or be queried by a crafted ID. Excluded registrations are named. Worktree aliases share one history
and one set of totals, with both registration labels visible. Filtering either alias reads the same history under its
canonical Project ID. A verified checkout move retains that history.

**Requirement: Make data completeness visible beside measurements.** Period presets cover 7, 30, and 90 local days; a
custom range has an inclusive start and exclusive end. The server supplies the host time zone and recorded-through
marker. Summary figures show exclusion counts and partial-day counts. A gap breaks the daily token trend; a covered zero
draws a baseline point. The readable daily table shows tokens, estimated USD cost, and **Data Complete** as **Complete**
or **Partial**, with gap reasons. Partial costs show a known subtotal or a dash, not a fabricated zero. Reported cost
stays separate from estimated cost, and neither claims to be a billing total. Pending measurements do not become final
spend; ongoing delivery is labeled as of the latest observation.

**Requirement: Link measurements only to verified destinations.** Project rows link to existing authorized Session and
Plan surfaces using canonical Project IDs and durable Session/Plan IDs. Repeated event links share one readable
destination. Missing or deleted targets leave totals readable without fabricated links. The page does not show a raw
event list or raw event download.

**Requirement: Keep Report and Settings as peer views.** `/usage` and `/usage/settings` share header underline tabs,
active-page state, and the compact 64rem content layout. The Report has a recording and export status strip from the same
server source as Settings. Direct links and browser Back preserve the selected route.

**Requirement: Show effective recording state and change only the global choice.** Settings lists each registered,
enabled Project's effective recording state and whether it comes from global settings, Project settings, or the off
default. The global toggle preserves other global setting fields and never writes Project settings. Project overrides
remain effective. Turning recording off does not hide history.

**Requirement: Manage destination consent without granting executable-code trust.** Settings shows missing, unapproved,
and approved exporters. Only host `wld install` can install or approve code. Approved exporters enable destination
creation. Each destination has its own Approved Projects, Credentials, Delivery status, and Destination tabs; tab changes
keep unsaved input. Long Project lists are searchable and scroll within their section. New Projects are not exported
until selected. Removing or disabling a Project changes Workspace access, not its Export grant. Allowlist edits preserve
grant roots unavailable in Workspace and show only their count. Browser requests use registered Project IDs and opaque
exporter identities; responses expose no root paths or package sources. HTTP requires explicit local-development consent
and a loopback address. Remote-backed personal resources make configuration unavailable on this host.

**Requirement: Keep credentials write-only.** Exporters declare their credential fields. Authenticated same-origin
requests save credentials through Core, outside settings files. Inputs are never prefilled, secret inputs are masked,
and successful saves clear them. Responses expose only configured state. Credentials do not enter browser storage, URLs,
rendered markup, diagnostics, or error text. Exporters with no declared fields have no credential form.

**Requirement: Show delivery facts as Core reports them.** Each destination shows pending, accepted, confirmed, delivery
unconfirmed, and rejected counts, sanitized codes, and the last attempt time. Refresh reads a new snapshot. Delivery
unconfirmed means remote presence is uncertain; it is not a workflow failure and cannot be resent. Credential correction
can resume items Core rejected for correction. Workspace does not calculate delivery eligibility or counts.

**Requirement: Confirm irreversible history and consent changes.** Shared accessible dialogs explain clear, revoke,
and endpoint or external-project changes before the write. Clear removes selected Project measurements and pending
payloads, not Sessions, Plans, worktrees, settings, or remote data. Revoke stops new sends. A new destination boundary
does not send old pending items. All dialogs state that a sent request cannot be recalled where applicable. Results show
per-Project clear failures and in-flight delivery. The Report remains readable after a clear, including a concurrent
clear from another process. While a clear is pending, the affected Project has no old rows and shows **Clear did not
finish** with **Retry clear**. Retry uses the existing confirmed clear action and works with recording off; viewing a
report never changes history.

**Acceptance scenarios:**

- Given an unpaired device, opening `/usage` leads to pairing and its API refuses the request.
- Given two enabled Projects with known usage, a period or Project filter returns Core's exact totals and daily buckets;
  the displayed zone and dates agree on desktop and phone.
- Given primary and worktree registrations, the report names both and counts their shared history once.
- Given disabled, removed, or unavailable Projects, their totals stay excluded; a crafted filter cannot read them.
- Given a covered zero day and a gap day, the trend and daily table distinguish them. The gap row says Partial and its
  cost is a known subtotal or a dash. Missing cost observations carry exclusion counts.
- Given active operations, their count appears as pending measurement without settled spend. Missing history has a
  readable empty state; loading is announced and request errors offer Retry.
- Given valid Session and Plan attribution, the Project row opens the authorized surfaces. Deleted or foreign targets
  have no link, and the measurements remain readable.
- Given a phone or keyboard-only user, filters and table disclosures are operable, wide tables scroll within the page,
  and home and Session navigation remain available.
- Given Report or a direct Settings URL, the active header tab matches the route. The Report strip and Settings show
  the same recording and export facts.
- Given an unapproved or absent exporter, Settings offers host instructions, not an install, approval, or destination
  creation control. An unknown or unapproved exporter key cannot create a grant.
- Given an approved exporter, creating a destination grants only explicitly selected Projects. A later Project stays
  unselected. Disabling an approved Project hides its root but does not remove consent; an allowlist edit keeps that root.
- Given several destinations and many Projects, each card keeps its active tab and draft input. Searching a checklist
  keeps approvals outside the visible results.
- Given a saved credential, only configured state returns to the browser. A malformed request that contains a secret
  returns a fixed error, and the secret is absent from responses, logs, settings, browser storage, and markup.
- Given successful, confirmed, ambiguous, or rejected deliveries, displayed counts and codes equal Core's snapshot.
  There is no retry-all or resend control.
- Given an endpoint or external-project change, confirmation starts a new Core grant boundary and old pending rows do
  not send. Non-loopback HTTP is refused; loopback HTTP needs explicit consent and a visible badge.
- Given clear or revoke while delivery is in flight, confirmation explains the limit and the result reports it.
  Clearing leaves Sessions, Plans, settings, and worktrees unchanged; the Report loads immediately afterward.
- Given a pending clear, the Report returns a readable response, hides that Project's old measurements, and shows a
  Project-specific notice. Concurrent clears do not expose internal error codes or hide stable Project totals.
- Given a stranded clear with recording off and no export running, **Retry clear** asks for confirmation and finishes
  the existing clear. The Report refreshes without manual file changes; recording stays off.
- Given global recording enabled and a Project override off, the global choice changes while that Project stays off.
  Project settings are unchanged, and new work in a Project without an override records through Core.
- Given an unpaired request, an invalid POST origin or CSRF token, or an unknown or disabled Project ID, the operation
  is refused without a write. Remote-backed personal resources return a readable configuration-unavailable state.

<a id="63-project-experience"></a>

### Project access and navigation

**Scope and maturity:** Current.

**Requirement: Confirm home and system Project roots.**

Add and relink inspect the submitted root on the server using Core's
[exact directory policy](runwield-core-prd.md#project-context-and-initialization). A classified root requires explicit
Continue/Quit consent before the registration transaction writes Project records or root evidence. The server returns
HTTP 409 `directory_confirmation_required` with warning text and an opaque acknowledgement bound to the submitted and
canonical root. Retry rechecks that binding. Responses do not disclose the server home or resolved absolute paths.

Both forms use the same accessible modal, initially focused on Quit, with keyboard containment, Escape dismissal, and
focus return. Quit keeps the entered form values and makes no registration change. Pending requests prevent duplicate
submission. Ordinary roots retain their existing one-request success contract. Existing Projects are not revoked.

**Acceptance scenarios:**

- Given an exact server home or a symlink to a listed root, add or relink returns confirmation-required with no writes.
  Continue registers or relinks once; Quit or Escape keeps the form and existing Project unchanged.
- Given a changed submitted root or retargeted symlink, an earlier acknowledgement cannot authorize the new target.
  Existing authentication, request-forgery protection, deduplication, and retarget conflicts still apply.
- Given an ordinary descendant of a listed root, add and relink need no folder acknowledgement.

**Requirement: Workspace reaches registered Projects.** For each registered Project, Workspace shows:

- registration and RunWield initialization health;
- active, held, failed, implemented, verified, and closed Plans;
- standalone and Plan-associated Sessions;
- PRDs, ADRs, Work Records, and related research;
- knowledge search;
- workflow, Git, validation, and recovery health.

Registering, disabling, and removing a Project change Workspace access and indexing; repository data, Plans, Work
Records, Session history, branches, and RunWield worktrees stay as they are.

**Requirement: Manage a Project from its settings.** Project settings opens from the registration alone, so the owner
can relink, change the status, or remove a Project whose root is missing or inactive. A new registration returns
the canonical Project ID and starts active. Its status is either active or inactive, independently of directory
health. Owners can reactivate an inactive Project. Removal deletes the Workspace registration and returns to
Projects. Adding the same checkout again recovers its Project ID, Sessions, and artifacts. Workspace
opens repository content when the Project is active and its root is available.
Project settings requests preserve caller-supplied HTTP headers in every standard browser header format, together with the
default JSON content type and owner CSRF token unless explicitly overridden by the caller.

**Requirement: Recover from failed Project requests.** Linking, relinking, and maintenance actions show pending and
failure feedback beside their controls. A rejected network request clears pending feedback, preserves entered paths,
and restores the controls for an explicit retry. Failures never navigate or claim completion, and a later successful
attempt replaces the failure message. Pending requests prevent duplicate submission of the same action.

The source desktop now implements the Project/Session part of navigation and headers below: one mounted sidebar,
independent recent lists, New Session, Project settings, collapse/resize preferences, and narrow overlay behavior.
The logo returns to the last Session or Projects when none exists. Dashboard, Plan grouping/navigation, and attention
additions remain the dashboard child.
Desktop Archived Sessions uses General / Archived Sessions tabs and bounded paging. Parallel bindings continue while
the selected Project/Session changes; navigation never changes another binding's execution context. Native lifetime,
preferences, menus, and their evidence limits follow [Desktop Workspace](#desktop-workspace).

**Requirement: Restore archived Sessions from Project settings.** Project settings has General and Archived Sessions
tabs. Archived Sessions lists archived names in pages, links to their conversations, and offers Unarchive. Unarchive
returns the same Session ID, transcript, and Plan Associations to ordinary history. Opening an archived Session keeps it
archived. Plan Session listings show archived links with their status. Archive changes require Project access and a saved Session from that Project. Archive semantics follow [Core Session continuity](runwield-core-prd.md#session-continuity).

**Requirement: Navigate without repeated startup work.** Home opens the Attention Dashboard; with no enabled Project, it
opens Projects. The logo returns directly to the last visited Session. Dashboard, Sessions, and Plan home share one
mounted navigation sidebar that keeps expanded Projects and scroll position. The sidebar is usable at once: registered
Projects load first, and each Project's recent Sessions load independently of Plans, other Projects, and the
Dashboard. Pending and failed reads keep New Session and existing navigation available and are labeled as pending or
failed. **Show more** loads the next five recent Sessions that are not already nested under a visible Plan; a failed
request can be retried without duplicate rows. A Project's Plan Board item stays active across its Plan Board, Closed,
and On Hold views. In browser tabs and installed apps, the navigation sidebar has no visible scrollbars. Long titles
stay within its width, and vertical scrolling and keyboard navigation keep all items reachable. An individual Plan
parse error keeps healthy Plans and Sessions available. The affected document has a compact named row linking to the
Project Plan Board, without a guessed lifecycle status or identity. Its independent warning button shows the explanation
on hover, focus, or touch; Escape dismisses it. Project-wide failures remain separate from document warnings.

**Requirement: Consistent headers and menus.** The hamburger menu left of the Workspace logo holds browser notification
permission with its current state and a link to the public documentation. The Workspace brand, main title, and Session
context tabs share one top-aligned header row. Session, Plan Review, and Code Review use the same header alignment,
borderless compact buttons, and menu styling at every width. Projects and Devices share Workspace-level header tabs.
Project rows open a child settings page with Back to Projects, root controls, and maintenance actions. Devices applies
across Workspace, and the current browser has a compact badge. On mobile, sidebar controls stay in the visible header
while the owner scrolls a Session or review and while the viewport resizes. Segmented selectors keep a steady footprint
and slide the highlight; sidebars open and close with subtle motion. Reduced-motion preferences apply immediately.

**Acceptance scenarios:**

- Given two registered roots and one unregistered directory, Workspace offers only the registered roots.
- When a Project is disabled or removed, Workspace access and indexing stop and its files, Sessions, branches, and
  worktrees remain. A removed Project leaves Projects, the sidebar, and the Dashboard, and its old settings URL stops
  resolving; adding its directory again rediscovers its Sessions.
- Given a missing Project root, its settings page opens and offers relink, disable, and remove.
- Given custom request headers as a `Headers` instance, tuple list, or record, Project settings requests
  retain those headers and the default owner CSRF token without changing the caller's request options.
- When a link, relink, enable, disable, remove, or rescan request loses its connection, the page shows a visible
  failure, retains entered values, and permits retry without automatic resubmission or navigation. HTTP errors retain
  the server explanation; successful retries navigate or show rescan diagnostics as usual.
- Given an archived Session, Archived Sessions lists it with paging and opens its conversation; Unarchive returns the
  same Session to ordinary history.
- Given a foreign Session or an unauthorized Project, an Archive or Unarchive request fails and the Session stays as
  it was.
- From a Session or its review, the logo returns to the last Session with the sidebar intact.
- With many saved Sessions, the sidebar shows its recent names promptly and Show more stays available.
- Given a malformed active Plan, healthy Plan and Session links still work. Its warning button shows the parser reason
  and location without following the Board link. Long names and multiline text stay within the sidebar and viewport;
  HTML-like text remains text. Even when every Plan is malformed, named warnings replace an empty-Project claim.
- Given a corrected or deleted document, a normal sidebar refresh updates or removes its warning without duplicate rows
  or detached tooltips. A Project-wide load failure instead shows the Project diagnostic and keeps Session navigation.
- In a browser tab or installed app, a long nested Session title does not cause horizontal sidebar overflow. A list
  taller than the window scrolls with wheel, touch, and keyboard input without visible sidebar scrollbars.
- In the installed mobile app, Dashboard and Session headers expose the navigation opener on initial render; opening
  it shows the Workspace menu, logo, and navigation while Project data is still loading. Packaged browser dependencies
  must work without access to the source checkout.
- Documentation in the hamburger menu opens `docs.runwield.dev` and leaves the active Session as it is.

### Installable app and alerts

**Scope and maturity:** Current live-page alerts. Web Push for closed or suspended apps, and Plan-ready and
interview-specific alerts, are deferred.

**Requirement: Install Workspace as an online app.** On supported browsers, Workspace installs from its HTTPS origin
(or localhost for development) with a RunWield icon, a standalone window, and the Dashboard as its start page. Device
pairing applies to everything the installed app opens. Workspace needs a live connection: a failed launch or
navigation shows a connection page whose **Try again** retries the original destination. A connection lost in an open
page shows a notice and keeps the page and its unsent text. The notice asks the owner to check their network, the
Workspace server, and Tailscale when used. Failed writes wait for the owner to retry them.

**Requirement: Deliver Session alerts on mobile and desktop.** Workspace shows an Agent-stop alert when Workspace holds
the [notification destination](runwield-core-prd.md#session-continuity), including after steering or answering a TUI-
or ACP-hosted turn from Workspace. Alerts keep arriving while the owner navigates to the Dashboard, another Session, a
Plan, or a review. Delivery uses the active service worker, with the desktop Notification API as a fallback, and
follows notification permission, shared notification settings, and focused-tab suppression. Tapping an alert opens its
Session. Restored history raises no alerts. Delivery errors are diagnosable and leave the Agent turn running.

**Acceptance scenarios:**

- Install from a phone or desktop browser and launch to the Dashboard or the pairing screen.
- Disconnect from the server and open a Session URL: the connection page appears. Reconnect and choose Try again: the
  same URL loads through normal authentication.
- Lose connectivity with a draft open: a retry notice appears and the draft stays. Reconnect: the notice clears.
- Send a message, navigate to the Dashboard, and receive the stop alert with a link back to that Session.
- Steer a TUI turn from Workspace: its stop alert reaches Workspace once. A later accepted TUI input returns the
  destination to the TUI.
- On a mobile browser without the Notification constructor, a permitted alert appears through the service worker.

### Browser Sessions

**Scope and maturity:** Current. Whole-history virtualization and active-turn size limits are deferred.

The desktop source client reuses the composer, timeline, question forms, and saved-list presentation for the
conversation subset: committed chronology/configuration, Activity/Thinking, supported commands, image bytes/previews,
unsent queue, steering, Stop, and reversible archive. Failed sends and navigation keep the open draft and images.
Desktop privately restores persisted drafts/images/queues after view or process loss as defined in
[Desktop Workspace](#desktop-workspace); it never sends restored input automatically. Browser refresh behavior below is
unchanged. Session context shows configuration; integrated Plan/Workflow context and reviews remain sibling work.
The desktop Project/Session navigation sidebar is separate from this Session context panel. Shared Core extraction
does not change browser HTTP URLs, authentication, CSRF, notifications, or review launch behavior.

**Requirement: A complete conversation timeline.** The owner creates, reopens, follows, and continues Sessions in
Workspace with the same conversation, Agent, and model as the TUI. The timeline shows:

- user and Agent messages, with Agent identity and handoffs;
- tool progress and structured output;
- live human interactions while the owner process is active;
- Plan review links and outcomes;
- execution and validation progress;
- cancellation, failure, and recovery;
- usage and Session status where useful.

Saved history and live events appear once, in chronological order. Activity groups hold consecutive completed tools and
Thinking between messages. Opening Activity keeps it open as events arrive, and its toggle opens or closes the Thinking
blocks; each Thinking block also toggles on its own. Shared conversation rules follow
[Core TUI conversation](runwield-core-prd.md#tui-conversation) and
[Session continuity](runwield-core-prd.md#session-continuity).

**Requirement: Workflow reports stay readable.** Every workflow tool appears as a prominent, fully expanded block whose
report, decisions, review notes, checklist, and outcome stay readable live and in saved history. A finished block shows
its final status. Workflow blocks have square corners, mint titles, and a mint left rail, distinct from blue user
messages; failures are red. System notices use a mint stripe and tint; warnings and errors use amber and red.

**Requirement: Choose a Project before the first message.** New Session shows its Project above the composer. The New
Session link uses the current enabled Project, then the Project last opened in this browser, then the first enabled
Project. While the draft is empty and no create request is pending, the owner can choose another enabled Project; this
opens that Project's New Session with its own draft and Agent and model defaults. Text, whitespace, an image, or a
restored draft locks the choice. An explicit Project route stays explicit, and a retry after a network error stays with
its original Project. After the Session is accepted, its Project is fixed.

**Requirement: Drafts and images survive.** The owner attaches, pastes, views, and sends images, including while the
same Session is open in the TUI. Unsent text and images survive a refresh and a failed send. An image the selected
model or backend cannot accept is rejected before the request is accepted, with the draft and previews intact; after
the owner fixes the model or image setup, one send is accepted.

**Requirement: A compact composer.** On desktop and phone, the unfocused composer is one row: the Agent mascot (per
[Core's setting](runwield-core-prd.md#agent-mascots)), Attach, the Agent, provider, model, and Thinking summary, and the
primary action. Focusing it reveals the full input and settings; moving focus between its controls keeps it open, and
leaving collapses it with text, images, selections, and queued messages intact. The history position stays put during
expansion. On phones, expanded settings show common selections without clipping, and the composer stays above the
on-screen keyboard. While a stoppable Session runs, an empty composer's primary action is **Stop**; text or an image
makes it **Send** or **Steer**. When the selected execution becomes busy, the end of the conversation
shows the shared dots loader and "Thinking...", which pauses for owner input and clears when Core is idle; saved history
shows no busy indicator. The composer's accessible name identifies a saved draft.

**Requirement: Session context in a sidebar.** The Session sidebar shows the active Agent, provider and model, and
Thinking at the top, following the active Session state. When a draft save or review submission attaches a new Plan, the sidebar follows it
at once and selects the Workflow tab once; progress keeps updating through execution and review. Workflow content uses
the Workflow tab as its heading and the sidebar as its scroll area, with an active stripe on the current step. At 900px
and narrower, the sidebar starts hidden and the owner can open it; the desktop preference returns when the window
widens. On a phone, the open sidebar fills the height below the header, its tabs and close control stay reachable,
arrow keys and Home and End move between tabs, keyboard focus stays inside the sidebar, and the covered conversation
returns in place on close. A queued configuration change shows as queued until it applies. The toggle keeps
its position, and the header keeps its height.

**Requirement: Commands match the TUI.** Browser command controls use the shared command catalog with the same Agent
defaults and override rules. Workspace offers navigation commands and leaves out TUI process controls (`/theme`,
`/quit`, `/exit`). `/plan-review` follows [Core Plan review](runwield-core-prd.md#plan-review).

**Requirement: Session lists are readable.** Session lists use the saved title, then the first user message; a command
is a valid first message. Sessions with neither stay out of the lists.

**Requirement: Archive conversations from history.** Each history row has Archive. Archive hides the saved Session
without waiting for or stopping any running agents. Pending archive requests are visible. A failed request keeps the
row with an error and retry guidance. The controls
work with keyboard and touch. Archived Sessions are restored from
[Project settings](#project-access-and-navigation).

**Requirement: Choose saved history or a running agent.** A saved-history view starts independent work when the owner
sends a message. **Start another agent** returns the composer to independent input without stopping the selected agent.
**Connect to running agent** finds reachable agents for this Session and lets the owner choose one. Workspace does not
automatically connect to the first agent. Live updates, questions, steering, and Stop target the selected execution. When Workspace already knows another agent is busy, it announces a warning without disabling the composer
or asking for confirmation. Discovery is not required before sending from saved history.

**Requirement: Work runs independently of the tab.** Closing a tab or losing the network leaves work running, including
[Background Tasks](runwield-core-prd.md#background-tasks). Task results can start a later turn. Reopen to read the saved
conversation or choose the live agent to see current work and answer pending questions. Replayed task results stay
history. [Pair execution](runwield-core-prd.md#frontend-engineering-and-pair-execution) uses the same timeline and composer;
a saved checkpoint survives refresh.

**Requirement: Server shutdown cancels local work before waiting.** Stopping the Workspace server cancels its active
Session turns and pending browser interactions before it waits for accepted operations to settle. The coordination
store stays open until settlement finishes. Shutdown does not wait for a browser answer.

**Requirement: Workspace stays current through repeated use.** Repeated visits to Sessions, Plans, reviews, and
questions show current content without a restart, and memory from completed work does not accumulate per visit. A slow
or disconnected observer receives the latest state when it catches up, and live work continues. This is not a
universal process-memory limit; memory use of live observation remains a targeted follow-up.

**Acceptance scenarios:**

- From New Session, the owner sees the Project above the composer on desktop and phone; with an empty draft, choosing
  another enabled Project loads its draft and settings. Typing locks the choice, and clearing the draft unlocks it.
- Given a failed Project read, the selector offers Retry; with no Projects, it links to Projects.
- Given a typed message and images, the draft and previews survive a failed send and a refresh.
- Given an attachment the backend cannot accept, the request is rejected with the draft intact, for new and resumed
  Sessions.
- Given a running Session and an empty composer, the primary action stops the work; typing turns it into Send or Steer.
- Given an active model turn or an unanswered browser question, stopping the Workspace server cancels the wait and
  settles accepted work before it closes the coordination store.
- Given a phone, the composer stays visible above the keyboard and the draft and history position survive closing it.
- Given a Session switched from Ideator to Planner, the sidebar follows the new Plan when the Session links to it,
  without a reload, on local and attached browsers.
- Given a finished workflow tool, its full report stays readable and its block shows the final status.
- Given two running agents for one Session, Archive removes the saved row without stopping either agent. Unarchive
  restores the same saved ID, history, and Plan links.
- Given an older saved view and another running agent, a send starts independent work without reload or waiting. A
  known busy state causes a polite composer warning and no confirmation.
- Given several live agents, Connect lets the owner select one. Messages, answers, and Stop reach only that execution.
  If it ends, Workspace reports unavailability without starting replacement work.
- Given a failed archive request, the row stays with an actionable error.
- Given a Background Task started from Workspace and a closed tab, the task finishes and its result appears in the same
  conversation on reconnection, with the draft and any pending interaction unchanged.
- Given several completed Background Task result turns, a later `task_completed` returns the Session to idle and the
  next message is accepted.
- Given many completed turns, the browser reconnects to the same Session, sees the complete saved output, and submits a
  follow-up once.
- Given a Pair checkpoint, it appears in the normal timeline and a later message in the ordinary composer resolves it.

### Session snapshot sharing

**Scope and maturity:** Undelivered Workspace capability. The existing Gist-based sharing path is not this capability.

**Requirement: Share an explicit, read-only snapshot.** `/share` in Workspace previews committed Session history before
creating an anyone-with-the-link snapshot. The preview makes the content being shared explicit. A TUI connected to
Workspace uses the same sharing flow. Each Session has at most one active snapshot. It includes committed user and Agent messages and completed tool calls in collapsed,
expandable groups with their original tool headers. Model thinking and temporary live waits stay private.

**Requirement: Owner-controlled publication and access.** Later Session activity stays private until the owner updates
the snapshot. An update replaces its content at the same link. Rotating the secret creates a new link and disables the
old one; revocation disables sharing while preserving the original Session. The link grants access only to the
snapshot, not control of the Session, its Project, or live activity. Existing Workspace hosting and network boundaries
still apply. Team identity and collaboration controls remain separate future scope.

**Acceptance scenarios:**

- Given a private Session, when the owner previews and creates a snapshot, its link shows the previewed committed history
  read-only, with tool groups collapsed and thinking omitted.
- Given an active snapshot, when the original Session receives another message, the shared copy stays unchanged until
  the owner explicitly updates it; the update keeps the same link.
- Given a shared link, rotating it disables the old link, and revocation disables the active link without changing the
  original Session.
- Given a TUI connected to Workspace, `/share` uses the same preview, snapshot, update, rotation, and revocation flow.

**Proposed Domain Language — Shared Session Snapshot:** The one active, revocable, read-only copy of committed Session
history published by its owner through a bearer link. It changes only on explicit update. Affected terms: Workspace,
Session, Session Transcript, and Session Control. The source Session remains private and authoritative; snapshot access
confers no Session Control or Project access. _Avoid_: shared Session, public Session, live Session link, collaborative
Session. This term remains proposed until the capability ships.

### Session export

**Scope and maturity:** Undelivered browser capability. Output-format choices are deferred to its implementation work.

**Requirement: Download a Session from the browser.** The owner can export a Session through its actions or `/export`
and receive a browser download. Export keeps the existing Session available and preserves its workflow state. This is
an owner download, separate from publishing a shared snapshot.

**Acceptance scenarios:**

- Given a saved Session, when the owner chooses Export or invokes `/export`, the browser offers its exported
  conversation as a download and the original Session stays available.
- Given a canceled or failed download, the original conversation, draft, and workflow remain intact.

### Document reader

**Scope and maturity:** Current.

**Requirement: One reader for every durable document.** One shared Markdown reader serves Plans, PRDs, ADRs, Work
Records, Epic artifacts, and reports from every read-only entry point: Ideator review prompts, Session artifacts in
Workspace and the TUI, Search, and the `wld plans read` and `wld wr read` commands. It has its own full-window logo and
title header and one Contents header. Opening a document shows loading feedback until it is ready. A Session launch
returns with **Back to Session**, a Search launch with **Back to Search** (keeping its query and filters), and a local
launch with **Close**. A Search launch creates no Session or artifact registration. Feedback stays in the owning
Session interaction. In the TUI, Alt+] lists registered artifacts
and opens the selected one in this reader.

**Requirement: Comfortable on phone and paper.** Contents starts collapsed on small screens and uses the same panel
control as Plan and Code Review. Print / Save PDF produces a complete, paginated light rendering with readable Mermaid
diagrams and without navigation or review controls, independent of scroll position and dark mode. Browser waiting
states use one consistent dots indicator. Linked source files open with compact line spacing; long files
scroll within the reader.

**Requirement: Callouts render as callouts.** Plan Review and the reader show Markdown WARNING, NOTE, and TIP alerts as
amber, blue, and teal boxes with an icon, a kind label, and the author's bold title. They use the theme's semantic
colors, wrap on phones, and keep a visible box and label on paper. The Markdown stays as written, and annotations on
callout text stay attached. The Changes view shows callouts as plain quotes; styled callouts there are deferred.
Callout authoring is owned by [Core Plan authoring](runwield-core-prd.md#plan-authoring-and-external-adoption).

**Acceptance scenarios:**

- On a slow connection, opening a document shows loading feedback, then the document.
- On a phone, a document opens with Contents closed; the owner opens Contents, selects a heading, and returns to the
  document.
- An Ideator PRD review, a Session artifact, and a `wld plans read` command show the same reader with different return
  actions.
- Given a Session reference to a Plan or Epic artifact, the reader opens the owning Project's saved document even if
  there is an older delivery copy in the checkout. If the saved document is missing, the reader reports it unavailable.
- From Search, the reader returns to Search with its query and filters.
- Given WARNING, NOTE, and TIP callouts, each shows its icon, label, title, and text on desktop, phone, and paper.
- Given an annotation on callout text, it keeps its selection through View, Edit, and feedback.

### TUI and phone continuity

**Scope and maturity:** Current required journey. The shared authority is
[Core Session continuity](runwield-core-prd.md#session-continuity); these are its browser and phone journeys.

**Requirement: Choose how to continue when changing screens.** An owner can leave the TUI open, open the same Session
on a paired phone, and start independent work from saved history. On returning to the TUI, the owner uses `/resume` to
read saved changes. An open conversation does not refresh automatically after another agent saves. In Workspace the
owner can instead connect to a particular running agent to follow progress, steer, or answer its pending question.

**Acceptance scenarios:**

- Given a TUI left open, continuing the same Session from a paired phone does not require closing the TUI. Reopening
  reads the saved conversation, including changes from the phone.
- Given a long history or a completed Plan, a follow-up from either screen proceeds without loading all older messages.
- When the browser disconnects, work continues. Reopening reads saved progress and keeps the draft; connecting to a
  reachable agent restores its current live activity.
- When the process behind a live question has stopped, the owner sees that the question needs a retry. Workspace does
  not invent an answer or start replacement work.

### Browser Plan review and workflow

**Scope and maturity:** Current. Shared rules come from [Core Plan review](runwield-core-prd.md#plan-review),
[Plan lifecycle](runwield-core-prd.md#plan-lifecycle), and
[execution, validation, and recovery](runwield-core-prd.md#execution-validation-and-recovery).

**Scenario ID prefix:** `WS-PLAN`.

**Requirement: Review the current Plan and keep explicit execution choices.** From Workspace, the owner reviews, gives
feedback, approves for later, or approves and runs the current Plan:

- **Approve & Run** approves the Plan and authorizes the current Session to proceed through readiness, execution, and
  Workflow Validation.
- **Approve for Later** saves the applicable Core approval for the Plan type and waits for a later decision.
  No execution or slicing starts.

Only Approve & Run authorizes execution for the current Session. The toolbar shows the intended Git target and who
merges beside the approval controls, including the selected child's policy in a Sequence. Non-Git work has no target
line. Refreshing a live Plan review loads the current saved text and delivery policy. A Sequence refresh includes all its members. Refreshing a live Code Review regenerates the diff from its
original comparison in the current worktree. Each tab's decision applies to the version it displayed, including when
the TUI or an ACP client opened the review. Concurrent standalone reviews keep each tab's authorized Project and Plan
for page loads, reloads, and decisions. If the displayed revision has changed, the tab must refresh before its
decision can be accepted. When the reply to a live Plan decision is interrupted, retrying the same decision from the
open tab reuses the request ID. A changed decision or displayed revision starts a new request. A review request that
supplies an approval value must use a boolean. Malformed values leave the Plan and live review unchanged. Feedback
and review chat may omit approval.

**Requirement: Full-window review.** Plan and Code Review replace the Workspace shell with the full-window review
layout: their own toolbar, Contents or Files on the left, and Annotations or chat on the right. Plan Review uses
Contents and Versions tabs. Code Review uses one Files panel. Its List options menu can group files by kind or by Git
status, or show the ungrouped tree. Git status grouping appears only when the status belongs to the displayed comparison.
Arrow keys move through the focused Files tree. Marking a folder Viewed or Not viewed updates its descendant files. The right
sidebar header holds its Annotations and chat tabs and the collapse control in one row. After a successful decision in Workspace (approval for later, approval to run or
decompose, or no-chat Code Review feedback), the owner returns to the originating Session in the same tab. Plan review
and Code Review chat stay on the review page. A failed decision keeps the review open. Standalone reviews keep their
close-tab or auto-close behavior after a final decision.

**Requirement: Review layouts fit the screen and the owner's preferences.** Code Review remembers the owner's last Split
or Unified view in this browser. Both layouts and Guided Review wrap long lines. Validation-time Code Review opens
with chat when available; no-chat review starts with the right sidebar collapsed and opens it at the first annotation.
A later manual collapse holds until an explicit question submission reopens Plan review on Planner. Plan review selects
chat when the sidebar opens.
At 980px and narrower, Files in Code Review, and Contents and Annotations in Plan Review, start collapsed; each opens from the toolbar, fills the
workbench below the header, and opening one closes the other. The compact Plan Review header keeps the title, approval,
and the View, Edit, and Changes controls, with execution and annotation tools in menus. On a phone, the Plan fits the
screen with its actions reachable, and the Code Review diff stays readable below its file list.

**Plan content comes first.** Plan Review uses Wide when no valid width preference is saved. Standalone review
keeps saved width choices. Workspace review uses the full document width. View starts with Plan details collapsed.
Users can show or hide the details and edit the full Markdown body. On phones, document actions sit above the title.

**Requirement: Plan-relative links.** Plan Review resolves relative document links from the reviewed Plan's directory,
including nested child Plans and each Sequence tab. In a live Sequence review, a tab's context link reopens the
Markdown shown in that tab, and links to its saved companion documents use the same Plan and revision. If the
saved Plan changed, the owner can refresh the review and reopen its companions. This applies in Workspace and
standalone Plan Review. Project-root source references remain project-root references, and linked-file reads stay
inside the reviewed Project.

**Requirement: Read the displayed comparison.** In standalone and validation-time Code Review, reads use the captured
old and new Git objects for the displayed revision. An unrelated checkout cannot supply the bytes. Patch-only reviews
retain text diffs and feedback. An earlier tab cannot read a later revision. The ordinary diff offers a clickable minimap
with change and line-comment marks; Auto hides the map when it is not useful, and Always and Off override Auto on desktop.

**Requirement: Read and discuss changes in Guided Review.** The guide uses one vertical scroller. J and K step between
chapters while the guide has keyboard control. Code links reveal files and line ranges. Viewing all current files in a
chapter checks Reviewed; unchecking a chapter does not clear its files' Viewed marks. Reviewers can comment on selected
overview or chapter text or add a global comment. The same annotation carries the quote, chapter, and attached pictures.
Cmd/Ctrl-click a token to look up definitions on the selected diff side. Back returns to the guide with its reading and
comment state intact. The guide does not reattach old quotes to new prose.

**Requirement: Compare images and semantic changes locally.** The ordinary diff offers side-by-side, swipe, onion skin,
and Highlight differences for supported images, and Image/Source for SVG. Git LFS previews use verified local objects
without downloading them. Supported source files can show semantic changes such as a moved and edited function, computed
by a local worker. Each file can return to the ordinary diff. Missing bytes, unsupported files, and analysis failures keep
the applicable text or binary fallback and review actions available.

**Requirement: Chat in the review.** Plan review and validation-time Code Review select chat by default and use the
shared Review Queue. All available context types are included automatically: Plan annotations, file annotations,
images, direct edits, and question answers; Code Review annotations, attachments, and edit suggestions. Each type shows
its count and an X. X excludes that type from the next send without deleting its items. Send and its keyboard shortcut
accept a message, included queued context, or both. Sent items leave the queue; excluded items remain and return to
included after a send. Working or unavailable chats stay disabled.

The Annotations pane lists and edits notes. With chat available, these surfaces have no Send Annotations, feedback
decision, or attach-to-chat button; chat Send does not close the review. Without chat, the existing feedback button
remains. Standalone Code Review (`wld review`) is unchanged.

Planner and Architect can reply without revising under [Core Plan review](runwield-core-prd.md#plan-review). In Code
Review, Engineer can reply, edit code, or both under [Core's patch identity rule](runwield-core-prd.md#code-review-gate).
The same review and conversation stay open across turns.

**Requirement: Warn before approving conversation without a revision.** If an owner turn completed after the latest
Plan revision in this review, Approve & Run, Approve for Later, or Approve & Slice shows three choices:

- **Ask Planner (or Architect) to update the Plan** sends a fixed request to record the conversation in the Plan.
- **Approve as is** continues to the existing open-questions confirmation and approval.
- **Cancel** keeps the review open.

The warning does not appear when the latest turn produced a revision. Queued input still goes with approval.

**Requirement: Answer Plan Questions in place.** A valid `wld-question` fence appears as one question card in its Plan
section, with Yes/No, text, or multiple-choice controls. Multiple choice includes Other with free text. The form marks
the recommended answer but does not select it for the owner. Invalid blocks remain readable code with a parse-error
note. Answers survive a reload of the same Plan revision; answers for removed question ids are dropped after revision.

Answers queue automatically under their own type. Every available question submit button shows the same pending count:
**Submit Answer** for one, **Submit 2 Answers** for two, **Submit 3 Answers** for three, and so on. Blank text, blank Other,
unanswered questions, and unchanged sent values do not count; No does. Clicking any button sends all answered, unsent
questions in one conversation turn under “Question answers”, including answers excluded from normal chat. Sequence
reviews collect answers across all tabs with each Plan's identity intact. Composer text and other queued items remain
unsent and intact.

Starting submission opens the right sidebar on Planner before waiting, including after manual collapse or viewing
Annotations; on compact screens it closes Contents. Planner's working and error states remain visible. Accepted values
show **Answer sent** and are omitted from later chat sends. While the Agent works, question submit buttons are disabled.
Edits and new answers entered during that turn stay queued; failed submissions preserve all unsent answers for retry.
Editing a sent answer queues its new value, while chosen answers remain available for approval.

Before approval, open questions still trigger the existing confirmation with their count and recommended answers.
Cancel keeps review open. Approval follows [Core's question resolution rules](runwield-core-prd.md#plan-review). A
no-chat fallback includes answers in Send Annotations. No bundled Agent writes question blocks; local Planner
instructions can opt in.

**Requirement: Repair code inside the open review.** A Code Review turn keeps the same review screen and conversation.
A Git-backed reply-only turn reopens with the same diff and no CI rerun. A changed patch keeps the screen through repair
and the required CI rerun; automatic AI review does not resume. The Agent's reply and the current changes appear in place,
with chat history, the selected file, diff collapse choices, the Guided Review or diff mode, and collapsed guide
sections intact. Guide prose from an earlier revision is marked as such until it is regenerated. Long turns keep their
live updates; waiting for a reply or refreshed review has no fixed send deadline.

**Requirement: One Plan-centered workflow surface.** Once a Plan exists, its Plan home brings together:

- Plan content and related PRDs, ADRs, research, and Work Records;
- associated Session activity;
- review and feedback;
- readiness and execution authorization;
- execution progress and affected files;
- validation, AI review, Guided Review, and repair activity;
- worktree state and changes;
- failure details and recovery;
- confirmed publication or deliberate abandonment, with the applicable Work Record.

Plan home and the Session Workflow sidebar show the same presentation: ordered stages with the active step marked, the
blocker, the next action, and the proven working Session link when one exists. Sessions can link to Plan home.
Plan home never links back to itself as a workflow action. Step descriptions explain the work,
proven results, waiting user actions, and available errors; Publication describes the confirmed phase and any recorded
failure. Code Review follows AI review, then Publication. Ready-for-work
Plans show Planning as complete and Execution as next. Plan home uses the shared navigation sidebar and title header,
with Contents starting collapsed and Contents and Workflow controls on one row.

**Requirement: Continue Plans from Workspace.** Plan home finds its working Session from saved Plan associations.
Actions follow the current workflow and Session state:

- an idle draft offers **Resume planning** and **Review Plan**, even without a working Session. Resume planning opens a
  conversation with Architect for an Epic or Planner for a Sequence or Planned Change. The Agent asks before editing.
  Review Plan opens the saved Plan without starting an Agent turn. An Epic review shows the parent; a Sequence review
  shows the ordered family. Opening either action does not approve, split, or execute the Plan;
- a draft Epic or Sequence with children offers **Open a child Plan** between the two actions. Children appear in saved
  order. Opening a child stays in the same Project and does not change Plan or workflow state;

- interrupted execution continues in its existing worktree and transcript segment and proceeds into validation;
- paused validation resumes at its saved phase in the existing worktree, as `/load-plan` does, with pause reasons
  shown and later questions and Code Review answerable in Workspace; live progress replaces the paused display;
- an Epic ready for decomposition opens Slicer;
- a held Plan offers **Resume from hold**, runs the worktree and staleness checks, rejects a stale Plan revision, and
  restores its previous stage after the owner confirms any warnings;
- an approved Plan without a working Session, or an idle Plan approved for later, offers **Review Plan**, which opens
  the saved Plan in the shared review with no Agent turn and reuses its review Session on repeated requests.
  When an idle Sequence already has a saved Run, Review Plan opens the current Sequence for a new decision;
- running and completed work offers navigation.

Each action is an observable operation with its questions, review links, cancellation, progress, and errors shown beside
it, including on mobile. A repeated delivery of the same request starts one operation. Live questions and reviews belong
to the Plan that owns them and take priority over starting new draft work. A changed revision, an unrelated Session, or
an unfinished worktree reset cannot start the requested action. Workspace asks before taking over a Plan writer.
Workflow recovery follows [Core workflow
completion](runwield-core-prd.md#workflow-completion-and-automatic-recovery).

**Requirement: Delivery evidence in the Session.** After confirmed delivery, the Session shows a compact evidence card
that separates mechanical checks, AI review, Code Review, the owner's verification, publication confirmation, and Work
Record creation. The TUI summary uses the same facts. Review policy is labeled as policy; the card shows only reviews
and verification that occurred. The checked candidate and the delivered commit are shown separately. The Delivery
Report opens in the shared reader. The mechanical checks row names the saved log paths. Run and repair counts
include only recorded runs and repairs. Use `wld plans report <plan>` to read the same report without the Session. A failed Work Record keeps the delivery confirmation and offers **Retry Work Record**, with an explanation
that backfill regenerates missing or failed records across completed Plans. On narrow screens, identifiers wrap and
every action stays available.

**Requirement: Recover a submitted Plan review.** Workspace acknowledges the individual or Sequence decision after
the Plan owner records it. An answer belongs to the original Project, Session, Plan, displayed version, and review
operation. After reconnecting, Workspace can recover the accepted answer even if the Session died before replying.
The original Session resumes the workflow from that decision. If the attempt already started, it continues the same
attempt. Approve for Later leaves the Plan ready for a separate Run action. When the owner cannot verify acceptance,
Workspace preserves the draft and shows the current review.

**Acceptance scenarios:**

- Given a Plan Review with no saved width choice, it opens Wide with Plan details collapsed. The owner can
  show or hide the details without changing the Plan, and Edit opens the full Markdown body.
- Given a saved Compact or Default width, standalone Plan Review keeps that choice.
- Given a Plan with a Plan Question in a section, the owner answers it there and reloads; the same answer is restored.
- Given annotations and question answers, chat is selected and each type has an included queue chip. X on annotations
  excludes only those notes from the next send and keeps them on the Plan; answers still go to the Agent.
- Given included queue items and no typed message, Send works. After a send, sent items leave the queue and excluded
  items remain, included for the next send.
- Given one, two, or three pending answers, every available question submit button shows Submit Answer, Submit 2
  Answers, or Submit 3 Answers. A No answer counts; blank text and blank Other do not.
- Given answers in several blocks or Sequence tabs, clicking any question submit button sends them together once,
  preserving each Plan's identity. Composer text and other queued context remain intact, even when answers were excluded
  from normal chat. Accepted values show Answer sent and are omitted from the next chat send.
- Given a collapsed right sidebar or Annotations selected, question submission opens Planner and shows working status
  immediately. On a phone, it closes Contents. A second click while busy cannot start another turn; edits and new
  answers made during work remain queued after completion. A failed request displays its error and preserves the batch
  for retry.
- Given chat is available, the Annotations pane has no send or attach-to-chat button. Without chat, Send Annotations
  remains available.
- Given a reply-only turn after the latest revision, each applicable approval action offers Ask the Agent to update,
  Approve as is, and Cancel. Ask sends the update request; Cancel keeps review open; Approve as is continues to the
  open-questions confirmation. A revision turn clears the warning.
- Given an Agent error or canceled turn, the error appears and the same review becomes available again. Canceling the
  review itself does not reopen it.
- Given question-answer feedback, Planner can record the decision in the affected section, remove the answered block,
  and present the revised Plan in the same review loop. Answers for removed ids no longer appear in the draft.
- Given an open question, either approval action warns with the count. Cancel keeps review open; confirmation saves
  the resolved Plan under Core's approval rules.

- Given a Workspace Plan review, chat replies and revisions stay on the page. Approval returns to its Session in the
  same tab. Code Review chat stays on the page; approval or no-chat feedback returns to its Session. A failed decision
  stays in review.
- Given standalone Plan Review tabs open for different Projects, each tab loads and reloads its own Plan. Approving
  either Plan leaves the other Plan's status unchanged and its review available.
- Given two Sequence tabs with a `context.md` and `validation.md` of their own, each link opens the selected Plan's
  document. If the selected Plan changes while the review is open, its context link still shows the displayed
  Markdown and its validation link asks for a refresh. After refresh, reopening the link shows that Plan's saved
  validation.
- Given a live Plan review that requires recovery to verify its saved source, Workspace shows the recovery reason and
  offers to reload the same review. The Session continues waiting. Repeating the same submission returns the original
  recovery outcome, and a fresh submission can proceed when Workspace can verify the saved source again.
- Given the managed owner saved a review decision before the connection dropped and the live interaction has ended,
  repeating the same answer returns the original acknowledgement, even if the Plan has since advanced.
- Given the reviewed revision or any answer content differs, or the saved operation lacks evidence of the exact committed
  answer, Workspace asks the user to reopen review and leaves the Plans as saved.
- Given a Code Review with committed, staged, unstaged, and untracked files, grouping by Git status shows all four
  groups. Selecting a file opens its diff. The grouping stays selected when the reviewer reloads the page.
- Given concurrent edits to the reviewed worktree, [Code Review reload](./runwield-core-prd.md#code-review-gate) shows
  the current diff. An earlier tab cannot approve the changed diff.
- Given a nested child Plan with a relative link to a saved document, the link opens the document in standalone
  and Workspace review without changing the pending review.
- Given a rename, the preview uses the old path on the old side and the new path on the new side. A symlink or an
  earlier revision cannot supply source bytes.
- Given a guide file and an off-diff definition, the definition opens at its line. Back restores the guide position.
  Selecting a quote and adding a picture produces one annotation in the guide and the Annotations panel.
- Given a supported move and edit, the built reader draws the change. If the grammar fails to load, the ordinary diff
  still accepts comments.
- Given a Plan changed since the review opened, approval shows the changed content first.
- Given the same approval click delivered twice, the action runs once; Approve for Later starts no execution.
- Given a live review receives a nonboolean approval value, the request fails without changing the Plan or consuming the
  review; a subsequent valid decision still succeeds.
- Given a saved Epic in review, two message-and-reply rounds with Architect stay on the page, and explicit review
  actions still decide the review.
- Given Unified selected, a reload keeps Unified with Annotations closed; the first note opens Annotations and a later
  manual collapse holds.
- Given a narrow screen, Files starts closed, its toolbar button opens it, and long lines wrap in Split and Unified.
- Given validation-time Code Review with chat, chat is the default view. Annotations, attachments, and edit suggestions
  appear in the Review Queue included by default. No attach-to-chat or feedback-decision button appears.
- Given X excludes Code Review annotations, the next Send omits those notes without deleting them. Other included types
  still go to Engineer; excluded notes are included again for the next send.
- Given a Git-backed Code Review question and no patch change, the reply appears with the same diff, viewed files,
  collapse choices, guide state, and chat history, without CI progress or navigation away from review.
- Given a completed patch change in Code Review, CI runs and the reply and fresh diff arrive in the same conversation,
  with the selected file, collapse choices, and guide state intact. AI review is skipped.
- Given an idle Plan approved for later, Review Plan opens a live review; Approve & Run starts execution in that
  Session.
- Given an approved Plan with no Session, Review Plan creates one review Session; repeated requests reuse it.
- Given an idle Sequence with a pending Run, Review Plan displays its current family in the shared review.
  Choosing Later or sending final feedback leaves the previously authorized child unstarted.
- Given interrupted execution resumed from Workspace, file tools write in the saved worktree and completion continues
  into validation.
- Given a Session reused for a second Plan, opening the first Plan shows only its own questions and reviews.
- Given a held Plan, Resume from hold shows worktree warnings, rejects a stale Plan revision, and restores the previous
  stage after confirmation.
- Given a Plan home opened without a Session parameter, the working Session and the eligible next action appear.
- Given a revised Plan review, reloading its URL reconnects to the latest review interaction.
- On mobile, **Answer agent** closes the workflow sidebar and shows the live question in the Session.
- Given a reopened Session after delivery, the evidence card remains. A Code Review approval without verification shows
  **Human verification: Not recorded**, `codereview` Never explains its stored `none` policy, and a failed Work Record
  can be retried without new execution or publication.
- Given an internal failure, the workflow stays active while RunWield repairs it, outside Recently Finished.
- **WS-PLAN-1:** Given an idle draft with no working Session, Plan home offers draft actions after progress loads. A
  finished Plan without a Session has no action card. Sessions still link to Plan home. Live review and question links
  take priority over draft actions. Desktop uses the same priority and opens the destination in its own window.
- **WS-PLAN-2:** Given an imported Epic or fresh Sequence or Planned Change, Resume planning opens its associated Session
  with Architect or Planner and asks before editing. A safe idle Session can be reused. Retrying the same request does
  not create another Session or turn. The desktop client uses the same continuation rule.
- **WS-PLAN-3:** Given an idle draft, Review Plan opens the current saved text at its revision, without a model turn or
  approval. A stale answer cannot approve. An explicit later decision follows Core's approval rules. Desktop opens
  the same review composition and returns to the working Session after Approve for Later.
- **WS-PLAN-4:** Given a draft Epic or Sequence with children, the picker shows saved order. Cancel stays on the parent;
  choosing a child opens its Plan Home without a workflow operation in either desktop or browser. Childless drafts
  have no picker.
- **WS-PLAN-5:** Given stale input, a conflicting Session, a declined takeover or a missing worktree, Workspace starts no
  unauthorized work and keeps the saved Plan. A refused action or missing destination shows a recovery message next to
  the action. Accepted actions open the returned Session or live review. Desktop applies the same checks and resolves
  a lost action reply without replay.

### Durable knowledge search

**Scope and maturity:** Current. Search opt-out, research retrieval, full Session Transcript search, and history filters
are deferred.

**Requirement: Retrieve eligible knowledge with scope and confidence visible.** Workspace Search offers a quick-search
dialog and a full results page across enabled registered Projects. Both use the same query, Project and type filters,
ranking, pagination, and result identity. Results identify their Project and content type. Exact document or Session
Names rank first, then title and heading matches, then body and first-message matches; recency breaks ties.

Searchable sources:

- current Plans;
- PRDs and ADRs;
- current approved Work Records;
- `docs/design-system.md` and applicable domain-language documents;
- Session Names and each Session's first user message, for owner navigation.

Before showing or opening a result, Workspace checks the Project and the current source. One Project's indexing failure
leaves other Projects' results and other Workspace views working. RunWield's own writes appear in search promptly, and
external edits appear after a background scan. Search filters leave Project settings unchanged.

**Requirement: Index knowledge without preparing its sources.** Search reads existing checked authority and follows
[Core passive Plan inspection](runwield-core-prd.md#plan-authoring-and-external-adoption). It may update its own derived
index and status, but not Plan or runtime sources. ID-less Plans stay out of durable-ID search without adoption.
Pending canonical Plan authority prevents uncertain Plan facts from being indexed or returned as current evidence;
a primary copy is not a fallback. The affected Project keeps a safe status message, and healthy Projects keep results.
Each query reuses its catalog only within that query and checks current source eligibility before returning results.

Work Record results show the summary, Project, source links, completion confidence, and notices, so the owner can tell
RunWield verification from user attestation, closure without verification, and done-enough Epics. A completed PRD,
old Plan, or Work Record is history; it is not proof that a current journey works. Record generation and confidence are
owned by [Core Work records](runwield-core-prd.md#work-records).

**Acceptance scenarios:**

- Given two Projects with same-named artifacts, results keep their Project and type, and both search surfaces show the
  same order.
- When a source changes, disappears, leaves its registered root, or becomes ineligible, search and its links show the
  current state before the next background scan.
- Given a document added during indexing, search finds it when its requested refresh completes.
- When one Project cannot be indexed, healthy results and the failed Project's status stay visible.
- Given a Plan without an ID, search skips it, leaves its file as it is, and returns the Project's other results.
- Given pending canonical Plan authority, indexing and query-time source checks withhold uncertain Plan facts, show
  the affected Project's status, and retain healthy Projects' results without migration, fetch, or repair scheduling.
- Given repeated indexing and searches, only the search service's derived index and status may change; Plan bytes,
  runtime sources, ignore rules, writer-lock paths, refs, and worktrees stay unchanged.
- When the owner opens a Work Record, the shared reader shows current content and returns to Search.
- When an Agent retrieves planning knowledge, it receives durable artifacts; Session entry text stays owner-only.

### Device pairing and remote trust

**Scope and maturity:** Current.

**Requirement: Authorize devices explicitly and allow revocation.** A private network is required, and device pairing
authorizes each browser:

- bootstrap approval is short-lived and intentional;
- paired browsers and installed apps stay authorized across launches and Workspace restarts; a saved pairing page
  returns an authorized device to the Dashboard;
- Workspace lists paired devices and revokes them; revocation or cleared site data requires a new pairing;
- every browser action uses the same device permissions;
- other websites, including sites open in a paired browser, cannot act on the owner's Workspace;
- non-loopback access uses TLS, through RunWield or a documented trusted terminator;
- a paired device reaches registered Projects only;
- consequential execution, terminal, filesystem, and destructive actions are explicit and auditable;
- secrets and bearer credentials stay out of Plans, Session Transcripts, repository artifacts, and URLs
  beyond the bootstrap step.

Shared Plan links and Workspace device pairing are separate permissions: each grants only its own access.

**Acceptance scenarios:**

- Given a new browser, the owner pairs it deliberately; a revoked device loses access.
- Given a paired installed app, reopening a saved pairing page or restarting Workspace opens the Dashboard with the
  existing authorization.
- Given a Shared Plan link without device pairing, its holder receives shared-review access only.
- Given access beyond loopback, Workspace uses the secure boundary and exposes registered Projects only.
- Given another website open in a paired browser, it cannot act as the owner.

## Personal Workspace Acceptance Journey

This cross-capability journey shows that the capabilities work together. One trusted developer can:

1. Reach Workspace over a private network, pair a browser deliberately, list paired devices, and revoke one.
2. Register at least two local Projects and confirm that Workspace cannot browse or search unregistered roots.
3. See an attention-first Dashboard across those Projects with Pinned, Needs You, Ready to Continue, Recently Finished,
   and Running Quietly work.
4. Create a standalone Session in Workspace, resume it later, and keep one durable identity across Agent handoffs.
5. Run live Sessions in two Projects at once, each with its own Session, tool, interaction, and workflow state.
6. Start work in Workspace, disconnect the browser, and reconnect to the saved conversation and current progress with
   the request submitted once and the draft intact.
7. Start a Session in the TUI, leave it open, send the next message from a phone, and return to the updated TUI; then
   the reverse, including a long conversation and a follow-up after a completed Plan.
8. Change a Plan after opening its review and see the update before approval is accepted.
9. Complete a bounded FEATURE through planning, Plan Review, **Approve & Run**, execution, Workflow Validation, and
   Work Record visibility from Workspace.
10. Use **Approve for Later** to leave an approved Plan Ready For Work.
11. After an interrupted operation, reopen the saved conversation and follow the stated next action with input intact
    and uncertain work waiting for the owner's choice.
12. Search eligible Plans, PRDs, ADRs, and Work Records within one Project and across registered Projects.
13. Confirm that Agent retrieval receives durable artifacts while Session Transcripts stay owner-only navigation.
14. Receive an actionable attention signal for a required human interaction and return to the correct Session or Plan
    workflow.

## Success Measures

- The owner completes the acceptance journey remotely without an active TUI process.
- The TUI → phone → TUI journey works with both screens open and keeps the Agent, model, and history.
- Ordinary continuation is direct: no takeover, manual preparation, or full-history download.
- Several Projects progress at once while human attention stays understandable.
- Each request runs once, and changed Plans are shown before approval.
- Search returns eligible data from registered Projects only.
- Saved Plans, Work Records, and repository documents stay usable through the CLI and TUI.
- Users can tell durable knowledge, private transcript history, and Plan-worktree changes apart.
- Workspace feels like a Plan and workflow product.

## Risks and Mitigations

| Risk                                                       | Product mitigation                                                                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Persistent remote access expands the local attack surface. | Private networking, device pairing, revocation, registered Project roots, consistent permissions, and explicit consequential actions. |
| Switching screens loses work or blocks continuation.       | Prove the TUI → phone → TUI journey with open clients, long history, kept drafts, and follow-ups after completed work.                |
| Background continuation surprises the owner.               | Show Running and Needs You prominently, alert at human gates, offer cancellation, and keep explicit execution authorization.          |
| Multi-Project concurrency exhausts a developer laptop.     | Keep inactive Projects inexpensive, show resource pressure, and return partial results when one Project is unavailable.               |
| Search exposes data beyond its intended scope.             | Search enabled registered Projects only, keep Agent tools Project-scoped, and keep Session Transcripts owner-only.                    |
| Session history becomes accidental shared memory.          | Keep transcripts owner-private and out of Agent retrieval; reusable knowledge goes into durable artifacts.                            |
| Workspace drifts into generic Agent management.            | Organize around the attention queue, Projects, Sessions, and Plan workflows; keep Running Quietly secondary.                          |

## Non-goals

- Public-internet exposure without a private network.
- Team accounts, roles, organization membership, and shared-machine concurrency in the personal Workspace.
- Ambient collaborator access to private Session Transcripts, or cross-Session Agent retrieval from them. Explicit
  owner-published [snapshots](#session-snapshot-sharing) are a separate undelivered capability.
- A generic Work Item, Task, ticket, Scrum, or issue-tracker layer.
- Database-only replacements for Markdown Plans, PRDs, ADRs, or Work Records.
- A browser IDE: editors, language servers, terminals, debugging, or extension management.
- Requiring Git, GitHub, pull requests, or Plan worktrees for every workflow.
- A raw WebTUI as the main Session experience.
- Blind workflow replay after a crash, or repeating unfinished work whose outcome is unknown.
- Separate hosted execution environments per Project.
- Identical token-by-token animation on every open screen; each screen updates as work is saved.
- Replacing Shared Plan capability links with Workspace device identity.

## References

- [RunWield Core PRD](runwield-core-prd.md)
- [ACP PRD](runwield-acp-protocol-prd.md) and [Connect PRD](runwield-connect-prd.md)
- [Forge Change Request Delivery PRD](forge-change-request-delivery-prd.md)
- [ADR-006: Local-First Workspace Plan Board](../adr/006-local-first-workspace-plan-board.md)
- [ADR-008: Remote-Canonical Collaborative Shared Spaces](../adr/008-remote-canonical-collaborative-shared-spaces.md)
- [ADR-010: SessionRuntime sibling adapters and ACP](../adr/010-session-runtime-sibling-adapters-and-acp.md)
- [ADR-014: File-Authoritative Session Bundles](../adr/014-file-authoritative-session-bundles.md)
- [RunWield Design System](../design-system.md)
