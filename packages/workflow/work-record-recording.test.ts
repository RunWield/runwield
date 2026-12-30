import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { approvalHash, openPlanStore, planRevision, type PlanStore } from "@runwield/plan-store";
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

async function userVerify(plans: PlanStore["plans"], id: string) {
    const writer = await plans.lock(id, "test");
    await plans.advance(writer, { type: "user_verify", note: "Confirmed.", at: "2026-12-15T00:00:00Z" });
    await plans.unlock(writer);
}

test("CORE-WR-1: an Epic child gets no automatic record or backfill", async (t) => {
    const root = await mkdtemp(join(getHomeDir(), "recording-epic-children-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = openPlanStore(await projects.open(root));
    const { plans, workRecords } = store;
    const epic = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
    const ordinary = await plans.write({ name: "ordinary", parentId: epic.id, body: "# Ordinary" });
    const repair = await plans.import({
        name: "repair",
        parentId: epic.id,
        body: "# Integration findings",
        sourceKey: `epic-repair:${epic.id}:head:report`,
    });
    const standalone = await plans.write({ name: "standalone", body: "# Standalone" });
    for (const plan of [ordinary, repair, standalone]) await userVerify(plans, plan.id);

    let recorderTurns = 0;
    const recording = openWorkRecordRecording(root, {
        store,
        runRecorder() {
            recorderTurns++;
            return Promise.resolve({
                kind: "submitted",
                sections: { title: "Delivered work", summary: "The result." },
            });
        },
    });
    for (const child of [ordinary, repair]) {
        const outcome = await recording.automatic(child.id);
        assert.equal(outcome.status, "skipped");
        assert.match(outcome.message, /parent Epic.*record/i);
        assert.equal((await recording.backfill(await plans.get(child.id))).status, "skipped");
    }
    assert.deepEqual(
        (await recording.previewBackfill()).map(({ id }) => id),
        [standalone.id],
    );
    await plans.archive(epic.id);
    assert.equal((await recording.automatic(ordinary.id)).status, "skipped");
    assert.deepEqual(
        (await recording.previewBackfill()).map(({ id }) => id),
        [standalone.id],
    );
    assert.equal(recorderTurns, 0);
    assert.deepEqual(await workRecords.list(true), []);
});

for (const archived of [false, true]) {
    test(`CORE-WR-2: an Epic record receives its ${archived ? "archived" : "active"} children and repair findings`, async (t) => {
        const root = await mkdtemp(join(getHomeDir(), "recording-epic-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const store = openPlanStore(await projects.open(root));
        const { plans, workRecords } = store;
        const epic = await plans.write({ name: "epic", type: "epic", body: "# Combined result" });
        const ordinary = await plans.write({
            name: "alpha",
            parentId: epic.id,
            body: "# Long ordinary Plan",
            settings: { order: 2, summary: "Sign-in uses a saved account." },
        });
        const closed = await plans.write({
            name: "beta",
            parentId: epic.id,
            body: "# Offline sign-in was deferred",
            settings: { order: 1 },
        });
        const blank = await plans.write({
            name: "blank-summary",
            parentId: epic.id,
            body: "# Restore the account picker",
            settings: { order: 3, summary: "   " },
        });
        await userVerify(plans, blank.id);
        const repair = await plans.import({
            name: "integration-repair",
            parentId: epic.id,
            body: "# Repair findings\n\nRestore the session before redirecting.",
            settings: { summary: "Fixed the session handoff." },
            sourceKey: `epic-repair:${epic.id}:head:report`,
        });
        for (const [child, reason] of [
            [ordinary, "Use the account picker."],
            [repair, "Keep the redirect target."],
        ] as const) {
            const writer = await plans.lock(child.id, "test");
            const approved = await plans.approve(child.id, approvalHash(child.body), writer);
            await plans.saveConfirmedDeviation(writer, planRevision(approved), child.body + "\n\n" + reason, reason);
            await plans.unlock(writer);
            await userVerify(plans, child.id);
        }
        const closer = await plans.lock(closed.id, "test");
        await plans.approve(closed.id, approvalHash(closed.body), closer);
        await plans.advance(closer, {
            type: "set_status",
            status: "closed_without_verification",
            reason: "Offline is a separate release.",
        });
        await plans.unlock(closer);
        await userVerify(plans, epic.id);
        if (archived) await plans.archive(epic.id);
        assert.equal((await plans.get(ordinary.id)).archived, archived);

        let prompt = "";
        const recording = openWorkRecordRecording(root, {
            store,
            runRecorder(task) {
                prompt = task.prompt;
                return Promise.resolve({
                    kind: "submitted",
                    sections: {
                        title: "Saved account sign-in",
                        summary: "Sign-in restores the session before redirecting.",
                        futurePlanningNotes: "Restore the session before choosing a redirect.",
                    },
                });
            },
        });
        const result = await recording.automatic(epic.id);
        assert.equal(result.status, "generated", result.message);
        assert.match(prompt, /### beta\n\nStatus: closed_without_verification/);
        assert.match(prompt, /Close reason: Offline is a separate release\./);
        assert.match(prompt, /# Offline sign-in was deferred/);
        assert.match(prompt, /### alpha\n\nStatus: user_verified/);
        assert.equal(prompt.includes("Status: user_verified (archived)"), archived);
        assert.match(prompt, /Saved summary: Sign-in uses a saved account\./);
        assert.doesNotMatch(prompt, /# Long ordinary Plan/);
        assert.match(prompt, /Saved Plan body:\n\n# Restore the account picker/);
        assert.doesNotMatch(prompt, /^Saved summary:[ \t]*$/m);
        assert.match(prompt, /### integration-repair\n\nStatus: user_verified/);
        assert.match(prompt, /Saved summary: Fixed the session handoff\./);
        assert.match(prompt, /Restore the session before redirecting\./);
        assert.match(prompt, /Confirmed deviations:\n- Use the account picker\./);
        assert.match(prompt, /Confirmed deviations:\n- Keep the redirect target\./);
        assert.deepEqual(
            [...prompt.matchAll(/^### (.+)$/gm)].map(([, name]) => name),
            ["beta", "alpha", "blank-summary", "integration-repair"],
        );

        const [record, ...otherRecords] = await workRecords.list(true);
        assert.deepEqual(otherRecords, []);
        assert.deepEqual(record.planIds, [epic.id]);
        assert.deepEqual(record.body.split("## Approved Plan changes\n\n")[1]?.split("\n\n")[0]?.split("\n"), [
            "- alpha: Use the account picker.",
            "- integration-repair: Keep the redirect target.",
        ]);
        assert.match(record.body, /## Future planning notes\n\nRestore the session before choosing a redirect/);
    });
}

test("CORE-WR-3: retry records an Epic child that the user names", async (t) => {
    const root = await mkdtemp(join(getHomeDir(), "recording-epic-child-retry-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = openPlanStore(await projects.open(root));
    const epic = await store.plans.write({ name: "epic", type: "epic", body: "# Epic" });
    const child = await store.plans.write({ name: "child", parentId: epic.id, body: "# Child" });
    await userVerify(store.plans, child.id);
    const recording = openWorkRecordRecording(root, {
        store,
        runRecorder: () =>
            Promise.resolve({ kind: "submitted", sections: { title: "Delivered work", summary: "The result." } }),
    });
    const first = await recording.retry(child.name);
    assert.equal(first.status, "generated", first.message);
    if (first.status !== "generated") throw new Error(first.message);
    const retry = await recording.retry(child.name);
    const automatic = await recording.automatic(child.id);
    assert.equal(retry.status, "linked");
    assert.deepEqual(automatic, retry);
    if (retry.status !== "linked") throw new Error(retry.message);
    assert.equal(retry.recordId, first.recordId);
    assert.deepEqual((await store.workRecords.get(first.recordId)).planIds, [child.id]);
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
                return Promise.resolve({
                    kind: "submitted",
                    sections: { title: "Exports", summary: "Delivered CSV export." },
                });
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
