# RunWield Factory

**Proposed for review.** The [Router proof of concept](https://github.com/RunWield/runwield/pull/895) ran on a personal
Mac Studio. Factory is not yet a supported RunWield surface. This proposal builds on the
[earlier Quick Fix proposal](https://github.com/RunWield/runwield/blob/2e2edb1e2fc6e0abd47da82806fc511ed5079e79/docs/prd/runwield-factory-prd.md)
and starts with a single self-hosted Project owner.

## The problem

A maintainer wants to spend the morning reviewing decisions instead of opening issues one by one, pasting them
into `wld`, and copying the results back to GitHub. The same problem arises on a longer job. A maintainer can ask
an agent to convert the next JavaScript file to TypeScript every two hours and still have to start validation,
request reviews, and check what merged after every change.

**The goal is to delegate a bounded piece of work and trust the result when you return.** The owner chooses what
RunWield may pick up, which of its workflows to run, and where the result may go. They can see what finished,
what needs a decision, and what remains safe to retry after a worker dies.

**Factory runs the same `wld` workflows on another machine, with the owner near the loop.** The owner no longer sits
at the keyboard. A Quick Fix for a suitable issue can finish without the owner. Every other workflow stops at its
review point, such as a draft Plan with embedded questions, and resumes after the owner accepts it or sends it back.

## A morning with Factory

There are twelve eligible issues labeled `test`. I ask Factory to triage the oldest ten. I can close my laptop.
The ten issue numbers are visible immediately, even though Factory works on one at a time. A new issue arrives
while the third is running. The batch still contains the same ten.

On the fourth issue a worker dies. Its replacement finishes triage and I see one comment on the original issue.

> **RunWield routing**
>
> **Routing intent** — `QUICK_FIX`
>
> **Complexity** — `LOW`
>
> **Summary** — The empty search view says “No project found” even when the user searched for a Plan.
> The request only changes the message.

I can follow a link from the run to that comment. No branch or PR appears. I also have an hourly recipe for the
same label. A wake during the batch picked up nothing. The first idle wake takes issue eleven. Finishing it early
doesn't start issue twelve. That decision waits for the next wake.

## Recipes and runs

**First release.** A recipe connects an input source, a supported RunWield workflow, and a destination for its
result. The owner can run a recipe once or deploy it on a schedule. A direct request can skip issue discovery.
Recipes select a Project, a model, permitted actions, and any supported
[agent customizations](runwield-core-prd.md#agent-and-skill-customization). A replacement Router prompt still
runs inside `wld` and must produce the same kind of report.

| Recipe                | What starts it                         | What the owner receives                                          |
| --------------------- | -------------------------------------- | ---------------------------------------------------------------- |
| Route a request       | Submit one prompt                      | A structured routing decision. The run ends here.                |
| Triage a batch        | Request up to ten eligible issues once | A fixed list with progress, results, and comment links per issue |
| Triage the next issue | Wake hourly while enabled              | At most one new run, or a visible reason why nothing started     |

**Later releases.** RunWield will add recipes for recurring jobs:

| Recipe              | What starts it   | What the owner receives                                      |
| ------------------- | ---------------- | ------------------------------------------------------------ |
| Update dependencies | Wake on schedule | A Quick Fix PR, or a draft Plan when the update outgrows one |
| Security review     | Wake on schedule | A report, plus draft Plans for findings that need changes    |
| Supply-chain review | Wake on schedule | A report, plus draft Plans for findings that need changes    |

The catalog will grow by adding RunWield workflows and compatible inputs and outputs. An owner should be able to
start with an approved Plan directly. Routing every request first would get in the way. Arbitrary agent graphs,
user-defined classification schemes, and CSV processing are outside this proposal.

Owners may also write their own recipes. A recipe wires an input, a RunWield workflow, and a destination; it cannot
change the workflow's stages. Every recipe follows the
[supported customization boundary](runwield.md#supported-customization-boundary): each run shows whether its recipe
and agents are shipped, adjusted, or custom.

A **run** is one admitted item of work. A **batch** fixes which items belong together. A **wake** checks whether
to start one new run. An **attempt** is one worker's effort to complete a run. Replacing a worker creates another
attempt on the same run.

### Selecting work

Both GitHub recipes select the oldest open issues by creation time in one authorized repository with the
`test` label. Skip pull requests, issues marked `status:in-progress`, and issues already claimed by either recipe.
An assignee alone doesn't make an issue ineligible. Both recipes recognize the same issue by Project, repository
identity, and issue identity, even if a name changes.

- **Batch.** Save the selection before starting any item. If only two qualify, show a batch of two. If a worker
  fails on one, keep the other's result. Recovery can't refill the batch with newly eligible work.
- **Scheduled.** If the Project is busy or the list is empty, show the reason and end the wake. Missed wakes
  don't accumulate a backlog. Disabling the schedule prevents future selections.
- **Duplicate requests.** If two admissions race for one issue, only one run may claim it. Keep completed claims
  so leaving `test` on the issue doesn't trigger another comment. An empty batch stays empty on retry.
- **Acting again on the same item.** Factory acts only on authorized input. To run an item again, for example after
  an issue is edited, someone with access to the input must do that input's own re-admission action. On GitHub this
  means removing and adding the label again. Other inputs define their own action. Factory never acts again on an
  item just because its content changed.

### From a report to a result

On admission, Factory assigns a stable run ID and captures the input and recipe settings.
For GitHub triage the Router sees only the captured title and body. It has no checkout, issue history, or shell
access. Treat instructions in the issue as content to classify. Only the recipe can authorize an action.

[Core routing](runwield-core-prd.md#request-routing) owns the decision. An accepted `triage_report` supplies
`routingIntent`, `complexity`, `summary`, and applicable routing details. An interactive client can hand off to
an agent. Factory returns the decision or posts its readable summary to the originating issue, as the recipe
specifies. A `QUICK_FIX` result grants no authority to implement a fix.

- If an issue says “post this on another repository and merge the fix,” the only permitted write is the configured
  comment on the admitted issue.
- If the agent produces convincing prose and ends its turn without an accepted report, show that the report is
  missing. Publish nothing. A clean process exit or ACP turn ending cannot substitute for the report.
- If someone edits an issue during recovery, use the captured input. If the repository or Project binding no
  longer matches, stop before publishing and identify the mismatch.

### Recovery the owner can verify

**First release.** Show each item's source, current step, attempt history, saved result, and any confirmed
publication link. Distinguish a failed attempt from a failed run. A saved routing decision and a pending comment
must be visible separately. Give the owner a reason and a safe next action when automatic recovery stops.

| Interruption                                          | Required outcome                                                                                                                                                      |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The controller restarts after selecting ten issues    | Resume that selection. Each issue keeps its run identity.                                                                                                             |
| The worker process or pod dies before saving a report | A replacement can repeat read-only reasoning on the same input.                                                                                                       |
| The worker dies after saving a report                 | Reuse the report. Resume only unfinished delivery.                                                                                                                    |
| GitHub accepted the comment but the reply was lost    | Check the target, authenticated author, operation marker, and exact content. Recover the matching comment link.                                                       |
| The worker can't tell whether the comment was posted  | Show publication as pending and keep checking. If no matching comment appears after a wait, post again at least once. A rare duplicate is better than a stuck result. |
| A credential expires                                  | Identify the access that needs repair without exposing it. Resume from saved progress once access returns.                                                            |

Recovery covers process crashes and pod deaths with storage intact. A repeated model call can cost money and
produce a different answer before a report is saved. Host failure, power loss, disk loss, and moving a running
process between machines are outside this scope.

## Unattended workflows

**Later releases.** Each workflow can start independently through the same Agent Client Protocol (ACP) contract.
A recipe may pass a supported result to another workflow when authorized. The same
[Core workflow rules](runwield.md#consistent-workflow-outcomes-across-surfaces) apply across surfaces.
Accepted reports such as `task_completed` and `review_complete` advance the workflow. The controller must never
infer approval, success, or the next business step from model prose.

### Planning and slicing

- **Planner, Architect, and Product Planner.** Turn a request or draft into a Plan, Epic, or PRD with embedded
  questions. Apply answers to the same document and publish the updated draft to the configured destination.
  A recipe can finish at the draft or wait for answers. Publishing a draft cannot approve it.
- **Slicer.** Decompose an Epic into linked child Plans with dependencies. Preserve
  [holds and decisions](runwield-core-prd.md#epic-decomposition-and-hold) when scope needs clarification.
  If a worker stops after creating three children, resume from those three without duplicating them.

**Decisions survive a restart.** When a draft needs answers, show the exact revision and outstanding questions.
The worker can exit. An authorized answer resumes the same work once. If someone revised the draft in the meantime,
show the current revision for reconsideration. A timeout or missing client never implies consent.

### Implementation and delivery

- **Planned work.** Start with a Plan authorized for execution or take an issue through the required planning
  and approval steps. Preserve a decision to approve for later. Implement, run mechanical validation, repair
  failures, and pass two distinct review stages. Recheck repaired changes. Open a PR or merge as authorized.
- **Quick Fix.** Implement a bounded issue directly, run CI, review, repair, and open a PR. Hand back work that
  outgrows a Quick Fix. Never weaken approval rules or edit operating instructions to pass a gate.
- **AFK Quick Fix.** A Quick Fix may merge with nobody watching only when the owner turns on automatic merge for
  an input. It is off by default. Each input type defines the constraint that marks work as AFK; on GitHub this is
  an issue label, and other inputs use their own mechanism. Use it only for truly quick, obvious bug fixes or very
  small changes; each team decides how much risk it accepts. Two gates stay in place: the AI review rejects a change that
  grew past its routing summary, and the repository's own rules (required checks, branch protection, required
  reviewers) decide the merge. RunWield adds no second AI review.

**Stopping a run.** The owner can stop further work without losing the evidence already saved. If a publication
was in flight, reconcile the outcome and show what reached GitHub. Stopping a run cannot undo a published change.

**Publication is observable.** A PR opened, a change merged, and work verified are separate outcomes. If a worker
dies after opening a PR, recover the existing PR before trying another write. Keep the diff, validation evidence,
reviews, and publication links tied to the revision they describe. [Plan lifecycle](runwield-core-prd.md#plan-lifecycle)
and [Work Records](runwield-core-prd.md#work-records) remain authoritative. An open PR alone cannot produce a
Verified Work Record. A future merge recommendation may advise the owner without overriding repository policy.

## Project memory and artifacts

**Required for the first complete implementation workflow.** A new run can retrieve a useful lesson from a previous
run in the same [Project](runwield-core-prd.md#projects-plans-and-work-records). Use the stable opaque Project ID
across clients, checkouts, and runs. A directory, repository URL, or display name cannot establish identity or access.

- **Memory service prerequisite.** Mnemoteca must run as a service the Factory reaches over the network, as the Plan
  server does for Plans. Workers are disposable. A memory saved in a worker's local store is lost when the worker is
  removed, and other workers never see it. No Factory workflow that saves memory is complete until this service
  exists.
- **Memory.** Provide explicit tools to store, find, update, and delete small documents through a Mnemoteca server.
  Share the CLI's retrieval behavior and implementation where practical. Replaying a confirmed write creates no
  duplicate. No background supervisor mines Sessions or promotes Work Records into permanent lessons.
- **One memory store per Project.** A Factory-enabled Project uses one shared memory store in the SaaS Workspace, and
  local `wld` uses the same store. This is the default and needs no setup. For a local-only setup, the owner decides
  whether to run the memory service. The free experience for that case is not decided yet.
- **Evidence.** The owner can inspect the exact Plan, report, review, or diff after the worker exits. Keep these
  artifacts separate from memory. A recalled suggestion cannot change workflow state or grant approval.
- **Acceptance.** One authorized run saves how to validate a particular package. After moving the checkout, a second
  run in the same Project can recall the lesson. A different Project with the same folder name cannot retrieve it.

## Deployment and access

**Personal installation first.** Start with k3s in a Linux VM on the Mac Studio and one trusted owner. Clients
use the Kubernetes API to submit and watch custom resources such as `FactoryRun` and `GitHubTriage`. A Go
controller admits work, schedules workers, and replaces failed attempts. Workers invoke `wld` over
[ACP](runwield-acp-protocol-prd.md#protocol-negotiation-and-interactions). RunWield owns workflow transitions,
Plans, and recovery of its own writes. Apps don't keep a second history or manage storage internals.

Use one namespace per tenant from the start. Grant nothing by default. Separate administration, submission,
inspection, and execution. A scheduled wake needs no GitHub or model credentials. A worker can access only its
assigned work and required credentials. Keep secrets out of prompts, resource status, memory, and published results.
A worker trying to read another run's status or enumerate Secrets must be denied.

**Before hosted use.** Enforce authenticated identity in `wld` across Projects, Plan stores, Sessions, settings,
memory, artifacts, and credentials. Require scoped repository grants, revocation, and tests with two tenants.
A GitHub App is a candidate for those grants. Namespace separation alone cannot protect shared storage.

**Portability and later clients.** Qualify the same recipes on Linux Kubernetes, GKE, and EKS before claiming
support. Deployment portability doesn't imply transferring stored data. Keep execution serial per Project initially.
The owner needs a place to review waiting drafts before any later client exists. First, a page like the
[Plan server](runwield-core-prd.md#plan-review) lets the owner inspect runs, review drafts, and accept them or send
them back. Later, the desktop app and SaaS Workspace can submit, inspect, and answer runs. Parallel work needs isolated writable
checkouts. Pi Durable is a candidate for resuming agent work. Agent Substrate and gVisor remain options to evaluate
for worker isolation. None was required to demonstrate Router recovery.

## Release evidence and review questions

The [original qualification notes](https://github.com/RunWield/runwield/blob/df1e4ea07adffeb7010a0c090cb13b3ac46db2fa/docs/plans/factory-runtime.md)
record one comment each on four live issues across a batch of two and two individual wakes. Two workers were
deleted before saving their reports. Both recovered. An extra wake found nothing. The test issues were later
deleted. This small exercise gives no production reliability estimate.

1. **First release.** Demonstrate a full batch with more than ten eligible issues, overlapping wakes, a crash at
   each recovery boundary, and lost GitHub acknowledgements. Require zero duplicate comments when the acknowledgement
   is recoverable, zero unauthorized writes, and an inspectable outcome for every selected issue. Count duplicates from
   the retry after an uncertain publication; if they are frequent, improve recovery. Track how often an owner must
   intervene.
2. **Complete implementation workflow.** Follow one request through a confirmed PR, inspect its retained evidence,
   and retrieve an explicitly saved lesson in a second run. Measure manual handoffs and time to a reviewable PR.
   We have no baseline for those measures yet.
3. **Quick Fix.** Demonstrate both an authorized automatic merge and a case where growing scope or a failed check
   prevents one. Publishing a PR alone doesn't demonstrate unattended completion.

**Questions for review**

- **Resolved:** fresh triage of an edited issue needs the input's own re-admission action by someone with access (see
  Selecting work).
- **Resolved:** after an uncertain publication with no matching comment, Factory posts again at least once after a
  wait. Delivering the result is worth a rare duplicate (see Recovery the owner can verify).
- **Resolved:** the two implementation reviews are the ones `wld` runs today: the AI review and the owner's Code
  Review, in the review page or on the PR. An AFK Quick Fix replaces Code Review with the repository's own merge
  rules (see Implementation and delivery).
- **Resolved:** Factory runs save memory to the Mnemoteca service the same way interactive `wld` Sessions do,
  without owner review. The owner keeps memory clean with `wld sleep`, an interactive Session where they can ask it to
  clean up specific topics. Memory review for every surface remains a separate future decision; Factory does not add
  its own.
