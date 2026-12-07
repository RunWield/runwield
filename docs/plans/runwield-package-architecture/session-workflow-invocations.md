# Native workflow invocations

TUI, Workspace, ACP, and load-plan start work through `SessionRuntime` services. The runtime binds the live Session, its writer, and the current generation before running the native workflow. Service options can carry saved or in-memory triage data. The runtime checks required fields before invoking the typed host entry. [Services](../../../packages/session-runtime/services.ts) · [Runtime options](../../../packages/session-runtime/runtime/workflow-options.ts) · [Load-plan adapter](../../../apps/cli/cmd/load-plan/plan-session-types.ts)

| Session operation | Required inputs and behavior |
| --- | --- |
| `runPlanningAgent` | Session ID, Agent name, and initial request. Optional Plan name is recorded before the turn. Planning and review can open a draft. Resume may recover an approved Sequence Run. |
| `runSlicerAgent` | Session ID and Epic Plan name. Slicer uses the Session's checkout and its own Agent activation. Saved decomposition approval can supply review feedback and images. |
| `executePlan`, `executeApprovedPlan` | Session ID and Plan name for a fresh run. A managed retry can use its verified saved segment. An accepted review can carry approval evidence. Managed execution prepares a segment handoff before starting the execution owner. Approved execution can continue into validation. |
| `runValidation` | Session ID and Plan name. The runtime reloads current Plan evidence and verifies supplied identity. It tries pending segment recovery unless the caller skips it. It advances the Epic unless the enclosing prompt owns continuation. |

Native composition uses these host entries inside the application and native qualification fixtures.

| Package entry under `@runwield/session-runtime` | Operations and contract |
| --- | --- |
| `host/active-agent` | `switchActiveAgent` binds an Agent and optional model, checkout, and tools to a live Session. `runActiveAgentTurn` also requires the request. `createAgentHandler` binds root handling to the same Session. `releaseActiveAgent` drops the active binding. Root workflow-event turns are internal. |
| `host/interactive-workflow` | `dispatchPostTriage` binds an accepted Triage Report, request, and local CI to the live Session. `runPlanningAgent` requires an Agent name and request. `executePlan` requires a Plan name. `executePreparedPlanSegmentHandoff` requires the accepted Workflow segment continuation. |
| `host/execution-agent` | `runEngineerWithPlan` and `runEngineerWithSegmentHandoff` execute the prepared Plan in a live Session. They report accepted completion, a pending Pair checkpoint, a pause, or an error. |
| `host/validation` | `runValidationPhase`, `runValidationLoop`, `continueWorkflowValidation`, and `runWorkflowValidationToStableBoundary` bind a live Session and Plan input to Workflow. `createValidationSessionPort` and `createEngineValidationArgs` compose host services for validation. `runMechanicalValidation` performs no-Plan Quick Fix validation with a live Session and local CI. `runManualQaChecklistPrompt` presents a checklist for verified work. |
| `host/epic-continuation` | `presentEpicChildPlan` loads and displays a child. `runEpicChildContinuation` takes Workflow's resolution and runs the child inside the supplied Session. |
| `host/qa-checklist` | `createManualQaCompletedTool` presents and publishes the accepted checklist. `createQaChecklistGeneratedTool` records a child checklist on its Epic. |
| `host/work-records` | `openNativeWorkRecordRecording` binds the isolated Recorder to Workflow's recording operations. `resolveWorkRecordSupersessionProposals` presents decisions through the caller and applies them through Plans. The direct TUI prompt stays with the TUI. |
| `host/workflow-results` | Transcript readers expose historical triage, Plan, review, and completion reports for display and qualification. Live transitions use accepted Workflow Tool Events. |

Workflow owns routing, execution and repair decisions, validation convergence, and Epic child selection. Plans owns Plan documents, lifecycle updates, durable review evidence, and Work Record storage. Session Runtime owns native turns, interactions, and progress presentation. [Runtime dispatch](../../../packages/session-runtime/runtime/workflows.ts) · [Interactive workflow](../../../packages/session-runtime/interactive-workflow.ts) · [Validation host](../../../packages/session-runtime/interactive-validation.ts) · [Workflow host contract](../../../packages/workflow/host-contract.ts)
