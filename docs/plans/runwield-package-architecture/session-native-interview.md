# Native Session interviews

`@runwield/session-runtime/host/user-interview` exports `createUserInterviewTool(options?)`. The factory returns the
Pi tool definition with typed `InterviewParameters` and `InterviewResultDetails` from `@runwield/tools`.
`UserInterviewToolOptions.hostedSession` supplies the Session that brokers interactions and the current managed
operation capability. The broker uses the Hosted Session's interaction state, Plan review conversation, and event
publisher through Session Runtime contracts. The Tools registry owns the schema, question preparation, option labels, answer validation,
and result formatting.

Native Pi adds the binding when the active Agent declares `user_interview`, including when no Session is available.
Native Claude CLI serves the same binding through its [per-turn MCP bridge](session-mcp-turn.md) when the Agent declares
the tool and a Hosted Session is available. Both preserve a tool already supplied under the same name.

- The binding validates the full request before opening a prompt, then asks one question at a time in input order.
  Yes/no and multiple-choice questions use `select`. Text questions use `text`. Requests carry the interview source,
  question type and ID, plus the prepared choices, defaults, and text hints for that interaction.
- The Session broker routes requests and retains managed operation authority and cancellation. TUI, Workspace, and
  ACP supply the interaction adapter. A client can return Other text with its selection. A selection without that
  text opens a follow-up prompt, and canceling the follow-up returns to the same choice list.
- The result carries text and structured details. Canceling a question returns `canceled`, the cancellation position,
  and any prior answers. Invalid input returns `invalid_request` before asking a question. Invalid answers, unsupported
  interactions, and blocked interactions return `validation_error`, with the corresponding error and any prior answers.
  A valid request without a Hosted Session returns `INTERACTION_UNSUPPORTED`.

The browser uses the existing [interaction contract](../../../packages/session-runtime/interactions.ts). The native
bridge and worker for managed SSH Session saves remain independent of the interview binding.

[Native binding](../../../packages/session-runtime/user-interview-tool.ts) ·
[Agent tool setup](../../../packages/session-runtime/native-session.ts) ·
[Tools registry](../../../packages/tools/registry.ts) ·
[ACP interview requirements](../../prd/runwield-acp-protocol-prd.md#protocol-negotiation-and-interactions)
