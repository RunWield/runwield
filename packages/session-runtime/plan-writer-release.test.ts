import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { approvalHash, openPlanStore, planRevision, PlanInUse } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { continueWorkflowValidation } from "./interactive-validation.ts";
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
    const next = await plans.lock(plan.id, "replacement session", () => Promise.resolve(true));
    await session.dispose();
    assert.equal((await plans.checkWriter(next)).id, plan.id);
});

test("paused validation keeps its writer and the Session cannot silently replace it with a second Plan", async (t) => {
    const { session, plans, plan, writer } = await fixture(t);
    t.after(() => session.dispose());
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
    await plans.advance(writer, { type: "implement" });
    await session.leaveActiveExecutionWorkflow();
    const validate = (entry: typeof plan) =>
        continueWorkflowValidation({
            hostedSession: session,
            planName: entry.name,
            planContent: entry.body,
            triageMeta: { planId: entry.id },
            git: projectGit,
            localCI: { run: () => Promise.resolve({ kind: "canceled", output: "Canceled by user" }) },
        });
    const paused = await validate(plan);
    assert.equal(paused.kind, "paused");
    const resumed = session.getActiveExecutionWorkflow()?.writer;
    assert.ok(resumed, paused.reason ?? "Expected a resumed writer.");
    await plans.checkWriter(resumed);
    await assert.rejects(plans.lock(plan.id, "second client"), PlanInUse);
    const second = await plans.write({ name: "second", body: "Other work" });
    assert.match((await validate(second)).reason ?? "", /Leave changes/);
    assert.equal(session.getActiveExecutionWorkflow()?.writer?.token, resumed.token);
    await plans.checkWriter(resumed);
    await session.leaveActiveExecutionWorkflow();
    await plans.unlock(await plans.lock(plan.id, "next client"));
    await plans.unlock(await plans.lock(second.id, "another client"));
});

test("a shutdown failure still releases the Plan lock", async (t) => {
    const { session, plan, plans } = await fixture(t);
    session.closeMcpIntegration = () => Promise.reject(new Error("disconnect failed"));
    await assert.rejects(session.dispose(), /disconnect failed/);
    await plans.unlock(await plans.lock(plan.id, "next client"));
});
