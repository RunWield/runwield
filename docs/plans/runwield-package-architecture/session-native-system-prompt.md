# Native Session system prompts

Agents loads the effective Agent definition, including the prompt template, overrides, and declared tool names.
Tools owns RunWield's registered descriptions and schemas. Pi supplies its built-in tool definitions.
Session Runtime binds these inputs to the execution checkout and native Session before calling the model.

| Entry                                                 | Contract                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@runwield/session-runtime/host/native-system-prompt` | `resolveEffectiveSessionToolNames(agentTools, toolNames, customToolNames)` uses the Agents selection policy, maps `multi_replace_file_content` to `multi_file_edit`, and deduplicates in selection order. `assembleNativeSystemPrompt(options)` populates the prompt and returns its text, resident context attribution, and selected tool metadata. |
| `@runwield/session-runtime/native-commands`           | Resolves the instruction files and model-visible Skill descriptions with the same checkout, settings, and personal resource rules used by native command discovery.                                                                                                                                                                                  |
| `@runwield/project-runtime/memory-collection`         | Uses the existing stable Project identity as the default Mnemoteca collection. Background reads inspect committed identity. Explicit Memory operations retain their existing admission and binding rules.                                                                                                                                            |
| `@runwield/session-runtime/remote/memory`             | Uses the existing authenticated laptop Memory client and connection. The managed SSH host configures it once. Prompt reads and explicit Memory operations use that same client.                                                                                                                                                                      |

The assembly input includes the resolved Agent definition, effective tool names, registered tool definitions, and
execution checkout. It accepts optional Runtime Project State and Session naming inputs. The terminal, ACP, and
Workspace native hosts reach this adapter through their root and isolated Pi builds or Claude CLI builds. The
bounded remote model bootstrap uses the same adapter with Core Memories omitted. Application Session builders select tools, use the
[native capability adapters](session-native-capabilities.md) for Memory, Cymbal, and Ketch, and start providers. The future Pi Durable worker can compose Agents and
Tools separately. Session Runtime exposes this adapter through a dedicated native-host export. Package boundary
checks exclude it from the Workspace browser graph.

The adapter populates the existing template markers in order and appends the timezone. Global and Project
instructions, Git state, Core Memories, the Skill catalog, and the bundled definitions path are resolved only when
the template requests them. Project State joins the Session's supplied text and the execution checkout's Git
branch and status. The naming reminder uses the first usable explicit, root, or current Session name and requires
`set_session_name`. The image section requires `see_image`. The [native command catalog](session-native-commands.md)
preserves instruction precedence, Skill visibility, and verified personal paths.

Tool lines and attribution follow the selected names. Registered custom tools take precedence over extension tools
and Pi defaults. The adapter returns selected metadata for native recording and estimates the context for each
tool from its description, prompt snippet, guidelines, and schema. Schema serialization omits functions and replaces
cycles and repeated object references with `[Circular]`. Attribution carries names, source paths, and token counts.
Instruction text, Skill content, Memory content, and tool schemas stay out of the display projection. The prompt
and attribution are assembled for each build. This interface adds no storage or repair steps.

Local prompt assembly reads Core Memories with Mnemoteca only for an existing Project identity, so a linked
worktree reads the same collection as its registered checkout. Managed SSH reads through the laptop's authenticated
`list-core` request. An unavailable or failed Memory read yields an empty section. Bounded remote model checks skip
the Memory read. Memory data remains with the existing Mnemoteca owner.

[Native adapter](../../../packages/session-runtime/native-system-prompt.ts) ·
[Prompt and attribution tests](../../../test-support/integration/session/session-prompt.test.ts) ·
[Claude CLI tests](../../../test-support/integration/session/backends/claude-cli/claude-cli-backend.test.ts) ·
[Bounded remote model tests](../../../apps/cli/cmd/remote/bounded-model-session.test.ts) ·
[Managed SSH Memory tests](../../../apps/cli/cmd/remote/remote-memory.test.ts)
