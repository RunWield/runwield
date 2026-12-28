# Ideator and Guide conversations

Use this procedure for `/wld-ideator`, `/wld-guide`, and `/wld` results with `workflow.nextAction.kind: "role_handoff"`.
Keep the original user request in host context. A routed entry selects `workflow.nextAction.role`; a dedicated entry
selects its named role. Require `ideator` or `guide`.

## Fetch current instructions

Call the RunWield MCP tool `get_role_instructions` with only `{ role: "ideator" }` or `{ role: "guide" }` for the
selected role. The MCP server supplies host and adapter evidence. Send no workflow identity, request text, or
conversation history. Require `ok: true`, `operation: "get_role_instructions"`, matching `instructions.role`, contract
`instructions.contractVersion: "runwield.attached.conversation/1"`, and complete `instructions.text`.

Apply the dispatch procedure below before doing role work. In the selected context, follow the full current text,
including the resolved Agent Definition, Skills, and conversational guidance. Do not use copied role definitions or
replace the returned text with a summary. Answer the original user request substantively or ask the role's next
relevant question; an acknowledgement that instructions loaded is not an answer.

A dedicated entry never calls `activate`, `status`, or Router. A routed handoff closes only its routing record, not the
user's discussion or a delivery. Make no lifecycle calls or completion reports for the conversation. Core has no
conversation storage or resume; use Antigravity's own conversation continuation and resume.

## Resolve Antigravity dispatch for both entry paths

Read `instructions.dispatch` from this fresh stateless response, not the closed Router action or a cached preference.
Require `host: "antigravity"` and the selected `role`.

- For `status: "invalid"`, show `diagnostics` and stop before doing role work or spawning.
- For `status: "ready"`, require `model`. When `model` is `"inherit"`, converse in this current Antigravity context
  using the full returned instructions. (If Antigravity Plan mode blocks an explicitly requested PRD or Markdown write,
  exit Plan mode or delegate that turn to `wld-conversation`.)
- If `model` is explicit, spawn a fresh `wld-conversation` subagent via `invoke_subagent` with `Workspace: "inherit"`
  and `Model` set verbatim to `model` before doing role work. Do not translate or substitute values, and do not put the
  model preference only in prompt text.

Give that fresh subagent only the selected role, current user request, working directory, and relevant artifact
references. It must fetch its own `get_role_instructions({ role })` through RunWield MCP, validate the same role and
conversation contract, and follow the full current text. It is the conversation worker, not another dispatcher: if its
fresh dispatch preferences differ from the accepted `Model`, report the discrepancy and stop rather than recursively
spawning or ignoring the change. Do not proxy instructions to bypass missing worker MCP access.

Keep this same subagent `conversationId` for subsequent user answers. Relay its questions and substantive replies to
the user, then send the user's answer and relevant new artifact references back to that subagent with `send_message`. Do
not restart a subagent per reply or treat a question as completion. Do not save these turns in Core. If `send_message`
continuation is unavailable, report that limitation; do not silently restart or claim Core can restore the discussion.

If Antigravity lacks or rejects the requested `Model`, or lacks the required subagent/MCP/continuation capability, show
the exact limitation and stop. Tell the user to update Antigravity and the RunWield plugin/Core as applicable, or change
the role preference to a supported model, then retry. Never silently ignore, downgrade, substitute, or switch roles.
Claim only the `Model` argument actually accepted.

On a missing/unknown tool, missing dispatch metadata, unrecognized dispatch status, unsupported role/contract, or
incomplete response, show the diagnostic, tell the user to update local RunWield Core and the Antigravity RunWield
plugin to compatible versions, and stop. Do not fall back to lifecycle instructions or implementation. For
compatibility rejections, show Core's explanation and update guidance; continue quietly on nonblocking notices.

## Explicit planning handoff

Only an explicit user request to plan starts a fresh normal `/wld` request with the agreed task and relevant artifact
references, not the host transcript. Keep Router, `start_planning`, Plan review, and execution gates. A saved PRD,
Markdown explanation, or conversational answer does not start planning, implementation, or a commit. Do not submit an
Ideator or Guide outcome as a Plan.
