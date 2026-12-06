import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { recordPlanEvent, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { assertEquals } from "../../assertions.ts";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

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

test("planning runs the real plan_written machinery with the supplied triage context", async () => {
    await withRuntimeCommandFixture("planning-agent-runner-", async ({ projectRoot, setModelMessages }) => {
        await seedPlan(projectRoot, "fixture-plan", "# Fixture Plan", { status: "draft" });
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("plan_written", {
                    planName: "fixture-plan",
                }),
            ),
        ]);
        const fixture = createAgentSession(projectRoot, [], async (request) => {
            if (request.type === "plan_review") {
                const beforeReview = await checkoutPlanDocuments.open(projectRoot).load("fixture-plan");
                if (!beforeReview) throw new Error("Fixture Plan disappeared before review");
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "fixture-plan",
                    event: "review_approved",
                    currentStatus: beforeReview.attrs.status,
                    expectedRevision: beforeReview.revision,
                    details: { triageMeta: beforeReview.attrs },
                });
                const approved = await checkoutPlanDocuments.open(projectRoot).load("fixture-plan");
                return {
                    outcome: "accepted",
                    _meta: { approved: true, approvalAction: "run", planAttrs: approved?.attrs },
                };
            }
            return { outcome: "canceled" };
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
            assertEquals(result.planName, "fixture-plan");
            assertEquals(result.triageMeta?.workKind, "REFACTOR");
            assertEquals(result.triageMeta?.classification, "PLANNED_CHANGE");
            assertEquals(fixture.hostedSession.getRootAgentName(), "planner");
        } finally {
            fixture.hostedSession.dispose();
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
            fixture.hostedSession.dispose();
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
            await seedPlan(projectRoot, "pair-plan", "# Pair Plan", {
                status: "draft",
                classification: "PLANNED_CHANGE",
                workKind: "FEATURE",
                executionAgent: "frontend-engineer",
                collaborationRecommendation: "pair",
            });
            await checkoutPlanAccess.withWorkflow(projectRoot, "pair-plan", async () => {
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "pair-plan",
                    event: "review_approved",
                    currentStatus: "draft",
                });
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "pair-plan",
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
            });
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
                assert(saved && execution?.packageAttemptId && planId);
                assertEquals(execution.executionMode, "non_git_in_place");
                assertEquals(
                    await checkoutPlanAccess.readExecutionAttemptId(projectRoot, planId),
                    execution.packageAttemptId,
                );
                assertEquals(saved.report.workflow.triageMeta.planId, planId);
                assertEquals(saved.report.workflow.packageAttemptId, execution.packageAttemptId);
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
                    assertEquals(reopened.getActiveExecutionWorkflow()?.packageAttemptId, execution.packageAttemptId);
                    assertEquals(restorePairExecutionState(reopened)?.report.checkpointId, saved.report.checkpointId);
                } finally {
                    reopened.dispose();
                }
            } finally {
                fixture.hostedSession.dispose();
            }
        },
    );
});
