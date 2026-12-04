import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../testing/assertions.ts";

import {
    makeRecordedSession,
    makeUi,
    makeValidationProjectRoot,
    NO_ISOLATED_AGENT_PORT,
    runValidationLoop,
} from "./validation-test-helpers.ts";

function makeValidationUi() {
    const uiAPI = makeUi();
    return { uiAPI, hostedSession: makeRecordedSession("validation-recovery-test", uiAPI) };
}

test("runValidationLoop fails closed when worktree validation context is missing target branch metadata", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "PLANNED_CHANGE",
        status: "implemented",
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: { classification: "PLANNED_CHANGE", status: "implemented" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        executionMode: "worktree",
        worktreeId: "wt-1",
        worktreeBranch: "feature/wt-1",
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "PLANNED_CHANGE", status: "implemented" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
        localCI: {
            run: () => Promise.resolve({ kind: "completed", exitCode: 0, output: "should not run" }),
        },
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "failed");
    assertStringIncludes(result.reason || "", "recorded worktree identity is incomplete");
    assertEquals(plan?.attrs.status, "implemented");
    assertEquals(plan?.attrs.validationCiAttempts, 0);
});
