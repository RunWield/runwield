# RunWield Documentation

RunWield helps you review what an AI plans to do before it changes your code, then verifies the result. Use this manual
to install RunWield, start a Session, understand its workflows, and configure it for your project.

RunWield builds on [Pi](https://pi.dev). These pages explain RunWield-specific behavior and link to Pi when the behavior
is unchanged. Visit the [RunWield website](https://runwield.dev) for the product overview.

## Start

### Install RunWield

On macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/gandazgul/runwield/main/install.sh | bash
```

Make sure `~/.local/bin` is on your `PATH`, then start RunWield from your project root:

```bash
wld
```

On first use, connect a model provider when prompted. Then initialize the project and make a request:

```text
/init
fix the failing parser test
```

- [Quickstart](quickstart.md) — install, authenticate, initialize a project, and run your first request.
- [Workspace](workspace.md) — use RunWield in a browser or on your phone.
- [Connect for Claude Code](connect-claude-code.md) — keep the conversation and model calls in Claude Code, with Core
  workflow gates. Core needs no model credentials for Connect; this FEATURE Preview has its own tested scope.
- [Connect for Codex](connect-codex.md) — use `$wld:run` in the desktop app or CLI. The adapter is available for
  FEATURE Preview qualification; complete live workflows on these surfaces remain unqualified.
- [Connect for Antigravity](connect-antigravity.md) — use `/wld`, `/wld-ideator`, and `/wld-guide` in local
  Antigravity App or CLI. Complete live workflows on these surfaces remain unqualified.

All three plugins use the same Connect MCP server and Core workflow coordinator. In Connect, the host makes every model
call. In a Core Session, RunWield can invoke Claude CLI as an execution backend alongside Pi.

## Use RunWield

- [Using RunWield](usage.md) — commands, Agents, Work Records, and where RunWield keeps its data.
- [Plans and workflows](workflows.md) — how requests are routed, reviewed, executed, and verified.
- [Sessions](sessions.md) — resume work, name Sessions, and run background tasks.
- [Self-hosted collaboration](collaboration.md) — share Plans for review through your own Plan Server.

## Configure RunWield

- [Providers and models](providers.md) — credentials, model selection, and CLI backends.
- [Settings reference](settings.md) — global and project settings.
- [Customization](customization.md) — Agent overrides, prompt templates, and Skills.
- [Themes](themes.md) — select and install terminal themes.
- [MCP](mcp.md) — connect Model Context Protocol servers.

## Get help

- [Troubleshooting](troubleshooting.md) — resolve common installation and runtime problems.

For terminal editing, keybindings, and other inherited behavior, use the [Pi documentation](https://pi.dev/docs/latest).

Want to change RunWield itself? See [Contributing](../contributing.md).
