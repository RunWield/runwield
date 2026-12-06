# Native Session capabilities

Tools owns the public names, descriptions, parameter schemas, and pure input and result logic for Memory, Cymbal,
and Ketch. Session Runtime binds those definitions to the helper processes and the existing personal Memory client.
Native Pi and Claude CLI Session builders use these bindings for root and isolated Agent invocations. The
[system prompt adapter](session-native-system-prompt.md) reads Core Memories separately for prompt assembly.

## Native tool registration

`@runwield/session-runtime/host/native-capability-tools` supplies Pi's `ExtensionFactory` and `ToolDefinition` contracts.
The application selects the tools its effective Agent can use and retains precedence for supplied custom tools.

| Operation                                 | Inputs and result                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createPiCapabilityExtensions()`          | Returns Pi extension factories in registration order. Memory registers first, Cymbal second, and Ketch third. Each registration initializes the working directory from the process and updates it from each `session_start` context. Tool calls use the current Session checkout and Pi's process executor. |
| `createClaudeCliCapabilityTools(options)` | Returns the definitions in the order below. `ClaudeCliCapabilityOptions.cwd` is the Session checkout for the binding. The native helper executor runs arguments directly, captures both output streams, and propagates cancellation to the process.                                                         |

The Pi Cymbal extension adds optional guidance to `bash` and `grep` results. It also signals each failed Cymbal call
once through Pi's result hook and resets its tracking on `session_start`. Claude receives the error flag through its
tool result. The Claude adapter's private allowlist fixes the names and order at the bridge boundary.

| Tool               | Behavior                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory`           | Recalls Project and global Memory together, stores a scoped entry with an optional core tag, or deletes by document ID after checking both scopes. |
| `code_search`      | Searches the checkout with Cymbal and supports literal text search.                                                                                |
| `code_structure`   | Reads the checkout's code structure.                                                                                                               |
| `code_impls`       | Finds implementations of a symbol.                                                                                                                 |
| `code_importers`   | Finds references that import a file or module target.                                                                                              |
| `code_show`        | Reads the source identified by a target.                                                                                                           |
| `code_outline`     | Reads a file's symbol outline.                                                                                                                     |
| `code_batch`       | Reads multiple source targets and outlines, preserving the requested result order and per-item failures.                                           |
| `code_refs`        | Finds references to a symbol.                                                                                                                      |
| `code_impact`      | Reports the impact of changing a symbol.                                                                                                           |
| `code_trace`       | Traces a symbol's callers and callees.                                                                                                             |
| `code_investigate` | Summarizes information about a symbol for investigation.                                                                                           |
| `web_search`       | Searches the web with Ketch and can include bounded content from results.                                                                          |
| `web_fetch`        | Fetches a URL through Ketch and returns bounded text.                                                                                              |
| `web_code_search`  | Searches public code with Ketch and supports backend, language, and regex options.                                                                 |
| `web_docs_search`  | Searches library documentation through Ketch and supports a library and token budget.                                                              |

Cymbal runs in the selected checkout with federation disabled. Ketch keeps its existing backend defaults, error
formatting, and result limits. The helpers own their files and runtime configuration.

## Direct Memory operations

`@runwield/session-runtime/host/memory` exposes the Memory engine to native callers such as the personal SSH host.
Both operations return the existing `MemoryResult` from `@runwield/session-runtime/remote/memory`, with text content,
action details, and an optional call message. `MemoryParams` comes from `@runwield/tools`.

| Operation                                          | Inputs and result                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `openNativeMemory(options)`                        | Returns a `NativeMemory` binding. Project Runtime's `MemoryCollectionContext` supplies a checkout `cwd` and an optional `boundCollection`.                                                                                                                                                                                                                                                                   |
| `NativeMemory.execute(params, signal?)`            | Runs the same recall, store, or delete operation as the Agent tool. The binding shares pending collection initialization between calls. Managed SSH sends the operation through the configured laptop Memory client.                                                                                                                                                                                         |
| `executeLaptopMemory(options, operation, signal?)` | Runs a laptop request after the host verifies the binding. `LaptopMemoryOptions` requires `boundCollection`. `LaptopMemoryOperation` accepts any `MemoryParams` action or `list-core`. A core read lists the bound collection and reports empty text for the helper's empty or error-prefixed stdout. A failed core read or missing helper rejects so the host can return its existing unavailable response. |

Local tool calls use the stable Project ID resolved by `@runwield/project-runtime/memory-collection`. A deliberate
operation may admit a checkout. Explicit bindings retain their collection. Memory recall reports Project results
before global results. Delete checks both collections so an ambiguous or out-of-scope ID cannot be deleted.
Mnemoteca owns the stored documents.

The personal SSH host owns authenticated admission, verification of the collection, and connection-scoped receipt
retention. It serves each request ID once, returns the saved receipt on retry, and cancels pending operations when the
connection closes. The remote client keeps the same authenticated endpoint and request, receipt, and retry formats.

Package lint rejects imports of private helper implementations and retired root paths. The native tool and direct
Memory entries stay out of the Workspace browser and managed SSH save worker graphs.

[Tool host entry](../../../packages/session-runtime/native-capability-tools.ts) ·
[Memory host entry](../../../packages/session-runtime/native-memory.ts) ·
[Tools registry](../../../packages/tools/registry.ts) ·
[Project Memory collection](../../../packages/project-runtime/memory-collection.ts) ·
[Laptop Memory host](../../../apps/cli/cmd/remote/memory-service.ts) ·
[Core Memory requirements](../../prd/runwield-core-prd.md#project-context-and-initialization)

[Pi Memory tests](../../../packages/session-runtime/native-capabilities/mnemoteca/index.test.ts) ·
[Pi Cymbal tests](../../../packages/session-runtime/native-capabilities/cymbal/index.test.ts) ·
[Claude CLI capability tests](../../../test-support/integration/session/backends/claude-cli/capability-tools.test.ts) ·
[Managed SSH Memory tests](../../../apps/cli/cmd/remote/remote-memory.test.ts) ·
[Package boundary tests](../../../scripts/check-package-boundaries.test.ts)
