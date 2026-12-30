---
description: Continue or restore RunWield validation and delivery with fresh Claude workers
disable-model-invocation: true
---

Continue the project's open RunWield workflow. Do not activate a new request.

Continue quietly on nonblocking compatibility assessments, including legacy notices from older Core. On `unsupported_host`, show Core's
compatibility message and stop. On `incompatible_adapter` or `unsupported_host_version`, show Core's update message and stop.
Core owns host and version compatibility.

1. First call MCP `status` with `{ workflowId, inspectOnly: true }` when the workflow ID is known, or
   `{ inspectOnly: true }` to inspect the most recent open workflow in this repository without advancing it.
   Show `workflow.plan.planName` (or `workflow.requestSummary` before a Plan exists), the current step from
   `workflow.nextAction`, and the originating host from `workflow.originHost` before continuing. If no workflow exists,
   report that result and stop; do not activate a new request. If the user requested only inspection, stop after this
   summary. The explicit resume authorizes continuing a workflow started in Codex without another host-switch
   confirmation. Preserve its Plan, action, revision, and execution directory; do not import the other host's transcript.
   Only after showing this summary, call ordinary `status` with that `workflowId` to continue. Do not fetch role
   instructions, start checks, or dispatch a worker before the summary. Status is compact by default.
   For `validation_running`, wait for the active call. Inspect-only status supplies the operation identity, start time,
   and available checkpoint progress without advancing validation. Do not restart an active operation because it is slow.
   For `validation_recovery` with `retryWith: "status"`, publication is confirmed and the Sequence catalog is
   temporarily unavailable. Continue calling `status` with the workflow ID, current `waitForRevision`, and a bounded
   `timeoutMs` until the next action changes. Handle the retry automatically.
   For `validation_recovery` with `retryWith: "owner"`, show Core's guidance and end this turn. Call `start_validation`
   only after a new request from the user to resume validation.
   For `implemented` and other `validation_recovery` actions, call `start_validation` with a new operation ID,
   the current workflow ID and revision, and `payload: {}`. Core runs any required checks. Do not run the complete
   command yourself. Keep waiting while Core sends progress.
2. For `validation`, read the action kind, ID, revision, cwd, and artifact references. Core owns all validation policy.
   Never change rounds, finding identities, budgets, or gate outcomes yourself. For a worker, check contract
   `runwield.attached.validation/1`.
3. For `reviewer`, dispatch a **fresh** Claude Task/Agent subagent with the workflow ID, revision, action ID, and request
   cwd. Do not copy, condense, or summarize Core instructions in this conversation. Tell the reviewer to call MCP
   `get_instructions` with its workflow ID and action ID before acting; it receives the complete current instructions
   itself. Use `get_artifact` for bounded prompt or report reads: select `prompt`, `execution_report`, or `repair_report`,
   and continue with `nextOffsetBytes` until `truncated` is false. The reviewer must have RunWield MCP access and use
   `review_diff` directly to read every required byte. List is
   not inspection. Each read returns a new revision; the reviewer uses that revision for its next call. No edits, commits,
   or lifecycle calls are allowed in the reviewer. It returns its structured outcome and latest revision to this
   conversation. If MCP access is unavailable, stop and report the missing capability; do not fabricate read receipts or
   relay reads from the coordinating conversation.
4. This conversation calls `review_complete` with the pending action ID, the reviewer's latest revision, and its
   structured outcome unchanged. Keep stable finding IDs. Do not map or reinterpret fields. If Core requests a correction,
   dispatch another fresh reviewer with the new action ID and revision; it fetches its own complete instructions. Core
   alone accepts coverage and candidate freshness.
5. For `repair`, dispatch a fresh repair subagent with the workflow ID, revision, action ID, and request cwd. Tell it to fetch complete current
   instructions with `get_instructions`. Do not enable host worktree isolation. Use only Core's handed-off checkout. The
   worker calls MCP `review_diff` directly with `scope: "full"`, following every truncated page before editing and using
   each returned revision for its next call. Repair reads do not count as reviewer coverage. The worker makes no
   RunWield lifecycle calls and returns its per-item Markdown bullet report and latest revision. Submit completed repair with
   `task_completed`, the current action ID and revision, and `payload.message`. A blocker is not completion: show it to
   the user and leave the workflow open.
6. For `decision`, call `get_instructions` with the workflow and action IDs to fetch the exact Core prompt and options.
   Show the exact Core prompt and options to the user in plain text before submitting any answer. For a Plan with no
   repository changes, show the completion report and wait for the user's answer to this question. For other decisions,
   if the request or approved Plan already supplied the answer, show its source and the exact answer you will submit.
   Otherwise, ask the user and wait. Submit only the user's supplied answer through `validation_decision` with the
   current action ID and revision. For a `text` request, use `payload.answer: { outcome: "text", value: "the user's text" }`. For a
   `select` request, use `payload.answer: { outcome: "selected", value: "the chosen option value" }`. If the user
   cancels, submit `payload.answer: { outcome: "canceled" }`. Do not guess or answer silently.
7. For `code_review`, show `review.url`. Wait with MCP `status` using
   `{ workflowId, waitForRevision: <current revision>, timeoutMs: 30000 }`. It returns on a revision/action change or
   timeout with compact status. Repeat with the returned revision if approval or feedback is still pending; do not poll
   with shell sleep or fetch full status. Core saves approval or feedback for the exact diff. Feedback returns a fresh
   repair action; follow step 5, then review the new diff after Core re-verifies it. Closing the page or Claude does not
   abandon the workflow.
8. For `recorder`, dispatch a fresh Claude Recorder subagent with the action ID, request cwd, and artifact references.
   Tell it to fetch complete current instructions with `get_instructions`. Do not send the Claude conversation. The worker
   returns structured sections, not files. This conversation submits them unchanged through `work_record_completed` with
   the current action ID and revision. On validation errors, send the errors to a fresh Recorder with the new action ID;
   it fetches its own complete instructions for the one retry. After the second invalid submission, Core records failure
   and continues publication.
9. Follow each returned next action, including on a rejected call. After process loss or rejection, call `status`.
   Apply the wait and recovery rules in step 1 to every result. End the turn on `retryWith: "owner"`.
   Never bypass a stale action or candidate rejection. Do not claim Verified until `delivered`. Do not commit, push
   or merge; Core owns publication.
10. For `delivered`, report Core's completion mode and Work Record outcome. For `user_verified`, say the owner confirmed
    completion without repository changes and no Git publication ran. If `workflow.sequence.nextChild` is
    present, name that child and wait for separate authorization to review or start it. Supersession proposals are deferred; name
    `wld wr supersede` for later use. Suggest manual checks from the Plan in this Claude conversation only if the
    delivered action's `guidance` asks for them. Do not save the checks as a document, memory or Work Record.

## Review chat

When compact `status` reports `chatPending`, call `get_pending_chat` with the workflow ID and action ID to fetch the
oldest pending turn. Answer its `turnId` before waiting again. Use the current workflow ID and revision, a new operation
ID, and `review_reply` with `payload: { turnId, text }`. Read `message` and `selections` in this conversation. Answer
questions directly; do not dispatch a worker or make a review decision.

For a Plan change, add `change: { summary }`, fetch the Planner instructions with `get_instructions`, revise the Plan,
and submit with `write_plan` using `mode: "review"`. For a code change, add `change: { summary }`, then dispatch the fresh repair subagent that Core
requests and submit its report. Core re-verifies the repair and opens the new diff. Write `summary` as a short description
of the change, not a quote of the user's message. Never put raw chat in the Plan, a worker report, or recording evidence.

Chat cannot approve or reject. The revised artifact needs a new browser decision. On a stale reply, read compact `status`;
do not apply the reply again to a different turn. Turns stay queued in order. Wait with `status` using the latest revision
and bounded timeout between replies. A process restart restores pending turns, not a permanent transcript.

Stay in Claude Code and the browser. Core owns the gates; Claude owns every model call. To allow slow checks, start
Claude Code with `MCP_TOOL_TIMEOUT=600000` (milliseconds), or a higher timeout for the project's configured command.
RunWield sends MCP progress every 30 seconds during an active operation and stops it when the operation ends.

## Canonical document access

When the workflow has a selected Plan, workers read it with `read_plan({ workflowId, actionId })` before acting. Use `resource` for a separate
Plan document. Search canonical Work Records with `work_record_search({ workflowId, actionId, query })`, then read a
result with `work_record_read({ workflowId, actionId, recordId })`. Core scopes these tools to the workflow Project
and current action; Recorder can read all statuses, while other roles read current usable records.

These tools supply content through Core without host filesystem access to home. Continue `nextOffsetBytes` until
`truncated` is false, carrying `documentRevision` on every continuation page. Restart from zero after
`revision_conflict`; do not combine pages from different revisions. Search pages contain JSON; parse only after all
pages arrive. Host denial of these tools is still denial: stop dependent work if no authorized route remains. Do not
create a repository copy or symlink, request broad home access, or treat a path as a grant.
