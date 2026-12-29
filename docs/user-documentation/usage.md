# Using RunWield

This page covers day-to-day commands and where RunWield keeps its data. For how RunWield handles a request, see
[Plans and workflows](workflows.md).

Editor features, terminal shortcuts, image paste, and message queueing work as in Pi. See
[Pi Usage](https://pi.dev/docs/latest/usage) and [Pi Keybindings](https://pi.dev/docs/latest/keybindings).

Upgrading from 0.15.0? Finish pending Plans before you upgrade, then
[run `wld import` once per Project](workflows.md#upgrading-from-0150) to copy Plans, Work Records and memories.

## Starting RunWield

```bash
wld                         # start an interactive Session
wld "fix the parser bug"    # send one request; the Router decides how to handle it
wld agent                   # list Agents
wld agent engineer "…"      # send a request straight to one Agent, skipping the Router
```

## Signing in

```bash
wld login
```

Choose a subscription or API-key provider, then a default model. The command succeeds only when both are ready; if you
cancel, your existing credentials are kept. Inside a Session, `/login` does the same and switches the Session to the
model you chose. See [Providers and models](providers.md).

ACP clients that support terminal sign-in can open this same flow for you.

## Agents

| Agent           | Role                                                              |
| --------------- | ----------------------------------------------------------------- |
| Router          | Sorts new requests and hands them to the right Agent.             |
| Guide           | Answers questions about your code and RunWield.                   |
| Ideator         | Explores and sharpens ideas; can write PRDs.                      |
| Product Planner | Defines product behavior and hands it off for technical planning. |
| Operator        | Handles Git, releases, dependencies, and other maintenance.       |
| Planner         | Writes Plans for planned changes.                                 |
| Architect       | Designs large projects as Epics.                                  |
| Engineer        | Makes quick fixes.                                                |
| Tester          | Tests behavior and UI, and hunts for bugs.                        |

During Plan review, you can choose Plan Engineer or Frontend Engineer to carry out the Plan. Agents you add
in `.wld/agents/` or `~/.wld/agents/` also appear in `wld agent`.

Switch Agents with `/agent <name>`. To change an Agent's prompt, tools, or model, see [Customization](customization.md)
and [Settings](settings.md#agent-model-overrides).

Agents working on browser UI can open a real browser to check their work, using the bundled `agent-browser-use` Skill.

### Working across Git checkouts

- Run `wld agent planner` or `wld agent architect` to start a new planning Session. Use `/agent planner` or
  `/agent architect` to plan in the current conversation. Planning starts from committed files on the branch where
  you launched RunWield, including from a linked worktree. Your uncommitted work stays where you made it.
- Use `/agent engineer` to work in the checkout where you launched RunWield. RunWield does not switch its branch or
  start a Quick Fix. If you return to Router and it starts a Quick Fix, the fix and its checks also run there.
- Switch back to Planner or Architect to continue in the same eligible planning checkout. When a switch changes
  checkouts, RunWield tells you where the Agent will work and where your earlier edits stay.
- Use `/resume` or `wld --continue` to reopen a saved Session with its Agent and checkout, even if you open RunWield
  from another checkout of the Project. An unfinished Plan execution keeps its assigned checkout. If a required
  checkout is unavailable, RunWield names the Session and the path to restore.

## Slash commands

Type `/` for completion.

| Command          | Description                                                                   |
| ---------------- | ----------------------------------------------------------------------------- |
| `/login`         | Sign in to a provider.                                                        |
| `/logout`        | Remove stored credentials.                                                    |
| `/status`        | Show configured providers and available models.                               |
| `/model`         | Switch model.                                                                 |
| `/agent`         | Switch Agent.                                                                 |
| `/init`          | Initialize the current project.                                               |
| `/onboard`       | Start the [Tutorial](quickstart.md#try-the-tutorial).                         |
| `/load-plan`     | Continue a saved Plan.                                                        |
| `/resume`        | Resume a recent Session.                                                      |
| `/new`           | Start a new Session.                                                          |
| `/name`          | Set or show the Session name.                                                 |
| `/session`       | Show Session information and token totals.                                    |
| `/context`       | Show context-window usage.                                                    |
| `/sleep`         | Clean up memory and context.                                                  |
| `/compact`       | Compact the conversation.                                                     |
| `/theme`         | Pick a theme.                                                                 |
| `/reload`        | Reload settings, instructions, prompts, Skills, models, themes, and memories. |
| `/mcp`           | Show MCP server status. See [MCP](mcp.md).                                    |
| `/export`        | Export the complete Session to HTML or JSON.                                  |
| `/share`         | Share complete Session HTML and JSON as a secret Gist with a preview link.    |
| `/quit`, `/exit` | Exit.                                                                         |

Prompt templates and Skills also appear as slash commands. See [Customization](customization.md).

Not every command is available everywhere:

- **Workspace** hides `/theme`, `/quit`, `/exit`, and `/onboard`.
- **ACP clients** don't get `/copy`, `/theme`, `/quit`, `/exit`, `/new`, `/resume`, `/login`, or `/onboard`.

## CLI commands

```bash
wld help [command]               # help
wld version                      # version and platform
wld login                        # sign in and choose a default model
wld model <provider>/<model_id>  # switch model
wld agent [name] [request]       # list or use Agents
wld init                         # initialize project context
wld onboard                      # start the Tutorial
wld sleep                        # memory and context cleanup
wld plans …                      # list and manage Plans; see Plans and workflows
wld load-plan <name-or-path>     # continue a Plan
wld wr …                         # Work Records; see below
wld workspace serve              # start Workspace; see Workspace
wld acp                          # serve an ACP client over stdio
wld theme <name> | --list        # set or list themes
wld install <source>             # install a package (themes, prompt templates)
wld remove <source>              # remove a package
```

Plan commands are covered in [Plans and workflows](workflows.md#working-with-plans), and sharing commands in
[Self-hosted collaboration](collaboration.md). See [Reconnect an ACP client](sessions.md#reconnect-an-acp-client) for
saved history and live work.

## Files and shell commands

- Type `@` to search for a project file and attach it.
- `!command` runs a shell command and sends its output to the model.
- `!!command` runs a shell command without sending its output.

## Document links in Agent messages

In terminals that support hyperlinks, an Agent's mention of an existing Project-relative `.md` file is clickable.
Examples include `(docs/guide.md)`, `README.md`, an exact backticked path, and a labeled Markdown link. The visible text
stays the same. Click the link to open the read-only Workspace reader in your browser.

Each tab reads the current file. Reload after an edit to see the change. Close affects only that tab; other links stay
available while the TUI is open. Links are limited to the active Session's Project, including checks that block symlinks
to outside files. Replacing the Session revokes its old links. Exiting the TUI stops the local reader host.

User messages, tool output, code fences, images, external URLs, and non-Markdown paths do not gain these links. A
mention is navigation only: it does not register a Session Artifact. Terminals without hyperlink support keep the
original readable paths and do not show local reader URLs or tokens.

## Math and diagrams

Completed LaTeX math in messages renders as Unicode text in the terminal: inline `$…$` or `\(…\)`, and display `$$…$$`
or `\[…\]`. Formulas that are still streaming or that RunWield can't render stay as source text. Mermaid diagrams in a
closed code fence render as diagrams.

## Images

If your model can see images, paste them into the message. If it can't, set
[`visionFallback`](settings.md#visionfallback) so another model can describe them. To have Agents generate images, set
[`imageGeneration`](settings.md#imagegeneration).

## Work Records

RunWield saves Work Records in the personal Project store as Markdown summaries for future planning. Eligible completed
standalone Plans, Sequence children, and Epics get a record by default. One Epic record covers its children, including
repairs. An Epic child gets no separate automatic record, and backfill skips it. Existing child records stay available.

```bash
wld wr                         # list Work Records
wld wr list --all              # include older and maintenance records
wld wr search <query>          # search Work Records
wld wr read <recordId>         # open one in a read-only browser view
wld wr backfill                # create missing records for eligible completed Plans
wld wr retry <plan-name>       # record one named Plan, even an Epic child
```

If writing a Work Record fails, the Plan stays finished. Run `wld wr backfill` to try again. To stop automatic Work
Records, set [`workRecords.autoGenerateOnPlanCompletion`](settings.md#workrecordsautogenerateonplancompletion) to
`false`.

## Where RunWield keeps data

| Data                         | Location                                    |
| ---------------------------- | ------------------------------------------- |
| Global settings              | `~/.wld/settings.json`                      |
| Credentials                  | `~/.wld/auth.json`                          |
| Custom models                | `~/.wld/models.json`                        |
| Project identity             | `.wld/project.json`                         |
| New Sessions                 | `~/.wld/projects/<projectId>/sessions/`     |
| Global instructions          | `~/.wld/RUNWIELD.md` or `~/.wld/AGENTS.md`  |
| Your Agents and prompts      | `~/.wld/agents/`, `~/.wld/prompts/`         |
| Project settings             | `.wld/settings.json`                        |
| Project Agents and prompts   | `.wld/agents/`, `.wld/prompts/`             |
| Plans                        | `~/.wld/projects/<projectId>/plans/`        |
| Work Records                 | `~/.wld/projects/<projectId>/work-records/` |
| RunWield's own project state | `~/.wld/projects/<projectId>/`              |

Stop active RunWield sessions before backing up. Copy the complete `~/.wld/` tree from the owning account, preserving
permissions and file contents. Back up the repository and its Git metadata separately. To restore, close RunWield and
restore both backups to the owning account. Verify your Plans with `wld plans` and Work Records with `wld wr`.
For a managed SSH Project, back up the laptop’s personal store and the execution host’s Project runtime and checkout.
For manual SSH, back up the remote account. Optional Git delivery copies cover selected documents only.

The first time RunWield runs, it copies some Pi configuration files into `~/.wld/` if RunWield's copies don't exist yet.

## Home and system folders

Project commands and terminal startup warn before work in your home, a filesystem root, or an exact listed system
folder. Choose **Continue** or **Quit** (the default). Symlink aliases match; ordinary descendants such as
`~/projects/app` do not. Continue suppresses automatic Init, Tutorial, and empty-folder starter hints for that Session.
Explicit `wld init`, `/init`, `wld onboard`, and `/onboard` remain available with their own consent.

Without terminal input, use a leading invocation-only acknowledgement if the folder is intentional:

```sh
wld --allow-system-directory plans
```

This does not create a trusted-folder setting or a security sandbox. Help, version, global commands, Workspace services,
ACP, MCP, and remote connections are not gated by this local startup warning.
