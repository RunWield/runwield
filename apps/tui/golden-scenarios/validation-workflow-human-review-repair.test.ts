import {
    validationTreeHumanReviewFeedbackRepairApproveScenario,
    validationTreeHumanReviewReplyApproveScenario,
} from "./validation-workflow-tree-human-review.ts";
import { registerValidationWorkflowTests } from "./validation-workflow-test-runner.ts";

registerValidationWorkflowTests("apps/tui/golden-scenarios/validation-workflow-tree-human-review.ts", [
    {
        scenario: validationTreeHumanReviewReplyApproveScenario,
        exportName: "validationTreeHumanReviewReplyApproveScenario",
    },
    {
        scenario: validationTreeHumanReviewFeedbackRepairApproveScenario,
        exportName: "validationTreeHumanReviewFeedbackRepairApproveScenario",
    },
]);
