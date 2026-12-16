import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { workflowMetrics, type WorkflowMetricV2Input } from "@runwield/workflow/metrics";
import { UsageReporter } from "@runwield/workflow/usage-reporting";
import { coverage, hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";

async function observations(root: string) {
    await workflowMetrics.recording.drain();
    const data = await readFile(workflowMetrics.projects.journalPath(root), "utf8").catch(
        (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return "";
            throw error;
        },
    );
    return data
        .split("\n")
        .filter(Boolean)
        .map((line): WorkflowMetricV2Input => JSON.parse(line));
}

for (const clear of [false, true]) {
    test(`a restart at Recorder does not ${clear ? "restore cleared" : "backfill disabled"} publication measurement`, async (t) => {
        const { root, store, planId, attemptId, processTurn, dispose } = await hostFixture({
            command: "true",
            codeReview: "none",
            recordMetrics: true,
        });
        t.after(dispose);
        const review = hostRequest(await processTurn(), "reviewer");
        assert.equal((await store.plans.get(planId)).state.publication.status, "pending");
        assert.equal((await observations(root)).filter(({ event }) => event === "publication_confirmed").length, 0);
        if (!clear) await setCustomSetting("workflowMetrics", false, "project", root);
        const recorder = hostRequest(
            await processTurn({
                kind: "reviewer",
                identity: review.identity,
                coverage: coverage(review),
                outcome: { approved: true },
            }),
            "recorder",
        );
        const measurement = (await observations(root)).filter(({ event }) => event === "publication_confirmed");
        assert.equal(measurement.length, clear ? 1 : 0);
        if (clear) {
            assert.equal(measurement[0].planId, planId);
            assert.equal(measurement[0].attemptId, attemptId);
            assert.ok((await new UsageReporter().clear([root]))[0].persisted);
        } else {
            await setCustomSetting("workflowMetrics", true, "project", root);
        }
        const finished = await processTurn({
            kind: "recorder",
            identity: recorder.identity,
            sections: JSON.stringify({ title: "Delivered", summary: "Saved." }),
        });
        assert.equal(finished.kind, "verified", JSON.stringify(finished));
        assert.equal((await store.workRecords.list()).length, 1);
        assert.equal((await observations(root)).filter(({ event }) => event === "publication_confirmed").length, 0);
    });
}
