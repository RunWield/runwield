import { strict as assert } from "node:assert";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash } from "@runwield/plan-store";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";
import { finalizeEpic, identifyEpic } from "./epic-drafts.ts";

test("Epic drafts resolve dependencies by ID, reject cycles and wait for verified work", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "slicer-"));
    const { plans } = openPlanStore(await projects.open(cwd));
    const epic = await plans.write({ type: "epic", name: "delivery", body: "Split this work" });
    await plans.approve(epic.id, approvalHash(epic.body));
    const writer = await plans.lock(epic.id, "test");
    await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
    await plans.unlock(writer);
    const identity = await identifyEpic(cwd, epic.id);
    const draft = (title: string, order: number, dependencies: string[]) => ({
        title,
        order,
        dependencies,
        summary: title,
        content: "Implement " + title,
        affectedPaths: ["src"],
        executionAgent: "engineer" as const,
        collaborationRecommendation: "autonomous" as const,
    });
    await assert.rejects(finalizeEpic(cwd, epic.name, [draft("b", 2, ["a"]), draft("a", 1, ["b"])], identity), /cycle/);
    assert.equal((await plans.list()).length, 1);
    await finalizeEpic(cwd, epic.name, [draft("b", 2, ["a"]), draft("a", 1, [])], identity);
    const first = await plans.get("a");
    const second = await plans.get("b");
    assert.deepEqual(second.dependencies, [first.id]);
    await assert.rejects(plans.write({ id: first.id, body: first.body, dependencies: [second.id] }), /indirectly/);
    const next = () => resolveEpicContinuation({ cwd, completedPlanName: first.name, completedPlanId: first.id });
    assert.equal((await next()).kind, "none");
    const active = await plans.lock(first.id, "verify");
    await plans.advance(active, { type: "user_verify", note: "checked", at: new Date().toISOString() });
    await plans.unlock(active);
    assert.equal((await next()).childAttrs?.planId, second.id);
    await plans.approve(second.id, approvalHash(second.body));
    const parent = await plans.lock(epic.id, "hold");
    await plans.advance(parent, { type: "set_status", status: "on_hold" });
    await plans.unlock(parent);
    assert.equal((await next()).kind, "blocked");
    const blocked = await plans.lock(second.id, "start");
    await assert.rejects(plans.start(blocked), /parent/);
    await plans.unlock(blocked);
});
