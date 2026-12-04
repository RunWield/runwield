# Managed execution recovery evidence

Native hosts use [the Plans recovery evidence entry](../../../packages/plans/execution-recovery-evidence.ts) to
observe the pinned execution Project. Plans owns this entry because it verifies the saved Plan operation and its
attempts. Project Runtime owns checkout observation. The observation does not advance a Workflow or mutate the canonical Plan. The SSH host authenticates requests
before requesting evidence, and the laptop validates the reply against the requested operation and reservation.
The Workspace browser uses the existing Plan APIs.

| Operation                      | Input                                                                                                                                                                                | Result                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `inspect(cwd, request)`        | The host directory, owner, Project, repository, Plan, original attempt and requested state. Recreate also names the saved operation, expected Plan revision and replacement attempt. | The observed registry or retirement record, timestamp, and saved operation ID when applicable.                          |
| `inspectNonGit(cwd, identity)` | The host directory and pinned owner, Project and repository.                                                                                                                         | The matched identity and `non_git_in_place` after Git confirms the directory is outside a repository.                   |
| `recreation.original(request)` | The Plan and reserved attempt.                                                                                                                                                       | The registered original checkout for the confirmation prompt, or no managed Plan store.                                 |
| `recreation.start(request)`    | The confirmed original Plan revision, attempt, checkout path, branch, and base ref. The authenticated connection supplies the execution host.                                        | The verified replacement checkout and the canonical Plan after the owner acknowledges the new reservation.              |
| `recreation.resume(request)`   | The Plan and whether the user has confirmed removal if the checkout still exists.                                                                                                    | The same result as start, cleanup of an acknowledged recreation, a request for confirmation, or no matching recreation. |

Plans reads the execution host’s existing transition journal through the Project Runtime layout and managed path
checks. A removal receipt can supply the original attempt fields when the registry entry is gone. For recreation,
the ordered preparation, discard, Git creation and registry settlement effects link the two attempt IDs to the
same operation. Retries reuse those IDs. Project Runtime checks the replacement’s recorded path, registration,
branch and base against Git and verifies whether the discarded branch was removed or retained for rescue.

Plans opens and resumes operations under the existing Plan and attempt locks. It records the observed effects,
checks the retired checkout and replacement in Git, sends the same operation ID to the canonical owner, and reads
back the replacement reservation and acknowledged Plan revision. It then retires that operation and any earlier
journals proven to concern the same Plan and overlapping resources. The authenticated host applies those same
ownership checks before it supplies evidence to the canonical Plan owner. A retained registry fact uses its
recorded attempt ID when present. Conflicting facts, malformed predecessors, and changed Git evidence preserve the
original reservation. Discovery skips unreadable journals whose Plan and attempt cannot be determined. A missing or
malformed journal named by the recreation blocks new effects and adoption. After the canonical owner acknowledges
the replacement, Plans records the commit before retiring predecessors. If cleanup stops partway through, Plans
uses the same owner receipt and finishes retiring the remaining verified journals. Project Runtime also
checks the original registry row's recorded replacement and baseline when those fields exist. [Core managed recovery acceptance](../../prd/runwield-core-prd.md#execution-validation-and-recovery)

When the journal already records acknowledgement, Plans replays the exact completed owner receipt and checks
the predecessors still present. Cleanup returns the current Plan and leaves newer document edits or execution
state available for ordinary Load Plan handling.
