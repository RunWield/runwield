---
description: Review a saved RunWield Sequence or resume Plan review
argument-hint: "[Sequence parent Plan ID]"
disable-model-invocation: true
---

Open a saved Sequence or restore RunWield Triage, planning, or Plan review in this project.

Continue quietly on nonblocking compatibility assessments, including legacy notices from older Core. On `unsupported_host`, show Core's
compatibility message and stop. On `incompatible_adapter` or `unsupported_host_version`, show Core's update message and stop.
Core owns host and version compatibility. If `open_sequence_review` is unavailable, tell the user to update local
RunWield Core and the Claude Code RunWield plugin, then retry.

Read the optional command argument below.

$ARGUMENTS

If it contains a saved Sequence's parent Plan ID, call MCP `open_sequence_review` with a new `operationId`
and `payload: { planId }`. Retry a lost response with the same operation ID. Core validates the ID in this Project
and returns the workflow and browser URL. Follow step 2 and wait for a browser decision. For an explicit request
to inspect only, use the read-only resume path below.

The page shows the Sequence overview and its ordered child Plans. Approve for Later saves the group. Report the
saved Sequence and stop. To start it later, the user can reopen the same parent ID and select Approve & Run.
Approve & Run authorizes the first eligible child only. Use step 4 for `plan_ready` and follow delivery through
publication. After `delivered`, report `workflow.sequence.nextChild` if present and wait for a separate request
before reviewing or starting it. For `return_to_host`, show Core's message and stop.

With no parent Plan ID, resume the existing workflow.

1. First call MCP `status` with `{ workflowId, inspectOnly: true }` when the workflow ID is known, or
   `{ inspectOnly: true }` to inspect the most recent open workflow in this repository without advancing it.
   Show `workflow.plan.planName` (or `workflow.requestSummary` before a Plan exists), the current step from
   `workflow.nextAction`, and the originating host from `workflow.originHost` before continuing. If no workflow exists,
   report that result and stop; do not activate a new request. If the user requested only inspection, stop after this
   summary. The explicit resume authorizes continuing a workflow started in Codex without another host-switch
   confirmation. Preserve its Plan, action, revision, and execution directory; do not import the other host's transcript.
   Only after showing this summary, call ordinary `status` with that `workflowId` to continue. Do not fetch role
   instructions, start checks, or dispatch a worker before the summary. Status is compact by default.
2. If `review.url` is returned, open that URL with Claude Code's shell and the operating system's URL opener, then show
   the URL. The MCP server already opens a newly hosted review. Wait with MCP `status` using
   `{ workflowId, waitForRevision: <current revision>, timeoutMs: 30000 }` while the review is pending. Core returns on a
   revision/action change or timeout; repeat with the returned revision if still pending. Do not use shell sleep or fetch
   full status.
3. For a `triage` action, fetch `get_instructions` with the workflow and action IDs, use `context.requestText` as the
   user's request, follow the Router instructions, and call `triage_report`. Continue with the `/runwield:request` flow
   from its returned action; do not activate another request.
   For a `plan` action, fetch its current instructions with `get_instructions` using `workflowId` and `actionId`, then
   follow the Planner instructions and returned `context` (feedback, image paths, project setup, and note). Use
   `context.requestText` and `context.triageOutcome` when the conversation does not contain the request. After a
   cancellation, tell the user that review was canceled and ask what to do next; the workflow remains open.
   For feedback, revise and submit with `write_plan` in review mode using the new
   action ID and current workflow revision.
4. For `plan_saved` with a Sequence, report the group saved and tell the user how to reopen the parent ID. For an
   individual `plan_saved` Plan, report that it is Ready For Work, saved for later, and stop. Tell the user
   `/runwield:implement` starts it. For `plan_ready`, immediately call `start_execution` with the current workflow ID and revision, a new operation ID,
   and `payload: {}`. Then follow the Implementation flow in `/runwield:request`: ask any plain-text consent question,
   disclose the execution directory and branch, dispatch a fresh host subagent without host worktree isolation, and
   submit its bullet report as `task_completed.message` from this conversation. After a decline, stop; do not restart.
5. For `implementation`, restore the worker with `/runwield:implement`. For `implemented`, `validation`, `validation_running`, or
   `validation_recovery`, follow `/runwield:validate`. Publication remains pending after validation. An absent workflow
   does not create a new request.

## Review chat

When compact status reports `chatPending`, call `get_pending_chat` with the workflow and action IDs. Answer the returned oldest pending `turnId` before waiting again. Use the current
workflow ID and revision, a new operation ID, and `review_reply` with `payload: { turnId, text }`. Read `message` and
`selections` in this conversation. Answer questions directly; do not dispatch a worker or make a review decision.

In a saved Sequence review, discuss the requested changes in chat. The reviewer can edit each tab or save grouped
feedback in the browser. A chat reply keeps the round open.

For a change to an individual Plan, add `change: { summary }`, fetch Planner instructions and `context` with `get_instructions`, revise the Plan, and submit with `write_plan` using `mode: "review"`. For a code change, add `change: { summary }`, then dispatch the fresh repair subagent that Core requests
and submit its report. Core re-verifies the repair and opens the new diff. Write `summary` as a short description of the
change, not a quote of the user's message. Never put raw chat in the Plan, a worker report, or recording evidence.

Chat cannot approve or reject. The revised artifact needs a new browser decision. On a stale reply, read `status`; do
not apply the reply again to a different turn. Turns stay queued in order. Continue polling the same review action
between replies. A process restart restores pending turns, not a permanent transcript.

Stay in Claude Code and the browser. Use no RunWield CLI or TUI commands. RunWield owns durable review decisions; Claude
Code owns every model call.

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
