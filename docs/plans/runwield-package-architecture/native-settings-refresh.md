# Native settings reads and refresh

`@runwield/pi-ai/settings` owns native settings storage, resolved custom reads, and cached mascot visibility.
Personal settings come from `~/.wld/settings.json` or the authenticated laptop snapshot in managed SSH.
Project settings come from `.wld/settings.json` in the primary Git checkout for a linked worktree.
Exact-checkout helpers use the supplied checkout's own settings file. Distinct Projects keep their own overrides.

| Operation | Contract |
| --- | --- |
| `getCustomSetting` | Read a single scope from the current local settings or, for personal settings in managed SSH, the verified laptop snapshot. Strict mode reports unreadable or malformed settings. |
| `getMergedCustomSetting` | Read both scopes with the default tolerant JSONC handling. Project values take precedence over personal values. When both values are records, merge their top-level fields. A managed SSH mount failure still surfaces as an error. |
| `isMascotEnabled(projectRoot)` | Resolve the merged `mascot` value. Only literal `false` disables it. Cache the boolean by Project checkout and personal settings location so terminal renders reuse it without filesystem access. |
| `refreshNativeSettings()` | Invalidate cached native reads across every Project. The next read resolves its source and scope again. |
| `setCustomSetting`, `updateCustomSetting`, and exact-checkout mutations | Invalidate cached reads before the write attempt. Scoped asynchronous writes invalidate again after success, including any Pi manager reload, so a render during the write cannot keep an older value. Exact-checkout and laptop-service writes stay synchronous and invalidate before trying to acquire the file lock. |
| `__resetSettingsForTests()` | Reset native cached reads and the existing Pi manager, storage, and checkout resolution state. |

Session Runtime reloads the Pi manager and refreshes native reads after it successfully updates either an active Agent
or the pending Agent in a deferred Session. It refreshes before notifying clients of the new command catalog. The
terminal `/reload` uses that Runtime operation. Workspace refreshes before reporting visibility in Session options,
so an options request can also make edits visible to other open Projects in the process. Workspace recording consent
retains its pre-attempt refresh because recording can fail before it reaches the settings writer.

A warm mascot read can keep rendering if its personal mount goes offline. A fresh read after refresh uses the verified
mount or its acknowledged settings receipt and reports an unavailable mount through the existing settings error.
Changing to a different personal settings location starts with a fresh read. Ordinary custom settings reads and held
Pi manager reads continue to use their own live storage rules.

[Settings owner](../../../packages/pi-ai/settings.ts) · [Runtime reload](../../../packages/session-runtime/runtime/agent-settings.ts) ·
[Workspace Session options](../../../src/ui/workspace/server/session-continuation.ts) · [Core mascot setting](../../prd/runwield-core-prd.md#agent-mascots)
