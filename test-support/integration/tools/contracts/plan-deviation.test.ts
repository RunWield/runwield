import { test } from "node:test";
import { equal, match, deepEqual, ok } from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash } from "@runwield/plan-store";
import { HostedSession } from "@runwield/session-runtime/host";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";

import { createPlanDeviationTool } from "@runwield/session-runtime/host/native-tools/plan-deviation";

type PlanDeviationTool = ReturnType<typeof createPlanDeviationTool>;
type PlanDeviationToolContext = Parameters<PlanDeviationTool["execute"]>[4];

async function executeDeviation(tool: PlanDeviationTool, callId: string, supersededRequirement = original) {
    const context = {} as PlanDeviationToolContext;
    return await tool.execute(
        callId,
        {
            supersededRequirement,
            replacementRequirement: "Keep the existing navigation.",
            reason: "The user chose continuity during Pair Execution.",
        },
        undefined,
        undefined,
        context,
    );
}

const original = "Replace the old navigation.";
const replacement = "Keep the existing navigation.";
async function fixture(response: RuntimeInteractionResponse, style: "pair" | "autonomous" = "pair", body = original) {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "deviation-")));
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "release", body: "Release", type: "epic" });
    const plan = await plans.write({ name: "demo-plan", body, parentId: parent.id });
    await plans.approve(plan.id, approvalHash(body));
    const writer = await plans.lock(plan.id, "engineer");
    const running = await plans.start(writer);
    const requests: RuntimeInteractionRequest[] = [];
    const hooks = { during: async () => {} };
    const session = new HostedSession({
        id: "deviation-" + crypto.randomUUID(),
        cwd: project.root,
        interactionAdapter: {
            supportsInteraction: (type) => type === "plan_deviation_confirmation",
            requestInteraction: async (request) => {
                requests.push(request);
                await hooks.during();
                return response;
            },
        },
    });
    session.setActiveExecutionWorkflow({
        project,
        writer,
        executionId: running.state.executionId,
        planName: plan.name,
        triageMeta: { planId: plan.id, classification: "PLANNED_CHANGE" },
        executionAgent: "engineer",
        executionStarted: true,
        collaborationStyle: style,
        projectRoot: project.root,
        executionCwd: project.root,
        executionMode: "worktree",
        worktreeId: "attempt-one",
        worktreeBranch: "worktree/demo",
    });
    const tool = createPlanDeviationTool({ hostedSession: session });
    return {
        project,
        session,
        hooks,
        requests,
        parent,
        plan,
        plans,
        writer,
        execute: (supersededRequirement?: string) => executeDeviation(tool, "call-one", supersededRequirement),
        async close() {
            await session.dispose();
        },
    };
}
for (const style of ["pair", "autonomous"] as const) {
    test(style + " confirms one replacement, advances approval once, and keeps the parent unchanged", async (t) => {
        const f = await fixture({ outcome: "accepted", value: true }, style);
        t.after(f.close);
        const result = await f.execute();
        equal(result.details.decision, "recorded");
        const latest = await f.plans.get(f.plan.id);
        equal(latest.body, replacement);
        equal(latest.state.approvedHash, approvalHash(replacement));
        equal(latest.state.deviations.length, 1);
        equal(latest.state.deviations[0].previousHash, approvalHash(original));
        equal((await f.plans.get(f.parent.id)).body, f.parent.body);
        const repeated = await f.execute();
        ok(repeated.details.decision === "recorded" && repeated.details.alreadyCommitted);
        equal(f.requests.length, 1);
        match(f.requests[0].prompt, /Keep the existing navigation/);
        equal((await f.plans.get(f.plan.id)).state.deviations.length, 1);
    });
    for (const outcome of ["unsupported", "canceled"] as const)
        test(style + " leaves approval unchanged after " + outcome, async (t) => {
            const f = await fixture({ outcome }, style);
            t.after(f.close);
            equal((await f.execute()).details.decision, outcome);
            const latest = await f.plans.get(f.plan.id);
            equal(latest.body, original);
            equal(latest.state.approvedHash, approvalHash(original));
            deepEqual(latest.state.deviations, []);
            if (style === "autonomous") equal(f.session.getActiveExecutionWorkflow()?.pairPauseReason, undefined);
        });
}
for (const change of ["stop", "attempt", "body"] as const)
    test("changing " + change + " during confirmation prevents a stale write", async (t) => {
        const f = await fixture({ outcome: "selected", value: "confirm" });
        t.after(f.close);
        f.hooks.during = async () => {
            const workflow = f.session.getActiveExecutionWorkflow();
            ok(workflow);
            if (change === "body")
                await writeFile(
                    join(f.project.path, "plans", f.parent.name, "children", f.plan.name, "body.md"),
                    "New user text.",
                );
            else
                f.session.setActiveExecutionWorkflow({
                    ...workflow,
                    ...(change === "attempt" ? { executionId: "another-attempt" } : { pairStopRequested: true }),
                });
        };
        equal((await f.execute()).details.decision, "stale");
        const saved = await f.plans.get(f.plan.id);
        equal(saved.body, change === "body" ? "New user text." : original);
        equal(saved.state.approvedHash, approvalHash(original));
        deepEqual(saved.state.deviations, []);
    });
test("CORE-PLAN-DEV-1: confirms a uniquely quoted requirement despite Markdown line wrapping", async (t) => {
    const savedQuote = "Replace the old\n     navigation.";
    const f = await fixture({ outcome: "accepted", value: true }, "pair", `   - ${savedQuote}\n   - Keep the footer.`);
    t.after(f.close);

    equal((await f.execute()).details.decision, "recorded");
    equal(f.requests.length, 1);
    ok(f.requests[0].prompt.includes(savedQuote));
    equal((await f.plans.get(f.plan.id)).body, `   - ${replacement}\n   - Keep the footer.`);
    const repeated = await f.execute();
    ok(repeated.details.decision === "recorded" && repeated.details.alreadyCommitted);
    equal(f.requests.length, 1);
});

test("CORE-PLAN-DEV-2: returns saved text when a quote is paraphrased", async (t) => {
    const f = await fixture({ outcome: "accepted", value: true });
    t.after(f.close);

    const rejected = await f.execute("Remove the previous navigation.");
    equal(rejected.details.decision, "stale");
    ok(rejected.content.some((block) => block.type === "text" && block.text.includes(original)));
    equal(f.requests.length, 0);
    equal((await f.plans.get(f.plan.id)).body, original);
    equal((await f.execute(original)).details.decision, "recorded");
});

test("CORE-PLAN-DEV-2: a quote that matches two wrapped passages does not request confirmation", async (t) => {
    const body = "- Replace the old\n  navigation.\n- Replace the\n  old navigation.";
    const f = await fixture({ outcome: "accepted", value: true }, "pair", body);
    t.after(f.close);

    const rejected = await f.execute();
    equal(rejected.details.decision, "stale");
    ok(rejected.content.some((block) => block.type === "text" && block.text.includes(body)));
    equal(f.requests.length, 0);
    equal((await f.plans.get(f.plan.id)).body, body);
});

test("ambiguous requirements and missing execution identities never request confirmation", async (t) => {
    const f = await fixture({ outcome: "accepted", value: true }, "pair", original + "\n" + original);
    t.after(f.close);
    equal((await f.execute()).details.decision, "stale");
    const workflow = f.session.getActiveExecutionWorkflow();
    ok(workflow);
    f.session.setActiveExecutionWorkflow({ ...workflow, triageMeta: { classification: "PLANNED_CHANGE" } });
    equal((await f.execute()).details.decision, "inactive");
    f.session.clearActiveExecutionWorkflow();
    await f.plans.unlock(f.writer);
    equal((await f.execute()).details.decision, "inactive");
    equal(f.requests.length, 0);
});
