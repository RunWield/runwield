import { assertEquals } from "../../../test-support/assertions.ts";
import { test } from "node:test";
import { runGoldenScenarioChildProcess } from "../testing/child-protocol.ts";

for (const exportName of ["initTutorialValidationCommandScenario", "routerValidationCommandRepairScenario"]) {
    test(`golden validation command persistence: ${exportName}`, async () => {
        const result = await runGoldenScenarioChildProcess({
            scenarioModule: "apps/tui/golden-scenarios/validation-command-persistence.ts",
            exportName,
            ...(exportName === "initTutorialValidationCommandScenario" ? { initDone: true, initArtifact: false } : {}),
            timeoutMs: 240000,
        });
        assertEquals(result.result?.actor.remaining, []);
    });
}
