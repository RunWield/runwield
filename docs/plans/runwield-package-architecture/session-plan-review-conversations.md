# Native Plan Review conversations

Session Runtime keeps a live conversation per container Plan ID in each Hosted Session. The
[conversation owner](../../../packages/session-runtime/plan-review-conversation.ts) remembers the review base by
Plan ID, captures replies and errors for the active planning Agent, and retains the transcript when the same Plan
reopens. Separate Sessions reviewing the same Plan have independent conversations. Sequenced reviews use the
container conversation and remember each document's base. The
[interaction broker](../../../packages/session-runtime/interaction-broker.ts) selects the conversation, routes the
host's answer, and ends capture after approval or cancellation.

| Entry                                                                                         | Responsibility                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@runwield/session-runtime/plan-review`](../../../packages/session-runtime/plan-review.ts)   | `buildPlanConversationRequest` supplies the same planning instructions to the tool, direct load, and saved review paths. A reply can stay in chat. An Agent revision that changes the Plan calls `plan_written` to present the new document. |
| [`@runwield/session-runtime/plan-review`](../../../packages/session-runtime/plan-review.ts)   | `attachPlanReviewSurface` binds a local server's close operation to the live conversation. It returns a detach function for normal server shutdown, `null` after Session disposal, or `undefined` for host-supplied conversations.           |
| [`@runwield/session-runtime/interactions`](../../../packages/session-runtime/interactions.ts) | The existing interaction shape carries the conversation ID, label, transcript events, and revision state to hosts. The local close operation stays with the in-process conversation.                                                         |

The [review launcher](../../../src/ui/review/review-launcher.ts) registers the close operation before opening a browser.
It keeps the same URL for compatible rounds and stops its server on the final answer. Session disposal awaits the
shutdown of any retained surfaces, including one whose browser is still opening. A failed close does not interrupt
other Session cleanup. Headless Sessions and workers can load conversation state without loading the browser.

The [native workflow](../../../packages/session-runtime/runtime/workflows.ts),
[`plan_written`](../../../src/tools/plan-written.ts), and
[direct load-plan](../../../src/cmd/load-plan/plan-review-flow.ts) share the request text and existing turn flow. A
text-only reply re-arms the same review. Agent errors remain visible in the conversation. Cancellation ends the
pending turn. Workspace and ACP continue to use the existing interactions and decision paths.

Plans owns persisted document revisions and lifecycle transitions. The
[terminal review consumer](../../../src/ui/review/plan-review.ts) binds a submission to the displayed revision and
applies the checked answer through Plans. The
[Workspace continuation service](../../../src/ui/workspace/server/session-continuation.ts) validates and submits
answers from its owner routes. A stale tab must refresh before approving. Chat text and conversation decisions
cannot approve a Plan or trigger publication.

The app move still needs to relocate terminal and Workspace review presentation, local review dispatch, and the
command and tool composition that calls the Session Runtime and Plans contracts. The
[local browser integration test](../../../src/cmd/load-plan/plan-review-conversation.integration.test.ts) covers
rearming, persisted revisions, stale approval, and refresh. The
[launcher tests](../../../src/ui/review/review-launcher.test.ts) cover URL reuse and shutdown across Sessions.
