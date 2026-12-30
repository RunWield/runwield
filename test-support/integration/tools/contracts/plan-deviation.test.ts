import { test } from "node:test";
import { equal, match, deepEqual, ok } from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash, planBodyHash, planRevision } from "@runwield/plan-store";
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

async function plannerFixture(
    response: RuntimeInteractionResponse,
    parentType: "epic" | "sequence" | "none" = "epic",
    body = original,
) {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "epic-deviation-")));
    const { plans } = openPlanStore(project);
    const parent = parentType === "none" ? undefined : await plans.write({ name: "release", type: parentType, body });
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

test("R1-3: an unrelated Epic replacement does not put a saved replacement back in the retry", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" });
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = { ...epicChange, replacementRequirement: `${original} Add keyboard shortcuts.` };
    const { findingDecisions, ...replacementOnly } = first;
    ok((await f.execute(replacementOnly)).details.decision === "recorded");
    await approveEpicAppend(f, "\n\nPublish the release notes.");
    const before = await f.plans.getById(f.parent.id);

    const partial = await f.execute(first);
    ok(partial.details.decision === "recorded" && !partial.details.alreadyCommitted);
    match(f.requests[1].prompt, /Replacement already recorded/);
    const saved = await f.plans.getById(f.parent.id);
    equal(saved.body, before.body);
    deepEqual(saved.state.deviations, before.state.deviations);
    deepEqual(
        saved.state.findingDecisions.map(({ findingId }) => findingId),
        findingDecisions.map(({ findingId }) => findingId),
    );

    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && retry.details.alreadyCommitted);
    equal(f.requests.length, 2);
    deepEqual(await f.plans.getById(f.parent.id), saved);
});

for (const reapplyWith of ["without decisions", "with a pending decision"]) {
    test(`R2-6: a reversed Epic replacement needs fresh confirmation ${reapplyWith}`, async (t) => {
        const f = await plannerFixture({ outcome: "accepted" });
        t.after(() => f.session.dispose());
        ok(f.parent);
        const findingDecisions = reapplyWith === "with a pending decision" ? [epicChange.findingDecisions[0]] : [];
        // In the pending-decision case, the replacement is still a substring of the original after the reversal.
        const revised = findingDecisions.length ? "Replace the old navigation" : replacement;
        const forward = { target: "epic" as const, supersededRequirement: original, replacementRequirement: revised };
        const reverse = { ...forward, supersededRequirement: revised, replacementRequirement: original };
        equal((await f.execute(forward)).details.decision, "recorded");
        equal((await f.execute(reverse)).details.decision, "recorded");
        equal((await f.plans.getById(f.parent.id)).body, original);

        const reapplied = await f.execute({ ...forward, findingDecisions });
        ok(reapplied.details.decision === "recorded" && !reapplied.details.alreadyCommitted);
        equal(f.requests.length, 3);
        match(f.requests[2].prompt, /Superseded requirement: Replace the old navigation\./);
        ok(!f.requests[2].prompt.includes("Replacement already recorded"));
        const saved = await f.plans.getById(f.parent.id);
        equal(saved.body, revised);
        equal(saved.state.approvedHash, approvalHash(revised));
        equal(saved.state.deviations.length, 3);
        equal(saved.state.findingDecisions.length, findingDecisions.length);
    });
}

async function approveEpicAppend(f: Awaited<ReturnType<typeof plannerFixture>>, text: string) {
    ok(f.parent);
    const writer = await f.plans.lock(f.parent.id, "previous session");
    try {
        const current = await f.plans.getById(f.parent.id);
        await f.plans.saveConfirmedDeviation(writer, planRevision(current), current.body + text, "Update Epic.");
    } finally {
        await f.plans.unlock(writer);
    }
}

for (const withDecisions of [false, true]) {
    test(`R1-3: an edit to a wider quote preserves the replacement in a ${withDecisions ? "partial" : "full"} retry`, async (t) => {
        const f = await plannerFixture({ outcome: "accepted" }, "epic", "Export CSV. Import XML.");
        t.after(() => f.session.dispose());
        ok(f.parent);
        const first = { target: "epic" as const, supersededRequirement: "CSV", replacementRequirement: "CSV and JSON" };
        equal((await f.execute(first)).details.decision, "recorded");
        const beforeEdit = "Export CSV and JSON. Import XML.";
        const afterEdit = "Export CSV and JSON. Import TXT.";
        equal(
            (await f.execute({ ...first, supersededRequirement: beforeEdit, replacementRequirement: afterEdit }))
                .details.decision,
            "recorded",
        );
        const beforeRetry = await f.plans.getById(f.parent.id);
        equal(beforeRetry.body, afterEdit);

        const retry = await f.execute({ ...first, findingDecisions: withDecisions ? epicChange.findingDecisions : [] });
        ok(retry.details.decision === "recorded");
        equal(retry.details.alreadyCommitted, !withDecisions);
        equal(f.requests.length, withDecisions ? 3 : 2);
        if (withDecisions) match(f.requests[2].prompt, /Replacement already recorded/);
        const saved = await f.plans.getById(f.parent.id);
        equal(saved.body, afterEdit);
        deepEqual(saved.state.deviations, beforeRetry.state.deviations);
        equal(saved.state.findingDecisions.length, withDecisions ? epicChange.findingDecisions.length : 0);
    });
}

test("R1-3: a new copy of the old quote elsewhere does not retarget an Epic retry", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" }, "epic", "Export CSV. Import XML.");
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = {
        target: "epic" as const,
        supersededRequirement: "CSV",
        replacementRequirement: "JSON",
        reason: "Change exports.",
    };
    equal((await f.execute(first)).details.decision, "recorded");
    equal(
        (await f.execute({ ...first, supersededRequirement: "Import XML.", replacementRequirement: "Import CSV." }))
            .details.decision,
        "recorded",
    );
    const before = await f.plans.getById(f.parent.id);
    equal(before.body, "Export JSON. Import CSV.");

    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && retry.details.alreadyCommitted);
    equal(f.requests.length, 2);
    deepEqual(await f.plans.getById(f.parent.id), before);
});

test("R1-3: repeated unapproved Epic review saves preserve an unrelated replacement", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" }, "epic", "Export CSV. Import XML.");
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = { target: "epic" as const, supersededRequirement: "CSV", replacementRequirement: "CSV and JSON" };
    equal((await f.execute(first)).details.decision, "recorded");
    const writer = await f.plans.lock(f.parent.id, "Plan review");
    try {
        const current = await f.plans.getById(f.parent.id);
        const draft = await f.plans.saveReview({
            documents: [{ writer, expectedRevision: planRevision(current), body: "Export CSV and JSON. Import TXT." }],
        });
        const latest = await f.plans.saveReview({
            documents: [{ writer, expectedRevision: planRevision(draft), body: "Export CSV and JSON. Import PDF." }],
        });
        await f.plans.saveReview({ documents: [{ writer, expectedRevision: planRevision(latest) }], approved: true });
    } finally {
        await f.plans.unlock(writer);
    }
    const before = await f.plans.getById(f.parent.id);
    equal(before.body, "Export CSV and JSON. Import PDF.");
    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && retry.details.alreadyCommitted);
    equal(f.requests.length, 1);
    deepEqual(await f.plans.getById(f.parent.id), before);
});

test("R1-3: a formatting-only Epic write does not replay an earlier replacement", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" }, "epic", "Export CSV. Import XML.");
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = { target: "epic" as const, supersededRequirement: "CSV", replacementRequirement: "CSV and JSON" };
    equal((await f.execute(first)).details.decision, "recorded");
    equal(
        (await f.execute({ ...first, supersededRequirement: "XML", replacementRequirement: "TXT" })).details.decision,
        "recorded",
    );
    const current = await f.plans.getById(f.parent.id);
    const body = "Export CSV and JSON.\nImport TXT.";
    const before = await f.plans.write({ id: current.id, body, expectedHash: planBodyHash(current.body) });
    equal(before.state.approvedHash, current.state.approvedHash);

    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && retry.details.alreadyCommitted);
    equal(f.requests.length, 2);
    deepEqual(await f.plans.getById(f.parent.id), before);
});

for (const source of ["quoted deviation", "wrapped quoted deviation", "Plan review"] as const) {
    test(`R2-6: restoring a wider Epic quote requires fresh confirmation (${source})`, async (t) => {
        const f = await plannerFixture({ outcome: "accepted" }, "epic", "Export CSV and JSON. Import XML.");
        t.after(() => f.session.dispose());
        ok(f.parent);
        const first = { target: "epic" as const, supersededRequirement: "CSV and JSON", replacementRequirement: "CSV" };
        equal((await f.execute(first)).details.decision, "recorded");
        equal(
            (await f.execute({ ...first, supersededRequirement: "XML", replacementRequirement: "TXT" })).details
                .decision,
            "recorded",
        );
        const restoredExport = source === "wrapped quoted deviation" ? "Export CSV and\nJSON." : "Export CSV and JSON.";
        const restoredBody = `${restoredExport} Import TXT.`;
        if (source !== "Plan review") {
            const reversal = {
                ...first,
                supersededRequirement: "Export CSV.",
                replacementRequirement: restoredExport,
            };
            equal((await f.execute(reversal)).details.decision, "recorded");
        } else {
            const writer = await f.plans.lock(f.parent.id, "Plan review");
            try {
                const current = await f.plans.getById(f.parent.id);
                await f.plans.saveReview({
                    documents: [{ writer, expectedRevision: planRevision(current), body: restoredBody }],
                    approved: true,
                });
            } finally {
                await f.plans.unlock(writer);
            }
        }
        equal((await f.plans.getById(f.parent.id)).body, restoredBody);

        const retry = await f.execute(first);
        ok(retry.details.decision === "recorded" && !retry.details.alreadyCommitted);
        equal(f.requests.length, source === "Plan review" ? 3 : 4);
        match(
            f.requests.at(-1)!.prompt,
            source === "wrapped quoted deviation"
                ? /Superseded requirement: CSV and\nJSON/
                : /Superseded requirement: CSV and JSON/,
        );
        equal((await f.plans.getById(f.parent.id)).body, "Export CSV. Import TXT.");
    });
}

test("R2-6: an exact reversal after another edit requires fresh confirmation", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" }, "epic", "Export CSV and JSON. Import XML.");
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = { target: "epic" as const, supersededRequirement: "CSV and JSON", replacementRequirement: "CSV" };
    equal((await f.execute(first)).details.decision, "recorded");
    equal(
        (await f.execute({ ...first, supersededRequirement: "XML", replacementRequirement: "TXT" })).details.decision,
        "recorded",
    );
    equal(
        (await f.execute({ ...first, supersededRequirement: "CSV", replacementRequirement: "CSV and JSON" })).details
            .decision,
        "recorded",
    );

    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && !retry.details.alreadyCommitted);
    equal(f.requests.length, 4);
    match(f.requests[3].prompt, /Superseded requirement: CSV and JSON/);
    equal((await f.plans.getById(f.parent.id)).body, "Export CSV. Import TXT.");
});

test("R2-6: restoring the original Epic text requires fresh confirmation even when it contains the replacement", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" }, "epic", "Read ../config.");
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = { target: "epic" as const, supersededRequirement: "config", replacementRequirement: "../config" };
    const reverse = { ...first, supersededRequirement: "../config", replacementRequirement: "config" };
    equal((await f.execute(first)).details.decision, "recorded");
    equal((await f.execute(reverse)).details.decision, "recorded");
    equal((await f.plans.getById(f.parent.id)).body, "Read ../config.");

    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && !retry.details.alreadyCommitted);
    equal(f.requests.length, 3);
    match(f.requests[2].prompt, /Superseded requirement: config/);
    const saved = await f.plans.getById(f.parent.id);
    equal(saved.body, "Read ../../config.");
    equal(saved.state.deviations.length, 3);
});

test("R2-6: a reversal after another edit cannot use a surviving copy as retry evidence", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" }, "epic", "Import JSON. Export CSV. Print XML.");
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = { target: "epic" as const, supersededRequirement: "CSV", replacementRequirement: "JSON" };
    equal((await f.execute(first)).details.decision, "recorded");
    equal(
        (await f.execute({ ...first, supersededRequirement: "XML", replacementRequirement: "TXT" })).details.decision,
        "recorded",
    );
    equal(
        (await f.execute({ ...first, supersededRequirement: "Export JSON.", replacementRequirement: "Export CSV." }))
            .details.decision,
        "recorded",
    );

    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && !retry.details.alreadyCommitted);
    equal(f.requests.length, 4);
    equal((await f.plans.getById(f.parent.id)).body, "Import JSON. Export JSON. Print TXT.");
});

test("R2-6: an unquoted approval does not hide a later reversal behind another copy", async (t) => {
    const f = await plannerFixture({ outcome: "accepted" }, "epic", "Import JSON. Export CSV.");
    t.after(() => f.session.dispose());
    ok(f.parent);
    const first = { target: "epic" as const, supersededRequirement: "CSV", replacementRequirement: "JSON" };
    equal((await f.execute(first)).details.decision, "recorded");
    await approveEpicAppend(f, " Print XML.");
    equal(
        (await f.execute({ ...first, supersededRequirement: "Export JSON.", replacementRequirement: "Export CSV." }))
            .details.decision,
        "recorded",
    );

    const retry = await f.execute(first);
    ok(retry.details.decision === "recorded" && !retry.details.alreadyCommitted);
    equal(f.requests.length, 3);
    match(f.requests[2].prompt, /Superseded requirement: CSV/);
    const saved = await f.plans.getById(f.parent.id);
    equal(saved.body, "Import JSON. Export JSON. Print XML.");
    equal(saved.state.deviations.length, 4);
});

for (const source of [
    "confirmed deviation",
    "Plan review",
    "immediate retry",
    "shared-prefix insertion",
    "shared-prefix insertion below a heading",
    "shared-prefix insertion before a multiword replacement",
    "shared-prefix insertion in a confirmed quote",
] as const) {
    const id = source === "immediate retry" ? "R5-9" : "R3-8";
    test(`${id}: a repeated replacement text permits both partial and full Epic retries (${source})`, async (t) => {
        const insertion = source.startsWith("shared-prefix insertion");
        const quotedInsertion = source === "shared-prefix insertion in a confirmed quote";
        const multiword = quotedInsertion || source === "shared-prefix insertion before a multiword replacement";
        const heading = multiword || source === "shared-prefix insertion below a heading" ? "# Release\n\n" : "";
        const body =
            heading +
            (multiword
                ? "Export CSV. Import JSON files."
                : insertion
                  ? "Export CSV. Import JSON."
                  : "Import JSON. Export CSV.");
        const f = await plannerFixture({ outcome: "accepted" }, "epic", body);
        t.after(() => f.session.dispose());
        ok(f.parent);
        const { findingDecisions } = epicChange;
        const first = {
            target: "epic" as const,
            supersededRequirement: "CSV",
            replacementRequirement: multiword ? "JSON files" : "JSON",
        };
        equal((await f.execute(first)).details.decision, "recorded");
        let expected = body.replace("CSV", first.replacementRequirement);
        if (source === "confirmed deviation") {
            await approveEpicAppend(f, " Print XML.");
            expected += " Print XML.";
        } else if (quotedInsertion) {
            const supersededRequirement = "Export JSON files.";
            const replacementRequirement = "Export JSON logs. Export JSON files.";
            equal(
                (await f.execute({ ...first, supersededRequirement, replacementRequirement })).details.decision,
                "recorded",
            );
            expected = expected.replace(supersededRequirement, replacementRequirement);
        } else if (source !== "immediate retry") {
            const inserted = multiword ? "Export JSON logs. " : insertion ? "Export JPEG. " : "Print XML. ";
            expected = heading + inserted + expected.slice(heading.length);
            const writer = await f.plans.lock(f.parent.id, "Plan review");
            try {
                const current = await f.plans.getById(f.parent.id);
                await f.plans.saveReview({
                    documents: [{ writer, expectedRevision: planRevision(current), body: expected }],
                    approved: true,
                });
            } finally {
                await f.plans.unlock(writer);
            }
        }
        const before = await f.plans.getById(f.parent.id);
        equal(before.body, expected);

        const confirmations = quotedInsertion ? 2 : 1;
        const full = await f.execute(first);
        equal(full.details.decision, "recorded");
        ok(full.details.alreadyCommitted);
        equal(f.requests.length, confirmations);
        deepEqual(await f.plans.getById(f.parent.id), before);

        const partial = await f.execute({ ...first, findingDecisions });
        ok(partial.details.decision === "recorded" && !partial.details.alreadyCommitted);
        match(f.requests[confirmations].prompt, /Replacement already recorded/);
        const saved = await f.plans.getById(f.parent.id);
        equal(saved.body, before.body);
        deepEqual(saved.state.deviations, before.state.deviations);
        deepEqual(
            saved.state.findingDecisions.map(({ findingId }) => findingId),
            findingDecisions.map(({ findingId }) => findingId),
        );

        const retry = await f.execute({ ...first, findingDecisions });
        ok(retry.details.decision === "recorded" && retry.details.alreadyCommitted);
        equal(f.requests.length, confirmations + 1);
        deepEqual(await f.plans.getById(f.parent.id), saved);
    });
}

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
