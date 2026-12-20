import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { workflowMetrics, type WorkflowMetricV2Input } from "@runwield/workflow/metrics";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { git } from "../../git-test-fixture.ts";
import { complete, coverage, hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";

test("fresh host processes resume checks, review, delivery and recording for one saved attempt", async (t) => {
    const fixture = await hostFixture({ recordMetrics: true });
    t.after(() => fixture.dispose());
    const { root, cwd, planId, store, processTurn } = fixture;
    const originalTarget = await git(root, ["rev-parse", "main"]);

    const repair = hostRequest(await processTurn(), "repair");
    assert.equal((await store.plans.get(planId)).state.validation.status, "failed");
    assert.equal(await readFile(join(cwd, "ci-count"), "utf8"), "ci\n");
    await writeFile(join(cwd, "marker"), "repaired\n");
    assert.deepEqual(hostRequest(await processTurn(), "repair"), repair);
    assert.equal(await readFile(join(cwd, "ci-count"), "utf8"), "ci\n");
    const stale = await processTurn({
        kind: "task_completed",
        identity: { ...repair.identity, repairGeneration: "old-generation" },
        report: "Not the saved repair.",
    });
    assert.equal(stale.kind, "failed");
    const reviewer = hostRequest(await processTurn(complete(repair)), "reviewer");
    assert.match(reviewer.fullDiff, /value = 1/);
    assert.equal(await readFile(join(cwd, "ci-count"), "utf8"), "ci\nci\n");
    assert.deepEqual(hostRequest(await processTurn(complete(repair)), "reviewer"), reviewer);
    assert.equal(await readFile(join(cwd, "ci-count"), "utf8"), "ci\nci\n");
    const verdict: ValidationHostResume = {
        kind: "reviewer",
        identity: reviewer.identity,
        coverage: coverage(reviewer),
        outcome: { approved: true },
    };
    const decision = hostRequest(await processTurn(verdict), "decision");
    assert.equal(await git(root, ["rev-parse", "main"]), originalTarget);
    assert.equal((await store.plans.get(planId)).state.publication.status, "pending");
    const answer: ValidationHostResume = {
        kind: "decision",
        identity: decision.identity,
        answer: { outcome: "approved" },
    };
    const recorder = hostRequest(await processTurn(answer), "recorder");
    assert.match(recorder.prompt, /Published commit/);
    const delivery = await store.plans.get(planId);
    assert.equal(delivery.state.publication.status, "published");
    assert.equal(await git(root, ["rev-parse", "main"]), originalTarget);
    assert.match(await git(root, ["show", "plan/host:implementation.ts"]), /value = 1/);
    assert.deepEqual(hostRequest(await processTurn(answer), "recorder"), recorder);

    const accepted: ValidationHostResume = {
        kind: "recorder",
        identity: recorder.identity,
        sections: JSON.stringify({ title: "Host delivery", summary: "Delivered value one." }),
    };
    assert.equal((await processTurn(accepted)).kind, "verified");
    assert.equal((await processTurn()).kind, "verified");
    assert.equal((await store.plans.get(planId)).state.executionId, fixture.attemptId);
    const records = await store.workRecords.list();
    assert.equal(records.length, 1);
    assert.deepEqual((await store.workRecords.get(records[0]!.id)).planIds, [planId]);

    const workflow = await openCheckoutWorkflow({ cwd: root, planId, planName: fixture.planName });
    const progress = await workflow.readProgress({ confirmDelivery: true });
    assert.equal(progress?.status, "verified");

    await workflowMetrics.recording.drain();
    const observations: WorkflowMetricV2Input[] = (await readFile(workflowMetrics.projects.journalPath(root), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const owned = observations.filter((entry) => entry.attemptId === fixture.attemptId);
    assert.deepEqual(
        owned.filter(({ event }) => event === "validation_attempt").map(({ outcome }) => outcome),
        ["failed", "succeeded"],
    );
    const rounds = owned.filter(({ event }) => event === "repair_round" || event === "repair_round_finished");
    assert.deepEqual(
        rounds.map(({ outcome }) => outcome),
        ["ongoing", "succeeded"],
    );
    assert.equal(rounds[0]?.roundId, rounds[1]?.roundId);
    assert.equal(owned.filter(({ event }) => event === "publication_confirmed").length, 1);
    assert.equal(owned.filter(({ event }) => event === "implementation_finished").length, 1);
    assert.ok(owned.every((entry) => entry.planId === planId));
    assert.ok(owned.every((entry) => !("details" in entry)));
});

test("closing human review preserves the exact checked implementation for a later review", async (t) => {
    const fixture = await hostFixture({ nonGit: true, command: "true" });
    t.after(() => fixture.dispose());
    const { turn, store, planId } = fixture;
    const reviewer = hostRequest(await turn(), "reviewer");
    const decision = hostRequest(
        await turn({ kind: "reviewer", identity: reviewer.identity, outcome: { approved: true }, coverage: [] }),
        "decision",
    );
    assert.equal(
        (await turn({ kind: "decision", identity: decision.identity, answer: { outcome: "canceled" } })).kind,
        "paused",
    );
    assert.equal((await store.plans.get(planId)).state.publication.status, "pending");
    const reopened = hostRequest(await turn(), "decision");
    assert.notDeepEqual(reopened.identity, decision.identity);
    assert.equal(
        (await turn({ kind: "decision", identity: decision.identity, answer: { outcome: "approved" } })).kind,
        "failed",
    );
    assert.equal((await store.workRecords.list()).length, 0);
    assert.equal((await store.plans.get(planId)).state.publication.status, "pending");
});
