import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { AttachedJsonObject, AttachedLifecycleOperationName } from "@runwield/workflow/attached-operations";

import { runOperation } from "./attached-test-fixture.ts";

const evidence = { host: "claude-code", hostVersion: "2.1.303", adapterVersion: "0.2.0", adapterContract: 1 };

test("Attached planning and browser approval use the saved Plan and its stable ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-connect-store-"));
    const run = (name: AttachedLifecycleOperationName, input: AttachedJsonObject) =>
        runOperation(name, root, { evidence, ...input });
    try {
        const activation = await run("activate", {
            operationId: "activate",
            payload: { requestText: "Add a dark mode toggle", hostRequestId: "request" },
        });
        assert(activation.ok && "workflow" in activation, JSON.stringify(activation));
        const { workflowId, nextAction: triage } = activation.workflow;
        assert.equal(triage.kind, "triage");
        const advance = (
            name: AttachedLifecycleOperationName,
            expectedRevision: number,
            payload: AttachedJsonObject,
            operationId = name,
        ) => run(name, { workflowId, operationId, expectedRevision, payload });
        const routed = await advance("triage_report", activation.workflow.revision, {
            actionId: triage.actionId,
            outcome: {
                routingIntent: "PLANNED_CHANGE",
                workKind: "FEATURE",
                complexity: "LOW",
                summary: "Add a theme",
            },
        });
        assert(routed.ok && "workflow" in routed, JSON.stringify(routed));
        const planner = routed.workflow.nextAction;
        assert.equal(planner.kind, "plan");
        const started = await advance("start_planning", routed.workflow.revision, { actionId: planner.actionId });
        assert(started.ok && "workflow" in started, JSON.stringify(started));
        const body = "# Dark mode\n\nAdd a toggle.";
        const written = await advance("write_plan", started.workflow.revision, {
            actionId: planner.actionId,
            name: "dark",
            mode: "review",
            body: body,
        });
        assert(written.ok && "workflow" in written, JSON.stringify(written));
        const planId = written.workflow.plan?.planId;
        assert(planId);
        const { plans } = openPlanStore(await projects.open(root));
        assert.equal((await plans.get(planId)).body, body);
        const opened = await openAttachedReviewRound(root, workflowId);
        assert.equal(opened.kind, "opened");
        assert.equal(opened.basis.planPath, `plan:${planId}`);
        const writer = await plans.lock(planId, "another client");
        try {
            await assert.rejects(
                applyAttachedReviewDecision(root, workflowId, opened.basis, {
                    approved: true,
                    approvalAction: "run",
                }),
                /in use/,
            );
        } finally {
            await plans.unlock(writer);
        }
        const refreshed = await openAttachedReviewRound(root, workflowId);
        assert.equal(refreshed.kind, "opened");
        await applyAttachedReviewDecision(root, workflowId, refreshed.basis, { approved: true, approvalAction: "run" });
        const approved = await plans.get(planId);
        assert.equal(approved.state.status, "ready_for_work");
        assert.equal(approved.state.approvedHash, opened.basis.displayedVersion.documentRevision);
        assert.equal((await plans.list()).length, 1);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
