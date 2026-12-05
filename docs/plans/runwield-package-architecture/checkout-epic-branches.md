# Checkout Epic branches

Workflow uses `checkoutEpicBranches` from `@runwield/plans/checkout-epic-branches` to prepare the Epic branch and
resolve where a child delivers. Plans owns the authority checks and definition updates. Project Runtime provides
the Git checkout registry, target name validation, and branch preparation.

| Method                                                      | Caller and behavior                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare(projectRoot, epicPlanName, options?)`              | Retained decomposition and integration repairs prepare the branch and make missing child drafts available there. Deliberate delivery reconciliation prepares a missing branch for an eligible Epic. Package documents stay in the Plan Store. Child session startup passes `{ forChildPlanning: true }` to skip adding drafts to an existing branch. When it creates a branch, preparation supplies the initial documents for child planning. |
| `inspectRetainedFamily(projectRoot, epicPlanName, target?)` | Browsing and delivery use the same saved Epic and child ownership. Delivery supplies the branch and exact Git commit and only accepts a verified member of that family. A matching branch or Plan filename alone supplies no ownership evidence.                                                                                                                                                                                              |
| `resolveChildExecutionTarget(projectRoot, parentName)`      | Canonical first-child execution uses this when neither a saved delivery branch nor a retained attempt gives it a destination. It reads the saved Project definition and refreshes the default Epic branch ref if necessary. Execution prepares the selected target and binds it to the child's attempt. Saved definitions stay unchanged during resolution.                                                                                   |

## Branch choice

An explicitly named branch takes precedence. An unnamed Project uses an existing `epic/<epic-name>` branch even
when children have already started. An unnamed Sequence has no Epic branch.

When a Project's default branch is missing, canonical execution checks the inherited children for status,
delivery evidence, and matching worktree attempts. Retained preparation applies those checks to the Epic's local
child documents. An independently routed child can start and publish before the Epic branch exists. That list already excludes children with registered execution documents, so a registered
child excluded from the list cannot by itself block legacy adoption.

Legacy preparation returns a reason when Git is unavailable, the saved document is missing or is a different Plan
kind, a Sequence has no named branch, or a child in the candidate set blocks adoption. A failed default creation
returns the Git error and permits legacy routing. A failed named branch operation surfaces the Git error.

## Document and Git authority

For canonical Plans, saved Epic and child documents stay in the Plan Store. A child that inherits its target delivers
implementation to the Epic branch by default. An explicit opt-out uses the child's saved target or the repository
target for a fresh attempt. An existing attempt keeps its recorded target. The integration gate reviews the
combined work delivered to the Epic branch. When every child delivers independently, deliberate reconciliation
prepares the missing Epic branch and checks each child’s own publication evidence before making the gate available.
The load-plan menu reads saved children and available local delivery evidence when offering the integration gate.
An unnamed retained Epic can offer the gate while its default branch is absent if every saved child has settled
independently. The gate checks publication again before preparing the branch. Browsing does not prepare branches
or fetch refs. A retained gate checks the committed Epic against the saved Epic and compares each selected child, including a
registered-only child, with the document at its path in that commit. Conflicting identities block the gate.
Anonymous children need matching saved bytes or the verified committed document itself. A confirmed archive removes
only its saved identity from the active family, even when the branch has renamed it.
`isChildPublishedAtCommit` checks the selected child against the pinned Epic snapshot without fetching. It requires
every distinct validation and worktree delivery commit from the selected Plan and current controller to be present in
that snapshot's history. The records have no supersession link, so a claim that passes cannot cancel another claim.
Dependency preparation uses the owned snapshot before recording verification. An independent child keeps its
current saved document when an older copy exists on its destination. Deliberate checks verify all claims on the
configured upstream when present; local or cached observations alone cannot record verification. For legacy
`validated` children with no recorded commit, exact committed document evidence can prove delivery. A `reviewed`
child's presence on the branch does not prove delivery. Confirmed non-Git projects retain the legacy unstamped
completion path; unavailable Git evidence does not establish that a project has no Git repository.

Legacy preparation uses the resolved Epic document checkout for writes and the primary checkout for Git and attempt
identity. Adoption records the target on the legacy Epic and on unstarted children with no target of their own.
When preparation creates a branch, it starts from the latest primary branch and records the starting commit on
the Epic. Registered child documents retain their authority. Remaining drafts acquire Plan IDs before branch
preparation adds them. A verified branch's requirements and identified child documents are authoritative. Before using branch-only
children for decomposition or adding drafts to the branch, Plans verifies its Epic ID or shared committed
authoring history for a legacy anonymous Epic. A missing
requirements document may be copied alongside missing drafts to supply planning context once every existing
branch member has an independently verified child identity. When a retained child names an independent target,
planning uses the owner-selected saved Plan with the target's Git baseline. An older child that predates the
routing marker compares its saved target with its verified parent's authored or default destination, even before
the Epic branch exists. A target copy with a different or
unverified identity blocks preparation. This check uses the selected commit even when the child uses the repository
default. An interrupted implicit attempt keeps its recorded branch, and a later explicit retarget is checked
against that branch before preparation resumes. Independent delivery keeps deviations in the child Plan and skips
generating Epic QA or the Epic's deviation summary in the independent checkout.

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
