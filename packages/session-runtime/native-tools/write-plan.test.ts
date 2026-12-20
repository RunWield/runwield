import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import type { ToolParameters } from "@runwield/tools";
import { workflowEvents } from "@runwield/workflow/events";
import { HostedSession } from "../hosted-session.ts";
import type { RuntimeInteractionRequest } from "../interactions.ts";
import { createReadPlanTool } from "./read-plan.ts";
import { createWritePlanTool } from "./write-plan.ts";

async function fixture(t: import("node:test").TestContext) {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const requests: RuntimeInteractionRequest[] = [];
    const checks = { atReview: async (_request: RuntimeInteractionRequest) => {} };
    const session = new HostedSession({
        id: "planner",
        cwd,
        interactionAdapter: {
            async requestInteraction(request) {
                requests.push(request);
                await checks.atReview(request);
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } };
            },
        },
    });
    t.after(() => session.dispose());
    const writer = createWritePlanTool(cwd, session, {
        targetBranch: "main",
        affectedPaths: ["a", "b"],
        tickets: [{ url: "https://example.org/1" }],
    });
    const reader = createReadPlanTool(cwd);
    const run = (input: ToolParameters<"write_plan">) =>
        writer.execute(crypto.randomUUID(), input, undefined, undefined, {} as ExtensionToolContext);
    const read = (id: string) => reader.execute("read", { id }, undefined, undefined, {} as ExtensionToolContext);
    return { project, plans, session, requests, checks, run, read };
}

test("write_plan saves drafts quietly and refuses a selector-only write", async (t) => {
    const { plans, session, requests, run, read } = await fixture(t);
    const first = await run({
        name: "account",
        body: "scope",
        type: "epic",
        settings: { executionAgent: "frontend-engineer" },
    });
    const id = first.details?.id;
    assert(id);
    assert.deepEqual((await plans.get(id)).settings, {
        targetBranch: "main",
        affectedPaths: ["a", "b"],
        tickets: [{ url: "https://example.org/1" }],
        executionAgent: "frontend-engineer",
    });
    await assert.rejects(run({ id }), /Use read_plan/);
    const receipt = await read(id);
    const lock = await plans.lock(id, "Other Session");
    const update = { id, body: "new scope", expectedHash: receipt.details.hash };
    await assert.rejects(run(update), /in use/);
    await plans.unlock(lock);
    await run({ ...update, settings: { targetBranch: "other" } });
    assert.equal((await read(id)).details.body, "new scope");
    assert.equal((await plans.get(id)).settings.targetBranch, "other");
    assert.equal((await plans.review(id)).previousBody, "scope");
    assert.equal((await plans.get(id)).state.approvedHash, null);
    assert.equal(requests.length, 0);
    assert.deepEqual(workflowEvents(session).pending(), []);
});

test("an exact read revision lets review replace the body and display its comparison", async (t) => {
    const { project, plans, session, requests, run, read } = await fixture(t);
    const saved = await plans.write({ name: "account", body: "Existing scope" });
    const old = await read(saved.id);
    await writeFile(join(project.path, "plans", saved.name, "body.md"), "External change");
    await assert.rejects(
        run({ id: saved.id, name: "changed", body: "Proposed", mode: "review", expectedHash: old.details.hash }),
        /changed/,
    );
    assert.equal(requests.length, 0);
    assert.deepEqual(workflowEvents(session).pending(), []);
    assert.equal((await plans.get(saved.id)).name, saved.name);
    const current = await read(saved.id);
    const reviewed = await run({
        id: saved.id,
        body: "Revised scope",
        mode: "review",
        expectedHash: current.details.hash,
    });
    assert.equal(requests[0]._meta?.planContent, "Revised scope");
    assert.equal(requests[0]._meta?.previousPlan, "External change");
    assert.equal(reviewed.details?.outcome, "approved_execute");
    assert.equal(reviewed.terminate, true);
    assert.equal(workflowEvents(session).pending()[0].kind, "plan_review");
});

test("reviewing a saved Plan leaves body and metadata untouched until the decision", async (t) => {
    const { project, plans, requests, checks, run } = await fixture(t);
    const saved = await plans.write({ name: "account", body: "Existing scope" });
    const dir = join(project.path, "plans", saved.name);
    const paths = [join(dir, "body.md"), join(dir, `${saved.id}.json`)];
    const snapshot = () =>
        Promise.all(paths.map(async (path) => ({ bytes: await readFile(path), mtime: (await stat(path)).mtimeMs })));
    const before = await snapshot();
    checks.atReview = async () => assert.deepEqual(await snapshot(), before);
    await run({ id: saved.id, mode: "review" });
    assert.equal(requests.length, 1);
    assert.equal((await plans.get(saved.id)).state.approvedHash, approvalHash(saved.body));
});

test("review mode can create one Plan and open one review", async (t) => {
    const { plans, requests, run } = await fixture(t);
    const result = await run({
        name: "new-review",
        body: "# Implementation\n\n## Verification Plan\n\nCheck behavior.",
        mode: "review",
    });
    assert.equal(result.details?.outcome, "approved_execute");
    assert.equal(requests.length, 1);
    assert.deepEqual(
        (await plans.list()).map(({ id }) => id),
        [result.details?.planId],
    );
});
