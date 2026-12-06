import {
    validationTreeEmptyDiffSkipScenario,
    validationTreeNonGitDeliveryScenario,
    validationTreePlanOnlyDiffFailsScenario,
} from "./validation-workflow-tree-semantic.ts";
import { registerValidationWorkflowTests } from "./validation-workflow-test-runner.ts";

registerValidationWorkflowTests("apps/tui/golden-scenarios/validation-workflow-tree-semantic.ts", [
    {
        scenario: validationTreeNonGitDeliveryScenario,
        exportName: "validationTreeNonGitDeliveryScenario",
    },
    {
        scenario: validationTreePlanOnlyDiffFailsScenario,
        exportName: "validationTreePlanOnlyDiffFailsScenario",
    },
    {
        scenario: validationTreeEmptyDiffSkipScenario,
        exportName: "validationTreeEmptyDiffSkipScenario",
    },
]);
