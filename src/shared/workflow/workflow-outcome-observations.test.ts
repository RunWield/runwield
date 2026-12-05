import { workflowMetrics } from "@runwield/workflow/metrics";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import { readFile as fsReadFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../testing/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../cmd/testing/runtime-command-fixture.ts";

import { git } from "../git-test-fixture.ts";
import { setCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "../session/session.ts";
import { withWorkflowMetricsFixture } from "../../testing/workflow-metrics-fixture.ts";
import { ExecutionMetricsRecorder } from "./execution-metrics.ts";
import { recordWorkflowOutcome } from "./outcome-observations.ts";
import { drainWorkflowMetrics } from "./metrics.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { attachRecorder, makeUi, runValidationPhase } from "./validation-test-helpers.ts";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import type { WorkflowMetricFixtureRecord } from "../../testing/workflow-metrics-fixture.ts";

async function readRows(root: string): Promise<WorkflowMetricFixtureRecord[]> {
    await drainWorkflowMetrics();
    return (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
}

for (const completeRepair of [true, false]) {
    test(`failed validation records distinct repair work that is ${completeRepair ? "completed" : "ongoing"}`, async () => {
        await withRuntimeCommandFixture("workflow-outcomes-", async (runtime) => {
            const fixture = await makePublicationOutcomeFixture(runtime.projectRoot);
            return await withRetainedPlanFixture(runtime.projectRoot, async () => {
                const ui = makeUi();
                const hostedSession = attachRecorder(
                    new HostedSession({ id: crypto.randomUUID(), cwd: runtime.projectRoot }),
                    ui,
                );
                try {
                    await setCustomSetting("workflowMetrics", true, "project", runtime.projectRoot);
                    await ensureRootAgentSession({ hostedSession, agentName: "engineer", cwd: fixture.executionCwd });
                    setExactProjectCustomSetting("verification_command", "test -f repair-done", fixture.executionCwd);
                    const plan = await checkoutPlanDocuments.open(fixture.executionCwd).load("demo");
                    assert(plan);
                    hostedSession.setActiveExecutionWorkflow({
                        planName: "demo",
                        triageMeta: plan.attrs,
                        executionAgent: "engineer",
                        projectRoot: runtime.projectRoot,
                        executionCwd: fixture.executionCwd,
                        executionMode: "worktree",
                        worktreeId: "attempt-demo",
                        worktreeBranch: "worktree/demo",
                        worktreeBaseBranch: "main",
                        baselineTree: await git(fixture.executionCwd, ["rev-parse", "HEAD^{tree}"]),
                        validationContinuation: true,
                    });
                    runtime.setModelResponseFactories(
                        completeRepair
                            ? [
                                  () => fauxAssistantMessage(fauxToolCall("bash", { command: "touch repair-done" })),
                                  () =>
                                      fauxAssistantMessage(
                                          fauxToolCall("task_completed", { message: "- Fixed the failed check." }),
                                      ),
                              ]
                            : [
                                  () =>
                                      fauxAssistantMessage(
                                          fauxText("The turn was interrupted. Continue this repair later."),
                                      ),
                              ],
                    );
                    const result = await runValidationPhase({
                        hostedSession,
                        planName: "demo",
                        planContent: plan.markdown,
                        triageMeta: plan.attrs,
                        localCI: {
                            run: (args) =>
                                sessionMechanicalValidation.run({ ...args, settingsPolicy: "exact-project" }),
                        },
                    });
                    assertEquals(result.kind, "paused");
                    const rows = await readRows(runtime.projectRoot);
                    const linked = rows.filter((row) => row.v === 2);
                    assertEquals(new Set(linked.map((row) => `${row.recorderId}:${row.seq}`)).size, linked.length);
                    const validations = rows.filter((row) => row.event === "validation_attempt");
                    const repairs = rows.filter((row) => row.event === "repair_round");
                    assertEquals(validations.length, completeRepair ? 2 : 1);
                    assertEquals(validations[0].outcome, "failed");
                    assertEquals(repairs.length, 1);
                    assertEquals(repairs[0].outcome, "ongoing");
                    const completed = rows.filter((row) => row.event === "repair_round_finished");
                    assertEquals(completed.length, completeRepair ? 1 : 0);
                    if (completeRepair) {
                        assertEquals(completed[0].outcome, "succeeded");
                        assertEquals(completed[0].roundId, repairs[0].roundId);
                    }
                    assertEquals(repairs[0].roundId, repairs[0].operationId);
                    assert(repairs[0].eventId !== validations[0].eventId);
                    assert(repairs[0].operationId !== validations[0].operationId);
                    for (const row of [...validations, ...repairs]) {
                        assertEquals(row.v, 2);
                        assertEquals(row.planId, "plan-demo");
                        assertEquals(row.attemptId, "attempt-demo");
                        assertEquals(row.details, undefined);
                    }
                    assertEquals(rows.filter((row) => row.outcome === "abandoned").length, 0);
                    if (completeRepair) {
                        assertEquals(validations[1].outcome, "succeeded");
                        const attempt = await fixture.confirm();
                        assert((await openPublication(runtime.projectRoot).resume(attempt).cleanup()).complete);
                        const delivered = (await readRows(runtime.projectRoot)).filter(
                            (row) => row.event === "publication_confirmed",
                        );
                        assertEquals(delivered.length, 1);
                        assertEquals(delivered[0].planId, "plan-demo");
                    }
                } finally {
                    hostedSession.dispose();
                    await fixture.dispose();
                }
            });
        });
    });
}

test("interrupted non-Plan work stays ongoing and tool fan-out creates no model requests", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const recorder = new ExecutionMetricsRecorder({
            projectRoot,
            sessionId: "discussion",
            executionId: "discussion-turn",
            agentName: "engineer",
            provider: "anthropic",
            model: "claude-sonnet",
            backend: "pi",
            sourceSurface: "tui",
            executionKind: "root",
            mode: "foreground",
        });
        await recorder.recordExecutionStart();
        await recorder.recordToolStart("batch", "code_batch", {
            operations: [
                { op: "show", target: "Example" },
                { op: "outline", file: "src/example.ts" },
            ],
        });
        await recorder.recordToolFinish("batch", "code_batch", {
            outcome: "canceled",
            result: { details: { results: [{ status: "success" }] } },
        });
        await recorder.settleExecution("canceled");
        await recordWorkflowOutcome(projectRoot, {
            category: "execution",
            event: "plan_execution_result",
            operationId: "discussion-turn",
            outcome: "ongoing",
        });
        const rows = await readMetrics();
        assertEquals(rows.filter((row) => row.event === "tool_operation").length, 2);
        assertEquals(rows.filter((row) => row.event === "model_usage").length, 0);
        assertEquals(
            rows.some((row) => row.modelRequestId),
            false,
        );
        assertEquals(rows.find((row) => row.event === "plan_execution_result")?.outcome, "ongoing");
        assertEquals(
            rows.some((row) => row.planId || row.attemptId || row.outcome === "abandoned"),
            false,
        );
        assertEquals(rows.filter((row) => row.event === "publication_confirmed").length, 0);
    });
});

test("a missing validation command records incomplete checks rather than a failed verdict", async () => {
    await withRuntimeCommandFixture("workflow-operational-outcome-", async (runtime) => {
        const fixture = await makePublicationOutcomeFixture(runtime.projectRoot);
        return await withRetainedPlanFixture(runtime.projectRoot, async () => {
            const ui = makeUi();
            ui.promptText = () => Promise.resolve(null);
            const hostedSession = attachRecorder(
                new HostedSession({ id: crypto.randomUUID(), cwd: runtime.projectRoot }),
                ui,
            );
            try {
                await setCustomSetting("workflowMetrics", true, "project", runtime.projectRoot);
                await ensureRootAgentSession({ hostedSession, agentName: "engineer", cwd: fixture.executionCwd });
                const plan = await checkoutPlanDocuments.open(fixture.executionCwd).load("demo");
                assert(plan);
                hostedSession.setActiveExecutionWorkflow({
                    planName: "demo",
                    triageMeta: plan.attrs,
                    executionAgent: "engineer",
                    projectRoot: runtime.projectRoot,
                    executionCwd: fixture.executionCwd,
                    executionMode: "worktree",
                    worktreeId: "attempt-demo",
                    worktreeBranch: "worktree/demo",
                    worktreeBaseBranch: "main",
                    baselineTree: await git(fixture.executionCwd, ["rev-parse", "HEAD^{tree}"]),
                    validationContinuation: true,
                });
                await runValidationPhase({
                    hostedSession,
                    planName: "demo",
                    planContent: plan.markdown,
                    triageMeta: plan.attrs,
                    localCI: {
                        run: (args) => sessionMechanicalValidation.run({ ...args, settingsPolicy: "exact-project" }),
                    },
                });
                const attempts = (await readRows(runtime.projectRoot)).filter(
                    (row) => row.event === "validation_attempt",
                );
                assertEquals(
                    attempts.map((row) => row.outcome),
                    ["incomplete"],
                );
                assertEquals(ui.toolCalls.length, 0);
            } finally {
                hostedSession.dispose();
                await fixture.dispose();
            }
        });
    });
});
