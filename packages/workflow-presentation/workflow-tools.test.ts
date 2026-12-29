import assert from "node:assert/strict";
import { test } from "node:test";
import { isStandaloneWorkflowToolCall, WORKFLOW_TOOL_NAMES } from "@runwield/workflow-presentation/tools";

test("TUI Plan grouping distinguishes review calls without changing Workspace workflow names", () => {
    assert.equal(WORKFLOW_TOOL_NAMES.includes("write_plan"), true);
    assert.equal(isStandaloneWorkflowToolCall("write_plan", { mode: "review" }), true);
    assert.equal(isStandaloneWorkflowToolCall("write_plan", { id: "p", mode: "archive" }), false);
    assert.equal(isStandaloneWorkflowToolCall("write_plan"), false);
    assert.equal(isStandaloneWorkflowToolCall("read_plan", { id: "p" }), false);
    assert.equal(isStandaloneWorkflowToolCall("plan_written"), true);
});
