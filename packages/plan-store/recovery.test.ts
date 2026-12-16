import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore } from "./index.ts";

async function fixture() {
    const project = await projects.open(await mkdtemp(join(tmpdir(), "plan-recovery-")));
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "work", body: "first" });
    return { project, plans, draft };
}

test("a restart recovers the metadata corresponding to the last complete body", async () => {
    const { project, plans, draft } = await fixture();
    const dep = await plans.write({ name: "base", body: "base" });
    const folder = join(project.path, "plans", draft.name);
    const path = join(folder, draft.id + ".json");
    const saved = JSON.parse(await readFile(path, "utf8"));
    const pendingEdit = {
        digest: createHash("sha256").update("second").digest("hex"),
        next: { ...saved, dependencies: [dep.id] },
    };
    await writeFile(path, JSON.stringify({ ...saved, pendingEdit }));
    expect((await openPlanStore(project).plans.get(draft.id)).dependencies).toEqual([]);
    await writeFile(join(folder, "body.md"), "second");
    expect((await openPlanStore(project).plans.get(draft.id)).dependencies).toEqual([dep.id]);
    await plans.write({ id: draft.id, body: "third", dependencies: [] });
    expect(await readFile(path, "utf8")).not.toContain("pendingEdit");
    expect((await plans.get(draft.id)).dependencies).toEqual([]);
});

test("a later dependency or restore invalidates an earlier deletion decision", async () => {
    const { plans, draft } = await fixture();
    const expected = await plans.previewDelete(draft.id);
    const other = await plans.write({ name: "more", body: "more" });
    await plans.write({ id: other.id, body: "more", dependencies: [draft.id] });
    await expect(plans.delete(draft.id, { expected, cascade: true })).rejects.toThrow("changed");
    expect(await plans.list()).toHaveLength(2);
    await plans.write({ id: other.id, body: other.body, dependencies: [] });
    await plans.archive(draft.id);
    const expired = await plans.previewPrune(0);
    await plans.restore(draft.id);
    await expect(plans.prune(0, { expected: expired })).rejects.toThrow("changed");
    expect(await plans.list()).toHaveLength(2);
    await plans.archive(draft.id);
    expect(await plans.prune(0)).toEqual([draft.id]);
    expect((await plans.get(other.id)).dependencies).toEqual([]);
});

test("a new client can read saved execution progress and distinguish a formatting edit from an earlier review", async () => {
    const { plans, project, draft } = await fixture();
    await plans.approve(draft.id, approvalHash(draft.body));
    const writer = await plans.lock(draft.id, "TUI");
    await plans.start(writer);
    await plans.advance(writer, { type: "progress", description: "Finished the first two steps" });
    expect((await openPlanStore(project).plans.get(draft.id)).state.progress).toBe("Finished the first two steps");
    await plans.write({ id: draft.id, body: "new work", review: true }, writer);
    expect((await plans.review(draft.id)).previousBody).toBe("first");
    await writeFile(join(project.path, "plans", draft.name, "body.md"), "new\nwork");
    const review = await plans.review(draft.id);
    expect(review.previousBody).toBeUndefined();
    expect(review.changed).toBe(true);
    await plans.unlock(writer);
});

test("a child edited after the prune preview survives confirmation", async () => {
    const { project, plans } = await fixture();
    const parent = await plans.write({ name: "family", type: "sequence", body: "parent" });
    const child = await plans.write({ name: "step", parentId: parent.id, body: "step" });
    await plans.archive(parent.id);
    const expected = await plans.previewPrune(0);
    await writeFile(join(project.path, "archive", "plans", parent.name, "children", child.name, "body.md"), "new work");
    await expect(plans.prune(0, { expected })).rejects.toThrow("Archive changed");
    expect((await plans.get(child.id)).body).toBe("new work");
});
