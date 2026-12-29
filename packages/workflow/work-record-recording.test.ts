import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { openWorkRecordRecording } from "./work-record-recording.ts";

test("Recorder saves user verification against the stable Plan ID and retry reuses the record", async () => {
    const root = await mkdtemp(join(getHomeDir(), "recording-"));
    try {
        const store = openPlanStore(await projects.open(root));
        const plan = await store.plans.write({ name: "before", body: "# Source Plan" });
        const writer = await store.plans.lock(plan.id, "test");
        const at = "2026-12-15T01:02:03Z";
        await store.plans.advance(writer, { type: "user_verify", note: "Checked the project on my laptop.", at });
        await store.plans.unlock(writer);

        let invoked = 0;
        const recording = openWorkRecordRecording(root, {
            store,
            async runRecorder({ prompt, acceptSections }) {
                invoked++;
                assert.match(prompt, /Checked the project on my laptop/);
                assert.match(prompt, /# Source Plan/);
                return {
                    kind: "submitted",
                    sections: await acceptSections({ title: "Delivered work", summary: "Recorded the result." }),
                };
            },
        });

        const reviewed = (await recording.previewBackfill())[0];
        assert.equal(reviewed.id, plan.id);
        await store.plans.rename(plan.id, "after");
        assert.equal((await recording.backfill(reviewed)).status, "skipped");
        assert.equal(invoked, 0);
        const stale = openWorkRecordRecording(root, {
            store,
            async runRecorder({ acceptSections }) {
                await store.plans.rename(plan.id, "during");
                return {
                    kind: "submitted",
                    sections: await acceptSections({ title: "First", summary: "Stale source." }),
                };
            },
        });
        assert.equal((await stale.retry(plan.id)).status, "skipped");
        assert.deepEqual(await store.workRecords.list(), []);
        await store.plans.rename(plan.id, "after");
        const done = await recording.retry("after");
        assert.equal(done.status, "generated");
        if (done.status !== "generated") throw new Error(done.message);
        const record = await store.workRecords.get(done.recordId);
        assert.deepEqual(record.planIds, [plan.id]);
        assert.equal(record.completionMode, "user_verified");
        assert.match(record.body, /User verified on 2026-12-15T01:02:03Z/);
        await store.workRecords.archive(record.id);
        const retry = await recording.retry(plan.id);
        assert.equal(retry.status, "linked");
        assert.equal(invoked, 1);
        assert.deepEqual(await recording.previewBackfill(), []);
        assert.deepEqual((await store.workRecords.get(record.id)).planIds, [plan.id]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("concurrent retries store a single record for a completed Plan", async () => {
    const root = await mkdtemp(join(getHomeDir(), "recording-concurrent-"));
    try {
        const store = openPlanStore(await projects.open(root));
        const plan = await store.plans.write({ name: "concurrent", body: "# Source Plan" });
        let submitted = 0;
        let continueRecording!: () => void;
        const bothStarted = new Promise<void>((resolve) => {
            continueRecording = resolve;
        });
        const recording = openWorkRecordRecording(root, {
            store,
            async runRecorder() {
                if (++submitted === 2) continueRecording();
                await bothStarted;
                return { kind: "submitted", sections: { title: "Delivered work", summary: "The result." } };
            },
        });
        assert.equal((await recording.automatic(plan.id)).status, "skipped");
        assert.equal(submitted, 0);
        const writer = await store.plans.lock(plan.id, "test");
        await store.plans.advance(writer, { type: "user_verify", note: "Confirmed.", at: "2026-12-15T00:00:00Z" });
        await store.plans.unlock(writer);
        const results = await Promise.all([recording.retry(plan.id), recording.retry(plan.id)]);
        assert.ok(results.every(({ status }) => status === "generated" || status === "linked"));
        const [record, ...duplicates] = await store.workRecords.list(true);
        assert.deepEqual(duplicates, []);
        assert.deepEqual(record.planIds, [plan.id]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Recorder uses published completion evidence and skips a Plan awaiting publication", async () => {
    const root = await mkdtemp(join(getHomeDir(), "recording-publication-"));
    try {
        const store = openPlanStore(await projects.open(root));
        const sequence = await store.plans.write({ name: "sequence", type: "sequence", body: "# Sequence" });
        await store.plans.approve(sequence.id, (await store.plans.review(sequence.id)).hash);
        const plan = await store.plans.write({ name: "published", body: "# Source Plan", parentId: sequence.id });
        const writer = await store.plans.lock(plan.id, "test");
        const { hash } = await store.plans.review(plan.id);
        await store.plans.approve(plan.id, hash, writer);
        await store.plans.start(writer);
        await store.plans.advance(writer, { type: "set_status", status: "implemented" });
        await store.plans.advance(writer, { type: "set_status", status: "reviewed" });
        await store.plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        let invoked = false;
        const recording = openWorkRecordRecording(root, {
            store,
            runRecorder() {
                invoked = true;
                return Promise.resolve({
                    kind: "submitted",
                    sections: { title: "Update GET /service", summary: "The result." },
                });
            },
        });
        assert.equal((await recording.automatic(plan.id)).status, "skipped");
        assert.equal(invoked, false);
        const commit = "aacccbbdddeeff0011223344556677889900aabb";
        await store.plans.advance(writer, {
            type: "publication",
            outcome: { status: "published", landingBranch: "main", commit },
        });
        await store.plans.advance(writer, { type: "verify", at: "2026-12-15T00:00:00Z" });
        await store.plans.unlock(writer);
        assert.equal((await recording.automatic(plan.id)).status, "generated");
        const [record] = await store.workRecords.list(true);
        assert.equal(record.completionMode, "verified");
        assert.ok(record.body.includes("# Update GET /service"));
        assert.ok(!record.body.includes(commit));
        assert.equal((await store.plans.get(sequence.id)).state.status, "verified");
        assert.equal((await recording.automatic(sequence.id)).status, "skipped");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("CORE-EPIC-7: Epic record lists findings the owner deferred or declined", async () => {
    const root = await mkdtemp(join(getHomeDir(), "recording-epic-"));
    try {
        const store = openPlanStore(await projects.open(root));
        const { plans } = store;
        const epic = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
        const child = await plans.write({ name: "export", body: "Support JSON.", parentId: epic.id });
        const childWriter = await plans.lock(child.id, "Plan Engineer");
        const approved = await plans.approve(child.id, approvalHash(child.body), childWriter);
        await plans.saveConfirmedDeviation(
            childWriter,
            planRevision(approved),
            "Support CSV.",
            "Use one export format.",
            {
                supersededRequirement: "Support JSON.",
                replacementRequirement: "Support CSV.",
            },
        );
        await plans.unlock(childWriter);
        const writer = await plans.lock(epic.id, "Owner");
        const decidedAt = "2026-12-15T01:02:03Z";
        await plans.saveFindingDecisions(writer, planRevision(await plans.getById(epic.id)), [
            {
                findingId: "R1-1",
                title: "Slow preview",
                decision: "deferred",
                reason: "Wait for preview redesign.",
                decidedAt,
            },
            {
                findingId: "R1-2",
                title: "Missing export format",
                decision: "wont_fix",
                reason: "CSV is sufficient.",
                decidedAt,
            },
        ]);
        await plans.advance(writer, { type: "user_verify", note: "Checked the Epic.", at: decidedAt });
        await plans.unlock(writer);
        const recording = openWorkRecordRecording(root, {
            store,
            runRecorder() {
                return Promise.resolve({ kind: "submitted", sections: { title: "Exports", summary: "Delivered CSV export." } });
            },
        });
        const result = await recording.retry(epic.id);
        assert.equal(result.status, "generated", result.message);
        const record = await store.workRecords.get(result.recordId);
        assert.match(
            record.body,
            /## Approved Plan changes[\s\S]*- export\n[\s\S]*Support JSON\.[\s\S]*Support CSV\.[\s\S]*## Deferred findings\n\n- R1-1.*Slow preview: Deferred.*Wait for preview redesign\.\n- R1-2.*Missing export format: Won't fix.*CSV is sufficient\./,
        );
        assert.equal(record.body.match(/Use one export format\./g)?.length, 1);
        assert.deepEqual((await plans.getById(epic.id)).state.deviations, []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
