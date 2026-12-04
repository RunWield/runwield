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

A retry reuses the unfinished request ID when the caller opts in and its dispatch kind and task identity
or request hash match. It sends a continuation prompt if the original user message already reached the transcript.
Each attempt gets a new attempt ID. A controller-supplied request ID groups attempts under the controller's
identity and each attempt sends the prompt supplied by the controller. Backend selection, dispatch, and
failure handling stay with the calling host. Validation owns repair manager reuse and the choice to resume.

## Pair checkpoints

Hosts use `@runwield/session-runtime/pair-checkpoints` with the root transcript and the current turn and
Workflow where required. Workspace imports the report and checkpoint types for display.

| Operation                                                       | Result                                                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `readCurrentPairCheckpoint` and `pairCheckpointMatchesWorkflow` | Read the current report and resolution, and check whether the report belongs to the supplied Workflow attempt.                  |
| `recordPairCheckpointReport`                                    | Supersedes the previous report, increments the Workflow checkpoint counter, and records the new report with request provenance. |
| `resolvePairCheckpoint` and `hasFinalPairAssent`                | Record a decision from a later original interactive request, and check for a final report with a current continue decision.     |
| `recordPairCheckpointSnapshot` and `clearPairCheckpoint`        | Carry the current report and resolution into a replacement segment, or append a clear record with the reason.                   |
| `restorePairExecutionState` and `blocksPairWorkflowRecovery`    | Restore eligible legacy Pair state and recognize Pair records that prevent legacy Workflow inference.                           |
| `formatPairCheckpointContext`                                   | Renders the active checkpoint and recorded decision for the Agent prompt.                                                       |

The Pair tool validates arguments, decides how a user decision changes the Workflow, and reports its
result and metrics. The journal verifies that a decision refers to the current checkpoint and Workflow
attempt, and that it comes from a later original interactive request. A generated continuation or background
result supplies no assent. A later revision can revoke final assent. The Workflow host retains control of
checkout recovery, typed task completion, and publication, while the transcript records the Pair evidence.
[Pair tool](../../../src/tools/pair-checkpoint.ts) · [Workflow recovery](../../../src/shared/session/execution-workflow-recovery.ts)
