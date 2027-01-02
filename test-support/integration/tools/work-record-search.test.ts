import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { createWorkRecordSearchTool } from "@runwield/session-runtime/host/native-tools/work-record-search";

test("CORE-WR-5: work_record_search finds saved Work Records by body text and filters historical records", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "work-record-search-tool-"));
    try {
        const { workRecords } = openPlanStore(await projects.open(cwd));
        const search = (accessMode: "current" | "all", query: string) =>
            createWorkRecordSearchTool({ cwd, accessMode }).execute(
                "call",
                { query },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            );
        const empty = await search("all", "durable summary");
        assert.deepEqual(empty.details.records, []);
        assert(empty.content[0].type === "text");
        assert.match(empty.content[0].text, /No matching Work Records/);
        const summary = "Full durable summary text.\n\nSecond paragraph with its evidence.";
        const record = await workRecords.write({
            name: "useful",
            body: `# Useful outcome\n\n## Summary\n${summary}\n\n## Notes\nDo not expose this section.`,
        });
        const result = await search("current", "durable summary");
        assert.equal(result.details.records[0].id, record.id);
        assert.equal(result.details.records[0].summary, summary);
        assert(!Object.hasOwn(result.details.records[0], "body"));
        assert(result.content[0].type === "text");
        assert.match(result.content[0].text, /useful/);
        await workRecords.archive(record.id);
        assert.deepEqual((await search("current", "durable summary")).details.records, []);
        assert.equal((await search("all", "durable summary")).details.records[0].archived, true);
        assert.equal((await search("all", "   ")).isError, true);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});
