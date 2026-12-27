---
status: accepted
---

# Separate Project settings from execution state

## Context and constraints

Project settings, Agent definitions, Skills and prompts can travel with source code. A developer can
change branches or create a worktree without intending to change a running workflow. Putting live
execution state in the checkout would let Git operations overwrite that state or publish private files.

## Decision and rationale

Keep Project configuration and the Project identity marker in the checkout. Keep personal documents,
Session data, locks and execution state in account storage. [ADR-019](019-home-project-state-and-launch-mode-ownership.md)
defines the Project folder, identity matching and ownership for each launch mode.

The execution host runs Git operations against the selected repository. The registry connects a Plan
with its worktree and Sessions. Another checkout of the same Project can open the Plan without taking
over an unfinished Git operation. The [publication decision](015-proof-bearing-publication-state-machine.md)
defines the evidence needed to confirm delivery.

## Implications

A read can show saved progress without changing the checkout. If personal storage becomes unavailable,
RunWield reports the problem and preserves the work. Creating a second live copy in the repository
would allow changes to diverge between branches.

Moving the saved Project preserves the files. Git registrations can still point to the original machine.
Reusing or cleaning up a worktree requires checking the checkout and preserving unclaimed changes.
