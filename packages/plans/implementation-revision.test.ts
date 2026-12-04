import { equal, ok } from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getPlanRevisionForText, injectFrontMatter, parsePlanTextStrict } from "./format.ts";
import { acceptsImplementationRevision } from "./implementation-revision.ts";

test("completion recognizes exact restored bytes and rejects a later same-body metadata edit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "implementation-revision-"));
    const path = join(directory, "approved.md");
    async function readPlan() {
        const parsed = await parsePlanTextStrict(await readFile(path, "utf8"), path);
        ok(parsed.kind === "loaded");
        return parsed;
    }
    try {
        const body = "# Keep the approved implementation";
        const issued = injectFrontMatter(body, { planId: "approved", status: "in_progress", summary: "Issued" });
        const baseline = injectFrontMatter(body, { planId: "approved", status: "ready_for_work" });
        await writeFile(path, issued);
        const original = await readPlan();
        const evidence = {
            expectedPlanRevision: original.revision,
            expectedPlanBodyRevision: await getPlanRevisionForText(original.body),
        };

        await rm(path);
        await writeFile(path, baseline, { flag: "wx" });
        const restoredRevision = await getPlanRevisionForText(baseline);
        const restored = await readPlan();
        equal(restored.revision, restoredRevision);
        equal(restored.revision === original.revision, false);
        equal(await acceptsImplementationRevision({ ...evidence, currentPlan: restored, restoredRevision }), true);

        const replaced = injectFrontMatter(body, {
            planId: "approved",
            status: "ready_for_work",
            targetBranch: "changed-by-owner",
        });
        await writeFile(path, replaced);
        const currentPlan = await readPlan();
        equal(currentPlan.body, restored.body);
        equal(currentPlan.revision === original.revision, false);
        equal(currentPlan.revision === restoredRevision, false);
        equal(await acceptsImplementationRevision({ ...evidence, currentPlan, restoredRevision }), false);
        equal(await readFile(path, "utf8"), replaced);
    } finally {
        await rm(directory, { recursive: true });
    }
});
