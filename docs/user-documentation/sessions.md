# Sessions

A Session is a saved conversation with RunWield. You can reopen the same conversation in the terminal, in
[Workspace](workspace.md), or through a compatible ACP client.

For the Session tree, forking, cloning, and compaction, see
[Pi Sessions](https://pi.dev/docs/latest/sessions) and [Pi Compaction](https://pi.dev/docs/latest/compaction).

## Starting and resuming

Run `wld` to start a Session. Inside it:

```text
/resume          # browse and resume recent Sessions
/new             # start a fresh Session
/name <name>     # name the current Session
/name            # show the current name
/session         # show Session information and token totals
/context         # show how much of the model's context window is in use
/compact         # compact the conversation to free context
/export          # export the complete Session to HTML
/export out.json # export raw entries from every segment to JSON
/share           # share HTML and JSON in one secret Gist with a preview link
```

RunWield saves Sessions under `~/.wld/sessions/`.

With `wld remote <target>`, conversation history stays on the laptop. Reconnect to the remote Project and use
`/resume` to continue it, or use `wld remote sessions` to read saved history offline.

A remote Git directory can be renamed after RunWield has retained its verified identity. Reconnecting from the same
laptop account to that Project on the same server finds the same conversation and uses the new directory. Older
Sessions without retained identity and non-Git Sessions still require their original remote path.

When you resume a large Session, RunWield can offer to compact it first. Set the threshold with
[`compactOnResumeThresholdPercent`](settings.md#runwield-custom-keys).

## Exporting and sharing

`/export` includes all saved planning, execution, and repair segments, plus Session details, artifacts, and Plan
Associations. With no path it writes a timestamped HTML file in the Session's project directory. Use `/export out.json`
for a versioned JSON document with each segment's raw entries. `.jsonl` export is retired; use `.json` instead.

HTML works offline and shows segment headings, Markdown messages, expandable tool calls, and collapsed thinking. Image
attachments appear as `[image]`; JSON keeps their raw data. Export does not change the Session. During a turn it includes
saved entries and leaves out unsaved live output. In-memory helper Agent transcripts and Background Task logs are not included; their
results are included when recorded in the parent Session.

`/share` requires the authenticated [GitHub CLI](https://cli.github.com/). It uploads `runwield-session.html` and
`runwield-session.json` to one secret Gist and prints the Gist URL and a `gistpreview.github.io` HTML preview link.
**Anyone with the secret Gist link can read both files, including thinking and full tool output.** Check the content
before sharing. The preview uses an external service; the Gist link remains available if that service is down.

## Session names

A new Session's terminal title is `wld - <folder>`. Once the Router has sorted your first request, it names the Session,
and the title becomes `wld - <name>`. A name you set with `/name` always wins; the Router never replaces it.

## Which Agent answers

Every new Session starts with the Router. After it hands your request to an Agent, that Agent keeps answering your
follow-up messages. Use `/agent <name>` to switch Agents, `/agent router` to route your next message again, or `/new` to
start over. See [How requests are routed](workflows.md#how-requests-are-routed).

## Continue from another screen

Use `/resume` in the terminal or reopen the saved Session in Workspace to read changes saved elsewhere. An already-open
view does not update automatically from another agent's saves.

In Workspace, send from saved history to start an independent agent on the same Session. To follow, steer, or answer
an agent that is already working, choose **Connect to running agent** and select that agent. See
[Try moving between screens](workspace.md#try-moving-between-screens).

Independent agents can work at the same time. RunWield warns when it already knows another agent is busy, but does
not wait for it. Agents do not share live context. Their file changes can conflict, and competing saves can overwrite
history or metadata. RunWield does not merge concurrent changes.

## Reconnect an ACP client

Configure a compatible Agent Client Protocol (ACP) client to start `wld acp` or `wld --mode acp`. In a client with
Session discovery, select saved history to open a separate agent, or select a live entry to connect to the agent
already working. Saved-history load replays the conversation; resume can open it without replay. Live attachment shows
current activity and any pending question, then streams new updates. It does not replay missed live output.

Closing the connection leaves work running **if the client leaves the RunWield process alive**. A client that kills
that process ends the work. A live entry may also disappear when the work finishes. If the agent is no longer available,
open saved history and decide what to do next. RunWield does not restart the old request. Use Stop or the client's explicit
close action to stop the selected agent. Archive hides saved history from ordinary lists without stopping agents.

## Background tasks

Agents can run a test suite, a shell watcher, or a read-only helper Agent in the background. The Agent can do other
work or end its turn normally. A finished task can send a result during the current turn or start a later turn without
another user message. Long output goes to a log file listed in the result.

Use a watcher if a command can report when a check finishes. Start it once with `background_task(action: "start", command: …)`.
If time is the trigger, use `background_task(action: "timer", seconds: 60)` for a single wake after 60 seconds. Add
`repeat: true` for periodic wakes when there is no completion signal. A timer does not run a command. A recurring timer
holds at most one undelivered wake, even if several intervals pass. A wake tells the Agent when to check, not the outcome.

- A Session can run up to five background tasks at once. Use `status` or `cancel` with the `task_id`. Running status
  does not consume a pending wake. Cancellation removes a pending wake but does not undo work already done.
- Closing a browser tab or ending an Agent turn leaves tasks running. Closing input to the owning `wld acp` process
  cancels recurring timers and discards their undelivered wakes. One-shot timers and other finite work can still finish.
- Stop or explicit RunWield shutdown cancels tasks. Tasks do not survive exit of the RunWield process that owns them.
- When an Agent calls `task_completed` while tasks are running, RunWield warns it first. If the Agent calls again,
  RunWield cancels the remaining tasks and suppresses pending results. A cancelled test is not a passing test.
