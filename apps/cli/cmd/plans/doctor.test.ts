import { test, expect } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { approvalHash } from "@runwield/plan-store";
import { openRegistry } from "@runwield/projects";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("doctor reports a missing worktree and an external change without approving edits or breaking an active writer", async () => {
    const { project, plans, run } = await planCommandFixture();
    const plan = await plans.write({ name: "approved", body: "Accepted text" });
    const approved = await plans.approve(plan.id, approvalHash(plan.body));
    const writer = await plans.lock(plan.id, "TUI");
    await openRegistry(project).setWorktree(plan.id, `worktrees/${plan.id}`);
    await writeFile(join(project.path, "plans", plan.name, "body.md"), "New instructions");
    const report = await run("doctor", "--repair");
    expect(report).toContain("changed after approval");
    expect(report).toContain("needs worktree");
    const current = await plans.checkWriter(writer);
    expect(current.body).toBe("New instructions");
    expect(current.state.approvedHash).toBe(approved.state.approvedHash);
    await plans.unlock(writer);
});
