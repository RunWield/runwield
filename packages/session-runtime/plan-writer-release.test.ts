import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { HostedSession } from "./hosted-session.ts";

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "runwield-writer-release-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "changes", body: "Implement the Plan." });
    const writer = await plans.lock(plan.id, "first session");
    const session = new HostedSession({ id: crypto.randomUUID(), cwd: root });
    session.setActiveExecutionWorkflow({
        project,
        writer,
        planName: plan.name,
        triageMeta: { planId: plan.id },
        executionAgent: "engineer",
    });
    return { plans, plan, writer, session };
}

test("leaving an active Plan releases its writer", async (t) => {
    const { plans, plan, session } = await fixture(t);
    await session.leaveActiveExecutionWorkflow();
    assert.equal(session.getActiveExecutionWorkflow(), null);
    const next = await plans.lock(plan.id, "another session");
    assert.equal(next.owner, "another session");
    await session.dispose();
    await plans.checkWriter(next);
});

test("disposing a Session releases its active Plan writer", async (t) => {
    const { plans, plan, session } = await fixture(t);
    await session.dispose();
    assert.equal((await plans.lock(plan.id, "another session")).owner, "another session");
});

test("disposing a replaced Session preserves the current writer", async (t) => {
    const { plans, plan, session } = await fixture(t);
    const next = await plans.lock(plan.id, "replacement session", async () => true);
    await session.dispose();
    assert.equal((await plans.checkWriter(next)).id, plan.id);
});
