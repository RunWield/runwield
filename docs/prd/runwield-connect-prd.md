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
Connect does not request a new Work Record for an Epic child. If automatic recording is on, the Delivery Report
explains that the Epic record covers the child. Connect still honors a saved Recorder decision when delivery resumes.

One invalid submission returns validation errors and allows one fresh Recorder retry. A second invalid submission
records failure and does not block publication. The delivery notice separates delivery from recording failure.
Supersession proposals remain “decide later” during Attached delivery; the notice names `wld wr supersede` for later
use. The earlier record remains current until explicit confirmation.

**Requirement: Suggest manual checks without a Core Manual QA turn.**

Attached delivery starts no Core Operator or Manual QA model turn and saves no Epic-child Manual QA artifact. After
`delivered`, the host suggests manual checks from the Plan in the conversation, except for Epic repair Plans.
RunWield does not save these checks as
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
- **Conversation-only manual checks:** After ordinary delivery, the host suggests checks from the Plan without a Core
  Manual QA turn or saved checklist. The suggestion does not claim that the checks ran. After an Epic repair, Connect
  omits the suggestion.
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
- [Optional host setup](#explicit-per-request-activation) is planned for richer Project context and memory.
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
- Host-specific guides must cover installation, the host's activation and setup options, review,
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

In source-package checks, Guide and Ideator each answered an initial request and a follow-up in both Claude Code
and Codex, through direct and routed entry. Ideator saved the requested PRD. Planning began only when the user
asked for it and reached browser review. Installed-plugin conversations, desktop behavior, default permissions,
and delivery beyond review remain unverified by these checks.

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

- How should Connect handle work that depends on an unmerged Plan Branch before implementation starts?
- How can users and Agents tell which step and decision are current when, for example, the Plan is approved
  but Code Review is still pending?
- If the host turn has ended, should Connect automatically continue when the user finishes browser review?
- Which permission prompts do users see during a complete interactive Claude Code workflow with default permissions?
