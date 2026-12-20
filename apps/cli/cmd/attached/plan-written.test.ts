import { test } from "node:test";
import assert from "node:assert/strict";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import { compactStatus } from "./presentation.ts";
import { git } from "../../../../test-support/git-test-fixture.ts";
import {
    EVIDENCE,
    planWrittenInput,
    preparePlanning,
    reachPlanning,
    readRecordBytes,
    runOperation,
    spawnAttachedCli,
    withProject,
} from "./attached-test-fixture.ts";

const body = "# Dark mode toggle\n\n## Implementation Steps\n\n1. Add the toggle.";

test("plan_written creates a draft and records its stable reference for new processes", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const prepared = await preparePlanning(root, planning);
        const input = planWrittenInput({ ...prepared, contextMarkdown: body, executionAgent: "frontend-engineer" });
        const submitted = await runOperation("plan_written", root, input);
        assert(submitted.ok && submitted.workflow.plan, JSON.stringify(submitted));
        assert.equal(submitted.workflow.state, "awaiting_review");
        const { planId, planName } = submitted.workflow.plan;
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const saved = await plans.get(planId);
        assert.equal(saved.name, planName);
        assert.equal(saved.body, body);
        assert.equal(saved.state.status, "draft");
        assert.equal(saved.initialSettings.executionAgent, "frontend-engineer");
        assert.equal(await openRegistry(project).get(planId), undefined);
        assert.equal(await git(root, ["status", "--porcelain", "--untracked-files=all"]), "?? .wld/project.json");
        const bytes = await readRecordBytes(root, planning.workflowId);
        const fresh = await spawnAttachedCli("status", root, { workflowId: planning.workflowId, evidence: EVIDENCE });
        assert.equal(fresh.code, 0, fresh.stderr);
        assert.deepEqual(fresh.result, JSON.parse(JSON.stringify(compactStatus(submitted, null))));
        assert.deepEqual(await runOperation("plan_written", root, input), submitted);
        assert.equal(await readRecordBytes(root, planning.workflowId), bytes);
        assert.equal((await plans.list()).length, 1);
    });
});

test("a selected saved Plan requires the revision read by the Planner before replacing its body", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const { plans } = openPlanStore(await projects.open(root));
        const saved = await plans.write({ name: "saved", body: "# Original" });
        const prepared = await preparePlanning(root, planning, EVIDENCE, { planId: saved.id, planName: saved.name });
        const read = await runOperation("read_plan", root, {
            workflowId: planning.workflowId,
            actionId: planning.actionId,
            evidence: EVIDENCE,
            resource: "body.md",
        });
        assert(read.ok && "planRevision" in read);
        const input = planWrittenInput({ ...prepared, planName: saved.id, contextMarkdown: body });
        const stale = await runOperation("plan_written", root, input);
        assert(!stale.ok);
        assert.equal((await plans.get(saved.id)).body, saved.body);
        const valid = await runOperation("plan_written", root, {
            ...input,
            payload: {
                actionId: planning.actionId,
                planName: saved.id,
                contextMarkdown: body,
                expectedRevision: read.planRevision!,
            },
        });
        assert(valid.ok, JSON.stringify(valid));
        assert.equal(valid.workflow.plan?.planId, saved.id);
        assert.equal((await plans.get(saved.id)).body, body);
    });
});

test("a rejected submission can be corrected and concurrent submissions save only the accepted draft", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const prepared = await preparePlanning(root, planning);
        const { plans } = openPlanStore(await projects.open(root));
        const invalid = await runOperation(
            "plan_written",
            root,
            planWrittenInput({ ...prepared, executionAgent: "unknown", contextMarkdown: body }),
        );
        assert(!invalid.ok);
        assert.deepEqual(await plans.list(), []);
        const results = await Promise.all(
            ["one", "two"].map((planName) =>
                runOperation(
                    "plan_written",
                    root,
                    planWrittenInput({
                        ...prepared,
                        operationId: `write-${planName}`,
                        planName,
                        contextMarkdown: body,
                    }),
                ),
            ),
        );
        const passed = results.filter((result) => result.ok);
        assert.equal(passed.length, 1);
        assert.deepEqual(
            (await plans.list()).map(({ id }) => id),
            [passed[0].workflow.plan?.planId],
        );
    });
});
