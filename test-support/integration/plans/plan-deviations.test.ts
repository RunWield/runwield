import { test } from "node:test";
import { equal, match, rejects, deepEqual } from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash } from "@runwield/plan-store";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";

test("only accepted changes appear in delivery evidence, in the order the user approved them", async () => {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "approved-changes-")));
    const { plans, workRecords } = openPlanStore(project);
    const draft = await plans.write({ name: "platforms", body: "Support macOS." });
    await plans.approve(draft.id, approvalHash(draft.body));
    const writer = await plans.lock(draft.id, "test");
    await plans.start(writer);
    const bodyPath = join(project.path, "plans", draft.name, "body.md");
    await writeFile(bodyPath, "Support macOS and Windows.");
    const firstHash = approvalHash((await plans.get(draft.id)).body);
    await plans.decideDeviation(draft.id, firstHash, "Add Windows.", writer);
    await writeFile(bodyPath, "Support Windows.");
    const current = await plans.get(draft.id);
    await rejects(plans.decideDeviation(draft.id, firstHash, "stale answer", writer));
    const latest = approvalHash(current.body);
    const accepted = await plans.decideDeviation(draft.id, latest, "Remove macOS.", writer);
    equal(accepted.state.approvedHash, latest);
    deepEqual(accepted.state.findingDecisions, []);
    deepEqual(
        accepted.state.deviations.map(({ supersededRequirement, replacementRequirement }) => [
            supersededRequirement,
            replacementRequirement,
        ]),
        [
            [undefined, undefined],
            [undefined, undefined],
        ],
    );
    deepEqual(
        accepted.state.deviations.map((d) => d.reason),
        ["Add Windows.", "Remove macOS."],
    );
    await plans.advance(writer, { type: "user_verify", at: "2026-12-15T01:02:03Z", note: "Checked on device" });
    await plans.unlock(writer);
    const recording = openWorkRecordRecording(project.root, {
        runRecorder() {
            return Promise.resolve({ kind: "submitted", sections: { title: "Delivered", summary: "Windows support" } });
        },
    });
    const result = await recording.retry(draft.id);
    if (result.status !== "generated") throw Error(result.message);
    const record = await workRecords.get(result.recordId);
    match(record.body, /Add Windows\.[\s\S]*Remove macOS\./);
    equal(record.body.includes("stale answer"), false);
    equal(record.completionMode, "user_verified");
    equal((await workRecords.search("Windows support"))[0].id, record.id);
});
