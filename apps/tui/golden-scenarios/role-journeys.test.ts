import { assertEquals } from "../../../test-support/assertions.ts";
import { test } from "node:test";
import {
    engineerQuickFixMechanicalValidationScenario,
    guideInquiryRoleJourneyScenario,
    ideationInterviewPrdScenario,
    operatorOperationScenario,
    roleJourneyScenarios,
} from "./role-journeys.ts";

const scenarioExportNames = new Map([
    [guideInquiryRoleJourneyScenario, "guideInquiryRoleJourneyScenario"],
    [ideationInterviewPrdScenario, "ideationInterviewPrdScenario"],
    [operatorOperationScenario, "operatorOperationScenario"],
    [engineerQuickFixMechanicalValidationScenario, "engineerQuickFixMechanicalValidationScenario"],
]);

for (const scenario of roleJourneyScenarios) {
    test(`golden role journey: ${scenario.name}`, async () => {
        const { runGoldenScenarioChildProcess } = await import("../testing/child-protocol.ts");
        const result = await runGoldenScenarioChildProcess({
            scenarioModule: "apps/tui/golden-scenarios/role-journeys.ts",
            exportName: scenarioExportNames.get(scenario) || "",
            timeoutMs: "timeoutMs" in scenario && typeof scenario.timeoutMs === "number" ? scenario.timeoutMs : 30000,
        });
        assertEquals(result.result?.actor.remaining, []);
    });
}
