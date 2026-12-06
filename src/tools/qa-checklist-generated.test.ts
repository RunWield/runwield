import { seedPlan } from "../shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../shared/testing/retained-plan-fixture.ts";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../testing/assertions.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { createQaChecklistGeneratedTool } from "@runwield/session-runtime/host/qa-checklist";

const EXTENSION_CONTEXT = {} as ExtensionToolContext;

function text(result: { content: Array<{ type: string; text?: string }> }): string {
    const item = result.content[0];
    return item?.type === "text" ? item.text || "" : "";
}

async function withRoot(run: (projectRoot: string) => Promise<void>) {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "qa-checklist-tool-"));
    try {
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "epic", "# Epic", {
                classification: "PROJECT",
                status: "ready_for_work",
                summary: "Epic",
            });
            await seedPlan(projectRoot, "epic/01-one", "# One", {
                classification: "PLANNED_CHANGE",
                status: "reviewed",
                parentPlan: "epic",
                summary: "One",
            });
            await run(projectRoot);
        });
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
}

test("qa_checklist_generated records a real Epic child checklist", async () => {
    await withRoot(async (projectRoot) => {
        const tool = createQaChecklistGeneratedTool({
            projectRoot,
            epicPlanName: "epic",
            childPlanName: "epic/01-one",
            childHeading: "01 — One",
        });

        const result = await tool.execute(
            "call",
            {
                checklistMarkdown: "Manual verification steps for epic/01-one\n\n- [ ] Check one",
            },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );

        assertEquals(result.details?.outcome, "recorded");
        assertStringIncludes(text(result), "docs/plans/epic/manual-qa.md");
        assertStringIncludes(await fsReadFile(`${projectRoot}/docs/plans/epic/manual-qa.md`, "utf8"), "Check one");
    });
});

test("qa_checklist_generated rejects invalid content without throwing", async () => {
    await withRoot(async (projectRoot) => {
        const tool = createQaChecklistGeneratedTool({
            projectRoot,
            epicPlanName: "epic",
            childPlanName: "epic/01-one",
            childHeading: "01 — One",
        });

        const result = await tool.execute(
            "call",
            {
                checklistMarkdown: "Wrong heading\n\n- [ ] Check one",
            },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );

        assertEquals(result.details?.outcome, "rejected");
        assertStringIncludes(text(result), "Manual QA checklist must start");
    });
});
