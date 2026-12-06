import {
    validationTreeSemanticNudgeMissingDiffInspectionScenario,
    validationTreeSemanticNudgeMissingReviewCompleteScenario,
    validationTreeSemanticNudgeOmittedPriorFindingScenario,
} from "./validation-workflow-tree-semantic.ts";
import { registerValidationWorkflowTests } from "./validation-workflow-test-runner.ts";

registerValidationWorkflowTests("apps/tui/golden-scenarios/validation-workflow-tree-semantic.ts", [
    {
        scenario: validationTreeSemanticNudgeMissingReviewCompleteScenario,
        exportName: "validationTreeSemanticNudgeMissingReviewCompleteScenario",
    },
    {
        scenario: validationTreeSemanticNudgeMissingDiffInspectionScenario,
        exportName: "validationTreeSemanticNudgeMissingDiffInspectionScenario",
    },
    {
        scenario: validationTreeSemanticNudgeOmittedPriorFindingScenario,
        exportName: "validationTreeSemanticNudgeOmittedPriorFindingScenario",
    },
]);
