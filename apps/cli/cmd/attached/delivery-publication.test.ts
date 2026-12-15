import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { toDelivery } from "./delivery-test-fixture.ts";

test("a failed publication preserves passed validation and can retry after the landing branch is repaired", async () => {
    const fixture = await attachedValidationFixture({ deliveryBranch: "main", attrs: { humanReviewMode: "always" } });
    try {
        const reviewing = await toDelivery(fixture);
        assert.equal(reviewing.workflow.nextAction.kind, "code_review");
        await writeFile(join(fixture.root, "implementation.ts"), "export const value = 9; // competing\n");
        await git(fixture.root, ["add", "implementation.ts"]);
        await git(fixture.root, ["commit", "-m", "Change landing branch"]);
        const attempted = await fixture.call("validation_decision", reviewing.workflow, {
            actionId: reviewing.workflow.nextAction.actionId,
            answer: { outcome: "approved" },
        });
        assert(attempted.ok && attempted.workflow.nextAction.kind === "validation", JSON.stringify(attempted));
        const repair = attempted.workflow.nextAction;
        assert(repair.request.kind === "repair");
        const failed = await fixture.plan();
        assert.equal(failed.state.status, "reviewed");
        assert.equal(failed.state.validation.status, "passed");
        assert.equal(failed.state.publication.status, "failed");
        const project = await projects.open(fixture.root);
        const { workRecords } = openPlanStore(project);
        assert.equal((await workRecords.list()).length, 0);
        const stage = repair.request.cwd;
        assert.equal(stage, join(project.path, "staging", fixture.planId));
        await writeFile(join(stage, "implementation.ts"), "export const value = 1; // resolved\n");
        await git(stage, ["add", "implementation.ts"]);
        await git(stage, ["commit", "-m", "Resolve the publication conflict"]);
        const current = await fixture.status();
        assert.equal(current.nextAction.kind, "validation");
        assert.equal(current.nextAction.actionId, repair.actionId);
        const resumed = await fixture.call("task_completed", current, {
            actionId: repair.actionId,
            message: "Resolved the competing implementation in staging.",
        });
        assert(resumed.ok, JSON.stringify(resumed));
        assert.equal(resumed.workflow.nextAction.kind, "recorder");
        assert.equal(await fixture.ciCount(), 1);
        assert.equal((await fixture.plan()).state.publication.status, "published");
    } finally {
        await fixture.close();
    }
});
