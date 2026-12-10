# Session Plan review and continuation

Session Runtime keeps a live conversation per container Plan ID in each Hosted Session. The
[conversation owner](../../../packages/session-runtime/plan-review-conversation.ts) remembers the review base by
Plan ID, captures replies and errors for the active planning Agent, and retains the transcript when the same Plan
reopens. Separate Sessions reviewing the same Plan have independent conversations. Sequenced reviews use the
container conversation and remember each document's base. The
[interaction broker](../../../packages/session-runtime/interaction-broker.ts) selects the conversation, routes the
host's answer, and ends capture after approval or cancellation.

| Entry                                                                                                         | Responsibility                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@runwield/session-runtime/plan-review`](../../../packages/session-runtime/plan-review.ts)                   | `buildPlanConversationRequest` supplies the same planning instructions to the tool, direct load, and saved review paths. A reply can stay in chat. An Agent revision that changes the Plan calls `plan_written` to present the new document. |
| [`@runwield/session-runtime/plan-review`](../../../packages/session-runtime/plan-review.ts)                   | `attachPlanReviewSurface` binds a local server's close operation to the live conversation. It returns a detach function for normal server shutdown, `null` after Session disposal, or `undefined` for host-supplied conversations.           |
| [`@runwield/session-runtime/interactions`](../../../packages/session-runtime/interactions.ts)                 | The existing interaction shape carries the conversation ID, label, transcript events, and revision state to hosts. The local close operation stays with the in-process conversation.                                                         |
| [`@runwield/session-runtime/plan-review`](../../../packages/session-runtime/plan-review.ts)                   | `requestSessionPlanReview` opens a brokered Plan interaction and reads the returned review outcome for the direct flow.                                                                                                                      |
| [`@runwield/session-runtime/plan-review-recovery`](../../../packages/session-runtime/plan-review-recovery.ts) | Shared response classification and retry behavior for interrupted reviews.                                                                                                                                                                   |
| [`@runwield/session-runtime/saved-plan-review`](../../../packages/session-runtime/saved-plan-review.ts)       | `getDirectPlanReviewEligibility` and `reviewLoadedPlanDirectly` let `load-plan` present the selected saved Plan and decide whether to restore the previous Agent.                                                                            |
| [`@runwield/session-runtime/plan-execution`](../../../packages/session-runtime/plan-execution.ts)             | Readiness, affected-path confirmation, and the host's execution-to-validation handoff.                                                                                                                                                       |
| [`@runwield/plans/plan-approval`](../../../packages/plans/plan-approval.ts)                                   | Approval actions are valid only for the matching Plan classification and type.                                                                                                                                                               |

The [interactive Runtime](../../../packages/session-runtime/services.ts) exposes `reopenPlanReview(sessionId)`. It reports the live review URL when available, or an explanation
while the review is opening or the Session is busy. An idle reopen reads the saved Session reference, recovers any
accepted answer that is still pending, then checks the Plan identity and eligibility before opening the saved
document. The review can open without a model; feedback can start the planning Agent. Agent replies with no new
Plan revision re-arm the existing conversation while the current writer is active. An approved Run carries the
verified Plan evidence out of the review operation and starts execution after that writer settles. Direct
`load-plan` uses the same review flow in its selected checkout and keeps its menu and terminal presentation.

The [review launcher](../../../packages/browser-review/review-launcher.ts) registers the close operation before opening a browser.
It keeps the same URL for compatible rounds and stops its server on the final answer. Session disposal awaits the
shutdown of any retained surfaces, including one whose browser is still opening. A failed close does not interrupt
other Session cleanup. Headless Sessions and workers can load conversation state without loading the browser.

The [native workflow](../../../packages/session-runtime/runtime/workflows.ts),
[`plan_written`](session-native-plan-submission.md), and
[direct load-plan](../../../packages/session-runtime/direct-plan-review.ts) share the request text and existing turn flow. A
text-only reply re-arms the same review. Agent errors remain visible in the conversation. Cancellation ends the
pending turn. Workspace and ACP continue to use the existing interactions and decision paths.

Plans owns persisted document revisions and lifecycle transitions. The
[terminal review consumer](../../../packages/browser-review/plan-review.ts) binds a submission to the displayed revision and
applies the checked answer through Plans. The
[Workspace continuation service](../../../apps/workspace/server/session-continuation.ts) validates and submits
answers from its owner routes. A stale tab must refresh before approving. Chat text and conversation decisions
cannot approve a Plan or trigger publication.

Terminal and Workspace own review presentation, including opening and closing their review surfaces. The
[local browser integration test](../../../apps/cli/cmd/load-plan/plan-review-conversation.integration.test.ts) covers
rearming, persisted revisions, stale approval, and refresh. The
[launcher tests](../../../apps/tui/review-launcher.test.ts) cover URL reuse and shutdown across Sessions.
