import { openPlanStore, type PlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { createQaChecklistGeneratedTool } from "@runwield/session-runtime/host/qa-checklist";

const EXTENSION_CONTEXT = {} as ExtensionToolContext;

function text(result: { content: Array<{ type: string; text?: string }> }): string {
    const item = result.content[0];
    return item?.type === "text" ? item.text || "" : "";
}

interface ChecklistFixture {
    projectRoot: string;
    plans: PlanStore["plans"];
    childId: string;
}

async function withRoot(run: (fixture: ChecklistFixture) => Promise<void>) {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "qa-checklist-tool-"));
    try {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const epic = await plans.write({ name: "epic", body: "# Epic", type: "epic" });
        const child = await plans.write({ name: "one", body: "# One", parentId: epic.id });
        await run({ projectRoot, plans, childId: child.id });
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
}

test("qa_checklist_generated records a real Epic child checklist", async () => {
    await withRoot(async ({ projectRoot, plans, childId }) => {
        const tool = createQaChecklistGeneratedTool({
            projectRoot,
            epicPlanName: "epic",
            childPlanName: "one",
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
        assertStringIncludes(text(result), `qa/${childId}`);
        assertStringIncludes((await plans.manualQa(childId)) ?? "", "Check one");
        const repeat = await tool.execute(
            "repeat",
            { checklistMarkdown: "- [ ] Check again" },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        assertEquals(repeat.details?.outcome, "already_present");
        assertStringIncludes((await plans.manualQa(childId)) ?? "", "Check one");
    });
});

test("qa_checklist_generated rejects a child outside the selected Epic", async () => {
    await withRoot(async ({ projectRoot, plans, childId }) => {
        const tool = createQaChecklistGeneratedTool({
            projectRoot,
            epicPlanName: "epic",
            childPlanName: "another",
            childHeading: "Other",
        });
        const result = await tool.execute(
            "call",
            { checklistMarkdown: "- [ ] Check" },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        assertEquals(result.details?.outcome, "rejected");
        assertEquals(await plans.manualQa(childId), undefined);
    });
});
