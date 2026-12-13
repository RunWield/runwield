---
classification: "PROJECT"
complexity: "HIGH"
affectedPaths:
    - "packages/"
    - "packages/agents/definitions/"
    - "src/tools/"
    - "packages/owner-coordination/"
    - "src/plan-store.ts"
    - "packages/workflow/"
    - "packages/workflow-presentation/"
    - "apps/cli/metrics-export/"
    - "test-support/integration/workflow/"
    - "src/shared/session/"
    - "src/acp/"
    - "src/ui/"
    - "factory/"
targetBranch: "epic/code-reorg"
createdAt: "2026-11-21"
status: "draft"
planId: "9551469a-5924-4adb-a6ae-3383632b2f33"
---

# Extract RunWield one domain at a time

Retire the root `src/` directory in three passes. Preserve behavior for users, integration clients, and existing data at every step.

1. **Publish the interfaces.** Work through the domains below in order. Review each domain as a whole. Present its entry points, inputs and results, callers, data owner, storage, recovery rules, and open product choices together. Migrate all callers through the approved contract. Apps continue running from their current locations. Move implementation that belongs to the interface as it is extracted, and record which operations still rely on a runtime implementation in `src/`.
2. **Make the packages independent.** Start again with Tools and follow the same order. Move each domain's remaining implementation, storage drivers, and tests to its owner. For example, finish the project-bound Plan store opener and its filesystem storage operations for local and mounted stores. Add a CI check that rejects package imports or re-exports from root `src/`, imports of another package's internals, and cycles between packages, including type-only dependencies. Verify each package through its public entry points.
3. **Construct the apps and retire `src/`.** Compose the packages in `apps/`. Move command handling, presentation, and process startup to the app that owns each entry point. Relocate the remaining tests and assets with their owners, update build and release paths, and exercise the shipped entry points. This pass is complete when root `src/` is gone and the apps build, test, and package from the new layout.

## Packages and extraction order

Tools, Agents, Projects, and the [Plan document and lifecycle package](https://github.com/RunWield/runwield/pull/645) have merged. The [Project-bound store](https://github.com/RunWield/runwield/pull/646), [caller migration](https://github.com/RunWield/runwield/pull/647), [Work Record reads](https://github.com/RunWield/runwield/pull/648), and [store-assigned Work Record creation](https://github.com/RunWield/runwield/pull/649) have also merged. [Plan milestone history](https://github.com/RunWield/runwield/pull/650) has merged. [Plan artifacts and publication copies](https://github.com/RunWield/runwield/pull/651) have merged. [Workflow](https://github.com/RunWield/runwield/pull/652) has merged. [Pi-AI](https://github.com/RunWield/runwield/pull/653) has merged. [Session Runtime](https://github.com/RunWield/runwield/pull/654) and [ACP](https://github.com/RunWield/runwield/pull/655) complete the interface pass. [Tools independence](https://github.com/RunWield/runwield/pull/656) has merged. [Agents independence](https://github.com/RunWield/runwield/pull/657) forms the base for Projects. Plans follows Projects in this pass. [Tools PR](https://github.com/RunWield/runwield/pull/641) · [Agents PR](https://github.com/RunWield/runwield/pull/643) · [Projects PR](https://github.com/RunWield/runwield/pull/644)

| Order and package             | Public interface and responsibilities                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Evidence that the move preserved behavior                                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. `packages/tools`           | Own built-in tool names, descriptions, parameter schemas, and computation over tool input. Expose typed results alongside the operation that produces them. Keep execution against live resources in their existing owners. Every tool can be used independently of agent definitions. Tools that operate on Plans or workflow state call the owning domain operation. The triage function takes fields and returns a JSON value. The calling adapter owns tool registration and dispatch. | Compare tool inventory, exposure, validation errors, result envelopes, and completion behavior for each existing caller. Exercise triage directly with no Session or model.                                     |
| 2. `packages/agents`          | Load the bundled role definitions, resolve project/user overrides, and supply the effective prompt templates and declared tool names. Export the effective role, instructions, model preferences, and allowed names. The runtime binds those names to available implementations.                                                                                                                                                                                                           | Compare effective prompts, override precedence, and tool lists in source and compiled `wld`. Keep prompt tuning as a separately reviewed behavior change.                                                       |
| 3. `packages/projects`        | Own the stable `ProjectId`, project registration and lookup, and checkout bindings. Expose the existing register, list, get-by-ID, and relink operations.                                                                                                                                                                                                                                                                                                                                  | Open an existing registration through Workspace and factory setup. Both must return the original ID, including for a project with zero Plans. Relink a moved checkout and confirm it still resolves to that ID. |
| 4. `packages/plans`           | Bind the Plan store and lifecycle to the resolved `ProjectId`. The store serves ordinary reads and edits. The lifecycle applies Plan transitions through the store, including approvals and feedback. Plans also owns `PlanId`, Work Record persistence, milestone history, artifact content and references, and publication copies. Workflow asks the Plan lifecycle to apply a transition to a particular Plan revision.                                                                 | Load and edit existing Plans, approve and restore through current entry points, and read their Work Records and artifact links. Preserve IDs, layout, conflict handling, and delivered files.                   |
| 5. `packages/workflow`        | Own the state of a workflow attempt. Expose starting/resuming an attempt, accepting a completion report, answering an interaction, and reading progress and outstanding work. Apply the existing routing, validation, repair, Code Review, and publication rules for the attempt. Return the recorded next action or result to the caller.                                                                                                                                                 | Replay existing workflow events and receipts. Check that repeated completion and interrupted publication resume the same attempt and that the same evidence is required to finish.                              |
| 6. `packages/pi-ai`           | Wrap the existing model registry, provider/model resolution, execution settings, and mapping between RunWield inputs/results and Pi turns/tools. Keep Pi-specific types and provider errors behind these exports. Provide the existing coding-agent and MCP bindings as integration modules.                                                                                                                                                                                               | Compare selected model, tool arguments/results, cancellation, streaming events, and credential lookup for the same configuration. Keep the current Pi dependency versions during extraction.                    |
| 7. `packages/session-runtime` | Keep SessionHost and SessionRuntime together. Expose create/load, prompt, steer, cancel, observe, snapshot, answer, and dispose. Own live session identity, writer lifetime, queues, transcript access, and interactions. Compose agents, tools, model execution, and the workflow owner.                                                                                                                                                                                                  | Resume an existing session through the TUI and ACP. Verify event order, selected agent, active-turn ownership, cancellation, and disconnection behavior.                                                        |
| 8. `packages/acp`             | Export the reusable ACP client/server bindings, capability negotiation, wire schemas, extension codecs, and mapping between ACP requests and RunWield operations. The caller supplies the runtime and transport. Keep stdio startup and process lifetime in the ACP app.                                                                                                                                                                                                                   | Run the existing client/server protocol checks against the normal executable. Compare advertised capabilities, structured factory results, request errors, and session updates.                                 |

While extracting a domain, move its real implementation and update the binding at the call site. Keep an existing
domain at its current public module until its own turn. A temporary forwarding import can preserve compatibility for
old callers. Give it one implementation and remove the forwarder when the last caller moves. For tools currently
wired directly to HostedSession, bind contextual operations at the host edge. Keep that binding outside the portable
tool implementation so importing Tools never loads Agents or starts a Session.

### Migration status

**December 6, 2026 app extraction.** The completed stack removes the root `src/` directory. At the start
of this pass, `main` at `7b04b39ae` still tracked 1,453 files there, including 747 tests. The CLI,
TUI, personal Workspace and self-hosted Plan Server now live in `apps/`. ACP remains a package with
a stdio host in the CLI. The native desktop integration remains separate.

Plans owns storage and collaboration. Workflow owns transitions. Connect's CLI and browser callers use
one durable coordinator. Core ships the plugin sources in `plugins/` and the distribution repository packages
them from a Core release. Session Runtime owns persistence. The CLI starts SSH sessions and mounts the Plan
Store. Integration tests that span these owners live in `test-support/`. The isolated Bun inventory retains
all 1,022 preexisting entries.

The root-layout check rejects a reintroduced `src/`. The package boundary check enforces public package
entries and follows imports for cycles. Release qualification selects tests and assets from the candidate
checkout so historic release tags can still be built.
[Root layout check](../../scripts/check-owned-runtime.ts) · [Package boundaries](../../scripts/check-package-boundaries.ts)
· [Native workflow interface](runwield-package-architecture/session-workflow-invocations.md)

The December 3, 2026 baseline at `87d56b109` had published interfaces for all eight domains. Git tracked no
files under `apps/` and 1,986 files under root `src/`, including 893 TypeScript test files. Workflow had 55
direct production module references to root `src/`. Session Runtime had 248 plus one JSDoc type reference.
Those counts include type-only imports. Pi-AI and ACP each had six direct references from package tests.

At the December 4, 2026 main checkpoint `a3b15e57d94d4a9e9186b41662787c9f955973a8`
(14:43 UTC, 9:43 a.m. ET, merge of [#770](https://github.com/RunWield/runwield/pull/770)), Git tracked 1,878 files
under root `src/`, including 877 TypeScript test files, and zero files under `apps/`. Count tracked paths in that
tree and direct TypeScript module references from `packages/` into root `src/`, including type-only imports and
re-exports. Session Runtime had 62 production references and Workflow had 18. Both had zero direct test and JSDoc
references. The largest groups were `src/shared/workflow/` (31 Runtime and 11 Workflow references),
`src/shared/session/` (18 Runtime references), and `src/plan-store/` (six Runtime and four Workflow references).

At the December 4 main checkpoint `0d1809d81`, Workflow had 14 direct production references into root `src/` and
Session Runtime had 50. The mounted-store and recording extraction removed one Session Runtime reference.
Moving [isolated Reviewer and Repair continuation](runwield-package-architecture/session-validation-feedback.md#isolated-reviewer-and-repair-continuation)
into Session Runtime reduced its count to 48. Moving the metrics journal into Workflow reduced its count to 13.
Moving [native Session image attachments](runwield-package-architecture/session-persistence.md#native-session-image-attachments)
and [active Agent turn control](runwield-package-architecture/session-turn-control.md) into Session Runtime reduced its count
to 44 and then to 40. Moving [native settings reads and refresh](runwield-package-architecture/native-settings-refresh.md)
into Pi-AI reduced it to 39.

Moving the [native workflow invocation contracts](runwield-package-architecture/session-workflow-invocations.md)
into Session Runtime removed three more references. At the December 5 main checkpoint `d464f64b4`, Session Runtime
had 36 direct production references into root `src/` and Workflow had 13. Plans, Pi-AI and ACP had zero direct
production or test references into root `src/`. At that checkpoint Workflow and Session Runtime still had root imports,
and the application move into `apps/` remained open.

CI now checks Plans, Pi-AI, Bundled Assets, Parsing, Resources, and Session Files alongside Tools, Agents,
Projects, Project Runtime, Plan Document Format, Plan Storage Format, and Workflow Publication Format. It
traces imports and type references from their source and tests to root `src/` and checks production package
cycles. Plans owns the Project Plan Store, including the Work Record collection, explicit import and derived index, checked checkout
document reads, and published Plan and Work Record source reads. Workflow owns publication transitions and receipts.
The application resolves command checkouts, admits Projects for host operations, supplies authenticated SSH transport,
and wires local search. [Boundary check](../../scripts/check-package-boundaries.ts) · [Work Records](#work-records) ·
[Checkout Plan documents](runwield-package-architecture/checkout-plan-documents.md) ·
[Published delivery sources](runwield-package-architecture/published-delivery-sources.md)

Resources owns the [native HTTP listener](runwield-package-architecture/native-http-server.md). Workspace, remote
commands, the native Agent MCP bridge, and package smoke checks import its public entry point.

Pi-AI owns model selection for an invocation. Session Runtime owns native Session composition, persistence, and
live transport. Workflow's validation, execution start, and publication entry points run from packages.
Application entry points coordinate native hosts and Plan lifecycle operations. The native Session builders and
their dependencies run from packages, including when the native Epic gate invokes a Reviewer.
[Invocation model selection](#invocation-model-selection) ·
[Live Session transport](runwield-package-architecture/session-live-transport.md) ·
[Workflow host binding](../../packages/workflow/project-host.ts) · [ACP connections](#acp-connections)

Session Runtime tests use package imports, Node assertions, and real Pi transcripts. Storage and aggregate projection
tests exercise the native Session store directly. Session Runtime owns the
[native transcript rollover transaction](runwield-package-architecture/session-persistence.md#native-transcript-rollover).
The CLI host exercises managed rollover, execution handoff, and recovery. The SSH host owns remote reconnect and
record-read tests. The boundary check follows test-only imports through package-local and repository helpers. It stops
at code reachable from public Session Runtime entry points.
Native persistence keeps its full transitive check. Moving the native host implementations will let the check
follow the remaining production imports.
[Segment persistence](../../packages/session-runtime/segment-persistence.test.ts) ·
[Managed rollover](../../test-support/integration/session/segment-rollover.test.ts) ·
[SSH records and reconnect](../../apps/cli/cmd/remote/remote-runtime-workflows-records-reads.test.ts)

Workflow owns command observations, outcome identity, observation redaction, the local write queue, the Project
metrics journal, its recording and history boundaries, and durable export bookkeeping through
`@runwield/workflow/metrics`. Native hosts and Session Runtime choose what to invoke and signal command phases.
Session Runtime reads committed Plan evidence for native outcome and model usage capture. Workflow captures outcomes
from native Sessions and checkout attempts, including implementation checkpoints and confirmed publication. Plans retains
publication delivery receipts and observation coverage. The boundary check traces the metrics, implementation checkpoint,
publication runtime, and Langfuse exporter entry points independently. The application owns package approval, destination
consent, scheduling, worker dispatch, and the Usage report. Command observation tests run in Workflow. Installation, journal, Claude CLI, and Workspace integration
tests run from their application owners. [Workflow metrics](runwield-package-architecture/langfuse-exporter.md#workflow-metrics)
· [Workflow outcomes](runwield-package-architecture/langfuse-exporter.md#workflow-outcomes)
· [Metrics exporter contract and ownership](runwield-package-architecture/langfuse-exporter.md)

Moving [command observations](runwield-package-architecture/langfuse-exporter.md#command-observations) into Workflow
removed one Session Runtime direct production reference to root `src/` after the [December 5 checkpoint](#migration-status).
At the December 5 main checkpoint `db590c0b9`, Session Runtime had 31 direct production references into root `src/`
and Workflow had nine. Moving [confirmed publication observations](runwield-package-architecture/langfuse-exporter.md#workflow-outcomes)
into Workflow removes two of its nine references.

For the app move, relocate the remaining command, presentation, and process entry points to `apps/` with
their tests and assets. Update build, packaging, and release paths. Verify the compiled CLI, `wld --mode acp`
over stdio, the TUI, Workspace, and Connect through their shipped entry points. Verify bundled assets after
moving the executable and check that release packages resolve the new paths. The app move is complete when
those checks pass and root `src/` is gone.

### CLI application

[`apps/cli/cli.ts`](../../apps/cli/cli.ts) selects how `wld` runs. It handles private process entry points,
selects ACP stdio for `wld --mode acp`, and dispatches positional commands or starts the interactive Router.
The [command registry](../../apps/cli/cmd/registry.ts) declares which commands each surface can use. The TUI and
Workspace also use the registry for slash commands. The [ACP command](../../apps/cli/cmd/acp/index.ts)
connects stdin and stdout to the ACP server. The command names, arguments, and executable name stay the same.

### Self-hosted Plan Server

The [Plan Server](../../apps/plan-server/remote-server.ts) serves encrypted Shared Spaces. It owns the
[HTTP routes](../../apps/plan-server/routes/remote-api.ts), [SQLite storage](../../apps/plan-server/server/remote-db.ts),
and [browser review](../../apps/plan-server/react/RemotePlanReview.tsx). CLI and desktop clients can use the
[Plans collaboration protocol](../../packages/plans/plan-server.ts). The server stores encrypted revisions and
capability hashes. Reviewers open `/p/<spaceId>`; their browser reads the capability and decryption key from the link fragment.

The [runtime build](../../scripts/build-plan-server-runtime.ts) packages the server with the shared Astro renderer and
browser assets in `dist/plan-server/`. The server can run with the existing SQLite database and share URLs.

### TUI application

The [TUI](../../apps/tui/chat-session.ts) owns interactive startup, terminal rendering, prompts, and the
[remote terminal view](../../apps/tui/remote-view-entry.ts). The [`wld` dispatcher](../../apps/cli/cli.ts)
selects the mode. Router, Resume, and Onboard use the [interactive Session port](../../apps/tui/interactive-session-port.ts).
Load Plan and Plans Pull can start the TUI directly and use its Session-ready callback to continue the Plan operation.
Session Runtime owns Session state, and Workflow owns transitions. The [Golden scenarios](../../apps/tui/golden-scenarios) exercise the app through its terminal harness.

## Tools registry

`@runwield/tools` exports one runtime value, `toolRegistry`. It exports `ToolRegistry`, `ToolName`, `ToolEntry<Name>`, and `ToolParameters<Name>` for typed consumers. The package also exports the results its operations produce, such as `TriageOutcome` and `PreparedInterview`. Adapters own the results of live execution, including delegate session details and Pi result envelopes. The registry owns membership of the RunWield tool set and the ordered list of bundled extension tools used for session prompts. Agent permissions, Pi-provided tools, and tools discovered through an MCP connection stay with their respective hosts. [Package entry point](../../packages/tools/index.ts) · [Registry interface](../../packages/tools/registry.ts)

| Operation                        | Caller gets                                                                                                                                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolRegistry.list()`            | Names of all registered tools, including tools whose schemas depend on session context.                                                                                                                                                  |
| `toolRegistry.list("extension")` | Bundled extension names in prompt order.                                                                                                                                                                                                 |
| `toolRegistry.has(name)`         | A membership check that narrows an external string to `ToolName`.                                                                                                                                                                        |
| `toolRegistry.get(name)`         | The typed entry for that name. A fixed tool exposes its model-facing schema and metadata under `definition`. Completion and delegation entries expose `define(...)`, taking the report variant or the host's authorized modes and roles. |

Tool operations live on the entry that owns them. For example, the interview entry validates questions with `prepare`, and the triage entry returns a JSON report that a worker can save or an interactive session can route. Adapters bind tool definitions to live resources. The Plan Store still checks revisions before writing a Plan. Repository lint enforces imports through declared package entry points.

```ts
import { toolRegistry, type TriageOutcome } from "@runwield/tools";

const report: TriageOutcome = toolRegistry.get("triage_report").report({
    routingIntent: "INQUIRY",
    complexity: "LOW",
    summary: "Explain how a worker resumes.",
});
```

For the same report, check all three boundaries:

1. Calling the function twice with the same fields yields the same JSON. No agent lookup, IO, metric, event, or
   transition occurs inside the function. Reject `FEATURE` as a routing intent or classification. Accept it as a work kind for `PLANNED_CHANGE`. Preserve access to historical saved Plans in the Plan reader.
2. An interactive TUI, desktop session, or ACP session can pass the report to the existing workflow routing
   operation. Its session binding updates context, records the metric, emits the status/event, and switches agents
   exactly as the current mode requires. The Pi binding preserves its tool envelope and turn termination behavior.
   Desktop may request this through ACP. One shared workflow owner implements the routing policy.
3. The target factory worker returns the same JSON inside its ACP operation result. The factory prototype lives outside this main-based extraction. A recipe requesting a GitHub comment
   feeds the saved result to the existing publisher and returns its receipt. A retry reuses that receipt. Agent
   switching and comment publication are consumer decisions. Current Connect callers also retain the same
   normalization for reports supplied by external hosts.

### Tools independence

A consumer can import the registry and use a tool's input checks and result preparation without opening a Session. For example, a caller can validate a `code_batch` request, run the reads using its own adapter, and ask the same registry entry to assemble the ordered report. The `memory` entry prepares scoped requests. Its adapter resolves the project collection and contacts the memory service.

The host still authorizes delegation, opens files, runs commands, and persists workflow decisions. Workflow checks review findings against its ledger. TUI and Workspace share the list of tool calls to expand in Session history. That presentation list includes the historical `slicer_finalize` name so older transcripts keep their appearance.

The package boundary check starts with Tools. It follows imports, re-exports and type references across workspace packages and reports the path when a dependency reaches root `src/` or forms a package cycle. Each later independence change adds its package to the same check. [Boundary check](../../scripts/check-package-boundaries.ts) · [Registry](../../packages/tools/registry.ts) · [Session history presentation](../../packages/workflow-presentation/workflow-tools.ts)

## Agents registry

`@runwield/agents` exports `agentRegistry`, the shared `AgentRegistry` for local, packaged, and managed sessions.
Prompt loading and synchronous presentation lookups share cached display names and busy labels for the same
personal directory and project checkout. Loading a role refreshes its presentation metadata for that scope.
`createAgentRegistry()` creates a registry with its own in-memory caches. The Session-free Validation host keeps its own presentation cache,
so a prior Session lookup does not determine the label it reads on its first lookup. Each instance resolves
the active personal directory at lookup time and uses the same bundled assets.
[Package entry point](../../packages/agents/index.ts) · [Registry contract](../../packages/agents/registry.ts)

| `AgentRegistry` member                                                                        | Result                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ids.primary`, `ids.isolated`                                                                 | Stable primary and isolated definition IDs. Some isolated definitions share a runtime name.                                                                                                                   |
| `get(name, projectRoot?)`                                                                     | The effective role with its role instructions, composed system prompt, display metadata, model preferences, tool names, delegation modes, and Bash selectors. Connect can return the role instructions alone. |
| `list(projectRoot?, visibility?)`                                                             | Effective, sorted roles. The default visibility is `selectable`. Pass `"all"` to include workflow-only roles.                                                                                                 |
| `listNames(projectRoot?)`                                                                     | Top-level definition names, including workflow-only roles, without loading prompts.                                                                                                                           |
| `normalizeName(name)`                                                                         | The canonical filename-derived name, or an error for an invalid name.                                                                                                                                         |
| `displayName(name, projectRoot?)`, `busyLines(name, projectRoot?)`                            | Presentation metadata from the cache or definition files.                                                                                                                                                     |
| `isWorkflowOnly(name, projectRoot?)`                                                          | Whether the effective role is unavailable for manual selection.                                                                                                                                               |
| `selectTools(agentTools, toolNames?, customToolNames?)`                                       | Tool names after applying the requested narrowing, retaining universal tools, and adding custom tools. The session binds those names to implementations.                                                      |
| `getBundledDefinitionsPath()`                                                                 | A readable path to bundled reference documents. The registry materializes and repairs the local copy.                                                                                                         |
| `delegation.listRoles()`, `delegation.resolve(authority, role?)`                              | Supported roles, or the effective authority and isolated definition ID for the requested delegation.                                                                                                          |
| `isolated.load(id, options?)`, `isolated.toolCeiling(id)`, `isolated.displayNameFallback(id)` | The selected worker's definition, declared tool ceiling for a bare prompt, or display fallback. The caller owns execution, parent permissions, and background-work policy.                                    |

```ts
import { agentRegistry } from "@runwield/agents";

const router = await agentRegistry.get(agentRegistry.ids.primary.ROUTER, projectRoot);
// An interactive session uses router.systemPrompt. Connect can present router.rolePrompt.
```

Primary definitions load in bundled, personal, then project order. Prompt text appends unless a layer declares
`promptOverride: true`. Shared practices resolve through the same layers. A role's protected tools and the universal
session naming tool keep their existing behavior. A local override can supply a custom role. The optional
`projectRoot` identifies the checkout for a particular session or run. Omitting it uses the bundled and personal
layers. In a managed session, the connection activates its verified personal mount once. The registry observes
that same scope for subsequent lookups.

Isolated workers keep their existing definitions. Most use a bare workflow prompt with a fixed tool ceiling.
The feedback engineer uses a full agent definition. Reviewer discovery and verification use distinct prompts.
Filtering what a child can actually execute still belongs to the host. Changing which worker prompts users may
override or tuning them for unattended work would change the product and needs a separate decision.

The private `@runwield/parsing` workspace holds the Markdown front-matter and shell-selector parsers that the
registry shares with existing Plan and Bash code. The private `@runwield/bundled-assets` workspace holds file
materialization and repair used by Agents and bundled skills. Agents chooses the local cache
`~/.wld/bundled-agent-definitions` when a consumer requests a readable copy. `@runwield/resources` owns the
shared home lookup and the active personal mount's access checks.

### Agents independence

Session Runtime, Workflow routing, and interactive application callers import the shared registry from the Agents package. CI follows the Agents package's imports and type references and checks its dependencies for cycles. The packaged CLI qualification reads the bundled Router and applies both personal and project overrides after the executable has been moved. [Public entry point](../../packages/agents/index.ts) · [Package qualification](../../scripts/check-bun-package.ts)

## Projects registry

Workspace and a factory worker can import `projects` from `@runwield/projects`. A checkout path selects the
directory to inspect or admit. The package locates the active account, Git metadata, Core identity record and
Workspace database. Opening registrations takes no arguments. Close the registry when the caller finishes.
[Public exports](../../packages/projects/index.ts) · [Registry](../../packages/projects/registry.ts)

| Consumer operation                                                | Contract                                                                                                                                                                                                                               |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects.checkout.inspect(path)`                                 | Read existing identity, report a fresh checkout, return candidates that require a clone decision, or explain invalid evidence. Inspection leaves the checkout and account home untouched.                                              |
| `await projects.checkout.admit(path, options?)`                   | Establish or recover Core identity. An existing result includes the stable project, repository and checkout IDs. A clone can require an explicit choice before admission completes.                                                    |
| `await projects.checkout.admitRegisteredGitCheckout(path, owner)` | Admit a checkout found in Git’s inventory. Projects checks the exact root, Project, and repository before and under the identity lock. It can assign a checkout ID to an attached worktree without binding a fresh or foreign Project. |
| `projects.registrations.open()`                                   | Open the current owner's existing SQLite registration database. The registry exposes `register`, `list`, `get`, `relink`, `getHealth`, `setStatus`, `requireActiveRoot`, `listRootEvidence`, `remove` and `close`.                     |
| `projects.home` and `projects.launch`                             | Resolve an owner from project and repository IDs, open an existing project without a local checkout, and scope operations to the verified execution account or remote owner.                                                           |
| `projects.storage` and `projects.directory`                       | Resolve established Session storage and checkout history, guard against reusing another project's root, and apply existing directory confirmation rules.                                                                               |

### Projects independence

The standalone registry opens the personal SQLite database. When Workspace already holds an owner coordination connection, its `store.projects` binds the same registration operations to that connection. Both entry points use the Projects package for identity, registration, status, and relinking. Resources owns the shared database migrations. Runtime entry owns the authorization to repair relocated Git submodules. [Registry contract](../../packages/projects/registration.ts) · [SQLite registration tests](../../packages/projects/registration.test.ts)

The package boundary check covers Projects and its tests. Tests in the package exercise the real identity files and SQLite store. The remaining Session and Workspace integration tests exercise their own behavior through that registry.

### Project runtime entry

`@runwield/project-runtime` exposes `enter(checkout: ProjectIdentity): Promise<ProjectRuntimeLayout>` to code that needs to prepare an admitted checkout for a write. Projects supplies the identity. Runtime verifies it, recovers interrupted storage migrations and returns the locations for the primary and selected checkouts. An interrupted Plan write uses the store's journal to retain its operation ID across a retry. Plans owns that operation and its retry.

Commands that start with a directory resolve identity through Projects before entering. Passive reads inspect storage without entering. A factory worker uses the same project-bound Plan store contract as Workspace.

Runtime uses Workflow's private publication format to validate saved attempts during registry inspection and storage recovery. The format contains the saved schema, phases, and evidence checks. It uses Plans' private storage format for Plan IDs, frozen publication references, and copy policy. These dependencies give Runtime the validators without loading either domain's operations. Workflow owns phase transitions and publication decisions. Consumers still use the existing Plans and Workflow entry points. [Publication state machine](../adr/015-proof-bearing-publication-state-machine.md)

### Project Runtime Git port

Workflow and its hosts use `createGitPort(): GitPort` from `@runwield/project-runtime/git-port` for
Git subprocess calls. `branchHead` resolves a local branch and `isAncestor` checks whether its tip
contains a supplied commit. `captureTree` captures tracked changes and non-ignored untracked files
without changing the Git index. `diffTrees` compares a baseline tree with a later tree, and
`diffAgainstTree` compares a baseline tree with a fresh snapshot of the working tree.

Real Git tests cover the branch and snapshot operations. Worktree preparation, integration, and
cleanup belong to Project Runtime's checkout contract. Workflow owns validation and publication
decisions. [Git port](../../packages/project-runtime/git-port.ts)

### Project Runtime worktrees

Execution hosts and Workflow use `openCheckoutWorktrees(checkout: ProjectIdentity): CheckoutWorktrees`.
Runtime owns the relationship between a reserved attempt, its registered worktree, and its physical Git checkout.
TUI, Desktop and Factory use the Project-bound Workflow contract.

Opening or inspecting a handle is passive. A mutation verifies the admitted Project, repository, execution account and
checkout. Runtime resolves its paths and acquires its locks. A remote execution host opens the handle on the machine
running Git. In-place execution uses the existing Workflow path. `enter(checkout)` remains the storage preparation
and migration operation.

| Operation                                               | What the caller supplies                                                                                                                                                                | What the owner returns or commits                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inspect()`, `activity(planIds)`                        | The bound checkout, with stable Plan IDs for a batch                                                                                                                                    | Registry health and recorded checkouts, or one snapshot of matching attempts in this repository. Older records with incomplete identity remain diagnosable.                                                                                                        |
| `forAttempt(attemptId)`                                 | The saved attempt ID from Workflow’s preparation journal or the execution reservation held by Plans                                                                                     | A handle for that reservation. Its `read()` returns the recorded checkout or absence. `inspectGit()` checks the actual path, branch and base against the record.                                                                                                   |
| `prepare(request)` on an attempt                        | Stable Plan ID, name for display, planning or execution purpose, target branch, and any explicit host checkout settings                                                                 | A usable checkout and base commit/tree. Runtime owns the registry and Git steps and reopens the same reservation on retry. Starting execution promotes the same planning worktree and pins its base. A delayed planning retry cannot demote it or change the base. |
| `syncPlanning(change)`                                  | The current planning attempt and a typed Plan rename or base update with its observed identity                                                                                          | A refreshed planning snapshot. An execution attempt keeps its pinned identity and base.                                                                                                                                                                            |
| `recordOutcome(outcome)`                                | The expected attempt and the execution or validation outcome accepted by Workflow                                                                                                       | The updated registry status and corresponding execution evidence. Matching retries return that outcome.                                                                                                                                                            |
| `checkpoint(request)`                                   | The phase and its inputs. Preparation records the baseline. Implementation includes the report or commit description. Publication identifies the approved artifact copies.              | Commit and tree evidence from the bound checkout. A settled retry returns its recorded evidence and preserves later edits. A legacy completion without a recorded commit can return no commit.                                                                     |
| `inspectIntegration(candidate)`, `integrate(candidate)` | The sealed commit and target expected by Workflow                                                                                                                                       | The current Git merge risks, a completed merge with target evidence, or a repair request for the preserved merge checkout. A changed candidate or target goes back to Workflow for a decision.                                                                     |
| `recreate(request)`                                     | The confirmed old attempt, replacement reservation, and recorded base                                                                                                                   | A replacement checkout. Runtime records which Git steps finished and checks both identities on retry before removing or creating anything.                                                                                                                         |
| `recover()`, `cleanup(decision)`                        | The bound attempt. Cleanup carries verified publication evidence, explicit abandonment, or the user’s separate confirmation to remove the checkout after a User Verified Plan is saved. | Recovery reconciles a provable interrupted Git or registry write. Cleanup reports removed, retained or blocked resources with a reason. The physical attachment and required evidence are rechecked before deletion.                                               |

The checkout handle selects attempts by their durable reservation ID.

```ts
interface CheckoutWorktrees {
    inspect(): Promise<WorktreeRegistryInspection>;
    activity(planIds: readonly PlanId[]): Promise<ReadonlyMap<PlanId, WorktreeSnapshot>>;
    forAttempt(attemptId: string): CheckoutWorktree;
}

interface CheckoutWorktree {
    read(): Promise<WorktreeSnapshot | null>;
    inspectGit(): Promise<WorktreeGitInspection>;
    prepare(request: PrepareWorktree): Promise<WorktreeSnapshot>;
    syncPlanning(change: PlanningWorktreeChange): Promise<WorktreeSnapshot>;
    recordOutcome(outcome: WorktreeOutcome): Promise<WorktreeSnapshot>;
    checkpoint(request: WorktreeCheckpoint): Promise<WorktreeCheckpointResult>;
    inspectIntegration(candidate: WorktreeIntegrationCandidate): Promise<WorktreeIntegrationRisk>;
    integrate(candidate: WorktreeIntegrationCandidate): Promise<WorktreeIntegrationResult>;
    recreate(request: WorktreeReplacement): Promise<WorktreeSnapshot>;
    recover(): Promise<WorktreeRecoveryResult>;
    cleanup(decision: WorktreeCleanupDecision): Promise<WorktreeCleanupResult>;
}
```

For the methods above, the attempt snapshot contains the attempt and Plan IDs, purpose and status, execution
directory, branch, and recorded base. A checkpoint result contains the outcome, commit when known, and tree when
observed. A completed integration identifies the target and its before/after commits. A merge conflict returns the saved integration identity and the directory where the host must repair it, which may be a detached merge worktree. Passing that identity back to `integrate` resumes the same repaired candidate. Runtime verifies the target and the repair before committing the integration. Cleanup reports the worktree
and branch dispositions separately. Canceling removal after User Verified keeps the checkout. Confirming removal keeps branches with unmerged commits. The host needs the execution directory to run tools. App consumers keep no
copy of the registry or Git evidence to drive their next transition.

**Ownership.** Projects admits identities. Plans owns the reviewed input and its durable attempt reservation.
Workflow chooses the execution, validation and publication transitions and owns the publication receipt.
Runtime owns Git worktrees and their registry. Its filesystem driver can compare and persist a Workflow-owned
publication revision alongside the registry entry using the existing owner-managed format. The Workflow publication
adapter owns that transaction. A planning refresh uses the Plans-owned document format to merge reviewed text against its previous base. Ordinary consumers never write arbitrary entry patches or submit a publication phase
to the worktree API. The execution host retains its Git hosting credentials and performs external push or PR actions.

**Compatibility and verification.** Preserve current registry layouts, retained checkouts and pre-registry legacy
attempt recovery. Exercise a passive read on an empty repository, two worktrees for one Project, an interrupted
creation, a repeated checkpoint after unrelated edits, a repair in the retained merge worktree, and publication cleanup after a host crash. Also exercise
an unattached or replaced worktree, ambiguous legacy identity, a dirty checkout, and an unmerged branch. Recovery may repair a moved checkout or adopt a stable Plan ID only from verified Git and Plan evidence. Preserve
the existing conflict, preservation and user-confirmation behavior for those cases. The personal driver uses the
existing registry and real Git. A database-backed Workflow still delegates physical worktree operations to its
execution host. [Host contract](../../packages/project-runtime/worktrees.ts) · [Registry storage](../../packages/project-runtime/registry-driver.ts) · [Publication owner](../../packages/workflow/publication-runtime.ts)

### Project identity and status

Projects owns one opaque `ProjectId` for each logical project. Workspace URLs, Plans, Sessions, Usage and
default Memory collections reference it. Future factory runs will use it too. Projects assigns a cryptographically
random UUIDv4 on admission. Repository and checkout IDs distinguish clones and worktrees within a project.
The current Workspace is personal. A hosted deployment will need tenant membership and permission checks.

An explicit registration resolves an existing project or admits a new one and returns its non-null
`projectId`, including for a project with zero Plans. Inspection and listing stay read-only. A clone with
ambiguous ownership requires the existing link-or-create decision. Relinking verifies the destination's
identity and retains the ID across a move. Removing a Workspace registration removes that registration;
reopening the same admitted project recovers its original ID.

New registrations start with `status: "active"`. The registry accepts `setStatus(projectId, "active" | "inactive")`.
Deactivation pauses Workspace access to project content and leaves the underlying project, Plans and Sessions intact.
Directory health is independent: an active project can have a missing checkout, and its settings remain available.

The personal Workspace uses canonical IDs in new links. Old registration URLs can expire. Its SQLite driver
retains historical row keys for foreign keys and reconciles existing registrations with admitted identities.
File-backed Sessions resolve old storage locators internally and expose the canonical project ID. Memory uses
that ID for its default collection. An explicit personal Memory binding can still select a shared collection.
Earlier Mnemoteca collections remain accessible by their original names. To adopt one explicitly, export it
with `mnemoteca export --name <old-name> -o memories.jsonl` and import it once with
`mnemoteca import memories.jsonl --name <project-id>`.

Workspace also uses pairing and device state in the owner database. Its coordination service binds the registry
to the same connection through `@runwield/projects/owner-coordination`. Independent consumers use the default
opener. The owner database migrates existing registrations in place. Git and non-Git checkouts keep their existing identity formats. A multi-host
identity service and tenant authorization remain separate work.

The private `@runwield/session-files` package contains the Session-owned reader used to discover existing
writer locks during checkout admission. The Session store uses the same file evidence for recovery.
This shared reader lets a worker open Projects without loading the Session runtime. The existing Session store
continues to own manifests, restoration, writes and writer lifetime.

## Plans document and lifecycle contract

The `plans` export from `@runwield/plans` provides in-memory operations. The store uses the document codec during
authoring. Workspace uses the lifecycle rules to show the actions available for the current status.
[Package entry point](../../packages/plans/index.ts)

| Operation                                            | Result                                                                                                                                                     |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plans.documents.parse(markdown)`                    | Reads the front matter and body using the existing saved-Plan rules, including historical classifications.                                                 |
| `plans.documents.create(body, fields)`               | Builds Markdown with normalized front matter.                                                                                                              |
| `plans.documents.revision(markdown)`                 | Returns the existing content revision used by the store for optimistic concurrency.                                                                        |
| `plans.identity.parse(value)` and `isValid(value)`   | Normalize a stored Plan ID or check whether a string is already canonical. IDs remain scoped to the Project. Historical non-UUID Plan IDs remain readable. |
| `plans.lifecycle.actionsFor(status, fields)`         | Returns available manual actions and reasons for blocked actions.                                                                                          |
| `plans.lifecycle.changesFor(event, status, details)` | Checks the given event and status and returns the metadata changes in memory.                                                                              |

### Project-bound Plan lifecycle

Apps bind the lifecycle and store to the same Project. Use `openProjectPlanLifecycle(projectId, options?)`
from `@runwield/plans/project-lifecycle` for named events, decisions, archive, and restore.
Commands and Workflow use `checkoutPlanLifecycle` from the same Plans entry point for a checkout-bound
handle, passive observation, and transitions. Workflow owns execution attempts and publication receipts.
[Project and checkout Plan lifecycle](runwield-package-architecture/project-plan-lifecycle.md) ·
[TypeScript entry point](../../packages/plans/project-lifecycle.ts)

An acknowledgement identifies the generation the store committed. Replaying a retained operation after losing its
reply returns its original outcome, even if another writer has since changed the Plan. A fresh transition checks its
observed revision against the current Plan. Screens read current content through the project-bound store. Over SSH the running process commits the change to the mounted store.
The same lifecycle contract applies to a future PostgreSQL driver.

Plans binds each displayed version to its original reviewed source. For a Sequence that source includes every member.
The private live Session connection can carry the source between same-account host processes. A browser submits its
decision through its existing interaction. The lifecycle checks the reviewed source and records the decision. Existing
owner receipts handle managed retries. If the Session ends after the owner commits, Workspace can confirm the original
individual or Sequence answer through a read-only lookup. Plans checks the displayed revision, answer digest, and
saved result for that operation. Older receipts without this evidence require reopening the review.
History, storage paths, and commit coordination belong to the owner.
[Retained review versions](../../packages/plans/retained-plan-review.ts) · [Checkout Plan review decisions](runwield-package-architecture/checkout-plan-review.md)

Plans captures the reviewed documents and workflow evidence under the family lock. It commits an individual
decision or the entire Sequence, and records the evidence needed to recognize an interrupted write. Recovery checks
the durable journal against the stored documents and controller state before completing or rolling back the operation.
A retry preserves a file that someone edited after the decision. A reconnect reads the committed decision from the same mounted store. Plans rechecks the admitted checkout. The host delivers the Session handoff after the commit. Plans reads the admitted
worktree evidence through Project Runtime while capturing the Sequence.
[Individual decisions](../../packages/plans/individual-review.ts) · [Sequence decisions](../../packages/plans/sequence-review.ts) ·
[Recovery journal](../../packages/plans/transition-journal.ts)

Plans owns the comparison between the displayed review and the current input. All review surfaces keep the original
review usable across bookkeeping writes and check the Plan, required documents, family, execution policy and
workflow evidence when accepting the decision.
The personal Plan package owner records consecutive bookkeeping generations in
`.wld/projects/<projectId>/internal/plan-packages/review-continuity/<planId>.json` under the owner's home. The record
binds its range to the exact committed metadata bytes, so an older managed SSH capture can remain valid without
rewriting its retained input. If the review predates the continuity record, the owner needs its original generation.

Explicit refresh reads the current Plan or regenerates the code diff. Workspace carries the version each tab displayed
through to the owner. A Sequence version includes the parent and all displayed children.

A submitted individual or Sequence review carries a reference to the displayed decision. Plans verifies the original
answer against the owner's receipt and result before returning the handoff. Recovery can finish an accepted Sequence
journal whose final receipt was interrupted. A reference alone does not authorize work.

The Session records the reference before asking Plans to commit. When the Session resumes, Workflow uses the saved
action and the original readiness or execution attempt. Workspace acknowledges a final decision after Plans accepts it.
Attached individual review uses the same owner and keeps the external host responsible for dispatching its worker.
Approve for Later permits readiness only. Older decisions without verifiable authorization require an explicit Run.

[Checkout Plan publication](runwield-package-architecture/checkout-publication.md) holds the checked host scope, freezes Plan input and copy policy, and records delivery settlement through the admitted personal store. [Plan publication recovery](runwield-package-architecture/publication-recovery.md) describes how Plans settles imported delivery using Project Runtime observations.

## Project-bound Plan Store

Open `openProjectPlanStore(projectId, options?)` from `@runwield/plans/store`. Plans assembles every operation
and collection behind one owner binding. Workspace can supply its active registry and a worker can supply
the identity admitted by Projects. The SSH launcher supplies the owner's mounted root at startup. An ordinary remote shell can select that root explicitly. Both use the same filesystem driver as local `wld`. Opening a handle inspects the registration without creating or migrating it. Each use rechecks
the Project and personal owner. Mutations run their existing admission and preparation. [Store contract](../../packages/plans/store.ts) ·
[Store binding](../../packages/plans/project-store-binding.ts)

| Property or operation                                                                                                         | Result                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectId`                                                                                                                   | The Project ID verified by the bound handle.                                                                                                   |
| `list()`                                                                                                                      | Active Plan documents and per-document diagnostics. Older checkout documents can appear without IDs.                                           |
| `read(planId)`, `readArchived(planId)`                                                                                        | The active or archived document for the exact durable ID, with its logical reference and revision.                                             |
| `create(input)`, `revise(planId, input)`, `editBody(planId, input)`                                                           | The committed document and its revision. Create assigns the Plan ID. Revisions and prose edits check the observed revision.                    |
| `history.list(planId)`, `history.read(planId, version)`, `history.restore(planId, version, expectedRevision)`                 | The current revision and milestone catalog, the frozen version documents, or the new revision after restoring.                                 |
| `artifacts.read(planId, name)`, `artifacts.save(planId, name, body, expectedRevision?)`                                       | The Epic artifact's Markdown, logical reference, and revision. Read returns `null` for an absent optional artifact.                            |
| `artifacts.findManualQaSection(epicPlanId, childPlanId)`, `artifacts.appendManualQaSection(epicPlanId, childPlanId, section)` | Whether the child section exists or whether the append recorded it or found it already present. Both return the checklist's logical reference. |
| `workRecords.list()`, `workRecords.read(recordId)`, `workRecords.create(input)`                                               | All Work Record documents, one document or `null`, or the persisted record with its assigned ID and filename.                                  |
| `publicationCopies.read(reference)`                                                                                           | The exact Markdown and destinations frozen for a sealed publication reference.                                                                 |

Checkout hosts import `checkoutPlanStore` from `@runwield/plans/checkout-plan-store`. Both entry points return
the same [checkout handle](../../packages/plans/checkout-plan-store.ts) and reuse the Project store's operation
binding. Applications that already have a Project ID continue to open the [Project store](../../packages/plans/store.ts).

| Checkout operation                                                                                                     | Contract                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open(cwd: string): CheckoutPlanStore \| undefined`                                                                    | Inspect the checkout or current personal owner. An unadmitted checkout returns `undefined`. Opening does not register, migrate, repair, or write Project state. |
| `admit(cwd: string): Promise<CheckoutPlanStore>`                                                                       | Run ordinary local Project admission for a deliberate authoring request, then open the resulting owner.                                                         |
| `editBodyWithHash(planId: PlanId, input: EditProjectPlanBody, expectedBodyHash: string): Promise<ProjectPlanDocument>` | Check the observed revision and body hash in the canonical edit and return the committed generation.                                                            |
| `resolveHistoryPlan(reference: string): Promise<PlanId>`                                                               | Resolve the history command's exact ID or Plan name in the bound Project.                                                                                       |
| `resolveAuthoredPlan(reference: string, expectedPlanId?: string): Promise<ProjectPlanDocument \| undefined>`           | Find active authored content by name, using the exact observed ID when supplied.                                                                                |
| `author(input: PlanAuthoringInput, expectedPlanId?: string): Promise<ProjectPlanDocument>`                             | Create new content or revise the expected authored Plan at its observed revision.                                                                               |
| `withWorkflow<Result>(planId: PlanId, name: string, operation: (cwd: string) => Promise<Result>): Promise<Result>`     | Check the active Plan's ID and name before entering its workflow under the bound Project owner.                                                                 |

The checkout entry is limited to command, authoring, and presentation hosts and their tests. All live reads,
review, and body edits use the package in the admitted personal store, including during an imported attempt.
Display keeps healthy Plans beside document diagnostics. Direct lookup requires the durable ID, including for
older Sequence IDs. The reads leave checkout files, controller state, and Git refs untouched. Managed SSH uses
the initiating owner's store. [Active catalog](../../packages/plans/active-plan-catalog.ts)

### Checkout Plan submission

Hosted and attached `plan_written` enter through [`@runwield/plans/checkout-plan-submission`](../../packages/plans/checkout-plan-submission.ts).
Plans binds document operations to the admitted package. This does not admit a code attempt. The hosted tool presents review
and records the Session association. The attached coordinator validates execution policy and records the submitted
version for a later review.

| Intent                                | Interface                                                                   | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read saved prose before revising      | `readPlanSubmissionRevision(cwd, name, options)`                            | Resolve the active authored Plan in the checkout’s Project. Check `expectedProjectId` and the exact `expectedPlanId` when supplied. Return the saved `name`, `body`, and `revision` together. Return `undefined` when no Project is admitted and no Project ID is required, or when a name-only lookup finds no authored Plan. A required Project ID must match. In the bound Project, a required Plan ID must identify an existing Plan with the requested name. The read leaves Project state and review untouched and does not enter the workflow. |
| Select and optionally author the Plan | `withPlanSubmission(cwd, reference, options, run)`                          | Canonicalize the name and check the optional `expectedProjectId` and `expectedPlanId`. With `requirePlanningStarted`, check the selected planning checkout before authoring. `prepareAuthor` supplies optional prose and the observed revision. Prose authoring requires the canonical Project owner. Invoke the host operation inside the admitted workflow or verified retained source. Return `undefined` if the active document is absent.                                                                                                        |
| Use the selected Plan                 | `document.plan`, `document.planId`, `document.cwd`, `document.documentRoot` | Provide the selected document snapshot and any durable ID, plus the directories used for workflow and review presentation.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Reread before a write or review       | `document.readPlan()`                                                       | Read the current document from the same source. Check its bound ID or, for an anonymous retained Plan, the exact observed or saved revision.                                                                                                                                                                                                                                                                                                                                                                                                          |
| Associate the Plan with review        | `document.identifyForReview()`                                              | Check the selected identity or exact anonymous revision before preparing controller bookkeeping under the owning lock. Bind the operation to the durable ID and return the Plan front matter.                                                                                                                                                                                                                                                                                                                                                         |
| Prepare the complete Sequence         | `document.prepareSequenceReview(inputs?)`                                   | Check the admitted parent before preparing member identities and child policy. Hold the retained catalog and member locks through preparation and snapshot capture. Bind the selected Plan to the parent ID before returning the tabs.                                                                                                                                                                                                                                                                                                                |
| Save definition fields                | `document.saveDefinition(changes, before?: DefinitionSnapshot)`             | Check Plan identity and revision against the initial or supplied snapshot. Recheck the retained Project and its admitted checkouts before runtime entry and verify the selected document checkout under the write lock.                                                                                                                                                                                                                                                                                                                               |
| Record the submitted version          | `document.submitDefinition(changes): Promise<SubmittedPlanVersion>`         | Save against the initial snapshot with the same owner checks and ensure the durable ID when needed. Return the Plan ID and document and controller revisions produced by the write.                                                                                                                                                                                                                                                                                                                                                                   |
| Reopen changed review                 | `document.reopenReview(snapshot: ReviewSnapshot)`                           | Apply the named lifecycle event using the observed status, ID, and revision. Require the bound Plan ID when reopening the selected Plan. Enter a Sequence member's workflow when reopening it from a package-backed parent.                                                                                                                                                                                                                                                                                                                           |

Plans owns package selection and request read scope. `checkoutPlanAccess.withAccess` and `withWorkflow` do not
prepare code execution. Deliberate execution entry uses `withExecution` or `resumeAttempt`. [Checkout Plan access](runwield-package-architecture/checkout-plan-access.md)

Plan location inspection reads the package. Only deliberate execution recovery can check Git evidence and ask
Project Runtime to reattach the recorded attempt. [Checkout Workflow Plan locations](runwield-package-architecture/checkout-plan-locations.md)

Plans prepares controller, publication, and sibling dependency facts before deliberate actions. It owns admission
through execution preparation, the reservation of reviewed inputs, and the retained inputs used by execution and
validation. Workflow runs checkout preparation and verification using those records.
[Deliberate workflow preparation](runwield-package-architecture/checkout-plan-locations.md#deliberate-workflow-preparation)

Slicer finalization and repair child authoring use [checkout Epic decomposition](runwield-package-architecture/checkout-epic-decomposition.md).
Plans owns [checkout Epic branch preparation and child delivery routing](runwield-package-architecture/checkout-epic-branches.md).

Plans owns package document reads, editor and review evidence, linked documents, and Session artifact resolution
for local and managed owners. `checkoutPlanUpdates` owns checked document and definition
edits, validation checkpoints, Epic integration reviews and confirmed deviations. The same Plans write driver owns the underlying Markdown and controller updates. `checkoutExecutionDocuments` also checks the exact Plan document for setup recovery and handles formatting-only recovery of an attached publication copy. Workflow owns the setup receipt and its recovery rules, along with publication and revalidation decisions. [Checkout Plan documents](runwield-package-architecture/checkout-plan-documents.md#retained-setup-and-publication-evidence)

Workflow owns [checkout Plan action execution](runwield-package-architecture/workflow-plan-actions.md#workflow-plan-action-execution)
for TUI, Workspace, Session Runtime, and SSH. It checks the caller's evidence against the current Plan generation and
Project Runtime registry. Plans supplies the observation and commits accepted actions through its checkout transaction journal.
[Plan checkout transactions](runwield-package-architecture/checkout-plan-transactions.md)

Workflow composes the [triage displays and Agent handoff prompts](runwield-package-architecture/workflow-prompts.md) from caller-supplied facts. Plans supplies canonical document parsing and approved deviations. Agents supplies role IDs and system prompts.

Plans owns checked archive and restore, Epic family moves and bulk selection for the native CLI and Load Plan.
[Checkout Plan archive contract](runwield-package-architecture/checkout-plan-archive.md)

Plans resolves the saved evidence and execution roots used by Workflow progress and Workspace activity. [Plan workflow observation contract](runwield-package-architecture/plan-workflow-observations.md)

Plans resolves the frozen delivery evidence used by Workflow and Work Record retry.
[Published Plan and Work Record sources](runwield-package-architecture/published-delivery-sources.md)

The Plans filesystem driver owns catalog and Plan locks, revision checks, immutable workflow inputs, controller
evidence, and recovery of package writes and operation receipts. Explicit file or folder import uses selected bytes.
Import retains source and execution evidence without substituting a registered or committed document.

Desktop, TUI, ACP and worker callers use `store.read(planId)` for the same saved document, revision, family, and
controller projection. CLI `resolveSavedPlan` opens the saved package or imports an explicit Markdown path. Neither
opening path requires the original code checkout or queries its registry. The laptop can serve the saved document
without contacting an SSH execution host. The deliberate execution action checks that the original repository,
attempt and checkout still match. [Saved Plan resolution](../../packages/plans/checkout-plan-resolution.ts) ·
[Imported execution and settlement](runwield-package-architecture/publication-recovery.md)

One recoverable transaction transfers the current full legacy controller where needed. Package locks and the original
controller and attempt locks exclude concurrent legacy progress. A durable receipt covers empty state and clears.
Settlement writes package metadata without replacing Markdown. Neither retained input nor optional delivered copies
supply live prose.

The CLI computes checkout-relative paths when it displays archived resources.

An SSH launch binds ordinary `wld` to the mounted personal Plan Store. Local and remote callers use the same create,
revise, history, and lifecycle operations. The store assigns the Plan ID and checks revisions in its normal write path.
[Mounted storage](../adr/017-remote-ssh-local-personal-authority.md#plan-store-access-from-ssh)

The public store and `plan_written` keep their create and revise methods. Plans inspects the local owner and admits
the checkout for authoring, including restoring a missing home registration from its recorded checkout. It resolves
active Plans by stable ID before a revision and checks the expected revision again under the write locks. Typed
authoring, imported Plan saves, and new shared Plan pulls use the same canonical write. [Authoring filesystem driver](../../packages/plans/project-plan-authoring.ts)
· [Local owner inspection](../../packages/plans/local-plan-owner.ts)

Plans owns the canonical operation receipt files and validates the retained operation identity before completion.
The Plans filesystem driver stores individual review outcomes and the evidence used to resume interrupted writes in a
retained checkout. Individual review replays return the original committed revision and the approval fields needed
by the caller, including when reading older result files. Plans also stores Sequence review outcomes and returns
compact decisions at their original committed revisions. Plans uses its transition journal to
settle Sequence receipts and fill in missing child approval fields in older results. The host publishes the full
workflow handoff after the decision commits. Plans stores child authoring results before
publishing the family and replays the original result after the matching receipt completes. Callers receive paths valid for the process running the workflow.
[Operation receipts](../../packages/plans/operation-receipts.ts) · [Sequence decisions](../../packages/plans/sequence-review.ts) · [Recovery](../../packages/plans/transition-journal.ts)

Plans also decides whether a change to reviewed text, definition, or family references reopens approval. Authoring,
document edits, and history restore use the same comparison and commit the review update with the changed data.
Callers comparing a saved review source import `reviewSourceStillMatches` from `@runwield/plans/review-markdown`.
PostgreSQL remains a future driver. [Plan store operations](../../packages/plans/README.md)

Workflow opens retained Git publication copies through `retainedPublicationCopiesForCheckout(root)` in the
[Plans publication-copies entry point](../../packages/plans/publication-copies.ts). Plans compares the sealed
documents with the target, finalizes the delivered copies, and preserves pending checkout edits while Workflow
prepares the publication. Workflow owns the publication decision and its retry state.

### Plan transition recovery

Plans owns [transition recovery](../../packages/plans/transition-recovery.ts) for canonical and retained Plan journals.
Callers supply the checkout or store root. Plans reads documents from the authority that owns the journal. Project
Runtime supplies registry, Git attachment, and commit observations from the repository root. Recovery and attestation
require the saved transition ID to match the journal filename.

| Internal method                                                  | Options                                                                                                                                                                                                                                | Result                                                                                                                                                                                                     |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transitionRecovery.list(projectRoot, options?)`                 | `planName` limits the scan to one Plan and verified Sequences that include it. `diagnostic: true` reads the current layout without adopting legacy storage.                                                                            | The matching journal records.                                                                                                                                                                              |
| `transitionRecovery.reconcile(projectRoot, options?)`            | `planName` uses the same scope as listing. `evidenceProjectRoot` supplies the repository root for a linked checkout journal. `apply: false` inspects without writing or adopting storage. By default, recovery applies proven results. | `closed` contains retired journals. `remaining` contains open journals and explains whether each can close. Each result carries its journal identity, available recovery actions, and any effect verdicts. |
| `transitionRecovery.attest(projectRoot, transitionId, options?)` | The journal ID and an optional user `note`.                                                                                                                                                                                            | `closed` indicates whether the journal moved to the attestation archive. The result includes its `archivedPath` or the reason it could not close.                                                          |

Plan loading and workflow preparation run live reconciliation. Doctor checks use passive inspection. Before a verified
Sequence accepts its decision, recovery restores partially written documents where the saved revisions allow it.
After acceptance, Plans verifies the saved decision and settles its receipt. An interrupted planning refresh checks
the registered Git attachment and the exact before or after HEAD even if Git moved before the registry recorded the
new base. A preparation checkpoint requires the saved commit in the registered attempt. When older journals omit
the branch, the registered attempt and commit provide the evidence.

### Plan Doctor

The CLI and validation supervisor call `planDoctor` from `@runwield/plans/maintenance` with the checkout root.
The CLI owns flags, directory consent, interactive identity choice, and report formatting. The validation supervisor
runs repair before claiming planned-change validation.

| Operation                        | Behavior                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `planDoctor.check(projectRoot)`  | Reads existing runtime layout, Plan packages or checkout documents, retained attempts, journals, and cached Git evidence. It does not admit identity, adopt runtime storage, fetch, or write. Each scan starts with fresh local evidence. Legacy layouts awaiting adoption and layouts blocked by unsafe evidence receive structured findings. |
| `planDoctor.repair(projectRoot)` | Enters the runtime and reconciles issues only where the evidence allows it. This includes recoverable packages, proven journal outcomes, verified stale locks, missing Plan identity, and provable registry drift. It can refresh target refs and check publication evidence. A fresh passive scan reports remaining findings.                 |

Both operations return `DoctorResult` with `issues` and `repaired`. The count covers individual fixes such as closed
journals, removed stale locks, and repaired registry entries. Check always returns zero. Runtime adoption, package
recovery, and registry preparation can change state while the count stays zero. Each `DoctorIssue` carries its kind and
message, with the Plan name, attempt ID, safe repair availability, and recovery guidance where available. Passive
publication inspection accepts applicable saved receipts.
Committed archive copies without pending attempts stay historical. Unclaimed Git artifacts and uncertain recovery
records remain available for inspection. [Plan Doctor](../../packages/plans/maintenance.ts) ·
[Target preparation](../../packages/plans/planning-target.ts)

### Retained planning and Session preparation

CLI, Session Runtime, Workflow, and attached callers use [checkout planning](runwield-package-architecture/checkout-planning.md)
to prepare a planning context. The saved Plan remains in the package. Code checkout preparation and recovery are
separate actions. [Epic sibling scope](runwield-package-architecture/checkout-planning.md#epic-sibling-scope)
describes compatibility for earlier checkout-backed preparation. Project Runtime manages Git and its registry.

### Checkout planning target

Planning and deliberate Doctor repair use `checkoutPlanningTarget` from `@runwield/plans/planning-target`.

| Operation                                            | Behavior                                                                                                                                                                                                                                             |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branchForPlan(attrs)`                               | Returns the saved delivery branch when present, otherwise the Plan's target branch. Reports an error when neither is recorded. `PlanningPlanAttributes` carries these optional branch fields and the Plan's optional stable ID for planning callers. |
| `hasLocalBranch(projectRoot, branch)`                | Checks whether the local branch exists without contacting a remote.                                                                                                                                                                                  |
| `prepareSnapshot(projectRoot, targetBranch)`         | Returns `targetRef`, `baseBranch`, and the commit in `baseRef` for deliberate preparation. Refreshes a configured upstream and can fall back to the existing local branch when the remote target was removed.                                        |
| `prepareChildren(cwd, targetBranch, parentPlanName)` | Enters the primary checkout runtime and returns the Epic's child Plans from the primary checkout on that target or its prepared Git snapshot.                                                                                                        |

### Plan sharing

Apps open one sharing handle for an admitted Project. These five operations cover the maintainer’s review cycle.

| Operation      | What the caller supplies                                   | What the owner returns                                                          |
| -------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `share`        | Plan ID and an optional first-publication server URL       | Saved share, revision, and available access links                               |
| `pull`         | Plan ID                                                    | Local Plan identity, synced revision, and comments from its saved Shared Space  |
| `pullFromLink` | Maintainer link and an optional local name on first import | The imported or refreshed Plan with its revision and comments                   |
| `push`         | Plan ID                                                    | Plan identity, saved server and space, previous revision, and accepted revision |
| `unshare`      | Plan ID and a confirmation callback                        | Cancellation or confirmed removal and local cleanup                             |

The client presents the unshare confirmation. The owner supplies the Plan, server, Shared Space, revision, status,
and whether the space is already gone. It rechecks the approval before deleting the shared copy. The Plan Server
checks the approved Plan, revision, and status in the delete transaction. The owner then clears the matching local
binding and credentials. The local Plan stays available. The callback can be asynchronous.

Reviewer comments, resolving a comment, and closing a review use the Shared Space protocol through the review client.
Project Plan authoring, lifecycle approval, and publication of code to a PR have separate owners.

The personal host exposes `openPlanSharing({ projectId })`. `share(planId, { serverUrl? })` publishes an active Plan.
The owner chooses the configured default or uses the caller’s override for the first share. Existing shares and
pending share attempts keep their original server. An explicit override must match that server.
`pull(planId)` refreshes a shared Plan by exact identity using its saved server and Shared Space.
`pullFromLink(maintainerUrl, { preferredName? })` uses the link’s server and Shared Space to import a Plan or refresh
the matching local binding. A caller can choose a local name on first import. Both pull methods return the local
Plan identity, synced revision, and review comments. The CLI also accepts Plan names and starts Planner or Architect after a pull.
Desktop can use the result directly.

`push(planId)` publishes the edited body to the Plan’s saved Shared Space. The result contains `planId`, `planName`,
`serverUrl`, `spaceId`, `previousRevision`, and the accepted `revision`. Apps can use `share(planId)` when they need
access links. A fresh push requires an edited body and the current remote revision. If the Plan Server accepted a
push and its reply was lost, retrying returns the accepted revision.

The host opens the store for the selected Project. Plans owns the portable connection, encryption, and link protocol.
The Plan store records the remote space and revision. Plans owns the shared write lock and its redacted errors.
The existing share, pull, push, and unshare handlers keep their lock bypasses.
[Sharing contract](../../packages/plans/sharing.ts) · [Plan Server connection](../../packages/plans/plan-server/connection.ts) · [Checkout sharing](../../packages/plans/collaboration/entry.ts) · [Sharing decision](../adr/008-remote-canonical-collaborative-shared-spaces.md)
· [Shared Plan lock](../../packages/plans/collaboration-lock.ts)

Plans owns the filesystem journal for pending shares. The personal host binds it to an admitted Project, then uses
`withAttempt(planId, run)` to retain or replay a share under one lock across both credential locations. `settle(planId, receipt)` clears only a matching attempt. Shares use the same personal credentials and retry journal through a mount. A deleted or expired share returns its Plan ID and keeps the original request ID in
owner storage for settlement. [Share attempt journal](../../packages/plans/share-attempt-journal.ts) · [Collaboration receipts](../../packages/plans/collaboration-operation-receipts.ts)

### Work Records

Opening the Plan Store binds its `workRecords` collection to the same Project ID and personal owner. Each operation rechecks the binding. Callers supply no checkout path.

| Operation                    | Result                                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `workRecords.create(input)`  | Returns the persisted document with its store-assigned record ID. The store owns the ID and the filename.                                |
| `workRecords.list()`         | All stored documents, including drafts, archived records and superseded records. A passive read of an empty store returns an empty list. |
| `workRecords.read(recordId)` | One document by case-insensitive record ID, or `null` if missing. Multiple documents with that ID cause an ambiguity error.              |

A document includes its typed front matter, title, summary, sections, body, original Markdown, and a relative document path. Absolute owner locations stay in the filesystem driver. Workspace applies its own visibility rules when displaying and indexing records. The agent memory tools retain their current-only policy and Mnemoteca search behavior.

Plans implements the bound collection, its passive checkout and registration adapters, and its retained checkout reads.
The filesystem collection uses one Markdown format and case-insensitive ID lookup across hosts. The same driver reads a mounted root. Plans stores creation receipts and recognizes interrupted legacy creation by its original identity and result. [Collection](../../packages/plans/project-store-collections.ts) · [Filesystem driver](../../packages/plans/work-record-files.ts)

#### Explicit Work Record import

`checkoutWorkRecords.import(checkout, selection, mnemotecaPort)` from `@runwield/plans/checkout-work-records`
opens the personal owner without a selected Plan. The caller supplies the selected file or directory and the Mnemoteca
process port. Relative paths resolve from the checkout. With an existing owner scope, the selected checkout must
match that scope. A home registration without a checkout cannot import. The CLI owns arguments and prints the returned paths and
warnings. [Checkout interface](../../packages/plans/checkout-work-records.ts) · [CLI](../../apps/cli/cmd/wr/index.ts)

Plans accepts regular Markdown files and rejects symlinks, including symlinks in the selected path's ancestors.
It preserves the input bytes, identity, and status. A retry reuses identical canonical content and repairs missing
source-location evidence. Conflicting content for the same ID leaves the canonical document intact.
For a directory, Plans processes immediate Markdown files in filename order. A file error ends the operation
and names the failed path. Earlier imports remain committed and later files are left for a retry.

Each returned `WorkRecordImportResult` contains the saved `recordId`, canonical `path`, and an optional
`indexWarning`. Plans skips pending-verification records when indexing. It saves the record and source location
before indexing, so a warning can be retried by importing the same file again.
[Import driver](../../packages/plans/work-records/import.ts) · [Import scenarios](../../test-support/integration/work-records/package-import.test.ts)

#### Recorder generation and explicit retry

Apps open a Workflow recording scope for automatic recording, retry and confirmed backfill. Plans owns source
selection, publication proof, ID reservation, accepted sections, canonical Markdown, backlinks and index recovery.
A retry reuses the delivery's frozen input and the Work Record ID the store reserved before the Recorder turn.
The CLI displays the passive preview and passes each approved row back to Workflow. Plans verifies it again on write.
[Complete recording interface and caller map](runwield-package-architecture/work-record-recording.md) ·
[Workflow](../../packages/workflow/work-record-recording.ts) · [Plans](../../packages/plans/checkout-work-records.ts)

Session Runtime runs the native Recorder in an isolated Session and waits for the accepted tool submission.
Connect retains its authenticated request and checkpoint across host waits. SSH-launched sessions run the same recording code on the execution host and save the canonical record in the mounted store.
[Native Recorder](../../packages/session-runtime/work-record-recorder.ts) ·
[Delivery sources](runwield-package-architecture/published-delivery-sources.md) ·
[Work Record scenarios](../prd/runwield-core-prd.md#work-records)

The remote shell uses ordinary `wld` over SSH with the personal Plan Store mounted on the execution host.
The same Plan lifecycle and Markdown driver write the same Work Record paths. A mount failure returns a recoverable
store error and retry stays bound to the same owner. The SSHFS trial supports one writing machine at a time. A Linux retry after an in-flight disconnect and a Mac lookup returned the same store-assigned ID.
[Mounted Plan Store target and qualification](runwield-package-architecture/work-record-recording.md#target-for-a-remote-shell)

#### Plan and Work Record retention

Plans reads Project retention policy and owns passive previews, approved pruning, and recovery. The archive reminder,
Work Record list, and both prune commands call the same Plans entry point.
[Retention interface and ownership](runwield-package-architecture/retention.md)

#### Derived Work Record index

Plans owns the index format, Mnemoteca command arguments and result parsing, and hydration from the canonical
collection. Workflow and recording callers supply canonical documents or confirmed Git publication evidence. CLI
and agent tools use the hydrated results. SSH-launched processes read the canonical records through the mounted store and maintain their derived index on the execution host. Workspace keeps its separate cross-artifact search
and uses the same Work Record collection and visibility rules. [Index interface](../../packages/plans/work-record-index.ts)

| Operation                                                                            | Authority and result                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync(cwd, record, options)`                                                         | Derives one entry from a canonical Work Record. Adds a missing entry or updates the one matching its stable locator tag with strict tag replacement. Returns the action and record ID, with the derived numeric ID on update.                   |
| `syncPublished(projectRoot, gitRoot, commit, planPaths, options, sourcePlanCommit?)` | Reads the selected published copies from Git. Uses the supplied confirmed delivery commit for the source links when replay indexes a newer proven target. Returns the associated Plan classifications. Workflow owns proof, receipts and retry. |
| `rebuild(cwd, options)`                                                              | Rebuilds the selected collection from its canonical catalog and returns the collection, counts and per-record failures. The explicit CLI command admits the Project before running this operation.                                              |
| `prune(cwd, recordId, options)`                                                      | Removes the derived entries for the stable ID after approved retention prunes the canonical record. Returns a repair warning if index deletion fails.                                                                                           |
| `search(cwd, query, options)`                                                        | Returns ranked canonical titles, summaries, metadata, notices and paths. Defaults to approved, unarchived and unsuperseded records. Returns stale candidate IDs and any bootstrap report.                                                       |
| `read(cwd, recordId, options?)`                                                      | Returns one canonical record with body and original Markdown by stable ID, with an optional current-only policy. Uses the collection directly.                                                                                                  |

Canonical Markdown supplies the stable ID, title, summary, status, work scope, origin, completion mode, source Plan
references and ticket URLs. Derived text also preserves the existing historical pre-publication notes section for
search. Tags include the stable `work-record:<record-id>` locator and the canonical classification and visibility flags.
The index parses existing Mnemoteca JSON with either `metadata.tags` or legacy top-level tags. Canonical records supply
visibility and output fields at query time.

The admitted personal owner uses `~/.wld/projects/<project-id>/internal/work-records/index.sqlite3` and the
`<project-id>:<personal-owner-hash>:work-records` collection. Explicit retained checkouts keep their project-internal
database and legacy collection name. The legacy name derives from the Git common directory, or the checkout name
when Git is unavailable. Passive search without identity returns empty before opening Mnemoteca. The host provides the existing `WorkRecordMnemotecaPort` for command execution only, and
Plans supplies an explicit checkout for every command and the database override selected by the owner rules. [Process port](../../packages/plans/work-record-mnemoteca.ts) · [Index storage](../../packages/plans/work-records/index-storage.ts)

Search can bootstrap a collection that Mnemoteca confirms is empty or absent when canonical records exist. An empty
catalog with no database returns no matches without opening Mnemoteca. If the database exists, search checks the selected
collection and still reports stale candidates from an existing index. If a populated collection disappears between
listing and search, a second listing checks the collection even when there are canonical records. Search returns no
matches if the collection is still absent or empty, or retries once if it is populated again. This recheck leaves the
index unchanged. Other database failures remain visible. Duplicate locator matches fail with rebuild guidance. Rebuild
initializes and writes the selected collection only after Mnemoteca clears it or confirms it is absent. A failed clear stops the rebuild before any records are added.
A rebuild that reaches indexing reports per-record failures and continues with the remaining Markdown. The Markdown,
storage identity and publication receipts remain the evidence for retry.
[Search and hydration](../../packages/plans/work-records/search.ts)

### Plan milestone history

A caller opens the Project Plan Store once, then uses its `history` collection with the stable Plan ID. The CLI resolves its existing name-or-ID argument at the command boundary.

| Operation                                            | Result                                                                                                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `history.list(planId)`                               | The Plan ID, its current revision, and the recorded versions in order. Renamed and archived Plans retain their history.                                              |
| `history.read(planId, version)`                      | The Markdown documents frozen for that version, including any optional documents present at capture. The store verifies the frozen content against its saved digest. |
| `history.restore(planId, version, expectedRevision)` | Restores the version’s document set and returns the new revision. A stale revision leaves current content intact.                                                    |

Lifecycle operations trigger capture on approval, delivery, closure, and archive. The store assigns the version. Restore keeps the current Plan identity and delivery evidence and reopens review when changed content requires it. Managed callers use the personal owner’s store and its existing restore receipts. [Core milestone requirements](../prd/runwield-core-prd.md#plan-lifecycle)

A clean history read performs no writes. When an interrupted storage transaction blocks a consistent Project catalog
read, Plans recovers that transaction under the catalog lock. When a Sequence approval was interrupted, reading a
member’s history settles its family and receipt before returning milestones. Restore checks the current controller’s collaboration state and
commits the restored documents and any reopened review together. Both the local caller and the SSH host use this
implementation. [Local history](../../packages/plans/local-history.ts)

### Plan artifacts and publication copies

An Epic can own a Manual QA checklist and an integration report. Both are package resources. Read and save check
the Epic ID and revision. Manual QA also checks the child ID and family membership. The workflow supplies generated
Markdown and uses the matching frozen input where required. Lookup leaves execution state and Git refs untouched.
[Artifact operations](../../packages/plans/project-plan-artifacts.ts)

Sessions that register a Plan document keep its stable Plan ID and resource so the TUI and Workspace can reopen it after a rename or archive. Older references that contain only a name still resolve that name through the admitted store. If a different Plan later takes that name, the old reference alone cannot identify the original. Workspace document editing and Attached document reads use the same package content and revision with their existing permissions and response formats. [Plan artifacts in Sessions](runwield-package-architecture/checkout-plan-documents.md#plan-artifacts-in-sessions)

The Plans document driver reads canonical documents and owns edits to `context.md`. The local store, Workspace body
editor, and legacy canonical write adapters use the same owner. Plans checks the selected document and its observed
revision under the family locks, checks any supplied body hash, applies collaboration locks, and commits prose and any
review reopening together. An old checkout revision cannot authorize a package edit. Active imports and native Plans
use the same body-edit path. Plans owns retries of interrupted document writes on either host.
Workspace presents the response and catalog.
[Plans document driver](../../packages/plans/project-plan-documents.ts)

A batch commits only after every edit passes validation. For mixed Plan and source edits, the file tool keeps the
source-file checkpoints on the host that owns the checkout.

Use `store.publicationCopies.read(reference)` with the retained reference from a publication attempt. It returns the repository destinations and exact Markdown frozen for delivery. An attempt with both copy settings disabled can return an empty list. Later Plan edits and changes to repository settings leave the sealed payload intact. Plans checks that the reference belongs to the bound Project and reads the manifest from the bound store. Plans owns
the copy format, destination validation, and filesystem writes. The runtime checks Git evidence for earlier deliveries.
Workflow decides when to create the copies commit, advance the target, or retry publication.
[Publication copy contract](../../packages/plans/publication-copies.ts) · [Collection](../../packages/plans/project-store-collections.ts)

### Consumer coverage

| Consumer                                                     | Entry and responsibility                                                                                                                                                                                                     |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TUI `/load-plan` and completion                              | List Plans in the session checkout without registering it. The picker carries the Project and Plan IDs across the selection prompt. Execution continues through the existing directory, review, and recovery checks.         |
| Workspace Board, sidebar, attention dashboard, and search    | Read each registered Project through its active Projects registration. Each surface owns its presentation and joins with Session or Git state.                                                                               |
| Workspace Plan review, progress, usage, documents, and edits | Open the requested Project for the entire operation, including lookups that take only a Plan ID or resource name. Two Projects may have the same imported Plan ID.                                                           |
| Hosted and attached `plan_written`                           | Bind the Session or attached request to its Project, then create or revise by Plan ID. Sequence child decisions use the captured child IDs. Retained execution continues through its admitted source.                        |
| Core CLI, Session, and workflow operations                   | Use the project-bound store for Plan reads and edits and the lifecycle for Plan transitions as each caller migrates. Commands retain archive-by-name compatibility. Workflow owns attempt recovery and publication evidence. |

The Tools registry owns schemas and pure results. The Agents package owns the shared registry, role IDs, and definitions. Projects owns checkout identity and registration. Plan types, document formats, and lifecycle rules come directly from Plans. The package import check also rejects application re-exports of those domains.

The factory router prototype lives outside this branch. Its old Agent loader and triage normalizer imports must move to the Agent registry and the registered `triage_report` tool when it is integrated. Factory admission must bind the canonical Project ID before handing work to the worker. The worker's scratch directory is an execution location.

## Workflow

A client opens a Workflow for the selected Plan in its Project. Starting or resuming execution binds an attempt to the existing worktree or in-place execution. The client can inspect its state and report implementation completion. Workflow checks the attempt and the Plan before recording the checkpoint. Reading progress combines the current attempt, its compatible validation checkpoint, and saved publication evidence. Workspace uses those facts for Plan details and reads active attempts in one batch for the attention dashboard. [Workflow contract](../../packages/workflow/index.ts)

| Caller                            | Responsibility                                                                                                                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interactive Session, TUI and ACP  | The Session presents agent handoffs and prompts. Workflow interprets accepted triage, planning and implementation outcomes. The Tools registry still returns a structured triage report independently.            |
| Attached coordinator              | The host executes agent turns. Workflow advances validation, accepts the host’s review or repair report, and checks an interaction answer against its saved request.                                              |
| Tool adapters and Session runners | Publish, claim, wait for and settle typed reports through a Session-bound queue. An accepted root report stays in the existing Session outbox until settled. Isolated agent reports keep their invocation scope.  |
| Publication and recovery          | Open the publication attempt in its Project to prepare copies, advance with evidence, reconcile or finish cleanup. Plans supplies the frozen documents. Workflow owns the publication transition and its receipt. |

The interface pass retains the existing file-backed Plan checkpoints, Session outbox and publication receipts. New worktree completion receipts can also record the implementation commit. A retry of an older completed worktree with no recorded commit leaves later edits alone and returns no commit ID. Project Runtime now owns the Git worktrees and their registry. Plans owns Project Store binding and access scopes. Workflow owns the validation engine and execution start. Session Runtime owns native Plan execution, and the application binds the interactive Session ports. [Workflow events](../../packages/workflow/events.ts) · [Routing](../../packages/workflow/routing.ts) · [Publication](../../packages/workflow/publication-runtime.ts)

Workflow aggregates usage and clears retained history through
[`@runwield/workflow/usage-reporting`](../../packages/workflow/usage-reporting.ts). The CLI app owns exporter grants,
scheduler lifetime, and the bundled exporter worker. TUI and Workspace use the same
[presentation package](../../packages/workflow-presentation/workflow-presentation.ts) to turn workflow facts into
labels and actions. [Workflow integration qualification](../../test-support/integration/workflow) covers the host
paths with real subprocesses, Git, and persisted Plans.

### Project-bound Workflow contract

Apps open one handle per Project. The Plan owner supplies the saved name, execution location and attempt evidence.
Session hosts bind their existing registration or admitted checkout when they already hold it. Workflow also accepts
checked checkout references through [the native checkout entry](../../packages/workflow/checkout.ts).

| Surface                                       | Caller contract                                                                                                                                                                                                                                                                      | Owner and recovery                                                                                                                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project and Plan selection                    | `openProjectWorkflows(projectId)` returns a handle with `forPlan(planId)` and `readActivity(planIds)`. A dashboard batches the selected Plans and reads each participating worktree registry once.                                                                                   | Projects resolves identity. Workflow locates the attempt. Reading progress or activity has no execution side effects.                                                                                             |
| Attempt                                       | On the Plan handle, inspect preparation, read progress, start or resume execution, or reopen a specific attempt. The attempt accepts the typed implementation completion report.                                                                                                     | Workflow selects the recorded attempt on resume. On a fresh start, the host supplies its admitted execution checkout. Workflow verifies that checkout belongs to the Project.                                     |
| Validation, repair, review and user decisions | An attached host asks for the next action and submits a typed report or answer for the displayed request. The outcome is a new host request, verified result, pause, or failure with recovery information.                                                                           | Workflow validates the candidate, records the accepted response and advances its checkpoint. Session Runtime runs agent turns and presents decisions. A restarted host can resume the pending request.            |
| Tool reports and routing                      | Session adapters publish typed tool reports and consume the scoped report queue. The Router recipe can return its structured triage result directly.                                                                                                                                 | Tools owns tool schemas. Workflow owns accepted event payloads and transition rules. The Session outbox preserves unsettled root reports across restart. Isolated reports remain scoped to their live invocation. |
| Publication                                   | The Plan handle reads current progress. A bound attempt also reads its own publication progress and can confirm delivery after cleanup. A replacement attempt cannot satisfy this read. The execution host performs the required Git or hosting operation and supplies its evidence. | Workflow owns retry, verification and cleanup. Plans supplies approved documents, publication copies and Work Records. The caller keeps no parallel publication history.                                          |

The Project entry point is `openProjectWorkflows(projectId: ProjectId): ProjectWorkflows`.
`forPlan(planId: PlanId): Workflow` binds execution to one Plan. `readActivity(planIds: readonly PlanId[])` returns
a `Promise<ReadonlyMap<PlanId, WorkflowActivity>>`. The per-Plan calls are `reconcilePreparation`, `readProgress`,
`startOrResume`, and `resumeAttempt`. `WorkflowAttempt.acceptCompletion(report)` checkpoints the implementation.
For hosts that drive validation, `advanceHostValidation`, `continueHostValidation(report)`, and
`answerInteraction(answer)` run the validation loop or continue a saved request. Candidate checks and recovery of a
consumed response belong inside that loop. Session adapters keep their typed event queue. Publication adapters keep
their ability to submit evidence, verify delivery, and resume cleanup. A screen observes their outcomes through
Workflow progress. [Attempt contract](../../packages/workflow/attempt.ts) · [Host requests and responses](../../packages/workflow/host-contract.ts)

The existing routing entry points, `routeInteractiveTriage` and `routeAttachedTriage`, keep their interactive
and attached policies. `decidePostPlanning` and `decidePostExecution` remain the typed decision entry points.
Consumers that only need a structured triage report can use the Tools result directly.

The execution host binds the admitted checkout and its agent-turn capability. A Plan picker, activity dashboard or
review UI only needs the Project and Plan IDs. The host presents a request’s identity with the answer. Workflow
compares it to the attempt and validation generation before recording a decision. If review text or a diff has
changed, refresh loads the current candidate and submitting the old review cannot advance it. The host may still
preflight a resumed report before claiming external work. Workflow repeats the decisive check when it accepts
the report. A host reconnecting after a successful report receives the recorded outcome.

Verify the contract through the same journeys on each existing consumer: open progress without starting work,
start on an admitted checkout, resume the same attempt after the host process exits, replay a tool completion after
a lost acknowledgement, reject a stale review answer, and recover recorded PR publication without publishing twice.
The Router-only Factory recipe returns its triage report without opening a Plan-bound implementation attempt.

The initial implementation uses the existing personal storage and recorded attempts, including worktree and in-place
execution. A host with only the saved Plan can report a known reservation. Resuming work or verifying Git delivery requires access to the recorded execution checkout. The name-based checkout adapter still handles legacy documents that predate stable identity.
Hosted PostgreSQL and the Pi Durable worker remain future adapters. The Project opener replaces app
arguments for checkout paths and Plan names. Transport adapters resolve legacy CLI names at their own entry points.
Across TUI, Desktop, ACP and workers, the checkout used to execute tools can differ from the machine that owns the Plan.

### Session segment handoffs

Native callers use `workflowSegmentHandoffs` from `@runwield/workflow/segment-handoff`. The grouped contract uses the
existing version-1 marker shape. Session Runtime owns rolling the segment, reading saved entries, and dispatching
turns. Workflow evaluates the marker against current Plan action evidence and the recorded execution checkout.

| Method                                                                                           | Contract                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepareExecution(args)`                                                                         | Capture the approved Plan, review attachments or their saved reference, chosen execution Agent, collaboration, and prepared attempt.                                             |
| `prepareRepair(args)`                                                                            | Capture the current repair generation, findings, checkpoint context, and execution attempt.                                                                                      |
| `resolvePending(args)`                                                                           | Return a pending continuation, a consumed result, or the evidence needed to refresh or recover. A pending launch requires the same Session, Plan, attempt, checkout, and branch. |
| `wasDispatched(marker)`                                                                          | Read transcript entries following the marker for the first user, assistant, or tool message. Such a message records launch acceptance, including a seeded Pi message.            |
| `matchesExecutionAttempt(left, right)`, `executionReviewOperation(payload, sessionId, workflow)` | Match saved attempt evidence and recover only the review operation pinned to it.                                                                                                 |

A consumed execution marker never starts a second turn. The initial managed repair launch and a reconnect acquire
the same Session lease and resolve its committed marker before dispatch. A consumed repair can settle the saved report
for the same repair generation and attempt. The Session checkpoints the successor transcript it opened and releases
its writer before the next validation starts. A second rejected review can then roll a fresh repair segment.
Older markers that name `engineer` still resume through Plan Engineer.
[Workflow handoffs](../../packages/workflow/segment-handoff.ts) ·
[Runtime resume](../../packages/session-runtime/runtime/workflows.ts)

### Execution preferences

Native hosts use `workflowExecutionPreferences` from `@runwield/workflow/execution-preferences`. A worker supplies the
admitted Project root even when it runs tools in a scratch directory. The entry works for Git operations before a Pi
session is started. Project settings take precedence over personal settings. Linked Git checkouts use the primary
checkout's settings. With SSH, Pi-AI reads personal preferences from the authenticated laptop snapshot and saves
personal updates through the laptop service. Project writes stay in the execution Project.

| Method                                           | Contract                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read(projectRoot)`                              | Read the stored cleanup preference, standalone Plan auto-merge, and a publication policy for Plan copies, Work Record copies, and automatic Work Record generation. Cleanup, Work Record copies, and automatic generation default to enabled. Auto-merge and Plan copies require explicit `true`. |
| `hasProjectAutoMergeOverride(projectRoot)`       | Tell the settings menu whether changing the personal preference leaves an explicit Project override in effect.                                                                                                                                                                                    |
| `update(projectRoot, scope, preference)`         | Save one typed execution preference. The write preserves sibling settings, including Plan archive and Work Record retention.                                                                                                                                                                      |
| `applyPlanImportCopyChoice(projectRoot, answer)` | The Plan importer commits its first-answer marker together with the Plan copy preference in one settings write. Later answers return the original choice.                                                                                                                                         |
| `hasNonGitConsent(projectRoot, kind)`            | Check the selected Project's explicit grant for `featurePlan` or `quickFix`. Each grant is independent.                                                                                                                                                                                           |
| `rememberNonGitConsent(projectRoot, kind)`       | Save an approved grant under that Project only.                                                                                                                                                                                                                                                   |

Starting a new standalone Plan selects a landing branch using the current auto-merge preference. A recorded attempt
retains its landing. Publication freezes its policy with the attempt before preparing Work Records and copies.
Resuming publication uses the retained policy and payload. A matching historical Plan recording preparation or
publication manifest already owns those decisions. An older retained Git attempt without a saved policy uses the
effective automatic recording preference on the execution host, including over SSH. An explicit Work Record retry
uses the verified delivery and remains available when automatic generation was disabled. The stored cleanup
preference remains readable and writable. Confirmed publication still settles its recorded checkout cleanup and preserves leftover files.
Plans owns archive retention and the Plan import’s one-time choice. Workflow commits that answer with its delivery setting in the same Project file, so an interrupted import can recover the choice. Review and validation command
settings retain their existing owners. [Workflow execution preferences](../../packages/workflow/execution-preferences.ts)

### Checkout execution preparation

`Workflow.startOrResume` binds an attempt through the admitted Project or a retained checkout. Both paths
use `startActiveExecutionWorkflow` from `@runwield/workflow/execution-start` for execution admission, worktree
and target selection, Plan materialization, setup, baseline capture, and verification. Workflow asks Plans
to authorize and record Plan transitions and Project Runtime to create or reopen a worktree and checkpoint it.
Session Runtime also uses `reconcileExecutionPreparationLocation` to repair an interrupted start before reopening
saved approval evidence. [Execution preparation](../../packages/workflow/execution-start.ts)

A native Session binds the following host operations with `sessionExecutionPreparationHost(session)`. An attached
or headless start supplies a checkout and can proceed with saved consent and configured setup. A non-Git
headless start without saved consent still throws `TypeError` and leaves a ready Plan ready for work. It now
reports the missing interactive host explicitly in place of the earlier JavaScript runtime error text.

| Host capability                                                 | Contract                                                                                                             |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `cwd` and `assertLive()`                                        | Supply the Session launch checkout when needed and uphold the managed operation's authority before new effects.      |
| `getActiveWorkflow()`                                           | Read the live workflow for same-attempt continuation. Workflow checks it against the recorded checkout and baseline. |
| `setWorkflowContext(details)` and `setActiveWorkflow(workflow)` | Update the Session's Plan context during preparation and publish the active attempt after preparation settles.       |
| `recordPlanAssociation(details)`                                | Save the Plan and retained review-attempt association when the Session has a managed operation.                      |
| `requestInteraction(request)`                                   | Ask whether to proceed in place when Git is unavailable and the Project has no saved consent.                        |
| `emitStatus(message, level)`                                    | Present execution preparation progress and warnings.                                                                 |
| `setupInteraction`                                              | Prompt for the worktree setup command, report its output, and register cancellation with the Session's Stop action.  |

### Worktree setup

Workflow owns command selection and approval, setup effects, and the receipt for the selected execution checkout.
Execution preparation supplies `workflowExecutionSetup` with the checkout and materialized Plan paths. A configured
command can run headlessly. An unconfigured hook prerequisite or an uncompleted attempt that needs confirmation
pauses execution.

| Operation                                      | When the execution coordinator calls it                                          | Result                                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `readStatus(cwd)`                              | When checking whether a failed start left setup work in a newly created checkout | `pending`, `ready`, `prepared`, or `null` when there is no receipt                                                               |
| `reconcileRetry(cwd)`                          | Before reconciling or writing a retained checkout's Plan                         | Finishes the recorded settings write if interrupted, checks checkout and commit evidence, and returns the resulting setup status |
| `prepare(cwd, options)`                        | After materializing the Plan and before lifecycle changes or Git commit hooks    | Runs the configured or approved command and records successful setup                                                             |
| `recordLifecycle(cwd, path, updates)`          | Before applying the native checkout Plan's lifecycle update                      | Saves the expected Plan bytes using Plans' document evidence operation                                                           |
| `recordCheckpoint(cwd, materializedPlanPaths)` | Before asking Project Runtime to commit preparation                              | Saves the tree and returns the preparation token to include in the commit when setup has a receipt                               |
| `complete(cwd)`                                | After the execution preparation transition commits                               | Marks the existing receipt prepared                                                                                              |

The private `execution-setup.json` receipt stays in the selected checkout's internal runtime storage and retains its
existing fields. Workflow records settings intent before updating the primary and execution checkout settings. It
checks saved working tree, Plan, index, and HEAD evidence before retrying setup. A preparation commit can settle an
interrupted receipt when the saved token, parent, and changed paths establish ownership. Git hooks may format the
owned paths. Project Runtime commits preparation and records its worktree evidence. Resources runs the existing
foreground shell and captures bounded output. The import check follows execution preparation and setup through their dependencies and rejects references into root
application code or Session Runtime. The execution, setup, and Session interaction entries are available to native hosts.
[Workflow setup](../../packages/workflow/execution-setup.ts) · [Session interaction](../../packages/session-runtime/execution-setup.ts)
· [Execution start and recovery tests](../../test-support/integration/workflow/execution-setup.test.ts)

### Validation contract

Workflow owns validation admission and process claims, checkpoint settlement and repair receipts, phase inputs,
progress, host evidence checks, and the phase loop. The application supplies the live Session ports after Workflow
claims an attempt. Workflow also runs saved host turns without a Session. Plans owns the saved checkpoint and decisions. [Validation attempt ownership](runwield-package-architecture/workflow-validation.md#validation-attempt-ownership) · [Workflow validation contract](runwield-package-architecture/workflow-validation.md) · [Host checkpoints and reviewer evidence](runwield-package-architecture/workflow-validation.md#host-checkpoints-and-reviewer-evidence)

### Review and delivery reports

Workflow owns [execution roles and collaboration](runwield-package-architecture/workflow-execution-roles.md),
as well as [review policy, diff inspection, and delivery reports](runwield-package-architecture/workflow-review-and-delivery.md).
The entry points take patch text, recorded receipts, and admitted publication evidence. Session Runtime carries the
policy and report in its public contracts. The host runs the Guide and review tools and presents the results.

## Pi-AI contract

Applications use the model registry to list models, resolve a selection, and manage provider login. The registry locates the personal configuration and credential store. Its public model descriptors contain the fields used for display and selection. The coding-agent binding resolves the native model for execution. [Model registry interface](../../packages/pi-ai/model-catalog.ts) · [Native model binding](../../packages/pi-ai/models.ts)

Use `modelPreferences` from `@runwield/pi-ai/model-presets`. Pass the Project checkout root when reading effective
settings. Pi-AI locates the Project settings, personal settings, and packaged presets. With SSH, personal reads use
the authenticated laptop snapshot and personal writes go through the laptop settings service.
Native resume uses the selected Session's admitted checkout for model defaults and compaction. A saved execution
uses the clone that owns its transcript and attempt, including when the picker was opened from a different clone.
After verified publication and release, resume can return to that registered clone. One-time Pi settings migration publishes a complete copy only if RunWield settings are still absent.

| Method                                                                                                                   | Behavior                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `listPresets(projectRoot)`, `selectPersonalPreset(projectRoot, name)`                                                    | List the selected name and definitions, or update the personal selection. Project definitions replace personal definitions by name, and personal replaces bundled. A Project can clear an inherited selection. Selecting or clearing a personal preset rejects unreadable or malformed settings and leaves the file intact.                                                                            |
| `forAgent(projectRoot, agentName)`                                                                                       | Resolve model, thinking level, and temperature field by field. Use the active preset first, then the effective base Agent declaration. A Project base entry replaces its personal counterpart by Agent name. The result identifies a retired preset with no same-name user definition so Sessions can handle explicit overrides.                                                                       |
| `visionFallback(projectRoot)`, `activeImageGeneration(projectRoot)`                                                      | Read the preset vision model before the top-level scoped model. Supply the active image declaration for validation by the image settings owner.                                                                                                                                                                                                                                                        |
| `defaults(projectRoot)`, `setDefaultModel(projectRoot, model, provider?)`, `setDefaultThinkingLevel(level, projectRoot)` | Read persisted model, provider, and thinking defaults or update personal defaults. Model and provider commit together when both are supplied. With an omitted provider, the stored provider stays in place. A successful write refreshes loaded Project settings and retains their overrides. Denied writes and malformed settings surface as errors. The host decides whether to rebuild its Session. |
| `setCheckoutAgent(projectRoot, agentName, settings)`                                                                     | Apply captured Agent settings and clear the inherited preset on a dedicated review checkout.                                                                                                                                                                                                                                                                                                           |
| `initialize()`                                                                                                           | Prepare readable copies of bundled presets during onboarding. Presets remain available when the home cannot store copies.                                                                                                                                                                                                                                                                              |

[Model preferences interface](../../packages/pi-ai/model-presets.ts) · [Bundled definitions](../../packages/bundled-assets/model-presets.ts)

### Invocation model selection

`invocationModels` from `@runwield/pi-ai/invocation-models` uses the real registry and the selected Project's
model preferences. Selection waits for the registry's credential snapshot before evaluating candidates. The Agent
definition supplies the settings key unless the caller supplies a different Agent name. Agent role IDs come from
`@runwield/agents/role-ids`, which loads only the role identifiers. Interactive Sessions,
bounded SSH, and headless callers use the same policy. Headless callers
can resolve a model and submit it to the native runtime without opening a Session or creating a transcript.
[Invocation contract](../../packages/pi-ai/invocation-models.ts) · [Headless and authenticated SSH qualification](../../packages/pi-ai/remote-model-composition.test.ts)

| Operation                                             | Result                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolve(options: InvocationModelOptions)`            | Select an already scoped manual choice, invocation override, Agent settings or Engineer fallback, Project default, or eligible Agent definition. Return the selected native model and source, or the original error. The outcome carries ordered candidate facts and any Engineer fallback for host metrics and status. |
| `resolveThinking(options: InvocationThinkingOptions)` | Return the level and its source from the invocation override, Agent settings, the repair Engineer fallback, Project defaults, or Agent definition.                                                                                                                                                                      |
| `assertNamedThinking(model, thinkingLevel, explicit)` | Apply named invocation reasoning checks and the Claude CLI restriction to the effective choice.                                                                                                                                                                                                                         |

The strict choices report invalid references, missing credentials, and unsupported backends before a turn. SSH uses
the authenticated laptop catalog.

Native root construction, isolated runs, standalone Reviewer, bounded SSH, and image preflight call
`hostedInvocationModel.select(options, hostedSession?, ignoreManualModelOverride?)` from
`@runwield/session-runtime/host/invocation-model`. The host accepts the Pi-AI options and supplies the manual choice
itself. A hosted call uses the current Agent's manual choice unless the caller suppresses it. It emits the Engineer
fallback status once per Session, Agent, and model. Omitting the Session uses the same Pi-AI policy and registry
without Session state, a transcript, or status events. Both paths await each observation in order on Workflow's
Project recording queue before returning the successful selection or throwing the original selection error.
[Hosted model selection](../../packages/session-runtime/invocation-model-host.ts) ·
[Workflow recording](runwield-package-architecture/langfuse-exporter.md#workflow-metrics) ·
[Bounded SSH recording test](../../apps/cli/cmd/remote/see-image-usage.test.ts)

Moving hosted invocation model selection and Prompt Template settings into Session Runtime removed three of its
direct production references to root `src/` after the [December 5 checkpoint](#migration-status).

The Session chooses the Agent, prompt, allowed tools, and collaboration policy. The coding-agent binding submits prompts and steering messages, applies provider settings, and converts direct completions into text, usage, and an outcome. An abort signal follows the request to the provider. Session identity, transcripts, and workflow transitions stay with their current owners. [Coding-agent binding](../../packages/pi-ai/coding-agent.ts) · [Turn inputs and results](../../packages/pi-ai/turn.ts)

The host admits MCP servers and chooses which connections travel through the laptop. Pi-AI starts discovery, binds tools to a root session, handles MCP commands, and closes connections. The remote model binding carries the catalog and provider stream across the existing connection. [MCP interface](../../packages/pi-ai/mcp.ts) · [Remote model binding](../../packages/pi-ai/remote-models.ts)

Pi-AI owns [installed Pi code extension discovery](runwield-package-architecture/pi-package-code-extensions.md).
The native Session uses the accepted paths, and the install command uses the same compatibility check for consent and its summary.

Resources owns [runtime installation metadata, bundled helper exposure, and binary availability](runwield-package-architecture/runtime-helpers.md).
Native callers choose when to expose or check helpers.

## Session Runtime and the Factory worker

The interactive Session Runtime owns the live session, its writer, queued messages, subscriptions, and pending interactions. TUI, ACP, and Workspace use the same implementation. Clients call `createSession` to open a new Session, optionally selecting its initial agent. For a local project, `resumeSession` accepts either the stable RunWield Session ID or the Pi transcript ID and returns the reopened Session with its replay events. Omitting the ID selects the most recent unarchived Session. If none is available, the call returns `null`, so the TUI can start a new Session. [Session contract](../../packages/session-runtime/contract.ts)

The root factory opens the personal session store by default. Interactive hosts use the services entry when they need to compose storage or run host-specific operations. Browser clients can load the event and interaction contracts independently. The transcript entry exposes the existing history readers. Session Runtime owns the [local file store and persistence contracts](runwield-package-architecture/session-persistence.md), including native writer lifetime, root Session locators, lineage recovery, and the file evidence read by the SSH laptop. The Runtime also owns [background tasks, result delivery, and logs](runwield-package-architecture/session-background-tasks.md). Session Runtime also owns the [managed SSH save bridge and worker](runwield-package-architecture/session-persistence.md#native-save-entry). SSH admission and some Workflow orchestration still live in `src/`. [Interactive services](../../packages/session-runtime/services.ts) · [Events](../../packages/session-runtime/events.ts) · [Interactions](../../packages/session-runtime/interactions.ts) · [Transcripts](../../packages/session-runtime/transcript.ts)

Session Runtime owns [native Session composition](runwield-package-architecture/session-native-composition.md).
Its native host entries build the selected backend, bind tools and run installed root and disposable turns. Plans
supplies the guarded Plan file operations and Work Record storage contracts.

Session Runtime owns [installed root Agent state](runwield-package-architecture/session-turn-control.md#installed-root-agent-state), including the rebuild configuration and context reads used by Session snapshots and reports.

Session Runtime owns [live turn control and queue delivery](runwield-package-architecture/session-turn-control.md). Interactive clients use the Runtime contract and queue events. In-process host code uses the Agent turn controls when it needs to settle an outgoing root or stop the Agents it owns.

Session Runtime assembles the [built-in native Pi hooks](runwield-package-architecture/session-native-pi-hooks.md) for each Agent. This includes Codemode usage recording, Plan re-anchoring after compaction, and optional Snip command rewriting. The application supplies its MCP binding and checks for Snip before loading the factories.

Native Pi hosts register the [Session Runtime file and Bash bindings](runwield-package-architecture/session-native-file-shell-tools.md) for read, grep, edit, the Markdown-only edit and write tools, and Bash. Parsing supplies the shared Bash command policy, and Resources finds Git Bash on Windows.

Native Pi hosts use a separate entry to preserve the SDK's tool-call hook and enforce request-scoped loop limits. [Native Pi request guards](runwield-package-architecture/session-turn-control.md#native-pi-request-guards)

Session Runtime owns the [native Pi Session event subscription](runwield-package-architecture/session-turn-control.md#native-pi-session-events), including message and tool correlation, prompt cancellation state, and observer cleanup for root and isolated invocations.

Session Runtime also owns the checks that run before native Pi prompt dispatch and the transcript records preserved after automatic compaction. [Native prompt compaction](runwield-package-architecture/session-turn-control.md#native-prompt-compaction)

Session Runtime owns [live transport and Session availability](runwield-package-architecture/session-live-transport.md).
Native hosts use the existing same-account operation socket. Workspace uses the browser-safe projection, and the resume picker uses the native catalog and committed transcript evidence. Plans retains the private review evidence shared with the lifecycle.

Session Runtime owns [workflow recovery](runwield-package-architecture/session-workflow-recovery.md) across managed activation, local synchronization, and SSH reconnect. Plans resolves the checkout reference and Workflow opens its attempt.

Session Runtime owns [request attempts and Pair checkpoints](runwield-package-architecture/session-request-attempts-and-pair-checkpoints.md). The request-attempt journal preserves the original request identity across retries. The Pair journal records the report, its Workflow attempt, and the later user request that resolves it. Session Runtime also binds the Tools registry's Pair checkpoint definition to the active Session for hosted Agent turns.

Session Runtime owns [MCP configuration and admission](runwield-package-architecture/session-mcp-admission.md).
Session Runtime owns [native Claude CLI execution](runwield-package-architecture/session-claude-cli-execution.md)
for root and isolated turns. The application admits the backend and composes the Agent’s eligible tools.
Session Runtime also owns [per-turn MCP tool serving and host prompt guidance](runwield-package-architecture/session-mcp-turn.md).
Session Runtime binds [native `user_interview` execution](runwield-package-architecture/session-native-interview.md)
for Pi and Claude CLI. Tools owns the shared definition and answer rules, and each interaction adapter presents the questions.
Session Runtime binds the [native Memory, code intelligence, and web tools](runwield-package-architecture/session-native-capabilities.md)
for Pi and Claude CLI. The personal SSH host uses the same Memory engine behind its connection and receipt handling.
The package owns [native command discovery and named invocation](runwield-package-architecture/session-native-commands.md) and [native validation feedback](runwield-package-architecture/session-validation-feedback.md).

The [native system prompt adapter](runwield-package-architecture/session-native-system-prompt.md) populates the selected
Agent's prompt for Pi and Claude CLI, resolves effective tool names, and supplies resident context attribution.
Its native startup dependencies stay behind a separate entry for hosted sessions.

Session Runtime owns the keyboard help shown by interactive clients. Each successful `requestSessionHelp` call emits a `keyboard_help` event with a fresh list of shortcuts for the requested Session. The TUI renders the title and items from the event payload. [Events](../../packages/session-runtime/events.ts)

Session Runtime binds [native Plan submission](runwield-package-architecture/session-native-plan-submission.md)
to Pi, Claude CLI, and the Session's saved-Plan review command. Tools owns the registration and schema. Plans
owns the authoring transaction and accepted review receipts. Workflow interprets the resulting handoff.

Session Runtime owns [saved-Plan review, continuation, and live review conversations](runwield-package-architecture/session-plan-review-conversations.md).
It shares the direct review flow with `load-plan` and reopens the Session’s prior review through the interaction
broker. The terminal review launcher owns the browser server and binds its close operation to the conversation.
Plans retains identity, approval, lifecycle, and review evidence.

Session Runtime owns [native workflow invocation options](runwield-package-architecture/session-workflow-invocations.md) for planning, Epic decomposition, and validation.

Native hosts supply an authenticated laptop connection for managed SSH. Pi-AI installs and manages the tools for the
effective server selection.

Workspace's legacy SQLite adapter consumes Session Runtime's activation and catalog contracts through the persistence entry. It retains its existing storage formats and receipt handling. [Activation and catalog ownership](runwield-package-architecture/session-persistence.md#activation-and-catalog-ownership)

A Factory worker can use pi-durable to execute or resume a turn while reusing the RunWield model registry, effective Agent prompts, tool definitions, and Workflow rules. For the Router recipe, the worker accepts the admitted input through ACP and returns the accepted `triage_report`. That operation needs neither an interactive session host nor a UI subscription. The pi-durable execution adapter and pod-recovery qualification are future Factory work.

## ACP connections

ACP connects clients and servers over caller-supplied byte streams. The package owns wire capability negotiation,
request and event mapping, ACP Session IDs, and prompts in flight on a connection. Session Runtime owns the live
Sessions, saved history, and durable Session IDs. Each host supplies its transport and decides how to start and
stop its process.

| Public entry                                               | Exports                                                                                                                     |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [`@runwield/acp`](../../packages/acp/index.ts)             | Both connection functions, both options types, `AcpTransport`, and the Runtime, command, model, and review contracts below. |
| [`@runwield/acp/client`](../../packages/acp/client.ts)     | `connectAcpClient`, `AcpClientOptions`, and `AcpTransport`.                                                                 |
| [`@runwield/acp/protocol`](../../packages/acp/protocol.ts) | The SDK wire version, schema checker, and steering exports below.                                                           |

### Connections and options

The server takes the Runtime and any local services the host supplies. The client registers the caller's SDK handlers
before reading frames. The caller owns the streams on both sides. [Server binding](../../packages/acp/server.ts) ·
[Server options](../../packages/acp/server-host.ts) · [Client binding](../../packages/acp/client.ts) ·
[Transport](../../packages/acp/transport.ts)

```ts
declare function connectAcpServer(options: AcpServerOptions): AgentConnection;
declare function connectAcpClient(options: AcpClientOptions): ClientConnection;

interface AcpTransport {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array>;
}

interface AcpServerOptions {
    transport: AcpTransport;
    runtime: AcpServerRuntime;
    agentInfo?: InitializeResponse["agentInfo"];
    terminalAuth?: Extract<AuthMethod, { type: "terminal" }>;
    commandCatalog?: AcpCommandCatalog;
    commands?: AcpServerCommandHost;
    models?: AcpServerModelHost;
    review?: AcpReviewServices;
    describeProjectRefusal?(error: Error): JsonRecord | undefined;
}

interface AcpClientOptions {
    transport: AcpTransport;
    name?: string;
    configure?(app: ClientApp): void;
}
```

### Runtime operations

`AcpServerRuntime` selects these 17 required methods from `SessionRuntime` and `InteractiveSessionRuntime`. The
interactive snapshot includes host-specific fields and returns `null` when the Session is absent.
[ACP Runtime contract](../../packages/acp/server-host.ts) · [Shared Runtime types](../../packages/session-runtime/contract.ts) ·
[Interactive Runtime](../../packages/session-runtime/session-runtime.ts) · [Reads and replay](../../packages/session-runtime/runtime/reads.ts) ·
[Queue](../../packages/session-runtime/runtime/queues.ts) · [Session lifecycle](../../packages/session-runtime/runtime/lifecycle.ts) ·
[Thinking level](../../packages/session-runtime/runtime/agent-settings.ts)

```ts
interface AcpServerRuntime {
    createSession(options: CreateSessionOptions): Promise<CreatedSession>;
    resumeSession(options: ResumeSessionOptions & { sessionId: string }): Promise<ResumedSession>;
    resumeSession(options: ResumeSessionOptions): Promise<ResumedSession | null>;
    closeSessionWhenIdle(sessionId: string): Promise<CloseSessionResult>;
    canArchiveSavedSessions(): boolean;
    archiveSavedSession(persistedId: string): Promise<void>;

    promptUserTurn(sessionId: string, options: UserPromptOptions): Promise<UserPromptResult>;
    steerSession(
        sessionId: string,
        text: string,
        images?: ImageAttachment[],
        inputSurface?: NotificationSurface,
    ): Promise<SteerSessionResult>;
    queueNextTurnMessage(
        sessionId: string,
        text: string,
        images?: ImageAttachment[],
        options?: { deliverWhenAvailable?: boolean; inputSurface?: NotificationSurface },
    ): SteerSessionResult;
    cancelSession(sessionId: string): CancelSessionResult;

    subscribeSessionEvents(sessionId: string, listener: SessionRuntimeEventListener): () => void;
    getSessionSnapshot(sessionId: string): ReturnType<InteractiveSessionRuntime["getSessionSnapshot"]>;
    replaySession(
        sessionId: string,
        options?: { signal?: AbortSignal },
    ): Promise<{ ok: boolean; replayed: number; error?: string }>;

    setInteractionAdapter(sessionId: string, adapter: RuntimeInteractionAdapter | null): SetInteractionAdapterResult;
    answerInteraction(
        sessionId: string,
        interactionId: string,
        response: RuntimeInteractionResponse,
        source?: NotificationSurface,
    ): boolean;

    listSessionPromptTemplates(sessionId: string): Promise<PromptTemplateMeta[]>;
    listSessionSkills(sessionId: string): Promise<SkillRecord[]>;
    setSessionThinkingLevel(
        sessionId: string,
        thinkingLevel: ThinkingLevel,
    ): RuntimeMutationResult | Promise<RuntimeMutationResult>;
}
```

### Command and model services

The catalog supplies built-ins and resolves name collisions. The command host executes a slash command or reopens
a Plan review, and the invocation keeps output and Session replacements attached to the original prompt. The model
host reports readiness and applies model choices. [Command catalog](../../packages/acp/event-mapper.ts) ·
[Command and model hosts](../../packages/acp/server-host.ts) · [Model options](../../packages/acp/model-options.ts)

```ts
interface AcpCommandCatalog {
    listBuiltins(): readonly AcpCommandDefinition[];
    isReserved(name: string): boolean;
}

interface AcpCommandDefinition {
    name: string;
    description: string;
    usage?: readonly string[];
}

interface AcpServerCommandHost {
    execute(invocation: AcpCommandInvocation): Promise<void>;
    reopenPlanReview(sessionId: string): Promise<{ message: string; url?: string | null }>;
    recordBusyPlanReview?(sessionId: string): Promise<void>;
}

interface AcpCommandInvocation {
    readonly commandName: string;
    readonly args: string[];
    readonly requestId?: string;
    readonly runtimeSessionId: string;
    readonly cancelled: boolean;
    sendMessage(text: string, isError?: boolean): void;
    replaceRuntimeSession(nextSessionId: string): void;
}

interface AcpServerModelHost {
    isReady(cwd: string): boolean;
    list(): Promise<readonly AcpModelOption[]>;
    select(sessionId: string, model: string, provider: string): Promise<{ ok: boolean; error?: string }>;
}

interface AcpModelOption {
    id: string;
    name: string;
    provider: string;
    reasoning: boolean;
}
```

### Review services

The host starts the browser question and handles local review. The binding announces the browser URL and collects
the Artifact Review decision. [Review contracts](../../packages/acp/interaction-mapper.ts) ·
[Runtime interaction types](../../packages/session-runtime/interactions.ts)

```ts
interface AcpReviewServices {
    startBrowserQuestionServer(options: AcpBrowserQuestionOptions): AcpBrowserQuestionServer;
    requestLocalReviewInteraction(
        interaction: RuntimeInteractionRequest,
        signal: AbortSignal | undefined,
        options: AcpReviewInteractionOptions,
    ): Promise<RuntimeInteractionResponse>;
}

interface AcpBrowserQuestionOptions {
    interaction: RuntimeInteractionRequest;
    acpSessionId: string;
    answerQuestion(request: Request): Response | Promise<Response>;
}

interface AcpBrowserQuestionServer {
    url: string;
    shutdown(options?: { drain?: boolean }): Promise<void>;
}

interface AcpReviewInteractionOptions {
    onSurfaceReady(surface: string | RuntimeInteractionSurface): void | Promise<void>;
    requestArtifactDecision(url: string): Promise<RuntimeInteractionResponse>;
}
```

### Protocol helpers

The schema checker returns a list of violations for a named ACP definition. The steering decoder rejects invalid
envelopes with an SDK `RequestError` and preserves metadata on valid input.
[Schema checker](../../packages/acp/schema-conformance.ts) · [Steering contract](../../packages/acp/steering-codec.ts)

```ts
declare const PROTOCOL_VERSION: 1;
declare function findAcpSchemaViolations(definitionName: string, value: JsonValue): string[];

declare const ACP_STEERING_METHOD: "_session/steering";
type AcpParamsDecoder<Params> = Extract<ParamsParser<Params>, (...args: never[]) => Params>;
declare const decodeAcpSteeringRequest: AcpParamsDecoder<AcpSteeringRequest>;

interface AcpSteeringRequest {
    sessionId: string;
    prompt: JsonValue[];
    _meta?: { steering?: { idleBehavior?: "promptRequired" } };
}

type AcpSteeringResponse =
    { outcome: "injected" } | { outcome: "promptRequired"; reason: "questionPending" | "noRunningTurn" };
```

### Wire behavior and local ownership

The server negotiates `initialize` and handles `session/new`, `session/load`, `session/prompt`, `_session/steering`,
`session/cancel`, and `session/close`. It offers `session/delete` when saved Sessions can be archived and
`session/set_config_option` when the host supplies model selection. It sends `session/update` notifications and uses
the client's supported elicitation or chat for interaction answers. Closing the connection settles its own prompts
and Sessions. The caller remains responsible for the Runtime. [Server binding](../../packages/acp/server.ts)

The `wld --mode acp` app owns stdin, stdout, stderr diagnostics, process signals, and the lifetime of local resources.
Its host binding opens and closes the file Session store and interactive Runtime, and supplies CLI command, model,
authentication, Project admission, and browser review services. This keeps the binding usable with byte streams and
host services chosen by another caller. [Stdio entry](../../apps/cli/cmd/acp/index.ts) · [Local host binding](../../apps/cli/cmd/acp/server.ts)

Package tests cover wire schemas, codecs, Session mapping, events, and interactions. The app's wire suite covers
Artifact Review over the actual local browser service. Its serialized-frame test helper also lives with the host
fixtures. Keep ACP out of the transitive independence check until the Session Runtime dependencies close. The root
and services types are reached through public Runtime entries that still reference local Session construction and
storage. The event and interaction contracts use the Workflow report and review types and the Session persistence types. [App wire suite](../../apps/cli/cmd/acp/server.test.ts) · [Frame helper](../../test-support/integration/acp/acp-schema.ts) ·
[Runtime entry](../../packages/session-runtime/index.ts) · [Runtime services](../../packages/session-runtime/services.ts) ·
[Runtime events](../../packages/session-runtime/events.ts) · [Runtime interactions](../../packages/session-runtime/interactions.ts)

## MCP and app boundaries

Keep built-in tools usable through direct calls. For MCP today, the Session owns authorized connections and Pi owns
discovery, invocation, result conversion, reconnect, and shutdown. Retain that arrangement as a Pi integration module.
If RunWield later exposes built-in tools _as an MCP server_, that adapter can import Tools and expose the selected
catalog. Introducing that server is a separate feature. [Existing MCP ownership decision](../adr/018-pi-owned-mcp-integration.md).

| App or entry point  | How it consumes packages                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TUI                 | Uses Session Runtime in process. Renders events and supplies interactive routing and input.                                                                                              |
| Desktop & Workspace | The desktop direction uses the ACP client to reach its runtime. Preserve the current Workspace adapter during its extraction.                                                            |
| SaaS                | Target hosted workspace service binds an authenticated Project to the runtime. Browser clients talk to the service.                                                                      |
| Factory and Worker  | Factory remains the Go controller and Kubernetes API client. It starts the worker and invokes its ACP contract. The TypeScript worker composes the packages and selects output behavior. |
| ACP                 | The runnable server behind `wld --mode acp` wires stdio, configuration, Session Runtime, and the ACP server binding. Client apps can import the ACP package independently.               |

Two existing consumers also need compatibility coverage. **The CLI** includes noninteractive commands for Plans and
other project operations. **Connect** invokes RunWield from an external agent host and already consumes normalized
triage and workflow operations. Give both callers a place in the extraction tests even if neither changes directory.
[Connect architecture](../adr/013-attached-workflow-coordination-boundary.md).

## Storage and other shared concerns

Drivers are implementation modules of the domain that owns the data. Extract the shipping driver and its readers
first. Track new drivers in follow-up implementation work so each package move can be verified against existing data.

| Owner                              | Existing behavior to preserve during extraction                                                                                                                                                                                                          | Driver direction after extraction                                                                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Projects                           | Preserve Core project identity admission, checkout bindings and the existing Workspace registry.                                                                                                                                                         | Keep the Projects API independent of the Plan storage driver. Hosted identity persistence can evolve behind that API.                                                                                                                                                  |
| Plans                              | Personal Markdown Plans, existing metadata and revision rules, Work Records, related artifacts, and repository delivery copies. Preserve the merged external store, including managed-remote owner selection, canonical revisions and checkout identity. | The local Markdown/filesystem driver and future hosted PostgreSQL driver sit behind the same Plan store. The Plans package owns Plan lifecycle across drivers.                                                                                                         |
| Workflow                           | Existing checkpoints, accepted event history, pending actions, and publication receipts.                                                                                                                                                                 | Keep the personal file-backed driver. SQLite is an option for transactional worker checkpoints. A hosted PostgreSQL driver records event acceptance, next state, and pending effects together. Workflow owns its execution and publication transitions across drivers. |
| Session Runtime and Pi integration | Existing Session bundles, transcripts, restore behavior, and the factory's current operation receipts.                                                                                                                                                   | Session Runtime owns session identity and history. A later Pi Durable worker can reopen its execution journal on its PVC. Pin the harness version and reconcile external writes using the existing effect receipts.                                                    |

**Project identity and storage binding.** Projects owns identity admission, registered IDs, and checkout history.
Plans, Sessions, factory setup, and cross-run memory use the same identity. An app opens the Plan store with
`openProjectPlanStore(projectId, options?)` from `@runwield/plans/store`. It can supply a trusted registry or an identity
already admitted by Projects. Plans resolves and verifies the owner binding.
Future hosted drivers and factory admission need separate qualification. The target factory design records the Project ID
and store binding so a replacement worker can reopen the same Project.
[Projects contract](../../packages/projects/registry.ts) · [Registration operations](../../packages/projects/registration.ts) ·
[Plan Store entry point](../../packages/plans/store.ts) · [External Plan Store Epic](external-plan-store.md)

**Settings, credentials, and memory** also need explicit owners. Apps resolve project settings and credential
references at startup, then give each consumer the access it needs. Keep credential refresh with its designated
writer. Mnemoteca remains the owner of cross-run memory, reached through explicit memory tools. A shared memory
server, GitHub App authentication, hosted tenancy, and unattended prompt changes are follow-up features.

## Acceptance for each extraction

- Identify the domain's current entry points, consumers, saved formats, and relevant regression tests. Record the
  current behavior at the app boundary before moving implementation.
- Add the domain as a private workspace package and its public exports. Migrate active callers in the same change. Check
  imports for cycles and app internals. Include package code, tests, and assets in the existing build and CI inventory.
- Run the affected consumers through their normal entry points. Check CLI and wire output, tool results, prompt
  resolution, event order, on-disk compatibility, and process/pod recovery wherever the move touches those contracts.
  A behavior difference is a regression to fix before starting the next extraction.
- Qualify PostgreSQL, Pi Durable, new unattended loops, and app directory moves in their own changes. Define their delivery criteria with the relevant domain and factory work.
