import {
    getPlanFrontMatterRevisionForText,
    getPlanRevisionForText,
    mergeFrontMatterText,
} from "@runwield/plans/format";
import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { assertEquals, assertExists, assertRejects } from "../../test-support/assertions.ts";
import { defineCommittedGitFixture } from "../../test-support/git-test-fixture.ts";
import { readExecutionPlanSource } from "./execution-plan-source.ts";

const planName = "execution-plan";
const path = `docs/plans/${planName}.md`;
const repo = defineCommittedGitFixture({
    [path]: "---\nplanId: execution-plan\nclassification: PLANNED_CHANGE\nstatus: ready_for_work\n---\n# Plan\n",
});

test("execution preparation accepts body edits and rejects a changed lifecycle after its snapshot", async () => {
    const root = await repo.checkout();
    try {
        const snapshot = await checkoutExecutionDocuments.inspect(root, planName);
        if (snapshot.kind !== "loaded") throw new Error("Fixture Plan could not be read.");
        const frontMatterRevision = await getPlanFrontMatterRevisionForText(snapshot.markdown);
        assertExists(frontMatterRevision);
        const lockedSnapshot = {
            revision: await getPlanRevisionForText(snapshot.markdown),
            frontMatterRevision,
            attrs: snapshot.attrs,
        };
        const planPath = join(root, path);

        const bodyEdit = snapshot.markdown + "\nBody edited after the snapshot.\n";
        await writeFile(planPath, bodyEdit);
        const materializationSource = await readExecutionPlanSource(root, planName, { snapshot: lockedSnapshot });
        assertEquals(materializationSource.markdown, bodyEdit);
        assertEquals(materializationSource.attrs.status, "ready_for_work");

        const lifecycleEdit = mergeFrontMatterText(bodyEdit, { status: "on_hold" });
        await writeFile(planPath, lifecycleEdit);
        await assertRejects(
            () => readExecutionPlanSource(root, planName, { snapshot: lockedSnapshot }),
            Error,
            "front matter change while preparing execution",
        );
        assertEquals(await readFile(planPath, "utf8"), lifecycleEdit);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
