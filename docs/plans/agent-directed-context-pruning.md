---
planId: "1aac0d28-3299-43b4-a00c-24cddaf3431f"
classification: "PLANNED_CHANGE"
workKind: "FEATURE"
complexity: "MEDIUM"
affectedPaths:
    - "packages/session-runtime/native-pi-hooks/"
    - "packages/session-runtime/native-session.ts"
devServerCommand: null
devServerUrl: null
devServerHmr: null
createdAt: "2026-12-09"
status: "draft"
executionAgent: "engineer"
collaborationRecommendation: "autonomous"
---

# Test agent-directed context pruning

## Context

A long debugging session can carry several screens of stale build output into every model call. The Engineer usually
knows when a log or diff has served its purpose. Let the Engineer set that output aside and reopen it later, before
RunWield has to summarize the conversation.

[Microsoft Research's Freehand](https://microsoft.github.io/FreeHand/) gives its model control over the active transcript.
The [paper's ablation](https://arxiv.org/html/2612.02442v1#S4) changes transcript editing, context feedback, and compaction
together. That makes pruning worth testing in RunWield; it does not establish the benefit of pruning alone.

This draft captures an experiment for later. Keep Pi, the RunWield workflow, and the current roadmap priorities.

## Objective

Find out whether one opt-in standalone Engineer can use a smaller prompt during long debugging runs without losing a
user correction, an approval, or the evidence needed to finish the work. Default sessions continue unchanged.

## Approach

Keep three separate things:

| Layer                          | Purpose                                  | What changes in the spike                                                                                                  |
| ------------------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Saved session and Work Records | Review and resume what actually happened | Retain what RunWield already records. Pruning never deletes or rewrites it.                                                |
| Model's working context        | What Pi sends on the next request        | Replace selected older tool-result bodies with a short pointer and preview.                                                |
| Mnemoteca                      | Deliberate recall across sessions        | Remember durable decisions or lessons when they arise. No transcript mining, automatic promotion, or per-turn memory pass. |

Start with completed text output from read-only inspection, such as an old build log or a superseded diff. Give the
Engineer a small list of eligible results and a rough size estimate when useful. The Engineer chooses what to set aside;
no second model call decides for it. For example, replace the old log body with
`[Output r17: build log, 28 KB. Reopen r17 to read it.]` while keeping the original tool-result envelope and call ID.

```text
Engineer selects an eligible result
  → runtime checks eligibility and records its session-scoped reference
  → Pi projects a pointer into the next model request
  → Engineer can reopen the saved output, even after resume
```

Use the [Pi `context` event](https://docs.pi.dev/latest/extensions#context). RunWield already uses it for
[post-compaction re-anchoring](../../packages/session-runtime/native-pi-hooks/re-anchor.ts). First, use a real session on
the installed Pi version to check that both hooks compose, the provider still accepts the call/result pairs, and the
reference can be reopened after resume. Reuse the saved transcript for reads. Only persist the IDs needed for the
projection, scoped to the current session and transcript segment. Reopen by ID, through existing session permissions,
with bounded reads and no arbitrary file paths.

- Allow only explicitly eligible output bodies. Never hide system or agent instructions, user messages, the current
  Plan, approvals, verification evidence, compaction summaries, or pending and recent tool results.
- If a result cannot be reopened or eligibility is uncertain, keep the original prompt content. Disabling the experiment
  stops applying the projection; it does not require transcript repair.
- Keep standard compaction and overflow recovery as fallback. Measure whether Pi checks pressure before the projection.
  If compaction still runs first, report that limit. Don't patch Pi internals or call the spike a replacement for compaction.

Follow the Core PRD's [compaction requirements](../prd/runwield-core-prd.md#compaction-and-image-context) and
[session continuity](../prd/runwield-core-prd.md#session-continuity). Connect, other roles, image pruning, and changes
to planning, validation, or review gates are outside this draft.

## Experiment and decision

Run paired trials from the same clean fixture with the same model, provider, role prompt, tools, and cache setup. Use the
same tool surface in active arms and record any experiment-only instructions or overhead. Compare current RunWield
against pruning with normal fallback. If it wins, compare a fixed cap on the same eligible outputs before crediting the
model's judgment. Include a short control task that should not need pruning.

Use a long debugging fixture with noisy logs and one exact failing assertion. After several turns, have the user
reverse an earlier constraint. Pause and reopen the same session, then require the Engineer to recover the exact
assertion, follow the corrected constraint, and pass the normal verification command. Inspect actual outgoing requests
and the resumed transcript; a passing patch alone does not prove the projection worked.

Record pass/fail, the cited evidence and latest decision, model and pruning calls, compactions, elapsed time, and actual
billed cost when available. Report uncached input, cache reads/writes, and output tokens separately. Where billing is
opaque, label any estimate and use the same published rates for both arms. Record enough repeated runs to distinguish
a consistent signal from one lucky run.

**Proposed bar:** no correctness, evidence, or resume regressions; repeatable savings of at least 10% in billed or
comparably estimated cost on the long runs; and no new model calls to manage context on the short control. If the
fixed cap matches the savings and preserves the same evidence, prefer the cap. If neither clears the bar, leave
compaction as-is and save the results with the draft.
