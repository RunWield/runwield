import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import type { ToolParameters } from "@runwield/tools";
import { createWritePlanTool } from "./write-plan.ts";

test("write_plan gives each draft an ID and protects both agent and external edits", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-"));
    const links: string[] = [];
    const tool = createWritePlanTool(
        cwd,
        {
            recordPlanAssociation({ planId }) {
                links.push(planId);
            },
        },
        { targetBranch: "main", affectedPaths: ["a", "b"], tickets: [{ url: "https://example.org/1" }] },
    );
    const run = (input: ToolParameters<"write_plan">) =>
        tool.execute("call", input, undefined, undefined, {} as ExtensionToolContext);
    const first = await run({ name: "account", body: "scope", type: "epic", executionAgent: "frontend-engineer" });
    const id = first.details!.id;
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const initial = (await plans.get(id)).initialSettings;
    assert.deepEqual(initial, {
        targetBranch: "main",
        affectedPaths: "a\nb",
        tickets: "https://example.org/1",
        executionAgent: "frontend-engineer",
    });
    const file = join(project.path, "plans", "account", "body.md");
    assert.equal(await readFile(file, "utf8"), "scope");
    const opened = await run({ id });
    assert.equal(opened.details!.hash, first.details!.hash);
    const writer = await plans.lock(id, "TUI");
    const update = { id, body: "new scope", expectedHash: opened.details!.hash };
    await assert.rejects(run(update), /in use/);
    await plans.unlock(writer);
    await assert.rejects(run({ ...update, targetBranch: "other" }), /initial settings/);
    const next = await run(update);
    assert.deepEqual((await plans.get(id)).initialSettings, initial);
    assert.equal(next.details!.id, id);
    assert.equal((await plans.review(id)).previousBody, "scope");
    assert.equal((await plans.get(id)).state.approvedHash, null);
    await writeFile(file, "editor change");
    await assert.rejects(run({ ...update, expectedHash: next.details!.hash }), /Read the current Plan/);
    assert.equal((await plans.get(id)).body, "editor change");
    assert.equal((await plans.review(id)).previousBody, undefined);
    const child = await run({ name: "step", body: "first", parentId: id });
    const second = await run({ name: "step", body: "second", parentId: id, dependencies: [child.details!.id] });
    assert.equal(second.details!.name, "step-2");
    assert.equal((await plans.get(second.details!.id)).parentId, id);
    assert.deepEqual((await plans.get(second.details!.id)).dependencies, [child.details!.id]);
    const savedChild = await run({ id: second.details!.id });
    assert.deepEqual(savedChild.content, [
        {
            type: "text",
            text: `step-2 (${second.details!.id})\nHash ${second.details!.hash}\nStatus: draft\nParent Plan ID: ${id}\nDependencies: step ${child.details!.id} (draft)\n\nsecond`,
        },
    ]);
    assert.deepEqual(links, [id, id, child.details!.id, second.details!.id]);
});
