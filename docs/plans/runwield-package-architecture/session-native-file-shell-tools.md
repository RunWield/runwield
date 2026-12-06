# Native Pi file and Bash tools

Session Runtime owns the executable bindings at `@runwield/session-runtime/host/native-file-shell-tools`. Each factory
takes the Agent's working directory and returns a typed Pi `ToolDefinition`. The native Pi host selects the tools and
supplies these definitions during Session setup. Tool definitions, argument preparation, and Markdown path validation
shared with other hosts live in `@runwield/tools`.

| Factory                                                                  | Tool and behavior                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createRunWieldReadToolDefinition(cwd)`                                  | `read` returns Pi's file output. Binary and control-byte text is hidden in the terminal while the model still receives the result. Images use Pi's renderer and may include `RunWieldReadDetails.runwieldDisplayImages`.                                                   |
| `createRunWieldGrepToolDefinition(cwd)`                                  | `grep` accepts a single path, an array, shell-style path text, or path globs. It preserves Pi's output for single-target searches and applies path prefixes and a shared match limit to multi-target searches. `RunWieldGrepParams` includes the compatible `paths` alias. |
| `createSingleEditToolDefinition(cwd)`                                    | `edit` takes one exact replacement and delegates to Pi. The argument preparer accepts the existing single-entry legacy edit shape. Pi's edit errors propagate as-is.                                                                                                       |
| `createEditDocsToolDefinition(cwd)`                                      | `edit_docs` uses the single-replacement interface and requires a Markdown `.md` target.                                                                                                                                                                                    |
| `createWriteDocsToolDefinition(cwd)`                                     | `write_docs` uses Pi's write implementation and requires a Markdown `.md` target.                                                                                                                                                                                          |
| `createRunWieldBashToolDefinition(cwd, allowedCommands?, shellOptions?)` | `bash` delegates command execution and results to Pi after checking the effective allowlist.                                                                                                                                                                               |

The documentation tools keep Pi's path resolution and the existing typed validation result with text, `details: null`,
and `isError: true` for rejected paths. Markdown extensions are case insensitive. Root and isolated native Pi Sessions
use the same factories. Read and grep replace the built-ins unless the host has already supplied definitions. Docs
tools and Bash are added when requested, subject to existing custom-tool precedence. The app supplies the single-edit
fallback during setup unless `includeEditFallback` is false. Claude CLI has its own host binding.

## Bash options and shared policy

- Omitting `allowedCommands` permits unrestricted Bash, and `[]` denies all shell starts through this binding. The
  host intersects the Agent's settings with any inherited restrictions before creating the tool.
- Optional `BashShellOptions.shellPath` and `BashShellOptions.commandPrefix` come from Pi's Session settings.
  Pi owns subprocess execution and keeps the existing working directory, environment, cancellation, and output
  handling. An explicit shell path takes precedence. With no configured path on Windows, the binding looks for Git
  Bash before deferring to Pi's default.
- `@runwield/parsing/bash-command-policy` supplies `BashAllowedCommands`, `normalizeBashAllowedCommands`,
  `intersectBashAllowedCommands`, `describeBashAllowedCommands`, and `checkBashCommand`. Foreground and background
  shell starts share the same best-effort check. Agent definitions normalize selectors through Parsing's
  `shell-selectors` entry.
- `@runwield/resources/windows-bash` supplies `findWindowsBashPath()`. It checks system and per-user Git for Windows
  installations, Git installations found through `git.exe` on `PATH`, and Bash on `PATH`. It returns
  `undefined` if no candidate is a file. The Windows script fixtures use the same discovery.

The Workspace browser and the managed SSH Session save worker have independent entry points. Host callers and packaged
Bash smoke checks import the public Session Runtime binding.

[Session Runtime entry](../../../packages/session-runtime/native-file-shell-tools.ts) ·
[Native Agent setup](../../../packages/session-runtime/native-session.ts) ·
[Bash command policy](../../../packages/parsing/bash-command-policy.ts) ·
[Git Bash discovery](../../../packages/resources/windows-bash.ts) ·
[Packaged Bash smoke](../../../apps/cli/cmd/package-smoke/index.ts)
