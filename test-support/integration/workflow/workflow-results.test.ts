import { assertEquals } from "../../assertions.ts";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import {
    readLatestReviewOutcome,
    readLatestTaskCompletedReport,
} from "@runwield/session-runtime/host/workflow-results";

function toolResult(toolName: string, details: JsonValue | undefined): AgentMessage {
    return {
        role: "toolResult",
        toolCallId: `${toolName}-call`,
        toolName,
        content: [{ type: "text", text: `${toolName} result` }],
        details,
        isError: false,
        timestamp: Date.now(),
    };
}

test("workflow result extraction preserves task completion reports", () => {
    const messages: AgentMessage[] = [
        toolResult("task_completed", {
            outcome: "task_completed",
            message: "- Done.",
        }),
    ];

    assertEquals(readLatestTaskCompletedReport(messages), {
        completed: true,
        message: "- Done.",
    });
});

test("workflow result extraction ignores non-record JSON details and searches backward", () => {
    const invalidDetails: Array<JsonValue | undefined> = [undefined, null, true, 7, "text", [], {}];
    const reviewMessages: AgentMessage[] = [
        toolResult("review_complete", {
            outcome: "approved",
            approved: true,
            feedback: "approved",
            findings: [],
            advisories: [],
        }),
    ];
    const completionMessages: AgentMessage[] = [
        toolResult("task_completed", {
            outcome: "task_completed",
            message: "complete",
        }),
    ];

    for (const details of invalidDetails) {
        reviewMessages.push(toolResult("review_complete", details));
        completionMessages.push(toolResult("task_completed", details));
    }

    assertEquals(readLatestReviewOutcome(reviewMessages), {
        outcome: "approved",
        approved: true,
        feedback: "approved",
        findings: [],
        advisories: [],
    });
    assertEquals(readLatestTaskCompletedReport(completionMessages), {
        completed: true,
        message: "complete",
    });

    assertEquals(readLatestReviewOutcome(reviewMessages, 1), null);
    assertEquals(readLatestTaskCompletedReport(completionMessages, 1), { completed: false, message: "" });
});
