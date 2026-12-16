import assert from "node:assert/strict";
import { test } from "node:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { coverage, hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";

test("a fresh Recorder keeps the verified Plan association and Work Record identity after cleanup and archive", async (t) => {
    const { root, store, planId, processTurn, dispose } = await hostFixture({ command: "true", codeReview: "none" });
    t.after(dispose);
    const review = hostRequest(await processTurn(), "reviewer");
    const recorder = hostRequest(
        await processTurn({
            kind: "reviewer",
            identity: review.identity,
            coverage: coverage(review),
            outcome: { approved: true },
        }),
        "recorder",
    );
    const delivered = await store.plans.get(planId);
    assert.equal(delivered.state.status, "verified");
    assert.equal(delivered.state.publication.status, "published");
    assert.ok(recorder.prompt.includes(delivered.state.publication.commit));
    assert.equal((await store.workRecords.list()).length, 0);

    const submitted = {
        kind: "recorder" as const,
        identity: recorder.identity,
        sections: JSON.stringify({ title: "Verified feature", summary: "Preserved recording prose." }),
    };
    assert.equal((await processTurn(submitted)).kind, "verified");
    assert.equal((await processTurn(submitted)).kind, "verified");
    const [entry] = await store.workRecords.list();
    assert.ok(entry);
    await store.plans.rename(planId, "renamed delivery");
    await store.plans.archive(planId);
    const fresh = openPlanStore(await projects.open(root));
    assert.equal((await fresh.plans.get(planId)).name, "renamed delivery");
    assert.deepEqual((await fresh.plans.get(planId)).state.publication, delivered.state.publication);
    const record = await fresh.workRecords.get(entry.id);
    assert.deepEqual(record.planIds, [planId]);
    assert.match(record.body, /Preserved recording prose/);
    assert.equal((await fresh.workRecords.list()).length, 1);
});
