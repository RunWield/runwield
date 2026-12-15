import { test, expect } from "bun:test";
import { mkdtemp, mkdir, writeFile, access, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projects, openRegistry } from "@runwield/projects";
import {
    approvalHash,
    openPlanStore,
    PlanInUse,
    type PlanWriter,
    type StorageAdapter,
    type StoredDocument,
} from "./index.ts";

function memory(): StorageAdapter {
    const documents = new Map<string, StoredDocument>();
    const writers = new Map<string, PlanWriter>();
    const previous = new Map<string, string>();
    const locks = new Map<string, Promise<void>>();
    return {
        async list(kind, archived) {
            return [...documents.values()]
                .filter((d) => d.kind === kind && d.archived === archived)
                .map(({ kind, id, name, archived, parentId }) => ({ kind, id, name, archived, parentId }));
        },
        async read(entry) {
            const doc = documents.get(entry.id);
            if (!doc) throw new Error("Missing document");
            return structuredClone(doc);
        },
        async save(doc) {
            documents.set(doc.id, structuredClone(doc));
            for (const child of documents.values()) if (child.parentId === doc.id) child.archived = doc.archived;
        },
        async remove(entry) {
            documents.delete(entry.id);
            for (const child of documents.values()) if (child.parentId === entry.id) documents.delete(child.id);
        },
        async previousBody(id) {
            return previous.get(id);
        },
        async setPreviousBody(id, body) {
            if (body === undefined) previous.delete(id);
            else previous.set(id, body);
        },
        async writer(id) {
            return writers.get(id);
        },
        async setWriter(id, writer) {
            if (writer) writers.set(id, writer);
            else writers.delete(id);
        },
        async runExclusive(key, operation) {
            const pending = locks.get(key) ?? Promise.resolve();
            const run = pending.then(operation);
            locks.set(
                key,
                run.then(
                    () => {},
                    () => {},
                ),
            );
            return run;
        },
    };
}

async function fixture() {
    return projects.open(await mkdtemp(join(tmpdir(), "store-")));
}

for (const backend of ["filesystem", "memory"]) {
    async function open() {
        const project = await fixture();
        const adapter = backend === "memory" ? memory() : undefined;
        const reopen = () => openPlanStore(project, adapter);
        return { ...reopen(), project, reopen };
    }
    test(
        backend + " writes both document kinds, retains stable links and keeps only the last review diff",
        async () => {
            const { plans, workRecords, reopen } = await open();
            const a = await plans.import({ name: "fix", body: "a" });
            const b = await plans.write({ name: "fix", body: "b" });
            expect(b.name).toBe("fix-2");
            expect(a.id).not.toBe(b.id);
            await plans.write({ id: a.id, body: "new", review: true });
            await plans.write({ id: a.id, body: "final", review: true });
            expect((await plans.review(a.id)).previousBody).toBe("new");
            await expect(plans.approve(a.id, approvalHash("a"))).rejects.toThrow();
            await plans.approve(a.id, approvalHash("final"));
            expect((await reopen().plans.review(a.id)).previousBody).toBeUndefined();
            const record = await workRecords.import({ name: "changes", body: "initial", planIds: [a.id] });
            await workRecords.write({ id: record.id, body: "shipped" });
            await plans.rename(a.id, "fixed");
            expect((await plans.get("fixed")).id).toBe(a.id);
            await plans.archive(a.id);
            expect((await plans.list()).map((e) => e.id)).toEqual([b.id]);
            await plans.delete(a.id);
            const after = reopen();
            expect((await after.workRecords.get(record.id)).planIds).toEqual([a.id]);
            expect((await after.workRecords.search("shipped")).map((r) => r.id)).toEqual([record.id]);
            expect((await after.workRecords.list()).length).toBe(1);
            expect(await openPlanStore(await fixture()).workRecords.list()).toEqual([]);
            await expect(plans.write({ id: a.id, body: "new" })).rejects.toThrow();
        },
    );
    test(backend + " checks delivery and writer ownership across clients before advancing", async () => {
        const { plans, reopen } = await open();
        const a = await plans.write({ name: "A", body: "build" });
        const b = await plans.write({ name: "B", body: "ship", dependencies: [a.id] });
        await plans.approve(b.id, approvalHash(b.body));
        const first = await plans.lock(a.id, "TUI");
        const second = await plans.lock(b.id, "desktop");
        const other = reopen().plans;
        await expect(other.lock(a.id, "desktop")).rejects.toBeInstanceOf(PlanInUse);
        await expect(other.write({ id: a.id, body: "overwrite" })).rejects.toThrow();
        const takeover = await other.lock(a.id, "desktop", true);
        await expect(plans.unlock(first)).rejects.toThrow();
        await expect(plans.write({ id: a.id, body: "late" }, first)).rejects.toThrow();
        await expect(plans.start(second)).rejects.toThrow(a.id);
        await other.advance(takeover, { type: "user_verify", note: "ran checks", at: new Date().toISOString() });
        await other.unlock(takeover);
        expect((await plans.start(second)).state.status).toBe("in_progress");
        await plans.write({ id: b.id, body: "new scope" }, second);
        await expect(plans.advance(second, { type: "set_status", status: "implemented" })).rejects.toThrow();
        const review = await plans.review(b.id);
        expect(review.changed).toBe(true);
        expect(review.previousBody).toBeUndefined();
        await plans.decideDeviation(b.id, review.hash, "accepted", second);
        expect(
            (await plans.advance(second, { type: "set_status", status: "implemented" })).state.deviations,
        ).toHaveLength(1);
        await plans.unlock(second);
    });
    test(backend + " keeps children independent and moves an entire family", async () => {
        const { plans } = await open();
        const parent = await plans.write({ name: "epic", body: "epic", type: "epic" });
        const child = { name: "child", parentId: parent.id, body: "work" };
        await expect(plans.write({ ...child, type: "sequence" })).rejects.toThrow();
        const [a, b] = await Promise.all([plans.write(child), plans.write(child)]);
        expect(new Set([a.name, b.name]).size).toBe(2);
        const [x, y] = await Promise.all([plans.lock(a.id, "X"), plans.lock(b.id, "Y")]);
        await expect(plans.archive(parent.id)).rejects.toThrow();
        await plans.unlock(x);
        await plans.unlock(y);
        await plans.rename(parent.id, "new-name");
        expect((await plans.get(b.id)).parentId).toBe(parent.id);
        await plans.archive(parent.id);
        expect(await plans.list()).toHaveLength(0);
        expect(await plans.list(true)).toHaveLength(3);
        expect(await plans.prune(10)).toEqual([]);
        expect(await plans.prune(0)).toHaveLength(3);
        expect(await plans.list(true)).toEqual([]);
    });
    test(backend + " previews indirect dependents and honors both cascade choices", async () => {
        const { plans } = await open();
        const a = await plans.write({ name: "A", body: "A" });
        const b = await plans.write({ name: "B", body: "B", dependencies: [a.id] });
        const c = await plans.write({ name: "C", body: "C", dependencies: [b.id] });
        expect((await plans.previewDelete(a.id)).removed).toHaveLength(3);
        await expect(plans.delete(a.id)).rejects.toThrow("cascade");
        expect(await plans.list()).toHaveLength(3);
        await plans.delete(a.id, { cascade: false });
        expect((await plans.get(b.id)).dependencies).toEqual([]);
        expect((await plans.get(c.id)).dependencies).toEqual([b.id]);
        await plans.delete(b.id, { cascade: true });
        expect(await plans.list()).toEqual([]);
    });
}

test("external edits and unpublished work survive stale saves and canceled deletion", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const a = await plans.write({ name: "plan", body: "first" });
    const path = join(project.path, "plans", a.name, "body.md");
    await writeFile(path, "outside");
    await expect(plans.write({ id: a.id, body: "bad", expectedBody: "first" })).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("outside");
    const tree = join(project.path, "worktrees", a.id);
    await mkdir(tree, { recursive: true });
    const registry = openRegistry(project);
    await registry.setWorktree(a.id, "worktrees/" + a.id);
    await expect(plans.delete(a.id)).rejects.toThrow("unpublished");
    await access(tree);
    await plans.delete(a.id, { discardUnpublished: true });
    await expect(access(tree)).rejects.toThrow();
    expect(await registry.get(a.id)).toBeUndefined();
});
