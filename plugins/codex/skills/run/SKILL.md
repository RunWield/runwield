---
name: run
description: Explicitly route a request to Ideator, Guide, or a RunWield delivery workflow in Codex, or resume delivery.
---

# RunWield Connect

Use the RunWield MCP tools only for this explicitly requested work. Retain the original user request in host context
through Router and any role handoff. Codex owns every model call; RunWield Core owns the
Plan, execution directory, workflow gates, recovery, and publication. Stay in Codex and the browser. Do not operate the
RunWield CLI or TUI for the user. Ordinary Codex tools and permissions remain available and unchanged.

## Start or resume

Use the user's intent to choose:

- **New work**, such as `$runwield:run add CSV export`: call `activate` with a new unique `operationId` and
  `payload: { requestText, hostRequestId }`. Put only this request in `requestText`. Use a request identifier supplied
  by Codex when available, otherwise generate a UUID. Keep those IDs when retrying an activation that returned no
  result. The installed MCP server supplies host and adapter evidence; do not construct or override it.
- **Start planning an existing Plan or Epic child:** use `activate` with the explicit request and
  `payload.existingPlan: { planName, planId, targetBranch? }`. Use the selected Plan's name relative to `docs/plans/`
  without `.md`, and its actual Plan ID. Select only the child the user named. Do not encode the selection solely in
  request prose or choose another child. If a workflow already exists for that request, continue it instead.
- **Review a saved Sequence**, such as `$runwield:run review sequence <parent-plan-id>`: call
  `open_sequence_review` with a new `operationId` and `payload: { planId }`. Use the parent Plan ID the user supplied.
  Follow [Planning and Plan review](references/planning.md) for the returned browser review and its decision. With no
  parent ID, an ordinary request to resume review follows the resume path.
- **Continue existing work**, such as `$runwield:run resume` or `$runwield:run implement the saved Plan`: first call `status`
  with `inspectOnly: true` and the known `workflowId`, or only `{ inspectOnly: true }` to inspect the most recent open
  workflow in this repository without continuing it. Do not activate a new
  request when a resume finds no workflow or the conversation has lost context. Report the result.
- **Ambiguous intent**: ask whether the user wants new work or to resume the open workflow before calling `activate`.
  Do not require an internal workflow ID for an ordinary resume; use one only when necessary to disambiguate or
  diagnose a specific workflow.

On resume, show the Plan name from `workflow.plan.planName`, the current step from `workflow.nextAction`, and the
originating host from `workflow.originHost` before proceeding. Before a Plan exists, use `workflow.requestSummary` to
identify the request. If the user asked only to inspect status, stop after this summary. Otherwise call ordinary
`status` with that `workflowId` to continue. Do not fetch role instructions,
start checks, or dispatch a worker before showing this summary. A workflow started in Claude Code can continue
in Codex with the same Plan, action, revision, and execution directory. The explicit resume already authorizes that
handoff; no additional host-switch confirmation is needed. Do not import the other host's conversation.

Continue quietly on nonblocking compatibility assessments, including legacy notices from older Core. For `unsupported_host`, `incompatible_adapter`, or
`unsupported_host_version`, show Core's explanation and update guidance and stop. Never claim a host version is tested
when Core describes it as untested.

## Follow Core's current action

After every tool result, follow `workflow.nextAction`, including a result that rejects a stale call. Read the relevant
reference before handling its actions; move to another reference when the returned action changes.

| Current action                                                                                                   | Reference                                                    |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `role_handoff`                                                                                                   | [Ideator and Guide conversation](references/conversation.md) |
| `triage`, `plan`, `review`                                                                                       | [Planning and Plan review](references/planning.md)           |
| `plan_ready`, `plan_saved`, `consent`, `implementation`                                                          | [Implementation](references/implementation.md)               |
| `implemented`, `validation_running`, `validation_recovery`, `validation`, `code_review`, `recorder`, `delivered` | [Validation and delivery](references/validation.md)          |

For `role_handoff`, use the shared conversation reference: call stateless `get_role_instructions` for the returned
role, resolve `instructions.dispatch`, and answer the original request. Do not resume or complete the closed routing
record. Conversation replies stay in Codex, not Core.

For `return_to_host`, report Core's outcome and return to ordinary Codex work. Unsupported request types do not become
Planned Changes by changing their Routing Intent. An unknown MCP tool, action, or role contract is a recoverable
compatibility problem: show the diagnostic, tell the user to update local RunWield Core and the Codex RunWield plugin to
compatible versions, and stop without substitution. Leave any delivery workflow open.

## Operation identity and recovery

- Lifecycle calls for an existing workflow use a new `operationId`, `workflowId` from the last result, and `expectedRevision` equal to its
  `workflow.revision`. Action-scoped payloads use the issued `actionId`. Reuse an operation ID only for a retry whose
  original call returned no result.
- Fetch role instructions with `get_instructions({ workflowId, actionId })`. Follow the returned current instructions
  and context. Core resolves project overrides and Skill references at runtime; do not replace them with copied roles.
- For bounded `get_artifact` reads, select `prompt`, `execution_report`, or `repair_report`, then continue from
  `nextOffsetBytes` until `truncated` is false. Truncated content is not a complete instruction or review artifact.
- After interruption, a stale action, or a revision conflict, read `status` and continue its saved action. Do not edit
  lifecycle metadata, fabricate completion, or start another execution to bypass recovery.
- For browser waits, use `status({ workflowId, waitForRevision, timeoutMs: 30000 })`, repeat with the returned revision,
  and handle `chatPending` through [Review chat](references/review-chat.md). Do not poll with shell sleep or repeatedly
  request full status. Closing a page or Codex does not abandon the workflow.

## Fresh Codex workers

For Ideator and Guide, use the conversation reference's `instructions.dispatch` procedure for both dedicated and
routed entry. The workflow dispatch rules below apply only to delivery roles.

Before every delivery role dispatch, read `workflow.nextAction.dispatch`, available even in compact status without reviewer
instructions. It reflects saved `connect.codex.roles` preferences for the current Codex caller. Apply these rules to
Router, Planner, implementation, independent review, repair, and Recorder workers:

- For `status: "ready"`, pass `model` as the native spawn `model` and `thinkingLevel` as `reasoning_effort`.
  For each value equal to `"inherit"`, omit that spawn argument. Do not translate Core provider IDs or presets.
  Missing dispatch metadata from older compatible Core means both fields inherit.
- For `status: "invalid"`, show `diagnostics` and stop before spawning. Keep the current action resumable.
- Use a fresh Router or initial Planner worker when either field is explicit. Both inherited permits the coordinating
  conversation's existing Router/initial Planner flow. Feedback Planner and all workers below always use fresh contexts.
- Use the host tool's actual model and effort controls; text in a prompt does not apply a preference. Disable context
  inheritance (`fork_turns: "none"` when available), including for explicit overrides. If the host rejects a model or
  effort, lacks either requested control, or cannot guarantee applying it, report the exact limitation and stop before
  doing that role's work. Preserve the preference and action; do not silently ignore, downgrade, substitute, or activate
  another workflow. Resume after the user changes the preference or host capability.

Preferences are resolved on the next dispatch, including after resume. Do not restart a running worker after a file
edit. Inheritance delegates to Codex's native resolution: a model override without an effort override can use that
model's default effort. Claim only the native arguments actually accepted, not an unobserved model selection.

Dispatch each implementation, review, repair, and Recorder action to a new Codex subagent with a fresh context. Do not
reuse a previous worker or inherit this conversation's history; disable context inheritance when the host exposes that
option. Give only its current action identity, required directory and canonical artifact references, plus the full
issued role instructions when the handoff requires them. Use the available Codex subagent tool; do not create a new
user-facing chat or invoke another model provider.

Use Core's supplied execution directory for every worker command and edit. Do not enable host-created worktree
isolation, create another worktree, or move the invoking checkout. If the host cannot provide a fresh worker, or a
reviewer cannot access RunWield MCP directly, report the missing capability and keep the workflow resumable. Do not
substitute a review in this coordinating conversation.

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

For planning, use Core's `planningCwd` and `planPath`. Follow the planning reference's `start_planning` step before
dispatch. If preparation fails or authority is missing, stop dependent work, repair the integration, and retry the same
workflow. Do not use temporary Core scripts, manual HTTP approvals, coordinator-proxied worker instructions, or manually
created planning worktrees to bypass the native handoff.
