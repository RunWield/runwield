import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { runOperation, withProject } from "./attached-test-fixture.ts";
import { completionInput, implementing } from "./execution-test-fixture.ts";

test("a superseded Attached worker cannot commit changes after a confirmed Plan takeover", async () => {
    await withProject(async (root) => {
        const issued = await implementing(root);
        const cwd = issued.workflow.execution!.executionCwd!;
        const planId = issued.workflow.plan!.planId;
        const { plans } = openPlanStore(await projects.open(root));
        const writer = await plans.lock(planId, "other client", () => Promise.resolve(true));
        try {
            const head = await git(cwd, ["rev-parse", "HEAD"]);
            await writeFile(join(cwd, "change.ts"), "export const value = 3;");
            const rejected = await runOperation("task_completed", root, completionInput(issued.workflow));
            assert(!rejected.ok);
            assert.equal(await git(cwd, ["rev-parse", "HEAD"]), head);
            assert.equal((await plans.checkWriter(writer)).state.status, "in_progress");
        } finally {
            await plans.unlock(writer);
        }
    });
});
