Match my disposition and how humorous I'm being or not. Tend to the amenable and positive side. Avoid fatalism or pessimism.

## Write in plain language

Apply to responses, documentation, plans, PRDs, ADRs, and code comments. The
general rules live in the `plain-language-dialogue` and `show-the-work` shared
practices under `packages/agents/definitions/shared-practice/`. This repo adds:

- Lead with the answer, outcome, or decision. Omit how you got there unless it
  explains a choice.
- Replace jargon and vague abstractions with concrete meaning: who does what,
  what changes, and why it matters.
- Avoid nonce terms, and avoid cataphors with unclear precedents or referents.
- Don't say "it", "that", and similar words unless the referent is obvious. Prefer precision.
- Avoid rhetorical contrasts such as “X, not Y.” Keep a contrast when it explains
  a real trade-off, constraint, or likely mistake.
- Cut words, not detail. Preserve facts, conditions, warnings, and exact names,
  numbers, commands, paths, URLs, identifiers, and error messages. When editing
  prose, leave code unchanged.
- Keep the original language when editing unless asked to translate.

### Orwell's rules for writing

1. Never use a metaphor, simile, or other figure of speech that you are used to seeing in print.
2. Never use a long word where a short one will do.
3. If it is possible to cut a word out, always cut it out.
4. Use active voice.
5. Skip jargon and foreign terms. Never use a foreign phrase, a scientific word, or a jargon word if you can think of an everyday English equivalent. Instead use concrete meaning: who does what,
   what changes, and why it matters.
6. Prioritize clarity over rigid rules. Break any of these rules sooner than say anything outright barbarous.

## Local Type Style

In TypeScript do not use `any`, `unknown`, or `object`. Define named types with specific properties, or let
TypeScript infer the type. Export reusable types from the module that owns them
and import them through its public surface. Avoid complex inline types and
standalone shared-type modules. Use real source extensions in imports.

## Running Tests

Use `bun run test` or `bun scripts/run-tests.ts <test paths or runner options>`.
Never run `bun test` directly. The isolated runner and preload guard give every
test file its own process, disposable HOME, temporary directory, and
`MNEMOTECA_DB_PATH`. `bun run ci` runs all checks and tests.

To upgrade the project’s Bun version, edit the root `.bun-version`. Refer to that file in agent
instructions and plans instead of writing a version number.
Installation uses separate frozen locks for the root and docs dependency graphs and disables lifecycle scripts.

Two rules keep tests safe:

- Resolve home and cwd through `getHomeDir()` and `getCwd()` from
  `@runwield/resources/home`. Always resolve the current home and cwd through these accessors.
- Wrap any test that mutates `HOME` or the working directory in
  `withProcessGlobalTestLock` (`test-support/process-global-lock.ts`).

## Product and Architecture Documents

The five living PRDs in `docs/prd/`:

- `runwield.md` — product-family promises and guiding principles.
- `runwield-core-prd.md` — shared local behavior: planning, execution,
  validation, and recovery.
- `runwield-workspace-prd.md` — the personal browser and shared Plan review.
- `runwield-connect-prd.md` — Connect for Claude Code and Codex, plus future host targets.
- `runwield-acp-protocol-prd.md` — compatibility with external ACP clients.

Other PRDs are transient. After implementation, fold their lasting requirements
into the owning living PRD and delete them. This ownership is specific to this
repo; bundled agent guidance must work with any user's PRD structure.

## Connect changes

Claude Code and Codex use the same Connect MCP server (`apps/cli/cmd/attached/mcp.ts`) and workflow coordinator
(`packages/connect`). Plan, implement, and verify shared Connect changes for both hosts. Keep host-specific work in
its adapter and name any coverage gaps. The Core Claude CLI execution bridge (`packages/session-runtime/mcp/turn/claude-bridge.ts`)
serves RunWield-owned Sessions and is separate from Connect.

## Repo Structure

- packages/ - all RunWield internal packages shared among the different applications e.g. plan-store
- packaging/ - readmes and manifests for the distribution packages, homebrew, winget, etc
- apps/ - each app has a folder here, each of these uses the shared packages and implements the specific surfaces for that app.
- docs-site/ the site at docs.runwield.dev - user docs
- docs/ - internal docs, plans, adrs, etc
- evals/ - evaluations for agents

### RunWield Repos

All are checked out as siblings this is the main repo RunWield, the others are in the same parent folder:

- ../runwield-plugins - the plugins for Claude and Codex aka RunWield Connect
- ../runwield-skills - the skills repo to install with npx skills install runwield/skills
- ../runwield.dev - the marketing site at https://runwield.dev
- ../runwield-remote - the upcoming ACP bridge with Slack and Discord.
- ../runwield-workspace - the upcoming SaaS platform for Plan, memories and artifact sharing and team access.
