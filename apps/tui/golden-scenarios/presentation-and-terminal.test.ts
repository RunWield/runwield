import { assertEquals } from "../../../test-support/assertions.ts";
import { test } from "node:test";
import {
    managedSyncQueueImageScenario,
    presentationAndTerminalScenarios,
    replayHydrationScenario,
    terminalControlsScenario,
    toolFailureRecoveryScenario,
} from "./presentation-and-terminal.ts";

const scenarioExportNames = new Map([
    [managedSyncQueueImageScenario, "managedSyncQueueImageScenario"],
    [terminalControlsScenario, "terminalControlsScenario"],
    [replayHydrationScenario, "replayHydrationScenario"],
    [toolFailureRecoveryScenario, "toolFailureRecoveryScenario"],
]);

for (const scenario of presentationAndTerminalScenarios) {
    test(`golden presentation/terminal: ${scenario.name}`, async () => {
        const { runGoldenScenarioChildProcess } = await import("../testing/child-protocol.ts");
        const result = await runGoldenScenarioChildProcess({
            scenarioModule: "apps/tui/golden-scenarios/presentation-and-terminal.ts",
            exportName: scenarioExportNames.get(scenario) || "",
            timeoutMs: 30000,
        });
        assertEquals(result.result?.actor.remaining, []);
    });
}
