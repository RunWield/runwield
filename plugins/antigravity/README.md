# RunWield Connect for Antigravity

RunWield Connect brings Ideator and Guide conversations, Plan review, isolated implementation, validation, and delivery
into Antigravity. Antigravity owns the conversation and every model call. RunWield Core owns Plans, workflow gates,
recovery, and delivery evidence.

This package targets **local Antigravity App and Antigravity CLI** (not Remote Agents, which cannot run local `stdio`
MCP servers).

## Prerequisites

- Compatible RunWield Core (`wld`) on `PATH`
- Antigravity App or Antigravity CLI (`agy`) with its own model access
- Git for isolated execution and publication
- A browser for Plan and code review
- `HOME` set so Core can store Attached Workflow records under `~/.wld/`

No RunWield account, model preset, or separate model credentials are needed for Connect.

## Commands

All entry skills set `disable-model-invocation: true`, so ordinary Antigravity prompts stay untouched unless you invoke
RunWield explicitly:

- `/wld <request>` — start a new routed request (Triage, planning, browser review, implementation, validation, delivery)
- `/wld resume` — inspect and resume the latest open workflow in this repository (including workflows started in Claude Code or Codex)
- `/wld implement` — start a saved ready Plan or restore its implementation handoff
- `/wld review sequence <parent-plan-id>` — open grouped browser review for a saved Sequence
- `/wld-ideator <idea>` — start a host-owned Ideator conversation without creating a workflow
- `/wld-guide <question>` — start a host-owned Guide conversation without creating a workflow

## Bundled components

- **MCP server** (`runwield_connect`): launches `wld attached mcp antigravity` with a 3600-second timeout. Four entry
  tools (`activate`, `status`, `get_instructions`, `get_role_instructions`) load eagerly; the remaining workflow tools
  load lazily on demand.
- **Subagents**: thin role shells (`wld-worker`, `wld-reviewer`, `wld-recorder`, `wld-conversation`) that fetch live
  Core role instructions at runtime. No Core role prompts are copied into this plugin.
- **No hooks or always-on rules**: ordinary chats receive no prompt injection or tool restrictions.

## Per-role model selection

Configure optional Antigravity-native `invoke_subagent` `Model` overrides in `~/.wld/settings.json` or
`.wld/settings.json`:

```jsonc
{
    "connect": {
        "antigravity": {
            "roles": {
                "planner": { "model": "pro" },
                "engineer": { "model": "inherit" },
                "reviewer": { "model": "pro" },
            },
        },
    },
}
```

Project values override personal values; `"inherit"` stops lookup and uses Antigravity's default model selection.

## Privacy and recovery

Plans, Work Records, and workflow records stay under `~/.wld/`. Core never imports your Antigravity transcript.
Disabling or uninstalling this plugin leaves saved Plans, Work Records, pending reviews, and execution checkouts intact.
