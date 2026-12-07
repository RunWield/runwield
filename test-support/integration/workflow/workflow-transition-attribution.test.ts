import { setCustomSetting } from "@runwield/pi-ai/settings";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { checkoutEpicDecomposition } from "@runwield/plans/checkout-epic-decomposition";
import { mergeFrontMatterText } from "@runwield/plans/format";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../assertions.ts";
import { join } from "node:path";
import { withWorkflowMetricsFixture } from "../../../src/testing/workflow-metrics-fixture.ts";
import type { WorkflowMetricFixtureRecord } from "../../../src/testing/workflow-metrics-fixture.ts";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { workflowValidationContext } from "@runwield/workflow/validation-execution-context";
import { runExecutionPreparationTransition, runRecoveryTransition } from "@runwield/plans/checkout-transitions";
import {
    runArchiveTransition,
    runImplementationCheckpointTransition,
    runPlanLifecycleEventTransition,
    runReviewReopenTransition,
    runSequenceReviewTransition,
    runValidationOutcomeTransition,
} from "@runwield/plans/testing/checkout-transitions";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import { applySharedPlanReviewDecision } from "@runwield/plans/testing/retained-review";

const options = { planName: "demo", worktreeId: "attempt-demo" };
const transitions = [
    {
        name: "implementation checkpoint",
        run: (projectRoot: string) =>
            runImplementationCheckpointTransition({ ...options, projectRoot, checkpoint: () => Promise.resolve() }),
    },
    {
        name: "Plan review decision",
        run: async (projectRoot: string) => {
            const { plan } = await checkoutPlanLocations.inspect(projectRoot, options.planName);
            assert(plan);
            const result = await applySharedPlanReviewDecision({
                cwd: projectRoot,
                planName: options.planName,
                planPath: plan.path,
                planRevision: plan.revision,
                planWithFrontMatter: plan.markdown,
                originalAttrs: plan.attrs,
                trustedClassification: "PLANNED_CHANGE",
                decision: { approved: true, approvalAction: "later" },
            });
            assertEquals(result.approved, true);
            return { status: "committed" };
        },
    },
    {
        name: "Plan lifecycle event",
        run: (projectRoot: string) =>
            runPlanLifecycleEventTransition({
                ...options,
                projectRoot,
                event: "test",
                record: () => Promise.resolve(),
            }),
    },
    {
        name: "multi-resource Plan lifecycle event",
        run: (projectRoot: string) =>
            runPlanLifecycleEventTransition({
                ...options,
                projectRoot,
                event: "test",
                resources: [
                    { kind: "plan", id: "demo" },
                    { kind: "attempt", id: "attempt-demo" },
                ],
                record: () => Promise.resolve(),
            }),
    },
    {
        name: "execution preparation",
        run: (projectRoot: string) =>
            runExecutionPreparationTransition({
                ...options,
                projectRoot,
                expectedPlanEvent: false,
                prepare: () => Promise.resolve(),
            }),
    },
    {
        name: "Sequence review",
        run: (projectRoot: string) =>
            runSequenceReviewTransition({
                ...options,
                projectRoot,
                approved: true,
                planNames: ["demo"],
                decide: async (ctx) => {
                    await ctx.markEffect("sequence_review_prepared", {});
                    await ctx.markEffect("sequence_review_accepted", {});
                },
            }),
    },
    {
        name: "review reopen",
        run: (projectRoot: string) =>
            runReviewReopenTransition({
                ...options,
                projectRoot,
                reopen: async (ctx) => {
                    await ctx.markEffect("plan_event_recorded", {});
                },
            }),
    },
    {
        name: "validation outcome",
        run: (projectRoot: string) =>
            runValidationOutcomeTransition({
                ...options,
                projectRoot,
                outcome: "passed",
                settle: () => Promise.resolve(),
            }),
    },
    {
        name: "Epic decomposition",
        beforeExecution: true,
        run: async (projectRoot: string, documentRoot: string) => {
            const path = join(documentRoot, "docs/plans/demo.md");
            await fsWriteFile(
                path,
                mergeFrontMatterText(await fsReadFile(path, "utf8"), {
                    classification: "PROJECT",
                    type: "epic",
                    status: "ready_for_work",
                }),
            );
            const result = await checkoutEpicDecomposition.finalize(projectRoot, options.planName, [
                { title: "Child", summary: "Child", affectedPaths: [], dependencies: [], content: "# Child" },
            ]);
            assertEquals(result.childNames, ["demo/child"]);
            return { status: "committed" };
        },
    },
    {
        name: "recovery",
        run: (projectRoot: string) =>
            runRecoveryTransition({ ...options, projectRoot, action: "recover", recover: () => Promise.resolve() }),
    },
    {
        name: "archive",
        run: (projectRoot: string) =>
            runArchiveTransition({ ...options, projectRoot, action: "archive", move: () => Promise.resolve() }),
    },
];

for (const transition of transitions) {
    const association = transition.beforeExecution ? "Plan association" : "attempt and Plan associations";
    test(`${transition.name} observation retains its committed ${association}`, async () => {
        await withWorkflowMetricsFixture(async (metrics) => {
            const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
            return await withRetainedPlanFixture(metrics.projectRoot, async () => {
                try {
                    const result = await transition.run(metrics.projectRoot, fixture.executionCwd);
                    assertEquals(result.status, "committed");
                    // Archive and decomposition record from the Plan document's authoritative checkout.
                    await workflowMetrics.recording.drain();
                    const observationRoot =
                        transition.name === "archive" || transition.name === "Epic decomposition"
                            ? fixture.executionCwd
                            : metrics.projectRoot;
                    const contents = await fsReadFile(workflowMetrics.projects.journalPath(observationRoot), "utf8");
                    const records: WorkflowMetricFixtureRecord[] = contents
                        .trim()
                        .split("\n")
                        .map((line) => JSON.parse(line));
                    const rows = records.filter((row) => row.event === "workflow_transition_committed");
                    assertEquals(rows.length, 1);
                    assertEquals(rows[0].planId, "plan-demo");
                    assertEquals(rows[0].attemptId, transition.beforeExecution ? undefined : options.worktreeId);
                } finally {
                    await fixture.dispose();
                }
            });
        });
    });
}

test("Plans and Workflow use the same consent and event identity for a committed checkout transition", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot);
        try {
            await withRetainedPlanFixture(projectRoot, async () => {
                const prepare = () =>
                    runExecutionPreparationTransition({
                        ...options,
                        projectRoot,
                        expectedPlanEvent: false,
                        prepare: () => Promise.resolve(),
                    });
                await setCustomSetting("workflowMetrics", false, "project", projectRoot);
                const disabled = await prepare();
                assertEquals(disabled.status, "committed");
                assertEquals((await readMetrics()).length, 0);

                await setCustomSetting("workflowMetrics", true, "project", projectRoot);
                const committed = await prepare();
                assertEquals(committed.status, "committed");
                const replay = await workflowMetrics.outcomes.recordWithAttempt(projectRoot, {
                    category: "recovery",
                    event: "workflow_transition_committed",
                    operation: committed.operation,
                    operationId: committed.transitionId,
                    transitionId: committed.transitionId,
                    attemptId: options.worktreeId,
                    planName: options.planName,
                    outcome: "succeeded",
                });
                assertEquals(replay.persisted, true);
                const rows = (await readMetrics()).filter((row) => row.event === "workflow_transition_committed");
                assertEquals(rows.length, 1);
                assertEquals(rows[0].eventId, workflowMetrics.outcomes.eventId(rows[0].event, committed.transitionId));
                assertEquals([rows[0].attemptId, rows[0].planId], ["attempt-demo", "plan-demo"]);
                assertEquals(
                    [rows[0].planName, rows[0].managedSessionId, rows[0].segmentId],
                    [undefined, undefined, undefined],
                );
            });
        } finally {
            await fixture.dispose();
        }
    });
});

test("restored execution Plan observation retains its committed attempt Plan association", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
        return await withRetainedPlanFixture(metrics.projectRoot, async () => {
            try {
                await fsRm(join(fixture.executionCwd, "docs/plans/demo.md"));
                await fsWriteFile(join(fixture.executionCwd, "feature.txt"), "implemented feature\n");
                await git(fixture.executionCwd, ["add", "."]);
                await git(fixture.executionCwd, ["commit", "-m", "Implementation without Plan copy"]);
                const result = await workflowValidationContext.resolve({
                    projectRoot: metrics.projectRoot,
                    planName: "demo",
                });
                assertEquals(result.kind, "ok");
                assert(result.kind === "ok");
                assertEquals(result.restoredPlanFile, { relativePath: "docs/plans/demo.md" });
                const rows = (await metrics.readMetrics()).filter(
                    (row) => row.event === "execution_context_resolution" && row.v === 2,
                );
                assertEquals(rows.length, 1);
                assertEquals([rows[0].attemptId, rows[0].planId], ["attempt-demo", "plan-demo"]);
            } finally {
                await fixture.dispose();
            }
        });
    });
});
