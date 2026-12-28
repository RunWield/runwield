import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, unlink, writeFile } from "node:fs/promises";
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
    const sequence = await plans.write({ name: "delivery", body: "# Delivery overview", type: "sequence" });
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
        type: "plan",
        parent: { id: sequence.id, title: "Delivery overview" },
        children: [],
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

for (const [type, label] of [
    ["sequence", "Sequence"],
    ["epic", "Epic"],
] as const) {
    test(`CORE-PLAN-READ-1: read_plan lists ${label === "Epic" ? "an" : "a"} ${label}'s children in order with status`, async () => {
        const cwd = await mkdtemp(join(tmpdir(), "read-plan-children-"));
        const { plans } = openPlanStore(await projects.open(cwd));
        const parent = await plans.write({ name: "delivery", type, body: "# Delivery overview" });
        const second = await plans.write({
            name: "a-second",
            body: "# Second task",
            parentId: parent.id,
            settings: { order: 2 },
        });
        const first = await plans.write({
            name: "z-first",
            body: "# First task",
            parentId: parent.id,
            settings: { order: 1 },
        });
        const unordered = await plans.write({ name: "b-unordered", body: "# Follow-up", parentId: parent.id });
        const archived = await plans.write({ name: "retired", body: "# Retired", parentId: parent.id });
        await plans.approve(archived.id, approvalHash(archived.body));
        await plans.cleanup({ mode: "archive", id: archived.id });
        await plans.approve(first.id, approvalHash(first.body));

        const result = await read(cwd, parent.id);
        assert.equal(result.details.type, type);
        assert.deepEqual(result.details.children, [
            { id: first.id, name: first.name, title: "First task", status: "approved", order: 1 },
            { id: second.id, name: second.name, title: "Second task", status: "draft", order: 2 },
            { id: unordered.id, name: unordered.name, title: "Follow-up", status: "draft", order: undefined },
        ]);
        const childrenBlock = [
            "Children:",
            `  1. First task (${first.id}) — approved`,
            `  2. Second task (${second.id}) — draft`,
            `  3. Follow-up (${unordered.id}) — draft`,
        ].join("\n");
        assert.ok(result.content.some((item) => item.type === "text" && item.text.includes(childrenBlock)));
    });
}

test("read_plan keeps an unreadable child visible and omits an unreadable parent", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-unreadable-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "delivery", type: "epic", body: "# Delivery overview" });
    const child = await plans.write({ name: "first", parentId: parent.id, body: "# First task" });
    const unreadable = await plans.write({ name: "other", parentId: parent.id, body: "# Other task" });
    const parentPath = join(project.path, "plans", parent.name);
    await writeFile(join(parentPath, "children", unreadable.name, `${unreadable.id}.json`), "invalid JSON");

    const container = await read(cwd, parent.id);
    assert.deepEqual(container.details.children, [
        { id: child.id, name: child.name, title: "First task", status: "draft", order: undefined },
        { id: unreadable.id, name: unreadable.name, title: unreadable.name, status: null, order: undefined },
    ]);
    assert.ok(
        container.content.some(
            (item) => item.type === "text" && item.text.includes(`other (${unreadable.id}) — unknown`),
        ),
    );

    await writeFile(join(parentPath, `${parent.id}.json`), "invalid JSON");
    const leaf = await read(cwd, child.id);
    assert.equal(leaf.details.parent, null);
    assert.ok(leaf.content.some((item) => item.type === "text" && item.text.includes("Parent: none")));
});

test("R2-2: readContext and read_plan use the parent summary title for a child without dependencies", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-parent-summary-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "delivery", type: "epic", body: "# Delivery overview" });
    const child = await plans.write({ name: "first", parentId: parent.id, body: "# First task" });
    await writeFile(join(project.path, "plans", parent.name, "body.md"), "# Edited body title");

    const context = await plans.readContext(child);
    assert.deepEqual(context.parent, { id: parent.id, title: "Delivery overview" });
    const result = await read(cwd, child.id);
    assert.deepEqual(result.details.parent, context.parent);
    assert.ok(
        result.content.some(
            (item) => item.type === "text" && item.text.includes(`Parent: Delivery overview (${parent.id})\n`),
        ),
    );
});

test("R2-2: readContext and read_plan omit a parent whose metadata has no state", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-parent-state-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "delivery", type: "epic", body: "# Delivery overview" });
    const child = await plans.write({ name: "first", parentId: parent.id, body: "# First task" });
    const metadataPath = join(project.path, "plans", parent.name, `${parent.id}.json`);
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    await writeFile(metadataPath, JSON.stringify({ ...metadata, state: undefined }));

    const result = await read(cwd, child.id);
    assert.equal(result.details.parent, null);
    assert.ok(result.content.some((item) => item.type === "text" && item.text.includes("Parent: none\n")));
    assert.equal((await plans.readContext(child)).parent, null);
});

test("R1-1: read_plan omits a parent whose metadata is valid but whose body is missing", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "read-plan-parent-body-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "delivery", type: "epic", body: "# Delivery overview" });
    const child = await plans.write({ name: "first", parentId: parent.id, body: "# First task" });
    await unlink(join(project.path, "plans", parent.name, "body.md"));

    const result = await read(cwd, child.id);
    assert.equal(result.details.parent, null);
    assert.ok(result.content.some((item) => item.type === "text" && item.text.includes("Parent: none\n")));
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
