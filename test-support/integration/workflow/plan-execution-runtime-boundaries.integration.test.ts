import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent, seedPlanState, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
/**
 * The split put a resolver between the Plan's execution owner and the Agent the
 * user actually talks to. These tests enter through the real dispatch paths —
 * `executePlan` and a SessionRuntime turn — with canonical policy input only,
 * so a resolver that is defined but never called, or called only to build a
 * display label, fails here.
 *
 * Everything the tests assert is observable: the system prompt and tool list the
 * model was handed, the `agent_changed` identity, the durable workflow owner,
 * and whether the Plan reached `implemented`.
 */
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import {
    fauxAssistantMessage,
    fauxText,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { git } from "../../../src/shared/git-test-fixture.ts";
import { HostedSession, SessionHost } from "@runwield/session-runtime/host";
import { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { openOwnerCoordinationStore } from "../../../src/shared/owner-coordination/index.ts";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { executePlan, executePreparedPlanSegmentHandoff } from "@runwield/session-runtime/host/interactive-workflow";
import { ReviewInspection } from "@runwield/workflow/state";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";

type InteractionHandler = (request: RuntimeInteractionRequest) => RuntimeInteractionResponse;

/** What the model was actually handed on a turn, captured from the real request. */
interface SavedSessionInfo {
    persistedId: string;
    file: string;
}

interface CapturedTurn {
    agentName: string | null;
    systemPrompt: string;
    toolNames: string[];
}

interface ExecutionFixture {
    hostedSession: HostedSession;
    sessionManager: SessionManager;
    agentChanges: string[];
    statusMessages: string[];
    turns: CapturedTurn[];
}

function createExecutionFixture(projectRoot: string, interaction?: InteractionHandler): ExecutionFixture {
    const sessionManager = SessionManager.inMemory(projectRoot);
    const hostedSession = new HostedSession({
        id: `plan-boundaries-${crypto.randomUUID()}`,
        cwd: projectRoot,
        interactionAdapter: {
            supportsInteraction: (type: string) => type === "pair_checkpoint",
            requestInteraction: (request: RuntimeInteractionRequest) =>
                interaction?.(request) ?? { outcome: "canceled", message: "Fixture supplied no answer." },
        },
    });
    // Pi's concrete manager implements the HostedSession runtime contract.
    hostedSession.setRootSessionManager(sessionManager);
    const agentChanges: string[] = [];
    const statusMessages: string[] = [];
    hostedSession.setEventSink((event) => {
        if (event.type === RuntimeEventTypes.AGENT_CHANGED && "agentName" in event && event.agentName) {
            agentChanges.push(event.agentName);
        }
        if (event.type === RuntimeEventTypes.SYSTEM_STATUS && "message" in event && typeof event.message === "string") {
            statusMessages.push(event.message);
        }
    });
    return { hostedSession, sessionManager, agentChanges, statusMessages, turns: [] };
}

/** Record the identity behind each model call so a label-only change cannot pass. */
function captureTurn(fixture: ExecutionFixture, context: TranscriptContext): void {
    fixture.turns.push({
        agentName: fixture.hostedSession.getRootAgentName(),
        systemPrompt: getCurrentSystemPrompt(context.messages),
        toolNames: getCurrentTools(context.messages).map((tool) => tool.name),
    });
}

async function initializeGitProject(projectRoot: string): Promise<void> {
    await git(projectRoot, ["init", "-b", "main"]);
    await git(projectRoot, ["config", "user.email", "test@example.com"]);
    await git(projectRoot, ["config", "user.name", "RunWield Test"]);
    await fsWriteFile(`${projectRoot}/README.md`, "fixture\n");
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "fixture: initial project"]);
}

async function saveExecutablePlan(
    projectRoot: string,
    planName: string,
    attrs: Parameters<typeof seedPlan>[3] = {},
): Promise<void> {
    await seedPlan(projectRoot, planName, `# ${planName}`, {
        classification: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        summary: planName,
        affectedPaths: ["implemented.txt"],
        executionAgent: "engineer",
        planId: `plan-${crypto.randomUUID()}`,
        ...attrs,
        status: "draft",
    });
    await checkoutPlanAccess.withWorkflow(projectRoot, planName, async () => {
        await recordPlanEvent({ cwd: projectRoot, planName, event: "review_approved", currentStatus: "draft" });
        await recordPlanEvent({ cwd: projectRoot, planName, event: "readiness_passed", currentStatus: "approved" });
    });
    if (attrs.status && attrs.status !== "ready_for_work") {
        const plan = await checkoutPlanDocuments.open(projectRoot).load(planName);
        assert(plan);
        await seedPlanState(projectRoot, planName, { status: attrs.status }, plan.attrs, {
            expectedRevision: plan.revision,
        });
    }
}

const IMPLEMENT_AND_COMPLETE = [
    fauxAssistantMessage(fauxToolCall("write", { path: "implemented.txt", content: "implemented\n" })),
    fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Implemented the Plan.\n- Verified the Plan." })),
];

test("an engineer-owned Plan runs under Plan Engineer while the Plan keeps saying engineer", async () => {
    await withRuntimeCommandFixture("plan-boundaries-engineer-", async ({ projectRoot, setModelResponseFactories }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "backend-feature");
        const fixture = createExecutionFixture(projectRoot);
        setModelResponseFactories(
            IMPLEMENT_AND_COMPLETE.map((message) => (context: TranscriptContext) => {
                captureTurn(fixture, context);
                return message;
            }),
        );

        try {
            const result = await executePlan({
                planName: "backend-feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            // The Agent that actually ran, proven by the prompt the model received.
            assertEquals(fixture.turns[0]?.agentName, "plan-engineer");
            assertEquals(fixture.turns[0]?.toolNames.includes("record_plan_deviation"), true);
            assertStringIncludes(fixture.turns[0]?.systemPrompt ?? "", "You are the Plan Engineer");
            assertEquals((fixture.turns[0]?.systemPrompt ?? "").includes("Quick Fix Checklist"), false);
            assertEquals(fixture.turns[0]?.toolNames.includes("task_completed"), true);
            assertEquals(fixture.agentChanges.includes("plan-engineer"), true);
            assertEquals(fixture.agentChanges.includes("engineer"), false);

            // The durable record never learns the runtime identity.
            assertEquals(result.executionContext?.executionAgent, "engineer");
            assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.executionAgent, "engineer");
            const executionCwd = result.executionContext?.executionCwd;
            assert(executionCwd);
            const persisted = await checkoutPlanDocuments.open(executionCwd).load("backend-feature");
            assertEquals(persisted?.attrs.executionAgent, "engineer");

            // Plan Engineer's task_completed was accepted, not rejected as a wrong owner.
            assertEquals(result.executionComplete, true);
            assertEquals(persisted?.attrs.status, "implemented");
            assertEquals(persisted?.attrs.executionReport, "- Implemented the Plan.\n- Verified the Plan.");
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("a legacy segment handoff announces Plan Engineer before resuming", async () => {
    await withRuntimeCommandFixture(
        "plan-boundaries-legacy-handoff-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await initializeGitProject(projectRoot);
            await saveExecutablePlan(projectRoot, "legacy-handoff");
            const savedPlan = await checkoutPlanDocuments.open(projectRoot).load("legacy-handoff");
            const planId = savedPlan?.attrs.planId;
            assert(savedPlan && planId);
            const fixture = createExecutionFixture(projectRoot);
            setModelResponseFactories(
                IMPLEMENT_AND_COMPLETE.map((message) => (context: TranscriptContext) => {
                    captureTurn(fixture, context);
                    return message;
                }),
            );
            try {
                const attempt = await (
                    await openCheckoutWorkflow({
                        cwd: projectRoot,
                        planName: "legacy-handoff",
                        planId,
                    })
                ).startOrResume({ executionCheckout: projectRoot });
                const prepared = await loadPlanActionEvidence(projectRoot, planId);
                if (prepared.kind !== "success") throw new Error(prepared.message);
                const continuation = {
                    ...workflowSegmentHandoffs.prepareExecution({
                        runwieldSessionId: fixture.hostedSession.id,
                        planId,
                        planName: "legacy-handoff",
                        approvedRevision: savedPlan.revision,
                        approvedStatus: savedPlan.attrs.status,
                        approvedMarkdown: savedPlan.markdown,
                        preparedEvidence: prepared.evidence,
                        activeWorkflow: attempt.state,
                        executionOwner: "plan-engineer",
                        collaborationStyle: "autonomous",
                        collaborationRecommendation: "autonomous",
                    }),
                    executionOwner: "engineer" as const,
                };
                const result = await executePreparedPlanSegmentHandoff({
                    continuation,
                    sessionManager: fixture.sessionManager,
                    hostedSession: fixture.hostedSession,
                });

                assertEquals(fixture.statusMessages.includes("Starting Plan Engineer..."), true);
                assertEquals(fixture.statusMessages.includes("launching Engineer to execute..."), false);
                assertEquals(fixture.turns[0]?.agentName, "plan-engineer");
                assertEquals(fixture.turns[0]?.toolNames.includes("record_plan_deviation"), true);
                assertEquals(result.executionComplete, true, result.error);
            } finally {
                fixture.hostedSession.dispose();
            }
        },
    );
});

test("a frontend-owned Plan runs under Frontend Engineer", async () => {
    await withRuntimeCommandFixture("plan-boundaries-frontend-", async ({ projectRoot, setModelResponseFactories }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "visual-feature", { executionAgent: "frontend-engineer" });
        const fixture = createExecutionFixture(projectRoot);
        setModelResponseFactories(
            IMPLEMENT_AND_COMPLETE.map((message) => (context: TranscriptContext) => {
                captureTurn(fixture, context);
                return message;
            }),
        );

        try {
            const result = await executePlan({
                planName: "visual-feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            assertEquals(fixture.turns[0]?.agentName, "frontend-engineer");
            assertEquals(fixture.turns[0]?.toolNames.includes("record_plan_deviation"), true);
            assertStringIncludes(fixture.turns[0]?.systemPrompt ?? "", "You are the Frontend Engineer");
            assertEquals(fixture.agentChanges.includes("plan-engineer"), false);
            assertEquals(result.executionContext?.executionAgent, "frontend-engineer");
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("visual-feature"))?.attrs.executionAgent,
                "frontend-engineer",
            );
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("Plan Engineer reaches a real Pair checkpoint through production dispatch", async () => {
    await withRuntimeCommandFixture("plan-boundaries-pair-", async ({ projectRoot, setModelResponseFactories }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "paired-feature", { collaborationRecommendation: "pair" });
        const checkpointRequests: RuntimeInteractionRequest[] = [];
        const fixture = createExecutionFixture(projectRoot, (request) => {
            checkpointRequests.push(request);
            return { outcome: "selected", value: "continue" };
        });
        setModelResponseFactories([
            (context: TranscriptContext) => {
                captureTurn(fixture, context);
                return fauxAssistantMessage(
                    fauxToolCall("pair_checkpoint", {
                        action: "report",
                        summary: "Retry policy now drops duplicate writes.",
                    }),
                );
            },
        ]);

        try {
            fixture.hostedSession.beginTurn("production-pair-report");
            const result = await executePlan({
                planName: "paired-feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            // Pair is a Plan execution style now, not a Frontend Engineer feature.
            assertEquals(fixture.turns[0]?.agentName, "plan-engineer");
            assertEquals(fixture.turns[0]?.toolNames.includes("pair_checkpoint"), true);
            assertEquals(fixture.turns[0]?.toolNames.includes("record_plan_deviation"), true);
            assertEquals(checkpointRequests, []);
            assertEquals(result.executionContext?.collaborationStyle, "pair");
            assertEquals(result.executionContext?.executionAgent, "engineer");
            assertEquals(result.executionComplete, false);
            assertEquals(result.checkpointPending, true);
            assertEquals(fixture.hostedSession.getRootAgentName(), "plan-engineer");
            assertEquals(fixture.agentChanges.includes("engineer"), false);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("paired-feature"))?.attrs.executionAgent,
                "engineer",
            );
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("managed Pair discussion restores the owner, tool, cwd, and checkpoint context", async () => {
    await withRuntimeCommandFixture(
        "plan-boundaries-managed-pair-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await initializeGitProject(projectRoot);
            await saveExecutablePlan(projectRoot, "managed-pair", { collaborationRecommendation: "pair" });
            const managedPlan = await checkoutPlanDocuments.open(projectRoot).load("managed-pair");
            if (!managedPlan) throw new Error("Expected managed Pair Plan");
            const approvalEvidence = await loadPlanActionEvidence(projectRoot, String(managedPlan.attrs.planId));
            if (approvalEvidence.kind !== "success") throw new Error(approvalEvidence.message);
            const sessionHost = new SessionHost();
            const runtime = makeRuntime(sessionHost);
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
            let activeRuntime = runtime;
            let activeSessionId = sessionId;
            let reloadedRuntime: SessionRuntime | null = null;
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: () => false,
                requestInteraction: () => ({ outcome: "unsupported" }),
            });
            const turns: CapturedTurn[] = [];
            let firstCheckpointId = "";
            setModelResponseFactories([
                (context: TranscriptContext) => {
                    turns.push({
                        agentName: activeRuntime.getSessionSnapshot(activeSessionId)?.activeAgent || null,
                        systemPrompt: getCurrentSystemPrompt(context.messages),
                        toolNames: getCurrentTools(context.messages).map((tool) => tool.name),
                    });
                    return fauxAssistantMessage(
                        fauxToolCall("pair_checkpoint", {
                            action: "report",
                            summary: "Managed increment is ready.",
                        }),
                    );
                },
                () => fauxAssistantMessage(fauxText(`The increment is isolated. ${"Pair discussion. ".repeat(6000)}`)),
                () => fauxAssistantMessage(fauxText("Compacted Pair checkpoint context.")),
                () => fauxAssistantMessage(fauxText("Compacted Pair turn prefix.")),
                (context: TranscriptContext) => {
                    turns.push({
                        agentName: activeRuntime.getSessionSnapshot(activeSessionId)?.activeAgent || null,
                        systemPrompt: getCurrentSystemPrompt(context.messages),
                        toolNames: getCurrentTools(context.messages).map((tool) => tool.name),
                    });
                    const match = getCurrentSystemPrompt(context.messages).match(/Checkpoint ID: ([^\n]+)/);
                    firstCheckpointId = match?.[1] || "";
                    return fauxAssistantMessage(fauxText("The increment changes only the managed fixture."));
                },
                (context: TranscriptContext) => {
                    turns.push({
                        agentName: activeRuntime.getSessionSnapshot(activeSessionId)?.activeAgent || null,
                        systemPrompt: getCurrentSystemPrompt(context.messages),
                        toolNames: getCurrentTools(context.messages).map((tool) => tool.name),
                    });
                    return fauxAssistantMessage(
                        fauxToolCall("pair_checkpoint", {
                            action: "resolve",
                            checkpointId: firstCheckpointId,
                            decision: "continue",
                        }),
                    );
                },
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("pair_checkpoint", {
                            action: "report",
                            summary: "The next managed increment is ready.",
                        }),
                    ),
            ]);

            try {
                sessionHost.requireSession(sessionId).beginTurn("managed-pair-report-turn");
                const execution = await runtime.executePlan(sessionId, {
                    planName: "managed-pair",
                    triageMeta: {
                        ...managedPlan.attrs,
                        revision: approvalEvidence.evidence.revision,
                        status: approvalEvidence.evidence.status,
                        worktree: approvalEvidence.evidence.worktree,
                    },
                });
                assertEquals(execution.executionComplete, false);
                assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "plan-engineer");
                assertEquals(
                    await runtime
                        .promptUserTurn(sessionId, {
                            initialRequest: "Is this increment isolated?",
                        })
                        .then((result) => result.ok),
                    true,
                );
                const compaction = await runtime.compactSession(sessionId);
                assertEquals(compaction.error, undefined);
                const sessionInfo = (await runtime.getSessionInfo(sessionId)) as {
                    persistedId: string;
                    file: string;
                };
                await runtime.closeAllSessionsWhenIdle?.();
                reloadedRuntime = makeRuntime(new SessionHost());
                const loaded = await reloadedRuntime.resumeSession({
                    cwd: projectRoot,
                    sessionId: sessionInfo.persistedId,
                    sessionPath: sessionInfo.file,
                });
                reloadedRuntime.setInteractionAdapter(loaded.sessionId, {
                    supportsInteraction: () => false,
                    requestInteraction: () => ({ outcome: "unsupported" }),
                });
                activeRuntime = reloadedRuntime;
                activeSessionId = loaded.sessionId;
                assertEquals(
                    await reloadedRuntime
                        .promptUserTurn(loaded.sessionId, {
                            initialRequest: "What changed in this increment?",
                        })
                        .then((result) => result.ok),
                    true,
                );
                assertEquals(
                    await reloadedRuntime
                        .promptUserTurn(loaded.sessionId, {
                            initialRequest: "Looks good. Continue to the next increment.",
                        })
                        .then((result) => result.ok),
                    true,
                );

                assert(firstCheckpointId);
                assertEquals(turns.length, 3);
                for (const turn of turns) {
                    assertEquals(turn.agentName, "plan-engineer");
                    assertEquals(turn.toolNames.includes("pair_checkpoint"), true);
                    assertEquals(turn.toolNames.includes("record_plan_deviation"), true);
                }
                assertStringIncludes(turns[1].systemPrompt, "Managed increment is ready.");
                assertStringIncludes(turns[1].systemPrompt, firstCheckpointId);
                assertEquals(
                    activeRuntime.getSessionSnapshot(activeSessionId)?.cwd,
                    execution.executionContext?.executionCwd,
                );
                assertEquals(activeRuntime.getRuntimeActiveExecutionWorkflow(activeSessionId)?.pairCheckpointCount, 2);
            } finally {
                await reloadedRuntime?.closeAllSessionsWhenIdle?.();
                await runtime.closeAllSessionsWhenIdle?.();
            }
        },
    );
});

/** A SessionRuntime over a real SessionHost and coordination store. */
function makeRuntime(sessionHost: SessionHost): SessionRuntime {
    return new SessionRuntime({
        sessionHost,
        sessionStore: openOwnerCoordinationStore(),
        ownerProcessKind: "test",
        ownerInstanceId: crypto.randomUUID(),
    });
}

test("resuming a session whose persisted workflow owner is engineer activates Plan Engineer", async () => {
    await withRuntimeCommandFixture("plan-boundaries-resume-", async ({ projectRoot, setModelResponseFactory }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "resumed-feature", { status: "in_progress" });
        // A Session persisted before the split records `engineer`; no migration
        // runs, so the resolver is the only thing that can put the user back
        // with a Plan executor.
        const sessionHost = new SessionHost();
        const runtime = makeRuntime(sessionHost);
        const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
        const agentChanges: string[] = [];
        runtime.subscribeSessionEvents(sessionId, (event: { type?: string; agentName?: string }) => {
            if (event.type === RuntimeEventTypes.AGENT_CHANGED && event.agentName) agentChanges.push(event.agentName);
        });
        let promptedSystemPrompt = "";
        setModelResponseFactory((context: TranscriptContext) => {
            promptedSystemPrompt = getCurrentSystemPrompt(context.messages);
            return fauxAssistantMessage(fauxText("Continuing the Plan."));
        });

        try {
            await runtime.setActiveExecutionWorkflow(sessionId, {
                planName: "resumed-feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                collaborationStyle: "autonomous",
                executionCwd: projectRoot,
            });

            const result = await runtime.promptUserTurn(sessionId, { initialRequest: "continue" });
            assertEquals(result.ok, true);

            assertStringIncludes(promptedSystemPrompt, "You are the Plan Engineer");
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "plan-engineer");
            assertEquals(agentChanges.includes("plan-engineer"), true);
            // The workflow record itself is untouched by the realignment.
            assertEquals(
                sessionHost.requireSession(sessionId).getActiveExecutionWorkflow()?.executionAgent,
                "engineer",
            );
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
        }
    });
});

test("a QUICK_FIX workflow resumes under the selectable Engineer, not Plan Engineer", async () => {
    await withRuntimeCommandFixture("plan-boundaries-quickfix-", async ({ projectRoot, setModelResponseFactory }) => {
        // QUICK_FIX also records `executionAgent: engineer`, so only the absence
        // of a Plan tells the two apart.
        const sessionHost = new SessionHost();
        const runtime = makeRuntime(sessionHost);
        const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
        let promptedSystemPrompt = "";
        setModelResponseFactory((context: TranscriptContext) => {
            promptedSystemPrompt = getCurrentSystemPrompt(context.messages);
            return fauxAssistantMessage(fauxText("Continuing the quick fix."));
        });

        try {
            await runtime.setActiveExecutionWorkflow(sessionId, {
                planName: "",
                triageMeta: { classification: "QUICK_FIX" },
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                collaborationStyle: "autonomous",
                executionCwd: projectRoot,
            });

            assertEquals((await runtime.promptUserTurn(sessionId, { initialRequest: "continue" })).ok, true);

            assertStringIncludes(promptedSystemPrompt, "RunWield's full-stack coding helper");
            assert(!promptedSystemPrompt.includes("You are the Plan Engineer"));
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "engineer");
        } finally {
            await runtime.closeAllSessionsWhenIdle?.();
        }
    });
});

test("restored autonomous Plan execution retains Plan Deviation availability", async () => {
    await withRuntimeCommandFixture(
        "plan-boundaries-autonomous-restore-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await initializeGitProject(projectRoot);
            await saveExecutablePlan(projectRoot, "restored-autonomous");
            const plan = await checkoutPlanDocuments.open(projectRoot).load("restored-autonomous");
            if (!plan) throw new Error("Expected Plan.");
            const evidence = await loadPlanActionEvidence(projectRoot, String(plan.attrs.planId));
            if (evidence.kind !== "success") throw new Error(evidence.message);
            const runtime = makeRuntime(new SessionHost());
            let restored: SessionRuntime | null = null;
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
            const toolLists: string[][] = [];
            const response = (context: TranscriptContext) => {
                toolLists.push(getCurrentTools(context.messages).map((tool) => tool.name));
                return fauxAssistantMessage(fauxText("Implementation needs more work."));
            };
            setModelResponseFactories([response, response]);
            try {
                await runtime.executePlan(sessionId, {
                    planName: "restored-autonomous",
                    triageMeta: {
                        ...plan.attrs,
                        revision: evidence.evidence.revision,
                        status: evidence.evidence.status,
                        worktree: evidence.evidence.worktree,
                    },
                });
                const info = (await runtime.getSessionInfo(sessionId)) as SavedSessionInfo;
                await runtime.closeAllSessionsWhenIdle?.();
                restored = makeRuntime(new SessionHost());
                const loaded = await restored.resumeSession({
                    cwd: projectRoot,
                    sessionId: info.persistedId,
                    sessionPath: info.file,
                });
                assertEquals(
                    (await restored.promptUserTurn(loaded.sessionId, { initialRequest: "continue" })).ok,
                    true,
                );
                assertEquals(restored.getSessionSnapshot(loaded.sessionId)?.activeAgent, "plan-engineer");
                assertEquals(toolLists.length, 2);
                for (const tools of toolLists) assertEquals(tools.includes("record_plan_deviation"), true);
            } finally {
                await restored?.closeAllSessionsWhenIdle?.();
                await runtime.closeAllSessionsWhenIdle?.();
            }
        },
    );
});

test("autonomous validation repair receives a real Plan Deviation tool", async () => {
    await withRuntimeCommandFixture(
        "plan-boundaries-autonomous-repair-",
        async ({ projectRoot, setModelResponseFactories }) => {
            await initializeGitProject(projectRoot);
            await saveExecutablePlan(projectRoot, "repair-deviation", { status: "implemented" });
            const fixture = createExecutionFixture(projectRoot);
            fixture.hostedSession.setActiveExecutionWorkflow({
                planName: "repair-deviation",
                triageMeta: { classification: "PLANNED_CHANGE" },
                executionAgent: "engineer",
                executionStarted: true,
                collaborationStyle: "autonomous",
                projectRoot,
                executionCwd: projectRoot,
            });
            fixture.hostedSession.setInteractionAdapter({
                supportsInteraction: (type) => type === "plan_deviation_confirmation",
                requestInteraction: () => ({ outcome: "accepted", value: true }),
            });
            const toolLists: string[][] = [];
            setModelResponseFactories([
                (context: TranscriptContext) => {
                    toolLists.push(getCurrentTools(context.messages).map((tool) => tool.name));
                    return fauxAssistantMessage(
                        fauxToolCall("record_plan_deviation", {
                            supersededRequirement: "Replace navigation.",
                            replacementRequirement: "Keep navigation.",
                        }),
                    );
                },
                () =>
                    fauxAssistantMessage(
                        fauxText("The confirmed replacement is recorded; repair is still in progress."),
                    ),
            ]);
            try {
                await createValidationSessionPort(fixture.hostedSession).runIndependentRepairTurn({
                    kind: "validation",
                    agentName: "reviewer-feedback-engineer",
                    userRequest: "The user wants to keep navigation. Confirm the Plan replacement.",
                    cwd: projectRoot,
                });
                assertEquals(toolLists[0]?.includes("record_plan_deviation"), true);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("repair-deviation"))?.attrs.planDeviations?.[0]
                        .replacementRequirement,
                    "Keep navigation.",
                );
                assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.pairPauseReason, undefined);
            } finally {
                fixture.hostedSession.dispose();
            }
        },
    );
});

for (const confirmed of [false, true]) {
    test(`Code Review conversation ${confirmed ? "records" : "does not record"} a Plan Deviation after typed confirmation`, async () => {
        await withRuntimeCommandFixture(
            "review-conversation-deviation-",
            async ({ projectRoot, setModelResponseFactories }) => {
                await initializeGitProject(projectRoot);
                await saveExecutablePlan(projectRoot, "review-deviation", { status: "reviewed" });
                const fixture = createExecutionFixture(projectRoot);
                fixture.hostedSession.setActiveExecutionWorkflow({
                    planName: "review-deviation",
                    triageMeta: { classification: "PLANNED_CHANGE", status: "reviewed" },
                    executionAgent: "engineer",
                    executionStarted: true,
                    collaborationStyle: "autonomous",
                    projectRoot,
                    executionCwd: projectRoot,
                });
                let confirmations = 0;
                fixture.hostedSession.setInteractionAdapter({
                    supportsInteraction: (type) => type === "plan_deviation_confirmation",
                    requestInteraction: async (request) => {
                        assertEquals(request.type, "plan_deviation_confirmation");
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("review-deviation"))?.attrs
                                .planDeviations,
                            undefined,
                        );
                        confirmations++;
                        return { outcome: "selected", value: confirmed ? "confirm" : "cancel" };
                    },
                });
                setModelResponseFactories([
                    (context: TranscriptContext) => {
                        assertEquals(
                            getCurrentTools(context.messages).some((tool) => tool.name === "record_plan_deviation"),
                            true,
                        );
                        return fauxAssistantMessage(
                            fauxToolCall("record_plan_deviation", {
                                supersededRequirement: "Replace navigation.",
                                replacementRequirement: "Keep navigation.",
                            }),
                        );
                    },
                    () =>
                        fauxAssistantMessage(
                            fauxText("The original requirement stays until a deviation is confirmed."),
                        ),
                ]);
                try {
                    const result = await createValidationSessionPort(fixture.hostedSession).runIsolatedAgentSession({
                        kind: "feedback_engineer",
                        conversationTurn: true,
                        agentName: "reviewer-feedback-engineer",
                        userRequest:
                            "Code Review conversation turn: confirm keeping navigation instead of replacing it.",
                        cwd: projectRoot,
                        review: {
                            fullDiff: "",
                            repairDiff: "",
                            requiredScope: "full",
                            inspection: new ReviewInspection([]),
                        },
                    });
                    assertEquals(result.outcome, "completed");
                    if (result.outcome !== "completed") throw new Error("Expected conversation reply.");
                    assertEquals(result.taskReport.completed, false);
                    assertStringIncludes(result.taskReport.report, "until a deviation is confirmed");
                    assertEquals(confirmations, 1);
                    const plan = await checkoutPlanDocuments.open(projectRoot).load("review-deviation");
                    assertEquals(plan?.attrs.planDeviations?.length || 0, confirmed ? 1 : 0);
                    if (confirmed)
                        assertEquals(plan?.attrs.planDeviations?.[0].replacementRequirement, "Keep navigation.");
                    assertEquals(plan?.attrs.status, "reviewed");
                } finally {
                    fixture.hostedSession.dispose();
                }
            },
        );
    });
}

interface LegacyCopyEntry {
    type: string;
    id: string;
    parentId?: string | null;
    customType?: string;
}

async function copyLegacyTranscript(source: string, projectRoot: string): Promise<SavedSessionInfo> {
    const manager = SessionManager.create(projectRoot, source.slice(0, source.lastIndexOf("/")));
    const file = manager.getSessionFile();
    if (!file) throw new Error("Expected copied transcript path.");
    const header = manager.getHeader();
    if (!header) throw new Error("Expected Session header.");
    const removedParents = new Map<string, string | null>();
    const copied: LegacyCopyEntry[] = [];
    for (const line of (await fsReadFile(source, "utf8")).trim().split("\n")) {
        const entry = JSON.parse(line) as LegacyCopyEntry;
        if (entry.type === "session") continue;
        while (entry.parentId && removedParents.has(entry.parentId)) {
            entry.parentId = removedParents.get(entry.parentId) || null;
        }
        if (["runwield.execution_workflow", "runwield.segment_lineage"].includes(entry.customType || "")) {
            removedParents.set(entry.id, entry.parentId || null);
        } else copied.push(entry);
    }
    await fsWriteFile(file, [header, ...copied].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return { persistedId: header.id, file };
}

for (const legacy of [false, true]) {
    test(`${legacy ? "legacy" : "restored"} Plan execution records a confirmed deviation before its first checkpoint`, async () => {
        await withRuntimeCommandFixture(
            "plan-boundaries-deviation-restore-",
            async ({ projectRoot, setModelResponseFactories }) => {
                await initializeGitProject(projectRoot);
                await saveExecutablePlan(projectRoot, "restored-autonomous");
                const plan = await checkoutPlanDocuments.open(projectRoot).load("restored-autonomous");
                if (!plan) throw new Error("Expected Plan.");
                const evidence = await loadPlanActionEvidence(projectRoot, String(plan.attrs.planId));
                if (evidence.kind !== "success") throw new Error(evidence.message);
                const runtime = makeRuntime(new SessionHost());
                let restored: SessionRuntime | null = null;
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
                const toolLists: string[][] = [];
                const response = (context: TranscriptContext) => {
                    toolLists.push(getCurrentTools(context.messages).map((tool) => tool.name));
                    return fauxAssistantMessage(fauxText("Implementation needs more work."));
                };
                setModelResponseFactories([
                    response,
                    (context: TranscriptContext) => {
                        toolLists.push(getCurrentTools(context.messages).map((tool) => tool.name));
                        return fauxAssistantMessage(
                            fauxToolCall("record_plan_deviation", {
                                supersededRequirement: "Use Pi 0.87.1.",
                                replacementRequirement: "Use Pi 1.0.0.",
                            }),
                        );
                    },
                    () => fauxAssistantMessage(fauxText("Confirmed replacement recorded.")),
                ]);
                try {
                    await runtime.executePlan(sessionId, {
                        planName: "restored-autonomous",
                        triageMeta: {
                            ...plan.attrs,
                            revision: evidence.evidence.revision,
                            status: evidence.evidence.status,
                            worktree: evidence.evidence.worktree,
                        },
                    });
                    let info = (await runtime.getSessionInfo(sessionId)) as SavedSessionInfo;
                    await runtime.closeAllSessionsWhenIdle?.();
                    if (legacy) {
                        info = await copyLegacyTranscript(info.file, projectRoot);
                        const legacyManager = SessionManager.open(info.file);
                        legacyManager.appendCustomEntry("runwield.plan_association", {
                            planId: String(plan.attrs.planId),
                            planName: "restored-autonomous",
                            purpose: "execution",
                            segmentId: crypto.randomUUID(),
                            segmentKind: "execution",
                            recordedAt: new Date().toISOString(),
                        });
                    }
                    restored = makeRuntime(new SessionHost());
                    const loaded = await restored.resumeSession({
                        cwd: projectRoot,
                        sessionId: info.persistedId,
                        sessionPath: info.file,
                    });
                    restored.setInteractionAdapter(loaded.sessionId, {
                        supportsInteraction: (type) => type === "plan_deviation_confirmation",
                        requestInteraction: () => ({ outcome: "accepted", value: true }),
                    });
                    assertEquals(
                        (await restored.promptUserTurn(loaded.sessionId, { initialRequest: "continue" })).ok,
                        true,
                    );
                    assertEquals(restored.getSessionSnapshot(loaded.sessionId)?.activeAgent, "plan-engineer");
                    assertEquals(toolLists.length, 2);
                    for (const tools of toolLists) assertEquals(tools.includes("record_plan_deviation"), true);
                    const transcript = await fsReadFile(info.file, "utf8");
                    assert(
                        /"decision"\s*:\s*"recorded"/.test(transcript),
                        "Restored Plan Deviation call must record approval, not return plan_execution_inactive.",
                    );
                    const workflow = restored.getRuntimeActiveExecutionWorkflow(loaded.sessionId);
                    assert(workflow?.executionCwd);
                    assertEquals(
                        (await checkoutPlanDocuments.open(workflow.executionCwd).load("restored-autonomous"))?.attrs
                            .planDeviations?.length,
                        1,
                    );
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).load("restored-autonomous"))?.attrs
                            .planDeviations,
                        (await checkoutPlanDocuments.open(workflow.executionCwd).load("restored-autonomous"))?.attrs
                            .planDeviations,
                    );
                } finally {
                    await restored?.closeAllSessionsWhenIdle?.();
                    await runtime.closeAllSessionsWhenIdle?.();
                }
            },
        );
    });
}
