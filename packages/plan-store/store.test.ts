import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env, execPath } from "node:process";
import { projects, projectGit, openRegistry, type Project, type Registration } from "@runwield/projects";
import { filesystemStorage } from "./filesystem.ts";
import { planSummary, planTitle } from "./adapter.ts";
import {
    approvalHash,
    planBodyHash,
    planRevision,
    openPlanStore,
    PlanInUse,
    PlanReviewConflict,
    type Entry,
    type Plan,
    type PlanWriter,
    type StorageAdapter,
    type StoredDocument,
    type WorkRecord,
} from "./index.ts";

function memory(): StorageAdapter {
    const documents = new Map<string, StoredDocument>();
    const writers = new Map<string, PlanWriter>();
    const files = new Map<string, Uint8Array>();
    const prototypes = new Map<string, string>();
    const previous = new Map<string, string>();
    const locks = new Map<string, Promise<void>>();
    return {
        list(kind, archived) {
            const entries = [...documents.values()]
                .filter((d) => d.kind === kind && d.archived === archived)
                .map(({ kind, id, name, archived, parentId }) => ({ kind, id, name, archived, parentId }));
            return Promise.resolve(entries);
        },
        async listPlanSummaries(archived) {
            return (await this.list("plan", archived)).map((entry) => {
                const doc = documents.get(entry.id);
                if (doc?.kind !== "plan") throw new Error("Missing Plan");
                return planSummary(entry, doc, planTitle(doc.body, doc.name));
            });
        },
        read(entry) {
            const doc = documents.get(entry.id);
            if (!doc) return Promise.reject(new Error("Missing document"));
            return Promise.resolve(structuredClone(doc));
        },
        save(doc) {
            documents.set(doc.id, structuredClone(doc));
            for (const child of documents.values()) if (child.parentId === doc.id) child.archived = doc.archived;
            return Promise.resolve();
        },
        remove(entry) {
            documents.delete(entry.id);
            for (const child of documents.values()) if (child.parentId === entry.id) documents.delete(child.id);
            return Promise.resolve();
        },
        putAttachment(entry, digest, bytes) {
            files.set(entry.id + "/" + digest, bytes.slice());
            return Promise.resolve();
        },
        readAttachment(entry, digest) {
            const bytes = files.get(entry.id + "/" + digest);
            if (!bytes) return Promise.reject(new Error("Missing attachment"));
            return Promise.resolve(bytes.slice());
        },
        putPrototype(entry, prototypeId, revisionId, html) {
            prototypes.set(`${entry.id}/${prototypeId}/${revisionId}`, html);
            return Promise.resolve();
        },
        readPrototype(entry, prototypeId, revisionId) {
            const html = prototypes.get(`${entry.id}/${prototypeId}/${revisionId}`);
            if (html === undefined) return Promise.reject(new Error("Missing prototype"));
            return Promise.resolve(html);
        },
        previousBody(id) {
            return Promise.resolve(previous.get(id));
        },
        setPreviousBody(id, body) {
            if (body === undefined) previous.delete(id);
            else previous.set(id, body);
            return Promise.resolve();
        },
        writer(id) {
            return Promise.resolve(writers.get(id));
        },
        setWriter(id, writer) {
            if (writer) writers.set(id, writer);
            else writers.delete(id);
            return Promise.resolve();
        },
        runExclusive(key, operation) {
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

async function verifySequenceChild(plans: ReturnType<typeof openPlanStore>["plans"], child: Plan) {
    const writer = await plans.lock(child.id, "Execution Session");
    await plans.approve(child.id, approvalHash(child.body), writer);
    await plans.start(writer);
    await plans.advance(writer, { type: "implement" });
    await plans.advance(writer, { type: "set_status", status: "reviewed" });
    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
    await plans.advance(writer, { type: "publication", outcome: { status: "in_place" } });
    await plans.advance(writer, { type: "verify", at: "2026-12-20T12:00:00Z" });
    await plans.unlock(writer);
}

test("CORE-PLAN-SEQ-1: the last RunWield Verified child completes the Sequence without parent validation or publication", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "sequence", body: "Sequence", type: "sequence" });
    const first = await plans.write({ name: "first", body: "First", parentId: parent.id });
    const last = await plans.write({ name: "last", body: "Last", parentId: parent.id });
    await plans.approve(parent.id, approvalHash(parent.body));
    await verifySequenceChild(plans, first);
    expect((await plans.get(parent.id)).state.status).toBe("approved");

    await verifySequenceChild(plans, last);
    // Inspect the save before a Plan Store read can reconcile it.
    const storage = filesystemStorage(project);
    expect(await storage.read(parent)).toMatchObject({
        state: {
            status: "verified",
            completion: { kind: "sequence" },
            validation: { status: "pending" },
            publication: { status: "pending" },
        },
    });
    await expect(plans.write({ name: "extra", body: "Extra", parentId: parent.id })).rejects.toThrow("Verified");
});

test("CORE-PLAN-SEQ-2: listing reconciles an already-finished Sequence once its writer releases it", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "sequence", body: "Sequence", type: "sequence" });
    const child = await plans.write({ name: "child", body: "Child", parentId: parent.id });
    const writer = await plans.lock(parent.id, "Review Session");
    await plans.approve(parent.id, approvalHash(parent.body), writer);
    await verifySequenceChild(plans, child);
    expect((await plans.get(parent.id)).state.status).toBe("approved");
    await plans.unlock(writer);

    const reopened = openPlanStore(project).plans;
    expect((await reopened.summaries()).find(({ id }) => id === parent.id)?.status).toBe("verified");
    const saved = await filesystemStorage(project).read(parent);
    if (saved.kind !== "plan") throw new Error("Expected a Plan");
    expect(saved).toMatchObject({ state: { status: "verified", completion: { kind: "sequence" } } });
    expect(await reopened.getById(parent.id)).toEqual(saved);
});

test("CORE-PLAN-SEQ-3: User Verification and closure without verification do not make the parent Verified", async () => {
    const { plans } = openPlanStore(await fixture());
    for (const status of ["user_verified", "closed_without_verification"] as const) {
        const parent = await plans.write({ name: status, body: "Sequence", type: "sequence" });
        const first = await plans.write({ name: "first", body: "First", parentId: parent.id });
        const last = await plans.write({ name: "last", body: "Last", parentId: parent.id });
        await plans.approve(parent.id, approvalHash(parent.body));
        const writer = await plans.lock(last.id, "Child Session");
        await plans.advance(
            writer,
            status === "user_verified"
                ? { type: "user_verify", at: "2026-12-20T12:00:00Z", note: "Checked separately." }
                : { type: "set_status", status, reason: "Work not done." },
        );
        await plans.unlock(writer);
        await verifySequenceChild(plans, first);
        expect((await plans.get(parent.id)).state).toMatchObject({ status: "approved", completion: null });
    }
});

test("a Sequence reply checks all revisions and writers and holds every lock through all edits", async () => {
    const project = await fixture();
    try {
        const { plans } = openPlanStore(project);
        const parent = await plans.write({ name: "sequence", body: "Original parent", type: "sequence" });
        const child = await plans.write({ name: "child", body: "Original child", parentId: parent.id });
        const parentWriter = await plans.lock(parent.id, "Review");
        const childWriter = await plans.lock(child.id, "Review");
        const documents = [
            { writer: parentWriter, expectedRevision: planRevision(parent), body: "Edited parent" },
            { writer: childWriter, expectedRevision: planRevision(child), body: "Edited child" },
        ];

        const newWriter = await plans.lock(child.id, "Other Session", () => Promise.resolve(true));
        await expect(plans.saveReview({ documents })).rejects.toThrow("Plan lock lost");
        expect((await plans.get(parent.id)).body).toBe(parent.body);
        documents[1].writer = newWriter;
        const changed = await plans.write(
            {
                id: child.id,
                expectedHash: planBodyHash((await plans.get(child.id)).body),
                body: "Child changed by its new writer",
            },
            newWriter,
        );
        await expect(plans.saveReview({ documents })).rejects.toBeInstanceOf(PlanReviewConflict);
        expect((await plans.get(parent.id)).body).toBe(parent.body);
        expect((await plans.get(child.id)).body).toBe(changed.body);

        const storage = filesystemStorage(project);
        const held = new Set<string>();
        const edits: string[] = [];
        const { plans: reviewPlans } = openPlanStore(project, () => ({
            ...storage,
            runExclusive: (key, run) =>
                storage.runExclusive(key, async () => {
                    held.add(key);
                    try {
                        return await run();
                    } finally {
                        held.delete(key);
                    }
                }),
            save: async (document, previous) => {
                expect([...held]).toEqual(["catalog", ...[parent.id, child.id].sort()]);
                edits.push(document.id);
                await storage.save(document, previous);
            },
        }));
        documents[1].expectedRevision = planRevision(changed);
        await reviewPlans.saveReview({ documents });
        expect(edits).toEqual([parent.id, child.id]);
        expect((await plans.get(parent.id)).body).toBe("Edited parent");
        expect((await plans.get(child.id)).body).toBe("Edited child");
    } finally {
        await rm(project.root, { recursive: true, force: true });
    }
});

for (const approved of [undefined, false, true]) {
    test(`a grouped review cannot replace an executing child body (approved: ${approved})`, async () => {
        const { plans } = openPlanStore(await fixture());
        const parent = await plans.write({ name: "sequence", body: "Original parent", type: "sequence" });
        const child = await plans.write({ name: "child", body: "Original child", parentId: parent.id });
        await plans.approve(child.id, approvalHash(child.body));
        const parentWriter = await plans.lock(parent.id, "Review");
        const childWriter = await plans.lock(child.id, "Review");
        await plans.start(childWriter);
        const running = await plans.getById(child.id);
        const documents = [
            { writer: parentWriter, expectedRevision: planRevision(parent), body: "Edited parent" },
            { writer: childWriter, expectedRevision: planRevision(running), body: "Edited child" },
        ];

        await expect(plans.saveReview({ documents, approved, deviationReason: "Review edit" })).rejects.toThrow(
            "Use a Plan Deviation or pair checkpoint",
        );
        expect(await plans.getById(parent.id)).toEqual(parent);
        expect(await plans.getById(child.id)).toEqual(running);
        await plans.saveReview({ documents: [documents[0], { ...documents[1], body: child.body }], approved });
        expect((await plans.getById(parent.id)).body).toBe("Edited parent");
        expect(await plans.getById(child.id)).toEqual(running);
    });
}

for (const backend of ["filesystem", "memory"]) {
    const open = async () => {
        const project = await fixture();
        const adapter = backend === "memory" ? memory() : undefined;
        const reopen = () => openPlanStore(project, adapter ? () => adapter : undefined);
        return { ...reopen(), project, reopen, adapter: adapter ?? filesystemStorage(project) };
    };
    test(backend + " lists Plan titles, lifecycle status and child order without exposing bodies", async () => {
        const { plans } = await open();
        const parent = await plans.write({ name: "account", type: "epic", body: "## No H1" });
        const child = await plans.write({
            name: "email",
            body: "```sh\n# Comment\n```\n\n# Change **email**\n\n# Another heading",
            parentId: parent.id,
            settings: { order: 2 },
        });
        const summaries = await plans.summaries();
        expect(summaries.find((p) => p.id === parent.id)).toMatchObject({ title: "account", type: "epic" });
        const summary = summaries.find((p) => p.id === child.id);
        expect(summary).toMatchObject({
            title: "Change email",
            type: "change",
            status: "draft",
            order: 2,
            parentId: parent.id,
        });
        expect(summary).not.toHaveProperty("body");
        await plans.write({
            id: child.id,
            expectedHash: planBodyHash((await plans.get(child.id)).body),
            body: "# Revised",
        });
        expect((await plans.summaries()).find((p) => p.id === child.id)?.title).toBe("Revised");
        await plans.archive(parent.id);
        expect(await plans.summaries()).toEqual([]);
        expect(await plans.summaries(true)).toHaveLength(2);
    });

    test(backend + " retries a completed Work Record without overwriting edits or reversing decisions", async () => {
        const { workRecords, reopen } = await open();
        const source = {
            sourceKey: "plan:done",
            planIds: ["done"],
            name: "delivery",
            body: "shipped",
            completionMode: "user_verified" as const,
        };
        const [first, duplicate] = await Promise.all([workRecords.write(source), reopen().workRecords.write(source)]);
        expect(duplicate.id).toEqual(first.id);
        await workRecords.write({ id: first.id, body: "corrected" });
        const proposals = [{ recordId: first.id, reason: "new approach" }];
        const second = await workRecords.write({ name: "other", body: "also shipped", proposals });
        expect(await workRecords.pendingProposals()).toEqual([{ successorId: second.id, ...proposals[0] }]);
        expect(await workRecords.list()).toHaveLength(2);
        await workRecords.decide(second.id, first.id, "reject");
        await expect(workRecords.decide(second.id, first.id, "confirm")).rejects.toThrow();
        expect(await workRecords.list()).toHaveLength(2);
        const third = await workRecords.write({ name: "newest", body: "final", proposals });
        await workRecords.decide(third.id, first.id, "confirm");
        expect(await workRecords.search("corrected")).toHaveLength(0);
        expect((await workRecords.search("corrected", true))[0]?.supersededBy).toBe(third.id);
        await workRecords.archive(first.id);
        expect(await reopen().workRecords.write(source)).toMatchObject({
            id: first.id,
            body: "corrected",
            archived: true,
            supersededBy: third.id,
            completionMode: "user_verified",
        });
        await workRecords.restore(first.id);
        expect(await workRecords.list()).toHaveLength(2);
        expect(await workRecords.list(true)).toHaveLength(3);
        expect(await workRecords.pendingProposals()).toEqual([]);
    });
    test(backend + " prunes only reviewed archived records and leaves the source Plan", async () => {
        const { workRecords, plans } = await open();
        const plan = await plans.write({ name: "plan", body: "draft" });
        const record = await workRecords.write({ name: "results", body: "work", planIds: [plan.id] });
        await workRecords.archive(record.id);
        expect(await workRecords.previewPrune(30)).toEqual([]);
        expect(await workRecords.previewPrune(0)).toEqual([]);
        await plans.archive(plan.id);
        expect(await workRecords.previewPrune(0, 0)).toEqual([]);
        await plans.restore(plan.id);
        const expected = await workRecords.previewPrune(0, 0);
        await workRecords.restore(record.id);
        const replacement = await workRecords.write({ name: "other", body: "different" });
        await workRecords.archive(replacement.id);
        await expect(workRecords.prune(0, { expected, keepLast: 0 })).rejects.toThrow("changed");
        expect((await workRecords.get(replacement.id)).archived).toBe(true);
        await workRecords.restore(replacement.id);
        expect((await workRecords.get(record.id)).body).toEqual("work");
        await workRecords.archive(record.id);
        expect(await workRecords.prune(0, { expected: await workRecords.previewPrune(0, 0), keepLast: 0 })).toEqual([
            record.id,
        ]);
        await expect(workRecords.get(record.id)).rejects.toThrow();
        expect((await plans.get(plan.id)).body).toEqual("draft");
    });
    test(backend + " imports each source once and preserves edits and restored status", async () => {
        const { plans, reopen } = await open();
        const source = { sourceKey: "docs/a.md", name: "proposal", body: "first", archived: true };
        const [a, b] = await Promise.all([plans.import(source), plans.import(source)]);
        expect(a.id).toBe(b.id);
        expect(a.archived).toBe(true);
        await plans.restore(a.id);
        await plans.write({ id: a.id, expectedHash: planBodyHash((await plans.get(a.id)).body), body: "local" });
        const approved = await plans.approve(a.id, approvalHash("local"));
        expect(await reopen().plans.import({ ...source, body: "new source" })).toMatchObject(approved);
        expect((await plans.import({ ...source, sourceKey: "other/a.md" })).id).not.toBe(a.id);
    });
    test(backend + " keeps binary attachments with a Plan through rename, archive and restore", async () => {
        const { plans, reopen } = await open();
        const a = await plans.write({ name: "first", body: "draft" });
        const b = await plans.import(a);
        expect(b.id).not.toBe(a.id);
        const bytes = new Uint8Array([0, 1, 255, 123]);
        const writer = await plans.lock(a.id, "editor");
        await expect(plans.attach(a.id, bytes)).rejects.toThrow(PlanInUse);
        const digest = await plans.attach(a.id, bytes, writer);
        const second = await plans.attach(a.id, new Uint8Array([99]), writer);
        await plans.unlock(writer);
        await plans.rename(a.id, "new");
        await plans.archive(a.id);
        const other = await plans.write({ name: a.id, body: "active" });
        expect((await plans.get(a.id)).name).toBe("new");
        expect(await reopen().plans.attachment(a.id, digest)).toEqual(bytes);
        expect(await reopen().plans.attachment(a.id, second)).toEqual(new Uint8Array([99]));
        await expect(plans.attachment(a.id, "0".repeat(64))).rejects.toThrow();
        await expect(plans.attachment(other.id, digest)).rejects.toThrow();
        await expect(plans.attachment(a.id, "../body.md")).rejects.toThrow();
        await plans.restore(a.id);
        expect(await plans.attachment(a.id, digest)).toEqual(bytes);
    });

    test(
        backend + " replaces delivery reports and keeps them with the Plan through rename, archive and restore",
        async () => {
            const { plans, reopen } = await open();
            const plan = await plans.write({ name: "report", body: "Draft" });
            expect(await plans.deliveryReport(plan.id)).toBeUndefined();
            const writer = await plans.lock(plan.id, "validation");
            await plans.saveDeliveryReport(writer, '{"rows":[]}');
            expect(await plans.deliveryReport(plan.id)).toBe('{"rows":[]}');
            const updated = '{"rows":[{"outcome":"Created"}]}';
            await plans.saveDeliveryReport(writer, updated);
            await plans.unlock(writer);
            await plans.rename(plan.id, "renamed-report");
            expect(await reopen().plans.deliveryReport("renamed-report")).toBe(updated);
            await plans.archive(plan.id);
            expect(await reopen().plans.deliveryReport(plan.id)).toBe(updated);
            await plans.restore(plan.id);
            expect(await reopen().plans.deliveryReport(plan.id)).toBe(updated);
        },
    );

    test(
        backend + " writes both document kinds, retains stable links and keeps only the last review diff",
        async () => {
            const { plans, workRecords, reopen, adapter } = await open();
            const a = await plans.import({ name: "fix", body: "a" });
            const b = await plans.write({ name: "fix", body: "b" });
            expect(b.name).toBe("fix-2");
            expect(a.id).not.toBe(b.id);
            await plans.write({ id: a.id, expectedHash: planBodyHash((await plans.get(a.id)).body), body: "new" });
            await plans.write({ id: a.id, expectedHash: planBodyHash((await plans.get(a.id)).body), body: "final" });
            expect((await plans.review(a.id)).previousBody).toBe("new");
            await expect(plans.approve(a.id, approvalHash("a"))).rejects.toThrow();
            await plans.approve(a.id, approvalHash("final"));
            expect(await adapter.previousBody(a.id)).toBeUndefined();
            expect((await reopen().plans.review(a.id)).previousBody).toBeUndefined();
            const record = await workRecords.import({ name: "changes", body: "initial", planIds: [a.id] });
            await workRecords.write({ id: record.id, body: "shipped" });
            const distractor = await workRecords.write({ name: "next", body: "upcoming work", planIds: [b.id] });
            const checkRecord = async () => {
                const { workRecords } = reopen();
                expect(await workRecords.get(record.id)).toMatchObject({
                    id: record.id,
                    body: "shipped",
                    planIds: [a.id],
                });
                expect((await workRecords.search("shipped")).map((r) => r.id)).toEqual([record.id]);
                expect((await workRecords.list()).map((r) => r.id).sort()).toEqual([record.id, distractor.id].sort());
            };
            const other = await open();
            expect(await other.plans.list()).toEqual([]);
            expect(await other.plans.list(true)).toEqual([]);
            await expect(other.plans.get(a.id)).rejects.toThrow();
            expect(await other.workRecords.list()).toEqual([]);
            expect(await other.workRecords.search("shipped")).toEqual([]);
            await expect(other.workRecords.get(record.id)).rejects.toThrow();
            await plans.rename(a.id, "fixed");
            expect((await plans.get("fixed")).id).toBe(a.id);
            await checkRecord();
            await plans.archive(a.id);
            expect((await plans.list()).map((e) => e.id)).toEqual([b.id]);
            await checkRecord();
            await plans.delete(a.id);
            await checkRecord();
            await expect(plans.write({ id: a.id, expectedHash: planBodyHash("final"), body: "new" })).rejects.toThrow();
        },
    );
    test(backend + " cannot clear another client's lock if the owner changed during confirmation", async () => {
        const { plans, reopen } = await open();
        const plan = await plans.write({ name: "changes", body: "text" });
        const first = await plans.lock(plan.id, "app");
        const other = reopen().plans;
        await expect(other.lock(plan.id, "editor", () => Promise.resolve(false))).rejects.toBeInstanceOf(PlanInUse);
        await plans.write(
            { id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body: "still mine" },
            first,
        );
        await expect(
            other.clearLock(plan.id, async (owner) => {
                expect(owner).toBe("app");
                await plans.unlock(first);
                await plans.lock(plan.id, "app");
                return true;
            }),
        ).rejects.toThrow("Plan lock lost");
        await expect(other.lock(plan.id, "editor")).rejects.toBeInstanceOf(PlanInUse);
    });

    test(backend + " checks delivery and writer ownership across clients before advancing", async () => {
        const { plans, reopen, adapter } = await open();
        const a = await plans.write({ name: "A", body: "build" });
        const b = await plans.write({ name: "B", body: "ship", dependencies: [a.id] });
        await plans.approve(b.id, approvalHash(b.body));
        const first = await plans.lock(a.id, "TUI");
        const second = await plans.lock(b.id, "desktop");
        const other = reopen().plans;
        await expect(other.lock(a.id, "desktop")).rejects.toBeInstanceOf(PlanInUse);
        await expect(
            other.write({ id: a.id, body: "overwrite", expectedHash: planBodyHash(a.body) }),
        ).rejects.toThrow();
        const takeover = await other.lock(a.id, "desktop", () => Promise.resolve(true));
        await other.write({ id: a.id, body: "saved by desktop", expectedHash: planBodyHash(a.body) }, takeover);
        await expect(plans.unlock(first)).rejects.toThrow("Plan lock lost");
        await expect(
            plans.write({ id: a.id, expectedHash: planBodyHash((await plans.get(a.id)).body), body: "late" }, first),
        ).rejects.toThrow("Plan lock lost");
        expect((await reopen().plans.get(a.id)).body).toBe("saved by desktop");
        await expect(plans.checkStart(second)).rejects.toThrow(a.id);
        await expect(plans.start(second)).rejects.toThrow(a.id);
        await other.advance(takeover, { type: "user_verify", note: "ran checks", at: new Date().toISOString() });
        await other.unlock(takeover);
        const beforeStart = await plans.checkStart(second);
        expect(beforeStart.state.status).toBe("approved");
        const baseline = { mode: "worktree", baseBranch: "main", baseCommit: "commit", baselineTree: "tree" } as const;
        const started = await plans.start(second, planRevision(beforeStart), baseline);
        expect(started.state.status).toBe("in_progress");
        await expect(
            plans.advance(second, { type: "set_status", status: "implemented" }, planRevision(beforeStart)),
        ).rejects.toThrow("Plan changed");
        const resumed = await plans.start(second);
        expect(resumed.state.executionId).toBe(started.state.executionId);
        expect(resumed.state.execution).toEqual(baseline);
        await expect(
            plans.write({ id: b.id, body: "new scope", expectedHash: planBodyHash(b.body) }, second),
        ).rejects.toThrow("Plan Deviation");
        await adapter.save({ ...started, body: "new scope" }, started);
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
        await expect(plans.write({ ...child, type: "sequence" })).rejects.toThrow("child change");
        const [a, b] = await Promise.all([plans.write(child), plans.write(child)]);
        expect(new Set([a.name, b.name]).size).toBe(2);
        const [x, y] = await Promise.all([plans.lock(a.id, "X"), plans.lock(b.id, "Y")]);
        await expect(plans.archive(parent.id)).rejects.toThrow();
        await expect(plans.write({ id: parent.id, name: "new-name" })).rejects.toBeInstanceOf(PlanInUse);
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
    test(backend + " planning settings and renames preserve approval; parent and type changes clear it", async () => {
        const { plans } = await open();
        const parent = await plans.write({ name: "epic", body: "Parent", type: "epic" });
        const prerequisite = await plans.write({ name: "prerequisite", body: "First" });
        await plans.write({ name: "taken", body: "Other Plan" });
        const draft = await plans.write({
            name: "feature",
            body: "Body",
            settings: {
                summary: "Original",
                targetBranch: "main",
                affectedPaths: ["old.ts"],
                tickets: [{ url: "https://example.org/1" }],
            },
        });
        const hash = approvalHash(draft.body);
        await plans.approve(draft.id, hash);
        const updated = await plans.write({
            id: draft.id,
            name: "taken",
            dependencies: [prerequisite.id],
            settings: {
                summary: "Revised",
                affectedPaths: [],
                tickets: [],
            },
        });
        expect(updated.name).toBe("taken-2");
        expect(updated.settings).toEqual({ summary: "Revised", targetBranch: "main" });
        expect(updated.dependencies).toEqual([prerequisite.id]);
        expect(updated.state).toMatchObject({ status: "approved", approvedHash: hash });
        const formatted = await plans.write({ id: draft.id, body: "Body\n", expectedHash: planBodyHash(draft.body) });
        expect(formatted.state).toEqual(updated.state);
        await expect(
            plans.write({ id: draft.id, name: "stale", body: "Other", expectedHash: planBodyHash(draft.body) }),
        ).rejects.toThrow("changed");
        expect((await plans.getById(draft.id)).name).toBe(updated.name);

        const moved = await plans.write({ id: draft.id, parentId: parent.id });
        expect(moved).toMatchObject({
            id: draft.id,
            parentId: parent.id,
            state: { status: "draft", approvedHash: null },
        });
        await expect(plans.write({ id: parent.id, type: "change" })).rejects.toThrow("children");
        expect((await plans.getById(draft.id)).parentId).toBe(parent.id);
        await plans.write({ id: draft.id, parentId: null });
        expect((await plans.getById(draft.id)).parentId).toBeUndefined();

        await plans.approve(draft.id, hash);
        const writer = await plans.lock(draft.id, "ready test");
        const ready = await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
        expect(ready.state.status).toBe("ready_for_work");
        const sequence = await plans.write({ id: draft.id, type: "sequence" }, writer);
        expect(sequence).toMatchObject({
            id: draft.id,
            type: "sequence",
            state: { status: "draft", approvedHash: null },
        });
        expect((await plans.write({ id: draft.id, type: "change" }, writer)).type).toBe("change");
        await plans.unlock(writer);
    });

    for (const type of ["epic", "sequence"] as const) {
        test(`${backend} rejects a direct container type change from ${type} when children exist`, async () => {
            const { plans } = await open();
            const parent = await plans.write({ name: "parent", body: "Parent", type });
            const child = await plans.write({ name: "child", body: "Child", parentId: parent.id });
            const other = type === "epic" ? "sequence" : "epic";
            await expect(plans.write({ id: parent.id, type: other })).rejects.toThrow("children");
            expect(await plans.getById(parent.id)).toEqual(parent);
            expect(await plans.getById(child.id)).toEqual(child);

            await plans.write({ id: child.id, parentId: null });
            await expect(plans.write({ id: parent.id, type: other })).rejects.toThrow("Convert the Plan to a change");
            expect((await plans.write({ id: parent.id, type: "change" })).type).toBe("change");
            expect((await plans.write({ id: parent.id, type: other })).type).toBe(other);
        });
    }

    test(backend + " guards bulk archive status and retains a conflicting archived name", async () => {
        const { plans } = await open();
        const plan = await plans.write({ name: "tasks", body: "first" });
        await plans.approve(plan.id, approvalHash(plan.body));
        await expect(plans.archive(plan.id, plan)).rejects.toThrow("Plan changed");
        const observed = await plans.get(plan.id);
        const edited = await plans.write({
            id: plan.id,
            expectedHash: planBodyHash((await plans.get(plan.id)).body),
            body: "first\n",
        });
        expect(edited.state.status).toBe(observed.state.status);
        await expect(plans.archive(plan.id, observed)).rejects.toThrow("Plan changed");
        expect((await plans.get(plan.id)).archived).toBe(false);
        await plans.rename(plan.id, "renamed");
        await expect(plans.archive(plan.id, edited)).rejects.toThrow("Plan changed");
        await plans.rename(plan.id, plan.name);
        expect((await plans.get(plan.id)).archived).toBe(false);
        await plans.archive(plan.id, await plans.get(plan.id));
        const other = await plans.write({ name: plan.name, body: "other" });
        await expect(plans.restore(plan.id)).rejects.toThrow("already uses");
        expect((await plans.get(plan.id)).archived).toBe(true);
        expect((await plans.get(other.id)).body).toBe("other");
        await plans.rename(other.id, "different");
        expect((await plans.restore(plan.id)).name).toBe(plan.name);
    });
    test(backend + " prunes an archived prerequisite and dependent in a single confirmed batch", async () => {
        const { plans } = await open();
        const a = await plans.write({ name: "A", body: "text" });
        const b = await plans.write({ name: "B", body: "text", dependencies: [a.id] });
        await plans.archive(a.id);
        await plans.archive(b.id);
        const expected = await plans.previewPrune(0);
        expect((await plans.prune(0, { expected })).sort()).toEqual([a.id, b.id].sort());
        expect(await plans.list(true)).toEqual([]);
    });
    test(backend + " pruning leaves active Plans and their prerequisites intact", async () => {
        const { plans } = await open();
        const a = await plans.write({ name: "A", body: "text" });
        const b = await plans.write({ name: "B", body: "text", dependencies: [a.id] });
        await plans.archive(a.id);
        expect(await plans.prune(0)).toEqual([]);
        expect((await plans.get(b.id)).dependencies).toEqual([a.id]);
        expect((await plans.get(a.id)).archived).toBe(true);
        await plans.write({ id: b.id, dependencies: [] });
        expect(await plans.prune(0)).toEqual([a.id]);
    });

    test(backend + " previews indirect dependents and honors both cascade choices", async () => {
        const { plans, reopen } = await open();
        const a = await plans.write({ name: "A", body: "A" });
        const prerequisite = await plans.write({ name: "prerequisite", body: "Prerequisite" });
        const unrelated = await plans.write({ name: "unrelated", body: "Unrelated" });
        const b = await plans.write({ name: "B", body: "B", dependencies: [a.id, prerequisite.id] });
        const c = await plans.write({ name: "C", body: "C", dependencies: [b.id] });
        const d = await plans.write({ name: "D", body: "D", dependencies: [c.id] });
        const preview = await plans.previewDelete(a.id);
        expect(preview.removed.map(({ name }) => name).sort()).toEqual(["A", "B", "C", "D"]);
        expect(preview.dependents.map(({ name }) => name).sort()).toEqual(["B", "C", "D"]);
        await expect(plans.delete(a.id)).rejects.toThrow("cascade");
        const canceled = reopen().plans;
        expect(await canceled.list()).toHaveLength(6);
        expect((await canceled.get(b.id)).dependencies).toEqual([a.id, prerequisite.id]);
        expect((await canceled.get(c.id)).dependencies).toEqual([b.id]);
        expect((await canceled.get(d.id)).dependencies).toEqual([c.id]);
        await plans.delete(a.id, { cascade: false });
        await expect(reopen().plans.get(a.id)).rejects.toThrow();
        expect((await plans.get(b.id)).dependencies).toEqual([prerequisite.id]);
        expect((await plans.get(c.id)).dependencies).toEqual([b.id]);
        await plans.delete(b.id, { cascade: true });
        expect((await reopen().plans.list()).map(({ id }) => id).sort()).toEqual(
            [prerequisite.id, unrelated.id].sort(),
        );
    });
}

test("external edits and unpublished work survive stale saves and canceled deletion", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const a = await plans.write({ name: "plan", body: "first" });
    await plans.approve(a.id, approvalHash(a.body));
    const path = join(project.path, "plans", a.name, "body.md");
    const writer = await plans.lock(a.id, "browser review");
    await plans.saveReview({
        documents: [{ writer, expectedRevision: planRevision(await plans.checkWriter(writer)), body: "review draft" }],
    });
    await plans.unlock(writer);
    expect((await plans.review(a.id)).previousBody).toBe("first");
    await writeFile(path, "outside");
    expect(await plans.review(a.id)).toMatchObject({
        plan: { body: "outside" },
        hash: approvalHash("outside"),
        changed: true,
        previousBody: undefined,
    });
    await expect(plans.write({ id: a.id, body: "bad", expectedHash: planBodyHash("review draft") })).rejects.toThrow();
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

const projectsModule = new URL("../projects/index.ts", import.meta.url).href;
const storeModule = new URL("./index.ts", import.meta.url).href;

async function startClient(source: string, args: string[]) {
    const ready = Promise.withResolvers<void>();
    const child = Bun.spawn([execPath, "--eval", source, "--", ...args], {
        stdin: "pipe",
        stderr: "inherit",
        ipc(message) {
            if (message === "ready") ready.resolve();
        },
    });
    await Promise.race([
        ready.promise,
        child.exited.then((code) => {
            throw new Error(`Plan Store client exited before it was ready (${code}).`);
        }),
    ]);
    return child;
}

function startWriter(root: string, id: string) {
    const source = `
        import { projects } from ${JSON.stringify(projectsModule)};
        import { openPlanStore, planBodyHash } from ${JSON.stringify(storeModule)};
        const [, root, id] = Bun.argv;
        const { plans } = openPlanStore(await projects.open(root));
        const writer = await plans.lock(id, "child process");
        await plans.write({ id, body: "saved by child", expectedHash: planBodyHash((await plans.get(id)).body) }, writer);
        process.send("ready");
        await Bun.stdin.text();
        await plans.write({ id, body: "late save", expectedHash: planBodyHash("saved by child") }, writer).then(
            () => { throw new Error("The previous writer saved after takeover."); },
            (error) => { if (error.message !== "Plan lock lost") throw error; },
        );
    `;
    return startClient(source, [root, id]);
}

test("filesystem reads legacy settings and moves a stable Plan ID to and from a parent's folder", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const epic = await plans.write({ name: "epic", body: "Parent", type: "epic" });
    const draft = await plans.write({ name: "feature", body: "Scope", settings: { order: 3 } });
    const top = join(project.path, "plans", draft.name);
    const child = join(project.path, "plans", epic.name, "children", draft.name);
    const metadata = `${draft.id}.json`;
    const legacy = (await readFile(join(top, metadata), "utf8"))
        .replace('"settings":', '"initialSettings":')
        .replace(/\s*"findingDecisions": \[\],/, "");
    await writeFile(join(top, metadata), legacy);
    const loaded = await plans.getById(draft.id);
    expect(loaded.settings).toEqual({ order: 3 });
    expect(loaded.state.findingDecisions).toEqual([]);
    const legacyRevision = planRevision(JSON.parse(JSON.stringify(draft).replace('"findingDecisions":[],', "")));
    expect(planRevision(loaded)).toBe(legacyRevision);
    expect(await readFile(join(top, metadata), "utf8")).toBe(legacy);
    await plans.write({ id: draft.id, parentId: epic.id, settings: { summary: "Moved" } });
    const saved = await readFile(join(child, metadata), "utf8");
    expect(JSON.parse(saved).settings).toEqual({ order: 3, summary: "Moved" });
    expect(saved).not.toContain('"initialSettings"');
    await expect(access(top)).rejects.toThrow();
    await plans.write({ id: draft.id, parentId: null });
    await expect(access(child)).rejects.toThrow();
    expect(await readFile(join(top, "body.md"), "utf8")).toBe(draft.body);
});

test("filesystem excludes concurrent operations for the same lock across processes", async () => {
    const project = await fixture();
    const module = new URL("./filesystem.ts", import.meta.url).href;
    const child = await startClient(
        `
        import { filesystemStorage } from ${JSON.stringify(module)};
        const [, path, id] = Bun.argv;
        await filesystemStorage({ path, id }).runExclusive("plan-one", async () => {
            process.send("ready");
            await Bun.stdin.text();
        });
    `,
        [project.path, project.id],
    );
    const storage = filesystemStorage(project);
    const sameKey = storage.runExclusive("plan-one", () => Promise.resolve("entered"));
    try {
        await storage.runExclusive("plan-two", () => Promise.resolve());
        expect(await Promise.race([sameKey, Bun.sleep(100).then(() => "waiting")])).toBe("waiting");
    } finally {
        child.stdin.end();
        expect(await child.exited).toBe(0);
        expect(await sameKey).toBe("entered");
    }
}, 15_000);

test("filesystem keeps takeover and crash recovery consistent across processes", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "shared", body: "draft" });
    const other = await plans.write({ name: "independent", body: "draft" });
    const child = await startWriter(project.root, plan.id);
    try {
        await expect(plans.lock(plan.id, "parent process")).rejects.toMatchObject({ owner: "child process" });
        expect((await plans.get(plan.id)).body).toBe("saved by child");
        await plans.write({
            id: other.id,
            expectedHash: planBodyHash((await plans.get(other.id)).body),
            body: "independent edit",
        });
        const takeover = await plans.lock(plan.id, "parent process", () => Promise.resolve(true));
        await plans.write(
            { id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body: "saved after takeover" },
            takeover,
        );
        child.stdin.end();
        expect(await child.exited).toBe(0);
        expect((await plans.get(plan.id)).body).toBe("saved after takeover");
        await plans.unlock(takeover);
    } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
    }

    const crashed = await startWriter(project.root, plan.id);
    crashed.kill("SIGKILL");
    expect(await crashed.exited).not.toBe(0);
    const recovered = openPlanStore(await projects.open(project.root)).plans;
    expect((await recovered.get(plan.id)).body).toBe("saved by child");
    await expect(recovered.lock(plan.id, "recovery")).rejects.toBeInstanceOf(PlanInUse);
    const writer = await recovered.lock(plan.id, "recovery", () => Promise.resolve(true));
    await recovered.write(
        { id: plan.id, body: "resumed after crash", expectedHash: planBodyHash("saved by child") },
        writer,
    );
    await recovered.unlock(writer);
    expect((await plans.get(plan.id)).body).toBe("resumed after crash");
}, 15_000);

interface MovedProjectSnapshot {
    project: Project;
    draft: Plan;
    bytes: number[];
    running: Plan;
    pending: Plan;
    record: WorkRecord;
    registration: Registration | undefined;
    entries: Entry[];
    created?: Plan;
}

for (const marker of [false, true]) {
    test(`filesystem reopens a copied Project ${marker ? "with" : "without"} its checkout marker`, async () => {
        const root = await mkdtemp(join(await realpath(tmpdir()), "store-move-"));
        const source = join(root, "source-checkout");
        const destination = join(root, "destination-checkout");
        const destinationHome = join(root, "destination-home");
        const remote = "https://host.example/team/project.git";
        const git = (folder: string, ...args: string[]) =>
            execFileSync("git", ["-C", folder, ...args], { stdio: "pipe" });
        await mkdir(source);
        git(source, "init");
        git(
            source,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
        );
        git(source, "remote", "add", "origin", remote);
        const project = await projects.open(source);
        try {
            const { plans, workRecords } = openPlanStore(project);
            const draft = await plans.write({ name: "draft", body: "draft content" });
            const digest = await plans.attach(draft.id, new Uint8Array([0, 254, 255]));
            const start = async (name: string) => {
                const plan = await plans.write({ name, body: name });
                await plans.approve(plan.id, approvalHash(plan.body));
                const writer = await plans.lock(plan.id, "source process");
                return { plan: await plans.start(writer), writer };
            };
            const running = await start("running");
            await plans.unlock(running.writer);
            const pending = await start("awaiting-publication");
            await plans.advance(pending.writer, { type: "set_status", status: "implemented" });
            await plans.advance(pending.writer, { type: "set_status", status: "reviewed" });
            await plans.advance(pending.writer, { type: "validation", outcome: { status: "passed" } });
            await plans.unlock(pending.writer);
            const record = await workRecords.write({
                name: "results",
                body: "earlier work",
                planIds: [running.plan.id],
            });
            const registry = openRegistry(project);
            const worktree = "worktrees/running";
            await mkdir(join(project.path, worktree), { recursive: true });
            await writeFile(join(project.path, worktree, "saved.txt"), "unpublished work");
            await registry.setWorktree(running.plan.id, worktree);
            await registry.linkSession(running.plan.id, "session-one");

            git(root, "clone", source, destination);
            git(destination, "remote", "set-url", "origin", remote);
            const identity = join(destination, ".wld", "project.json");
            if (marker) {
                await mkdir(join(destination, ".wld"));
                await copyFile(join(source, ".wld", "project.json"), identity);
            }
            const destinationProjects = join(destinationHome, ".wld", "projects");
            const destinationStore = join(destinationProjects, project.id);
            await mkdir(destinationProjects, { recursive: true });
            await cp(project.path, destinationStore, { recursive: true });
            await rm(project.path, { recursive: true });
            await rm(source, { recursive: true });

            const program = `
                import { projects, openRegistry } from ${JSON.stringify(projectsModule)};
                import { openPlanStore, planBodyHash } from ${JSON.stringify(storeModule)};
                const [, folder, draftId, runningId, pendingId, recordId, action] = Bun.argv;
                const project = await projects.open(folder);
                const { plans, workRecords } = openPlanStore(project);
                const snapshot = {
                    project,
                    draft: await plans.get(draftId),
                    bytes: Array.from(await plans.attachment(draftId,${JSON.stringify(digest)})),
                    running: await plans.get(runningId),
                    pending: await plans.get(pendingId),
                    record: await workRecords.get(recordId),
                    registration: await openRegistry(project).get(runningId),
                    entries: await plans.list(),
                };
                if (action === "edit") {
                    await plans.write({ id: draftId, body: "edited after move", expectedHash: planBodyHash(snapshot.draft.body) });
                    snapshot.created = await plans.write({ name: "new-plan", body: "new after move" });
                }
                console.log(JSON.stringify(snapshot));
            `;
            const onDestination = (action: "edit" | "reopen"): MovedProjectSnapshot => {
                const child = Bun.spawnSync({
                    cmd: [
                        execPath,
                        "--eval",
                        program,
                        "--",
                        destination,
                        draft.id,
                        running.plan.id,
                        pending.plan.id,
                        record.id,
                        action,
                    ],
                    env: { ...env, HOME: destinationHome, USERPROFILE: destinationHome },
                    stderr: "inherit",
                });
                expect(child.exitCode).toBe(0);
                return JSON.parse(child.stdout.toString());
            };

            const moved = onDestination("edit");
            expect(moved.project).toEqual({ ...project, root: destination, path: destinationStore });
            expect(JSON.parse(await readFile(identity, "utf8"))).toMatchObject({ id: project.id });
            expect(moved.entries.map(({ id }) => id).sort()).toEqual(
                [draft.id, running.plan.id, pending.plan.id].sort(),
            );
            expect(moved.bytes).toEqual([0, 254, 255]);
            expect(moved.draft).toMatchObject({ id: draft.id, body: draft.body });
            expect(moved.running.state).toEqual(running.plan.state);
            expect(moved.pending.state).toMatchObject({
                status: "reviewed",
                validation: { status: "passed" },
                publication: { status: "pending" },
            });
            expect(moved.record).toMatchObject({ id: record.id, body: record.body, planIds: [running.plan.id] });
            expect(moved.registration).toEqual({ worktree, sessions: ["session-one"] });
            expect(await readFile(join(destinationStore, worktree, "saved.txt"), "utf8")).toBe("unpublished work");

            const reopened = onDestination("reopen");
            expect(reopened.draft).toMatchObject({ id: draft.id, body: "edited after move" });
            expect(moved.created?.body).toBe("new after move");
            expect(reopened.entries).toContainEqual(
                expect.objectContaining({ id: moved.created?.id, name: "new-plan" }),
            );
        } finally {
            await rm(project.path, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        }
    }, 15_000);
}

test("prototypes seal immutable revisions, deduplicate identical submissions, enforce access/integrity, and retain across rename/archive/restore", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "parent-epic", body: "Parent Epic", type: "epic" });
    const child = await plans.write({ name: "child-plan", body: "Child Plan", parentId: parent.id });
    const unrelated = await plans.write({ name: "other-plan", body: "Other Plan" });

    const first = await plans.submitPrototype(parent.id, {
        prototypeId: "checkout-flow",
        title: "Checkout Flow",
        html: "<!doctype html><html><body><h1>v1</h1></body></html>",
        screens: [{ id: "cart", label: "Cart" }],
        states: [{ id: "ready", label: "Ready" }],
        initHook: "setPrototypeContext",
    });
    expect(first.deduplicated).toBe(false);
    expect(first.ref).toEqual({ planId: parent.id, prototypeId: "checkout-flow", revisionId: "rev-1" });

    const duplicate = await plans.submitPrototype(parent.id, {
        prototypeId: "checkout-flow",
        title: "Checkout Flow",
        html: "<!doctype html><html><body><h1>v1</h1></body></html>",
        screens: [{ id: "cart", label: "Cart" }],
        states: [{ id: "ready", label: "Ready" }],
        initHook: "setPrototypeContext",
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.ref).toEqual(first.ref);

    const second = await plans.submitPrototype(parent.id, {
        prototypeId: "checkout-flow",
        title: "Checkout Flow",
        html: "<!doctype html><html><body><h1>v2</h1></body></html>",
        screens: [{ id: "cart", label: "Cart" }],
        states: [{ id: "error", label: "Error" }],
    });
    expect(second.deduplicated).toBe(false);
    expect(second.ref.revisionId).toBe("rev-2");

    await expect(
        plans.submitPrototype(
            parent.id,
            {
                prototypeId: "checkout-flow",
                title: "Checkout Flow",
                html: "<!doctype html><html><body><h1>v3</h1></body></html>",
                screens: [],
                states: [],
            },
            undefined,
            "stale-revision",
        ),
    ).rejects.toThrow("Plan changed. Refresh the Plan before continuing.");

    const readFromParent = await plans.readPrototype(second.ref, { requestingPlanId: parent.id });
    expect(readFromParent.html).toContain("<h1>v2</h1>");
    const readFromChild = await plans.readPrototype(second.ref, { requestingPlanId: child.id });
    expect(readFromChild.html).toContain("<h1>v2</h1>");
    await expect(plans.readPrototype(second.ref, { requestingPlanId: unrelated.id })).rejects.toThrow(
        "Cross-Plan prototype access denied",
    );

    const renamed = await plans.rename(parent.id, "renamed-epic");
    await plans.archive(renamed.id);
    const restored = await plans.restore(renamed.id);
    const listedAfterRestore = await plans.listPrototypes(restored.id);
    expect(listedAfterRestore).toHaveLength(1);
    expect(listedAfterRestore[0].revisions.map((r) => r.revisionId)).toEqual(["rev-1", "rev-2"]);

    await plans.retirePrototype(restored.id, "checkout-flow");
    expect(await plans.listPrototypes(restored.id)).toHaveLength(0);
    const withRetired = await plans.listPrototypes(restored.id, { includeRetired: true });
    expect(withRetired).toHaveLength(1);
    expect(withRetired[0].retiredAt).toBeTruthy();

    await writeFile(
        join(project.path, "plans", restored.name, "prototypes", "checkout-flow", "rev-2.html"),
        "tampered",
        "utf8",
    );
    await expect(plans.readPrototype(second.ref)).rejects.toThrow("failed integrity check");

    await plans.delete(restored.id);
    await expect(plans.listPrototypes(restored.id)).rejects.toThrow();
});

test("R2-7: saving a child deviation cannot record Epic finding decisions", async () => {
    const { plans } = openPlanStore(await fixture());
    const epic = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
    const child = await plans.write({ name: "child", parentId: epic.id, body: "Support CSV." });
    const writer = await plans.lock(child.id, "Engineer");
    try {
        const approved = await plans.approve(child.id, approvalHash(child.body), writer);
        const replacement = {
            type: "decide_findings" as const,
            decisions: [
                {
                    findingId: "R1-1",
                    title: "Missing report",
                    decision: "deferred" as const,
                    reason: "Wait for reporting redesign.",
                    decidedAt: "2026-12-20T00:00:00Z",
                },
            ],
            supersededRequirement: "Support CSV.",
            replacementRequirement: "Support JSON.",
        };
        await plans.saveConfirmedDeviation(
            writer,
            planRevision(approved),
            "Support JSON.",
            "Switch formats.",
            replacement,
        );
        const saved = await plans.getById(child.id);
        expect(saved.body).toBe("Support JSON.");
        expect(saved.state.findingDecisions).toEqual([]);
        expect(saved.state.approvedHash).toBe(approvalHash(saved.body));
        expect(saved.state.deviations).toEqual([
            {
                previousHash: approvalHash(child.body),
                acceptedHash: approvalHash("Support JSON."),
                reason: "Switch formats.",
                supersededRequirement: "Support CSV.",
                replacementRequirement: "Support JSON.",
            },
        ]);
    } finally {
        await plans.unlock(writer);
    }
});

test("R1-1: only the revision-checked Epic writer can save finding decisions", async () => {
    const project = await fixture();
    const { plans } = openPlanStore(project);
    const epic = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
    const child = await plans.write({ name: "child", body: "# Child", parentId: epic.id });
    const childWriter = await plans.lock(child.id, "Planner");
    const writer = await plans.lock(epic.id, "Owner");
    const approved = await plans.approve(epic.id, approvalHash(epic.body), writer);
    const checkpoint = await plans.saveValidationCheckpoint(writer, '{"round":1}', planRevision(approved));
    const decisions = [
        {
            findingId: "R1-1",
            title: "Missing report",
            decision: "deferred" as const,
            reason: "Move to the next release.",
            decidedAt: "2026-12-20T00:00:00Z",
        },
    ];

    const event = { type: "decide_findings", decisions };
    await expect(Reflect.apply(plans.advance, undefined, [childWriter, event])).rejects.toThrow(/saveFindingDecisions/);
    await expect(Reflect.apply(plans.advance, undefined, [writer, event])).rejects.toThrow(/saveFindingDecisions/);
    await expect(Reflect.apply(plans.saveFindingDecisions, undefined, [writer, undefined, decisions])).rejects.toThrow(
        /Plan changed/,
    );
    expect((await plans.getById(child.id)).state.findingDecisions).toEqual([]);
    await expect(plans.saveFindingDecisions(childWriter, planRevision(child), decisions)).rejects.toThrow(
        /only an Epic/i,
    );
    await expect(
        plans.saveFindingDecisions({ ...childWriter, id: epic.id }, planRevision(checkpoint), decisions),
    ).rejects.toThrow(/lock lost/);
    await expect(plans.saveFindingDecisions(writer, planRevision(approved), decisions)).rejects.toThrow(/Plan changed/);
    await plans.saveFindingDecisions(writer, planRevision(checkpoint), decisions);
    const reopened = await openPlanStore(project).plans.getById(epic.id);
    expect(reopened).toEqual({ ...checkpoint, state: { ...checkpoint.state, findingDecisions: decisions } });
    await expect(plans.saveFindingDecisions(writer, planRevision(checkpoint), decisions)).rejects.toThrow(
        /Plan changed/,
    );
    const held = await plans.advance(writer, { type: "set_status", status: "on_hold" });
    const reset = await plans.advance(writer, { type: "reset_to_draft" }, planRevision(held));
    expect(reset.validationCheckpoint).toBeUndefined();
    expect((await plans.getById(epic.id)).state.findingDecisions).toEqual(decisions);
    await plans.unlock(writer);
    await plans.unlock(childWriter);
});

test("only standalone changes inherit the planning checkout target", async () => {
    const root = await mkdtemp(join(tmpdir(), "plan-store-checkout-target-"));
    try {
        const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
        git("init", "-q", "-b", "main");
        git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "Base");
        git("switch", "-c", "feature");
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const checkout = () =>
            projectGit.createPlanningCheckout(project, {
                sessionId: "planner",
                targetBranch: "feature",
                startCommit: git("rev-parse", "HEAD"),
            });
        const epic = await plans.write(
            { name: "epic", type: "epic", body: "# Epic" },
            undefined,
            (await checkout()).path,
        );
        const child = await plans.write(
            { name: "child", parentId: epic.id, body: "# Child" },
            undefined,
            (await checkout()).path,
        );
        const change = await plans.write({ name: "change", body: "# Change" }, undefined, (await checkout()).path);
        expect(epic.settings.targetBranch).toBeUndefined();
        expect(child.settings.targetBranch).toBeUndefined();
        expect(change.settings.targetBranch).toBe("feature");
    } finally {
        await rm(root, { recursive: true });
    }
});
