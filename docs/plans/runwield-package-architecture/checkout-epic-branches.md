# Checkout Epic branches

Workflow uses `checkoutEpicBranches` from `@runwield/plans/checkout-epic-branches` to prepare the Epic branch and
resolve where a child delivers. Plans owns the authority checks and definition updates. Project Runtime provides
the Git checkout registry, target name validation, and branch preparation.

| Method                                                 | Caller and behavior                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare(projectRoot, epicPlanName, options?)`         | Legacy checkout decomposition and Epic integration repairs prepare the branch and make missing child drafts available there. Child session startup passes `{ forChildPlanning: true }` to skip adding drafts to an existing branch. When it creates a branch, preparation supplies the initial documents for child planning.                                |
| `resolveChildExecutionTarget(projectRoot, parentName)` | Canonical first-child execution uses this when neither a saved delivery branch nor a retained attempt gives it a destination. It reads the saved Project definition and refreshes the default Epic branch ref if necessary. Execution prepares the selected target and binds it to the child's attempt. Saved definitions stay unchanged during resolution. |

## Branch choice

An explicitly named branch takes precedence. An unnamed Project uses an existing `epic/<epic-name>` branch even
when children have already started. An unnamed Sequence has no Epic branch.

When a Project's default branch is missing, canonical execution checks all saved planned-change children for
status, delivery evidence, and matching worktree attempts. Legacy preparation applies those checks to the Epic's
local child documents. That list already excludes children with registered execution documents, so a registered
child excluded from the list cannot by itself block legacy adoption.

Legacy preparation returns a reason when Git is unavailable, the saved document is missing or is a different Plan
kind, a Sequence has no named branch, or a child in the candidate set blocks adoption. A failed default creation
returns the Git error and permits legacy routing. A failed named branch operation surfaces the Git error.

## Document and Git authority

For canonical Plans, saved Epic and child documents stay in the Plan Store. A child delivers implementation to the
Epic branch. The integration gate reviews their combined work for the user to merge.

Legacy preparation uses the resolved Epic document checkout for writes and the primary checkout for Git and attempt
identity. Adoption records the target on the legacy Epic and on unstarted children with no target of their own.
When preparation creates a branch, it starts from the latest primary branch and records the starting commit on
the Epic. Registered child documents retain their authority. Remaining drafts acquire Plan IDs before branch
preparation adds them. An existing branch's requirements and identified child documents are authoritative. A missing
requirements document may be copied alongside missing drafts to supply planning context.

Legacy preparation attempts to fetch the named branch from `origin`. If the remote branch is absent, the presence
check falls back to the local branch. A failed fetch for an absent remote branch can leave a stale remote-tracking
ref. Draft seeding prefers any existing `refs/remotes/origin/<branch>` ref, so it can use that stale commit and
recreate a deleted remote branch. Both local and remote seeding check that the branch is not checked out before
building the seed commit with a temporary index.

The local branch update and any explicit tracking-ref update compare the expected old commit. The remote push
uses Git's usual fast-forward check against the remote tip at push time. It can create a missing remote branch
or advance one whose current tip is an ancestor of the seed commit. Workflow receives the chosen branch, creation
status, and names of any added child drafts, or a reason why no branch was prepared.
[Git push rules](https://git-scm.com/docs/git-push)

Saved Epic browsing and target-backed catalog reads use the separate read-only Epic metadata helpers. They resolve
only locally available refs and can run without opening the branch preparation contract.
