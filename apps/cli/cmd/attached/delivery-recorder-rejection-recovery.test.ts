import { test } from "node:test";
import assert from "node:assert/strict";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { spawnAttachedCli } from "./attached-test-fixture.ts";
import { toDelivery } from "./delivery-test-fixture.ts";

test("fresh Core can replace a rejected Recorder submission without creating a second Work Record", async () => {
    const fixture = await attachedValidationFixture({ nonGit: true, attrs: { humanReviewMode: "none" } });
    try {
        const started = await toDelivery(fixture);
        assert.equal(started.workflow.nextAction.kind, "recorder");
        const { workRecords } = openPlanStore(await projects.open(fixture.root));
        const rejected = await fixture.call("work_record_completed", started.workflow, {
            actionId: started.workflow.nextAction.actionId,
            title: "",
            summary: "",
        });
        assert(!rejected.ok);
        assert.deepEqual(await workRecords.list(), []);
        assert.equal((await fixture.plan()).state.status, "reviewed");
        const fresh = await spawnAttachedCli("status", fixture.root, { workflowId: fixture.workflowId });
        assert(fresh.result.ok);
        const current = fresh.result.workflow;
        assert.equal(current.nextAction.kind, "recorder");
        const submitted = await fixture.call("work_record_completed", current, {
            actionId: current.nextAction.actionId,
            title: "Value",
            summary: "The new value was implemented.",
        });
        assert(submitted.ok, JSON.stringify(submitted));
        assert.equal(submitted.workflow.nextAction.kind, "delivered");
        assert.equal((await workRecords.list()).length, 1);
    } finally {
        await fixture.close();
    }
});
