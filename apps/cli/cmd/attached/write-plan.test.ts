import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import { locateAttachedWorkflows, type AttachedWorkflowRecord } from "@runwield/workflow/attached-record-store";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import { compactStatus } from "./presentation.ts";
import { git } from "../../../../test-support/git-test-fixture.ts";
import {
    EVIDENCE,
    writePlanInput,
    preparePlanning,
    reachPlanning,
    readRecordBytes,
    runOperation,
    spawnAttachedCli,
    withProject,
} from "./attached-test-fixture.ts";

const body = "# Dark mode toggle\n\n## Implementation Steps\n\n1. Add the toggle.";

test("write_plan creates a draft and records its stable reference for new processes", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const prepared = await preparePlanning(root, planning);
        const input = writePlanInput({
            ...prepared,
            name: "dark-mode-toggle",
            body,
            settings: { executionAgent: "frontend-engineer" },
        });
        const submitted = await runOperation("write_plan", root, input);
        assert(submitted.ok && submitted.workflow.plan, JSON.stringify(submitted));
        assert.equal(submitted.workflow.state, "awaiting_planning");
        assert.equal(submitted.workflow.revision, prepared.expectedRevision + 1);
        assert.equal(submitted.workflow.nextAction.kind, "plan");
        assert.equal(submitted.workflow.nextAction.actionId, planning.actionId);
        assert.equal(submitted.workflow.review, null);
        const { planId, planName } = submitted.workflow.plan;
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const saved = await plans.get(planId);
        assert.equal(saved.name, planName);
        assert.equal(saved.body, body);
        assert.equal(saved.state.status, "draft");
        assert.equal(saved.settings.executionAgent, "frontend-engineer");
        assert.equal(await openRegistry(project).get(planId), undefined);
        assert.equal(await git(root, ["status", "--porcelain", "--untracked-files=all"]), "?? .wld/project.json");
        const bytes = await readRecordBytes(root, planning.workflowId);
        const fresh = await spawnAttachedCli("status", root, { workflowId: planning.workflowId, evidence: EVIDENCE });
        assert.equal(fresh.code, 0, fresh.stderr);
        assert.deepEqual(fresh.result, JSON.parse(JSON.stringify(compactStatus(submitted, null))));
        assert.deepEqual(await runOperation("write_plan", root, input), submitted);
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
        const input = writePlanInput({ ...prepared, body });
        const stale = await runOperation("write_plan", root, input);
        assert(!stale.ok);
        assert.equal((await plans.get(saved.id)).body, saved.body);
        const valid = await runOperation("write_plan", root, {
            ...input,
            payload: {
                actionId: planning.actionId,
                body,
                expectedHash: read.planRevision!,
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
            "write_plan",
            root,
            writePlanInput({ ...prepared, name: "invalid", settings: { executionAgent: "unknown" }, body }),
        );
        assert(!invalid.ok);
        assert.deepEqual(await plans.list(), []);
        const results = await Promise.all(
            ["one", "two"].map((name) =>
                runOperation(
                    "write_plan",
                    root,
                    writePlanInput({
                        ...prepared,
                        operationId: `write-${name}`,
                        name,
                        body,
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

test("Connect reads and revises its linked draft before a review-only submission", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const prepared = await preparePlanning(root, planning);
        const initialReceipt = await runOperation(
            "write_plan",
            root,
            writePlanInput({ ...prepared, name: "linked", body }),
        );
        assert(initialReceipt.ok && initialReceipt.workflow.plan);
        const planId = initialReceipt.workflow.plan.planId;
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const saved = await plans.getById(planId);
        const readInput = {
            workflowId: planning.workflowId,
            actionId: planning.actionId,
            evidence: EVIDENCE,
            resource: "body.md",
        };
        const request = { ...prepared, expectedRevision: initialReceipt.workflow.revision };
        const bytes = await readRecordBytes(root, planning.workflowId);
        const refused = await runOperation("write_plan", root, writePlanInput({ ...request, operationId: "selector" }));
        assert(!refused.ok);
        assert.match(refused.rejection.message, /Use read_plan/);
        assert.equal(await readRecordBytes(root, planning.workflowId), bytes);

        const read = await spawnAttachedCli("read_plan", root, readInput);
        assert(read.result.ok && "planRevision" in read.result && read.result.planRevision);
        assert.equal(read.result.planId, planId);
        assert.equal(read.result.status, "draft");
        assert.deepEqual(read.result.dependencies, []);
        assert.equal(await readRecordBytes(root, planning.workflowId), bytes);
        const edited = await runOperation(
            "write_plan",
            root,
            writePlanInput({
                ...request,
                operationId: "edit",
                expectedHash: read.result.planRevision,
                body: "# Revised body",
            }),
        );
        assert(edited.ok);
        assert.equal(edited.workflow.state, "awaiting_planning");
        assert.equal(edited.workflow.revision, request.expectedRevision + 1);
        assert.equal(edited.workflow.plan?.planId, planId);
        assert.equal(edited.workflow.nextAction.kind, "plan");
        assert(edited.workflow.nextAction.kind === "plan");
        assert.equal(edited.workflow.nextAction.actionId, planning.actionId);
        const current = { ...request, expectedRevision: edited.workflow.revision };
        const afterEdit = await readRecordBytes(root, planning.workflowId);
        const stale = await runOperation(
            "write_plan",
            root,
            writePlanInput({
                ...current,
                operationId: "stale",
                mode: "review",
                expectedHash: read.result.planRevision,
                name: "wrong",
                body,
            }),
        );
        assert(!stale.ok);
        assert.match(stale.rejection.message, /changed/);
        assert.equal(await readRecordBytes(root, planning.workflowId), afterEdit);
        assert.equal((await plans.getById(planId)).body, "# Revised body");
        assert.equal((await plans.getById(planId)).name, saved.name);

        const dir = join(project.path, "plans", saved.name);
        const snapshot = () =>
            Promise.all(
                ["body.md", `${planId}.json`].map(async (file) => {
                    const path = join(dir, file);
                    return { bytes: await readFile(path), mtime: (await stat(path)).mtimeMs };
                }),
            );
        const beforeReview = await snapshot();
        const reviewing = await runOperation(
            "write_plan",
            root,
            writePlanInput({ ...current, operationId: "review", mode: "review" }),
        );
        assert(reviewing.ok);
        assert.equal(reviewing.workflow.state, "awaiting_review");
        assert.equal(reviewing.workflow.review?.round, 1);
        assert.deepEqual(await snapshot(), beforeReview);
        const round = await openAttachedReviewRound(root, planning.workflowId);
        assert(round.kind === "opened");
        const feedback = await applyAttachedReviewDecision(root, planning.workflowId, round.basis, {
            feedback: "Clarify scope",
        });
        assert.equal(feedback.kind, "feedback");
        const followup = await runOperation("status", root, { workflowId: planning.workflowId });
        assert(followup.ok);
        assert.equal(followup.workflow.state, "awaiting_planning");
        assert(followup.workflow.nextAction.kind === "plan");
        assert.notEqual(followup.workflow.nextAction.actionId, planning.actionId);
    });
});

test("a historical plan_written acceptance replays without changing the review or its saved evidence", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const prepared = await preparePlanning(root, planning);
        const input = writePlanInput({ ...prepared, name: "legacy", body, mode: "review", operationId: "legacy" });
        const opened = await runOperation("write_plan", root, input);
        assert(opened.ok);
        const file = join(locateAttachedWorkflows(root).workflowsDir, `${planning.workflowId}.json`);
        const record: AttachedWorkflowRecord = JSON.parse(await readFile(file, "utf8"));
        const receipt = record.acceptedOperations.legacy.result;
        assert(receipt.ok);
        receipt.operation = "plan_written";
        const original = JSON.stringify(record);
        await writeFile(file, original);
        assert.deepEqual(await runOperation("write_plan", root, input), receipt);
        assert.equal(await readFile(file, "utf8"), original);
    });
});

test("Connect refuses review-only submission after the linked Plan starts execution", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const { plans } = openPlanStore(await projects.open(root));
        const draft = await plans.write({ name: "running", body });
        const prepared = await preparePlanning(root, planning, EVIDENCE, { planId: draft.id, planName: draft.name });
        const writer = await plans.lock(draft.id, "Execution");
        await plans.approve(draft.id, approvalHash(body), writer);
        await plans.start(writer);
        await plans.unlock(writer);
        const before = await readRecordBytes(root, planning.workflowId);

        const result = await runOperation("write_plan", root, writePlanInput({ ...prepared, mode: "review" }));
        assert(!result.ok);
        assert.match(result.rejection.message, /Plan Deviation or pair checkpoint/);
        assert.equal(await readRecordBytes(root, planning.workflowId), before);
    });
});
