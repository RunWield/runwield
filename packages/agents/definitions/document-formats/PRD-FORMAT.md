# PRD Format

Follow the project’s document locations and conventions. When none exist, use `docs/prd/<feature-name>.md`.
Adapt the template to the product question. Preserve the user’s decisions and substantive requirements when
revising a PRD, even when you remove details of the original solution.

## Product Requirements

A PRD defines what users need, why it matters, and how success will be judged.

**Do not include implementation details anywhere in a PRD.** Apply this rule to new requirements, revisions,
examples, diagrams, risk mitigations, and acceptance scenarios.

- Keep public behavior precise. Name a keyboard shortcut, command, supported format, or compatibility constraint
  when users or integrations depend on it. Explain the impact and source of external constraints.
- Describe the outcome of a failure, such as keeping an unsent draft after a disconnect. Leave out storage layouts,
  locking, retry algorithms, internal APIs, and other mechanisms. Put architecture decisions in ADRs and
  implementation steps and regression checks in Plans.
- Keep interactions and accessibility requirements in the PRD. Put reusable visual conventions in the project’s
  design system when one exists and link to them.
- Use agreed success measures. Do not turn a workaround, a test, or an existing limitation into a product promise.
  Preserve the user's scope without inventing guarantees or extra recovery cases.

Before finalizing, ask whether a different implementation could deliver the same promised behavior. If so,
describe the behavior and remove the prescribed solution.

## Document Roles and Lifecycle

Discover which PRDs the project treats as lasting product guidance and which are feature proposals. A small project may
have one PRD; a larger product may have several owners.

Living PRDs own lasting product principles and capability requirements. Feature proposals describe a desired change and
link to the affected capability in its owning PRD. Keep each requirement authoritative in one place; other documents
link to it and describe only their own additional behavior. If no owner exists, use the project's existing convention or
propose the smallest useful home rather than creating a parallel spec system.

Follow the project's policy for completed proposals. Preserve unique requirements when consolidating or archiving
a proposal. A Plan or proposal alone does not establish that a capability is available.

## When a Plan needs a PRD update

Only Plans that change a product promise or its availability need a PRD update. Update the owning PRD
**in the same change as the code** that delivers the promised behavior.

- If planning uncovers a new capability, include a step to add it to the owning PRD when the code delivers it.
  Describe what users or integrations can do and give a representative acceptance scenario.
- If a Plan delivers one or more documented capabilities, update each capability’s status. Add or revise scenarios
  where needed. Mark only the delivered behavior current. Keep the rest labeled target or deferred.
- If the change alters or retires a promise, revise the affected requirements, scenarios, and references.
- If a fix restores documented behavior or a refactor preserves it, leave the PRD unchanged. Put reproduction
  steps and regression checks in the Plan.

## Capability Requirements

Organize requirements inside the PRD by **capability**: a coherent behavior users or downstream systems rely on, such as
signing in, reviewing work, or exporting data. Use recognizable product terms, not internal modules or a list of agents.
Keep the problem, audience, value, and scope around these requirements; a scenario catalog alone is not a PRD.

Each capability needs:

- **A stable heading or key** that Plans and other PRDs can link to. Reuse the existing name; preserve or update links
  when renaming. Requirement IDs are optional unless the project already uses them.
- **Scope and maturity:** distinguish current supported behavior, agreed target behavior, and deferred or unresolved
  proposals. Label a mixed capability's individual requirements where needed. A requirement is a product commitment, not
  proof of implementation or a new Plan lifecycle status.
- **Named, observable requirements.** State what users or integrations can do, what happens, and any product
  constraints. Include interactions and accessibility needs that people rely on.
- **Representative acceptance scenarios.** Describe the starting condition, action, and observable result.
  Include a failure or recovery scenario only when it illustrates a distinct product promise. Put detailed
  test cases, recovery variants, and verification commands in the Plan.
- **Links to shared requirements** instead of copies. Cross-capability journeys may reference several owners and state
  the additional outcome at their intersection.

Ideator agrees on outcomes and scenarios with the user. Planner links the relevant capabilities, identifies
what must stay unchanged, and turns scenarios into checks. Architect preserves those outcomes across the Epic,
including journeys that span child Plans. Follow the project's conventions without requiring extra documents.

### Scenario IDs

Projects that do not use scenario IDs can omit them. When a Plan changes a capability that uses IDs or adopts them,
assign IDs only to scenarios the Plan adds or changes. Leave IDs and text of unaffected scenarios as they are.

- An ID combines a capability prefix and a number, such as `CORE-VAL-3`. Declare the prefix once on the capability
  heading: `### Validation (ID prefix: CORE-VAL)`. Start each identified scenario bullet with its bold ID:
  `- **CORE-VAL-3** Given ..., when ..., then ...`.
- Use the highest scenario number in the file that declares the scenarios plus one. Start at 1 if that file has no
  scenario IDs. In a Gherkin project, check the `.feature` file. If the scenarios are written in the PRD, check the
  PRD file. Do not reuse a number the Plan can see was used before.
- An ID matches only if no letter, digit, or hyphen comes directly before it and no letter, digit, or hyphen followed
  by a digit comes directly after it. `CORE-VAL-3` does not match `XCORE-VAL-3`, `CORE-VAL-30`, or `CORE-VAL-3-1`.
- In a Gherkin project, the `.feature` files own the scenarios. Link from the PRD to those files without copying the
  scenarios into the PRD.

## Template

```md
# <Product or Feature Title>

## Background

One paragraph: what this is, the initial context, the key problem, and why we want to address it.

## Problem Description

Explain how users are underserved today, the pains observed, and the evidence behind them. State the goals and
non-goals. For internal work, explain the operational problem; for a business initiative, identify the acquisition,
activation, retention, revenue, cost, or other product goal. Distinguish observed facts from assumptions.

## Why Are We Building It?

Describe the outcomes this enables: user journeys unlocked, value to the user, contribution to business goals, and the
improvements we expect. Explain why the work matters now. Connect each major feature to an outcome rather than listing
features as their own justification.

## Audience

Name the intended users and their relevant situations, needs, and constraints. Distinguish the primary audience from
secondary beneficiaries or buyers when that matters. State who the initial version is for and who is outside its scope.

## Product Fit, Prototypes, and Descriptions

Describe where this fits in the existing product, how users discover it, and the main journey before and after the
change. Use user stories or concrete scenarios to explain the expected behavior and important experience choices.

Link available prototypes, wireframes, screenshots, design-system references, or examples from other products. Explain
what each reference demonstrates and which parts apply. Label inspiration and proposed designs separately from existing
product behavior. If visual references are not available, describe the experience clearly; do not invent links or make
producing a prototype an automatic prerequisite.

## Capability Requirements

### <Stable capability name> (ID prefix: EXPORT)

**Scope and maturity:** Current, target, or deferred; identify mixed scope explicitly.

**Requirement: <Observable behavior>.** Describe the outcome and relevant product constraints. Exclude
implementation details.

**Acceptance scenarios:**

- **EXPORT-1** Given <starting condition>, when <action or event>, then <observable result>.

Add another scenario only if it shows a distinct outcome users or integrations rely on.

**Shared requirements:** Link the owning capability for behavior this capability depends on; omit if unnecessary.

Repeat for the capabilities affected by this PRD. Keep proposed additions, changes, and removals distinguishable from
current behavior. A short PRD may have only one capability.

## Success Metrics

Explain what success looks like and how we will measure it. Choose a small set of outcome measures relevant to the
problem, such as successful journey completion, time to first value, adoption, retention, or reduced support effort. For
each, state the baseline and target when known, the evidence or measurement method, and the observation period when
agreed. Mark unknowns as open rather than inventing numbers or requiring a new analytics system.

Link the capability acceptance scenarios rather than copying them here. Scenarios show whether the required behavior is
present; outcome measures show whether it helped. Add a cross-capability acceptance journey only when it proves
something the individual scenarios do not.

## Delivery

Define the smallest useful release or MVP and how users will receive it. Describe meaningful milestones, any staged
rollout or pilot, and the dependencies that affect shipping. State what ships first and what is deliberately deferred.

Link the implementing Plan for a bounded change or the Epic for work requiring several coordinated Plans when those
artifacts exist. Otherwise identify the expected planning handoff without creating an Epic, dates, or implementation
commitments merely to fill this section. Milestones describe usable outcomes, not modules, database migrations, or task
checklists.

## Attached Research and Other Evidence

Link or attach the research and evidence supporting the proposal: user interviews, observed pain points, usage data,
support requests, experiments, competitive research, or other relevant material. Summarize what each source supports and
any limits or uncertainty. Distinguish direct observations from hypotheses and references used only for inspiration.

## Risks and Mitigations

Brainstorm what could go wrong with the team and relevant partner teams. Consider risks to the user experience,
adoption, business outcomes, delivery, and dependencies. For each material risk, describe its likely impact and an
appropriate mitigation; identify the responsible person or team when agreed. Keep mitigations proportionate to the risk,
and distinguish input actually received from assumptions still needing discussion.

## Open Questions

Collect unresolved questions while the spec is in progress. Note what decision or evidence would resolve each one, who
can help when known, and whether it affects scope, delivery, or how success will be judged. As answers arrive,
incorporate them into the relevant section and remove the resolved question. Do not let this become a permanent
discussion log.
```

## Supporting Material

Add sections only when needed to understand the proposal. Keep proposed terminology distinct from the
implemented glossary. Link to ADRs for architectural decisions and Plans for implementation details.

## Ideator Completion

These steps apply when Ideator writes or revises a PRD at the user's request, after the interview has resolved the major
product decisions. They do not change Planner or Architect workflows.

1. **Choose the document.** Follow the project's document conventions; use `docs/prd/<feature-name>.md` when none exist.
   Prefer an existing owner for lasting capability guidance. Describe proposed additions, changes, and removals there or
   in a linked proposal without claiming delivery. Keep synthesis tied to the user's request.
2. **Write and check the PRD.** Follow the structure and product requirements above. Keep proposed terms separate from
   the current glossary in a `Proposed Domain Language` section. Include their definitions, avoided aliases, affected
   existing terms, and stable relationships. Use local time, not UTC, for dates and timestamps.
3. **Register the document.** Immediately after writing it, call `artifact_written` with its Project-relative path and
   kind `prd` so the RunWield Session can show it in every surface.
4. **Preserve the conclusion.** Use `memory` with `action: "store"` to save one consolidated memory containing the
   crystallized direction and a pointer to the artifact, not a duplicate of its contents.
5. **Hand off to planning.** Direct the user to `/agent planner` to turn the PRD into an executable Plan. Do not write
   the Plan as Ideator.
