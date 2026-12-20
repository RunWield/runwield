import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { createWorkRecordReadTool } from "./work-record-read.ts";
import { createWorkRecordSearchTool } from "./work-record-search.ts";

test("native Work Record tools apply access mode to the same records the store exposes", async () => {
    const cwd = await mkdtemp(join(getHomeDir(), "native-work-records-"));
    try {
        const { workRecords } = openPlanStore(await projects.open(cwd));
        await workRecords.write({ name: "unrelated", body: "Another subject" });
        const earlier = await workRecords.write({ name: "before", body: "Recorded behavior before the change." });
        const current = await workRecords.write({
            name: "after",
            body: "Recorded behavior after the change.",
            proposals: [{ recordId: earlier.id, reason: "New behavior replaced the original" }],
        });
        await workRecords.decide(current.id, earlier.id, "confirm");
        const ctx = {} as ExtensionToolContext;
        const search = (accessMode: "current" | "all") =>
            createWorkRecordSearchTool({ cwd, accessMode }).execute(
                "search",
                { query: "Recorded behavior" },
                undefined,
                undefined,
                ctx,
            );
        const read = (recordId: string, accessMode: "current" | "all") =>
            createWorkRecordReadTool({ cwd, accessMode }).execute("read", { recordId }, undefined, undefined, ctx);

        assert.deepEqual(
            (await search("current")).details.records.map(({ id }) => id),
            [current.id],
        );
        assert.deepEqual(
            new Set((await search("all")).details.records.map(({ id }) => id)),
            new Set([current.id, earlier.id]),
        );
        assert.equal((await read(current.id, "current")).details.record?.id, current.id);
        assert.equal((await read(earlier.id, "current")).details.record, null);
        assert.equal((await read(earlier.id.toUpperCase(), "all")).details.record?.supersededBy, current.id);
        await workRecords.archive(current.id);
        assert.deepEqual((await search("current")).details.records, []);
        assert.equal((await read(current.id, "all")).details.record?.archived, true);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});
