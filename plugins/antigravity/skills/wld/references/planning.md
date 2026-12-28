# Planning and Plan review

Before dispatching any `plan` action, disclose `workflow.nextAction.projectSetup` paths, then call `start_planning`
with the current workflow ID, revision, operation ID, and `payload.actionId`. For an existing Plan, activation must
bind `payload.existingPlan: { planName, planId, targetBranch? }`. If continuing an older unbound workflow, supply that
same explicit selection to `start_planning`; do not reactivate. This is the Core-owned preparation boundary. Reuse the
operation ID after a lost response. A retry reuses the prepared workspace. Passive `status` and instruction reads never
prepare one.

Require `workflow.nextAction.planningRequired: false` and `planningCwd` before dispatch. An existing Plan also requires
its matching `planId`, `planName`, and `planPath`. Dispatch the worker in `planningCwd`; it must fetch its own native
`get_instructions` and verify the same authority in context before editing. Missing authority or failed preparation
stops dependent work for integration repair and native retry. Never create a worktree or relay instructions as a bypass.

Apply the skill's **Fresh Antigravity workers** dispatch rules before handling Router or Planner work. With an explicit
`model`, dispatch a fresh `wld-worker` subagent (`Workspace: "inherit"`) with the native `Model` override, workflow ID,
revision, action ID, and project directory. It fetches its own `get_instructions` and context. Before a Planner writes,
have it return `context.projectSetup` paths, disclose them to the user, then continue that worker via `send_message`.
It returns Router's structured `triage_report` outcome or Planner's full Markdown `body`, `name` on create, current
`expectedHash` on body replacement, and `settings` changes; this coordinating conversation submits the result through
the matching lifecycle tool. Workers make no lifecycle calls. Relay any question or blocker to the user; a question is
not a completed role result. With `"inherit"`, the initial roles can run in this coordinating conversation:

For `triage`, fetch `get_instructions` for the workflow and action IDs. Require contract `runwield.attached.triage/1`,
follow the Router instructions, and use `context.requestText` when restoring a request. Submit `triage_report` with the
issued `actionId` and the Core Triage fields in `payload.outcome`. Follow the returned action for the selected Routing
Intent. For `role_handoff`, follow [Ideator and Guide conversations](conversation.md): fetch current stateless
instructions for the returned role, apply its Antigravity dispatch preferences, and answer the original user request.
Router's handoff is not the answer; no Planner or workflow completion call follows it.

For `plan`, fetch current instructions and context; require `runwield.attached.planner/2`. On a mismatch, ask the user
to update Core and the Antigravity RunWield plugin, then stop. Use `context.planningCwd` for every command and edit, and
`context.planPath` for the bound existing Plan. Follow the Planner role and returned request, triage outcome, feedback,
image paths, and note. Before writing a Plan, show the returned `context.projectSetup` paths that Core will create; an
empty list means no setup files are added. Read a linked Plan with `read_plan`. Call `write_plan` with
`payload.actionId`, the full Markdown `body` including verification, `name` on create, and any `settings` changes. For
a replacement body, pass `planRevision` from `read_plan` as `expectedHash`. Omit `mode` to save a draft. Use
`mode: "review"` to submit with or without edits. For a rejected submission that still has a pending action, correct
the problem and retry with a new operation ID.

For cleanup during planning, the coordinating conversation calls `write_plan` with the current envelope and
`payload.actionId`, the target Plan's stable `payload.id`, and `mode: "delete"` for an obsolete draft or
`mode: "archive"` for a non-draft. Use `mode: "verify_and_archive"` only after the user explicitly confirms they
verified the work and supplies `payload.userVerificationNote`. Relay a worker's question to the user if either is
missing. Send no edits. Report the affected IDs from `cleanup` and continue planning with the returned action.

For `review`, show `review.url`. Core hosts and opens a new review page in the system browser. When the user asks to
reopen an existing review, show the link and open it with the operating system's URL opener if available. Wait with
bounded MCP `status` calls as described in the skill. When `chatPending` is true, handle [Review chat](review-chat.md)
before waiting again.

When browser feedback returns a Planner action, apply its current dispatch preferences and dispatch a fresh `wld-worker`
subagent (`Workspace: "inherit"`) with the workflow and action IDs. It fetches its own complete `get_instructions` and
context, reads the feedback and image paths, and revises the Plan. The coordinating conversation submits the changed
Plan with `write_plan` in review mode using the current workflow revision. Browser edits are already saved; do not apply
them twice. Core reuses the live page for a new review round.

After review cancellation, show Core's note and ask what the user wants to do next. Keep the workflow open; do not
treat cancellation as approval or immediately reopen it without a new request.

For an individual Plan, follow these approval actions. For `plan_ready`, immediately follow
[Implementation](implementation.md) and call `start_execution`; Approve & Run needs no second confirmation. For
`plan_saved` after Approve for Later, report that the Plan is Ready For Work and saved for later, then stop. Tell the
user `/wld implement` or `/wld resume` can continue it later.

For a saved Sequence, the browser shows the overview and ordered child Plans. Browser edits and feedback apply to the
group. If Core returns `return_to_host` after grouped feedback or cancellation, show Core's message and stop. After
Approve for Later, report that the Sequence is saved and stop. The user can reopen the parent ID and select Approve &
Run to start it later. Approve & Run authorizes the first eligible child only. Continue its normal implementation and
delivery workflow, then report the next child from Core and wait for separate authorization.
