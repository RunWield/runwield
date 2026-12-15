import { assertEquals } from "../../../test-support/assertions.ts";
import type { GoldenScenarioResult } from "../testing/scenario-runner.ts";
import type { ConsumedScriptedHumanReview } from "../testing/scripted-review-surface.ts";
import { plannedChangeReviewRepairValidationScenario } from "./planned-change-workflow.ts";
import { withValidationBranches } from "./validation-workflow-tree-shared.ts";

function humanReviewSettings(codereview: "none" | "ask" | "always"): string {
    return `${JSON.stringify({ codereview, verification_command: "true" }, null, 4)}\n`;
}

const startReview = plannedChangeReviewRepairValidationScenario.actions.slice(0, 3);
const finishReview = [
    { type: "waitForPlanStatus", planName: "plan", statuses: ["verified"], timeoutMs: 90000 },
    { type: "waitForIdle", timeoutMs: 60000 },
] as const;

function assertReviewRound(result: GoldenScenarioResult, revisionChange: number) {
    const reviews = result.state.humanReviews as { consumed: ConsumedScriptedHumanReview[] } | undefined;
    const consumed = reviews?.consumed ?? [];
    assertEquals(consumed.length, 2);
    assertEquals(consumed[0].request.url, consumed[1].request.url);
    assertEquals(
        Number(consumed[1].request.reviewRevision) - Number(consumed[0].request.reviewRevision),
        revisionChange,
    );
    return consumed[1].request;
}

export const validationTreeHumanReviewNoneScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [
            {
                path: ".wld/settings.json",
                text: humanReviewSettings("none"),
            },
        ],
        scriptedInteractions: [],
        actions: [...startReview, ...finishReview],
        assertions: [],
    },
    "validation-tree-human-review-none",
    ["plan"],
    ["human-review:none"],
);

export const validationTreeHumanReviewAskSkipScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [
            {
                path: ".wld/settings.json",
                text: humanReviewSettings("ask"),
            },
        ],
        scriptedInteractions: [
            { type: "select", promptIncludes: "Review the changes before publishing?", value: "skip" },
        ],
        actions: [...startReview, ...finishReview],
        assertions: [],
    },
    "validation-tree-human-review-ask-skip",
    ["plan"],
    ["human-review:ask-skip"],
);

export const validationTreeHumanReviewAskOpenApproveScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [
            {
                path: ".wld/settings.json",
                text: humanReviewSettings("ask"),
            },
        ],
        scriptedInteractions: [
            { type: "select", promptIncludes: "Review the changes before publishing?", value: "open" },
        ],
        humanReviewDecisions: [{ approved: true, feedback: "Human approves the Golden implementation." }],
        actions: [...startReview, ...finishReview],
        assertions: [],
    },
    "validation-tree-human-review-ask-open-approve",
    ["plan"],
    ["human-review:ask-open-approve"],
);

export const validationTreeHumanReviewAlwaysApproveScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [
            {
                path: ".wld/settings.json",
                text: humanReviewSettings("always"),
            },
        ],
        humanReviewDecisions: [{ approved: true, feedback: "Human always-review approves the Golden implementation." }],
        scriptedInteractions: [],
        actions: [...startReview, ...finishReview],
        assertions: [],
    },
    "validation-tree-human-review-always-approve",
    ["plan"],
    ["human-review:always-approve"],
);

export const validationTreeHumanReviewNoAnswerRetryScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [
            {
                path: ".wld/settings.json",
                text: humanReviewSettings("always"),
            },
        ],
        humanReviewDecisions: [
            { manual: true },
            { manual: true },
            { approved: true, feedback: "Human approves after reopening the review." },
        ],
        scriptedInteractions: [
            { type: "select", promptIncludes: "Pick Retry to open it again", value: "retry" },
            { type: "select", promptIncludes: "Pick Retry to open it again", value: "retry" },
        ],
        interactiveSelectPrompts: [
            ...(plannedChangeReviewRepairValidationScenario.interactiveSelectPrompts || []),
            "Pick Retry to open it again",
        ],
        actions: [
            ...startReview,
            // Exercise actual terminal cancellation while the real HTTP review is live.
            { type: "waitForScreen", text: "Review Code:", timeoutMs: 240000 },
            { type: "escape" },
            { type: "waitForScreen", text: "Pick Retry to open it again", timeoutMs: 60000 },
            { type: "type", text: "Retry" },
            { type: "enter" },
            { type: "waitForScreen", text: "Review Code:", timeoutMs: 60000 },
            { type: "escape" },
            { type: "waitForScreen", text: "Pick Retry to open it again", timeoutMs: 240000 },
            { type: "type", text: "Retry" },
            { type: "enter" },
            ...finishReview,
        ],
        assertions: [],
    },
    "validation-tree-human-review-no-answer-retry",
    ["plan"],
    ["human-review:no-answer-retry"],
);

export const validationTreeHumanReviewNoAnswerStopScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [
            {
                path: ".wld/settings.json",
                text: humanReviewSettings("always"),
            },
        ],
        humanReviewDecisions: [{ canceled: true }],
        scriptedInteractions: [{ type: "select", promptIncludes: "Pick Retry to open it again", value: "stop" }],
        actions: [
            ...startReview,
            { type: "waitForScreen", text: "Pick Retry to open it again", timeoutMs: 240000 },
            { type: "waitForIdle", timeoutMs: 60000 },
            { type: "waitForPlanStatus", planName: "plan", statuses: ["reviewed"], timeoutMs: 5000 },
        ],
        assertions: [],
    },
    "validation-tree-human-review-no-answer-stop",
    ["plan"],
    ["human-review:no-answer-stop"],
);

export const validationTreeHumanReviewAskCloseScenario = withValidationBranches(
    {
        ...validationTreeHumanReviewNoAnswerStopScenario,
        committedProjectFiles: [{ path: ".wld/settings.json", text: humanReviewSettings("ask") }],
        humanReviewDecisions: [],
        scriptedInteractions: [
            { type: "select", promptIncludes: "Review the changes before publishing?", value: "close" },
        ],
        actions: [
            ...startReview,
            { type: "waitForScreen", text: "Code Review is still pending", timeoutMs: 240000 },
            { type: "waitForIdle", timeoutMs: 60000 },
        ],
        assertions: [],
    },
    "validation-tree-human-review-ask-close",
    ["plan"],
    ["human-review:ask-close"],
);

export const validationTreeHumanReviewFeedbackRepairApproveScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [
            {
                path: ".wld/settings.json",
                text: humanReviewSettings("always"),
            },
        ],
        humanReviewDecisions: [
            { conversationTurn: true, feedback: "Code review requests one more durable note." },
            { approved: true, feedback: "Human approves after feedback repair." },
        ],
        script: plannedChangeReviewRepairValidationScenario.script.concat([
            {
                id: "engineer-repairs-human-review-feedback",
                agent: "engineer",
                phase: "engineer",
                ordinal: 5,
                requiredTools: ["write"],
                thinking: "Repair after Code Review feedback.",
                toolCalls: [
                    {
                        name: "write",
                        arguments: { path: "golden-planned-change.txt", content: "golden-human-review-repaired" },
                    },
                ],
            },
            {
                id: "engineer-completes-human-review-feedback-repair",
                agent: "engineer",
                phase: "engineer",
                ordinal: 6,
                requiredTools: ["task_completed"],
                thinking: "Report Code Review feedback repair complete.",
                toolCalls: [
                    {
                        name: "task_completed",
                        arguments: { message: "- Repaired Code Review feedback." },
                    },
                ],
            },
        ]),
        scriptedInteractions: [],
        actions: [...startReview, ...finishReview],
        assertions: [
            (result: GoldenScenarioResult) => {
                assertReviewRound(result, 1);
                assertEquals(result.events.filter((event) => event === "runtime:validation-ci:passed").length, 3);
                assertEquals(result.events.filter((event) => event === "runtime:tool:start:review_complete").length, 2);
            },
        ],
    },
    "validation-tree-human-review-feedback-repair-approve",
    ["plan"],
    ["human-review:feedback-repair-approve"],
);

const engineerReply = "Durable evidence lets a later review confirm the change without relying on this conversation.";

export const validationTreeHumanReviewReplyApproveScenario = withValidationBranches(
    {
        ...plannedChangeReviewRepairValidationScenario,
        committedProjectFiles: [{ path: ".wld/settings.json", text: humanReviewSettings("always") }],
        humanReviewDecisions: [
            { conversationTurn: true, feedback: "Why did you add durable evidence?" },
            { approved: true, feedback: "The explanation is clear. Approved." },
        ],
        script: [
            ...plannedChangeReviewRepairValidationScenario.script,
            {
                id: "engineer-answers-Code-Review-question",
                agent: "engineer",
                phase: "engineer",
                ordinal: 5,
                text: engineerReply,
            },
        ],
        scriptedInteractions: [],
        actions: [...startReview, ...finishReview],
        assertions: [
            (result: GoldenScenarioResult) => {
                assertEquals(result.actor.remaining, []);
                assertEquals(result.events.filter((event) => event === "human-review:captured").length, 2);
                const continuedReview = assertReviewRound(result, 0);
                assertEquals(continuedReview.assistantReply, engineerReply);
                // Initial validation and the existing AI-requested repair only: the chat adds no CI run.
                assertEquals(result.events.filter((event) => event === "runtime:validation-ci:passed").length, 2);
                assertEquals(result.events.filter((event) => event === "runtime:tool:start:task_completed").length, 2);
                assertEquals(result.actor.consumed.includes("engineer-answers-Code-Review-question"), true);
            },
        ],
    },
    "validation-tree-human-review-reply-approve",
    ["plan"],
);

export const validationWorkflowHumanReviewScenarios = [
    validationTreeHumanReviewNoneScenario,
    validationTreeHumanReviewAskSkipScenario,
    validationTreeHumanReviewAskCloseScenario,
    validationTreeHumanReviewAskOpenApproveScenario,
    validationTreeHumanReviewAlwaysApproveScenario,
    validationTreeHumanReviewFeedbackRepairApproveScenario,
    validationTreeHumanReviewReplyApproveScenario,
    validationTreeHumanReviewNoAnswerRetryScenario,
    validationTreeHumanReviewNoAnswerStopScenario,
];
