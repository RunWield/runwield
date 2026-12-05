# Session request attempts and Pair checkpoints

Session Runtime owns the `runwield.request_attempt` and `runwield.pair_checkpoint` records in the Pi
transcript. The active branch supplies current request and checkpoint state. The Runtime preserves
record versions, IDs, request hashes, and provenance when copying records into a new segment.
[Request attempts](../../../packages/session-runtime/request-attempts.ts) · [Pair checkpoints](../../../packages/session-runtime/pair-checkpoints.ts)

## Request attempts

Hosts use `@runwield/session-runtime/request-attempts` with the transcript for the turn they already own.

| Operation                                           | Result                                                                                                           |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `prepareRequestDispatch`                            | Appends a started attempt and returns the request ID, attempt ID, and prompt to send.                            |
| `completeRequestDispatch` and `failRequestDispatch` | Append the attempt outcome and retain whether the original prompt reached the transcript.                        |
| `readRequestAttemptEntries`                         | Reads request-attempt records in active-branch order.                                                            |
| `hasRecordedRequestDispatch`                        | Checks all transcript branches for a completed task attempt or a started attempt with a descendant user message. |
| `recordRequestAttemptSnapshot`                      | Copies an existing attempt with the same request and attempt IDs for segment rollover.                           |

The entry exports `PrepareRequestDispatchOptions` and `PreparedRequestDispatch` for host dispatch,
and `RequestAttemptEntry`, `RequestAttemptPhase`, `RequestDispatchKind`, and `RequestPromptMode` for
persisted attempts and provenance. `REQUEST_ATTEMPT_CUSTOM_TYPE` identifies the transcript record.
`BACKEND_CONTINUATION_REQUEST` and `INTERRUPTED_CONTINUATION_REQUEST` supply the prompts for backend fallback
and interrupted Session recovery.

A retry reuses the unfinished request ID when the caller opts in and its dispatch kind and task identity
or request hash match. It sends a continuation prompt if the original user message already reached the transcript.
Each attempt gets a new attempt ID. A controller-supplied request ID groups attempts under the controller's
identity and each attempt sends the prompt supplied by the controller. Backend selection, dispatch, and
failure handling stay with the calling host. Validation owns repair manager reuse and the choice to resume.

## Pair checkpoint journal

Hosts use `@runwield/session-runtime/pair-checkpoints` with the root transcript and the current turn and
Workflow where required. Workspace imports the report and checkpoint types for display.

| Operation                                                       | Result                                                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `readCurrentPairCheckpoint`                                     | Reads the latest report and resolution from the active branch or legacy flat transcript.                                        |
| `pairCheckpointMatchesWorkflow` and `pairCheckpointForWorkflow` | Check the report against the Workflow attempt and execution path. The latter also drops a mismatched resolution.                |
| `pairCheckpointAttemptId`                                       | Reads a durable attempt ID, including from older journal keys when the Workflow payload lacks it.                               |
| `recordPairCheckpointReport`                                    | Supersedes the previous report, increments the Workflow checkpoint counter, and records the new report with request provenance. |
| `resolvePairCheckpoint` and `hasFinalPairAssent`                | Record a decision from a later original interactive request, and check for a final report with a current continue decision.     |
| `recordPairCheckpointSnapshot` and `clearPairCheckpoint`        | Carry the current report and resolution into a replacement segment, or append a clear record with the reason.                   |
| `restorePairExecutionState` and `blocksPairWorkflowRecovery`    | Recover eligible Pair state for the active Workflow and recognize Pair records that prevent legacy Workflow inference.          |
| `formatPairCheckpointContext`                                   | Renders the active checkpoint and recorded decision for the Agent prompt.                                                       |

The entry exports `PairCheckpointReport` and `CurrentPairCheckpoint` for projection and recovery,
and `ResolvePairCheckpointResult` for journal writes. A decision must refer to the current checkpoint and
Workflow attempt and come from a later original interactive request. Generated continuations and background
results supply no assent. A later revision can revoke final assent. The Workflow host controls checkout
recovery, typed task completion, and publication. [Workflow recovery](session-workflow-recovery.md)

## Hosted Pair checkpoint tool

`@runwield/session-runtime/host/pair-checkpoint` exports `createPairCheckpointTool` and its structured
result type, `PairCheckpointDetails`. The factory binds the Tools registry definition to a hosted
Session. The registry supplies the schema, argument preparation, report text, and host-neutral JSON
contract. Native Agent dispatch installs the binding for Pair turns. The Claude CLI bridge uses the
same bound tool through its custom tool list. Workspace can import the journal types directly.
[Hosted binding](../../../packages/session-runtime/pair-checkpoint-tool.ts) · [Tools registry](../../../packages/tools/registry.ts)

The binding checks for an active Pair Workflow, records reports and accepted decisions through the
journal, updates the live Workflow, and records decision metrics. A successful report ends the current
Agent turn. A stop decision pauses Pair Execution and ends the turn. A later original interactive
request can resolve that checkpoint and clear the pause. Continuing after a final report directs the
Agent to submit typed task completion. Switching to autonomous updates the collaboration style and
leaves typed task completion in place. Rejected calls return a reason, and attempts to report while
paused end the turn.
