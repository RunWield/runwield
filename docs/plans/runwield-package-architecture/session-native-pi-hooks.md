# Built-in native Pi hooks

Session Runtime assembles the built-in Pi extensions for each Agent Session. The application selects the Agent and its
allowed tools, opens the MCP binding, and checks for Snip when the Agent can use unrestricted bash. The installer
owns helper installation and availability.

## Host interface

`@runwield/session-runtime/host/native-pi-hooks` exposes one operation.

| Operation                           | Inputs and result                                                                                                                                                               |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createNativePiExtensions(options)` | Accepts `NativePiExtensionOptions` and returns Pi `ExtensionFactory[]` in registration order. The host supplies the returned factories when loading Pi resources for the Agent. |

| `NativePiExtensionOptions` field | Contract                                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `sessionManager`                 | The active Pi `SessionManager` that records auxiliary model usage.                                                             |
| `agentName`                      | The Agent ID for this extension set. A rebuilt Agent receives its own compaction state.                                        |
| `hostedSession?`                 | The `HostedSession` that supplies the current workflow context, execution association, and checkout. It may be absent or null. |
| `mcpExtension?`                  | The `ExtensionFactory` supplied by the host's MCP binding for this Agent.                                                      |
| `snipEnabled`                    | True when the application permits unrestricted bash and the Snip helper is available.                                          |

## Checkout progress read

`@runwield/workflow/checkout-progress` supplies `readCheckoutWorkflowProgress(reference, options?)`. The reference
identifies the checkout by `cwd` and `planName` and can carry a stable `planId`, `projectId`, or admitted Project
identity. The optional read can require an exact `attemptId` or `retainedReviewOperationId` and can request delivery
confirmation. It returns the current `WorkflowProgress` or `undefined` if there is no progress. A mismatched requested
attempt raises the existing `WorkflowAttemptChangedError`.

The read uses the same passive Project binding and legacy progress reader used by the full checkout Workflow.
Re-anchoring asks only for the saved attempt, with delivery confirmation omitted. The Plan and Workflow owners
continue to supply admission and attempt evidence.

## Registration and behavior

1. Codemode registers Pi's upstream tool and worker. The Session records each classifier or image generation request
   against its actual provider and model. The tool result omits the aggregate usage after recording those requests.
   Pi owns script execution, cancellation, worker admission, tool authorization, and script storage.
2. The existing [native capability tools](session-native-capabilities.md) register Memory, Cymbal, and Ketch.
3. The system prompt hook refreshes the leading instructions for the active Agent on each request.
4. The re-anchor hook puts the Agent's reminder in the provider's compacted context. After a settled compaction it can
   also add one Plan or Epic pointer. It reads the active Session's workflow and uses
   [Workflow prompts](workflow-prompts.md) for the message and the Engineer Plan body. Execution context takes
   precedence over planning context. Plan access follows the verified execution association or admitted document.
   Workflow's `readCheckoutWorkflowProgress(reference, options?)` uses the current Project or legacy checkout to
   match the saved attempt before the hook reads the Plan body.
5. The supplied MCP factory registers tools for the existing binding, when present.
6. Snip wraps eligible leading bash commands when enabled. The shell parser preserves the rest of the command and
   bypasses unsupported shell forms. A rewrite failure leaves the original command available to bash.

The Bun build embeds the upstream Codemode worker and QuickJS WASM. Its guarded Pi asset adapter points compiled
executables at the worker entry in Session Runtime. The Workspace browser and managed SSH save worker use their own
entry points. The build includes the Codemode worker separately from the Session hook modules.

[Host entry](../../../packages/session-runtime/native-pi-hooks.ts) ·
[Native Agent assembly](../../../packages/session-runtime/native-session.ts) ·
[Workflow checkout progress](../../../packages/workflow/checkout-progress.ts) ·
[Bun asset adapter](../../../scripts/compile-bun.ts) ·
[Packaged Codemode smoke](../../../apps/cli/cmd/package-smoke/codemode.ts)

[Re-anchor tests](../../../test-support/integration/session/native-pi-re-anchor.test.ts) ·
[Codemode tests](../../../test-support/integration/session/codemode.test.ts) ·
[Snip tests](../../../test-support/integration/session/native-pi-snip.test.ts)
