Pass the entire Markdown below as `write_plan.body`, including verification, without YAML. Put summary, work kind,
complexity, affected paths, Ticket references, and the target branch under `settings` where applicable. Use `parentId` and `dependencies` for relationships, and `settings.order` to order Sequence children.
Read a saved Plan with `read_plan`. Copy its body revision to `expectedHash` when replacing the body. Omit `mode` to save
quietly. Set `mode: "review"` to submit. Core assigns the ID and owns the Plan metadata file.

# <Plan Title>

## Context

What problem/request this plan addresses and the intended outcome.

When a PRD informs the work, link the owning capabilities. Identify the behavior to preserve or restore and any
proposed changes to what users or integrations can do or who has access.

For residual low-risk choices or unconfirmed defaults that remain after the planning conversation settles, optionally
place ` ```wld-question ` JSON blocks near the top of the Plan (here or under `## Objective`) with a recommended
default instead of burying them under `Edge Cases & Considerations`. Keep consequential decisions in chat first. Supported
types match `packages/browser-review/react/plan-questions.ts` (`yes_no`, `text`, `multiple_choice`):

```wld-question
{"id":"preserve-legacy-alias","type":"yes_no","prompt":"Keep the existing alias during rollout?","default":true}
```

## Objective

What will be built/changed and why.

## Approach

Recommended implementation approach (focused, practical, no long alternatives section).

Show it where showing reads faster than describing: the call path the change travels, a few lines of pseudo code for a
new interface or a tricky branch, a small `mermaid` diagram for a flow or a state change, or a diff when the shape
already exists and only part of it moves. Add one line for the main option you set aside and what it would have cost.
Skip all of it when a sentence is clearer.

Optionally mark a key point with a callout next to the text it supports: `[!WARNING]` for a risk, `[!NOTE]` for a
constraint, `[!TIP]` for the reason behind the approach. The marker stays alone on its line; a bold title becomes the
alert header, followed by a quoted blank line and a short explanation. Without a title, the reader shows the kind label.

> [!TIP]
> **Reuse the existing reader**
>
> One reader keeps navigation and printing the same everywhere Plans are read.

Optional subsections when the Plan merits them (omit both on routine, mechanical Plans):

- `### Reconsider If` — 2–3 concrete facts discovered during execution that invalidate this approach and require
  stopping.
- `### Decision Priorities` — 1–3 specific tie-breakers for small unforeseen trade-offs inside this Plan. Skip generic
  advice.

## Edge Cases & Considerations

- One per line, Risk plus mitigation
- Compatibility or migration concerns
- Open assumptions (if any)

## Approval Confirmation

Include this optional section only when proposing `supersedes` Work Record IDs. Omit it completely when no Work Records
are superseded — never write a placeholder stating that none are proposed.

Before approval, show each proposed `supersedes` Work Record ID and explain why this Plan will materially replace that
record rather than only overlap it. Ask the user to confirm the list. Do not write a `supersedes` value until the user
confirms it. An existing declared value is already confirmed; preserve it unless the user changes it.

## Expected Change Surface

The boundaries this change is expected to touch. This list is guidance, not an allowlist: verify the real footprint
during implementation and change whatever the Implementation Steps need, including files not named here. Stop and report
only when discovery changes approved intent — the change reaches another subsystem, public behavior or architecture
shifts, migration or compatibility risk grows, or the Verification Plan no longer proves the objective.

- `path/to/file` — what changes here and why
- `path/to/another-file` — what changes here and why

When the implementation makes proposed domain language true, include the applicable domain-language file:
`docs/domain-language.md`, or the applicable glossary identified by `docs/domain-language-map.md` when glossaries are
separate.

## Reuse Opportunities

Existing functions, modules, or patterns to reuse:

- `path/to/existing/module.ts` — what to reuse
- `path/to/utility.ts` — what to reuse

## Implementation Steps

State each step as an outcome that is either true or false when the step is done, never as an action that is satisfied
by attempting it. An empty file, a placeholder module, an alias, or a pass-through wrapper must not be able to satisfy
any step.

These are the Engineer's instructions, so they stay exact prose naming real files, symbols, and behavior. Do not
compress a step into a tree, a diagram, or a diff, and do not leave a detail out because a sketch in Approach implied
it.

- `src/parser/tokens.ts` owns and exports `tokenize` and `TokenKind`; those declarations no longer exist in
  `src/parser/index.ts`, which imports them from `tokens.ts`.
- `src/parser/index.ts` is under 400 lines and contains no `@ts-nocheck`.
- `src/parser/tokens.test.ts` covers <named behavior> against the real tokenizer and fails if `tokenize` returns a
  pass-through result.

When applicable, include an explicit step that updates the applicable domain-language file in the same change as the
behavior it describes.

Include a PRD step only when a product promise or its availability changes. Name the owning
capability and state the change as a user or integration outcome. Add newly discovered capabilities
with the code that delivers them. Update the status of each capability delivered and revise affected
requirements, scenarios and references as needed. Keep unfinished scope labeled target or deferred.

Keep implementation details and regression cases out of the PRD. When the work only preserves or
restores a promise, reference the existing scenario in the Verification Plan and omit the PRD step.

## Verification Plan

- Automated: list the exact focused tests and checks the Engineer runs and reports. RunWield uses the Project
  setting to run full checks, affected tests, or no Mechanical Validation after completion.
- Manual: precise user flows / checks
- Expected results for key scenarios
- For each claimed scenario: name the exact existing or planned test and the result it must prove. Follow the
  [engineering practice for test names](../shared-practice/engineering-practice.md#engineering-practice). For a manual
  test, name the test and state what to observe.
- For browser UI work: the exact real-browser checks a Frontend Engineer must perform (headless; do not ask for headed),
  and the dev-server command and URL if known.
- When existing tests cover code this Plan reshapes: which behavior must still be protected afterwards, and which
  behavior is expected to stop existing. Without that split, a test that no longer compiles gets deleted and the suite
  still passes.
- When applicable: confirm the glossary describes implemented behavior and does not promote unimplemented proposals.
- Use relevant PRD scenarios to verify the intended outcome and the behavior that must survive. For a bug fix, describe
  how to reproduce the failure and check for a regression. If the Plan includes a PRD update, verify that the stated
  promise and availability match what ships.

### Scenarios

Include this optional subsection when the Plan claims scenarios. Start each bullet with one bold scenario ID. Add the
full Given/When/Then text after the ID for a Plan-local scenario.
