---
status: accepted
---

# Segment Session Transcripts at the Execution Handoff

## Context

Planner conversation and tool history consume context and can expose exploratory
or superseded reasoning to the Engineer. Reusing one Pi `SessionManager` across
the planning-to-execution Agent switch therefore puts execution at a
disadvantage. Filtering one shared JSONL would be difficult to prove complete,
while creating a separate user-facing Session would break continuous scrollback
and Plan workflow ownership.

## Decision

A stable RunWield **Session** may own multiple ordered Pi session JSONL files,
each represented in the product as a **Session Transcript Segment**. The UI
projects all segments as one continuous Session Transcript, but the active root
Agent receives model context only from the current segment.

For **Approve & Run**, RunWield activates a fresh persisted execution segment
transactionally after the Readiness Gate and execution preparation succeed,
immediately before the Engineer's first turn. The segment starts from the
approved Plan, approval annotations and images, and current execution state; it
does not copy or summarize planning messages. **Approve for Later** does not
create an execution segment.

The initial execution segment remains current through implementation and
Workflow Validation until a defined successor context boundary is activated.
Isolated Reviewer sessions do not replace it. If AI review is interrupted in a
live Session, Reviewer keeps the foreground and resumes on the next user message
without changing the current transcript segment. A pending interactive Plan
repair starts in one fresh, saved successor segment for its repair generation.
AI-review repairs keep `semantic_repair` segments. Failed checks, pending Code
Review changes, and publication conflicts use `validation_repair` segments.
Validation Repair Engineer receives the repair packet without predecessor model
history. The Agent uses the execution checkout for code repairs and the saved
staging checkout for a publication conflict.

When the repair stops for input, Validation Repair Engineer stays in the
foreground. Ordinary replies continue the saved conversation. Reopening the
same Session restores that conversation when the Plan, execution attempt,
repair generation, and checkout still match. Reopening does not dispatch the
packet again. The Plan execution Agent remains the owner. The supervisor
checks the accepted completion against the Plan checkpoint before advancing
validation and releasing the repair Agent.

The stable Session ID owns an ordered set of segment IDs and paths. Each
execution selects its own writable segment as described in
[ADR-014](014-file-authoritative-session-bundles.md). Plan Lifecycle and
worktree records own workflow facts. A transcript does not grant a Plan writer.

## Consequences

Resume, Workspace/TUI projection, context reporting, cross-process generation
tracking, image rehydration, and transcript search must treat the Session
Transcript as an ordered aggregate without injecting earlier segments into
current model context. RunWield saves the handoff before it selects the successor.
An interrupted first dispatch resumes from that saved handoff.

One visible Session keeps earlier history and gives each implementation and
repair its own context. Reviewer sessions remain separate and read-only.
Reply-only Code Review conversation does not create a repair segment. Interactive
repair segments keep their edits and conversation through interruption and process
loss. Older memory-only repairs can recover from the checkpoint without the lost
conversation. External host repair requests keep their host-owned conversation.
