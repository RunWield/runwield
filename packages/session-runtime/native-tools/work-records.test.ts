import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../../test-support/process-global-lock.ts";
import { createWorkRecordReadTool } from "./work-record-read.ts";
import { createWorkRecordSearchTool } from "./work-record-search.ts";

test("CORE-WR-5: native Work Record tools apply access mode to the same records the store exposes", async () => {
    const cwd = await mkdtemp(join(getHomeDir(), "native-work-records-"));
    try {
        const { workRecords } = openPlanStore(await projects.open(cwd));
        await workRecords.write({ name: "unrelated", body: "Another subject" });
        const earlier = await workRecords.write({ name: "before", body: "Recorded behavior before the change." });
        const summary = "Recorded behavior after the change.\n\nA second paragraph with details.";
        const sourcePlan = crypto.randomUUID();
        const current = await workRecords.write({
            name: "after",
            body: `# Saved title\n\n## Summary\n${summary}\n\n## Notes\nPrivate evidence`,
            completionMode: "user_verified",
            planIds: [sourcePlan],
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
        const historical = await search("all");
        assert.deepEqual(
            historical.details.records.find(({ id }) => id === current.id),
            {
                name: current.name,
                id: current.id,
                summary,
                planIds: [sourcePlan],
                completionMode: "user_verified",
                archived: true,
                supersededBy: undefined,
            },
        );
        assert.equal(historical.details.records.find(({ id }) => id === earlier.id)?.supersededBy, current.id);
        const text = historical.content[0];
        assert(text.type === "text");
        assert(text.text.includes(`${current.name} (${current.id}) [archived]`));
        assert(text.text.includes(`[superseded by ${current.id}]`));
        assert(text.text.includes("completionMode: user_verified"));
        assert(text.text.includes(`sourcePlans: ${sourcePlan}`));
        assert(text.text.includes(`Summary:\n${summary.replace(/^/gm, "    ")}`));
        assert(!text.text.includes("Private evidence"));

        await writeFile(join(cwd, "mnemoteca"), "#!/bin/sh\necho 'intentional search failure' >&2\nexit 9\n", {
            mode: 0o700,
        });
        await withProcessGlobalTestLock(async () => {
            const path = process.env.PATH;
            try {
                process.env.PATH = `${cwd}${delimiter}${path ?? ""}`;
                const failure = await search("all");
                assert.equal(failure.isError, true);
                const content = failure.content[0];
                assert(content.type === "text");
                assert.match(content.text, /mnemoteca tags failed.*intentional search failure/);
                assert(!content.text.includes("No matching Work Records"));
            } finally {
                if (path === undefined) delete process.env.PATH;
                else process.env.PATH = path;
            }
        });
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});
