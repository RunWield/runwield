---
title: RunWield Workspace
status: living-roadmap
createdAt: "2026-07-06T00:00:00.000Z"
updatedAt: "2026-11-01"
---

# RunWield Workspace PRD

**Document role: Living central PRD.** Principles and lasting requirements for Workspace across browser and desktop,
including continuity with the TUI and paired browser devices. Desktop and hosted-account capabilities below are targets.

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
  saved history, start independent work, or connect to a selected running Agent where supported.
- **Familiar behavior across screens.** Session commands, Agent defaults, and override rules match the TUI. Browser
  conveniences such as dropdowns and an image picker make the same actions easier to reach. Changing Agents resets
  model and thinking choices to the selected Agent's settings.
- **Plans own planned work.** Once a Plan exists, its workflow surface is the center for review, execution,
  validation, recovery, changes, and associated Sessions.
- **Approval and execution are separate choices.** The owner approves and runs now, or approves for later.
- **Artifacts outrank transcripts.** Plans, PRDs, ADRs, and Work Records are durable knowledge. Session Transcripts are
  owner-private history.
- **Saved work is available across clients.** The browser, CLI, TUI, and ACP show the same saved Plans and Work
  Records for a Project. PRDs and ADRs stay in the repository. The CLI, TUI, and local ACP clients work without
  Workspace.
- **Work continues without the browser.** Running work stops only at completion, cancellation, failure, or the next
  required human decision.
- **One design system.** Workspace, Plan Review, Code Review, and related browser surfaces use the
  [RunWield Design System](../design-system.md).

## Product Model

**Workspace** is the browser environment that contains registered Projects, durable Sessions, Plans, PRDs, ADRs, Work
Records, review surfaces, search, and alerts. Its home is the cross-Project **Attention Dashboard**.

A **Project** is a trusted repository or project directory registered with Workspace. Each Project has its own
Sessions, Plans, knowledge, and health. Several Projects can progress at once; an inactive Project keeps its saved
work. Registering a folder gives Workspace access to the [saved Project](runwield-core-prd.md#project-identity).
After a [move to another machine](runwield-core-prd.md#moving-a-saved-project-to-another-machine), users can
open the matching folder and find their saved work.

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
- [Desktop Workspace](#desktop-workspace) — target; local application first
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

**Scope and maturity:** Target, not implemented. The first desktop delivery is free local work on Windows, macOS, and
Linux. Electron is the selected desktop technology; architecture and delivery are proposed in
[ADR-020](../adr/020-electron-workspace-acp-client.md) and the
[local desktop Epic](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/local-workspace-desktop.md). Native mobile applications are deferred; existing phone
browser access remains supported.

**Requirement: Work locally without a Workspace account.** A user installs the application, opens a Project, and uses
local Workspace without signing up, subscribing, or connecting to hosted Workspace. Existing Core provider credentials
and saved work remain usable. Provider setup is distinct from a Workspace account, and provider usage may carry its
own costs. A missing provider does not prevent browsing saved local work or configuring the application.

**Requirement: The installed app owns the workbench.** Desktop supplies the Workspace application and native desktop
integration, sharing product components and the design system with the required browser application. It controls a
separate `wld` runtime through ACP and negotiated extensions. `wld` remains independently useful as the TUI and runtime.
Desktop supports the existing local workbench, including Sessions, Plans, review, workflow actions, knowledge, and
settings; an embedded launch of `wld workspace serve` alone does not meet this requirement.

**Requirement: Preserve work across desktop and existing surfaces.** Desktop uses the same canonical Projects, Sessions,
artifacts, and Core approval/recovery rules as TUI and browser clients. Changing or closing a view does not duplicate a
Session or authorize execution. Window close allows running local work to continue while the application remains
running. Explicit application exit handles owned active work deliberately and leaves saved continuation recoverable.
Interrupted or disconnected presentation is never successful completion evidence.

**Requirement: Install and update a compatible application.** Desktop includes a compatible runtime without requiring a
separate CLI or development toolchain. It preserves existing data and keeps the independent shell installation usable.
App/runtime compatibility is checked before dependent actions. A published platform claim requires installed-app
evidence for that platform; a development build is not a signed or published release.

Protocol behavior belongs to [Workspace client access](runwield-acp-protocol-prd.md#workspace-client-access). Shared
runtime authority remains in [Core Session continuity](runwield-core-prd.md#session-continuity) and
[execution, validation, and recovery](runwield-core-prd.md#execution-validation-and-recovery).

**Acceptance scenarios:**

- Given a clean installation without a Workspace account or global `wld`, open the desktop app, register a Project,
  configure a supported provider, and complete local work while Workspace cloud endpoints are unavailable.
- Given existing provider settings and saved Sessions, open the app and resume the same work without importing it into
  a second authoritative store. With provider access unavailable, browse saved work and see its actual prerequisite.
- Given an approved Plan saved for later, open it in desktop and browser; neither action starts execution. A stale
  review decision is refused by the same Core checks on both surfaces.
- A user leaves the TUI open and starts independent work in the same Session on desktop. They can reopen
  saved history or connect to a running Agent of their choice.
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

See the [RunWield Design System](../design-system.md#browser-themes).

**Acceptance scenario:** Given a light OS setting or a light TUI theme, Workspace, Plan Review, and Code Review use the
dark browser identity.

### Local Plan management

**Scope and maturity:** Current in the local browser. Managed remote access to this board is deferred.

**Requirement: Show the Project’s current Plans.** `wld plans ui` opens the current Project’s board. The board,
editor, and review show the same saved Plans as other clients. Search finds saved Plans and Work Records even
when repository copies are missing or out of date. Browsing never imports files, changes a Plan, or starts execution.
A Project without saved Plans has an empty board.

**Requirement: Find work by stage.** The board separates active, held, and finished work. Epics show child
progress. Child navigation and cards within each status column follow the saved child order. Renaming a Plan
or Epic preserves links, filters, and child order. Local links need a running Workspace. Users choose when to
share access. The board shows the result of a drag and drop, including why a move was refused.

Users can record work started or completed elsewhere, close work without verification, put it on hold, or
resume it. Manual moves preserve the distinction between the owner’s decisions and RunWield’s checks.
[Core Plan lifecycle](runwield-core-prd.md#plan-lifecycle) defines the available actions.

**Requirement: Read and edit saved Plans.** Users can open a Plan, its context, validation results, manual QA,
and integration reports. Editing and saving are explicit choices. Users can edit imported drafts like any
other draft. Saved edits appear across clients and follow [Core’s approval rules](runwield-core-prd.md#approval-and-plan-deviations).
Refreshing restores unsaved work. If a Plan changes elsewhere, Workspace rejects a stale save or approval
and keeps the draft so the user can review the current text before saving.

**Requirement: Keep available work accessible.** If Workspace cannot read a Plan, it identifies the Plan,
explains why, and keeps other Plans available. If the execution checkout is missing, users can still read and
edit the saved Plan. The board and Plan show what prevents execution separately from the Plan’s status.
[Core execution and recovery](runwield-core-prd.md#execution-validation-and-recovery) explains when work can resume.

**Acceptance scenarios:**

- A user imports a Markdown draft, removes the original file, and edits the saved Plan in Workspace.
  The CLI shows the saved edit in another worktree of the same Project.
- A user opens a nested Plan, report section, or repository file during Sequence review. The link opens
  within the selected Project and the review keeps its child tabs and group decision.

### Shared Plan collaboration

**Scenario ID prefix:** `WS-SHARE`.

**Scope and maturity:** Current self-hosted collaboration protocol. Operators can run the Plan Server as a Bun OCI
container with a persistent SQLite volume or as a Cloudflare Worker with SQLite Durable Object storage and static review
assets. Both deployments support the same CLI and browser collaboration operations.

**Requirement: Protect shared work from stale updates.** Users cannot edit a shared Plan independently.
Maintainers can pull the shared revision, revise the Plan, and publish an update. If another maintainer publishes
first, RunWield rejects the stale push and keeps the user's saved edits.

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

**Planned targets (Q1 team/multiplayer collaboration):**

- **Shared Prototypes / Interactive Decision Artifacts:** include sealed Plan prototypes in Shared Plan Spaces so
  teammates can view and annotate the same visuals.
- **Decision Provenance:** record who answered or decided each question or trade-off and when across Revisions.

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

- **WS-SHARE-1:** Given a Plan Server on Cloudflare Workers, clients can create and replay a share, read and push
  Revisions, comment, resolve and reopen comments, and confirm guarded unshare. Inactive shares expire when retention
  is enabled. The reviewer link opens the encrypted browser review, the server stores no semantic plaintext, and
  local Workspace routes return 404.
- **WS-SHARE-2:** Given the container deployment in `apps/plan-server/deploy/container/`, the container script builds
  with the pinned Bun image, runs the service as a nonroot user, serves the encrypted API and review assets, and keeps
  SQLite data across restarts. The image excludes repository source and secrets.

### Attention dashboard

**Scope and maturity:** Current.

**Requirement: Show what needs attention across Projects.** The Dashboard gives priority to work waiting
on the user, including work started in the TUI. It groups work across registered Projects into five categories.

- **Pinned** keeps the user’s chosen Projects, Sessions, Plans, and other work within easy reach.
- **Needs You** shows questions, reviews, Pair checkpoints, and other blockers that require the user’s help.
- **Ready to Continue** shows Plans and child Plans ready to start and paused work the user can resume.
- **Recently Finished** shows published work, work the user chose to abandon, and completed requests that
  required no delivery.
- **Running Quietly** shows work in progress that needs no input.

**Requirement: Find the next action.** Users can filter work, sort by update time, and expand each group.
When work needs attention, the Dashboard explains why and links to the Plan or Session where the user can act.
Users can also inspect Project health, validation results, and Work Records. Browsing or pinning work leaves
its status and permissions unchanged and never starts execution or repair.

**Requirement: Show when results are incomplete.** The Dashboard updates automatically while open and preserves
the user’s sort and expansion choices. It flags missing or outdated results and keeps available work visible.
Work appears as ready or finished only when RunWield can confirm that status.

**Acceptance scenarios:**

- An Agent asks a question in the terminal. The user opens the Session from Needs You on their phone and
  answers it. The question disappears from Needs You.
- One Project is unavailable. The Dashboard identifies the affected Project, marks totals as incomplete,
  and still shows work from other Projects.

### Personal usage and outcomes

**Scope and maturity:** Current. Workspace shows [Core’s usage report](runwield-core-prd.md#usage-reports)
and lets the owner manage [recording and exports](runwield-core-prd.md#usage-measurement-and-export-id-prefix-core-usage).

**Requirement: Open Usage from the sidebar.** Only the owner can open **Report** (`/usage`) and
**Settings** (`/usage/settings`). Direct links and browser Back open the selected view. The report shows
the current recording and export status. The [Attention dashboard](#attention-dashboard) and Sessions
remain accessible.

**Requirement: Explore usage.** Users can choose an available Project or all available Projects and
select 7, 30, or 90 days or a custom date range. Workspace shows the host time zone and makes clear
that a custom range ends before the selected end date. Users can inspect the daily trend and table,
see why a day is incomplete, and compare breakdowns on a phone or with a keyboard. See the
[Usage report design](../design-system.md#usage-reports).

**Requirement: Open related work.** The report links only to Sessions and Plans the owner can access.
If the owner deletes a Plan or Session, its measurements remain readable. Workspace offers no raw event
list or download.

**Requirement: Manage local recording.** Settings shows whether each available Project records usage
and whether the choice comes from the Project, the global setting, or the default.
**Record usage globally** changes only the [global choice](runwield-core-prd.md#recording-and-history).

**Requirement: Set up export destinations.** Settings shows which exporters are installed and approved.
For missing or unapproved exporters, Workspace explains how to
[install and approve them on the host](runwield-core-prd.md#metrics-exporter-approval). Only approved
exporters offer **Add destination**. When personal resources are remote, Workspace explains why export
setup is unavailable on this host.

**Requirement: Choose Projects for each destination.** Owners manage [export consent](runwield-core-prd.md#export-consent)
for each destination separately. They can search long Project lists and switch tabs without losing
selections or unsaved input. Workspace shows only the count of approved Projects it cannot access.
Editing the visible selection preserves those approvals. Workspace keeps local paths and package
sources private.

**Requirement: Enter credentials without revealing saved values.** Settings asks only for the fields the
exporter needs, masks secrets, and clears the inputs after saving. Saved values never return to the
browser. Workspace keeps credentials out of browser storage, URLs, and error messages.

**Requirement: Inspect delivery by destination.** Owners can open **Delivery status** to see counts
for each [export status](runwield-core-prd.md#export-delivery), the latest codes, and the time of the
last attempt. Codes reveal no private content. **Refresh** updates the counts without resending
measurements. Workspace offers no manual resend action.

**Requirement: Confirm history and consent changes.** Users select Projects and confirm **Clear history**
after seeing [what clearing removes and preserves](runwield-core-prd.md#recording-and-history).
Workspace shows each Project’s result and flags any export already in progress. If clearing stops
partway through, the Report shows **Clear did not finish** and **Retry clear** beside the affected
Project. Totals for other Projects remain readable.

Before users revoke consent or change an endpoint or external project, Workspace explains which
exports will stop and asks for confirmation. It warns that a sent request cannot be recalled and
identifies any export in progress.

**Acceptance scenarios:**

- An unpaired device opens `/usage`. Workspace asks the user to pair before showing any measurements.
- An owner filters by Project and date on a phone. The daily values match the same selection on desktop.
  The owner can open a related Plan and return to the report.
- A disabled or unavailable Project stays out of the report, even through a direct link.
- Workspace announces loading, explains when there is no recorded history, and offers **Retry** if loading fails.
- A user follows a link to Settings and goes back to Report. Both views show the same recording and export status.
- An owner searches for one Project and selects it. Previously approved Projects outside the search
  results stay selected.
- An owner saves credentials and reopens Settings. The fields are empty and the destination shows that
  credentials are configured.
- A destination has unconfirmed deliveries. The owner refreshes **Delivery status** and sees the
  latest counts without triggering another send.
- An owner adds a local HTTP endpoint. Workspace requires an explicit **Local development endpoint**
  choice and labels the destination accordingly.
- With recording off, a user confirms **Retry clear**. The Report refreshes and recording stays off.
- An owner turns on **Record usage globally**. Settings shows which Projects follow the global choice,
  which have their own setting, and whether each Project records usage.
- An unpaired device or another website tries to change export settings. The saved choices stay intact.
- An owner disables a Project in Workspace. The Project keeps its export approval, but the owner can
  no longer select it through Workspace.

<a id="63-project-experience"></a>

### Project access and navigation

**Scope and maturity:** Current.

**Requirement: Manage which Projects appear in Workspace.** Users can add, relink, disable, reactivate, or
remove Projects. New Projects start active. Project settings remain available even if the folder is missing
or the Project is inactive.

For each enabled Project, users can browse Plans, Sessions, and documents, search Project knowledge, and
check Project health. Workspace lists only registered Projects.
Disabling or removing a Project stops Workspace access to its content and removes it from search. Files,
branches, worktrees, Plans, Work Records, and Session history stay intact.

**Requirement: Confirm sensitive folders.** Before adding or relinking a Project to a home folder, filesystem
root, or system folder covered by [Core’s directory policy](runwield-core-prd.md#project-context-and-initialization),
Workspace asks for explicit confirmation without revealing private server paths. Consent applies only to the
selected folder. Canceling leaves the Project unchanged and keeps the user’s entries.

**Requirement: Explain failed changes.** If a Project action fails, Workspace explains what went wrong, keeps
the user’s entries, and lets them try again.

**Requirement: Browse and restore archived Sessions.** Session owners with Project access can read archived
conversations in Project settings without restoring them. Restoring a Session returns it to history with its
conversation and Plan links intact. See [Core Session continuity](runwield-core-prd.md#session-continuity).

**Requirement: Navigate across Projects and Sessions.** Home opens the Attention Dashboard or, if no Project
is enabled, the Projects list. On desktop and mobile, users can quickly find recent Sessions, return to the
last Session, and move between Projects, Plans, and Sessions without losing their place. Users can navigate
and start Sessions while other Projects load. Workspace provides access to device settings, notification
preferences, and documentation.

**Acceptance scenarios:**

- A user removes a Project and later registers the same Project again. Its Plans, Sessions, and Work Records
  are available again. A different Project at the same path cannot inherit them.
- A user changes the destination while relinking a Project. Confirmation for the first folder cannot authorize
  a different sensitive folder.
- Workspace identifies an unreadable Plan and explains the problem. Users can still open other Plans and Sessions
  with a keyboard or by touch.

### Installable app and alerts

**Scope and maturity:** Workspace supports [Session notifications](runwield-core-prd.md#session-continuity)
while the app or page is open. Alerts for closed or suspended apps, ready Plans, and interviews are deferred.

**Requirement: Install Workspace on a phone or desktop.** Users can install Workspace from a supported browser
and open it in a standalone window with the RunWield icon. The app opens the Dashboard and requires
authentication and device pairing for all pages.

Workspace requires a live connection. If the connection drops, Workspace tells users and preserves their
place and unsent drafts. Users can reopen the intended page after reconnecting. Failed changes wait for
the user to retry them.

**Acceptance scenarios:**

- A user loses connectivity while writing a message. Once reconnected, they can finish and send the draft.
- A user leaves a running Session to browse the Dashboard. When the Agent stops, the user can open the
  Session directly from the notification.

### Browser Sessions

**Scope and maturity:** Current in the browser. [Desktop Workspace](#desktop-workspace) targets the same
conversation features. [TUI and phone continuity](#tui-and-phone-continuity) covers access from multiple screens.

**Requirement: Follow the conversation.** Users can create, reopen, and continue Sessions with the same
conversation, Agent, and model as in the TUI. Each saved message appears once in conversation order.
Users can follow Agent handoffs, tool results, questions, Plan review links and decisions, execution,
validation, cancellation, and recovery.
They can see usage and tell when the Agent is working, waiting for input, or finished.

Consecutive completed tool calls and Thinking appear in collapsible **Activity** groups between messages.
An expanded group stays open as new activity arrives. Shared conversation rules follow
[Core TUI conversation](runwield-core-prd.md#tui-conversation).

**Requirement: Read workflow reports live and later.** Users can read decisions, review notes, checklists,
and final outcomes during work and in saved history. Warnings and failures are easy to distinguish from
ordinary activity and from each other.

**Requirement: Choose the Project before composing.** Users can see and change the selected Project while
the draft is empty. Each Project keeps its own draft and Agent and model defaults. Unsent text and images
stay with the selected Project, even after a failed send. Once a Session starts, its Project stays fixed.

**Requirement: Preserve drafts and images.** Users can attach, paste, preview, and send images. Unsent text
and images survive a refresh or failed send. If the selected model cannot accept an image, Workspace explains
the problem and keeps the draft and previews.

**Requirement: Choose between saved history and a running Agent.** Sending from saved history starts
independent work in the same Session. If Workspace knows another Agent is busy, it warns the user and
sends the message without waiting for confirmation.

**Connect to running agent** lets users choose which Agent to follow. Live updates, messages, answers,
steering, and Stop apply only to that Agent. **Start another agent** returns the composer to independent
input and leaves the previous Agent running.

**Requirement: Control work from the composer.** When the selected Agent is running and can be stopped, the
empty composer offers **Stop** as its primary action. Adding text or an image changes the primary action
to **Send** for a new message or **Steer** to guide the running Agent. **Queue** is a separate choice
for sending a follow-up later.

**Requirement: See the current Session context.** Users can see the active Agent, provider, model, and
Thinking setting, and tell which changes are pending. When saving a draft or submitting it for review links
a Plan to the Session, Workspace shows the Plan automatically and tracks progress through execution and review.
Users can navigate with a keyboard and use the composer and Session controls on a phone without losing their
draft or place in the conversation.

**Requirement: Commands match the TUI.** Browser command controls use the shared command catalog with the same Agent
defaults and override rules. Workspace offers navigation commands and leaves out TUI process controls (`/theme`,
`/quit`, `/exit`). `/plan-review` follows [Core Plan review](runwield-core-prd.md#plan-review).

**Requirement: Session lists are readable.** Session lists use the saved title, then the first user message; a command
is a valid first message. Sessions with neither stay out of the lists.

**Requirement: Archive Sessions from history.** Users can archive a Session by keyboard or touch while
Agents continue working. Workspace shows when archiving is pending. If it fails, the Session stays in history
and Workspace explains how to retry. Users can restore Sessions from [Project settings](#project-access-and-navigation).

**Requirement: Keep work running when the browser disconnects.** Several Sessions can run across Projects.
Closing a tab, losing the connection, or using a slow browser leaves work running.
[Background Tasks](runwield-core-prd.md#background-tasks) can start a follow-up turn in the same conversation.
Users can reopen saved history or reconnect to a running Agent to follow progress and answer questions.
Drafts, pending reviews, and saved [Pair checkpoints](runwield-core-prd.md#frontend-engineering-and-pair-execution)
survive refresh. Users can answer the checkpoint in the conversation. Reading a saved task result never
starts another turn.

**Requirement: Stop local work on server shutdown.** When the user stops the Workspace server, it cancels its
active local work and pending browser interactions without waiting for a browser response.

**Requirement: Stay responsive over time.** Users can repeatedly open Sessions, Plans, reviews, and questions
without progressive slowdowns or needing to restart Workspace to see current content.

**Acceptance scenarios:**

- A user expands Activity to inspect a tool result. More results arrive, and the group stays open.
- While the Agent works, a user adds an image to an empty composer. The primary action changes from Stop
  to Steer. The user can still queue the image for a follow-up instead.
- A user starts a draft on a phone, closes the keyboard, and refreshes. The draft and image previews
  are still available in the original Project.
- A user starts with Ideator and moves to Planner. The new Plan and its progress appear without a reload.
- A user archives a Session with two running Agents. Both keep working. Restoring the Session brings back
  its history and Plan links.
- A user connects to one of two running Agents and selects Stop. Only the chosen Agent stops.
- A user closes a tab while a Background Task runs. When they return after it finishes, they see the result
  in the same conversation and can continue editing their draft.

### Session snapshot sharing

**Scope and maturity:** Undelivered Workspace capability.

**Requirement: Preview before sharing.** In Workspace or a connected TUI, `/share` shows the owner exactly
what readers will see before the owner publishes a read-only snapshot. Readers see saved user and Agent
messages and can expand collapsed groups of completed tool calls. Model Thinking and live prompts awaiting
a response stay private.

**Requirement: Control access to the snapshot.** Anyone with the link can read the snapshot within
Workspace’s network restrictions. The link grants no access to the original Session, its Project, or live
activity. Each Session can have only one active snapshot.

Later activity stays private until the owner updates the snapshot at the same link. The owner can replace
the link to disable the previous one or revoke access entirely. Neither action changes the original Session.

### Session export

**Scope and maturity:** Undelivered browser capability.

**Requirement: Download a private copy.** The owner can download a saved conversation from the Session’s
actions or with `/export`. Downloading creates no shared link. Whether the download succeeds, fails, or is
canceled, the original conversation, drafts, and workflow stay intact.

### Document reader

**Scope and maturity:** Current. Styled callouts in the Changes view are deferred.

**Requirement: Read the current saved document.** Users can read Plans, PRDs, ADRs, Work Records, Epic artifacts,
and reports in the same [reader](../design-system.md#shared-markdown-artifact-reader) from Ideator review prompts,
Workspace and TUI Sessions, Search, `wld plans read`, and `wld wr read`. In the TUI, `Alt+]` lists Session artifacts
and lets the user open one. The reader shows loading feedback while opening a document and tells the user if the
document is unavailable.

**Requirement: Return to where you started.** Users can return to the originating Session or to Search with the
same query and filters. They can close a locally opened reader. Review feedback stays in the originating Session.

**Requirement: Read on a phone and on paper.** Users can jump to headings on a phone and scroll through long
linked source files. [Print and Save PDF](../design-system.md#printed-documents) include the whole document across
pages, with readable Mermaid diagrams and no navigation or review controls, regardless of scroll position or theme.

**Requirement: Keep callouts recognizable.** In Plan Review and the reader, users can distinguish WARNING, NOTE,
and TIP [callouts](../design-system.md#document-callouts) by their labels without relying on color. The reader preserves
the original Markdown. The author’s title and text stay legible on desktop, on phones, and in print. The Changes
view shows the text as plain quotes.

**Acceptance scenarios:**

- A user opens a Plan or Epic artifact from a Session. The reader shows the Project’s current saved document.
  If it is missing, the reader reports it unavailable even when the checkout contains an older delivery copy.
- A reviewer annotates callout text, edits the document, and submits feedback. The annotation stays attached
  to the selected text throughout review.

### TUI and phone continuity

**Scope and maturity:** Current. [Core Session continuity](runwield-core-prd.md#session-continuity) defines
how saved conversations and running Agents work across clients.

**Requirement: Continue the same Session on another screen.** Users can leave the TUI open and continue
on a paired phone. They can start independent work from saved history or connect to a running Agent.
Reopening or refreshing shows saved changes from other screens. An open conversation does not update
automatically when another Agent saves. Users can follow up on long conversations and completed Plans
without loading every older message first.

**Acceptance scenarios:**

- Workspace knows the TUI Agent is busy. The user sends a message on a phone, sees a warning, and starts
  independent work immediately. Running `/resume` in the TUI shows the message and reply from the phone.
- A user loses the network while answering a question. On return, their draft is intact. If the Agent is
  still running, the user can reconnect and answer. If it has stopped, Workspace explains how to retry
  without starting replacement work.

### Browser Plan review and workflow

**Scenario ID prefix:** `WS-PLAN`.

**Scope and maturity:** Current. [Core Plan review](runwield-core-prd.md#plan-review) defines approval choices.
[Plan lifecycle](runwield-core-prd.md#plan-lifecycle) and [Code Review](runwield-core-prd.md#code-review-gate)
define what happens after a decision.

**Requirement: Review the work on screen.** Each browser tab keeps its own Project and review. A decision
applies only to the work shown in that tab. If changes require a fresh decision, Workspace preserves the
user’s draft and asks them to review the changes. Refresh shows the latest Plan, the full Sequence, or the
current code changes. Approval to run applies only to the originating Session.

After a final decision, Workspace returns the user to the originating Session. If Workspace cannot confirm
the decision, the review stays open. After reconnecting, the user can see whether RunWield accepted it.

**Requirement: See where changes will land.** For Git work, the approval controls show the target
and who will merge the changes. A Sequence shows this information for the selected child. Refreshing
the review shows the current Plan and delivery choices.

**Requirement: Review on any screen.** Users can read, navigate, annotate, and approve work on a phone or
desktop. Users can show or hide Plan details and edit the full Markdown body. Standalone Plan Review remembers
the user’s preferred width. Code Review remembers the choice of split or unified view in that browser.
See [Plan Review document defaults](../design-system.md#plan-review-document-defaults).

**Requirement: Review intent before execution details.** When reviewing a Plan with canonical execution sections
(`Expected Change Surface`, `Reuse Opportunities`, `Implementation Steps`, `Verification Plan`), those sections start
collapsed with item counts and note badges while overview sections (`Context`, `Objective`, `Approach`, `Edge Cases &
Considerations`) stay open. Reviewers can expand any section individually or toggle all execution sections at once.
Selecting a review note or jumping from Contents expands the target section automatically. Open Plan Questions pin near
the top of the review with a live count of unanswered defaults so reviewers see every open choice before approving.
Printing includes the full expanded document.

**Requirement: Navigate a review.** Plan Review offers Contents and Versions. In Code Review, users can
open **List options** in the Files panel to group files by kind or browse the ungrouped tree. Grouping
by Git status is available when the status matches the displayed comparison. Code Review remembers
the choice after a reload. Arrow keys navigate the Files tree. Marking a folder **Viewed** or
**Not viewed** applies to all files inside it.

**Requirement: Open the right files.** Links in a Plan or Sequence open the documents for the selected Plan
and revision. If a document has changed, the user can refresh the review. Plan and Code Review only open
files within the reviewed Project. Opening a file leaves its contents and permissions unchanged.

**Requirement: Inspect the displayed comparison.** In standalone and validation-time Code Review,
each side shows the file from the revision under review, even after a rename. An older tab cannot
open content from a newer revision. Patch-only reviews still support text diffs and comments. The
diff minimap lets reviewers jump to changes and line comments. On desktop, reviewers can choose
**Auto**, **Always**, or **Off**.

**Requirement: Read and discuss Guided Review.** Reviewers can scroll through the guide, use J and K
to move between chapters, and follow links to files and lines. Cmd/Ctrl-click looks up a definition on
the selected side of the diff. Back restores the reading position and comments. Viewing all current
files marks the chapter **Reviewed**. Unchecking it preserves each file’s **Viewed** mark.

Reviewers can comment on selected overview or chapter text or leave a general comment. A comment
keeps its quote, chapter, and pictures together. Rewriting the guide never attaches an old quote to
new text.

**Requirement: Compare images and source changes locally.** For supported images, reviewers can use
side-by-side, swipe, onion skin, or **Highlight differences**. SVG offers **Image** and **Source**.
Git LFS previews use verified local files without downloading them. For supported source files,
reviewers can inspect semantic changes such as a moved and edited function. They can always return
to the ordinary diff. When a preview or analysis is unavailable, reviewers can still read the text
or binary summary and give feedback.

**Requirement: Discuss changes in the review.** During Plan review and validation-time Code Review, users can
ask questions, edit annotations, and choose which notes, answers, attachments, and suggested edits to share.
Unsent feedback stays available. Users can still submit feedback when chat is unavailable.

Replies and revisions appear in the same conversation. Users can follow repairs and checks without losing
their place in Code Review. The updated diff appears in the review, and Workspace identifies any guidance
that describes an earlier version.

**Requirement: Warn about discussion after the last revision.** If the conversation continued without a Plan
revision, Workspace warns the user before approval. They can ask Planner or Architect to update the Plan,
approve the current text, or keep reviewing.

**Requirement: Answer Plan Questions in context.** Users can answer questions where they appear in the Plan.
Recommendations are visible and remain unselected until the user chooses them. Users can send answers across
a Sequence together without sending other drafts. Answers survive a refresh of the same revision.

Before approval, Workspace shows any unanswered questions and the defaults that would apply. Users can go
back to answer them or confirm approval under [Core’s Plan Question rules](runwield-core-prd.md#plan-review).

**Acceptance scenarios:**

- **WS-PLAN-6:** In compact standalone review, the user can switch between View, Edit, Changes, and
  Prototype without overlapping controls. Only Options uses a hamburger icon. Execution options
  uses a sliders icon beside Run. The Git target and merge policy appear below the approval controls.
  In View, Review tools can show or hide front matter when present.
- A reviewer groups files by Git status, sees committed, staged, unstaged, and untracked changes, and
  selects a file to open its diff.
- A reviewer follows a definition outside the diff and returns to the same place in the guide.
  A quote and picture appear as one comment in both the guide and Annotations.
- A reviewer opens a renamed file. Each side shows its own revision. A symlink cannot substitute
  different content.
- Semantic analysis fails for a changed function. The reviewer can still comment on the ordinary diff.
- A user discusses a scope change and chooses to approve the unchanged Plan. Workspace still asks them to
  confirm any unanswered questions before approval.
- Two children in a Sequence have validation documents with the same name. Each link opens the correct child’s
  document. A link outside the Project opens no file.
- A user answers questions on a phone and sends the answers together. Each answer stays with its Plan, and
  the user’s unfinished chat message remains available.

**Requirement: See the Plan and its progress in one place.** Plan home brings together the Plan, related
documents, Sessions, feedback, and code changes. Plan home and the Session show the same progress, including
what finished, what is happening now, what is blocking work, and what the user can do next.

**Requirement: Continue work from Plan home.** Users can open the relevant Session or continue from the
Plan’s current stage. They can answer questions, review work, and resume paused work from a phone or desktop.
Available actions follow [Core’s Plan lifecycle](runwield-core-prd.md#plan-lifecycle) and
[recovery rules](runwield-core-prd.md#execution-validation-and-recovery).

**Requirement: Work with a draft from Plan home.** Users can resume planning or open a saved draft for
review even without a working Session. For an Epic or Sequence with children, users can also open a
child Plan. Pending questions and live reviews take priority. Plan home links to the working Session
when available and never offers itself as the next action.

**Requirement: Show what was delivered.** After delivery, users can reopen the Session to see which checks
and reviews ran, what they verified themselves, and whether RunWield created a
[Work Record](runwield-core-prd.md#work-records). For published work, the Session identifies both the code
RunWield checked and the commit it published. Users can open the Delivery Report in the shared reader,
see the saved check log paths, or read the same report with `wld plans report <plan>`. Workspace and the
TUI count only recorded runs and repairs and identify missing evidence.

**Acceptance scenarios:**

- **WS-PLAN-1:** An idle draft with no Session offers draft actions. A finished Plan without a
  Session offers none. A Session can still link to Plan home.
- **WS-PLAN-2:** **Resume planning** opens the associated conversation with Architect for an Epic
  or Planner for a Sequence or Planned Change. The Agent asks before editing. Retrying opens no
  duplicate Session or turn.
- **WS-PLAN-3:** **Review Plan** opens the saved Epic parent, ordered Sequence, or individual Plan
  without starting an Agent turn or approving work. An earlier revision cannot approve changed work.
- **WS-PLAN-4:** **Open a child Plan** lists children in saved order. Canceling keeps the parent open.
  Selecting a child opens its Plan home in the same Project without changing the workflow.
- **WS-PLAN-5:** If the Plan changes, another Session conflicts, the user declines takeover, or the
  worktree is missing or still resetting, Workspace preserves the Plan and explains how to continue.
  An accepted action opens the relevant Session or review.
- A user opens Plan home on their phone, sees that work is waiting for an answer, and responds to the question.
  When they return to their desktop, Plan home and the Session show the updated progress.
- Publication succeeds but Work Record creation fails. The Session shows the confirmed delivery and lets
  the user create the missing record without publishing again.

### Durable knowledge search

**Scope and maturity:** Current. Search opt-out, research retrieval, full Session Transcript search, and history filters
are deferred.

**Requirement: Find documents across Projects.** [Workspace Search](../design-system.md#workspace-search)
covers current Plans, PRDs, ADRs, approved Work Records, the design system, and domain-language documents
in enabled, registered Projects. Quick search and the full results page keep the same query, filters, and result
order. Users can filter by Project and content type. Each result shows both. Exact matches for document and
Session names rank first.

**Requirement: Keep Session searches private.** Only the owner can find Sessions by name or by the first user
message. Agents searching for planning knowledge receive documents only. Search and filtering leave source
documents and Project settings unchanged.

**Requirement: Show current results.** Owners can refresh results to see recent edits. Search omits unavailable
documents and opens the current version of each result. If a Project is unavailable, Workspace identifies the
affected Project, marks results as incomplete, and keeps the other Projects searchable.

**Requirement: Show how work was verified.** [Work Record](runwield-core-prd.md#work-records) results include
a summary, source links, and completion notices. Results distinguish RunWield verification, user attestation,
closure without verification, and Epics marked done enough. Past results do not establish that a feature still
works today.

**Acceptance scenarios:**

- Two Projects have Plans with the same name. The owner can tell them apart in quick search and sees them in
  the same order on the full results page.
- A phrase appears only in a Session’s first user message. The owner finds the Session by that phrase.
  An Agent searching for the phrase receives no Session content.

### Device pairing and remote trust

**Scope and maturity:** Current.

**Requirement: Control which devices have access.** Each [pairing request](../design-system.md#pairing-code-panels)
expires after a short time and requires the owner’s approval. Paired browsers and installed apps stay authorized
across launches and Workspace restarts. The owner can [list paired devices](../design-system.md#settings-and-devices)
and revoke access at any time.

**Requirement: Limit remote access.** Workspace requires a private network and encrypts remote connections.
Each paired device can access only registered Projects. The same device permissions apply to every browser action.
Other websites cannot act on the owner’s behalf, even in a paired browser. Shared Plan links and Workspace
pairing grant separate permissions.

**Requirement: Protect sensitive actions and credentials.** The owner must explicitly authorize consequential
execution, terminal, filesystem, and destructive actions and can review a record of those actions. Workspace keeps
secrets and credentials out of documents, Session Transcripts, repository artifacts, and persistent URLs.

**Acceptance scenarios:**

- The owner revokes a paired phone’s access. The phone loses access to Workspace until the owner pairs it again.
- A reviewer opens a Shared Plan link in an unpaired browser. The link grants access only to the shared review.
  The owner’s Workspace stays private.

### Retained Local Prototype Review

**Requirement: Inspect and annotate local prototypes in the browser.** When a reviewed Plan has active prototypes,
Plan Review offers a `Prototype` view that renders each sealed HTML revision in a self-contained sandbox. Reviewers
can switch prototypes, revisions, screens, and states (when declared), toggle between `Interact` and `Annotate` modes
on desktop, keyboard, and narrow screens, and queue element-level feedback without storing comments in the Plan Store
or Plan share server. Queued annotations carry the exact prototype, revision, screen or state context, and target
element back into Planner conversation and approval handoff, while excluded notes stay out of approval. Interactive
prototypes can also emit structured selections when the reviewer clicks a confirmation control inside the prototype,
staging those choices visibly in the review sidebar (and filling matching open Plan questions when applicable) until the
reviewer sends feedback or approves.

Session-scoped prototypes (created before a Plan exists, such as in Ideator) open from Session artifacts in the same
sandboxed interactive viewer with revision, screen, and state switching, `Interact` and `Annotate` modes, and an
action to send formatted annotation feedback directly back to the active Session.

**Acceptance scenario:** Switching to `Prototype` mode renders the sealed HTML in a self-contained sandbox, switches
screens and states cleanly, carries queued annotations into Planner conversation and approval handoff, and drops
excluded notes from approval. Opening a Session-scoped prototype from Session artifacts lets the user interact,
annotate elements, and send feedback back to the Session.

### Product Review and Technical Handoff

**Requirement: Choose when technical planning starts.** Workspace shows **Product Review** for a
new or reopened product draft. The owner chooses **Planner** or **Architect**, then selects one of
two actions under [Core’s product acceptance rules](runwield-core-prd.md#product-planner-and-technical-handoff).

- **Accept and continue** saves the agreement and starts technical planning with the chosen Agent.
- **Accept and save for later** saves the agreement and Agent choice without starting a conversation.

Both actions leave the Plan in draft. Product Review offers no execution approval. Shared reviewers
cannot start Agent work or revise the draft.

**Acceptance scenarios:**

- The owner chooses Architect and **Accept and continue**. Architect receives the accepted agreement
  and queued feedback. The owner can continue planning without repeating earlier decisions.
- The owner chooses Planner and **Accept and save for later**. Planner waits until the owner resumes
  planning. No implementation starts.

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
7. Leave the TUI open, continue the Session from a phone, then reload the saved conversation in the TUI.
   Repeat in the other direction with a long conversation and a follow-up after a completed Plan.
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
- Users can tell durable knowledge, private transcript history, and code changes apart.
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
- Requiring Git, GitHub, pull requests, or worktrees for every workflow.
- A raw WebTUI as the main Session experience.
- Blind workflow replay after a crash, or repeating unfinished work whose outcome is unknown.
- Separate hosted execution environments per Project.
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
