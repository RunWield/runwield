import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { assertEquals } from "../testing/assertions.ts";
import { test } from "node:test";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { withRuntimeCommandFixture } from "../../apps/cli/cmd/testing/runtime-command-fixture.ts";

test("Plan auto-merge defaults off and accepts only a literal true", async () => {
    await withRuntimeCommandFixture("plan-merge-setting-", async ({ projectRoot }) => {
        assertEquals(workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch, false);
        for (const plans of [
            true,
            "true",
            [],
            { autoMergeIntoTargetBranch: "true" },
            { autoMergeIntoTargetBranch: 1 },
        ]) {
            await setCustomSetting("plans", plans, "project", projectRoot);
            assertEquals(workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch, false);
        }
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: true }, "project", projectRoot);
        assertEquals(workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch, true);
    });
});

test("project Plan auto-merge overrides global while unrelated Plan keys inherit", async () => {
    await withRuntimeCommandFixture("plan-merge-precedence-", async ({ projectRoot }) => {
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: true }, "global", projectRoot);
        await setCustomSetting("plans", { archiveKeepLast: 4 }, "project", projectRoot);
        assertEquals(workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch, true);
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: false }, "project", projectRoot);
        assertEquals(workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch, false);
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: true }, "project", projectRoot);
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: false }, "global", projectRoot);
        assertEquals(workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch, true);
    });
});
