Pass the entire Markdown below as `write_plan.body`, including verification, without YAML. Put summary, work kind,
complexity, affected paths, Ticket references, and the target branch under `settings` where applicable. Use `type: "epic"` and `settings.targetBranch` for an Epic.
Read a saved Plan with `read_plan`. Copy its body revision to `expectedHash` when replacing the body. Omit `mode` to save
quietly. Set `mode: "review"` to submit. Core assigns the ID and owns the Plan metadata file.

# <Plan Title>

## Context

What problem/request this plan addresses and the intended outcome.

When PRDs inform the Epic, link their owning capability headings and distinguish existing behavior from proposed
additions, changes, and removals. Preserve user outcomes across capability and eventual child-Plan boundaries.

Optionally place ` ```wld-question ` JSON blocks (`yes_no`, `text`, or `multiple_choice` matching
`packages/browser-review/react/plan-questions.ts`) near the top of the Epic strictly for residual low-risk defaults that
remain after the architecture conversation settles. Keep consequential decisions in chat first.

## Objective

Clear statement of what changes and why. Reference any ADRs created. Name the main option you did not take and what it
would have cost.

For consequential choices, explain the commitments, what changing direction involves, and the evidence supporting the
chosen approach. State how material uncertainties will be resolved, why any added flexibility is useful, and what would
justify reconsidering the decision. Scale this detail to the choice's consequences and link applicable ADRs.

## Vertical Slice Findings

Brief summary of what you traced deeply and how it informs the plan. Show the paths you walked — a call path, a small
`mermaid` flow or state diagram, a shallow file tree of what owns what, a diff of a boundary that moves — wherever that
reads faster than prose.

## Expected Change Surface

The boundaries this Epic is expected to touch. This list is guidance, not an allowlist: each child Plan verifies the
real footprint during implementation and changes whatever its Implementation Steps need. Discovery that changes approved
intent — another subsystem joins the Epic, public behavior or architecture shifts, migration risk grows — comes back to
the user, not to the file list.

- `path/to/file` — what changes here and why
- `path/to/another-file` — what changes here and why

## Reuse Opportunities

Existing functions, modules, or patterns to reuse:

- `path/to/existing/module.ts` — what to reuse
- `path/to/utility.ts` — what to reuse

## Verification Plan

- Automated: exact command(s) to run
- Manual: precise user flows / checks
- Expected results for key scenarios

### Outcome Evidence

An Epic is not executed directly, so it does not carry runnable checks of its own. What it owes its children is the
thing only the Epic knows: **what must be observably true when this architecture is real.**

For each Epic outcome, state the evidence that proves it — concrete enough that a child Plan can turn it into a command
that is red before the work and green after. "The migration is complete" is not evidence; "no module outside `storage/`
constructs a database handle" is. Outcomes stay exact prose; a diagram earlier in the Epic does not stand in for one.

- `<Outcome>` — observable evidence a child Plan can assert against.

Link relevant PRD scenarios. Identify which outcomes change a product promise or its availability. Only those
outcomes need a PRD update with the code that delivers them. Include new capabilities discovered during planning.
If a journey spans several child Plans, mark it current only when the whole journey works. Keep implementation
details out of PRDs. Leave decomposition to Slicer.

Also state, across the whole Epic:

- which existing behavior must still be protected when every child has landed;
- which behavior is expected to stop existing.

Only the Epic knows that difference. Left unsaid, a child deletes a test that no longer compiles and the suite still
passes.

### Scenarios

In this optional subsection, list the scenarios the Epic outcome promises. Follow the
[Plan format for scenario claims](planner-plan-format.md#scenarios).

## Edge Cases & Considerations

- Risk 1 + mitigation
- Compatibility or migration concerns
- Open assumptions (if any)
