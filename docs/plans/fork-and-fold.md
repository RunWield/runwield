# Fork and Fold

**Status:** Draft idea (ready to refine or import via `wld plans import`)

## Context

RunWield supports conversation forking for side explorations, so users can test a tangent or check an assumption without
cluttering the main planning thread. Today, there is no built-in way to bring what a fork learned back to the original
split point. Users have to copy, rewrite, or summarize findings by hand.

## Objective

Add a **Fold findings back** action on a forked branch (and optionally an inline side-exploration trigger) that distills
the fork into a compact findings and decisions summary—never the raw transcript—and injects that summary into the parent
branch at the split point.

## High-Level Approach

- **Branch linkage in Session Manager:** track the parent Session ID and exact split-point message/entry ID on every
  forked branch so RunWield knows where to fold findings back.
- **Distillation summary (LLM draft, user-reviewed):** generate a short structured summary covering the question explored,
  key findings with file or command evidence, decisions made, and open uncertainties. Let the user edit or confirm the
  summary before inserting it into the parent branch.
- **Clean injection into parent context:** append the approved summary as a distinct, attributed note at the parent's
  split point (or latest active turn with a link to the split point) without copying raw fork messages into parent
  context. Keep the forked branch intact for reference.
- **TUI and Workspace UX touchpoints:**
    - TUI: expose a **Fold findings back** action when viewing a forked branch, plus an optional shortcut to open an
      inline side exploration from the current turn.
    - Workspace: show fork badges and a **Fold findings back** drawer or confirmation dialog that previews the distilled
      summary before injecting it.

## Open Questions

- Should folding be allowed multiple times from the same fork (for example, after further exploration), replacing the
  previous fold or appending a new dated note?
- If the parent branch has moved past the split point, should the summary attach at the historical split point or as a
  new context entry at the current tip pointing back to the split point?
- Should an inline side exploration start as a hidden ephemeral fork or as a regular named fork visible in Session
  history?

## Verification Criteria

- Forking a conversation records its parent Session and split-point reference.
- Choosing **Fold findings back** produces an editable distilled summary without copying raw fork turns into the parent
  branch.
- Confirming the fold injects the summary into the parent branch so subsequent turns in the parent can cite those
  findings while the parent transcript stays compact.
- Canceling the fold leaves the parent branch unchanged and preserves the fork.
- Both TUI and Workspace show the folded summary clearly and link back to the source fork.
