import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { createWorkRecordReadTool } from "@runwield/session-runtime/host/native-tools/work-record-read";

test("work_record_read returns saved text and admits archived history only in all mode", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "work-record-read-tool-"));
    try {
        const { workRecords } = openPlanStore(await projects.open(cwd));
        const record = await workRecords.write({
            name: "canonical",
            body: "# Canonical outcome\n\nFixture body",
            planIds: ["plan-1"],
        });
        const read = (accessMode: "current" | "all") =>
            createWorkRecordReadTool({ cwd, accessMode }).execute(
                "call",
                { recordId: record.id },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            );
        const result = await read("current");
        assert.deepEqual(result.details?.record, record);
        assert(result.content[0].type === "text");
        assert.match(result.content[0].text, /Fixture body/);
        assert.match(result.content[0].text, /Source Plans: plan-1/);
        await workRecords.archive(record.id);
        const denied = await read("current");
        assert.equal(denied.isError, true);
        assert.equal(denied.details?.record, null);
        const history = await read("all");
        assert.equal(history.details?.record?.archived, true);
        assert(history.content[0].type === "text");
        assert.match(history.content[0].text, /Archived/);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});
