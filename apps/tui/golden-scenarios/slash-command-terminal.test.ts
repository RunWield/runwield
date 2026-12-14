import { registerSlashCommandGoldenTests } from "./slash-command-test-runner.ts";
import {
    slashExitScenario,
    slashHelpScenario,
    slashLoadPlanScenario,
    slashPlanReviewScenario,
    slashQuitScenario,
    slashShareScenario,
} from "./slash-command-tree-terminal.ts";

registerSlashCommandGoldenTests("apps/tui/golden-scenarios/slash-command-tree-terminal.ts", [
    { scenario: slashHelpScenario, exportName: "slashHelpScenario" },
    { scenario: slashLoadPlanScenario, exportName: "slashLoadPlanScenario" },
    { scenario: slashPlanReviewScenario, exportName: "slashPlanReviewScenario" },
    { scenario: slashShareScenario, exportName: "slashShareScenario" },
    { scenario: slashQuitScenario, exportName: "slashQuitScenario" },
    { scenario: slashExitScenario, exportName: "slashExitScenario" },
]);
