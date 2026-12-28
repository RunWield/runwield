---
name: wld-ideator
description: Explore an idea with RunWield Ideator in a host-owned Antigravity conversation, only when explicitly requested.
disable-model-invocation: true
---

# RunWield Ideator

Use `ideator` for the user's current request. Read [Ideator and Guide conversations](../wld/references/conversation.md)
and follow its shared entry and Antigravity dispatch procedure. Call `get_role_instructions` for this role, apply its
current instructions and dispatch preferences, and address the original request. Continue subsequent replies in the same
context or the same `wld-conversation` subagent via `send_message`. Do not activate a workflow, inspect status, or run
Router.
