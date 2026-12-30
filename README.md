<p align="center"><img src="brand/logo.svg" width="120" /></p>

# RunWield

> **Upgrading to 0.16 requires a one-time import.** RunWield 0.16 reworks the Plan Store.
> Finish pending work with your old `wld` before upgrading. Then run [`wld import`](docs/user-documentation/workflows.md#upgrading-from-0150)
> once per existing Project to copy Plans, Work Records and memories. New Projects can skip this step.

> **v0.14.0: RunWield is open source under MIT.** The CLI, TUI, personal Workspace, and ACP server remain free forever.
> [Read the announcement](https://runwield.dev/blog/runwield-is-open-source) · [MIT license](LICENSE)

**Review what the AI plans to do before it touches your code. Then prove it did it.**

Millions of developers now spend their days reviewing code they didn't write, from AI agents that never explained what
they were building. RunWield fixes that. It's a senior tech lead in a box: it reads your repo, writes a plan you approve
before any code changes, has specialized agents build it, and won't call the work done until CI and a separate reviewer
confirm it matches the plan. Every decision is recorded, so the next change starts from what your team already learned.
The core is free, runs locally, and it works with any model.

Ceremony scales with risk: quick fixes stay quick, and only risky work gets a plan. Big implementations get an expert
architect review and a series of plans to implement in manageable chunks.

```text
ideate -> plan -> execute -> record -> use records to plan better
```

[![RunWield in action: plan review, execution, validation, and code review. Watch the full 90-second demo.](brand/runwield-promo.gif)](https://youtu.be/IHplUpFZIuU)

[Website](https://runwield.dev) · [Install](#install-in-30-seconds) · [How it works](#the-problem) ·
[Documentation](https://docs.runwield.dev)

<p align="right"><img src="brand/mascot/readme/base.svg" width="80" height="72" alt="A little RunWield mascot blinks at you." /><br /><sub>Oh, hello.</sub></p>

---

## Install in 30 seconds

**Keep your coding agent. Ship changes you can maintain.**

Claude Code, Codex, Pi, and OpenCode are general-purpose coding tools. RunWield is a specialized engineering workflow
for changes you’ll have to live with: agree on a plan before coding, run the project’s checks, review the diff against
the plan, and keep a record of what passed and why the change was made.

### 1. Try Connect in Claude Code or Codex

Install [RunWield Core](https://docs.runwield.dev/quickstart/#install) and make sure `wld` is on your PATH.

**Claude Code:** Run these commands inside Claude Code:

```text
/plugin marketplace add RunWield/plugins
/plugin install wld@runwield
```

From Claude Code in your project, start a feature with `/wld:request Add an export button to the current report`.
**Codex:** Run these commands in your terminal:

```bash
codex plugin marketplace add RunWield/plugins
codex plugin add wld@runwield
```

Start a new Codex chat in your project and use `$wld:run Add an export button to the current report`.

Both hosts use your existing model access. You don’t need a RunWield account, a separate model login, or Workspace.
See the [Claude Code guide](https://docs.runwield.dev/connect-claude-code/) and
[Codex guide](https://docs.runwield.dev/connect-codex/) for setup and tested scope. Use the standalone install command
below to install Core on macOS or Linux.

### 2. Run standalone with your own model

```bash
curl -fsSL https://raw.githubusercontent.com/RunWield/runwield/main/install.sh | bash
```

Then, from your project root:

```bash
wld
```

Choose a supported subscription or API provider on first run, or connect a local OpenAI-compatible server such as
LM Studio. See [Providers and Models](https://docs.runwield.dev/providers/) for local model setup. Then run `/init` once to let it explore the repo and build project context, and just say what you want:

```text
> fix the failing parser test
```

For setup details, including model provider authentication, runtime helpers, and running from source, see the
[Quickstart Guide](https://docs.runwield.dev/quickstart/).

Choose a bundled model preset in `/settings` → **Model Presets**: `codex`, `claude-codex`, `claude`, `claude-opus`,
`opencode`, `gemini`, or `gemini-codex`. See the [preset reference](https://docs.runwield.dev/settings/#modelpresets) for model
assignments and customization.

> **I'm looking for five developers to try RunWield on one real, non-trivial change.** I'll personally help you get
> running, fix anything that blocks you within a day, and give you a direct say in the roadmap.
> [Try it with me →](https://runwield.dev/#beta)

---

## Core, Connect, and Workspace

**RunWield Core** owns local workflow truth. **RunWield Connect** brings those gates into an external agent host.
**RunWield Workspace** provides the browser Session and collaboration surfaces.

Connect keeps the conversation and model calls in Claude Code or Codex. Both plugins use the same MCP server and Core
workflow coordinator. Core owns the approved Plan, workflow gates, recovery, and delivery evidence.

[RunWield Connect for Codex](docs/user-documentation/connect-codex.md) provides one explicit `$wld:run` skill for
starting or resuming work in the desktop app and CLI. The native package is available for FEATURE Preview qualification;
neither surface has a qualified complete workflow yet. The guide distinguishes package probes, live execution, and
desktop evidence, with installation through the same RunWield marketplace.

Both adapters use Core's workflow and can continue the same local repository's saved work across hosts without importing
conversation history. Their guides list evidence limits, recovery, and plugin management. Unlike Core's Session flow
below, Connect suggests manual checks in the host conversation rather than saving a Manual QA checklist.

## The problem

Most coding harnesses optimize for getting an agent typing as fast as possible. Chat, and hope.

So the expensive part is never the typing. It's the moment you're staring at a 40-file diff, trying to reverse-engineer
what the model _thought_ it was building, and deciding whether to spend an hour reviewing it or an afternoon redoing it.
You never got to say "no, not like that" while it was still cheap. And when you finally merge, everything you learned
along the way evaporates — the next session starts from zero and makes a version of the same mistake.

### What RunWield adds to Claude Code and Codex

Both hosts can plan, run tests, and use subagents. RunWield ties those steps together so you don’t have to prompt for
each handoff or remember which checks ran.

- **Hold implementation until you approve the Plan.** For a checkout change, you can settle what should happen when the
  cart is empty before any code is written. The workflow tracks the exact revision you approved.
- **Check the behavior that green tests can miss.** Say a save fails and silently clears the user’s draft. The project
  checks may pass, but an independent reviewer compares the diff against the Plan’s requirement to preserve the draft.
  If review finds the gap, a repair agent addresses it and the checks run again.
- **Keep the decision and the proof.** A Work Record captures what changed, why, and what was verified, so the next
  engineer doesn’t have to reconstruct the decision from a chat transcript.

### Why the system prompt matters

In standalone RunWield, the runtime builds a role-specific system prompt. You can
[replace an agent’s default prompt body](https://docs.runwield.dev/customization/#examples) rather than
stack another request on top of it. A Reviewer needs a different job from an Engineer: find evidence that the diff
breaks the approved behavior, rather than finish the implementation. Connect provides role instructions without replacing the host’s system prompt.

### What RunWield does differently

**1. You review intent, not just diffs.** For anything non-trivial, a Planner agent writes a plan before an Engineer
writes code. You review it in a real browser UI — inline comments, revisions, approval — not by squinting at a wall of
chat. Redirecting a plan costs a sentence. Redirecting a finished branch costs a day.

<p align="center"><img src="brand/plan-review.png" width="800" alt="RunWield Plan Review in the browser. A Plan is open with one sentence highlighted and an inline comment box beside it, a table of contents on the left, an Annotations panel on the right, and an Approve &amp; Run button at the top." /></p>

**2. Ceremony scales with risk.** Every request is triaged into one of six intents, and only the expensive ones get the
expensive treatment:

| Your request                            | What happens                                                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| "how does auth work here?"              | **Inquiry** — Guide just answers. No plan, no ceremony.                                                                    |
| "should we move to event sourcing?"     | **Ideation** — Ideator researches, interviews you, produces a PRD.                                                         |
| "bump the deps and update the lockfile" | **Operation** — Operator does it directly. No code implementation.                                                         |
| "fix the failing parser test"           | **Quick fix** — Engineer implements, then CI has to pass.                                                                  |
| "add SSO to the admin panel"            | **Planned Change** — bug, feature, or refactor. Planner writes a plan → you approve → Engineer executes → full validation. |
| "migrate the billing system"            | **Project** — Architect designs an Epic, Slicer decomposes it with you into shippable Planned Changes.                     |

How much ceremony the work gets is tracked separately from what kind of work it is. A gnarly bug that needs a real plan
is still recorded as a bug fix, not quietly relabeled a feature.

**3. "Done" is proven, not asserted.** This is the part most harnesses skip. When an Engineer says it's finished,
RunWield doesn't believe it:

- **Mechanical validation** runs your project's real CI. Failures go back to the Engineer for bounded repair attempts,
  not an apology.
- **Semantic review** then runs in narrowing rounds — two full plan-vs-diff reviews, then verification-only passes.
  Findings are tracked in a Review Issue Ledger across rounds and repaired by a separate agent working in _fresh
  context_, so nothing gets rationalized away by the model that wrote it.
- **Merge proof.** Plan work runs in a linked git worktree, and the plan is only marked `verified` after Git itself
  confirms the sealed implementation commit reached the recorded landing branch. For standalone Plans, that defaults to
  `plan/<plan-name>`; the owner handles the onward merge or PR. Not because an agent said so.

**4. Your project remembers.** Every finished plan produces a Work Record — what changed, why, what was rejected along
the way. Combined with searchable project memory, PRDs, and ADRs, the next planning session starts from what you already
learned instead of from an empty context window.

### Compared to other Software Factories

Most agent tools are organized around tickets and chat sessions. They help teams run many agents and manage context.
RunWield is organized around the Plan and its lifecycle. It decides:

- Which work needs a Plan.
- Which Plan was approved.
- Whether approval also authorized execution.
- Which session owns the Plan.
- Which worktree and baseline belong to it.
- Whether implementation matches the approved intent.
- Whether validation and repair completed.
- Whether the exact validated result reached the recorded landing branch.
- Whether recovery is still necessary.
- Which final outcome becomes durable planning memory.

They expose rich session history. RunWield deliberately treats raw conversations as private working space and makes
Plans, PRDs, ADRs, and Work Records the durable knowledge layer. All of the artifacts stay in your repo as plain
markdown, so you can grep, diff, and version them like any other source file. RunWield will never encrypt or convert
those files to keep you trapped. Any other harnesses or coding tools can still make use of them.

### What a Planned Change actually looks like

You type `wld "add rate limiting to the public API"`. Then:

1. **Router** classifies it as a **Planned Change** and hands off to Planner.
2. **Planner** investigates the repo and writes a Plan to your personal Project store.
3. **You review it** in the browser — comment, request changes, approve. Iterate as many times as you want. Nothing has
   touched your code yet.
4. **Engineer** executes the approved plan in an isolated git worktree.
5. **CI runs.** Failures get bounded repair attempts.
6. **Reviewer** compares the final diff against the plan _you_ approved, over multiple narrowing rounds, with findings
   carried in a ledger until they're resolved.
7. **You review the code** in the browser — comment on lines, or ask the Engineer to change something. Your feedback
   goes back through repair and validation, and you see the updated diff before approving. This step is optional.
8. **Delivery is verified by Git**, and the plan flips to `verified`. By default it lands on `plan/<plan-name>`, ready
   for you to merge or open a PR to the intended target. [Auto-merge into target branch](docs/user-documentation/settings.md#plan-delivery)
   delivers directly to that target when enabled.
9. **A Work Record** is generated when automatic recording is on. To also get a checklist of manual checks after
   verified delivery, turn on [Generate Manual QA checklist](docs/user-documentation/settings.md#manual-qa-checklist).
   The checklist is off by default.

Every one of those steps is a place you can interrupt, redirect, or stop. That's the whole idea.

<p align="center"><img src="brand/code-review.png" width="800" alt="RunWield Code Review in the browser for the Session Background Tasks Plan. A side-by-side diff of a new test file, with the changed-files tree on the left and an inline comment being added to line 12." /></p>

<p align="center"><img src="brand/code-review-chat.png" width="800" alt="The same Code Review with the Validation Repair Engineer chat open on the right. The reviewer is typing a request to add another test, above a Send to Validation Repair Engineer button." /></p>

### Is it for you?

**Yes, if** you work on codebases where a bad change is expensive, you want to steer before code exists instead of
after, and you're tired of "done!" meaning "the model stopped typing."

Probably not if you mostly write one-shots or quick scripts where a quick chat with Claude is enough.

---

## Try it with me

I'm looking for **five developers** to run RunWield on one real, non-trivial change — not a toy repo, not a demo.

In exchange: I'll personally help you get set up, fix whatever blocks you, and you get a direct line into what gets
built next.

> [Try it with me →](https://runwield.dev/#beta)

---

## Under the hood

<p align="right"><img src="brand/mascot/readme/reviewer.svg" width="80" height="72" alt="The Reviewer mascot reads a tiny scroll, glancing from side to side." /><br /><sub>Just reading along.</sub></p>

RunWield is built on [Pi](https://pi.dev) and ships as a single compiled binary.

- **CLI + TUI** — Bun, TypeScript. The root `.bun-version` selects the runtime.
- **Plan review** — a browser UI powered by [Plannotator](https://plannotator.ai).
- **Code intelligence** — [Cymbal](https://github.com/1broseidon/cymbal).
- **Memory** — [Mnemoteca](https://github.com/gandazgul/mnemoteca) for project and global memory.
- **Workspace UI** — Astro + React, local-first (binds to `127.0.0.1` with a per-server token by default).
- **Extensible** — layered agent definitions, prompt templates, skills, and themes, overridable per project or per user.
- **ACP-compatible**, so external clients can drive sessions.

The agent roster:

| Agent             | Purpose                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| Router            | Default triage. Classifies the request and routes it.                                                  |
| Guide             | Answers questions and explains the codebase. Cites your durable artifacts instead of making things up. |
| Ideator           | Researches and sharpens fuzzy ideas into a PRD. (Inspired by Grill Me from Matt Pocock)                |
| Operator          | Direct repository and environment work, no code implementation.                                        |
| Planner           | Writes reviewable plans for Planned Changes.                                                           |
| Architect         | Designs larger projects as Epics.                                                                      |
| Slicer            | Decomposes an approved Epic into shippable child Planned Changes.                                      |
| Engineer          | Implements approved plans and bounded quick fixes.                                                     |
| Frontend Engineer | Implements browser UI work, autonomously or via pair programming checkpoints.                          |
| Reviewer          | Compares the final diff against the original plan.                                                     |
| Recorder          | Writes the durable Work Record after completion.                                                       |

RunWield keeps personal Plans, Work Records and workflow state under `~/.wld/projects/<projectId>/`. The repository keeps
Project settings, Agent overrides and project documentation. `wld remote <host>` mounts the laptop's personal store.

In an existing Linux SSH shell, you can use the same store by mounting the laptop's `~/.wld` and pointing `wld` at
the mountpoint. Set the owner to the laptop's absolute home path. Use a nonwritable directory underneath the mount
and let only one machine write to an SSHFS store at a time.

```sh
export WLD_PERSONAL_STORE_ROOT=/absolute/path/to/mounted-wld
export WLD_PERSONAL_STORE_OWNER=/Users/your-name
cd /path/to/execution-checkout
wld wr retry my-plan
wld wr read work-record-id --no-open
```

The shell keeps its execution `HOME` and uses its own model, Session, and Memory configuration. If the mount is lost,
restore it before retrying with the same Project and Plan IDs. From the laptop, use
`wld wr read <recordId> --project <projectId>` to read the record without a local checkout.

**Documentation:** [public manual](https://docs.runwield.dev) · [usage](https://docs.runwield.dev/usage/) ·
[plans and workflows](https://docs.runwield.dev/workflows/) · [settings](https://docs.runwield.dev/settings/) ·
[customization](https://docs.runwield.dev/customization/) · [collaboration](https://docs.runwield.dev/collaboration/) ·
[troubleshooting](https://docs.runwield.dev/troubleshooting/)

### Portable skills

Install Guide, Ideator, and Review in another coding agent without downloading Core:

```sh
npx skills@latest add RunWield/skills
```

Previously installed from `RunWield/runwield` or `RunWield/runwield`? Run the command above once with the same agents
and installation scope (add `-g` for global installs), accepting replacement if prompted, to use the new source.

See [RunWield Skills](https://github.com/RunWield/skills). Contributors maintain its checkout at `skills/`; the
[skills maintenance guide](docs/skills-maintenance.md) explains synchronization and publishing.

### Contributing

Use the Bun version in the root `.bun-version`.

```bash
bun run install:locked       # frozen root and docs graphs; no lifecycle scripts
bun run cli "your request"   # run from source
bun run ci                   # static gates, source and Golden tests
bun run compile              # build the binary
```

Branch, keep changes focused, run `bun run ci`, and open a PR with a summary and validation notes. See
[contributing](docs/contributing.md) and [releasing](docs/releasing.md).

---

## Acknowledgements

RunWield builds on and learns from these projects and authors:

- [Pi](https://github.com/earendil-works/pi) (`pi.dev`) for the agent runtime and terminal foundation.
- [Vercel's agent-browser](https://github.com/vercel-labs/agent-browser) for browser-driven UI/UX verification.
- [Plannotator](https://github.com/backnotprop/plannotator) for artifact review and annotation surfaces.
- [1broseidon](https://github.com/1broseidon) for [Cymbal](https://github.com/1broseidon/cymbal) and
  [Ketch](https://github.com/1broseidon/ketch).
- [Matt Pocock's skills](https://github.com/mattpocock/skills) for the adapted diagnose, architecture, prototype,
  research, merge-conflict, TDD, and skill-writing Skill packages. And the inspiration for the plan workflow.
- [Anthropic's skills](https://github.com/anthropics/skills) for the frontend framework Skill inspiration.

---

## License

RunWield v0.14.0 and later are open source under the [MIT License](LICENSE). You may use, modify, redistribute, and
build commercial products with RunWield while preserving its copyright and license notice.

The CLI, TUI, personal browser Workspace, and ACP server remain free forever. Model providers may charge for usage.
Earlier releases retain the license shipped with their tag. Third-party dependencies and bundled components retain
their own licenses and notices.
