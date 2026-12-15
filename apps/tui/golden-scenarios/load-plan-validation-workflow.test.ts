import { assertEquals } from "../../../test-support/assertions.ts";
import { test } from "node:test";
import {
    loadPlanContinueUsesStoreAuthorityScenario,
    loadPlanImplementedFollowUpRepaintsScenario,
    loadPlanResetReviewArchiveScenario,
    loadPlanValidateAfterLostCiRepairScenario,
    loadPlanValidateWithoutCustomChecksScenario,
} from "./load-plan-workflow.ts";

const scenarios = {
    loadPlanImplementedFollowUpRepaintsScenario,
    loadPlanResetReviewArchiveScenario,
    loadPlanContinueUsesStoreAuthorityScenario,
    loadPlanValidateWithoutCustomChecksScenario,
    loadPlanValidateAfterLostCiRepairScenario,
};

for (const [exportName, scenario] of Object.entries(scenarios)) {
    test(`golden /load-plan workflow: ${scenario.name}`, async () => {
        const { runGoldenScenarioChildProcess } = await import("../testing/child-protocol.ts");
        const result = await runGoldenScenarioChildProcess({
            scenarioModule: "apps/tui/golden-scenarios/load-plan-workflow.ts",
            exportName,
            timeoutMs: ("timeoutMs" in scenario ? scenario.timeoutMs : undefined) || 60000,
        });
        assertEquals(result.result?.actor.remaining, []);
    });
}
