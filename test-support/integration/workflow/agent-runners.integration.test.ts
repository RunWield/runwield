import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { makeValidationProjectRoot } from "./validation-test-helpers.ts";
import { assertEquals } from "../../assertions.ts";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { fauxAssistantMessage, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { runIsolatedAgentSession } from "@runwield/session-runtime/host/native-agent-turns";
import { HostedSession } from "@runwield/session-runtime/host";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";
import { runEngineerWithPlan } from "@runwield/session-runtime/host/execution-agent";
import { buildEngineerPausedMessage } from "@runwield/workflow/prompts";
import { executePlan, runPlanningAgent } from "@runwield/session-runtime/host/interactive-workflow";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { readCurrentPairCheckpoint, restorePairExecutionState } from "@runwield/session-runtime/pair-checkpoints";
import { restoreExecutionWorkflow } from "@runwield/session-runtime/workflow-recovery";

interface AgentSessionFixture {
    hostedSession: HostedSession;
    sessionManager: SessionManager;
}

function createAgentSession(
    projectRoot: string,
    interactionRequests: RuntimeInteractionRequest[] = [],
    respond: (
        request: RuntimeInteractionRequest,
    ) => RuntimeInteractionResponse | Promise<RuntimeInteractionResponse> = () => ({
        outcome: "selected",
        value: "continue",
    }),
    sessionManager = SessionManager.inMemory(projectRoot),
): AgentSessionFixture {
    const hostedSession = new HostedSession({
        id: `agent-runner-${crypto.randomUUID()}`,
        cwd: projectRoot,
        interactionAdapter: {
            supportsInteraction: (type) => type === "pair_checkpoint" || type === "plan_deviation_confirmation",
            requestInteraction: (request) => {
                interactionRequests.push(request);
                return respond(request);
            },
        },
    });
    // Pi's concrete SessionManager satisfies HostedSession's deliberately small
    // runtime contract, while the manager interface accepts a wider signature.
    hostedSession.setRootSessionManager(sessionManager);
    return { hostedSession, sessionManager };
}

test("planning runs the real Plan review with the supplied triage context", async () => {
    await withRuntimeCommandFixture("planning-agent-runner-", async ({ projectRoot, setModelMessages }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("write_plan", {
                    name: "fixture-plan",
                    body: "# Fixture Plan",
                    mode: "review",
                }),
            ),
        ]);
        const fixture = createAgentSession(projectRoot, [], (request) => {
            if (request.type === "plan_review") {
                return Promise.resolve({ outcome: "accepted", _meta: { approved: true, approvalAction: "run" } });
            }
            return Promise.resolve({ outcome: "canceled" });
        });

        try {
            const result = await runPlanningAgent({
                agentName: "planner",
                initialRequest: "Plan the isolated fixture change.",
                triageMeta: {
                    classification: "PLANNED_CHANGE",
                    workKind: "REFACTOR",
                    summary: "Remove an obsolete dependency bag",
                    affectedPaths: ["src/fixture.ts"],
                },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
                images: undefined,
            });

            assertEquals(result.outcome, "approved_execute");
            assertEquals((await plans.get("fixture-plan")).state.status, "approved");
            assertEquals(result.planName, "fixture-plan");
            assertEquals(result.triageMeta?.workKind, "REFACTOR");
            assertEquals(result.triageMeta?.classification, "PLANNED_CHANGE");
            assertEquals(fixture.hostedSession.getRootAgentName(), "planner");
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("Pi Planner and Architect advertise the same two Plan tools and can read with the native handler", async () => {
    await withRuntimeCommandFixture("pi-plan-tool-split-", async ({ projectRoot, setModelResponseFactories }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const plan = await plans.write({ name: "scope", body: "# Saved scope" });
        for (const agentName of ["planner", "architect"]) {
            setModelResponseFactories([
                (context) => {
                    const tools = getCurrentTools(context.messages).map(({ name }) => name);
                    assert(tools.includes("read_plan"));
                    assert(tools.includes("write_plan"));
                    assert(!tools.includes("plan_written"));
                    assert(!tools.includes("runwield_plan_written"));
                    if (agentName === "planner") assert(tools.includes("init_save_verification_command"));
                    return fauxAssistantMessage(fauxToolCall("read_plan", { id: plan.id }));
                },
                () => fauxAssistantMessage(fauxText("Read the Plan.")),
            ]);
            const { hostedSession, sessionManager } = createAgentSession(projectRoot);
            try {
                const messages = await runIsolatedAgentSession({
                    hostedSession,
                    sessionManager,
                    agentName,
                    userRequest: "Read scope",
                });
                const result = messages.find(
                    (message) => message.role === "toolResult" && message.toolName === "read_plan",
                );
                assert(result?.role === "toolResult" && !result.isError);
                assert(result.content.some((part) => part.type === "text" && part.text.includes(plan.body)));
            } finally {
                await hostedSession.dispose();
            }
        }
    });
});

test("Plan pause reports the reason and how to resume", () => {
    const paused = buildEngineerPausedMessage(new Error("other failure"), undefined);
    assertEquals(paused.includes("Reason: other failure"), true);
    assertEquals(paused.includes('Say "continue"'), true);
});

test("Engineer completion is derived from the real task_completed tool result", async () => {
    await withRuntimeCommandFixture("engineer-runner-", async ({ projectRoot, setModelMessages }) => {
        setModelMessages([
            fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Implemented.\n- Verified." })),
        ]);
        const fixture = createAgentSession(projectRoot);
        fixture.hostedSession.setActiveExecutionWorkflow({
            planName: "fixture-plan",
            triageMeta: { classification: "PLANNED_CHANGE", workKind: "REFACTOR" },
            executionAgent: "engineer",
            executionStarted: true,
            executionCwd: projectRoot,
            projectRoot,
        });

        try {
            const result = await runEngineerWithPlan(
                "fixture-plan",
                "# Fixture Plan",
                fixture.sessionManager,
                projectRoot,
                fixture.hostedSession,
                projectRoot,
                "Remove the dependency bag.",
                undefined,
                undefined,
            );

            assertEquals(result.completed, true);
            assert("completionReport" in result);
            assertEquals(result.completionReport, "- Implemented.\n- Verified.");
            // The Plan says `engineer`; the Agent that ran it is Plan Engineer.
            assertEquals(fixture.hostedSession.getRootAgentName(), "plan-engineer");
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

test("Pair execution reports a durable checkpoint and settles without a form", async () => {
    await withRuntimeCommandFixture(
        "pair-engineer-runner-",
        async ({ alternateRoot, projectRoot, setModelMessages }) => {
            setModelMessages([
                fauxAssistantMessage(
                    fauxToolCall("pair_checkpoint", {
                        action: "report",
                        summary: "The fixture screen is ready.",
                        evidence: ["fixture screenshot"],
                    }),
                ),
            ]);
            await makeValidationProjectRoot(
                "pair-plan",
                {
                    status: "ready_for_work",
                    classification: "PLANNED_CHANGE",
                    workKind: "FEATURE",
                    executionAgent: "frontend-engineer",
                    collaborationRecommendation: "pair",
                },
                "# Pair Plan",
                projectRoot,
            );
            const { plans } = openPlanStore(await projects.open(projectRoot));
            workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
            const interactionRequests: RuntimeInteractionRequest[] = [];
            const sessionManager = SessionManager.create(projectRoot, alternateRoot);
            const fixture = createAgentSession(projectRoot, interactionRequests, undefined, sessionManager);
            try {
                fixture.hostedSession.beginTurn("pair-report-turn");
                const result = await executePlan({
                    planName: "pair-plan",
                    triageMeta: { classification: "PLANNED_CHANGE" },
                    sessionManager: fixture.sessionManager,
                    hostedSession: fixture.hostedSession,
                });

                assertEquals(result.executionComplete, false);
                assertEquals(result.checkpointPending, true);
                const execution = result.executionContext;
                const saved = readCurrentPairCheckpoint(fixture.hostedSession);
                const planId = execution?.triageMeta.planId;
                assert(saved && execution?.executionId && planId);
                assertEquals(execution.executionMode, "non_git_in_place");
                assertEquals((await plans.get(planId)).state.executionId, execution.executionId);
                assertEquals(saved.report.workflow.triageMeta.planId, planId);
                assertEquals(saved.report.workflow.executionId, execution.executionId);
                assertEquals(saved.report.report.summary, "The fixture screen is ready.");
                assertEquals(saved.resolution, null);
                assertEquals(interactionRequests, []);
                assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.pairCheckpointCount, 1);
                assert(fixture.hostedSession.getActiveExecutionWorkflow()?.pairPauseReason === undefined);
                const sessionFile = sessionManager.getSessionFile();
                assert(sessionFile);
                const reopened = new HostedSession({
                    cwd: projectRoot,
                    sessionManager: SessionManager.open(sessionFile, alternateRoot, projectRoot),
                });
                try {
                    await restoreExecutionWorkflow(reopened, { persist: false });
                    assertEquals(reopened.getActiveExecutionWorkflow()?.executionId, execution.executionId);
                    assertEquals(restorePairExecutionState(reopened)?.report.checkpointId, saved.report.checkpointId);
                } finally {
                    await reopened.dispose();
                }
            } finally {
                await fixture.hostedSession.dispose();
            }
        },
    );
});
