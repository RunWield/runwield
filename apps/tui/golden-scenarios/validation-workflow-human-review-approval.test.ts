import {
    validationTreeHumanReviewAlwaysApproveScenario,
    validationTreeHumanReviewAskOpenApproveScenario,
} from "./validation-workflow-tree-human-review.ts";
import { registerValidationWorkflowTests } from "./validation-workflow-test-runner.ts";

registerValidationWorkflowTests("apps/tui/golden-scenarios/validation-workflow-tree-human-review.ts", [
    {
        scenario: validationTreeHumanReviewAskOpenApproveScenario,
        exportName: "validationTreeHumanReviewAskOpenApproveScenario",
    },
    {
        scenario: validationTreeHumanReviewAlwaysApproveScenario,
        exportName: "validationTreeHumanReviewAlwaysApproveScenario",
    },
]);
