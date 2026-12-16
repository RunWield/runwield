import { planTriage } from "@runwield/workflow/state";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { mkdir, readFile as fsReadFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals } from "../../assertions.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { setCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession, type ManagedSessionMetadata } from "@runwield/session-runtime/host";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { captureTranscriptEvidence } from "@runwield/session-runtime/transcript";
import { withWorkflowMetricsFixture } from "../tools/testing/tool-metrics-fixture.ts";
import { sessionExecutionRecording } from "@runwield/session-runtime/execution-recording";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { attachRecorder, makeUi, runValidationPhase } from "./validation-test-helpers.ts";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import type { WorkflowMetricFixtureRecord } from "../tools/testing/tool-metrics-fixture.ts";

async function readRows(root: string): Promise<WorkflowMetricFixtureRecord[]> {
    await workflowMetrics.recording.drain();
    return (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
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
        const ui = makeUi();
        ui.promptText = () => Promise.resolve(null);
        const hostedSession = attachRecorder(
            new HostedSession({ id: crypto.randomUUID(), cwd: runtime.projectRoot }),
            ui,
        );
        try {
            await setCustomSetting("workflowMetrics", true, "project", runtime.projectRoot);
            const plan = await fixture.plans.get(fixture.planId);
            const managed = await commitManagedPlanAssociation(runtime.projectRoot, plan.id, plan.name);
            hostedSession.setManagedMetadata(managed);
            const writer = await fixture.plans.lock(plan.id, "validation");
            hostedSession.setActiveExecutionWorkflow({ ...fixture.state, writer });
            const result = await runValidationPhase({
                hostedSession,
                planName: plan.name,
                planContent: plan.body,
                triageMeta: planTriage(plan),
                localCI: sessionMechanicalValidation,
            });
            assertEquals(result.kind, "paused");
            const rows = await readRows(runtime.projectRoot);
            const attempts = rows.filter((row) => row.event === "validation_attempt");
            const recovery = rows.filter((row) => row.event === "operational_recovery");
            assertEquals(recovery.length, 1);
            assertEquals(recovery[0].outcome, "ongoing");
            assertEquals(attempts.length, 1);
            assertEquals(attempts[0].outcome, "incomplete");
            for (const row of [attempts[0], recovery[0]]) {
                assertEquals(row.planId, plan.id);
                assertEquals(row.managedSessionId, managed.runwieldSessionId);
                assertEquals(row.segmentId, managed.currentSegmentId);
                assertEquals(row.attemptId, plan.state.executionId);
            }
            assertEquals(ui.toolCalls.length, 0);
        } finally {
            await hostedSession.dispose();
            await fixture.dispose();
        }
    });
});
