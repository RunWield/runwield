# RunWield Connect for Antigravity

RunWield Connect brings Ideator and Guide conversations, Plan review, isolated implementation, validation, and delivery
into Antigravity. Antigravity owns the conversation and every model call. RunWield Core owns the Plan, workflow gates,
recovery, and delivery evidence.

The Antigravity adapter targets **local Antigravity App and Antigravity CLI (`agy`)**. Remote Agents cannot run local
`stdio` MCP servers and are outside this scope. Complete live end-to-end workflow qualification in Antigravity has not
yet been recorded; this guide describes the source package and automated checks. The Antigravity,
[Claude Code](connect-claude-code.md), and [Codex](connect-codex.md) plugins share one MCP server and one Core
workflow coordinator.

## Scope and evidence

The native package exposes three top-level slash commands — `/wld`, `/wld-ideator`, and `/wld-guide` — all marked
`disable-model-invocation: true` so ordinary Antigravity prompts stay untouched.

| Surface                  | Evidence available                                                                                                                     | Qualification limit                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Antigravity CLI `1.5.12` | MCP initialization handshake, workspace roots capability, read-only subagent MCP inheritance probe, and `agy plugin validate --strict` | Does not qualify a complete end-to-end delivery workflow.                                 |
| Antigravity App          | Uses the native plugin format (`plugin.json`, `mcp_config.json`, `agents/*.md`, `skills/*/SKILL.md`)                                   | Desktop UI installation and a complete App workflow have not yet been recorded.           |
| Remote Agents            | Not supported                                                                                                                          | Remote sessions cannot launch local `stdio` MCP servers (`wld attached mcp antigravity`). |

Core's Compatibility Matrix covers Antigravity `1.x` under its stable major-family policy, while its exact-run
acceptance ledger remains empty. When `agy 1.5.12` reports an unrecognized version string during the MCP handshake
(it includes a leading `v`), Core continues quietly while still enforcing host identity and adapter-contract checks.

## Install

You need:

- Compatible RunWield Core (`wld`) on `PATH`
- Local Antigravity App or Antigravity CLI (`agy`) with its own model access
- Git for isolated execution and publication
- A browser for Plan and code review
- `HOME` set so Core can store Attached Workflow records under `~/.wld/`

Core needs **no model credentials, model preset, or RunWield account** for Connect. Install Core with the
[Quickstart](quickstart.md#install) or your package manager.

For source development, validate and install the plugin directory directly:

```bash
agy plugin validate --strict ./plugins/antigravity
agy plugin install ./plugins/antigravity
```

Start a new Antigravity session in your project directory. Once a published Core release includes
`plugins/antigravity`, users will also be able to install it from `RunWield/plugins`.

### What loads before activation

Enabling the plugin (`name: "runwield"`, `displayName: "RunWield Connect"`) starts the local `runwield_connect` MCP
server (`wld attached mcp antigravity`) with `timeoutSeconds: 3600`. Four entry tools (`activate`, `status`,
`get_instructions`, `get_role_instructions`) load eagerly; the remaining 17 workflow tools load lazily on demand.

The plugin ships **no `hooks.json` and no always-on `rules/`**. Loading the plugin inspects no prompt or repository,
injects no instructions, and creates no workflow state.

### Bundled subagents and Plan mode

The plugin bundles four thin subagent shells under `agents/`:

- `wld-worker` — Router (explicit model), Planner (explicit model or feedback round), implementation, and repair
- `wld-reviewer` — read-only independent reviewer (`tools: [read_file, send_message]`, `inheritMcp: true`)
- `wld-recorder` — read-only Recorder (`tools: [read_file, send_message]`, `inheritMcp: true`)
- `wld-conversation` — Ideator/Guide worker used when `connect.antigravity.roles.<role>.model` is set

Every subagent fetches live Core instructions at runtime; no Core role prompt is copied into the plugin. Role boundaries
are instructions combined with tool allowlists, not a hard sandbox. Always keep `Workspace: "inherit"` so RunWield Core
owns execution worktrees.

In Antigravity Plan / Orchestrator mode, Triage, MCP lifecycle calls, and `invoke_subagent` work normally. If Ideator
or Guide needs to write a requested PRD or Markdown file directly in the coordinating turn, exit Plan mode or run that
role through `wld-conversation`.

## Explore an idea or ask Guide

```text
/wld-ideator Help me explore a simpler onboarding experience.
/wld-guide Explain how this project's validation works.
```

Both skip Router and create no delivery workflow. You can also use `/wld` for an idea or question; Router closes only
its routing record and hands off to the matching role. Continue replies in the same conversation, or via `send_message`
when an explicit model override spawns a `wld-conversation` subagent.

## Start one FEATURE request

```text
/wld Add an export button for the current report.
```

1. Antigravity runs Triage and planning using current Core instructions.
2. Review the Plan in the external browser (Plannotator). Ask questions or request changes in review chat, or submit
   structured Feedback.
3. **Approve & Run** continues immediately into isolated execution. **Approve for Later** saves the Plan as Ready For
   Work; run `/wld implement` or `/wld resume` when ready.
4. Core runs configured checks. Fresh `wld-reviewer` and `wld-worker` subagents handle independent review and repair.
5. When configured, review the code diff in the browser. Feedback triggers repair and re-verification before a new
   decision.
6. Core confirms publication and reports the Work Record outcome. Antigravity suggests manual checks in chat rather
   than saving a Manual QA checklist.

## Choose a model per role

Set optional Antigravity-native `invoke_subagent` `Model` values in `~/.wld/settings.json` or `.wld/settings.json`
(both accept JSONC):

```jsonc
{
    "connect": {
        "antigravity": {
            "roles": {
                "ideator": { "model": "inherit" },
                "guide": { "model": "inherit" },
                "planner": { "model": "pro" },
                "reviewer": { "model": "pro" },
            },
        },
    },
}
```

Supported roles are `router`, `ideator`, `guide`, `planner`, `engineer`, `frontend-engineer`, `reviewer`,
`reviewer-feedback-engineer`, and `recorder`. Antigravity uses a single `model` string matching `invoke_subagent`'s
`Model` argument (`inherit`, `flash_lite`, `flash`, `pro`, or an exact model name). There is no separate
`thinkingLevel` field. Project values override personal values; `"inherit"` stops lookup and delegates to Antigravity's
default selection.

## Resume or switch hosts

```text
/wld resume
/wld implement
/wld review sequence <parent-plan-id>
```

Before continuing on resume, Antigravity performs an inspect-only status check and shows the Plan name (or request
summary), current step, and originating host. You can continue a Claude Code or Codex workflow in Antigravity (or vice
versa) in the same repository without transferring chat history.

## Update, disable, or remove

```bash
agy plugin disable runwield
agy plugin enable runwield
agy plugin uninstall runwield
```

You can also manage the plugin under **Plugins > Installed** in the Antigravity App. Update Antigravity with
`agy update` or through the Antigravity App. Disabling, uninstalling, or reinstalling leaves Plans, Work Records,
pending reviews, and execution checkouts intact.

## Local artifacts and privacy

Plans and Work Records live under `~/.wld/projects/<projectId>/`, and Attached Workflow records live under
`~/.wld/attached/`. Core never imports your Antigravity transcript. Review chat stays temporary workflow context.
