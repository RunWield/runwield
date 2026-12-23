import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { assertRemoteStorageAbsent, withRemoteWorkflowFixture } from "./testing/remote-runtime-test-fixture.ts";
import {
    ciRuns,
    deliveryStore,
    executeDelivery,
    planDelivery,
    prepareDelivery,
    readWorkflowResult,
    scriptReviewAndRecord,
    snapshotProjectTree,
} from "./testing/remote-runtime-workflows-fixture.ts";

test("remote planning, forwarded browser review and Unix socket approval, isolated execution, semantic repair and Work Record publication leave laptop project unchanged", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        // Only the declared project runtime storage is excluded; all other paths and bytes are protected.
        const before = await snapshotProjectTree(f.projectRoot, [".wld"]);
        const upstream = await prepareDelivery(f);
        await setCustomSetting("generateManualQaChecklist", true, "global", f.projectRoot);
        const client = await f.start();
        await client.read();
        const id = await planDelivery(f, client);
        assertEquals(f.browserRequests.length, 1);
        assertEquals(new URL(f.browserRequests[0]).origin, f.review.origin);
        const store = deliveryStore(f);
        const plan = await store.plans.get("remote-delivery");
        assertEquals(f.store.listSessionPlanAssociations(id)[0]?.planId, plan.id);
        const workflow = await executeDelivery(f, client);
        assert(workflow.executionCwd !== f.remoteProject);
        assert(workflow.executionCwd?.includes(f.resources));
        const model = scriptReviewAndRecord(f, 2);
        await client.send({ kind: "workflow-validate" });
        const validated = await readWorkflowResult(client);
        assertEquals(validated.result?.kind, "verified", JSON.stringify(validated));
        assertEquals(model.reviews(), 3);
        assertEquals(model.repairs(), 2);
        assertEquals(model.recordings(), 1, "The real in-memory Recorder must finish through the laptop model bridge");
        assertEquals(
            model.checklists(),
            1,
            "The real in-memory Manual QA agent must finish through the laptop model bridge",
        );
        assertEquals(await ciRuns(f), 3);
        const final = (await store.plans.get(plan.id)).state;
        assertEquals(final.status, "verified");
        assertEquals(final.validation.status, "passed");
        const { publication } = final;
        assert(publication.status === "published");
        const deliveredBranch = publication.landingBranch;
        assertEquals(await git(upstream, ["show", `${deliveredBranch}:sentinel.txt`]), "remote delivered");
        const records = await store.workRecords.list();
        assertEquals(records.length, 1);
        assertEquals((await store.workRecords.get(records[0].id)).planIds, [plan.id]);
        const segments = f.store.listSessionTranscriptSegments(id);
        assertEquals(
            segments.map((segment) => segment.kind),
            ["planning", "execution", "semantic_repair", "semantic_repair"],
        );
        const saved = (await f.control.list(id))[0].contents || "";
        assert(saved.includes("runwield.manual_qa_checklist"));
        assert(saved.includes("Read the remote delivered sentinel."));
        assertEquals(await readFile(join(f.projectRoot, "sentinel.txt"), "utf8"), "laptop initial\n");
        await client.close();
        assertEquals(
            await snapshotProjectTree(f.projectRoot, [".wld"]),
            before,
            "All laptop project paths and bytes must be unchanged",
        );
        await assertRemoteStorageAbsent(f);
    });
});
