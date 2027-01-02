# Product Requirements Document: RunWield Connect

**Living central PRD** for using RunWield inside an external coding agent.

## Objective

**Keep your agent. Add RunWield planning and verification.**

Connect is a first-class way to use RunWield. Users can stay in their preferred host for the entire workflow
without adopting the RunWield TUI or Workspace.

## Problem Statement

Teams want to keep their coding agent, conversation history, and model access while gaining a reliable record of
what they approved, what changed, and which checks passed. They need to pick up interrupted work even when the
original conversation is gone.

## Target Users

Connect serves individuals and teams who want RunWield for selected requests in their existing coding host.

- [Claude Code](../user-documentation/connect-claude-code.md) offers a [FEATURE Preview](#preview-acceptance)
  for Planned Changes.
- [Codex](../user-documentation/connect-codex.md) targets the desktop app and CLI. Both are available for
  [FEATURE Preview qualification](#codex-acceptance). Neither has qualified a complete live workflow yet.
- OpenCode and then Pi are future targets.

## Capability Requirements

The host owns the conversation and every model call. RunWield Core keeps Plans, review decisions, verification
results, recovery information, delivery evidence, Work Records, and Project memory.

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

Users get the same Plan, approval, verification, and delivery outcomes for supported work in Claude Code and Codex.
When a host limits a capability, Connect explains the limitation and what the user can do instead.

Users and Agents can perform the same Connect operations through MCP and the `wld attached` CLI. Both give the
same results for the same request, including guidance when a request is invalid.

<a id="per-request-opt-in"></a>
<a id="installation-and-inactive-use"></a>
<a id="starting-an-attached-workflow-with-connect"></a>

### Explicit per-request activation

**Installation and permissions**

Users install `wld@runwield` from the **RunWield** marketplace (`runwield`) in their host.

| Host | Add the marketplace | Install the plugin |
| --- | --- | --- |
| Claude Code | `/plugin marketplace add RunWield/plugins` | `/plugin install wld@runwield` |
| Codex CLI | `codex plugin marketplace add RunWield/plugins` | `codex plugin add wld@runwield` |
| Codex desktop app | Use the Codex CLI for the app’s configuration | Choose **RunWield Connect** under **Plugins** in the RunWield marketplace |

Connect requires a compatible host and [local RunWield Core](https://runwield.dev/downloads) with `wld` on
`PATH`. Users keep their host's model access without signing in to another model provider. Users review changes
in a browser and need Git for isolated publication.

The host discloses access to local tools and Project files. Its permissions still apply. Installing Connect
adds no hooks or permission changes. Disabling, uninstalling, or upgrading from `connect@runwield` preserves
saved work.

**Starting a request**

Users choose Connect for one request in a trusted Project. The host lists the available commands or Skills.
Connect never invokes itself. Outside the selected request, Connect leaves ordinary prompts, tools, and other
conversations alone. Installing Connect does not cause RunWield to read prompts or inspect a repository.

| Host | Start a request | Continue saved work |
| --- | --- | --- |
| Claude Code | `/wld:request <request>` | `/wld:plan-review` for planning or review, `/wld:implement` for a ready Plan or ongoing implementation, `/wld:validate` for validation, Code Review, and delivery |
| Codex | `$wld:run <request>` | `$wld:run resume` for the most recent open work in the repository |

**Planned.** Users can optionally add Project context and seed memory from their host before or after the
first request. Claude Code does not currently offer `/wld:init`.

**Resuming work**

- When the user's intent is unclear, ask whether to start or resume. Resume requires no workflow ID and starts
  nothing if there is no open work.
- Show the originating host, current step, and Plan name, or summarize the request if there is no Plan yet.
  An explicit resume in the same local repository is enough to switch hosts. Keep prior approvals, pending
  decisions, and work in progress without transferring the original conversation.
- **Approve for Later** saves the approved Plan and stops. A later explicit resume or implementation request
  can start the work.
- A host turn waiting for browser review receives the decision. If the turn has ended, resuming retrieves the
  saved outcome. Closing the browser leaves an undecided review open.

For example, a user who approved a Plan for later in Claude Code can open a fresh Codex conversation and
use `$wld:run resume` to continue that Plan without repeating the approval.

### Host-owned role conversations

Current source supports Ideator and Guide in both hosts. See [Conversation acceptance](#conversation-acceptance)
for the scope verified so far.

| Role | Claude Code | Codex | What users can do |
| --- | --- | --- | --- |
| Ideator | `/wld:ideator` | `$wld:ideator` | Explore an idea through questions and research. Ask Ideator to save a PRD and report its path. |
| Guide | `/wld:guide` | `$wld:guide` | Get an explanation with sources from the Project. Ask Guide to save it as Markdown or single-page HTML. |

An idea or question sent through the usual request command gets the same interview or answer as direct entry.
Both roles continue across replies, respect the Project's current Agent and Skill preferences, and save
documents only on request. Guide leaves code, settings, and workflow documents unchanged. When a role needs
a missing capability, such as image creation or Memory, explain the limit and any required update.

The host keeps and restores the discussion. Core stores no copy of the conversation. Asking Guide a question
while a Plan awaits review leaves that Plan and its pending decision available through Connect resume.

Only an explicit request to plan starts planning. Carry forward the agreed task and relevant references
without copying the transcript. Saving a PRD starts no delivery work. Saving a draft Plan leaves it in
planning until submission for review.

<a id="host-owned-model-execution"></a>

### Host-owned reasoning

The host makes every model call, including delegated work, with the user's existing model access. Connect
requires no separate model credentials or RunWield account. If the host cannot provide an independent
review or another required capability, Connect explains the limitation and how to continue.

Agents use the Skills and Project overrides that apply to their roles. The independent reviewer evaluates
the changes directly, without Skills.

**Codex role preferences**

Codex users can save a model and thinking level for each role. Supported roles are Router, Ideator, Guide,
Planner, Engineer, Frontend Engineer, independent reviewer, review-feedback Engineer, and Recorder.

- Each choice uses the Project preference first, then the personal preference, then the Codex default.
  Choosing `inherit` explicitly restores the Codex default for that choice. For example, a Project can
  set Planner's thinking level while keeping the user's personal model.
- Changes take effect the next time the role starts. Work in progress continues with its original settings.
  Preferences persist across chats and apply when resuming work in Codex, even if it began in Claude Code.
- Ideator and Guide use the current conversation with inherited settings. Choosing a specific model or
  thinking level starts a separate discussion without the prior transcript. Follow-up replies stay together.
- If Codex cannot honor a choice, explain what the user can change and keep delivery work resumable.
  Never silently substitute a model or thinking level.

These preferences affect only Connect in Codex. See the [Codex guide](../user-documentation/connect-codex.md#choose-a-model-and-thinking-level-per-role)
for setup and [Codex acceptance](#codex-acceptance) for tested support.

<a id="runwield-owned-workflow-truth"></a>
<a id="one-verification-meaning"></a>
<a id="shared-product-behavior"></a>
<a id="review-experience"></a>

### Shared Plan and verification outcomes

**Find saved work**

Connect shows the same saved Plans and Work Records as other RunWield clients, regardless of branch or
worktree. Users can still read saved documents when the execution checkout is unavailable. After reconnecting,
users see the latest saved edits. See [Core's remote connection rules](runwield-core-prd.md#remote-connection).

- The host can read the selected Plan and [search permitted Work Records](runwield-core-prd.md#work-records)
  without broad access to the user's home directory. Connect shows the same ranked results and record
  status as Core. It distinguishes a failed search from no matches and explains access restrictions
  without revealing restricted content.
- [Imported Plans](runwield-core-prd.md#plan-authoring-and-external-adoption) start as drafts. Unimported
  Markdown files stay out of the Plan list. If another client changes a Plan, Connect asks the user to
  refresh before submitting edits.
- Planner can [archive or delete obsolete Plans](runwield-core-prd.md#listing-direct-deletion-archiving-and-pruning)
  and continue planning without disrupting unrelated work.

**Show what needs attention**

Users and Agents need a short summary of the current step, pending decision, and next available action.
Checking status leaves the work unchanged. For example, users should see that Code Review is pending
even when an earlier Plan review shows approval. See [open questions](#open-questions).

When the verification command is missing, Connect can use one the user supplied in the request or approved
Plan. Show the command and its source. Otherwise, ask the user before running checks.

**Plan review and approval**

Users review Plans in Plannotator under the [shared Plan review rules](runwield-core-prd.md#plan-review).
They can send edits, annotations, and images to the host and review the revised Plan on the same page.

- **Approve & Run** starts the reviewed work once it is ready. **Approve for Later** waits for an explicit
  start. Approval alone never authorizes an immediate start.
- Approval applies to the work and delivery choices shown. A meaningful change requires a fresh decision.
  Formatting alone preserves approval. A stale review cannot replace a newer decision.
- Resuming restores the pending review or the saved decision, including the user's choice of when to run.
  Canceling review returns to the host and leaves the work open.

<a id="saved-sequence-review"></a>

**Review a saved Sequence**

Users can open a saved Sequence in either host and review its overview and child Plans together in execution
order. They can chat, edit or annotate individual children, and refresh the group when a Plan changes.

**Approve for Later** saves approval for the group. **Approve & Run** starts only the first eligible child.
After publication, Connect names the next eligible child and waits for separate authorization.

**Review chat and Code Review**

Users can ask their current host about selected text or code in either Plannotator review. Questions leave
the review open. A request for changes brings the revised Plan or rechecked diff back to the same page.
Only an explicit review decision counts as approval.

The Project's `codeReview` setting determines whether Connect skips Code Review (`none`), offers it (`ask`),
or requires it (`always`). **Send Annotations** requests repairs. RunWield rechecks the changes before
presenting the updated diff. Approval applies only to the changes the user reviewed.

**Verification and delivery**

[Core's verification and delivery rules](runwield-core-prd.md#execution-validation-and-recovery) apply in
every host. **RunWield Verified** has the same meaning across clients. An Agent's completion report alone
cannot verify work. If the host cannot complete a required step, explain the blocker and offer the user
a supported way to continue or deliberately end the work.

- Report Git publication only after RunWield confirms it. If a conflict prevents publication, attempt repair.
  If the conflict remains, preserve the work and explain what still needs attention.
- For approved work outside Git, report completion in place without claiming publication.
- If an approved Git Plan produces no changes, show Engineer's report and ask the owner to decide.
  **Mark verified** records **User Verified** while the diff remains empty. Show that checks, reviews,
  and publication were skipped. **Come back later** leaves the Plan **Implemented** and the decision open.

See [Preview acceptance](#preview-acceptance) and [Codex acceptance](#codex-acceptance) for the scope
verified in each host.

<a id="isolation-first-planned-execution"></a>

### Isolated implementation

**Protect the user's work.** When an approved Git Plan is ready to run, the host follows the user's
[approval choice](#shared-plan-and-verification-outcomes). **Approve & Run** needs no second confirmation.
The host shows the execution directory and branch, discloses any RunWield changes to `.gitignore`, and
keeps implementation separate from the user's checkout. Existing edits and untracked files stay intact.

**Ask before editing in place.** In a Project without Git, explain that work changes the current files
directly and lacks Git isolation, recovery, and publication. Ask for consent unless the user has already
granted it for planned work in this Project. Declining leaves the Plan ready until the user chooses to
continue. If Git isolation fails, stop and explain the problem. Never silently switch to in-place editing.

**Show what has passed.** **Implemented** means the host has finished the approved changes. Validation
and delivery still need separate confirmation. Connect follows [Core validation and recovery](runwield-core-prd.md#execution-validation-and-recovery)
and [independent review](runwield-core-prd.md#semantic-review-and-repair).

- The user can follow checks and answer any decisions in the host. The host never guesses a decision.
- An independent reviewer inspects the actual changes. After repairs, RunWield rechecks the revised work
  and requires a fresh independent assessment.
- When validation passes, continue to the configured Code Review, recording, and delivery steps without
  requiring a separate delivery command. Report what was delivered and any merge or pull request still
  left to the user.

<a id="structured-evidence-not-transcript-import"></a>

### Artifact privacy and records

**Keep host conversations private.** RunWield keeps the explicit request, work products, decisions, and
evidence needed to complete or resume the work. It never imports or indexes the host transcript.
Work Records and Project memory draw on the saved work and its outcomes.

**Keep review chat temporary.** Messages, selections, and replies remain available while the review
round is open, including after a restart. They disappear when the round closes and stay out of Work
Records, memory, telemetry, and delivery evidence. The revised Plan or code reflects the requested
change. A brief summary can explain a repair without preserving the conversation.

**Report recording separately from delivery.** [Core's Work Record rules](runwield-core-prd.md#work-records)
apply to Connect. When automatic recording is on, the Delivery Report explains that the Epic record
covers its children. If recording fails, publication can still succeed. Show both outcomes and how to
recover the missing record. A proposed replacement leaves the earlier record current until the user
confirms with `wld wr supersede`.

**Suggest manual checks.** After delivery, the host suggests checks from the Plan in conversation,
except for Epic repairs. These suggestions are independent of the [Manual QA checklist setting](runwield-core-prd.md#manual-qa-checklist).
They create no saved checklist and do not imply that the user ran the checks or verified the work.

Connect follows the Project's PRD structure and [shared authoring guidance](runwield-core-prd.md#capability-organized-product-requirements-id-prefix-core-prd).

<a id="lazy-project-onboarding"></a>
<a id="local-on-demand-core"></a>
<a id="recovery-experience"></a>

### Lazy project setup and recovery

**Start in a trusted repository.** Users can make their first request without running `wld init` or
starting a background service. Starting and routing a request leave repository files untouched.
Preview required changes before making them. If RunWield cannot save work safely, explain what the
user needs to fix and leave the repository unchanged.

**Follow the Project.** After a confirmed [Project move or link](runwield-core-prd.md#project-identity),
users can find the same open work. An unrelated repository at an old location gains no access. Users
can plan and review in a linked clone, then start implementation there. Once implementation starts,
other linked clones can show progress but cannot take over that execution.

**Resume after interruption.** Use the host's [resume commands](#explicit-per-request-activation) from
a new conversation. Show what is running, what is waiting for the user, and what still needs attention.

| When this happens | What the user can expect |
| --- | --- |
| Planning or review stops | Continue the saved request or draft, including a selected Epic child. Reopen a pending review or use its saved decision. |
| The host stops during implementation | Continue with the same changes in the original execution directory. |
| Checks take a long time | See progress while checks run. A slow check alone does not call for recovery. |
| Closing the host interrupts checks | Resume reruns interrupted checks without counting the interruption as a failed check or a repair. |
| The user pauses validation | Work stays paused until the user asks to continue. |
| Publication may already have happened | Confirm what reached the destination before retrying. Ask the user if the outcome is still uncertain. |

Cancellation of a turn, a host quota limit, or a failed attempt leaves unfinished work available.
Follow [Core recovery](runwield-core-prd.md#workflow-completion-and-automatic-recovery) for safe continuation,
retry, and deliberate abandonment.

<a id="host-compatibility"></a>
<a id="product-constraints-and-compatibility"></a>
<a id="documentation-and-positioning"></a>

### Compatibility and honest availability

Before users rely on a host, explain which workflows it supports, which permissions it needs, and
where isolation, independent review, cancellation, or recovery is limited. Role instructions guide
Agent behavior. The host's permissions determine what tools the Agent can actually use.

- An unsupported host or incompatible plugin cannot start or change work. Connect explains how to
  proceed and keeps status available for recovery without revealing restricted content.
- An untested version of a supported host can continue quietly unless a known incompatibility applies.
  Compatibility with a version family does not establish that every version or interface was tested.
- The [Claude Code guide](../user-documentation/connect-claude-code.md) and
  [Codex guide](../user-documentation/connect-codex.md) identify tested versions, installation and
  update options, permissions, privacy, recovery, and how to disable or remove the plugin.
  They distinguish published features from features available only in source.

<a id="first-class-product-organic-conversion"></a>

### First-class Connect use

Users can complete supported workflows in their host and browser after installing local Core.
Neither a RunWield account nor another RunWield interface is required. Disclose that planning, independent review, repairs, and recording can each
consume the user's host quota.

With Connect, the external host runs the Agent. With [ACP](runwield-acp-protocol-prd.md), an external
client controls a RunWield Session.

## End-to-End Preview Acceptance Journey

A user installs Connect, opens a trusted Git repository with no prior RunWield setup, and asks for a
Planned Change. They discuss the Plan in the browser, request a revision, and approve it. The host
implements the change in isolation. The user can interrupt the work and resume without losing edits
or repeating decisions.

Checks and independent review catch a problem. The host repairs it and RunWield verifies the changes
again. The user reviews the updated diff when configured. They can see where the work landed and
whether a Work Record was saved. Their conversation stays private, and ordinary host use continues
unchanged when they disable Connect.

## Release Strategy

### Preview and stable releases

Qualify each host and interface separately. A FEATURE Preview covers the complete Planned Change
journey on the named surface. Other request types, including Quick Fixes, need their own qualification.

Stable support requires all applicable request types, repeatable verification and recovery, and
reliable upgrades, disablement, and removal without loss of saved work.

## Success Criteria

### Preview Acceptance

The [Claude Code FEATURE Preview](../user-documentation/connect-claude-code.md#tested-scope) has passed
the end-to-end journey in a headless run with permissions bypassed in a disposable repository.
Before release, the same journey must pass interactively with default permissions on the final build.

### Codex acceptance

[Codex qualification](../user-documentation/connect-codex.md#scope-and-evidence) covers installation
and a separate workflow run using source Skills. The installed plugin still needs to pass the complete
journey with default permissions in the desktop app and the CLI separately.

### Conversation acceptance

In source builds of both hosts, users can start Ideator and Guide conversations directly or through
a routed request, follow up, and ask Ideator to save a PRD. An explicit request to plan takes the
user through to browser review. Installed-plugin conversations, desktop behavior, default permissions, and
delivery beyond review remain outside the scope of those checks.

### Stable Product Outcomes

Judge Connect by whether users can start and finish verified work, recover interrupted work, and
keep using Connect across Projects. Follow [Core's measurement and privacy rules](runwield-core-prd.md#usage-measurement-and-export).
Keep prompts, transcripts, source code, secrets, and sensitive paths out of metrics.

## Out of Scope

Connect leaves model access, billing, and ordinary conversations with the host. It offers no guarantee
of tamper-proof enforcement and does not replace external ticket management.

## Open Questions

- How should Connect handle work that depends on an unmerged Plan Branch before implementation starts?
- How can users and Agents tell which step and decision are current when, for example, the Plan is approved
  but Code Review is still pending?
- If the host turn has ended, should Connect automatically continue when the user finishes browser review?
- Which permission prompts do users see during a complete interactive Claude Code workflow with default permissions?
