import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { openPlanStore, planBodyHash } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { createReadPlanTool } from "./read-plan.ts";

const read = (cwd: string, id: string) =>
    createReadPlanTool(cwd).execute("read", { id }, undefined, undefined, {} as ExtensionToolContext);

test("read_plan returns a child and its dependency states without writing or claiming a writer", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const sequence = await plans.write({ name: "delivery", body: "Overview", type: "sequence" });
    const draft = await plans.write({ name: "first", body: "Prerequisite" });
    const plan = await plans.write({
        name: "second",
        body: "Child body",
        parentId: sequence.id,
        dependencies: [draft.id],
    });
    const path = join(project.path, "plans", sequence.name, "children", plan.name, `${plan.id}.json`);
    const metadata = JSON.parse(await readFile(path, "utf8"));
    const missing = crypto.randomUUID();
    await writeFile(path, JSON.stringify({ ...metadata, title: "Old title", dependencies: [draft.id, missing] }));
    const before = await readFile(path, "utf8");
    const { mtimeMs } = await stat(path);
    const result = await read(cwd, plan.id);
    assert.deepEqual(result.details, {
        id: plan.id,
        name: plan.name,
        hash: planBodyHash(plan.body),
        status: "draft",
        parentId: sequence.id,
        dependencies: [
            { id: draft.id, name: draft.name, status: "draft" },
            { id: missing, name: undefined, status: null },
        ],
        body: plan.body,
        planTitle: plan.name,
    });
    assert.match(JSON.stringify(result.content), /missing/);
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal((await stat(path)).mtimeMs, mtimeMs);
    const writer = await plans.lock(plan.id, "Other Session");
    try {
        assert.deepEqual((await read(cwd, plan.id)).details, result.details);
        assert.equal(await readFile(path, "utf8"), before);
        assert.equal((await stat(path)).mtimeMs, mtimeMs);
    } finally {
        await plans.unlock(writer);
    }
    await assert.rejects(read(cwd, plan.name), /not found/);
});

test("read_plan does not create a Project for an unknown Plan", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-no-project-"));
    await assert.rejects(read(cwd, crypto.randomUUID()), /No saved Project/);
    assert.equal(projects.inspect(cwd), undefined);
});
