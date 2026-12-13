# RunWield Entity Model

This document is the entity-model companion to [`architecture.md`](architecture.md). The architecture document maps
control flow, dependency direction, runtime boundaries, and source guides; this document maps durable entities,
transient workflow objects, adapter projections, and storage authorities.

## How to read this

These diagrams are conceptual entity relationships, not database schemas. Cardinality describes the domain relationship
that engineers should preserve, not a required table shape or serialization format. Entity names follow
[`docs/domain-language.md`](domain-language.md); diagram identifiers use underscores only so Mermaid renders
predictably.

## Project and artifact model

```mermaid
erDiagram
    WORKSPACE ||--o{ PROJECT : registers
    PROJECT ||--o{ SESSION : scopes
    PROJECT ||--o{ PLAN : stores
    PROJECT ||--o{ PRD : contains
    PROJECT ||--o{ ADR : contains
    PROJECT ||--o{ WORK_RECORD : stores
    PROJECT ||--o{ MEMORY : scopes
    PROJECT ||--o{ TICKET_REFERENCE : relates
    EPIC ||--o{ CHILD_PLANNED_CHANGE_PLAN : parentPlan
    PLAN ||--o{ WORK_RECORD : summarized_by
    PLAN }o--o{ TICKET_REFERENCE : links
    WORK_RECORD }o--o{ TICKET_REFERENCE : links
    PRD }o--o{ PLAN : informs
    ADR }o--o{ PLAN : constrains
```

- **Identity:** `Project`, `Session`, `Plan`, `Work Record`, and `Ticket Reference` are durable user- or project-facing
  entities. A `Plan` also carries a durable `planId`; an Epic is a `PROJECT` Plan, and a child `PLANNED_CHANGE` Plan
  points to its Epic through `parentPlan`.
- The Plan Store owns Plans and Work Records in the saved Project. The repository owns its PRDs, ADRs, and
  code. Workspace registers Projects and displays their artifacts.
- **Lifecycle:** Plans participate in Plan Lifecycle. PRDs, ADRs, Work Records, Memories, and Ticket References inform
  planning and navigation but do not participate in Plan Lifecycle. Mnemoteca stores project and global Memories locally.
- **Work Record cardinality:** A `Plan` accumulates zero or more `Work Records` over its lifetime, which is why this
  diagram shows `summarized_by` as one-to-many. At most one of them is the current retrievable record; the rest are
  superseded or archived. The execution diagram below shows that single current record as `produces_current`. The two
  edges describe the same relation at different points in time, not a contradiction.
- **Source-of-truth caveats:** Memories provide context rather than project authority. A `Ticket Reference` is a
  structured URL relation only. RunWield does not copy, own, or
  synchronize external Ticket content, status, or lifecycle.

## Session and Agent model

```mermaid
erDiagram
    PROJECT ||--o{ SESSION : scopes
    SESSION ||--|| SESSION_TRANSCRIPT : persists
    SESSION_TRANSCRIPT ||--|{ SESSION_TRANSCRIPT_SEGMENT : orders
    SESSION ||--o{ LIVE_EXECUTION : supplies_history_to
    LIVE_EXECUTION ||--o{ AGENT_SESSION : contains
    LIVE_EXECUTION ||--o{ CLIENT_ATTACHMENT : receives
    AGENT_SESSION }o--|| AGENT : invokes
    AGENT ||--|| AGENT_DEFINITION : configured_by
    AGENT_SESSION }o--o{ SKILL : loads
    AGENT_SESSION }o--|| TOOLSET : binds
    TOOLSET ||--o{ CUSTOM_TOOL : exposes
    AGENT_SESSION ||--o{ DELEGATED_AGENT_SESSION : delegates
```

- **Identity:** A `Session` is the stable user-facing thread in one Project. The in-process Runtime session ID, Pi
  Session Manager ID, and ACP protocol ID are scoped handles around that durable thread and must not be treated as the
  same identity.
- **Ownership:** Session transcript storage holds private raw messages and events. Each `HostedSession` holds an
  execution's mutable state. Several executions can use the same saved Session. A client attachment routes input and
  Stop to its selected execution without taking exclusive control.
- **Lifecycle:** An `Agent Session` is one invocation context inside a Session. Delegated Agent Sessions are disposable,
  context-isolated children whose result returns to the parent Agent Session.
- **Source-of-truth caveats:** Session Transcripts are private Session history. They are not Work Records, shared
  project knowledge, or default cross-Session Agent retrieval material.

## Plan workflow model

```mermaid
erDiagram
    USER_REQUEST ||--o| TRIAGE_REPORT : classified_by
    TRIAGE_REPORT }o--|| ROUTING_INTENT : selects
    ROUTING_INTENT ||--o{ PLAN : may_materialize
    PLAN }o--|| PLAN_STATUS : has
    PLAN ||--o{ PLAN_EVENT : records
    PLAN ||--o| PLAN_WORKFLOW_LEASE : claimed_by
    PLAN ||--o{ REVIEW_LOOP : reviewed_by
    REVIEW_LOOP ||--o{ FEEDBACK : returns
    FEEDBACK ||--o{ REVISION : drives
    REVISION ||--o{ REVIEW_LOOP : resubmits
    PLAN ||--o{ READINESS_GATE : passes_through
    PLAN_EVENT ||--o{ WORKFLOW_DECISION : informs
```

- **Identity:** `User Request`, `Triage Report`, `Feedback`, `Revision`, `Workflow Decision`, and `Readiness Gate` are
  workflow/context-scoped records or decisions, not long-lived project knowledge by themselves. The durable entity is
  the Plan, identified by its stable ID.
- **Ownership:** Router owns the Triage Report. Planner or Architect owns Plan drafting. Plan Lifecycle owns Plan Status
  transitions from recorded Plan Events. Plannotator supplies review decisions and Feedback.
- `PLANNED_CHANGE` and `PROJECT` are the Plan-producing classifications. The Plan Store reads or imports the
  older `classification: FEATURE` as `PLANNED_CHANGE`. The Work Kind `FEATURE` describes new functionality.
- **Source-of-truth caveats:** `Workflow Decision` tells callers what to do next without directly changing Plan Status.
  Durable status changes come from Plan Events applied through Plan Lifecycle.

## Execution, validation, and delivery model

```mermaid
erDiagram
    PLAN ||--o| EXECUTION_WORKTREE : runs_in
    EXECUTION_WORKTREE }o--|| WORKTREE_REGISTRY : registered_in
    EXECUTION_WORKTREE ||--o| PUBLICATION_CANDIDATE : seals
    USER_REQUEST ||--o{ MECHANICAL_VALIDATION : quick_fix_check
    PLAN ||--o{ WORKFLOW_VALIDATION : validates
    WORKFLOW_VALIDATION ||--o{ REVIEW_ISSUE_LEDGER : records_attempt
    REVIEW_ISSUE_LEDGER ||--o{ REVIEW_ISSUE : blocks
    REVIEW_ISSUE_LEDGER ||--o{ REVIEW_ADVISORY : notes
    WORKFLOW_VALIDATION ||--o| DIRECT_DELIVERY : publishes
    WORKFLOW_VALIDATION ||--o| CHANGE_REQUEST_DELIVERY : publishes
    CHANGE_REQUEST_DELIVERY ||--o| FORGE_CHANGE_REQUEST : opens
    PLAN ||--o| WORK_RECORD : produces_current
```

- **Identity:** An Execution Worktree has local filesystem, branch, baseline, and registry identity, but the Plan
  remains the durable workflow identity. A Publication Candidate is the exact locally validated revision intended for
  delivery.
- Plan metadata holds lifecycle outcomes and attempt state. The Project registry links each Plan to its
  worktree and Sessions. Git supplies branch, commit, merge, and delivery evidence.
- **Lifecycle:** Mechanical Validation is the no-Plan `QUICK_FIX` path. Workflow Validation is the Plan path and can use
  semantic review, repair loops, optional human code review, and delivery.
- **Source-of-truth caveats:** `Review Issue Ledger`, Review Issues, Review Advisories, validation command output, and
  runtime events are attempt-scoped evidence. A Forge Change Request is provider-owned delivery/navigation state;
  RunWield records delivery evidence but does not own the Forge lifecycle.

## Persistence and authority

The [persistence map](architecture.md#persistence-map) lists file locations within the saved Project.

| Entity or concept          | Stable identity                           | Source of truth or storage                                       | Lifecycle authority                              | Projection/cache notes                                                               |
| -------------------------- | ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Workspace                  | Workspace registration record             | Workspace registration                                           | Workspace application                            | Displays saved Plans, Work Records, and repository documents.                        |
| Project                    | Stable Project ID                         | Saved Project record and checkout identity marker                | Projects                                         | Workspace registration controls browser access.                                      |
| Session                    | Durable user-facing Session thread        | Saved Project `sessions/`                                        | Session Runtime and Pi SessionManager            | Runtime and ACP IDs are scoped handles.                                              |
| Session Transcript         | Pi Session Manager ID and ordered entries | Saved Project `sessions/`                                        | Pi SessionManager guarded by RunWield load rules | Private Session history.                                                             |
| Session Transcript Segment | Ordered segment within a Session          | Session transcript storage                                       | Session runtime/coordination layer               | Supplies isolated model-history context while preserving continuous Session history. |
| Agent Session              | Invocation context                        | Live Pi `AgentSession`; transcript entries after persistence     | Agent Handler and HostedSession                  | Execution/context-scoped; rebuilt or disposed as workflow changes.                   |
| Agent Definition           | Agent definition filename/name            | Bundled, home, and project agent definition Markdown             | Agent catalog and protected tool policy          | Layered configuration; display names are presentation values.                        |
| Skill                      | Skill package path/name                   | Bundled, home, project, or external-compatible skill directories | Skill catalog and invoking Agent policy          | Loaded instructions, not a workflow owner.                                           |
| Toolset and Custom Tool    | Effective tool names and call IDs         | Agent definition/tool registry plus runtime custom tool binding  | Tool registry and Agent Session binding          | Tool call events are runtime evidence, not durable project knowledge by default.     |
| User Request               | Submitted natural-language request        | Session transcript                                               | Active Session/Router turn                       | May materialize into a Plan, operation, answer, or no-plan quick fix.                |
| Triage Report              | Current-turn structured Router result     | Session transcript/tool result and workflow context marker       | Router and Agent Handler                         | Classification snapshot; later artifacts carry durable state.                        |
| Routing Intent             | Canonical enum value                      | Triage Report and saved Plan classification                      | Router/workflow normalization                    | Selects the workflow and responsible Agent.                                          |
| Plan                       | Stable Plan ID                            | Saved Project Plan Store                                         | Plan Store and Plan Lifecycle                    | New Plans and imported drafts use the same store.                                    |
| Epic                       | PROJECT Plan ID                           | Saved Project Plan Store                                         | Plan Lifecycle and Slicer                        | Contains child Plans.                                                                |
| Child PLANNED_CHANGE Plan  | Child and parent Plan IDs                 | Saved Project Plan Store                                         | Plan Lifecycle                                   | Executes and validates independently from its Epic.                                  |
| Plan Status                | Saved status field                        | Plan metadata                                                    | Plan Lifecycle                                   | Board moves use named lifecycle events.                                              |
| Plan Event                 | Named lifecycle fact                      | Workflow action and evidence                                     | Plan Lifecycle                                   | The Plan Store saves the resulting metadata.                                         |
| Plan Workflow Lease        | Project and Plan claim                    | Durable workflow coordination storage where implemented          | Workflow coordination layer                      | Distinct from Session Control and worktree registry locks.                           |
| Feedback and Revision      | Review-loop occurrence                    | Plan review interaction/transcript and rewritten Plan            | Plannotator plus Planner/Architect               | Feedback drives revisions; final Plan remains canonical.                             |
| Readiness Gate             | Approval-to-ready lifecycle step          | Plan Lifecycle transition evidence                               | Plan Lifecycle                                   | `PLANNED_CHANGE` reaches Ready For Work; PROJECT reaches Ready For Decomposition.    |
| Workflow Decision          | Semantic next-step instruction            | Live workflow result                                             | Workflow orchestrator                            | Ephemeral; does not mutate durable status by itself.                                 |
| Execution Worktree         | Path, branch, and baseline                | Git worktree linked from the Project registry                    | Projects and Workflow                            | Holds the files for execution.                                                       |
| Worktree Registry          | Project and Plan IDs                      | Saved Project `registry.json`                                    | Projects                                         | Links Plans to worktrees and Sessions.                                               |
| Publication Candidate      | Sealed commit/revision                    | Git commit/branch evidence                                       | Workflow Validation delivery logic               | Exact validated revision intended for publication.                                   |
| Mechanical Validation      | Validation attempt                        | Command output and runtime attempt evidence                      | QUICK_FIX validation loop                        | No Plan lifecycle, semantic review, or worktree registry mutation.                   |
| Workflow Validation        | Validation attempt for a Plan             | Validation output, Plan metadata, Git evidence                   | Workflow validation service                      | Promotes to verified only after required checks and delivery succeed.                |
| Direct Delivery            | Delivery mode selection                   | Git/local target proof and Plan delivery evidence                | Workflow validation publication                  | Local delivery mode; not a separate external review object.                          |
| Change Request Delivery    | Delivery mode selection                   | Publication evidence plus Forge provider relation                | Workflow validation publication and Forge        | Explicit delivery mode; Forge still owns review and merge lifecycle.                 |
| Review Issue Ledger        | Attempt ledger identity                   | Validation attempt context                                       | Reviewer loop                                    | Temporary per-attempt record; not durable planning memory.                           |
| Work Record                | Stable Work Record ID                     | Saved Project Plan Store                                         | Plan Store and Work Record operations            | Remains available when source Plans are renamed, archived, or deleted.               |
| Memory                     | Mnemoteca memory ID/scope                 | Mnemoteca project or global store                                | Memory tools and user/project preferences        | Locally stored context; not Plan lifecycle truth.                                    |
| Local Memory               | Mnemoteca memory ID/scope                 | Owner's local Mnemoteca collection                               | Memory tools and user/project preferences        | Project Memory retained in the owner’s local collection.                             |
| Ticket Reference           | Required external Ticket URL relation     | Plan or Work Record structured relation                          | RunWield artifact writer                         | Navigation/provenance only; external source owns Ticket lifecycle.                   |
| Forge Change Request       | Forge provider PR/MR identity             | Forge provider                                                   | Forge                                            | Delivery/navigation relation only; RunWield records local delivery evidence.         |
| PRD                        | Markdown artifact path                    | Repository documentation                                         | Product/documentation owners                     | Informs multiple Plans; no Plan Lifecycle status.                                    |
| ADR                        | Markdown artifact path                    | Repository documentation                                         | Architecture/documentation owners                | Constrains design; no Plan Lifecycle status.                                         |

[Mnemoteca]: https://github.com/gandazgul/mnemoteca
