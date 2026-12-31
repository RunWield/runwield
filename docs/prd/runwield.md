# Product Requirements Document (PRD): RunWield

**Document role: Living central PRD.** Product vision, guiding principles, and the relationship between Core, Workspace,
and Connect.

Keep this document as current product guidance. Fold lasting requirements from completed feature PRDs here;
implementation steps belong in Plans, architectural choices in ADRs, and delivery evidence in Work Records.

<a id="1-vision--strategy"></a>

## Vision & Strategy

**RunWield** is collaborative software planning with AI.

RunWield helps software teams figure out what to build, shape the work into reviewable Plans, execute approved work
through a local open-source harness, and preserve distilled records so future planning starts from what the team already
learned.

The product loop is:

```text
ideate -> plan -> execute -> record -> use records to plan better
```

RunWield should not be positioned as an agent management platform, issue tracker, ticket system, Scrum tool, or generic
AI chat product. Agents are implementation partners inside the planning loop, not the product category.

<a id="2-product-architecture"></a>

## Product Architecture

<a id="21-runwield-core"></a>

<a id="1-runwield-core"></a>

### RunWield Core

**RunWield Core** is the free local harness and runtime. It owns the canonical local workflow:

- local `wld` CLI
- interactive TUI
- local web UI clients
- Sessions across TUI, browser, and ACP-compatible external clients
- Router, Ideator, Product Planner, Planner, Architect, Slicer, Engineer, Operator, Reviewer, Tester, and Recorder agents
- local Plans, PRDs, ADRs, and Work Records as markdown artifacts
- local execution, validation, and recovery workflows

Core remains free forever for individual use. Its MIT-licensed CLI, TUI, personal browser Workspace, and ACP server
provide the local planning-to-record loop without a RunWield account or subscription. Model providers may charge for usage.

The detailed Core product requirements live in [runwield-core-prd.md](runwield-core-prd.md). This root PRD summarizes
Core only enough to place it inside the broader RunWield product architecture.

<a id="22-runwield-workspace"></a>

<a id="2-runwield-workspace"></a>

### RunWield Workspace

**RunWield Workspace** is the personal browser environment included in Core. It serves one owner working across
Projects and moving between the TUI, browser, and phone.

Workspace focuses on:

- Plan and Epic boards, review, and workflow actions
- personal Session continuity across screens
- PRD, ADR, and Work Record visibility and knowledge search
- paired-device access and explicit Project registration
- self-hosted encrypted Shared Plan review through capability links

The detailed requirements and maturity of each capability live in
[runwield-workspace-prd.md](runwield-workspace-prd.md).

**Target direction:** Workspace also becomes an Electron desktop application sharing the browser UI and controlling
the independent `wld` runtime through ACP and extensions. The first delivery is free local work without a Workspace
account. Later capabilities add an optional hosted Workspace identity and cloud features, plus access to a runtime on
another network machine. Native mobile apps are deferred. These are targets, not available product claims; the owning
[desktop](runwield-workspace-prd.md#desktop-workspace),
[identity](runwield-workspace-prd.md#workspace-identity-and-cloud-services), and
[network runtime](runwield-workspace-prd.md#network-runtime-access) requirements distinguish their maturity.

<a id="23-runwield-connect"></a>

<a id="3-runwield-connect"></a>

### RunWield Connect

**RunWield Connect** is the plugin ecosystem that brings RunWield planning, verification, recovery, Work Records, and
memory into external agent hosts such as Claude Code, Codex, OpenCode, and Pi. It begins with first-party plugins built
and compatibility-tested by RunWield.

The external host remains the user's interface and makes every model call. RunWield Core supplies the durable workflow
authority and local operations on demand. A user explicitly activates Connect for an individual request; installing a
Connect plugin must not alter ordinary host behavior.

Connect is a first-class way to use RunWield, not a deliberately weakened trial of Core or Workspace. Its detailed
requirements live in [runwield-connect-prd.md](runwield-connect-prd.md). That document retains **attached mode** and
**Attached Workflow** as internal architectural terms while using RunWield Connect as the public product name.

The Claude Code FEATURE Preview has recorded live acceptance with explicit source and permission limits. The Codex
adapter targets desktop and CLI through the native `$wld:run` skill and the same Core coordinator; both surfaces
remain unqualified for a complete live workflow. Installation, continuation across hosts, and qualification evidence belong to
the [Connect capabilities](runwield-connect-prd.md#capability-requirements) and the
[Codex guide](../user-documentation/connect-codex.md). Available source code does not imply published package or Stable
release availability.

When RunWield Core owns the Session and invokes another harness non-interactively, such as Claude Code through
`claude -p`, that harness is an **Execution Backend** alongside Pi. Execution Backends are Core
capabilities, not RunWield Connect plugins or separately branded product modes.

<a id="24-naming"></a>

<a id="4-naming"></a>

### Naming

- **RunWield**: public product and umbrella brand.
- **RunWield Core**: free local harness.
- **RunWield Connect**: plugins for using RunWield workflows inside external agent hosts.
- **RunWield Workspace**: free personal browser environment included in Core.
- **`wld`**: CLI command.
- **Wield**: acceptable shorthand after context is established.

Avoid public phrasing such as "Wield AI" because it risks brand collision and points toward the wrong category.

<a id="3-core-philosophies"></a>

## Core Philosophies

- **Planning is the category:** RunWield should own AI-native/collaborative software planning, not agent management.
- **Plan-by-Default:** Material work starts with a Plan unless it is explicitly a bounded operation or quick fix.
- **Artifacts over traces:** Durable team knowledge lives in Plans, PRDs, ADRs, and Work Records, not raw chat logs.
- **Private working space:** In-between user/agent conversations are private-first. Artifacts persist; chat minutia does
  not become shared project knowledge by default.
- **Local-first core.** Users can work with their Markdown documents locally. Workspace adds collaboration and
  search across Projects.
- **Distilled memory:** Future planning should use approved/final records and rationale, not noisy intermediate debate.
- **Owner control:** The user chooses when to share artifacts, approve work, and execute it.
- **Opinionated by default, adjustable where teams differ:** RunWield ships a complete workflow that works without
  setup. Teams adjust it only where real teams differ: agent instructions and skills, new agents inside the existing
  stages, a replacement prompt for a stage's agent, models and providers, validation commands, review gates, and
  document locations. Teams cannot redefine the main delivery workflow or attach new stages to it; new shapes there,
  such as Product Planner, enter as designed product capabilities. The proposed
  [Factory](runwield-factory-prd.md) runs the same workflows on another machine, with the owner near the loop instead
  of at the keyboard. A recipe connects an input, a RunWield workflow, and a destination. RunWield ships recipes and
  releases more over time, as with model presets and agents, and teams may also write their own recipes for RunWield
  to run. A recipe wires existing workflows; it cannot change their stages. A customization request must name the team
  workflow it fits.

<a id="4-core-objects"></a>

## Core Objects

<a id="41-plan"></a>

<a id="1-plan"></a>

### Plan

The **Plan** is the central product object.

A Plan connects:

- product or technical intent
- the proposed approach
- review and approval state
- execution readiness
- validation outcome
- links to related PRDs, ADRs, and later Work Records through derived references

Plans are prospective: they describe what the team intends to do and how.

Every Session and interface uses the same current Plan for the Project, regardless of branch or worktree.
Users can [import Plans](runwield-core-prd.md#plan-authoring-and-external-adoption) from a repository.
[Core Plan lifecycle](runwield-core-prd.md#plan-lifecycle) covers approval, progress, and completion.
[Publishing optional copies](runwield-core-prd.md#delivery-and-publication) with delivered work is a target.

Users can link a Plan to the external Ticket that prompted the work. RunWield works without an external tracker
and neither fetches Ticket data nor updates Ticket status.

<a id="42-prd"></a>

<a id="2-prd"></a>

### PRD

PRDs capture user needs, product intent, scope, and capability-organized requirements with acceptance scenarios. Each
capability has one owning PRD; current, target, and deferred behavior stay distinct. They are first-class planning
inputs that RunWield agents can create or refine within the user’s document conventions.

<a id="43-adr"></a>

<a id="3-adr"></a>

### ADR

ADRs remain the authoritative artifact for architecture and technical decisions. Work Records and Plans may reference
ADRs, but should not become a parallel technical-decision authority.

<a id="44-work-record"></a>

<a id="4-work-record"></a>

### Work Record

Work Records are retrospective planning-memory artifacts: what completed work produced, why it matters, deferred scope,
and lessons worth retrieving. They link to source Plans and preserve the actual completion confidence. They do not
replace ADRs, raw conversations, or Git’s commit history. Detailed generation, backfill, retrieval, and external-record
scope belong to [Core Work records](runwield-core-prd.md#work-records).

## Capability Ownership

These five documents are this project's living PRDs. The product-family capabilities below own shared product promises;
each surface document owns its detailed behavior. A reference adds context, not another independently maintained copy.

| Owning PRD                                                     | Capability scope                                                                                                                                |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [RunWield](#capability-requirements)                           | Reviewed intent, consistent cross-surface outcomes, durable knowledge, public documentation, independent adoption and privacy, support boundary |
| [Core](runwield-core-prd.md#capability-requirements)           | Routing, Plan review/lifecycle, execution, validation, recovery, Sessions, context, records, customization, PRD authoring                       |
| [Workspace](runwield-workspace-prd.md#capability-requirements) | Local boards and sharing, attention, browser/phone journeys, target desktop/identity/network access, Project access and search                  |
| [Connect](runwield-connect-prd.md#capability-requirements)     | External-host opt-in, host model ownership, host compatibility, privacy, setup and recovery                                                     |
| [ACP](runwield-acp-protocol-prd.md#capability-requirements)    | Client Sessions, target Workspace access, negotiated interactions, Telegram reference journey, recovery and conformance                         |

Core defines [what RunWield measures](runwield-core-prd.md#usage-measurement-and-export-id-prefix-core-usage) and
[how every usage report counts and explains results](runwield-core-prd.md#usage-reports).
[Workspace](runwield-workspace-prd.md#personal-usage-and-outcomes) owns browser access, navigation, and controls.

When behavior changes, update the owning capability and its acceptance scenarios in the same implementation change.
Other PRDs and Plans link to that owner. Proposed additions, changes, and removals stay labeled until reconciled with
actual delivery; unmet intent is retained explicitly. Keep the five-document ownership rule in this project's
`AGENTS.md`; bundled guidance supports any user's PRD structure.

## Capability Requirements

- [Reviewed intent and proportional work](#reviewed-intent-and-proportional-work)
- [Consistent workflow outcomes across surfaces](#consistent-workflow-outcomes-across-surfaces)
- [Factory recipes](#factory-recipes)
- [Durable capability requirements and planning memory](#durable-capability-requirements-and-planning-memory)
- [Public documentation](#public-documentation)
- [Independent adoption and private working space](#independent-adoption-and-private-working-space)
- [Supported customization boundary](#supported-customization-boundary)

### Reviewed intent and proportional work

**Scope and maturity:** Lasting product promise. Core’s capability sections distinguish the current baseline and
follow-up scope.

**Requirement: Review material intent before implementation.**

Users can clarify ideas, review intended changes while revision is cheap, and receive a level of planning appropriate to
the work. Inquiry and bounded operations stay lightweight; material planned work is reviewed before execution; large
projects become independently deliverable children. Work Kind preserves whether planned work is a bug, feature,
refactor, maintenance, or documentation.

Detailed owners: [Core request routing](runwield-core-prd.md#request-routing),
[Product Planner and technical handoff](runwield-core-prd.md#product-planner-and-technical-handoff),
[Retained local prototype storage](runwield-core-prd.md#retained-local-prototype-storage-and-tooling),
[Plan review](runwield-core-prd.md#plan-review), and
[Epic decomposition and hold](runwield-core-prd.md#epic-decomposition-and-hold). Workspace owns
[Product Review and technical handoff](runwield-workspace-prd.md#product-review-and-technical-handoff) and
[retained local prototype review](runwield-workspace-prd.md#retained-local-prototype-review), and may also offer direct
actions into Ideator, Product Planner, Planner, or Architect when the user already knows the artifact they need.
Product planning and acceptance stay separate from technical submission and execution approval.

**Acceptance scenarios:**

- Given a user exploring an idea, when they clarify product intent, the result can inform a capability-organized PRD and
  later a reviewed Plan without prematurely starting implementation.
- Given a small bounded fix versus a broad migration, when each is routed, the fix receives proportionate checks while
  the migration receives architecture and independently reviewed child work.

### Consistent workflow outcomes across surfaces

**Scope and maturity:** Lasting product promise; availability depends on the surface’s stated delivery scope.

**Requirement: Preserve approval and completion meaning across surfaces.**

Users receive the same meaning of approval, execution, validation, recovery, and completion through every supported
RunWield surface. Core supports independent local use. Personal Workspace supports the same owner moving
between screens. Connect preserves the external host’s conversation and model ownership. ACP exposes a RunWield-owned
Session through an external client. Core Execution Backends are another way to run turns inside Core, not Connect.

Detailed owners: [Core Session continuity](runwield-core-prd.md#session-continuity),
[Plan lifecycle](runwield-core-prd.md#plan-lifecycle), and
[execution, validation, and recovery](runwield-core-prd.md#execution-validation-and-recovery). Surface-specific
constraints and maturity belong in the ownership table below. Unsupported host or client behavior must be disclosed
without weakening shared completion claims.

A delivery workflow concludes only after confirmed publication or deliberate user abandonment. Internal failures are
intermediate conditions RunWield repairs automatically, hidden from the user. Waiting for a real user decision or
external prerequisite preserves the workflow. The detailed requirements and scenarios belong to Core execution and
recovery above.

**Acceptance scenarios:**

- Given an approved Plan saved for later on one screen, when the user opens another supported surface, it remains
  approved for later rather than starting implicitly.
- Given locally validated work whose target publication failed, when any surface shows its outcome, it reports the
  ongoing delivery and automatic recovery without claiming success or treating the failed attempt as a conclusion.
- Given a supported same-owner continuation, when the user changes screens, an idle open screen does not force a
  separate conversation or reserve the work.

### Factory recipes

**Scope and maturity:** Initial [personal Kubernetes deployment](../reports/factory-router.md) with GitHub Router recipes. Other unattended loops,
shared memory, production tenancy, and desktop/SaaS recipe management remain targets.

**Requirement: Deploy opinionated RunWield workflows as recipes.**

Recipes configure a supported `wld` workflow's input and publication. RunWield's accepted completion tools trigger
Core-owned transitions; hosting machinery admits work, schedules workers, and recovers execution. The factory does
not offer arbitrary categories or a generic agent graph. The first recipes send a GitHub issue's title and body to
[Core's standalone Router and comment publisher](runwield-core-prd.md#factory-router-execution), preserving its
opinionated triage result and the [ACP contract](runwield-acp-protocol-prd.md#factory-router-operations).

**Requirement: Keep finite batches distinct from one-item scheduled admission.**

A batch freezes up to ten oldest eligible open issues labeled `test`. A standing recipe wakes hourly by default and
admits at most one eligible issue when its project has no unfinished work. Both exclude pull requests, configured work
labels (initially `status:in-progress`), and retained issue claims from either recipe. An empty selection is a visible
successful no-op. Every issue retains its stable GitHub identity and a shared registered Project ID independent of
folder names. Clients use namespaced Kubernetes resources; worker permissions are limited to their own execution.
This is a trusted personal deployment, not completed tenant authorization in Core.

**Acceptance scenarios:**

- Given twelve eligible issues, a batch freezes the oldest ten and produces one Router run per issue; replaying the
  admission after interruption does not expand membership or duplicate runs.
- Given unfinished batch or project work, a scheduled wake records no admission. After that work completes, a later
  wake selects the oldest remaining unclaimed issue. Completed issues remain claimed even if their label remains.
- Given no eligible issues, both modes complete without launching a Router or posting comments.
- Given an admitted issue, the Router sees its title and body, and its accepted report drives a Core-owned comment.
  Completion requires the publication receipt; the controller does not interpret model prose or publish independently.
- Given a failed process or replaced pod with intact storage, the same operation resumes through Core's recovery
  contract. An uncertain remote publication remains pending until reconciled; it is not falsely marked complete.

### Durable capability requirements and planning memory

**Scope and maturity:** Lasting product promise; capability authoring guidance is agreed here.

**Requirement: Keep requirements and reusable outcomes discoverable.**

Users can find what a capability must do in its owning PRD, why architecture was chosen in an ADR, what work is planned
in a Plan, and what completed work taught the team in a Work Record. Requirements stay organized by capability with
named observable outcomes and acceptance scenarios. Shared requirements have one owner and references; current, target,
and deferred behavior remain distinct. A Plan or record is not proof that an unmet target already works.

Project documents remain usable as Markdown outside RunWield. Users can switch interfaces without converting
their documents. Work Records summarize results and lessons. Git keeps the commit history. Operational memory
remains separate from these durable artifacts.

Detailed owners:
[Core capability-organized product requirements](runwield-core-prd.md#capability-organized-product-requirements-id-prefix-core-prd),
[Work records](runwield-core-prd.md#work-records), and
[project context](runwield-core-prd.md#project-context-and-initialization). Workspace owns
[durable knowledge search](runwield-workspace-prd.md#durable-knowledge-search).

**Acceptance scenarios:**

- Given a changed capability, when its implementation is delivered, its owning PRD and scenarios are reconciled in the
  same change and references remain useful without hunting through old Plans.
- Given an unimplemented proposal, when someone reads the living PRD, target scope stays distinguishable from current
  behavior.
- When a user plans related work later, relevant eligible records are available with their completion confidence,
  without treating raw transcript debate as settled requirements.

### Independent adoption and private working space

**Scope and maturity:** Lasting product promise.

**Requirement: Support independent use without exposing private conversations.**

Users can adopt Core, Workspace, or Connect for the value each provides. Core remains independently useful locally;
Connect is a supported destination rather than a deliberately weakened trial. Workspace earns adoption through browser
continuity, Plan review, and knowledge search.

Working conversations remain private-first. Shared knowledge comes from deliberate artifacts and synthesized outcomes.
RunWield does not impose job-title roles, external trackers, or forge pull-request review as universal prerequisites.

Detailed owners: [Connect first-class use](runwield-connect-prd.md#first-class-connect-use),
[artifact privacy](runwield-connect-prd.md#artifact-privacy-and-records), and Workspace
[Shared Plan collaboration](runwield-workspace-prd.md#shared-plan-collaboration).

**Acceptance scenarios:**

- Given a developer who uses only local Core or stays in Connect, when they perform supported work, feasible
  capabilities are not withheld merely to force Workspace adoption.
- Given a shared artifact, when another permitted person reads it, they do not automatically receive the author’s
  private conversation.
- Given a user sharing a Plan, reviewer access does not grant access to the owner’s other Projects or Sessions.

### Public documentation

**Scope and maturity:** Current. The public manual is available at `docs.runwield.dev`.

**Requirement: Find usable instructions.** Users can search and navigate a public manual for installing, using,
configuring, and troubleshooting RunWield. Internal PRDs, Plans, audits, research, and product proposals do not appear
as manual pages or search results.

**Requirement: Read documentation for the latest Stable release.** The public manual identifies and describes the latest
Stable release. Candidate and unreleased `main` behavior does not replace those instructions.

**Requirement: Correct documentation independently.** Maintainers can correct the current Stable manual without
publishing or changing a product release. Corrections remain present when the next Stable release updates the manual.

**Requirement: Release the manual with Stable.** Each Stable release includes a downloadable manual and updates
the public site. Readers keep access to the last valid manual if an update fails. Publishing a Candidate leaves
the Stable manual in place.

**Shared requirements:** [Core installation and updates](runwield-core-prd.md#installation-and-updates) owns truthful
package availability. [Core execution, validation, and recovery](runwield-core-prd.md#execution-validation-and-recovery)
remains authoritative for product delivery and recovery.

**Acceptance scenarios:**

- Given a new user, when they open the documentation home, they can reach installation, first-use, configuration, and
  troubleshooting guidance without navigating internal product records.
- A reader can download the manual for a Stable release alongside its binaries. Publishing a later Candidate keeps the
  public site on the latest Stable release.
- When a maintainer corrects the published manual, readers see the fix before another product release and can still
  find it in the next Stable manual.

### Supported customization boundary

**Scope and maturity:** Target product promise. No surface shows support tiers yet. Factory recipes are proposed in
the [Factory PRD](runwield-factory-prd.md), which inherits this boundary.

**Requirement: Make clear which experience RunWield supports.**

Users and support staff can always tell which parts of a run RunWield shipped and which parts the team changed or
wrote. Every piece of a run belongs to one support tier:

| Tier         | Examples                                                                                     | Who owns the outcome                                                                              |
| ------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Shipped**  | Default agents, shipped factory recipes, model presets                                       | RunWield, completely                                                                              |
| **Adjusted** | A shipped agent or recipe changed only at sanctioned points (prompt, schedule, scope, model) | RunWield owns the engine and the structure; the team owns its own text                            |
| **Custom**   | Agents and factory recipes the team writes                                                   | RunWield owns faithful execution and truthful records; the team owns whether the result is useful |
| **Outside**  | Third-party hosts, reassembled user interfaces, direct ACP clients                           | Best effort; RunWield guarantees only its published contract                                      |

The engine guarantee applies to every tier: a custom recipe can be bad, but RunWield never misreports what happened.
A wrong record, a lost result, or a failed self-repair is a RunWield defect, whatever ran. A custom recipe that
produces poor results is not.

Three behaviors keep the boundary visible:

- **Every run says what it used.** Sessions, Work Records, and diagnostic reports name the tier of each agent, recipe,
  and preset involved.
- **A failure can be replayed on shipped defaults.** The user can run the same work again with the shipped pieces, so
  a RunWield defect separates from a customization problem in one step.
- **Custom work looks different.** Surfaces mark adjusted and custom pieces wherever they appear, so nobody needs to
  ask which experience was in use.

**Acceptance scenarios:**

- Given a run that used a team-written agent, when the user opens its Work Record or a diagnostic report, the agent is
  identified as custom and the shipped pieces are identified as shipped.
- Given a custom recipe whose run failed, when the user replays the work on shipped defaults and it succeeds, the
  result shows the failure came from the customization.
- Given a custom recipe whose run completed, when its Work Record misstates what the run did, the problem is treated
  as a RunWield defect.

<a id="8-delivery-and-references"></a>

## Delivery and References

Core delivers the useful local planning-to-record loop. Personal Workspace makes that work usable from a browser and
phone. Connect brings the same workflow to supported external agent hosts. Each capability owner distinguishes
current delivery from proposed work.

The linked Core, Workspace, and Connect PRDs define their release outcomes. Architecture is recorded in [ADRs](../adr/);
RunWield tracks implementation work in [Plans](../user-documentation/workflows.md#working-with-plans).

### Living Product Requirements

These five PRDs own current product intent: RunWield summarizes the product, Core owns shared local behavior, Workspace
owns browser and collaboration journeys, Connect owns external-host use, and ACP owns external-client compatibility and
chat-channel integration. Feature PRDs explore unfinished proposals. After delivery, fold lasting requirements and
meaningful unresolved scope into the appropriate living PRD, update references, and remove the completed feature PRD.
Git history preserves its earlier text; Work Records preserve delivery evidence. Completion does not make historical
implementation restrictions current product policy.

<a id="9-product-non-goals"></a>

## Product Non-Goals

- Do not frame RunWield as agent fleet management.
- Do not become a customization engine or an agent-UI construction kit. Users should get a working process,
  not a platform they must assemble before it is useful.
- Do not compete through issue-tracker, ticket, Scrum, or Agile vocabulary.
- Do not persist raw chat traces as team planning memory by default.
- Do not make Git, GitHub, pull requests, or any external tracker mandatory artifact schema concepts.
- Do not treat forge pull requests as the default human review loop; forge-hosted review is an opt-in per repository or
  team.
- Do not treat Work Records as the audit history of the target branch; the git log owns commit-level history.

<a id="10-success-metrics"></a>

## Success Metrics

Core metrics:

- speed to first useful Plan
- percentage of planned work reaching verification
- percentage of verified planned work producing Work Records
- quality of recovered context when resuming Plans
- reduction in repeated planning questions caused by missing history

Workspace metrics:

- successful Session start and TUI → phone → TUI continuation with both screens left open
- user effort required to resume work remotely

- Plan review cycle time
- percentage of new Plans using retrieved Work Records, PRDs, or ADRs
- cross-project retrieval usefulness as rated by users
- Work Record edit/override rate after Recorder generation

[Mnemoteca]: https://github.com/gandazgul/mnemoteca
