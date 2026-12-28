import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { approvalHash, openPlanStore, planBodyHash } from "@runwield/plan-store";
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

test("read_plan reports archive placement separately from lifecycle status", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-archived-"));
    const { plans } = openPlanStore(await projects.open(cwd));
    const saved = await plans.import({ name: "past", body: "# Past work", archived: true });
    const result = await read(cwd, saved.id);
    assert.equal(result.details.status, "draft");
    assert.match(JSON.stringify(result.content), /Placement: archived/);
});

test("read_plan does not complete a Sequence whose children are already verified", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-sequence-"));
    const { plans } = openPlanStore(await projects.open(cwd));
    const parent = await plans.write({ name: "sequence", type: "sequence", body: "# Sequence" });
    const child = await plans.write({ name: "child", body: "# Child", parentId: parent.id });
    const parentWriter = await plans.lock(parent.id, "Review Session");
    await plans.approve(parent.id, approvalHash(parent.body), parentWriter);
    const childWriter = await plans.lock(child.id, "Execution Session");
    await plans.approve(child.id, approvalHash(child.body), childWriter);
    await plans.start(childWriter);
    await plans.advance(childWriter, { type: "implement" });
    await plans.advance(childWriter, { type: "set_status", status: "reviewed" });
    await plans.advance(childWriter, { type: "validation", outcome: { status: "passed" } });
    await plans.advance(childWriter, { type: "publication", outcome: { status: "in_place" } });
    await plans.advance(childWriter, { type: "verify", at: "2026-12-20T12:00:00Z" });
    await plans.unlock(childWriter);
    await plans.unlock(parentWriter);

    assert.equal((await read(cwd, parent.id)).details.status, "approved");
    assert.equal((await read(cwd, child.id)).details.parentId, parent.id);
    assert.equal((await read(cwd, parent.id)).details.status, "approved");
    assert.equal((await plans.getById(parent.id)).state.status, "verified");
});

test("CORE-PLAN-11: retired evidence cannot supply a missing current Plan", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-retired-"));
    const foreignRoot = await mkdtemp(join(tmpdir(), "read-plan-foreign-"));
    const foreign = openPlanStore(await projects.open(foreignRoot));
    const retired = await foreign.plans.write({ name: "old-release", body: "# Different Project" });
    const { plans } = openPlanStore(await projects.open(cwd));
    const body = `---\nplanId: ${retired.id}\nstatus: ready_for_work\n---\n# Release\n`;
    const saved = await plans.import({ name: retired.id, type: "epic", body });
    const controller = join(cwd, ".wld", "internal", "controller");
    const drafts = join(cwd, "docs", "plans");
    await mkdir(controller, { recursive: true });
    await mkdir(drafts, { recursive: true });
    await writeFile(join(controller, `${retired.id}.json`), JSON.stringify({ id: retired.id, status: "verified" }));
    await writeFile(join(drafts, "release.md"), body);
    const projectIds = projects
        .list()
        .map(({ id }) => id)
        .sort();

    await assert.rejects(read(cwd, retired.id), /not found/);
    assert.deepEqual(
        (await plans.list()).map(({ id }) => id),
        [saved.id],
    );
    assert.deepEqual(await plans.list(true), []);
    assert.deepEqual(await plans.getById(saved.id), saved);
    assert.deepEqual(
        projects
            .list()
            .map(({ id }) => id)
            .sort(),
        projectIds,
    );
});

test("read_plan does not create a Project for an unknown Plan", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-no-project-"));
    await assert.rejects(read(cwd, crypto.randomUUID()), /No saved Project/);
    assert.equal(projects.inspect(cwd), undefined);
});
