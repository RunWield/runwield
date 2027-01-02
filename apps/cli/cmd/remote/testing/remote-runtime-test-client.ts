import { projectGit, projects } from "@runwield/projects";
import { approvalHash, configureRemoteWorkRecordSearch, openPlanStore } from "@runwield/plan-store";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { planTriage } from "@runwield/workflow/state";
import { reviewAnswerReference } from "@runwield/session-runtime/plan-review";
/** Separate remote process: all Session, tool and save behavior is production code. */
import { writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { openNativeMemory } from "@runwield/session-runtime/host/memory";
import type { MemoryParams } from "@runwield/tools";
import { assembleNativeSystemPrompt } from "@runwield/session-runtime/host/native-system-prompt";
import { agentRegistry } from "@runwield/agents";
import { runSleepCommand, SYSTEM_SLEEP_MNEMOTECA_PORT } from "../../sleep/index.ts";
import { startInteractiveSession } from "../../../../tui/chat-session.ts";
import { stdinStream } from "../../../../../test-support/stdin-stream.ts";
import { processLines } from "./remote-runtime-lines.ts";
import { configureRemotePersonalResources, type RemotePersonalResources } from "../personal-resources.ts";
import { configureRemoteModelConnection } from "@runwield/pi-ai/models";
import { configureRemoteMemoryConnection } from "@runwield/session-runtime/remote/memory";
import { configureRemoteSettingsConnection } from "@runwield/pi-ai/settings/remote";
import { configureRemoteMcpConnection } from "@runwield/session-runtime/mcp/host";
import { RemoteSessionControl, type RemoteSessionControlConnection } from "@runwield/session-runtime/remote";
import { SessionHost, HostedSession } from "@runwield/session-runtime/host";
import { createWritePlanTool } from "@runwield/session-runtime/host/native-tools/write-plan";
import { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { RuntimeEventTypes, type TutorialContext, type TutorialContextUpdate } from "@runwield/session-runtime/events";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { buildAgentSession, runRootTurn } from "@runwield/session-runtime/host/native-session";
import { getSettingsManager } from "@runwield/pi-ai/settings";
import { createRemoteRootSessionManager, getRemoteSessionSaveBridge } from "@runwield/session-runtime/remote/save";
import { sessionImageAttachments } from "@runwield/session-runtime/host/image-attachments";
import type { PlanReviewImages } from "@runwield/session-runtime/persistence";
import { sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import { Buffer } from "node:buffer";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { switchActiveAgent } from "@runwield/session-runtime/host/active-agent";
import { recordNormalizedWorkflowContext, recordTutorialContext } from "@runwield/session-runtime/transcript";
import { runResumeCommand } from "../../resume/index.ts";
import { requestLocalReviewInteraction } from "../../../session-interactions/local-review-interactions.ts";

import { continueWorkflowValidation } from "@runwield/session-runtime/host/validation";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import { configureRemoteReviewHost } from "@runwield/browser-review/server/review-host";
import { configureGuideRunner } from "@runwield/browser-review/routes/api/review-agent-handlers";
import { runRemoteGuideCommand } from "../guide-runner.ts";
import { createRemoteBrowserPort } from "../browser-bridge.ts";
import { runRemoteProjectIdentity } from "../entry.ts";

export interface RuntimeReviewConfiguration {
    socketPath: string;
    origin: string;
}
export interface RuntimeClientInput {
    review?: RuntimeReviewConfiguration;
    connection: RemoteSessionControlConnection;
    resources: string;
    laptopHome: string;
    memoryCollection: string;
    cwd: string;
}
export interface RuntimeClientCommand {
    kind:
        | "background-wait"
        | "workflow-plan"
        | "workflow-plan-start"
        | "workflow-execute"
        | "workflow-validate"
        | "local-recovery"
        | "local-validation-recovery"
        | "turn-tutorial"
        | "write-plan"
        | "plan-sessions"
        | "verify-plan-session"
        | "tutorial"
        | "reopen-review"
        | "artifact"
        | "seed-rollover-context"
        | "rename"
        | "rollover"
        | "work-record-search"
        | "disconnect-work-record-search"
        | "memory"
        | "core-prompt"
        | "sleep"
        | "mcp"
        | "handoff"
        | "reload"
        | "blocker"
        | "catalog"
        | "turn"
        | "continue-turn"
        | "turn-start"
        | "cancel"
        | "load"
        | "close"
        | "guard"
        | "upload"
        | "image-read"
        | "resume-command"
        | "load-start"
        | "close-session"
        | "snapshots"
        | "image-preflight-turn";
    text?: string;
    confirmPlanTakeover?: boolean;
    agentName?: string;
    planId?: string;
    planName?: string;
    catalogCheckout?: string;
    candidate?: import("@runwield/session-runtime/transcript").PlanAssociatedSession;
    tutorial?: TutorialContextUpdate;
    initialTutorial?: TutorialContext;
    segmentKind?: "execution" | "semantic_repair";
    memory?: MemoryParams;
    sessionId?: string;
    image?: boolean;
    ref?: string;
    planReviewImages?: PlanReviewImages;
    reviewImageTurn?: "run" | "reload" | "slicer";
    acceptDecomposition?: boolean;
    modelOverride?: string;
    /** Open the saved review and leave an accepted owner receipt before delivery. */
    acceptForLater?: boolean;
    attachReview?: boolean;
}
export interface RuntimeClientSnapshot {
    id: string;
    busy: boolean;
    disposed: boolean;
}
interface WorkflowSystemStatus {
    message: string;
    isAgentTransitioning: boolean;
}
export interface RuntimeClientReport {
    kind: string;
    name?: string | null;
    text?: string;
    activeAgent?: string | null;
    ok?: boolean;
    error?: string;
    sessionId?: string;
    savedId?: string;
    managed?: boolean;
    dormant?: boolean;
    ref?: string;
    base64?: string;
    reviewImages?: { name: string; mimeType: string; byteLength: number; digest: string }[];
    providerImageDigest?: string;
    savedImageDigest?: string;
    errors?: string[];
    recordIds?: string[];
    selectedId?: string;
    replayedUserMessages?: string[];
    promptNames?: string[];
    notices?: string[];
    snapshots?: RuntimeClientSnapshot[];
    closed?: boolean;
    preparedModelOverride?: string;
    submittedRequest?: string;
    candidates?: import("@runwield/session-runtime/transcript").PlanAssociatedSession[];
    planAssociations?: import("@runwield/session-runtime/transcript").PlanAssociation[];
    reviewCount?: number;
    reviewKind?: string;
    canReopen?: boolean;
    rollover?: Awaited<ReturnType<SessionRuntime["rollManagedSessionSegment"]>>;
    workflowContext?: import("@runwield/session-runtime/events").WorkflowContext | null;
    tutorialContext?: TutorialContext | null;
    activeWorkflow?: import("@runwield/workflow/state").ActiveExecutionWorkflow | null;
    piSessionId?: string;
    result?: Awaited<ReturnType<SessionRuntime["runValidation"]>>;
    reviewUrl?: string;
    isAgentTransitioning?: boolean;
    workflowSystemStatuses?: WorkflowSystemStatus[];
    turnEndResults?: string[];
    publicationPhase?: string | null;
    publicationBranch?: string;
    workRecordCount?: number;
    priorValidationCheckpoint?: string;
    validationCheckpoint?: string;
}
if (process.argv[2] === "--runtime-identity") {
    console.log(process.versions.bun || "");
    process.exit(0);
}
if (process.argv[2] === "--remote-project-identity") {
    await runRemoteProjectIdentity();
    process.exit(0);
}
const lines = processLines(stdinStream());
const input: RuntimeClientInput = JSON.parse((await lines.read()).value || "{}");
const resources: RemotePersonalResources = {
    globalRoot: input.resources,
    personalOwner: { kind: "managed-remote", identity: input.laptopHome },
};
configureRemotePersonalResources(resources);
configureRemoteSettingsConnection(input.connection);
const clearMcp = configureRemoteMcpConnection(input.connection);
const clearWorkRecordSearch = configureRemoteWorkRecordSearch(input.connection);
const clearMemory = configureRemoteMemoryConnection({ ...input.connection, collection: input.memoryCollection });
const clearModels = await configureRemoteModelConnection(input.connection);
if (!input.review) throw new Error("Remote runtime client requires review configuration");
const clearReviewHost = configureRemoteReviewHost(input.review);
const clearGuideRunner = configureGuideRunner(runRemoteGuideCommand);
const browser = createRemoteBrowserPort(input.connection);
const control = new RemoteSessionControl(input.connection);
const host = new SessionHost();
const runtime = new SessionRuntime({
    sessionHost: host,
    sessionStore: null,
    remoteSessionControl: control,
    ownerProcessKind: "test",
    ownerInstanceId: crypto.randomUUID(),
});
const project = await projects.open(input.cwd);
const { plans, workRecords } = openPlanStore(project);
let { sessionId } = await runtime.createSession({ cwd: input.cwd, agentName: "remote-runtime" });
let workflowSystemStatuses: WorkflowSystemStatus[] = [];
let workflowTurnEndResults: string[] = [];
const report = (kind: string, ok?: boolean, error?: string, submittedRequest?: string) => {
    const snapshot = runtime.getSessionSnapshot(sessionId);
    console.log(
        JSON.stringify({
            kind,
            ok,
            error,
            submittedRequest,
            sessionId,
            savedId: snapshot?.managed?.runwieldSessionId,
            name: snapshot?.name,
            managed: Boolean(snapshot?.managed),
            dormant: runtime.isManagedSessionDormant(sessionId),
            workflowContext: snapshot?.workflowContext,
            tutorialContext: snapshot?.tutorialContext,
            activeWorkflow: runtime.getRuntimeActiveExecutionWorkflow(sessionId),
            activeAgent: runtime.getEffectiveAgentName(sessionId),
            piSessionId: snapshot?.sessionManagerId,
            planAssociations: snapshot?.planAssociations,
            canReopen: snapshot?.workflowContext?.canReopenPlanReview,
            isAgentTransitioning:
                kind === "workflow-plan" || kind === "cancel"
                    ? host.requireSession(sessionId).isAgentTransitioning()
                    : undefined,
            workflowSystemStatuses,
            turnEndResults: workflowTurnEndResults,
        }),
    );
};
const pending: Promise<void>[] = [];
let turnTools: ToolDefinition[] | undefined;
let reviewCount = 0;
function attachReviewInput(approval?: "later" | "decompose", images?: PlanReviewImages) {
    runtime.setInteractionAdapter(sessionId, {
        supportsInteraction: (type) => type === "plan_review",
        async requestInteraction(request) {
            if (request.type !== "plan_review") throw new Error("Unexpected interaction");
            reviewCount++;
            if (approval) {
                const displayed = request._meta?.displayedVersion;
                if (!displayed || !request.id) throw new Error("No displayed Plan review.");
                const decision = {
                    approved: true,
                    approvalAction: approval === "later" ? "save" : "decompose",
                } as const;
                const submission = reviewAnswerReference(
                    { version: displayed, documents: [] },
                    { outcome: "accepted", canceled: false, ...decision },
                );
                if (!(await runtime.recordPlanReviewSubmission(sessionId, request.id, submission, "record", images)))
                    throw new Error("Could not retain the original review answer.");
                return { outcome: "accepted", _meta: { ...decision, documentRevision: displayed.documentRevision } };
            }
            return { outcome: "canceled" };
        },
    });
}
async function runCommands() {
    report("ready");
    while (true) {
        const next = await lines.read();
        if (next.done) break;
        const command: RuntimeClientCommand = JSON.parse(next.value);
        if (command.kind === "close") break;
        try {
            if (command.kind === "background-wait") {
                const status = await host.requireSession(sessionId).backgroundTasks.wait(command.text || "");
                const deadline = Date.now() + 10000;
                while (
                    runtime.getSessionBackgroundTaskState(sessionId)?.pending ||
                    runtime.getSessionSnapshot(sessionId)?.busy
                ) {
                    if (Date.now() > deadline)
                        throw new Error("Background result did not settle in the laptop transcript");
                    await new Promise((resolve) => setTimeout(resolve, 5));
                }
                console.log(
                    JSON.stringify({
                        kind: command.kind,
                        text: JSON.stringify(status),
                        ok: status.state === "completed",
                    }),
                );
            } else if (command.kind === "local-validation-recovery") {
                const plan = await plans.get("remote-delivery");
                const local = new HostedSession({ id: crypto.randomUUID(), cwd: input.cwd });
                try {
                    const result = await continueWorkflowValidation({
                        hostedSession: local,
                        planName: "remote-delivery",
                        planContent: plan.body,
                        triageMeta: planTriage(plan),
                        git: projectGit,
                        // Cancel at the external CI boundary, after real local checkpoint recovery.
                        localCI: {
                            run: () => Promise.resolve({ kind: "canceled", output: "Local recovery comparison" }),
                        },
                    });
                    const recovered = await plans.get(plan.id);
                    console.log(
                        JSON.stringify({
                            kind: command.kind,
                            result,
                            priorValidationCheckpoint: plan.validationCheckpoint,
                            validationCheckpoint: recovered.validationCheckpoint,
                        }),
                    );
                } finally {
                    local.dispose();
                }
            } else if (command.kind === "local-recovery") {
                const entry = (await plans.list()).find(({ name }) => name === "remote-delivery");
                const plan = entry && (await plans.get(entry.id));
                const publication = plan && plan.state.publication;
                const records = await workRecords.list();
                const fromPlan = await Promise.all(records.map(({ id }) => workRecords.get(id)));
                console.log(
                    JSON.stringify({
                        kind: command.kind,
                        publicationPhase: publication?.status,
                        publicationBranch: publication?.status === "published" ? publication.landingBranch : undefined,
                        workRecordCount: plan ? fromPlan.filter(({ planIds }) => planIds.includes(plan.id)).length : 0,
                    }),
                );
            } else if (command.kind === "workflow-plan" || command.kind === "workflow-plan-start") {
                runtime.setInteractionAdapter(sessionId, {
                    supportsInteraction: (type) => type === "plan_review",
                    requestInteraction: (request, signal) =>
                        requestLocalReviewInteraction(request, signal, {
                            async onSurfaceReady(url: string) {
                                await browser.open(url);
                                console.log(JSON.stringify({ kind: "review-ready", reviewUrl: url }));
                            },
                        }),
                });
                const tool = createWritePlanTool(
                    input.cwd,
                    host.requireSession(sessionId),
                    undefined,
                    command.agentName || "remote-runtime",
                );
                workflowSystemStatuses = [];
                workflowTurnEndResults = [];
                const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.SYSTEM_STATUS) {
                        workflowSystemStatuses.push({
                            message: event.message,
                            isAgentTransitioning: host.requireSession(sessionId).isAgentTransitioning(),
                        });
                    }
                    // Serialize during delivery: later cleanup can mutate the result object.
                    if (event.type === RuntimeEventTypes.TURN_END && event.result) {
                        workflowTurnEndResults.push(JSON.stringify(event.result));
                    }
                });
                const planning = runtime
                    .promptUserTurn(sessionId, {
                        initialRequest: command.text || "Write and review the delivery Plan.",
                        agentName: command.agentName || "remote-runtime",
                        customTools: [tool],
                    })
                    .finally(unsubscribe);
                if (command.kind === "workflow-plan-start") {
                    // Test-process input only, not a product or release protocol.
                    pending.push(
                        planning.then(
                            (result) => report("workflow-plan", result.ok, result.error),
                            (error: Error) => report("workflow-plan", false, String(error)),
                        ),
                    );
                    report("workflow-plan-started", true);
                } else {
                    const result = await planning;
                    report(command.kind, result.ok, result.error);
                }
            } else if (command.kind === "workflow-execute" || command.kind === "workflow-validate") {
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction: (request) => {
                        console.log(JSON.stringify({ kind: "workflow-interaction", text: JSON.stringify(request) }));
                        if (
                            command.confirmPlanTakeover &&
                            request.type === "approval" &&
                            request.prompt.includes("Take over")
                        )
                            return { outcome: "accepted" };
                        return { outcome: "canceled" };
                    },
                });
                const planName = command.planName || "remote-delivery";
                const plan = await plans.get(planName);
                const evidence = await loadPlanActionEvidence(input.cwd, plan.id);
                if (evidence.kind !== "success") throw new Error(evidence.message);
                const options = {
                    planName,
                    planContent: plan.body,
                    triageMeta: planTriage(plan),
                    approvalEvidence: evidence.evidence,
                };
                // A real workflow can span several CI and agent turns. Expose its
                // progress so the harness deadline measures silence, not total work.
                const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (
                        event.type === RuntimeEventTypes.WORKFLOW_CONTEXT_CHANGED ||
                        event.type === RuntimeEventTypes.TOOL_END
                    )
                        console.log(JSON.stringify({ kind: "workflow-progress", text: event.type }));
                });
                const result = await (
                    command.kind === "workflow-execute"
                        ? runtime.executePlan(sessionId, options)
                        : runtime.runValidation(sessionId, options)
                ).finally(unsubscribe);
                console.log(
                    JSON.stringify({
                        kind: command.kind,
                        result,
                        savedId: runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId,
                        activeWorkflow: runtime.getRuntimeActiveExecutionWorkflow(sessionId),
                    }),
                );
            } else if (command.kind === "turn-tutorial") {
                const result = await runtime.promptUserTurn(sessionId, {
                    initialRequest: command.text || "Use the saved Plan context.",
                    agentName: "remote-runtime",
                    initialTutorialContext: command.initialTutorial,
                });
                report(command.kind, result.ok, result.error);
            } else if (command.kind === "write-plan") {
                attachReviewInput();
                const tool = createWritePlanTool(
                    input.cwd,
                    host.requireSession(sessionId),
                    undefined,
                    "remote-runtime",
                );
                const result = await runtime.promptUserTurn(sessionId, {
                    initialRequest: command.text || "Review the saved Plan.",
                    agentName: "remote-runtime",
                    customTools: [tool],
                });
                console.log(
                    JSON.stringify({
                        kind: command.kind,
                        ...result,
                        savedId: runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId,
                        reviewCount,
                        planAssociations: runtime.getSessionSnapshot(sessionId)?.planAssociations,
                        canReopen: runtime.getSessionSnapshot(sessionId)?.workflowContext?.canReopenPlanReview,
                    }),
                );
            } else if (command.kind === "plan-sessions") {
                console.log(
                    JSON.stringify({
                        kind: command.kind,
                        candidates: await runtime.listPlanAssociatedSessions(input.cwd, command.planId || ""),
                    }),
                );
            } else if (command.kind === "verify-plan-session") {
                if (!command.candidate) throw new Error("Candidate required");
                console.log(
                    JSON.stringify({
                        kind: command.kind,
                        ...(await runtime.verifyPlanAssociatedSession(command.candidate)),
                    }),
                );
            } else if (command.kind === "tutorial") {
                const result = await runtime.updateTutorialContext(
                    sessionId,
                    command.tutorial || { guidanceEnabled: true },
                );
                console.log(JSON.stringify({ kind: command.kind, ...result }));
            } else if (command.kind === "reopen-review") {
                attachReviewInput(
                    command.acceptDecomposition ? "decompose" : command.acceptForLater ? "later" : undefined,
                    command.planReviewImages,
                );
                const result = await runtime.reopenPlanReview(sessionId);
                console.log(JSON.stringify({ kind: command.kind, reviewKind: result.kind, reviewCount }));
            } else if (command.kind === "artifact") {
                const hosted = host.requireSession(sessionId);
                const result = await runtime.promptUserTurn(sessionId, {
                    initialRequest: "Register the artifact.",
                    agentName: "remote-runtime",
                    customTools: [
                        {
                            name: "fixture_artifact",
                            label: "Artifact",
                            description: "Register an artifact",
                            parameters: Type.Object({}),
                            async execute() {
                                const artifact = hosted.getManagedOperationCapability()!.registerArtifact({
                                    kind: "report",
                                    path: "docs/report.md",
                                    title: command.text || "report",
                                    registeredBy: "remote-runtime",
                                });
                                hosted.recordPlanAssociation({
                                    planId: "large-record-plan",
                                    planName: command.text,
                                    purpose: "planning",
                                });
                                hosted.getManagedOperationCapability()!.recordLastPlanReview!({
                                    planId: "large-record-plan",
                                    planName: command.text || "Report",
                                    planningAgentName: "remote-runtime",
                                });
                                return await Promise.resolve({
                                    content: [{ type: "text", text: JSON.stringify(artifact) }],
                                    details: null,
                                });
                            },
                        },
                    ],
                });
                report(command.kind, result.ok, result.error);
            } else if (command.kind === "turn-start") {
                pending.push(
                    runtime
                        .promptUserTurn(sessionId, {
                            initialRequest: command.text || "Call the slow MCP tool.",
                            agentName: "remote-runtime",
                            customTools: turnTools,
                        })
                        .then(
                            (result) => report("turn", result.ok, result.error),
                            (error: Error) => report("turn", false, String(error)),
                        ),
                );
                report("turn-started", true);
            } else if (command.kind === "seed-rollover-context") {
                const manager = host.requireSession(sessionId).getRootSessionManager();
                if (!manager) throw new Error("Session has no open channel");
                const plan = command.catalogCheckout
                    ? undefined
                    : await plans.write({ name: "remote-rollover", body: "# Restore workflow ownership" });
                let savedWorkflow: Parameters<typeof runtime.setActiveExecutionWorkflow>[1] | undefined;
                if (plan) {
                    await plans.approve(plan.id, approvalHash(plan.body));
                    const workflow = await startActiveExecutionWorkflow({ project, planId: plan.id });
                    if (workflow.writer) await plans.unlock(workflow.writer);
                    savedWorkflow = { ...workflow, writer: undefined };
                    recordNormalizedWorkflowContext(manager, {
                        routingIntent: "CHANGE",
                        complexity: "LOW",
                        planName: plan.name,
                        planId: plan.id,
                    });
                    recordTutorialContext(manager, {
                        version: 1,
                        guidanceEnabled: true,
                        shownExplanationIds: ["rollover"],
                        recapShown: true,
                        planId: plan.id,
                    });
                }
                const result = await runtime.setActiveExecutionWorkflow(
                    sessionId,
                    savedWorkflow ?? {
                        planName: "command-checkout",
                        executionAgent: "engineer",
                        executionStarted: true,
                        executionMode: "non_git_in_place",
                        projectRoot: input.cwd,
                        executionCwd: command.catalogCheckout ?? input.cwd,
                        triageMeta: { classification: "QUICK_FIX", complexity: "LOW" },
                    },
                );
                if (!result.ok) throw new Error("Workflow could not be saved");
                report("seed-rollover-context", true);
            } else if (command.kind === "rename") {
                const result = await runtime.renameSession(sessionId, command.text ?? "");
                report("rename", result.ok, result.error);
            } else if (command.kind === "rollover") {
                const result = await runtime.rollManagedSessionSegment(sessionId, {
                    kind: command.segmentKind || "execution",
                    continuation: { handoff: command.text || "remote rollover" },
                });
                console.log(
                    JSON.stringify({
                        kind: "rollover",
                        ok: true,
                        rollover: result,
                        name: runtime.getSessionSnapshot(sessionId)?.name,
                        savedId: result.runwieldSessionId,
                        workflowContext: runtime.getSessionSnapshot(sessionId)?.workflowContext,
                        tutorialContext: runtime.getSessionSnapshot(sessionId)?.tutorialContext,
                    }),
                );
            } else if (command.kind === "cancel") {
                const result = runtime.cancelSession(sessionId);
                report("cancel", result.ok);
            } else if (command.kind === "work-record-search" || command.kind === "disconnect-work-record-search") {
                if (command.kind === "disconnect-work-record-search") clearWorkRecordSearch();
                if (Bun.which("mnemoteca")) throw new Error("The remote fixture must not have mnemoteca on PATH.");
                const records = await workRecords.search(command.text ?? "");
                console.log(JSON.stringify({ kind: command.kind, ok: true, recordIds: records.map(({ id }) => id) }));
            } else if (command.kind === "memory") {
                if (!command.memory) throw new Error("Missing Memory operation");
                const tool = openNativeMemory({ cwd: input.cwd });
                const result = await tool.execute(command.memory);
                console.log(JSON.stringify({ kind: "memory", text: result.content, ok: true }));
            } else if (command.kind === "core-prompt") {
                const definition = await agentRegistry.get("guide", input.cwd);
                const { prompt: text } = await assembleNativeSystemPrompt({
                    agent: { ...definition, systemPrompt: "{{MEMORIES}}" },
                    toolNames: [],
                    customTools: [],
                    cwd: input.cwd,
                });
                console.log(JSON.stringify({ kind: "core-prompt", text, ok: true }));
            } else if (command.kind === "sleep") {
                const notices: string[] = [];
                await runSleepCommand([], {
                    sessionId,
                    sessionRuntime: runtime,
                    uiAPI: { appendSystemMessage: (message) => notices.push(message) },
                    mnemotecaPort: SYSTEM_SLEEP_MNEMOTECA_PORT,
                    sessionPort: { startInteractiveSession },
                });
                console.log(
                    JSON.stringify({
                        kind: "sleep",
                        notices,
                        activeAgent: runtime.getSessionSnapshot(sessionId)?.activeAgent,
                    }),
                );
            } else if (command.kind === "catalog") {
                const promptNames = (await runtime.listSessionPromptTemplates(sessionId)).map(({ name }) => name);
                console.log(JSON.stringify({ kind: "catalog", ok: true, promptNames }));
            } else if (command.kind === "blocker") {
                turnTools = [
                    {
                        name: "fixture_blocker",
                        label: "Fixture blocker",
                        description: "Wait for external release",
                        parameters: Type.Object({}),
                        executionMode: "sequential",
                        async execute() {
                            if (command.catalogCheckout) {
                                host.requireSession(sessionId).setActiveExecutionWorkflow({
                                    planName: "catalog-checkout",
                                    executionAgent: "engineer",
                                    projectRoot: input.cwd,
                                    executionCwd: command.catalogCheckout,
                                    triageMeta: { classification: "QUICK_FIX" },
                                });
                            }
                            await writeFile(join(input.cwd, "block-started"), "started");
                            while (
                                !(await stat(join(input.cwd, "block-release")).then(
                                    () => true,
                                    () => false,
                                ))
                            ) {
                                await new Promise((resolve) => setTimeout(resolve, 5));
                            }
                            return { content: [{ type: "text", text: "Released" }], details: {} };
                        },
                    },
                ];
                report("blocker", true);
            } else if (command.kind === "handoff") {
                const result = await runtime.switchAgent(sessionId, { agentName: command.text || "remote-runtime" });
                report("handoff", result.ok, result.error);
            } else if (command.kind === "reload") {
                const result = await runtime.reloadSession(sessionId);
                report("reload", result.ok, result.error);
            } else if (command.kind === "mcp") {
                console.log(
                    JSON.stringify({
                        kind: "mcp",
                        notices: (await runtime.runMcpCommand(sessionId, command.text || "")).notifications.map(
                            (notice) => notice.message,
                        ),
                    }),
                );
            } else if (command.kind === "guard") {
                const errors: string[] = [];
                const hosted = new HostedSession({ id: crypto.randomUUID(), cwd: input.cwd });
                const missing =
                    command.text === "persisted"
                        ? SessionManager.create(input.cwd, join(input.cwd, "guard-sessions"))
                        : SessionManager.inMemory(input.cwd);
                hosted.setRootSessionManager(
                    command.text === "unbridged root" ? missing : SessionManager.inMemory(input.cwd),
                );
                try {
                    await buildAgentSession({
                        hostedSession: hosted,
                        cwd: input.cwd,
                        agentName: "remote-runtime",
                        sessionManager: missing,
                    });
                } catch (error) {
                    errors.push(String(error));
                }
                console.log(JSON.stringify({ kind: "guard", errors }));
            } else if (command.kind === "upload") {
                const image = await runtime.persistSessionImage(sessionId, {
                    base64: "AQIDBA==",
                    mimeType: "image/png",
                });
                console.log(JSON.stringify({ kind: "upload", ...image }));
            } else if (command.kind === "image-read") {
                const operation = await control.begin(command.sessionId || "");
                let bridge: ReturnType<typeof getRemoteSessionSaveBridge>;
                try {
                    const manager = await createRemoteRootSessionManager(
                        input.cwd,
                        control.sessionConnection(operation),
                    );
                    bridge = getRemoteSessionSaveBridge(manager);
                    if (command.reviewImageTurn) {
                        const digestOfUserImage = (context: AgentMessage[]) => {
                            for (const message of context.toReversed()) {
                                if (message.role !== "user" || !Array.isArray(message.content)) continue;
                                const image = message.content.find((block) => block.type === "image");
                                if (image) return sessionDigest(Buffer.from(image.data, "base64"));
                            }
                        };
                        let providerImageDigest: string | undefined;
                        if (command.reviewImageTurn === "run") {
                            const images = sessionImageAttachments.readPlanReview(command.planReviewImages, {
                                runwieldSessionId: command.sessionId || "",
                                manager,
                            });
                            const hosted = new HostedSession({ cwd: input.cwd, sessionManager: manager });
                            try {
                                const fixture = fauxProvider({ tokensPerSecond: 0 });
                                fixture.setResponses([
                                    (context) => {
                                        providerImageDigest = digestOfUserImage(context.messages);
                                        return fauxAssistantMessage(fauxText("Reviewed image reached the model."));
                                    },
                                ]);
                                await switchActiveAgent(hosted, {
                                    agentName: "remote-runtime",
                                    sessionManager: manager,
                                });
                                const agent =
                                    hosted.getRootAgentSession() as import("@earendil-works/pi-coding-agent").AgentSession;
                                Object.defineProperty(agent.settingsManager, "getImageAutoResize", {
                                    configurable: true,
                                    value: () => false,
                                });
                                agent.agent.streamFunction = (_model, context, options) =>
                                    fixture.provider.streamSimple(fixture.getModel(), context, options);
                                bridge!.bindAgentSession(agent);
                                const messages = await runRootTurn({
                                    hostedSession: hosted,
                                    agentName: "remote-runtime",
                                    userRequest: "Implement the change with the approved image.",
                                    images,
                                    dispatchKind: "plan_execution",
                                });
                                if (!providerImageDigest) {
                                    const input = messages.findLast((message) => message.role === "user");
                                    const text = Array.isArray(input?.content)
                                        ? input.content
                                              .filter((block) => block.type === "text")
                                              .map((block) => block.text)
                                              .join(" ")
                                        : input?.content;
                                    const assistant = messages.findLast((message) => message.role === "assistant");
                                    throw new Error(
                                        `Pi provider did not receive the approved image: ${JSON.stringify({
                                            text,
                                            loadedImages: images.map(({ base64, mimeType }) => ({
                                                length: base64.length,
                                                mimeType,
                                            })),
                                            userBlocks: Array.isArray(input?.content)
                                                ? input.content.map((block) => block.type)
                                                : [],
                                            model: agent.model && { id: agent.model.id, input: agent.model.input },
                                            assistant: assistant && {
                                                stopReason: assistant.stopReason,
                                                errorMessage: assistant.errorMessage,
                                            },
                                        })}`,
                                    );
                                }
                            } finally {
                                await hosted.dispose();
                            }
                        }
                        const messages = manager
                            .getEntries()
                            .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
                        const savedImageDigest = digestOfUserImage(messages);
                        console.log(JSON.stringify({ kind: "image-read", providerImageDigest, savedImageDigest }));
                    } else if (command.planReviewImages) {
                        const images = sessionImageAttachments.readPlanReview(command.planReviewImages, {
                            runwieldSessionId: command.sessionId || "",
                            manager,
                        });
                        console.log(
                            JSON.stringify({
                                kind: "image-read",
                                reviewImages: images.map(({ name, mimeType, base64 }) => {
                                    const bytes = Buffer.from(base64, "base64");
                                    return { name, mimeType, byteLength: bytes.length, digest: sessionDigest(bytes) };
                                }),
                            }),
                        );
                    } else {
                        const image = await sessionImageAttachments.read(command.ref || "", {
                            cwd: input.cwd,
                            sessionManager: manager,
                        });
                        console.log(JSON.stringify({ kind: "image-read", ...image }));
                    }
                } finally {
                    bridge?.close();
                    await control.close(operation);
                }
            } else if (command.kind === "snapshots") {
                console.log(JSON.stringify({ kind: "snapshots", snapshots: runtime.listSessions() }));
            } else if (command.kind === "load-start") {
                await runtime.closeAllSessionsWhenIdle();
                pending.push(
                    runtime.resumeSession({ cwd: input.cwd, sessionId: command.sessionId || "" }).then(
                        (loaded) => {
                            sessionId = loaded.sessionId;
                            report("load", true);
                        },
                        (error: Error) => report("load", false, String(error)),
                    ),
                );
                report("load-started", true);
            } else if (command.kind === "close-session") {
                pending.push(
                    runtime.closeSession(command.sessionId || "").then(
                        (result) => console.log(JSON.stringify({ kind: "close-session", ...result })),
                        (error: Error) => report("close-session", false, String(error)),
                    ),
                );
                report("close-requested", true);
            } else if (command.kind === "resume-command") {
                const notices: string[] = [];
                let selectedId = "";
                const replayedUserMessages: string[] = [];
                let unsubscribeReplay: (() => void) | undefined;
                await runResumeCommand([], {
                    sessionRuntime: runtime,
                    sessionId,
                    editor: { disableSubmit: false, setText() {} },
                    uiAPI: {
                        appendSystemMessage(message) {
                            notices.push(message);
                        },
                        promptSelect(_title, items) {
                            // Fixed human input at the UI boundary: select the presented id.
                            selectedId = items.find((item) => item.value === command.sessionId)?.value || "";
                            return Promise.resolve(selectedId || null);
                        },
                    },
                    replaceRuntimeSession(id) {
                        sessionId = id;
                        unsubscribeReplay = runtime.subscribeSessionEvents(id, (event) => {
                            if (event.type === RuntimeEventTypes.USER_MESSAGE) replayedUserMessages.push(event.text);
                        });
                    },
                }).finally(() => unsubscribeReplay?.());
                const snapshot = runtime.getSessionSnapshot(sessionId);
                console.log(
                    JSON.stringify({
                        kind: "resume-command",
                        ok: true,
                        selectedId,
                        replayedUserMessages,
                        notices,
                        workflowContext: snapshot?.workflowContext,
                        activeWorkflow: runtime.getRuntimeActiveExecutionWorkflow(sessionId),
                        savedId: snapshot?.managed?.runwieldSessionId,
                    }),
                );
            } else if (command.kind === "image-preflight-turn") {
                const initialImages = [
                    {
                        base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                        mimeType: "image/png",
                    },
                ];
                const preflight = await runtime.preflightUserTurnImages(sessionId, {
                    initialRequest: command.text || "Describe this image.",
                    agentName: "remote-runtime",
                    initialImages,
                    modelOverride: command.modelOverride,
                });
                if (!preflight.ok) throw new Error(preflight.message);
                const preparedModelOverride =
                    "preparedModelOverride" in preflight ? preflight.preparedModelOverride : undefined;
                console.log(JSON.stringify({ kind: "image-preflight", ok: true, preparedModelOverride }));
                const result = await runtime.promptUserTurn(sessionId, {
                    initialRequest: command.text || "Describe this image.",
                    agentName: "remote-runtime",
                    initialImages,
                    preparedModelOverride,
                });
                report("turn", result.ok, result.error, result.submittedRequest);
            } else if (command.kind === "load") {
                if (command.reviewImageTurn === "slicer")
                    Object.defineProperty(getSettingsManager(input.cwd), "getImageAutoResize", {
                        configurable: true,
                        value: () => false,
                    });
                await runtime.closeAllSessionsWhenIdle();
                sessionId = (await runtime.resumeSession({ cwd: input.cwd, sessionId: command.sessionId || "" }))
                    .sessionId;
                if (command.attachReview) attachReviewInput();
                report("load", true);
            } else {
                workflowSystemStatuses = [];
                const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.SYSTEM_STATUS)
                        workflowSystemStatuses.push({
                            message: event.message,
                            isAgentTransitioning: host.requireSession(sessionId).isAgentTransitioning(),
                        });
                });
                const result = await runtime
                    .promptUserTurn(sessionId, {
                        initialRequest: command.text || "Read and write the remote project.",
                        agentName:
                            command.agentName || (command.kind === "continue-turn" ? undefined : "remote-runtime"),
                        initialImages: command.image
                            ? [
                                  {
                                      base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                                      mimeType: "image/png",
                                  },
                              ]
                            : [],
                    })
                    .finally(unsubscribe);
                report("turn", result.ok, result.error, result.submittedRequest);
            }
        } catch (error) {
            report(command.kind, false, String(error));
        }
    }
}

try {
    await runCommands();
} finally {
    await Promise.all(pending);
    await runtime.closeAllSessionsWhenIdle();
    clearGuideRunner();
    clearReviewHost();
    await clearMcp();
    clearModels();
    clearWorkRecordSearch();
    clearMemory();
    await lines.cancel();
    lines.releaseLock();
}
