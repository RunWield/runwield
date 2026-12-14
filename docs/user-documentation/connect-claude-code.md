# RunWield Connect for Claude Code

RunWield Connect brings Ideator and Guide conversations, Plan review, isolated implementation, validation, and delivery
into Claude Code. Claude owns this conversation and every model call. RunWield Core owns the Plan, workflow gates, recovery, and delivery evidence.
RunWield Workspace is the separate browser product for RunWield Sessions and collaboration.

This is a **FEATURE Preview**, not stable Claude Code support. The separate [Codex adapter](connect-codex.md) is
available for qualification and does not inherit Claude's tested scope. Other hosts reject with `unsupported_host`
before workflow changes. Current source also adds Ideator and Guide; other Routing Intents remain outside this Preview.

## Tested scope

Core's [Compatibility Matrix](../../packages/connect/compatibility.ts) lists these tested versions:

| Claude Code | Adapter contract | Live acceptance source                                                                                     |
| ----------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| 2.1.303     | 1                | [16-step acceptance result](../../test-support/connect/claude/acceptance/results/claude-code-2.1.303.json) |

The result identifies the tested Core commit, source digest, plugin version, and limits. It covers installation, Plan
and code review chat, repair, interruption recovery, publication, Work Records, disable/uninstall/reinstall, and
privacy checks. It records a dirty source snapshot and bypassed permissions **only in its throwaway repository**.
It is not evidence for every later source change or for a released binary.

Claude `2.x` shares policy coverage, subject to the `2.1.303` minimum. Minor and patch updates need no individual
acceptance entry; a new major requires qualification. Prerelease and build suffixes retain their numeric family, while
a prerelease below the minimum still rejects. Coverage does not claim an exact-version run. Unqualified or unreported
versions continue quietly, with internal assessments retained. Pre-1.0 hosts use a minor qualification boundary.

Claude Code `2.1.322` completed live source-plugin conversations for both roles and entry paths, including follow-up
replies, requested Markdown/PRD writes, an honest image-tool limit, and preservation of older open delivery work.
See [Conversation acceptance](../prd/runwield-connect-prd.md#conversation-acceptance) for the exact scope and remaining
checks. These disposable-project checks used bypassed permissions and do not extend the saved `2.1.303` run or qualify
normal permission prompts. Use updated Core and the source plugin together for this unpublished behavior; older
distributed packages may not include it.

### Permissions

Use Claude Code's normal permission settings for your work. Claude may ask for permission to run tools or access an
execution directory. Review those requests in Claude Code. Connect does not install permission restrictions or hooks.
Worker role boundaries are instructions, not a sandbox.

The saved acceptance run used bypassed permissions. It does not establish which permission prompts appear in a
complete default-permissions walkthrough. Do not use its launch settings to disable permissions in your own project.

## Install

You need:

- RunWield Core (`wld`) on `PATH`, with the Connect operations in this source version.
- Claude Code with its own model access and authentication.
- `HOME` set to your home directory. Attached records live there; without it, operations return `home_unavailable`
  and ask you to set `HOME`. Core does not put these records in your repository.
- Git for isolated execution and publication, and a browser for Plan and code review.

Core needs **no model credentials, model preset, or RunWield account** for Connect. The model setup in the
[Quickstart](quickstart.md) is for Core-owned Sessions, not this workflow.

Install Core with the [Quickstart](quickstart.md#install), Homebrew, or winget. The stable plugin is distributed
through [RunWield/plugins](https://github.com/RunWield/plugins). The marketplace is **RunWield**, with install identity
`runwield`; the plugin is `wld`.

```text
/plugin marketplace add RunWield/plugins
/plugin install wld@runwield
```

Restart Claude Code if it requests a restart to load the plugin. Claude uses `/wld:request` to start work;
`$wld:run` is Codex syntax.

For source development, add `/absolute/path/to/runwield` as the marketplace and install `runwield@runwield`.
That upstream package retains `/runwield:` commands; the distribution exporter supplies the public `/wld:` namespace.
Use a compatible Core build from the same checkout when testing unpublished behavior.

If migrating from `connect@runwield`, uninstall it, update the marketplace, and install `wld@runwield`.
If the marketplace still points to `RunWield/runwield`, remove the old plugin and marketplace before adding
`RunWield/plugins`. See the [migration guide](https://github.com/RunWield/plugins#migrate-from-an-older-plugin-name).

Start Claude Code from your project root with a timeout long enough for local checks:

```bash
MCP_TOOL_TIMEOUT=600000 claude
```

The value is milliseconds. Increase it if your validation command needs more than ten minutes. Core sends progress
notifications during active checks. It does not ask Claude to run a second copy of the full command.

### What loads before activation

Claude starts the plugin's `wld attached mcp` process and lists its tools when the plugin loads. That process and tool
list are present even before a RunWield request. Loading the plugin alone does not inspect your prompt or repository,
inject role instructions, restrict tools, or create workflow state. Ordinary Claude use stays ordinary.

### Skills during a workflow or role conversation

Claude roles receive the effective RunWield Skill catalog with names, descriptions, and exact read paths. Project
Skills in `.wld/skills/<name>/SKILL.md` override bundled Skills of the same name on the next role-instructions fetch.
Home and enabled external Skills follow Core's normal catalog rules. Skills marked `disable-model-invocation: true`
are not listed. The independent reviewer receives no Skill catalog.

These references are supplied at run time. Connect does not bundle Skill files or replace the separate
`runwield-skills` plugin.

## Explore an idea or ask Guide

The source plugin provides dedicated commands that skip Router and create no delivery workflow:

```text
/runwield:ideator Help me explore a simpler onboarding experience.
/runwield:guide Explain how this project's validation works.
```

The distributed namespace remains `/wld:`; use the matching command only in a package that includes these additions.
You can also use `/runwield:request` (distributed `/wld:request`) for an idea or question. Router maps `IDEATION` to
Ideator and `INQUIRY` to Guide, then closes only the routing record. Claude fetches the selected role's current
instructions and addresses your original request. An “instructions loaded” message alone is not the answer.

Continue your replies in the same Claude conversation. Use Claude's own history or resume to restore the discussion.
Core stores no role conversation, starts no Session, and needs no completion report. Connect's delivery-resume commands
do not restore these discussions; a newer question does not displace older open delivery work.

- **Ideator** interviews, researches, and tests assumptions. Ask it to synthesize a PRD when ready. It reports the saved
  path without claiming Core artifact registration. Saving a PRD does not start planning.
- **Guide** answers from project evidence with citations. It creates or updates an ordinary Markdown explanation only
  when asked; it does not edit source, settings, Plans, PRDs, ADRs, domain glossaries, or other workflow artifacts.
  Guide is read-mostly, not a tool sandbox, and is not [Guided Review](../domain-language.md).
- Both roles use available Claude-native tools and current layered definitions, shared practices, and Skills. Memory
  or image work requires an already available capability that performs the requested function. No new tool bridge is
  added; unavailable capabilities must be disclosed, not reported as successful writes or image creation.

Only an explicit request to plan starts a fresh normal `/runwield:request` with the agreed task and relevant artifact
paths, not your transcript. Router, Core's `start_planning`, Plan review, and execution gates remain in place. Neither
role automatically starts implementation, commits, or publication. Core-only `/agent` and `artifact_written` directions,
including those in loaded document formats, are replaced by this conversation flow and actual Connect entrypoints.
If a role tool or contract is missing, update Core and the plugin to compatible versions and retry; do not substitute
an implementation workflow.

## Start one FEATURE request

In Claude Code:

```text
/wld:request Add an export button for the current report.
```

This activates RunWield for that request, not the whole conversation. Core checks the adapter contract and Claude
version first. The host performs Triage and planning with current Core instructions. A project does not need an
existing `.wld` directory or `AGENTS.md`. `/wld:init` is not provided.

1. Review the Plan in the browser. Ask questions in review chat, request a change in chat, or send structured Feedback.
2. A changed Plan opens a new review round on the same page. Approve the exact Plan before implementation starts.
   **Approve & Run** continues immediately. **Approve for Later** leaves it Ready For Work and starts nothing; use
   `/wld:implement` when you want to start it.
3. Core prepares the execution checkout. Claude discloses its directory and branch and starts a fresh worker there.
   Non-Git execution needs explicit consent; it edits current files without Git isolation or publication.
4. Core runs the configured validation command. Fresh Claude workers review the diff and repair findings. Core checks
   inspection coverage and candidate freshness; the coordinating conversation cannot waive those checks.
5. If a validation command is missing, Claude shows Core's exact question. If your request or approved Plan supplies
   the command, it shows that source and the answer. Otherwise, it asks you. It must not guess a command silently.
6. Review the code when Core requests it. **Send Annotations** sends structured Feedback. Feedback starts repair and
   validation, then opens the changed diff for a new decision. Use chat to discuss annotations or request changes;
   chat alone cannot approve or reject a Plan or diff.
7. Core confirms delivery and reports the Work Record outcome. Implementation completion alone is not Verified.
   If publication has a repairable conflict, Core asks a fresh Claude worker to resolve and stage files in the
   publication directory. Core then completes publication without repeating passed checks or recording.

Core owns publication. Do not ask a worker to create another worktree, commit, merge, or push around Core's gates.
The recorded landing follows the project's [Plan delivery settings](settings.md#plan-delivery); an onward PR or merge
can remain the owner's responsibility. Claude suggests manual checks in the conversation rather than saving a Manual
QA checklist. Work Record supersession proposals use `wld wr supersede` separately.

## Review chat and waiting

Use the chat on the Plan review or code review page for questions and change requests. The active Claude turn reads
pending chat through Core, replies to the exact queued turn, and handles requests in order. Change requests do not
reuse an earlier approval.

Status responses are compact. A bounded wait returns when the workflow changes or after at most 30 seconds; the active
turn can wait again. Instructions and chat are fetched explicitly. Prompts and reports have bounded UTF-8 reads; diff
reads also record inspection coverage. Large artifacts are not repeated in every status response.

A browser decision is durable even if Claude stops waiting. If its turn has ended, resume with the command below;
Connect does not push a new model turn into an idle Claude session. Closing the page is not approval or abandonment.

## Resume after interruption

Use these commands in the same project, including from a new Claude Code conversation:

| Command            | Purpose                                                                 |
| ------------------ | ----------------------------------------------------------------------- |
| `/wld:plan-review` | Restore pending Triage, planning, or Plan review and its saved outcome. |
| `/wld:implement`   | Start a saved ready Plan or restore its implementation handoff.         |
| `/wld:validate`    | Continue or restore validation, code review, recording, and delivery.   |

Do not start another `/wld:request` to resume the same work. Core loads its saved action and revision. A review
page hosted by the old Claude process stops when that process closes; the resume command hosts the pending review
again. Closing Claude also stops running Core checks. `/wld:validate` runs interrupted checks again without
recording a failure for the stopped run. Work already accepted by Core remains recorded. A stale action, changed diff,
or process interruption cannot supply a new approval or duplicate an accepted outcome.

These commands also continue a Codex-started workflow in the same local repository. Before continuing, Claude shows
the saved Plan name and current step, including the originating host when it changes. If no Plan exists yet, it shows
the request summary. The same saved work and execution directory continue without importing Codex conversation
history. To switch from Claude to Codex, use the [RunWield skill](connect-codex.md#resume-or-switch-hosts).

## Update and version messages

Update the marketplace and plugin from Claude Code:

```text
/plugin marketplace update runwield
/plugin update wld@runwield
```

Update Core with the installer or package manager you used. For example, rerun the Quickstart installer, or use
`brew upgrade gandazgul/tap/wld` or `winget upgrade --id Gandazgul.RunWield --exact`. Use `claude update` for Claude Code.

Core checks current host evidence on worker instructions, artifact and chat reads, and lifecycle operations, not just
activation. A rejected host gets no new worker instructions. Status preserves blocking compatibility diagnostics and stays
available for recovery, but does not continue validation for a rejected host:

- **Compatible:** the host release family and adapter contract are covered by policy; continue quietly.
- **Unqualified family:** continue quietly; expanding coverage requires qualification.
- **Version not reported:** continue quietly; the version floor cannot be checked.
- **Older than the tested floor:** update Claude Code before continuing.
- **Incompatible adapter:** follow Core's exact plugin or Core update guidance. The rejected operation changes no
  workflow, Plan, or execution checkout. Status remains available for recovery.

## Disable or uninstall

In Claude Code:

```text
/plugin disable wld@runwield
/plugin uninstall wld@runwield
```

Use either command as needed. This removes access to the plugin; it does not delete Plans, Work Records, pending
reviews, execution checkouts, or Core's recovery evidence. Ordinary Claude use works without RunWield activation.
Reinstall the plugin, then use a resume command to continue saved work. Disable or uninstall is not abandonment.

## Local artifacts and privacy

Core keeps:

- Canonical Plans and Work Records in the owner’s `~/.wld/projects/<projectId>/` store. Use `read_plan`, `work_record_search` and `work_record_read` even when Git delivery copies are disabled.
- A per-request Attached Workflow Record under `~/.wld/attached/`, keyed by the primary checkout.
- Core-owned execution, validation, review, and publication evidence needed for recovery.

Direct Ideator/Guide instruction reads create no record or repository setup. Routed conversations leave only their
closed routing record and explicit routing evidence; receipts save no role prompts, dispatch settings, or later dialogue.

The record references the Plan rather than replacing its lifecycle. Current role instructions are loaded from project,
home, and bundled definitions when requested; they are not stored as a transcript. Review chat is temporary workflow
context, not a permanent conversation archive.

Core does not import or save the Claude conversation. Claude Code controls its own history and model credentials.
Do not paste a transcript into a Plan, worker report, or Work Record. Core stores explicit workflow outcomes, not a
copy of your host conversation.

## Connect, Core's Claude backend, and ACP

- **Connect:** Claude Code owns the conversation and every worker/model call. Core governs durable workflow truth.
- **Core's Claude CLI execution backend:** RunWield owns the Session and dispatches work through Claude CLI. This is
  not Connect. See [Providers and models](providers.md).
- **ACP:** an external client connects to a RunWield-owned Session. Core still runs the Agent turns. See
  [Using RunWield](usage.md).

This Preview covers one FEATURE journey in Claude Code. Its acceptance evidence does not qualify Codex or any other
External Agent Host. The separate source-role observations above do not establish stable support or complete installed
role journeys. Other Routing Intents, `/wld:init`, hooks, and enforced host role restrictions remain outside this scope.
