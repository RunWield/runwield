import { test } from "node:test";
import { equal, ok, deepEqual, match, rejects } from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { planBodyHash, approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { HostedSession } from "@runwield/session-runtime/host";
import { createReadPlanTool } from "@runwield/session-runtime/host/native-tools/read-plan";
import { createWritePlanTool } from "@runwield/session-runtime/host/native-tools/write-plan";
import type {
    RuntimeInteractionRequest,
    RuntimeInteractionResponse,
    PlanApprovalAction,
} from "@runwield/session-runtime/interactions";
import { workflowEvents, type PlanReviewEventPayload } from "@runwield/workflow/events";

function approve(approvalAction: PlanApprovalAction): RuntimeInteractionResponse {
    return { outcome: "accepted", _meta: { approved: true, approvalAction } };
}
async function harness(...answers: RuntimeInteractionResponse[]) {
    const cwd = await mkdtemp(join(getHomeDir(), "submit-plan-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const requests: RuntimeInteractionRequest[] = [];
    const steps = { during: async (_request: RuntimeInteractionRequest) => {} };
    const session = new HostedSession({
        id: "planner",
        cwd,
        interactionAdapter: {
            async requestInteraction(request) {
                requests.push(request);
                if (requests.length > 8) throw Error("Unexpected repeated review");
                await steps.during(request);
                return answers.shift() ?? { outcome: "canceled" };
            },
        },
    });
    const tool = createWritePlanTool(
        cwd,
        session,
        { classification: "PLANNED_CHANGE", workKind: "DOCUMENTATION" },
        "planner",
    );
    const reader = createReadPlanTool(cwd);
    const read = (id: string) => reader.execute("read", { id }, undefined, undefined, {} as ExtensionToolContext);
    const execute = (params: Parameters<typeof tool.execute>[1]) =>
        tool.execute(crypto.randomUUID(), params, undefined, undefined, {} as ExtensionToolContext);
    const events = () =>
        workflowEvents(session)
            .pending()
            .map((entry) => entry.payload as PlanReviewEventPayload);
    return {
        cwd,
        project,
        plans,
        requests,
        steps,
        read,
        execute,
        events,
        queueAnswer: (answer: RuntimeInteractionResponse) => answers.push(answer),
        dispose: () => session.dispose(),
    };
}

test("Plan review ignores checkout documents until explicit import or submission", async (t) => {
    const f = await harness();
    t.after(f.dispose);
    for (const directory of ["plans", "docs/plans"]) {
        await mkdir(join(f.cwd, directory), { recursive: true });
        await writeFile(join(f.cwd, directory, "draft.md"), "Legacy draft");
    }
    const result = await f.execute({ id: "draft", mode: "review" }).catch((error: Error) => error);
    ok(result instanceof Error);
    match(result.message, /not found|write_plan|saved Plan/i);
    deepEqual(await f.plans.list(), []);
    equal(f.requests.length, 0);
    deepEqual(f.events(), []);
});

for (const action of ["save", "run", "decompose"] as const)
    test("Plan review " + action + " uses the stable ID and the approved text", async (t) => {
        const f = await harness(approve(action));
        t.after(f.dispose);
        const draft = await f.execute({
            name: "demo",
            body: "Original",
            type: action === "decompose" ? "epic" : "change",
        });
        const id = draft.details?.id;
        ok(id);
        const plan = await f.plans.get(id);
        await f.plans.rename(plan.id, "renamed");
        const result = await f.execute({ id: plan.id, mode: "review" });
        const expected = action === "save" ? "saved" : action === "run" ? "approved_execute" : "approved_decompose";
        equal(result.details?.outcome, expected);
        equal(result.terminate, true);
        equal(f.requests.length, 1);
        const request = f.requests[0];
        equal(request.type, "plan_review");
        equal(request._meta?.planId, plan.id);
        equal(request._meta?.planContent, plan.body);
        equal(request._meta?.planName, "renamed");
        equal((await f.plans.get(plan.id)).state.approvedHash, approvalHash(plan.body));
        const events = f.events();
        equal(events.length, 1);
        equal(events[0].outcome, expected);
        if (action === "run") {
            equal(events[0].approval?.planId, plan.id);
            equal(events[0].triageMeta?.workKind, "DOCUMENTATION");
        }
        await f.plans.unlock(await f.plans.lock(plan.id, "other"));
    });

test("a stale submission cannot replace a draft or present a review for the wrong text", async (t) => {
    const f = await harness();
    t.after(f.dispose);
    const plan = await f.plans.write({ name: "draft", body: "First" });
    const read = await f.read(plan.id);
    const expectedHash = read.details?.hash;
    ok(expectedHash);
    await f.plans.write({
        id: plan.id,
        expectedHash: planBodyHash((await f.plans.get(plan.id)).body),
        body: "User edit",
    });
    await rejects(
        f.execute({ id: plan.id, name: "stale-name", body: "Overwrite", mode: "review", expectedHash }),
        /changed/,
    );
    equal((await f.plans.get(plan.id)).body, "User edit");
    equal((await f.plans.get(plan.id)).name, plan.name);
    equal(f.requests.length, 0);
    equal(f.events().length, 0);
});

test("a Sequence review conversation cannot revise an executing child", async (t) => {
    const f = await harness();
    t.after(f.dispose);
    const parent = await f.plans.write({ name: "group", body: "Overview", type: "sequence" });
    const child = await f.plans.write({ name: "child", body: "Approved scope", parentId: parent.id });
    await f.plans.approve(child.id, approvalHash(child.body));
    const writer = await f.plans.lock(child.id, "Execution");
    await f.plans.start(writer);
    await f.plans.unlock(writer);
    const running = await f.plans.getById(child.id);
    f.queueAnswer({
        outcome: "accepted",
        _meta: {
            approved: false,
            feedback: "Can we change the scope?",
            conversationTurn: true,
            sequenceDecision: { approved: false, documents: [{ planId: child.id, plan: "Unapproved replacement" }] },
        },
    });
    await rejects(f.execute({ id: parent.id, mode: "review" }), /Use a Plan Deviation or pair checkpoint/);
    deepEqual(await f.plans.getById(child.id), running);
    deepEqual(f.events(), []);
});

test("feedback preserves the previous draft for the next review until approval", async (t) => {
    const f = await harness(
        { outcome: "accepted", _meta: { approved: false, feedback: "Please add examples." } },
        approve("save"),
    );
    t.after(f.dispose);
    const plan = await f.plans.write({ name: "examples", body: "First" });
    const answer = await f.execute({ id: plan.id, mode: "review" });
    equal(answer.details?.outcome, "feedback");
    match(answer.details?.feedback ?? "", /add examples/);
    const read = await f.read(plan.id);
    const expectedHash = read.details?.hash;
    ok(expectedHash);
    const next = await f.execute({ id: plan.id, body: "New examples", mode: "review", expectedHash });
    equal(next.details?.outcome, "saved");
    equal(f.requests.at(-1)?._meta?.previousPlan, "First");
    const current = await f.plans.review(plan.id);
    equal(current.previousBody, undefined);
    equal(current.plan.body, "New examples");
    equal(current.plan.state.approvedHash, current.hash);
});

for (const retry of [false, true])
    test(
        "an interrupted review " + (retry ? "reopens on confirmation" : "leaves the draft on cancellation"),
        async (t) => {
            const f = await harness(
                { outcome: "canceled" },
                retry ? { outcome: "accepted", value: true } : { outcome: "canceled" },
                approve("save"),
            );
            t.after(f.dispose);
            const plan = await f.plans.write({ name: "draft", body: "Draft" });
            const result = await f.execute({ id: plan.id, mode: "review" });
            equal(f.requests.filter((request) => request.type === "plan_review").length, retry ? 2 : 1);
            equal(result.details?.outcome, retry ? "saved" : "canceled");
            equal((await f.plans.get(plan.id)).state.approvedHash, retry ? approvalHash(plan.body) : null);
        },
    );

test("a second external edit while approval is pending requires a new review", async (t) => {
    const f = await harness(approve("save"), { outcome: "canceled" }, { outcome: "canceled" });
    t.after(f.dispose);
    const draft = await f.plans.write({ name: "draft", body: "Displayed" });
    f.steps.during = async (request) => {
        if (request.type === "plan_review" && f.requests.length === 1)
            await writeFile(join(f.project.path, "plans", draft.name, "body.md"), "Edited elsewhere");
    };
    await f.execute({ id: draft.id, mode: "review" });
    const reviews = f.requests.filter((r) => r.type === "plan_review");
    deepEqual(
        reviews.map((r) => r._meta?.planContent),
        ["Displayed", "Edited elsewhere"],
    );
    equal(reviews[1]._meta?.previousPlan, undefined);
    const saved = await f.plans.get(draft.id);
    equal(saved.state.approvedHash, null);
    equal(saved.body, "Edited elsewhere");
});
