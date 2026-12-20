https://github.com/plannotator/effective-html

| Priority | User journey                    | Current coverage                                                               | Missing proof                                                                                                                       |
| -------- | ------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| 3        | Authentication onboarding       | `/login` only tests cancellation; `/logout` only tests having no credentials.  | Successful login → provider/model selection → first message, persisted credentials, real logout, and failed-auth recovery.          |
| 4        | Session resume                  | `/resume` only tests “no recent sessions.”                                     | Select a real session, restore history/Agent/model/Plan state, send another message, and survive corrupt or interrupted sessions.   |
| 5        | Real compaction                 | `/compact` only tests “Nothing to compact.”                                    | Compact a populated conversation, verify the summary/context, then continue successfully without losing Agent/model/workflow state. |
| 6        | Init recovery                   | Successful startup init and already-initialized behavior are covered.          | User declines, Init Agent fails, artifact is missing, retry succeeds, and partial initialization is recovered safely.               |
| 7        | Settings persistence            | `/settings` only selects “Done”; `/theme` changes the current selection.       | Actually edit each important setting, verify immediate behavior, restart the application, and verify persistence.                   |
| 8        | Agent/model restart persistence | The new scenarios prove precedence and subsequent messages within one process. | Restart/resume the session and prove the manual model and selected Agent remain effective.                                          |
| 9        | Slash-command happy paths       | `/share` only tests missing gh; `/copy` only tests no assistant message.       | Successful sharing and copying, plus their real failure/retry paths.                                                                |
| 10       | Validation branch precision     | Broad validation and repair coverage is extensive.                             | Independently prove human-review:none versus human-review:ask-skip; they currently share scenarios.                                 |

- docs/plans/product-planner-sequence.md
- and the 2 plannotator sessions:
    - 01a20ee5-8feb-7060-bef6-c20905f8d9eb
    - 01a2053d-6ff4-7151-9b45-8ba39fea83cb
- acp-detachable-sessions.md
- formal-model-publication-state-machine.md
- epic-branch-publication-workflow.md

## Factory

How should a factory learn from failures?

Start by classifying where the failure entered the loop:

Failure Likely correction
Wrong problem selected Improve Signal evidence or Intent decision rights
Agent used stale architecture Fix Context freshness and source precedence
Work expanded unexpectedly Narrow Plan scope, permissions, or stop conditions
Tests passed but behavior failed Add a representative scenario or acceptance criterion to Prove
Unsafe change reached users Tighten Judge and ship policy, rollout controls, or recovery
Same correction recurs Graduate the lesson into a test, type, policy, template, skill, or field-guide entry

## Core PRD gaps: recommended implementation order

Source: [Core PRD](docs/prd/runwield-core-prd.md). Read the
[detailed audit and planning handoff](docs/reports/core-prd-gap-audit.md) before drafting. It preserves source evidence,
failure examples, existing tests, coverage limits, related Plans, and scope boundaries for every group below. These
findings come from source and test inspection, not a completed runtime test pass. Work Record search also failed during
the audit. Existing entries above are unchanged.

**Quick win** means a narrow correction. **Needs Plan** means shared behavior, recovery, or compatibility needs
coordinated verification. These are proposed work groups, not created or approved Plans. Planner must check existing
Plans and current uncommitted work before creating new ones. Explicit future PRD scope is not included.

2. [ ] **Needs Plan — Respect browser Pair decisions.** Stop and revision feedback must never become permission to
       continue autonomously. Check the real Workspace checkpoint experience against TUI behavior. Evidence:
       [Pair checkpoint](packages/session-runtime/pair-checkpoint-tool.ts),
       [browser interaction](apps/workspace/components/SessionTimeline.tsx).

3. [ ] **Needs Plan — Require consent before enabling package extensions.** Interrupted or failed theme-package
       installation must not leave executable extensions enabled without consent. Evidence:
       [package installation](apps/cli/cmd/install/index.ts).

4. [ ] **Needs Plan — Keep unpublished workflows recoverable.** Automatically repair internal records and recover from
       unexpected Reviewer failures. User verification must preserve delivery continuation. Hold must remain available
       for unpublished validated work. End only after proven publication or deliberate abandonment; preserve unmerged
       work. Evidence: [recovery actions](apps/cli/cmd/load-plan/plan-menu.ts),
       [validation recovery](packages/workflow/validation-recovery.ts),
       [lifecycle](packages/plan-lifecycle/index.ts).

5. [ ] **Needs Plan — Recover malformed Plan metadata without blocking other Plans.** Preserve the latest user body and
       existing decisions. One damaged Plan must not disable the entire listing or require users to edit internal
       fields. Evidence: [Plan store](packages/plan-store/index.ts), [Plan loading](apps/cli/cmd/load-plan/index.ts).

6. [ ] **Quick win — Preserve annotation locations.** Matching free-text feedback must not remove an annotation's file
       and line reference. Keep this separate from the larger review work below. Evidence:
       [human review feedback](packages/workflow/validation-human-review.ts).

7. [ ] **Needs Plan — Make review match its promised checks.** Require the second whole-change review, distinguish
       reading changed code from listing filenames, and retain useful human-review conversation through repair and
       checks. Evidence: [semantic review](packages/workflow/validation-semantic.ts),
       [diff inspection](packages/session-runtime/review-diff-tool.ts),
       [human review](packages/workflow/validation-human-review.ts).

8. [ ] **Needs Plan — Retain image access across Session handoffs.** Planning attachments must remain available after
       execution, repair, and resume without exposing another Session's images. Evidence:
       [image attachments](packages/session-runtime/image-attachments.ts),
       [segment rollover](packages/session-runtime/segment-rollover.ts).

9. [ ] **Needs Plan — Preserve compaction across model backends.** Claude CLI and Antigravity must support useful
       long-session continuation and respect existing compaction when selected. Do not silently resend the entire old
       conversation. Evidence: [CLI conversation](packages/session-runtime/claude-cli/conversation.ts),
       [Session runtime](packages/session-runtime/index.ts).

10. [ ] **Needs Plan — Keep optional vision settings local to the correct Project.** Broken fallback setup must not
        block text-only conversation. Workspace must use the Session Project's settings, not the server's working
        directory. Evidence: [vision settings](packages/session-runtime/image-attachments.ts), [Agent setup](packages/session-runtime/native-session.ts).

11. [ ] **Needs Plan — Isolate malformed Work Records.** Keep listing, reading, search and backfill available when
        one Work Record is malformed. Identify the damaged record and omit it from guidance. See the
        [Work Record store](packages/plan-store/work-records.ts).

12. [ ] **Needs Plan — Keep same-named Projects' knowledge separate.** Independent repositories named `app` must
        have separate project memories. Preserve access to existing knowledge. See
        [memory collection](packages/session-runtime/native-capabilities/mnemoteca/operations.ts) and the
        [Project identity rules](packages/projects/index.ts).

13. [ ] **Quick win — Back up the correct memories during Sleep.** In a linked worktree, use the same project collection
        as normal memory operations. Coordinate with the Project separation work above if it changes first. Evidence:
        [Sleep](apps/cli/cmd/sleep/index.ts), [memory collection](packages/session-runtime/native-capabilities/mnemoteca/operations.ts).

14. [ ] **Quick win — Restore the visible theme when preview is cancelled.** If the saved theme is missing, cancelling a
        preview must return to the previous usable theme, not leave the preview active. Keep the saved choice unchanged.
        Evidence: [theme selection](apps/cli/cmd/theme/index.ts), [theme registry](packages/terminal-theme/theme-registry.ts).

Order favors restoring today's broken retrieval, honoring user control, and protecting workflow completion before
context and polish. Quick wins can ship independently; the order is a priority recommendation, not a dependency chain.
Code fixes need focused regression coverage. Expand a Quick Fix into a Plan if investigation reveals broader behavior
changes.

## Session Runtime steering follow-up

- [ ] Preserve pending user and native input when recalling steering or removing a background result. Reproduce
      ref-marked image loss, native input queued inside or alongside an extension hook, and missing queue notifications
      with real Pi. Use the backend's available queue evidence and preserve input when ownership is uncertain.
      [Core Session continuity](docs/prd/runwield-core-prd.md#background-tasks) ·
      [Turn-control design record](https://github.com/RunWield/runwield/blob/bef53fc5e680c6659c19fca6e98b5b7493d6a05b/docs/plans/runwield-package-architecture/session-turn-control.md)

## Plannotator follow-ups

- [ ] Consider Plannotator's pull request features for Code Review: Forgejo, Gitea and Bitbucket Cloud pull
      requests, bulk approve and merge, and risk ranking. These live in Plannotator's own app and Inbox, so RunWield
      must build them. Upstream added them in v0.28.63 to v0.29.34. The shared types are in
      `third_party/plannotator/packages/shared/pr-types.ts` and `pr-provider.ts`.
      [Plannotator releases](https://github.com/backnotprop/plannotator/releases)
