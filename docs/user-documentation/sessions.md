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

Agents can run long commands, such as a test suite, in the background and keep working while they run. They can also ask
a read-only helper Agent to investigate something in the background.

- Up to five background tasks can run at once in a Session.
- The Agent gets each result when it finishes, during its current turn or a later one. Long output is saved to a log
  file that the result points to.
- Closing a browser tab, disconnecting an ACP client, or finishing a turn does not stop background tasks while the
  execution process remains alive. Stop or explicit RunWield shutdown cancels them.
- Background tasks belong to the RunWield process that started them. If that process exits, they can't be resumed.
- When an Agent tries to finish while tasks are still running, RunWield warns it first. If it finishes anyway, the
  remaining tasks are cancelled. A cancelled test run is not a passing test run.
