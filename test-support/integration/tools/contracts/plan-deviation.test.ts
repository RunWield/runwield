import { test } from "node:test";
import { equal, match, deepEqual, ok } from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash, planRevision } from "@runwield/plan-store";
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
        equal(latest.state.deviations[0].supersededRequirement, original);
        equal(latest.state.deviations[0].replacementRequirement, replacement);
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
            equal(
                f.session.getActiveExecutionWorkflow()?.pairPauseReason,
                style === "pair" && outcome === "unsupported" ? "canceled" : undefined,
            );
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

const epicChange = {
    target: "epic" as const,
    supersededRequirement: original,
    replacementRequirement: replacement,
    reason: "Continuity is more important for this release.",
    findingDecisions: [
        { findingId: "R1-1", decision: "deferred" as const, reason: "Move to the next release." },
        { findingId: "R1-2", decision: "wont_fix" as const, reason: "Keep the existing behavior." },
    ],
};

async function plannerFixture(response: RuntimeInteractionResponse, parentType: "epic" | "sequence" | "none" = "epic") {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "epic-deviation-")));
    const { plans } = openPlanStore(project);
    const parent =
        parentType === "none" ? undefined : await plans.write({ name: "release", type: parentType, body: original });
    const plan = await plans.write({
        name: "integration-repair-1",
        parentId: parent?.id,
        body: "Repair open findings.",
    });
    if (parent) {
        const writer = await plans.lock(parent.id, "Epic integration");
        const approved = await plans.approve(parent.id, approvalHash(parent.body), writer);
        await plans.saveValidationCheckpoint(
            writer,
            JSON.stringify({
                round: 1,
                checkedCommit: "checked-commit",
                ledger: {
                    sequence: 2,
                    items: ["Broken preview", "Missing reports"].map((title, index) => ({
                        id: `R1-${index + 1}`,
                        title,
                        status: "new",
                        openedInRound: 1,
                        resolvedInRound: null,
                    })),
                },
            }),
            planRevision(approved),
        );
        await plans.unlock(writer);
    }
    const requests: RuntimeInteractionRequest[] = [];
    const hooks = { during: async () => {} };
    const session = new HostedSession({
        id: "planner-deviation-" + crypto.randomUUID(),
        cwd: project.root,
        interactionAdapter: {
            supportsInteraction: (type) => type === "plan_deviation_confirmation" || type === "approval",
            async requestInteraction(request) {
                requests.push(request);
                if (request.type === "approval") return { outcome: "canceled" };
                await hooks.during();
                return response;
            },
        },
    });
    const tool = createPlanDeviationTool({ hostedSession: session, triageMeta: { planId: plan.id } });
    return {
        plans,
        parent,
        plan,
        session,
        requests,
        hooks,
        execute: (input: Parameters<PlanDeviationTool["execute"]>[1] = epicChange) =>
            tool.execute("epic-change", input, undefined, undefined, {} as PlanDeviationToolContext),
    };
}

test("CORE-EPIC-5: Planner records a deviation on the parent Epic", async (t) => {
    const f = await plannerFixture({ outcome: "selected", value: "confirm" });
    t.after(() => f.session.dispose());
    ok(f.parent);
    equal(f.session.getActiveExecutionWorkflow(), null);
    const before = await f.plans.getById(f.parent.id);
    const result = await f.execute();
    equal(result.details.decision, "recorded");
    const after = await f.plans.getById(f.parent.id);
    equal(after.body, replacement);
    equal(after.state.approvedHash, approvalHash(replacement));
    equal(after.state.status, before.state.status);
    equal(after.validationCheckpoint, before.validationCheckpoint);
    deepEqual(
        after.state.deviations.map(({ supersededRequirement, replacementRequirement, reason }) => ({
            supersededRequirement,
            replacementRequirement,
            reason,
        })),
        [{ supersededRequirement: original, replacementRequirement: replacement, reason: epicChange.reason }],
    );
    deepEqual(
        after.state.findingDecisions.map(({ decidedAt: _decidedAt, ...finding }) => finding),
        [
            { ...epicChange.findingDecisions[0], title: "Broken preview" },
            { ...epicChange.findingDecisions[1], title: "Missing reports" },
        ],
    );
    deepEqual(await f.plans.getById(f.plan.id), f.plan);
    equal(f.requests.length, 1);
    match(
        f.requests[0].prompt,
        /Epic release[\s\S]*Replace the old navigation[\s\S]*Keep the existing navigation[\s\S]*R1-1.*Defer.*next release[\s\S]*R1-2.*Won't fix.*existing behavior/,
    );
    const replay = await f.execute();
    ok(replay.details.decision === "recorded" && replay.details.alreadyCommitted);
    equal(f.requests.length, 1);
    deepEqual(await f.plans.getById(f.parent.id), after);
});

test("an Epic deviation retry after the replacement saves only the missing decisions", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" });
    t.after(() => f.session.dispose());
    ok(f.parent);
    const writer = await f.plans.lock(f.parent.id, "previous session");
    const current = await f.plans.getById(f.parent.id);
    const partial = await f.plans.saveConfirmedDeviation(
        writer,
        planRevision(current),
        replacement,
        epicChange.reason,
        {
            supersededRequirement: original,
            replacementRequirement: replacement,
        },
    );
    await f.plans.unlock(writer);
    const result = await f.execute();
    ok(result.details.decision === "recorded" && !result.details.alreadyCommitted);
    equal(f.requests.length, 1);
    match(f.requests[0].prompt, /Replacement already recorded/);
    const saved = await f.plans.getById(f.parent.id);
    deepEqual(saved.state.deviations, partial.state.deviations);
    deepEqual(
        saved.state.findingDecisions.map(({ findingId }) => findingId),
        ["R1-1", "R1-2"],
    );
});

test("an unknown Epic finding returns open IDs and titles before confirmation", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" });
    t.after(() => f.session.dispose());
    const result = await f.execute({
        ...epicChange,
        findingDecisions: [{ ...epicChange.findingDecisions[0], findingId: "R9-9" }],
    });
    deepEqual(result.details, {
        decision: "stale",
        reason: "finding_not_open",
        openFindings: [
            { findingId: "R1-1", title: "Broken preview" },
            { findingId: "R1-2", title: "Missing reports" },
        ],
    });
    equal(f.requests.length, 0);
});

for (const outcome of ["canceled", "unsupported", "refused takeover", "changed parent", "changed Epic"] as const) {
    test(`Epic confirmation saves nothing after ${outcome}`, async (t) => {
        const f = await plannerFixture({
            outcome: ["refused takeover", "changed parent", "changed Epic"].includes(outcome)
                ? "accepted"
                : outcome === "unsupported"
                  ? "unsupported"
                  : "canceled",
        });
        t.after(() => f.session.dispose());
        ok(f.parent);
        const before = await f.plans.getById(f.parent.id);
        if (outcome === "changed parent")
            f.hooks.during = async () => {
                await f.plans.write({ id: f.plan.id, parentId: null });
            };
        if (outcome === "changed Epic") {
            const epicId = f.parent.id;
            f.hooks.during = async () => {
                const writer = await f.plans.lock(epicId, "Epic integration");
                try {
                    await f.plans.saveValidationCheckpoint(writer, undefined, planRevision(before));
                } finally {
                    await f.plans.unlock(writer);
                }
            };
        }
        if (outcome === "refused takeover" || outcome === "changed parent") {
            const writer = await f.plans.lock(f.parent.id, "Epic integration");
            t.after(() => f.plans.unlock(writer));
        }
        const result = await f.execute();
        equal(
            result.details.decision,
            outcome === "refused takeover"
                ? "canceled"
                : outcome === "changed parent" || outcome === "changed Epic"
                  ? "stale"
                  : outcome,
        );
        equal(f.requests.length, outcome === "refused takeover" ? 2 : 1);
        const saved = await f.plans.getById(f.parent.id);
        if (outcome === "changed Epic") {
            const { validationCheckpoint, ...unchanged } = before;
            ok(validationCheckpoint);
            deepEqual(saved, unchanged);
        } else {
            deepEqual(saved, before);
        }
    });
}

for (const parentType of ["none", "sequence"] as const) {
    test(`the Epic target is inactive when the current Plan has parent: ${parentType}`, async (t) => {
        const f = await plannerFixture({ outcome: "accepted" }, parentType);
        t.after(() => f.session.dispose());
        equal((await f.execute()).details.decision, "inactive");
        equal(f.requests.length, 0);
    });
}
