import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { seedPlan } from "./testing/plan-state-fixture.ts";
import { test } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";

import { importPlans } from "../plan-store/index.ts";
import { updateArchivedPlanFrontMatter } from "../plan-store.ts";
import { packageFixture, tree } from "./testing/plan-package-fixture.ts";

test("ordinary catalogs ignore checkout Plans, then show only explicitly imported home documents", async () => {
    const fixture = await packageFixture();
    try {
        const directory = join(fixture.root, "docs/plans");
        const selected = join(directory, "selected.md");
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(selected, "# Selected external Plan\n");
        await fs.writeFile(join(directory, "unselected.md"), "# Not imported\n");
        const before = await tree(fixture.root);
        deepEqual(await checkoutPlanDocuments.open(fixture.root).list(), []);
        deepEqual(await checkoutPlanDocuments.open(fixture.root).resources(), []);
        equal(await checkoutPlanDocuments.open(fixture.root).load("selected"), null);
        deepEqual(await tree(fixture.root), before);
        const imported = await importPlans(fixture.root, selected);
        equal(imported.kind, "committed");
        const plans = await checkoutPlanDocuments.open(fixture.root).list();
        equal(plans.length, 1);
        equal(plans[0].name, "selected");
        equal(plans[0].attrs.status, "draft");
        equal(
            (await checkoutPlanDocuments.open(fixture.root).load("selected"))?.markdown,
            "# Selected external Plan\n",
        );
        equal(await checkoutPlanDocuments.open(fixture.root).load("unselected"), null);
        const after = await tree(fixture.root);
        // Explicit admission maintains the owned runtime ignore rule; import preserves source bytes.
        equal((await fs.readFile(join(fixture.root, ".gitignore"), "utf8")).includes(".wld/internal/"), true);
        delete after[".gitignore"];
        deepEqual(after, before);
        const catalog = await checkoutPlanDocuments.open(fixture.root).catalog();
        equal(catalog.resources.length, 1);
        equal(catalog.resources[0].planId, plans[0].attrs.planId);
    } finally {
        await fixture.cleanup();
    }
});

test("ordinary authoring creates a first canonical draft and preserves identity on revisioned edits", async () => {
    const fixture = await packageFixture();
    try {
        const result = await authorCheckoutPlan(fixture.root, {
            planName: "first",
            contextMarkdown: "# First\n",
            definition: { summary: "First Plan" },
        });
        equal(result, undefined);
        equal((await checkoutPlanDocuments.open(fixture.root).load("first"))!.path.includes("/.wld/projects/"), true);
        const first = await checkoutPlanDocuments.open(fixture.root).load("first");
        equal(first?.attrs.status, "draft");
        equal(first?.markdown, "# First\n");
        await authorCheckoutPlan(fixture.root, {
            planName: "first",
            contextMarkdown: "# Updated\n",
            definition: { summary: "Updated Plan" },
            expectedRevision: first!.revision,
        });
        const updated = await checkoutPlanDocuments.open(fixture.root).load("first");
        equal(updated?.attrs.planId, first?.attrs.planId);
        equal(updated?.markdown, "# Updated\n");
        equal(updated?.attrs.summary, "Updated Plan");
        equal((await checkoutPlanDocuments.open(fixture.root).list()).length, 1);
        equal(await fs.stat(join(fixture.root, "docs/plans")).catch(() => null), null);
    } finally {
        await fixture.cleanup();
    }
});

test("archive and restore use canonical metadata and preserve document identity without checkout copies", async () => {
    const fixture = await packageFixture();
    try {
        const { archivePlan } = await import("./testing/plan-query-fixture.ts");
        const { restoreArchivedPlan, deleteArchivedPlanUnit } = await import("./testing/plan-query-fixture.ts");
        await seedPlan(fixture.root, "retained", "# Keep the bytes\n");
        const first = await checkoutPlanDocuments.open(fixture.root).load("retained");
        await archivePlan(fixture.root, "retained", { force: true, reason: "Finished" });
        deepEqual(await checkoutPlanDocuments.open(fixture.root).list(), []);
        equal((await checkoutPlanDocuments.open(fixture.root).archives()).length, 1);
        equal(
            (await checkoutPlanDocuments.open(fixture.root).archived(first!.attrs.planId!))?.body,
            "# Keep the bytes\n",
        );
        await updateArchivedPlanFrontMatter(fixture.root, "retained", { summary: "Archived definition updated" });
        equal((await checkoutPlanDocuments.open(fixture.root).archived("retained"))?.body, "# Keep the bytes\n");
        equal(
            (await checkoutPlanDocuments.open(fixture.root).archived("retained"))?.attrs.summary,
            "Archived definition updated",
        );
        await rejects(deleteArchivedPlanUnit(fixture.root, "retained"), /requires a confirmed retention preview/);
        await restoreArchivedPlan(fixture.root, "retained");
        deepEqual(await checkoutPlanDocuments.open(fixture.root).archives(), []);
        const restored = await checkoutPlanDocuments.open(fixture.root).resolve("retained");
        equal(restored.attrs.planId, first!.attrs.planId);
        equal(restored.markdown, first!.markdown);
        equal(await fs.stat(join(fixture.root, "docs/plans")).catch(() => null), null);
    } finally {
        await fixture.cleanup();
    }
});
