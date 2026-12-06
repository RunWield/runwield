import { workflowMetrics } from "@runwield/workflow/metrics";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { mkdir, readFile as fsReadFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { git } from "../../../src/shared/git-test-fixture.ts";
import { setCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession, type ManagedSessionMetadata } from "@runwield/session-runtime/host";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { captureTranscriptEvidence } from "@runwield/session-runtime/transcript";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { withWorkflowMetricsFixture } from "../../../src/testing/workflow-metrics-fixture.ts";
import { sessionExecutionRecording } from "@runwield/session-runtime/execution-recording";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { attachRecorder, makeUi, runValidationPhase } from "./validation-test-helpers.ts";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import type { WorkflowMetricFixtureRecord } from "../../../src/testing/workflow-metrics-fixture.ts";

async function readRows(root: string): Promise<WorkflowMetricFixtureRecord[]> {
    await workflowMetrics.recording.drain();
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
                        assertEquals(completed[0].planId, "plan-demo");
                        assertEquals(completed[0].attemptId, "attempt-demo");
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
        const recorder = sessionExecutionRecording.create({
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
        await workflowMetrics.outcomes.capture(projectRoot, {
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

async function commitManagedPlanAssociation(projectRoot: string, planId: string, planName: string) {
    const store = openLocalFileSessionStore();
    try {
        const project = store.ensureRuntimeProject({ root: projectRoot });
        const directory = getRunWieldSessionDir(projectRoot);
        await mkdir(directory, { recursive: true });
        const piSessionId = crypto.randomUUID();
        const ts = "2026-01-01T00:00:00.000Z";
        const transcriptPath = join(directory, `2026-01-01T00-00-00-000Z_${piSessionId}.jsonl`);
        await writeFile(
            transcriptPath,
            JSON.stringify({ type: "session", id: piSessionId, version: 3, timestamp: ts, cwd: projectRoot }) + "\n",
        );
        const { session, segment, proof } = await store.ensureSessionCatalogRecordAndAcquire({
            locator: {
                projectId: project.projectId,
                piSessionId,
                transcriptPath,
                transcriptCwd: projectRoot,
                source: "created",
            },
            activation: { ownerInstanceId: "workflow-metrics-fixture", ownerProcessKind: "test", phase: "preparing" },
        });
        const data = {
            planId,
            planName,
            purpose: "execution" as const,
            segmentId: segment.segmentId,
            segmentKind: segment.kind,
            recordedAt: "2026-01-01T00:00:01.000Z",
        };
        await writeFile(
            transcriptPath,
            JSON.stringify({
                type: "custom",
                customType: "runwield.plan_association",
                id: "committed-association",
                timestamp: data.recordedAt,
                data,
            }) + "\n",
            { flag: "a" },
        );
        store.stagePlanAssociation(proof, data);
        const hydrated = store.changeSessionActivationPhase(proof, "hydrated");
        const checkpoint = store.changeSessionActivationPhase(hydrated, "checkpointing");
        const evidence = await captureTranscriptEvidence({ transcriptPath, transcriptCwd: projectRoot });
        store.publishGenerationAndRelease(checkpoint, { ...evidence, generation: 0 });
        return {
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            piSessionId,
            transcriptPath,
            currentSegmentId: segment.segmentId,
            generation: 0,
            name: null,
            activeAgent: null,
            workflowContext: null,
        } satisfies ManagedSessionMetadata;
    } finally {
        store.close();
    }
}

test("a missing validation command records an incomplete attempt against the committed Session Plan", async () => {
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
                const committedPlanId = "plan-committed-in-session";
                const attemptId = "attempt-demo";
                const registeredAttempt = await readCheckoutWorktree(runtime.projectRoot, attemptId);
                assertEquals(registeredAttempt?.planId, "plan-demo");
                const managed = await commitManagedPlanAssociation(runtime.projectRoot, committedPlanId, "demo");
                hostedSession.setManagedMetadata(managed);
                const plan = await checkoutPlanDocuments.open(fixture.executionCwd).load("demo");
                assert(plan);
                hostedSession.setActiveExecutionWorkflow({
                    planName: "demo",
                    triageMeta: plan.attrs,
                    executionAgent: "engineer",
                    projectRoot: runtime.projectRoot,
                    executionCwd: fixture.executionCwd,
                    executionMode: "worktree",
                    worktreeId: attemptId,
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
                const rows = await readRows(runtime.projectRoot);
                const attempts = rows.filter((row) => row.event === "validation_attempt");
                const recovery = rows.filter((row) => row.event === "operational_recovery");
                assertEquals(recovery.length, 1);
                assertEquals(recovery[0].outcome, "ongoing");
                assertEquals(attempts.length, 1);
                assertEquals(attempts[0].outcome, "incomplete");
                for (const row of [attempts[0], recovery[0]]) {
                    assertEquals(row.planId, committedPlanId);
                    assertEquals(row.managedSessionId, managed.runwieldSessionId);
                    assertEquals(row.segmentId, managed.currentSegmentId);
                    assertEquals(row.attemptId, attemptId);
                }
                assertEquals(ui.toolCalls.length, 0);
            } finally {
                hostedSession.dispose();
                await fixture.dispose();
            }
        });
    });
});
