import { workflowMetrics } from "@runwield/workflow/metrics";
import type { IsolatedAgentSessionOptions } from "@runwield/session-runtime/agent-workflow-step";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import type { ReviewerSubAgentMode } from "@runwield/agents";
import type { HostValidationMetric } from "./testing/validation-host-fixture.ts";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { notDeepStrictEqual as assertNotEquals, partialDeepStrictEqual as assertObjectMatch } from "node:assert/strict";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../assertions.ts";

import { getHomeDir } from "@runwield/resources/home";
import { join } from "node:path";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { executeWorkflowTestTools, type WorkflowTestToolCall } from "./testing/workflow-agent-tools.ts";
import { captureWorktreeTree, getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import { findById } from "@runwield/project-runtime/test-fixtures";
import {
    parseDiffFiles,
    type ReviewDiffDetails,
    type ReviewDiffParams,
    type ReviewDiffTexts,
} from "@runwield/workflow/review";
import { createEngineValidationArgs } from "@runwield/session-runtime/host/validation";
import { resolvePhaseContext } from "@runwield/workflow/validation-context";
import { runReviewerRound } from "@runwield/workflow/validation-semantic";
import { type ReviewLedger } from "@runwield/plans/controller-state";
import { createLedger, type TriageMeta } from "@runwield/workflow/state";
import {
    git,
    makeRecordedSession,
    makeUi,
    makeValidationProjectRoot,
    runValidationLoop,
    runValidationPhase,
    UNEXPECTED_VALIDATION_PORTS,
} from "./validation-test-helpers.ts";
import type { SemanticReviewPort } from "@runwield/session-runtime/validation-reviewer";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type TextContent, type ToolResultMessage } from "@earendil-works/pi-ai";
import { type SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import { type WorkflowContext } from "@runwield/session-runtime/events";
import { type ReviewAdvisoryInput, type ReviewCompleteParams, type ReviewFindingInput } from "@runwield/tools";
import { type ValidationLoopArgs } from "@runwield/workflow/validation-types";

type ValidatedCiRunAttrs = Record<string, string | number> & Pick<TriageMeta, "executionAgent">;

type ScriptedToolResult = Pick<ToolResultMessage, "role" | "toolName"> &
    Partial<Pick<ToolResultMessage, "toolCallId" | "content" | "isError">> & {
        timestamp?: number | string;
        details?: WorkflowTestToolCall["arguments"];
    };

type ScriptedAssistant = Pick<AssistantMessage, "role" | "content"> &
    Partial<Omit<AssistantMessage, "role" | "content" | "usage">> & { usage?: ScriptedUsage };

type ScriptedUsage = Omit<AssistantMessage["usage"], "cost"> & { cost: Partial<AssistantMessage["usage"]["cost"]> };

type ScriptedMessage = ScriptedToolResult | ScriptedAssistant;

type ReviewScript = {
    runIsolatedAgentSession?: (options: IsolatedAgentSessionOptions) => Promise<ScriptedMessage[]>;
};

type ScriptedFinding = Pick<ReviewFindingInput, keyof ReviewFindingInput>;

type ScriptedAdvisory = Pick<ReviewAdvisoryInput, keyof ReviewAdvisoryInput>;

type ReviewVerdict = Partial<Pick<ReviewCompleteParams, "approved" | "feedback">> & {
    findings?: ScriptedFinding[];
    advisories?: ScriptedAdvisory[];
};

type RoundLimitVerdict = Pick<ReviewVerdict, "approved">;

type RootSessionIdentity = { id: string };

type ReviewDiffToolResult = {
    content: TextContent[];
    details: ReviewDiffDetails;
};

// The core diff tool uses only the call ID and parameters from Pi's execute signature.
type ReviewDiffTestTool = ToolDefinition & {
    __runwieldReviewDiffs: ReviewDiffTexts;
    execute: (id: string, params: ReviewDiffParams) => Promise<ReviewDiffToolResult>;
};

function makeValidationUi() {
    const uiAPI = makeUi();
    return { uiAPI, hostedSession: makeRecordedSession("validation-review-test", uiAPI) };
}

/**
 * @typedef {Record<string, string | number> & { executionAgent?: "engineer" | "frontend-engineer" }} ValidatedCiRunAttrs
 */

/**
 * @param {ValidatedCiRunAttrs} [attrs]
 * @param {Record<string, string>} [baselineFiles]
 * @param {Record<string, string>} [implementationFiles]
 */
async function makeValidatedCiRun(
    attrs: ValidatedCiRunAttrs = {},
    baselineFiles: Record<string, string> = {},
    implementationFiles: Record<string, string> = { "workflow.js": "export const scopedWorkflowChange = true;\n" },
) {
    const { makeRepo } = await import("../project-runtime/testing/worktree-test-helpers.ts");
    const { seedPlan: savePlan, seedPlanState: updatePlanFrontMatter } =
        await import("../plans/testing/plan-state-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { recordPlanEvent } = await import("../plans/testing/plan-state-fixture.ts");
    const { startActiveExecutionWorkflow } = await import("@runwield/workflow/execution-start");
    const root = await makeRepo();
    await savePlan(root, "p", "# p\n\nvalidation fixture\n", {
        classification: "QUICK_FIX",
        status: "draft",
        ...attrs,
    });
    for (const [path, text] of Object.entries(baselineFiles)) await fsWriteFile(`${root}/${path}`, text);
    await git(root, ["add", "."]);
    await git(root, ["commit", "--allow-empty", "-m", "canonical Plan fixture setup"]);
    const { uiAPI, hostedSession } = makeValidationUi();
    const execution = await checkoutPlanAccess.withWorkflow(root, "p", async () => {
        await recordPlanEvent({ cwd: root, planName: "p", event: "review_approved", currentStatus: "draft" });
        await recordPlanEvent({ cwd: root, planName: "p", event: "readiness_passed", currentStatus: "approved" });
        const ready = await checkoutPlanDocuments.open(root).load("p");
        assertExists(ready);
        const active = await startActiveExecutionWorkflow({
            cwd: root,
            planName: "p",
            currentStatus: "ready_for_work",
            triageMeta: ready.attrs,
        });
        assertExists(active.executionCwd);
        for (const [path, text] of Object.entries(implementationFiles))
            await fsWriteFile(`${active.executionCwd}/${path}`, text);
        await (
            await (
                await openCheckoutWorkflow({ cwd: root, planName: "p" })
            ).resumeAttempt({
                attemptId: active.packageAttemptId || active.worktreeId,
            })
        ).acceptCompletion({});
        await recordPlanEvent({
            cwd: root,
            planName: "p",
            event: "mechanical_validation_passed",
            currentStatus: "implemented",
        });
        const plan = await checkoutPlanDocuments.open(root).load("p");
        assertExists(plan);
        await updatePlanFrontMatter(root, "p", attrs, plan.attrs, { expectedRevision: plan.revision });
        return active;
    });
    const plan = await checkoutPlanDocuments.open(root).load("p");
    assertExists(plan);
    hostedSession.setWorkflowExecutionContext({ planName: "p", triageMeta: plan.attrs });
    hostedSession.setActiveExecutionWorkflow({ ...execution, triageMeta: plan.attrs });
    assertExists(execution.executionCwd);
    return { projectRoot: execution.executionCwd, hostedSession, uiAPI };
}

/**
 * @param {{ approved?: boolean, feedback?: string, findings?: Array<Record<string, unknown>>, advisories?: Array<Record<string, unknown>> }} [result]
 */
function reviewerMessages(result: ReviewVerdict = {}): ScriptedToolResult[] {
    const approved = result.approved !== false;
    return [
        {
            role: "toolResult",
            toolName: "review_diff",
            details: { command: "list", scope: "full", fileCount: 1 },
        },
        {
            role: "toolResult",
            toolName: "review_complete",
            details: {
                outcome: approved ? "approved" : "feedback",
                approved,
                feedback: result.feedback || "",
                findings: result.findings || [],
                advisories: result.advisories || [],
            },
        },
    ];
}

function repairMessages(message = "R1-1 — fixed: added the missing guard."): ScriptedToolResult[] {
    return [
        {
            role: "toolResult",
            toolName: "task_completed",
            details: { outcome: "task_completed", message },
        },
    ];
}

function providerErrorMessages(errorMessage = "404 Not Found"): ScriptedAssistant[] {
    return [
        {
            role: "assistant",
            content: [],
            api: "openai-responses",
            provider: "openai-codex",
            model: "gpt-5.5",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
            stopReason: "error",
            errorMessage,
            timestamp: Date.now(),
        },
    ];
}

/**
 * @param {Record<string, unknown>} [overrides]
 */
function reviewPort(overrides: ReviewScript = {}): SemanticReviewPort {
    const overrideRun =
        typeof overrides.runIsolatedAgentSession === "function"
            ? overrides.runIsolatedAgentSession
            : () => Promise.reject(new Error("Unexpected isolated Agent session"));
    return {
        ...overrides,
        runIsolatedAgentSession: async (opts) => {
            const messages = await overrideRun(opts);
            await executeWorkflowTestTools(
                opts,
                (messages || [])
                    .filter(
                        (message): message is ScriptedToolResult => message?.role === "toolResult" && !message.isError,
                    )
                    .map((message) => ({
                        name: message.toolName,
                        arguments: message.details || {},
                    }))
                    .flatMap((call) => {
                        if (call.name !== "review_diff" || call.arguments.command !== "list") return [call];
                        // The scripted Reviewer reads the actual tool diff, including all pages.
                        const tool = opts.customTools!.find(
                            (tool) => tool.name === "review_diff",
                        ) as ReviewDiffTestTool;
                        const diffs = tool.__runwieldReviewDiffs;
                        return [
                            call,
                            ...(["full", "repair"] satisfies (keyof ReviewDiffTexts)[]).flatMap((scope) =>
                                parseDiffFiles(diffs[scope] || "").flatMap((file) =>
                                    Array.from({ length: Math.ceil(file.byteLength / 65536) }, (_, index) => ({
                                        name: "review_diff",
                                        arguments: {
                                            command: "show",
                                            scope,
                                            path: file.path,
                                            offsetBytes: index * 65536,
                                        },
                                    })),
                                ),
                            ),
                        ];
                    }),
            );
            // Scripted Pi messages omit envelope fields the workflow never reads.
            return messages as AgentMessage[];
        },
    };
}

/**
 * One isolated-session stand-in for both roles at the round limit: the Reviewer
 * reports findings, the Reviewer-Feedback Engineer reports the repair done. Only the
 * model is faked; the round loop, the repair dispatch and the lifecycle writes are real.
 *
 * @param {{ approved?: boolean }} [reviewer]
 */
function roundLimitPort(reviewer: RoundLimitVerdict = {}) {
    return reviewPort({
        runIsolatedAgentSession: (options) =>
            Promise.resolve(
                options?.agentName === "reviewer-feedback-engineer"
                    ? [
                          {
                              role: "toolResult",
                              toolName: "task_completed",
                              toolCallId: "repair-1",
                              content: [],
                              isError: false,
                              timestamp: new Date().toISOString(),
                              details: { outcome: "task_completed", message: "- Addressed the finding." },
                          },
                      ]
                    : reviewerMessages({
                          approved: reviewer.approved === true,
                          findings: [{ title: "Repair introduced a regression", origin: "repair_regression" }],
                      }),
            ),
    });
}

test("runValidationPhase resumes at validated_ci and skips CI before recording semantic approval for non-Git validation", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "validated_ci",
        validationCiAttempts: 2,
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: { classification: "QUICK_FIX", status: "validated_ci", validationCiAttempts: 2 },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    let ciCalls = 0;

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "validated_ci", validationCiAttempts: 2 },
        semanticReviewPort: reviewPort(),
        localCI: {
            run: () => {
                ciCalls += 1;
                return Promise.resolve({ kind: "completed", exitCode: 1, output: "should not run" });
            },
        },
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(ciCalls, 0);
    assertEquals(result.kind, "paused");
    assertEquals(plan?.attrs.status, "reviewed");
});

test("runValidationPhase reviews the proposed branch patch from validated_ci", async () => {
    const expectedWorkflowContext = {
        routingIntent: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        planName: "p",
        status: "implemented",
    };
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ complexity: "MEDIUM" });
    const reviewPrompts: string[] = /** @type {string[]} */ [];
    assertObjectMatch(hostedSession.getWorkflowContext() || {}, expectedWorkflowContext);

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            complexity: "MEDIUM",
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewPrompts.push(opts.userRequest);
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(reviewPrompts.length, 1);
    assertStringIncludes(reviewPrompts[0], "workflow.js");
    assertEquals(reviewPrompts[0].includes("+scoped workflow change"), false);
    assertObjectMatch(hostedSession.getWorkflowContext() || {}, expectedWorkflowContext);
    assertEquals(plan?.attrs.status, "reviewed");
});

test("AI review and repair receive the same proposed branch patch", async () => {
    const implementation =
        Array.from({ length: 40 }, (_, index) => `export const planned${index} = true;`).join("\n") + "\n";
    const { projectRoot, hostedSession } = await makeValidatedCiRun(
        { targetBranch: "target" },
        { "inherited.js": "export const inherited = true;\n" },
        { "plan-change.js": implementation },
    );
    let aiPatch = "";

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        supportsSemanticRepairHandoff: true,
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: async (/** @type {any} */ opts) => {
                const tool = opts.customTools?.find(
                    (candidate) => candidate.name === "review_diff",
                ) as ReviewDiffTestTool;
                const listed = await tool.execute("list", { command: "list", scope: "full" });
                assertStringIncludes(listed.content[0].text, "plan-change.js");
                const paths = Array.from(
                    String(listed.content[0].text).matchAll(/^\| `([^`]+)` \|/gm),
                    (match) => match[1],
                );
                for (const path of paths) {
                    let offsetBytes = 0;
                    for (;;) {
                        const page = await tool.execute(`show-${path}-${offsetBytes}`, {
                            command: "show",
                            scope: "full",
                            path,
                            offsetBytes,
                            maxBytes: 256,
                        });
                        const content = String(page.content[0].text).match(/```diff\n([\s\S]*?)\n```$/)?.[1];
                        assertExists(content);
                        aiPatch += content;
                        if (!page.details.truncated) break;
                        assertExists(page.details.nextOffsetBytes);
                        offsetBytes = page.details.nextOffsetBytes;
                    }
                }
                return reviewerMessages({
                    approved: false,
                    feedback: "Missing guard",
                    findings: [{ title: "Missing guard", requirement: "Step 1", evidence: "plan-change.js" }],
                });
            },
        }),
    });

    assertEquals(result.kind, "semantic_repair_handoff");
    const repairPatch = result.semanticRepairHandoff?.diffText;
    const expectedDiff = await getWorktreeReviewDiff(projectRoot, "target");

    assertEquals(aiPatch, expectedDiff);
    assertEquals(repairPatch, expectedDiff);
    assertEquals(expectedDiff.includes("inherited.js"), false);
});

test("runValidationPhase configures Semantic Reviewer with diff tools and isolated session", async () => {
    const { hostedSession } = await makeValidatedCiRun();
    const rootSessionManager = { id: "shared-root-history" } as SessionManager & RootSessionIdentity;
    const sessionOpts: IsolatedAgentSessionOptions[] = /** @type {any[]} */ [];

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        sessionManager: rootSessionManager,
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                sessionOpts.push(opts);
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    assertEquals(Object.hasOwn(sessionOpts[0], "uiAPI"), false);
    assertEquals(sessionOpts[0].subAgentDefinition, {
        id: "reviewer",
        options: { reviewerMode: "discovery" },
    });
    assertEquals(sessionOpts[0].toolNames, [
        "read",
        "grep",
        "find",
        "ls",
        "review_diff",
        "review_complete",
        "delegate_agent",
    ]);
    assertEquals(sessionOpts[0].includeEditFallback, false);
    assertNotEquals(sessionOpts[0].sessionManager, rootSessionManager);
    assertEquals(
        (sessionOpts[0].customTools || []).some((/** @type {{ name: string }} */ tool) => tool.name === "review_diff"),
        true,
    );
});

test("runValidationPhase rejects an approved verdict reached without inspecting the diff", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun();
    const reviewPrompts: string[] = /** @type {string[]} */ [];
    let reviewCalls = 0;

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewPrompts.push(opts.userRequest);
                reviewCalls += 1;
                if (reviewCalls === 1) {
                    return Promise.resolve<ScriptedMessage[]>([
                        {
                            role: "toolResult",
                            toolName: "review_complete",
                            details: { outcome: "approved", approved: true, feedback: "", findings: [] },
                        },
                    ]);
                }
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(reviewCalls, 2);
    assertStringIncludes(reviewPrompts[1], "Read every remaining diff chunk");
    assertEquals(plan?.attrs.status, "reviewed");
});

test("runValidationPhase does not count a failed review_diff call as inspecting the diff", async () => {
    const { hostedSession } = await makeValidatedCiRun();
    const reviewPrompts: string[] = /** @type {string[]} */ [];
    let reviewCalls = 0;

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewPrompts.push(opts.userRequest);
                reviewCalls += 1;
                if (reviewCalls === 1) {
                    return Promise.resolve<ScriptedMessage[]>([
                        {
                            role: "toolResult",
                            toolName: "review_diff",
                            isError: true,
                            details: { command: "show", scope: "full", found: false },
                        },
                        {
                            role: "toolResult",
                            toolName: "review_complete",
                            details: { outcome: "approved", approved: true, feedback: "", findings: [] },
                        },
                    ]);
                }
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    assertEquals(reviewCalls, 2);
    assertStringIncludes(reviewPrompts[1], "Read every remaining diff chunk");
});

test("runValidationPhase nudges the same reviewer session when review_complete is omitted", async () => {
    const { uiAPI, hostedSession } = await makeValidatedCiRun();
    const reviewOpts: IsolatedAgentSessionOptions[] = /** @type {any[]} */ [];
    let reviewCalls = 0;

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewOpts.push(opts);
                reviewCalls += 1;
                if (reviewCalls === 1) {
                    return Promise.resolve<ScriptedMessage[]>([
                        {
                            role: "toolResult",
                            toolName: "review_diff",
                            details: { command: "list", scope: "full", fileCount: 1 },
                        },
                        {
                            role: "assistant",
                            content: [{ type: "text", text: "The implementation matches the plan." }],
                        },
                    ]);
                }
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    assertEquals(reviewCalls, 2);
    assertStringIncludes(reviewOpts[1].userRequest, "No review_complete was accepted");
    assertEquals(reviewOpts[1].userRequest.includes("Approved Plan"), false);
    assertEquals(reviewOpts[0].sessionManager, reviewOpts[1].sessionManager);
    // One unfinished review: the nudge keeps the controller request identity, so the
    // model-turn budget accumulates instead of restarting.
    assertEquals(typeof reviewOpts[0].controllerRequestId, "string");
    assertEquals(Boolean(reviewOpts[0].controllerRequestId?.length), true);
    assertEquals(reviewOpts[1].controllerRequestId, reviewOpts[0].controllerRequestId);
    assertStringIncludes(uiAPI.messages.join(" "), "AI review needs more time");
});

test("reviewer nudges keep their context and the next round starts with a new context", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun();
    /** @typedef {import('@runwield/session-runtime/agent-workflow-step').IsolatedAgentSessionOptions} ReviewerSessionOptions */
    /** @type {ReviewerSessionOptions[]} */
    const reviewOpts: IsolatedAgentSessionOptions[] = [];
    const args = createEngineValidationArgs({
        ...UNEXPECTED_VALIDATION_PORTS,
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {ReviewerSessionOptions} */ opts) => {
                reviewOpts.push(opts);
                // A missing verdict requires a nudge, not a new review context.
                return Promise.resolve(reviewOpts.length === 1 ? [] : reviewerMessages());
            },
        }),
    });
    const phase = await resolvePhaseContext(args);
    assertEquals(phase.kind, "ok");
    if (phase.kind !== "ok") throw new Error("Review context is blocked");
    const diff = await getWorktreeReviewDiff(projectRoot, "main");
    const state = {
        semanticRound: 1,
        reviewLedger: createLedger(),
        repairBaselineTree: "",
        lastRepairReport: "",
    };
    try {
        const first = await runReviewerRound(args, phase.context, state, "discovery", diff);
        assertEquals(first.kind, "complete");
        const next = await runReviewerRound(args, phase.context, { ...state, semanticRound: 2 }, "discovery", diff);
        assertEquals(next.kind, "complete");
        assertEquals(reviewOpts.length, 3);
        assertExists(reviewOpts[0].sessionManager);
        assertEquals(reviewOpts[0].sessionManager, reviewOpts[1].sessionManager);
        assertNotEquals(reviewOpts[1].sessionManager, reviewOpts[2].sessionManager);
        assertStringIncludes(reviewOpts[2].userRequest, "This is review round 2");
    } finally {
        hostedSession.dispose();
    }
});

test("runValidationPhase nudges the same Reviewer after real argument validation rejects review_complete", async () => {
    const { hostedSession } = await makeValidatedCiRun();
    const reviewOpts: IsolatedAgentSessionOptions[] = /** @type {any[]} */ [];

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: async (/** @type {any} */ opts) => {
                reviewOpts.push(opts);
                if (reviewOpts.length === 1) {
                    await assertRejects(
                        () =>
                            executeWorkflowTestTools(opts, [
                                {
                                    name: "review_complete",
                                    arguments: { approved: true, findings: "not an array" },
                                },
                            ]),
                        Error,
                    );
                    return [];
                }
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    assertEquals(reviewOpts.length, 2);
    assertStringIncludes(reviewOpts[1].userRequest, "No review_complete was accepted");
    assertEquals(reviewOpts[0].sessionManager, reviewOpts[1].sessionManager);
});

test("runValidationPhase cannot advance from a failed diff lookup without review_complete", async () => {
    const { hostedSession } = await makeValidatedCiRun();
    const reviewOpts: IsolatedAgentSessionOptions[] = /** @type {any[]} */ [];

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: async (/** @type {any} */ opts) => {
                reviewOpts.push(opts);
                if (reviewOpts.length === 1) {
                    await executeWorkflowTestTools(opts, [
                        {
                            name: "review_diff",
                            arguments: { command: "show", path: "missing-file.js" },
                        },
                    ]);
                    return [];
                }
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    assertEquals(reviewOpts.length, 2);
    assertStringIncludes(reviewOpts[1].userRequest, "No review_complete was accepted");
    assertEquals(reviewOpts[0].sessionManager, reviewOpts[1].sessionManager);
});

test("runValidationPhase stops after one unknown Reviewer failure", async () => {
    const { projectRoot, hostedSession, uiAPI } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    let reviewCalls = 0;

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: () => {
                reviewCalls += 1;
                throw new Error("Context window exceeded");
            },
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(reviewCalls, 1);
    assertEquals(result.kind, "failed");
    assertEquals(plan?.attrs.status, "implemented");
    assertStringIncludes(uiAPI.messages.join(" "), "AI review for p stopped.");
    assertEquals(uiAPI.messages.join(" ").includes("Context window exceeded"), false);
    assertStringIncludes(
        await fsReadFile(join(getHomeDir(), ".wld", "debug", "validation-errors.jsonl"), "utf8"),
        "Context window exceeded",
    );
});

test("runValidationPhase treats a Reviewer 404 as an operational retry without consuming a review round", async () => {
    const { projectRoot, hostedSession, uiAPI } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    await setCustomSetting("retry.baseDelayMs", 1, "project", projectRoot);
    await setCustomSetting("retry.validation.maxDelayMs", 1, "project", projectRoot);
    const reviewOpts: IsolatedAgentSessionOptions[] = /** @type {any[]} */ [];

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewOpts.push(opts);
                return Promise.resolve(reviewOpts.length === 1 ? providerErrorMessages() : reviewerMessages());
            },
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "paused");
    assertEquals(reviewOpts.length, 2);
    assertEquals(reviewOpts[0].sessionManager, reviewOpts[1].sessionManager);
    assertEquals(reviewOpts[1].userRequest.includes("have not called review_complete"), false);
    assertEquals(plan?.attrs.status, "reviewed");
    assertEquals(plan?.attrs.validationSemanticRounds, 1);
    assertStringIncludes(uiAPI.messages.join(" "), "The model provider could not complete AI review");
});

test("runValidationPhase pauses a Reviewer outage without recording feedback or advancing its round", async () => {
    const { projectRoot, hostedSession, uiAPI } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    await setCustomSetting("retry.maxRetries", 1, "project", projectRoot);

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: () => Promise.resolve(providerErrorMessages("503 Service Unavailable")),
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "paused");
    assertEquals(plan?.attrs.status, "implemented");
    assertEquals(plan?.attrs.validationSemanticRounds, 1);
    assertEquals(uiAPI.messages.join(" ").includes("Semantic review rejected"), false);
    assertEquals(uiAPI.messages.join(" ").includes("have not called review_complete"), false);
});

test("runValidationPhase dispatches semantic review feedback to Reviewer-Feedback Engineer and records feedback event", async () => {
    const expectedWorkflowContext = {
        routingIntent: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        planName: "p",
        status: "implemented",
    };
    const { projectRoot, hostedSession, uiAPI } = await makeValidatedCiRun({
        complexity: "MEDIUM",
        executionAgent: "frontend-engineer",
    });
    const approvedPlanBody = (await checkoutPlanDocuments.open(projectRoot).load("p"))?.body;
    assertExists(approvedPlanBody);
    const sessions: IsolatedAgentSessionOptions[] = /** @type {any[]} */ [];
    const reviewerWorkflowContexts: (WorkflowContext | null)[] =
        /** @type {Array<import("@runwield/session-runtime/events").WorkflowContext | null>} */ [];
    const repairWorkflowContexts: (WorkflowContext | null)[] =
        /** @type {Array<import("@runwield/session-runtime/events").WorkflowContext | null>} */ [];
    const repairActiveOwners: Array<string | undefined> = /** @type {Array<string | undefined>} */ [];
    const repairActivePlanNames: Array<string | null> = /** @type {Array<string | null>} */ [];

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p\n\nApproved Plan body",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            complexity: "MEDIUM",
            executionAgent: "frontend-engineer",
        },
        supportsSemanticRepairHandoff: true,
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                sessions.push(opts);
                if (opts.agentName === "reviewer-feedback-engineer") {
                    repairWorkflowContexts.push(hostedSession.getWorkflowContext());
                    repairActiveOwners.push(hostedSession.getActiveExecutionWorkflow()?.executionAgent);
                    repairActivePlanNames.push(hostedSession.getActiveExecutionWorkflow()?.planName || null);
                    return Promise.resolve(repairMessages());
                }
                reviewerWorkflowContexts.push(hostedSession.getWorkflowContext());
                return Promise.resolve(
                    reviewerMessages({
                        approved: false,
                        feedback: "Missing guard",
                        findings: [{ title: "Missing guard", requirement: "Step 2", evidence: "file.js" }],
                    }),
                );
            },
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "semantic_repair_handoff");
    assertStringIncludes(result.semanticRepairHandoff?.findingsSection || "", "Missing guard");
    assertEquals(
        sessions.map((opts) => opts.agentName),
        ["reviewer"],
    );
    assertStringIncludes(
        sessions[0].userRequest.replace(/\s+/g, " ").trim(),
        approvedPlanBody.replace(/\s+/g, " ").trim(),
    );
    assertEquals(sessions[0].userRequest.includes('classification: "QUICK_FIX"'), false);
    assertEquals(reviewerWorkflowContexts.length, 1);
    assertObjectMatch(reviewerWorkflowContexts[0] || {}, expectedWorkflowContext);
    assertEquals(reviewerWorkflowContexts[0]?.validationProgress?.stage, "semantic_review");
    assertEquals(repairWorkflowContexts, []);
    assertEquals(repairActiveOwners, []);
    assertEquals(repairActivePlanNames, []);
    assertObjectMatch(hostedSession.getWorkflowContext() || {}, expectedWorkflowContext);
    assertEquals(hostedSession.getWorkflowContext()?.validationProgress?.stage, "engineer_repair");
    assertEquals(hostedSession.getActiveExecutionWorkflow()?.executionAgent, "frontend-engineer");
    assertEquals(plan?.attrs.status, "implemented");
    assertEquals(plan?.attrs.validationSemanticRounds, 1);
    assertStringIncludes(uiAPI.messages.join(" "), "AI review 1 of 3 has begun");
});

test("runValidationPhase carries existing ledger identities and repair report into the next semantic round", async () => {
    const ledger: ReviewLedger = {
        sequence: 1,
        items: [
            {
                id: "R1-1",
                openedInRound: 1,
                resolvedInRound: null,
                title: "Missing guard",
                requirement: "Step 2",
                evidence: "file.js",
            },
        ],
    };
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    hostedSession.setActiveExecutionWorkflow(
        /** @type {any} */ {
            ...hostedSession.getActiveExecutionWorkflow()!,
            reviewLedger: ledger,
            lastRepairReport: "R1-1 — fixed: added the guard in file.js.",
        },
    );
    const reviewPrompts: string[] = /** @type {string[]} */ [];
    const reviewModes: (ReviewerSubAgentMode | undefined)[] = /** @type {string[]} */ [];

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewPrompts.push(opts.userRequest);
                reviewModes.push(opts.subAgentDefinition?.options?.reviewerMode);
                return Promise.resolve(
                    reviewerMessages({
                        findings: [{ id: "R1-1", resolved: true, title: "Missing guard" }],
                    }),
                );
            },
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertStringIncludes(reviewPrompts[0], "This is review round 2");
    assertStringIncludes(reviewPrompts[0], "R1-1");
    assertStringIncludes(reviewPrompts[0], "added the guard in file.js");
    assertStringIncludes(reviewPrompts[0], "claims to verify, not proof");
    assertEquals(reviewModes, ["discovery"]);
    assertEquals(plan?.attrs.status, "reviewed");
    assertEquals(plan?.attrs.validationCheckpoint?.reviewState?.semanticRound, 2);
    assertEquals(plan?.attrs.validationCheckpoint?.reviewState?.reviewLedger.items[0].status, "fix_confirmed");
    assertEquals(plan?.attrs.validationCheckpoint?.reviewState?.reviewLedger.items[0].resolvedInRound, 2);
});

test("round-two origin metrics are recorded separately from durable repair states", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    await setCustomSetting("workflowMetrics", true, "project", projectRoot);
    /** @type {import('@runwield/plans/controller-state').ReviewLedger} */
    const reviewLedger: ReviewLedger = {
        sequence: 2,
        items: ["R1-1", "R1-2"].map((id) => ({
            id,
            openedInRound: 1,
            resolvedInRound: null,
            status: "fix_claimed",
            title: "Existing defect",
            requirement: "Step 1",
            evidence: "workflow.js",
        })),
    };
    const workflow = hostedSession.getActiveExecutionWorkflow();
    assertExists(workflow);
    hostedSession.setActiveExecutionWorkflow({ ...workflow, reviewLedger });
    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        supportsSemanticRepairHandoff: true,
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: () =>
                Promise.resolve(
                    reviewerMessages({
                        approved: false,
                        findings: [
                            {
                                id: "R1-1",
                                title: "Existing defect",
                                status: "fix_rejected",
                                rejectionReason: "The empty case still fails.",
                            },
                            { id: "R1-2", title: "Existing defect", status: "fix_confirmed" },
                            { title: "Original miss", status: "new", origin: "missed_original" },
                            { title: "Repair regression", status: "new", origin: "repair_regression" },
                        ],
                    }),
                ),
        }),
    });
    const records: HostValidationMetric[] = (
        await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8")
    )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const metric = records.find((record) => record.event === "validation_attempt" && record.phase === "semantic");
    assertExists(metric);
    assertEquals(metric.missedOriginalCount, 1);
    assertEquals(metric.repairRegressionCount, 1);
    assertEquals(metric.existingStillOpenCount, 1);
    assertEquals(metric.fixConfirmedCount, 1);
    const saved = (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.validationCheckpoint?.reviewState
        ?.reviewLedger;
    assertExists(saved);
    assertEquals(
        saved.items.map((item) => item.status),
        ["fix_rejected", "fix_confirmed", "new", "new"],
    );
    assertEquals(saved.items[0].rejectionReason, "The empty case still fails.");
    assertEquals(
        saved.items.some((item) => "origin" in item),
        false,
    );
});

test("a resumed round two without persisted findings still performs a complete review", async () => {
    const { hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    const reviewModes: (ReviewerSubAgentMode | undefined)[] = /** @type {string[]} */ [];

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewModes.push(opts.subAgentDefinition?.options?.reviewerMode);
                return Promise.resolve(reviewerMessages());
            },
        }),
    });

    assertEquals(reviewModes, ["discovery"]);
});

test("an interrupted semantic repair pauses without recording validation failure", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun();
    const active = hostedSession.getActiveExecutionWorkflow();
    const planId = active?.triageMeta.planId;
    assertExists(planId);
    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        supportsSemanticRepairHandoff: false,
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) =>
                Promise.resolve(
                    opts.agentName === "reviewer-feedback-engineer"
                        ? []
                        : reviewerMessages({
                              approved: false,
                              feedback: "Missing guard",
                              findings: [{ title: "Missing guard" }],
                          }),
                ),
        }),
    });

    assertEquals(result.kind, "paused");
    const plan = await checkoutPlanDocuments.open(projectRoot).byId(planId);
    assertEquals(plan.attrs.status, "implemented");
    const attemptId = plan.attrs.worktreeId;
    assertExists(attemptId);
    assertEquals(attemptId, active?.worktreeId);
    const attempt = await findById(projectRoot, attemptId);
    assertEquals(attempt?.planId, planId);
    assertEquals(attempt?.status, "completed");
    assertEquals(plan.attrs.validationCheckpoint?.state, "awaiting_repair");
    assertEquals(plan.attrs.validationCheckpoint?.attemptId, attemptId);
});

test("runValidationPhase gives later semantic rounds a repair-scoped review_diff", async () => {
    const ledger: ReviewLedger = {
        sequence: 1,
        items: [
            {
                id: "R1-1",
                openedInRound: 1,
                resolvedInRound: null,
                title: "Missing guard",
                requirement: "Step 2",
                evidence: "workflow.js",
            },
        ],
    };
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    const repairBaselineTree = await captureWorktreeTree(projectRoot);
    await fsWriteFile(`${projectRoot}/workflow.js`, "export const repairedWorkflowChange = true;\n");
    hostedSession.setActiveExecutionWorkflow(
        /** @type {any} */ {
            ...hostedSession.getActiveExecutionWorkflow()!,
            reviewLedger: ledger,
            repairBaselineTree,
            lastRepairReport: "R1-1 — fixed: updated workflow.js.",
        },
    );
    const repairDiffTexts: string[] = /** @type {string[]} */ [];

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: async (/** @type {any} */ opts) => {
                assertStringIncludes(opts.userRequest, 'scope: "repair"');
                const repairList = await (opts.customTools![0] as ReviewDiffTestTool).execute("repair-list", {
                    command: "list",
                    scope: "repair",
                });
                const repairShow = await (opts.customTools![0] as ReviewDiffTestTool).execute("repair-show", {
                    command: "show",
                    scope: "repair",
                    path: "workflow.js",
                });
                assertEquals(repairList.details.scope, "repair");
                assertEquals(repairList.details.fileCount, 1);
                repairDiffTexts.push(repairShow.content[0].text);
                return reviewerMessages({
                    findings: [{ id: "R1-1", resolved: true, title: "Missing guard" }],
                });
            },
        }),
    });

    assertStringIncludes(repairDiffTexts[0], "-export const scopedWorkflowChange = true;");
    assertStringIncludes(repairDiffTexts[0], "+export const repairedWorkflowChange = true;");
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "reviewed");
});

test("runValidationPhase refuses semantic approval while a prior finding is unmentioned", async () => {
    const ledger: ReviewLedger = {
        sequence: 1,
        items: [
            {
                id: "R1-1",
                openedInRound: 1,
                resolvedInRound: null,
                title: "Missing guard",
                requirement: "Step 2",
                evidence: "file.js",
            },
        ],
    };
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    hostedSession.setActiveExecutionWorkflow(
        /** @type {any} */ { ...hostedSession.getActiveExecutionWorkflow()!, reviewLedger: ledger },
    );
    const reviewPrompts: string[] = /** @type {string[]} */ [];
    let reviewCalls = 0;

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewPrompts.push(opts.userRequest);
                reviewCalls += 1;
                if (reviewCalls === 1) return Promise.resolve(reviewerMessages({ approved: true, findings: [] }));
                return Promise.resolve(
                    reviewerMessages({
                        findings: [{ id: "R1-1", resolved: true, title: "Missing guard" }],
                    }),
                );
            },
        }),
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(reviewCalls, 2);
    assertStringIncludes(reviewPrompts[1], "Account for every open finding: R1-1");
    assertStringIncludes(reviewPrompts[1], "Reuse the existing identities exactly");
    assertEquals(plan?.attrs.status, "reviewed");
});

test("runValidationPhase narrows semantic review to verification mode after discovery rounds", async () => {
    const ledger: ReviewLedger = {
        sequence: 2,
        items: [
            {
                id: "R1-1",
                openedInRound: 1,
                resolvedInRound: null,
                title: "Issue from round 1",
                requirement: "Step 1",
                evidence: "file.js",
            },
            {
                id: "R2-2",
                openedInRound: 2,
                resolvedInRound: null,
                title: "Issue from round 2",
                requirement: "Step 2",
                evidence: "file.js",
            },
        ],
    };
    const { hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 2 });
    hostedSession.setActiveExecutionWorkflow(
        /** @type {any} */ { ...hostedSession.getActiveExecutionWorkflow()!, reviewLedger: ledger },
    );
    const reviewPrompts: string[] = /** @type {string[]} */ [];

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 2,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewPrompts.push(opts.userRequest);
                return Promise.resolve(
                    reviewerMessages({
                        findings: [
                            { id: "R1-1", resolved: true, title: "Issue from round 1" },
                            { id: "R2-2", resolved: true, title: "Issue from round 2" },
                        ],
                    }),
                );
            },
        }),
    });

    assertStringIncludes(reviewPrompts[0], "This is review round 3");
    assertStringIncludes(reviewPrompts[0], "Do not sweep the Plan again");
    assertStringIncludes(reviewPrompts[0], "R1-1");
    assertStringIncludes(reviewPrompts[0], "R2-2");
});

test("semantic feedback hands off repair before offering human review", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 2 });
    const interactions: RuntimeInteractionRequest[] = [];

    hostedSession.setInteractionAdapter({
        requestInteraction: (request) => {
            interactions.push(request);
            return Promise.resolve({ outcome: "selected", value: "code_review" });
        },
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "validated_ci", validationSemanticRounds: 2 },
        supportsSemanticRepairHandoff: true,
        semanticReviewPort: roundLimitPort(),
        localCI: {
            run: () => Promise.resolve({ kind: "completed", exitCode: 0, output: "" }),
        },
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(interactions.length, 0);
    assertEquals(result.kind, "semantic_repair_handoff");
    assertEquals(result.semanticRepairHandoff?.semanticRound, 3);
    assertEquals(plan?.attrs.status, "implemented");
    assertEquals(plan?.attrs.humanReviewMode, null);
    assertEquals(plan?.attrs.humanReviewDecision, null);
});

test("inline round-limit repair records passing CI before another Reviewer round", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun({
        validationSemanticRounds: 2,
        humanReviewMode: "always",
    });
    let reviewerRuns = 0;
    let ciRuns = 0;
    /** @type {Array<string | undefined>} */
    const controllerRequestIds: Array<string | undefined> = [];

    hostedSession.setInteractionAdapter({
        requestInteraction: (request) =>
            Promise.resolve(
                request.type === "select" && request.options?.some((option) => option.value === "continue")
                    ? { outcome: "selected", value: "continue" }
                    : { outcome: "canceled" },
            ),
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 2,
        },
        supportsSemanticRepairHandoff: false,
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ options) => {
                if (options.agentName === "reviewer-feedback-engineer") return Promise.resolve(repairMessages());
                reviewerRuns += 1;
                controllerRequestIds.push(options.controllerRequestId);
                return Promise.resolve(
                    reviewerRuns === 1
                        ? reviewerMessages({
                              approved: false,
                              findings: [{ title: "Round-limit issue", origin: "repair_regression" }],
                          })
                        : reviewerMessages({
                              approved: true,
                              findings: [{ id: "R3-1", resolved: true, title: "Round-limit issue" }],
                          }),
                );
            },
        }),
        localCI: {
            run: () => {
                ciRuns += 1;
                return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
            },
        },
    });

    assertEquals(reviewerRuns, 2);
    assertEquals(ciRuns, 1);
    // A later round is a new unfinished review, so it gets its own budget.
    assertEquals(controllerRequestIds.length, 2);
    assertEquals(typeof controllerRequestIds[0], "string");
    assertNotEquals(controllerRequestIds[1], controllerRequestIds[0]);
    assertEquals(result.kind, "paused");
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "reviewed");
});

test("look again re-enters at the focused reviewer, after the repair and its tests", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 2 });
    /** @type {Array<"discovery" | "verify">} */
    const modes: ReviewerSubAgentMode[] = [];
    let ciRuns = 0;
    let asks = 0;
    let round = 0;

    hostedSession.setInteractionAdapter({
        requestInteraction: (/** @type {any} */ request) => {
            if (request.type === "select") asks += 1;
            return Promise.resolve({ outcome: "selected", value: "continue" });
        },
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 2,
        },
        supportsSemanticRepairHandoff: true,
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: () => {
                modes.push("verify");
                round += 1;
                return Promise.resolve(
                    reviewerMessages({
                        approved: false,
                        findings: [{ title: "Repair regression", origin: "repair_regression" }],
                    }),
                );
            },
        }),
        localCI: {
            run: () => {
                ciRuns += 1;
                return Promise.resolve({ kind: "completed", exitCode: 0, output: "" });
            },
        },
    });

    assertEquals(modes, ["verify"]);
    assertEquals(asks, 0);
    assertEquals(ciRuns, 0);
    assertEquals(round, 1);
    assertEquals(result.kind, "semantic_repair_handoff");
    assertEquals(result.semanticRepairHandoff?.semanticRound, 3);
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "implemented");
});

test("transcript provenance cannot waive production diff inspection", async () => {
    // A provenance label cannot substitute for actual diff read receipts.
    const { projectRoot, hostedSession } = await makeValidatedCiRun();
    const reviewPrompts: string[] = /** @type {string[]} */ [];
    let reviewCalls = 0;

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                reviewPrompts.push(opts.userRequest);
                reviewCalls += 1;
                return Promise.resolve(
                    /** @type {any} */ [
                        {
                            role: "toolResult",
                            toolName: "review_complete",
                            details: {
                                outcome: "approved",
                                approved: true,
                                feedback: "",
                                findings: [],
                                advisories: [],
                                provenance: "claude-cli-mcp",
                            },
                        },
                    ],
                );
            },
        }),
    });

    assertEquals(reviewCalls, 4);
    assertEquals(reviewPrompts[1].includes("Read every remaining diff chunk"), true);
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "implemented");

    // An otherwise identical result without provenance also requires actual reads.
    const second = await makeValidatedCiRun();
    let untrustedCalls = 0;
    await runValidationPhase({
        hostedSession: second.hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ _opts) => {
                untrustedCalls += 1;
                if (untrustedCalls === 1) {
                    return Promise.resolve<ScriptedMessage[]>([
                        {
                            role: "toolResult",
                            toolName: "review_complete",
                            details: {
                                outcome: "approved",
                                approved: true,
                                feedback: "",
                                findings: [],
                                advisories: [],
                            },
                        },
                    ]);
                }
                return Promise.resolve(reviewerMessages());
            },
        }),
    });
    assertEquals(untrustedCalls, 2);
    assertEquals((await checkoutPlanDocuments.open(second.projectRoot).load("p"))?.attrs.status, "reviewed");

    // The ledger rules remain authoritative for bridge-stamped results too: an
    // accepted verdict that leaves an open ledger identity unmentioned is nudged.
    const ledger: ReviewLedger = {
        sequence: 1,
        items: [
            {
                id: "R1-1",
                openedInRound: 1,
                resolvedInRound: null,
                title: "Missing guard",
                requirement: "Step 2",
                evidence: "file.js",
            },
        ],
    };
    const third = await makeValidatedCiRun({ validationSemanticRounds: 1 });
    third.hostedSession.setActiveExecutionWorkflow(
        /** @type {any} */ { ...third.hostedSession.getActiveExecutionWorkflow()!, reviewLedger: ledger },
    );
    const ledgerPrompts: string[] = /** @type {string[]} */ [];
    let ledgerCalls = 0;
    await runValidationPhase({
        hostedSession: third.hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 1,
        },
        semanticReviewPort: reviewPort({
            runIsolatedAgentSession: (/** @type {any} */ opts) => {
                ledgerPrompts.push(opts.userRequest);
                ledgerCalls += 1;
                if (ledgerCalls === 1) {
                    return Promise.resolve<ScriptedMessage[]>([
                        reviewerMessages()[0],
                        {
                            role: "toolResult",
                            toolName: "review_complete",
                            details: {
                                outcome: "approved",
                                approved: true,
                                feedback: "",
                                findings: [],
                                advisories: [],
                                provenance: "claude-cli-mcp",
                            },
                        },
                    ]);
                }
                return Promise.resolve(
                    reviewerMessages({
                        findings: [{ id: "R1-1", resolved: true, title: "Missing guard" }],
                    }),
                );
            },
        }),
    });
    assertEquals(ledgerCalls, 2);
    assertStringIncludes(ledgerPrompts[1], "Account for every open finding: R1-1");
    assertEquals((await checkoutPlanDocuments.open(third.projectRoot).load("p"))?.attrs.status, "reviewed");
});

test("a non-empty unreadable review patch fails before a Reviewer starts", async () => {
    const { hostedSession } = await makeValidatedCiRun();
    let reviewerCalls = 0;
    /** @type {import('./validation-types.ts').ValidationLoopArgs} */
    const args: ValidationLoopArgs = {
        ...UNEXPECTED_VALIDATION_PORTS,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        session: createValidationSessionPort(hostedSession, {
            semanticReviewPort: {
                runIsolatedAgentSession: () => {
                    reviewerCalls += 1;
                    return Promise.reject(new Error("An unreadable diff must not reach the Reviewer"));
                },
            },
        }),
    };
    try {
        const resolved = await resolvePhaseContext(args);
        if (resolved.kind !== "ok") throw new Error(`Review context blocked: ${resolved.result.reason}`);
        const result = await runReviewerRound(
            args,
            resolved.context,
            {
                semanticRound: 1,
                reviewLedger: createLedger(),
                repairBaselineTree: "",
                lastRepairReport: "",
            },
            "discovery",
            "diff --git workflow.js workflow.js\n+change\n",
        );
        assertEquals(result.kind, "failed");
        if (result.kind !== "failed") throw new Error("Expected review failure");
        assertStringIncludes(result.reason, "could not read the changed files");
        assertStringIncludes(result.reason, "The change was not approved");
        assertEquals(reviewerCalls, 0);
    } finally {
        hostedSession.dispose();
    }
});

test("Git prefix settings cannot let a list-only Reviewer approve unread changes", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun();
    await git(projectRoot, ["config", "diff.noprefix", "true"]);
    const prompts: string[] = [];
    try {
        await runValidationPhase({
            hostedSession,
            planName: "p",
            planContent: "# p",
            triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
            semanticReviewPort: {
                /** @param {import('@runwield/session-runtime/agent-workflow-step').IsolatedAgentSessionOptions} opts */
                runIsolatedAgentSession: async (opts: IsolatedAgentSessionOptions) => {
                    prompts.push(opts.userRequest);
                    if (prompts.length > 2) throw new Error("Review should finish after reading the missing bytes");
                    if (prompts.length === 1) {
                        // No auto-generated show calls: this Reviewer really tries to skip the read.
                        await executeWorkflowTestTools(opts, [
                            { name: "review_diff", arguments: { command: "list" } },
                            { name: "review_complete", arguments: { approved: true, findings: [] } },
                        ]);
                    } else {
                        assertStringIncludes(opts.userRequest, "Review is incomplete");
                        assertStringIncludes(opts.userRequest, "workflow.js");
                        await executeWorkflowTestTools(opts, [
                            { name: "review_diff", arguments: { command: "show", path: "workflow.js" } },
                            { name: "review_complete", arguments: { approved: true, findings: [] } },
                        ]);
                    }
                    return [];
                },
            },
        });
        assertEquals(prompts.length, 2);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "reviewed");
    } finally {
        hostedSession.dispose();
    }
});

test("verification of an empty repair patch requires no reads from the full patch", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun();
    const repairBaselineTree = await captureWorktreeTree(projectRoot);
    /** @type {import('./validation-types.ts').ValidationLoopArgs} */
    const args: ValidationLoopArgs = {
        ...UNEXPECTED_VALIDATION_PORTS,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", validationPhase: "semantic" },
        session: createValidationSessionPort(hostedSession, {
            semanticReviewPort: {
                runIsolatedAgentSession: async (opts) => {
                    await executeWorkflowTestTools(opts, [
                        { name: "review_diff", arguments: { command: "list", scope: "repair" } },
                        { name: "review_complete", arguments: { approved: true, findings: [] } },
                    ]);
                    return [];
                },
            },
        }),
    };
    try {
        const resolved = await resolvePhaseContext(args);
        if (resolved.kind !== "ok") throw new Error(`Review context blocked: ${resolved.result.reason}`);
        const result = await runReviewerRound(
            args,
            resolved.context,
            {
                semanticRound: 3,
                reviewLedger: createLedger(),
                repairBaselineTree,
                lastRepairReport: "No repair changes",
            },
            "verify",
            await getWorktreeReviewDiff(projectRoot, "main"),
        );
        assertEquals(result.kind, "complete");
    } finally {
        hostedSession.dispose();
    }
});

test("runValidationPhase offers Code Review after automatic semantic rounds", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 2 });
    const interactions = /** @type {any[]} */ [];

    hostedSession.setInteractionAdapter({
        requestInteraction: (/** @type {any} */ request) => {
            interactions.push(request);
            return Promise.resolve({ outcome: "selected", value: "code_review" });
        },
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 2,
        },
        supportsSemanticRepairHandoff: true,
        semanticReviewPort: roundLimitPort(),
        localCI: {
            run: () => Promise.resolve({ kind: "completed", exitCode: 0, output: "" }),
        },
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(interactions.length, 0);
    assertEquals(result.kind, "semantic_repair_handoff");
    assertEquals(result.semanticRepairHandoff?.semanticRound, 3);
    assertEquals(plan?.attrs.status, "implemented");
    assertEquals(plan?.attrs.humanReviewMode, null);
    assertEquals(plan?.attrs.humanReviewDecision, null);
});

test("Stop at the review round limit keeps the passing tests and the open findings", async () => {
    const { projectRoot, hostedSession } = await makeValidatedCiRun({ validationSemanticRounds: 2 });

    hostedSession.setInteractionAdapter({
        requestInteraction: (/** @type {any} */ request) =>
            Promise.resolve(
                request.type === "select" ? { outcome: "selected", value: "stop" } : { outcome: "canceled" },
            ),
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "implemented",
            validationPhase: "semantic",
            validationSemanticRounds: 2,
        },
        supportsSemanticRepairHandoff: true,
        semanticReviewPort: roundLimitPort(),
        localCI: {
            run: () => Promise.resolve({ kind: "completed", exitCode: 0, output: "" }),
        },
    });

    assertEquals(result.kind, "semantic_repair_handoff");
    assertStringIncludes(result.reason || "", "Dispatching repair");
    assertEquals(result.semanticRepairHandoff?.semanticRound, 3);
    // Semantic feedback reopens implementation; Runtime rolls to a repair segment and resumes validation after repair.
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "implemented");
});

test("a retained QUICK_FIX with an empty proposed patch still skips semantic review", async () => {
    const { withRetainedPlanFixture } = await import("../plans/testing/retained-plan-fixture.ts");
    const { makeRepo, createTestWorktreeAttempt } = await import("../project-runtime/testing/worktree-test-helpers.ts");
    const { seedPlan: savePlan } = await import("../plans/testing/plan-state-fixture.ts");
    const root = await makeRepo();
    await withRetainedPlanFixture(root, async () => {
        await savePlan(root, "p", "# Retained quick fix\n", { classification: "QUICK_FIX", status: "validated_ci" });
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "retained quick fix"]);
        const entry = await createTestWorktreeAttempt({ projectRoot: root, planName: "p" });
        const { hostedSession } = makeValidationUi();
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { classification: "QUICK_FIX", status: "validated_ci" },
            executionAgent: "engineer",
            projectRoot: root,
            executionCwd: entry.path,
            executionMode: "worktree",
            worktreeId: entry.id,
            worktreeBranch: entry.branch,
            worktreeBaseBranch: entry.baseBranch,
            worktreeBaseRef: entry.baseRef,
        });
        try {
            const result = await runValidationPhase({
                hostedSession,
                planName: "p",
                planContent: "# p",
                triageMeta: { classification: "QUICK_FIX", status: "validated_ci" },
                semanticReviewPort: reviewPort(),
            });
            assertEquals(
                (await checkoutPlanDocuments.open(entry.path).load("p"))?.attrs.status,
                "reviewed",
                JSON.stringify(result),
            );
        } finally {
            hostedSession.dispose();
        }
    });
});
