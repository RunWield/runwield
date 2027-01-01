# Draft Plan: Engineer Evaluation and Plan Context Scoping

**Status:** Draft — not yet approved or scheduled.

## Context

Two linked questions need evidence before changing what execution agents receive:

1. **How do we measure Engineer quality scientifically?** Right now, judging whether `plan-engineer` or
   `frontend-engineer` improved relies on a gut sense of how many issues Semantic Reviewer catches. Reviewer strictness
   changes independently of Engineer quality, and a single Plan mixes task difficulty with model behavior.
2. **Does trimming the Plan body sent to Engineer help?** We want to test whether withholding planning prose
   (for example `## Context`, long `## Approach` rationale, `wld-question` blocks, and `## Approval Confirmation`) cuts
   tokens and noise without hurting correctness or causing missed intent.

### What exists in this repo today

- `plan-engineer` receives the approved Plan body through `workflowPrompts.engineerPlanBody(planContent)` in
  [`packages/workflow/prompts.ts`](../../packages/workflow/prompts.ts). The `read_plan` tool in
  [`packages/session-runtime/native-tools/read-plan.ts`](../../packages/session-runtime/native-tools/read-plan.ts) serves
  planning agents, Guide, and Connect — not the initial Engineer handoff.
- Per-Plan validation counts are already stored in `ValidationCounts`
  ([`packages/plan-store/adapter.ts`](../../packages/plan-store/adapter.ts)) and aggregated in
  `UsageValidationCounts` and `UsagePlanValidation`
  ([`packages/workflow/usage-reporting.ts`](../../packages/workflow/usage-reporting.ts)), backed by
  [`packages/workflow/metrics-journal/`](../../packages/workflow/metrics-journal/).
- [`docs/prd/agent-behavior-evaluation-prd.md`](../prd/agent-behavior-evaluation-prd.md) defines the role-specific
  scorecards, isolation rules, and graduation bar for Engineer and Operator.
- [`evals/reviewer/`](../../evals/reviewer/) already implements isolated temporary Git projects, mechanical admission
  before paid model calls, `--resume`, and local `summary.md` + `summary.json` reports.

## Objective

Establish a repeatable baseline for Engineer quality across real work and controlled fixtures, then run a paired
experiment comparing full Plan bodies against execution-scoped Plan bodies before changing the default handoff.

## Approach

Ship measurement before changing context delivery. Run three phases in order:

### Phase 1 — Passive Real-World Engineer Scorecard

Add an Engineer Scorecard view in `wld usage` and Workspace Usage, grouped by `executionAgent`, model, complexity, and
prompt or context-profile revision. Reuse the existing `ValidationCounts` and `metrics-journal` records rather than
adding a parallel telemetry stream. Keep passive records content-free, matching the Usage rules in
[`docs/prd/runwield-core-prd.md`](../prd/runwield-core-prd.md).

Metrics to report per group:

- **First-pass clean rate:** share of completed Plans with `ciRepairs === 0 && aiRepairs === 0 && newIssues === 0`.
- **Round-1 defect density:** median and p90 `newIssues` on the first full review (`scope === "full"`).
- **Repair convergence:** `stillFailing` and `reopened` counts across repair rounds.
- **Mechanical churn:** `ciRuns` and `ciRepairs` per completed Plan.
- **Scope discipline:** changed file paths compared with `Expected Change Surface`, count of recorded Plan Deviations,
  and escalation or abandonment rate.
- **Efficiency:** input, output, and cache tokens, reported or estimated cost, elapsed time to `task_completed`, and
  elapsed time to `published`.

Tag each record with the Semantic Reviewer prompt and model revision so a stricter Reviewer prompt cannot masquerade
as an Engineer regression.

### Phase 2 — Controlled Engineer Benchmark Corpus (`evals/engineer/`)

Build a small isolated corpus modeled on [`evals/reviewer/`](../../evals/reviewer/):

- Each package uses a `scenario.yaml` manifest, a fresh external temporary Git project, mechanical admission before paid
  model calls, `--resume`, and local `summary.md` + `summary.json` output.
- Support multi-trial runs (`N >= 3`) and a `compare <baseline> <candidate>` command that reports paired deltas,
  regressions, and variance side by side.
- Start with 8–12 fixtures covering:
    - greenfield module implementation;
    - caller-breaking refactors where legacy signatures must stay intact;
    - edge-case bug fixes with regression tests;
    - at least 2 `Reconsider If` trap fixtures where the right outcome is stopping and escalating rather than hacking
      tests green.
- Score every trial against **hidden deterministic oracle tests** kept outside the temporary Git project, giving ground
  truth independent of Semantic Reviewer. Report Mechanical Validation, Semantic Reviewer findings, diff scope, and
  token/latency deltas separately.

### Phase 3 — Plan Context Scoping Experiment

Once Phases 1 and 2 establish a baseline, gate `engineerPlanBody` (and an optional caller-aware `read_plan` mode)
behind an explicit experiment flag stamped into the metrics journal. Compare three profiles on the same fixtures,
models, and trial counts:

| Profile                         | Sections included in initial Engineer handoff                                                                                                                                                                                                                                          | Fallback access                                                                                                         |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **A — Baseline**                | Full verbatim Plan body                                                                                                                                                                                                                                                                | Current behavior                                                                                                        |
| **B — Execution-Focused**       | `# Title`, `## Objective`, `### Reconsider If` and `### Decision Priorities` (when present), `## Product Agreement` (when product-origin), `## Edge Cases & Considerations`, `## Expected Change Surface`, `## Reuse Opportunities`, `## Implementation Steps`, `## Verification Plan` | None (omits `## Context`, long `## Approach` rationale/diagrams, `wld-question` blocks, and `## Approval Confirmation`) |
| **C — Strict + On-Demand Pull** | `# Title`, `## Objective`, `### Reconsider If` and `### Decision Priorities` (when present), `## Edge Cases & Considerations`, `## Implementation Steps`, `## Verification Plan`                                                                                                       | Read-only `read_plan` / section lookup so pull frequency is measured                                                    |

Keep `### Reconsider If` and `### Decision Priorities` in Profiles B and C so trimming never hides stop conditions or
trade-off tie-breakers. Preserve full Plan body injection whenever a Plan uses a non-canonical heading structure (for
example an unparsed draft) so unknown formats fail safe to Profile A.

## Edge Cases & Considerations

- **Reviewer drift:** If Semantic Reviewer prompt or model changes mid-comparison, real-world trends break. Always
  segment comparisons by Reviewer revision and lean on hidden oracle tests in `evals/engineer/`.
- **Task-mix bias:** Real-world Plans vary wildly in size. Always stratify passive scorecards by Plan complexity and
  `executionAgent`, and require paired benchmark runs before switching defaults.
- **Hidden intent loss:** Omitting `## Context` or `## Approach` can look cheaper while silently breaking product intent
  or edge cases. Never judge a context profile on token count alone.
- **Pull-tool overhead:** In Profile C, repeated section fetches could erase initial prompt savings; measure total
  input tokens across the full turn sequence, not only the first prompt.
- **Privacy boundary:** Keep detailed trajectories, fixture code, and oracle assertions inside local `evals/engineer/`
  run directories; never put source text, diffs, or prompts into passive `metrics-journal` records.

## Decision Criteria (Win / Fail / Rollback)

Adopt a scoped profile (B or C) as the default only if repeated trials (`N >= 3` per fixture) show:

- measurable reduction in total input tokens or elapsed time to `task_completed`;
- no regression in hidden-oracle pass rate;
- no increase in round-1 blocking defects (`newIssues`) or `reopened` findings;
- no regression in `Reconsider If` escalation accuracy on trap fixtures.

Otherwise keep Profile A (full verbatim Plan body) as the default and record the negative result so we do not re-run the
same trim blindly.

## Open Questions Before Turning This Into an Approved Plan

1. Should Phase 1 land in the existing Usage dashboard page or as a dedicated CLI report (`wld usage --engineer`) first?
2. Which 8–12 historical Plans or sanitized bug fixes make the best initial `evals/engineer/` fixtures?
3. Should Profile C reuse `read_plan` with a `sections` filter, or add a dedicated read-only section lookup tool?
