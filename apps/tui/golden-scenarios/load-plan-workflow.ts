import { assertEquals } from "../../../test-support/assertions.ts";
/**
 * Golden /load-plan workflow scenarios.
 */

import { ok as assert } from "node:assert/strict";
import { assertEventIncludes, assertScreenIncludes } from "../testing/scenario-runner.ts";
import { assertsGoldenCoverage } from "../testing/portfolio-assertions.ts";
interface GoldenScenarioResult {
    name: string;
    state: Record<string, unknown> & { projectState?: CapturedProjectState };
    screenText: string;
    scrollbackText?: string;
    events: string[];
    actor: { consumed: string[]; remaining: string[] };
    artifactDir: string | null;
}

interface CapturedPlan {
    archived?: boolean;
    name?: string;
    attrs?: { status?: string; worktreeStatus?: string; planId?: string; failureReason?: string } | null;
    controllerState?: { completion?: { note?: string } | null; executionId?: string; validation?: { status: string } };
}

interface CapturedProjectState {
    runtimeSnapshot?: RuntimeSnapshotState | null;
    plans?: CapturedPlan[];
    registryEntries?: Array<{ status?: string; planName?: string; path?: string }>;
    nonTerminalRegistryEntries?: Array<{ status?: string; planName?: string }>;
    workRecordNames?: string[];
}

interface RuntimeSnapshotState {
    cwd?: string;
    activeAgent?: string;
    activeExecutionWorkflow?: { planName?: string; executionCwd?: string } | null;
}

function projectState(result: GoldenScenarioResult): CapturedProjectState {
    return result.state.projectState as CapturedProjectState;
}

function planStatus(result: GoldenScenarioResult, name: string): string {
    const plan = projectState(result).plans?.find((entry) => entry.name === name);
    return plan?.attrs?.status || "";
}

function recoveryOptionValues(result: GoldenScenarioResult, index = 0): Set<string | undefined> {
    const interactions = result.state.scriptedInteractions as
        Array<{ request?: { options?: Array<{ value?: string }> } }> | undefined;
    return new Set((interactions?.[index]?.request?.options || []).map((option) => option.value));
}

export const loadPlanActionsScenario = {
    name: "load-plan-hold-user-verify-actions",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 60000,
    coverage: ["workflow:load-plan", "durable:plan-lifecycle"],
    initialPlans: [
        {
            planName: "load-hold",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Hold through load-plan\naffectedPaths: []\nstatus: ready_for_work\n---\n# Hold\n",
        },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on load-hold", value: "hold" },
        { type: "text", promptIncludes: "Why are you putting this Plan on hold?", value: "Golden hold." },
        { type: "select", promptIncludes: "Work on load-hold", value: "resume" },
        { type: "select", promptIncludes: "Resume work on this Plan?", value: "resume" },
        { type: "select", promptIncludes: "Work on load-hold", value: "verify" },
        { type: "text", value: "Golden user verification work record." },
    ],
    actions: [
        { type: "type", text: "/load-plan load-hold" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions", remaining: 4 },
        { type: "waitForScreen", text: "Plan is now on_hold" },
        { type: "type", text: "/load-plan load-hold" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions" },
        { type: "waitForScreen", text: "Plan is now user_verified" },
        { type: "captureProjectState", planNames: ["load-hold"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan load-hold");
            assertScreenIncludes(result, "Plan is now on_hold");
            assertScreenIncludes(result, "Plan is now user_verified");
        }),
        assertsGoldenCoverage("durable:plan-lifecycle", (result: GoldenScenarioResult) => {
            assert(
                planStatus(result, "load-hold") === "user_verified",
                "Expected /load-plan hold/resume/user_verify to persist user_verified.",
            );
            const plan = projectState(result).plans?.find(({ name }) => name === "load-hold");
            assertEquals(plan?.controllerState?.completion?.note, "Golden user verification work record.");
        }),
    ],
};

export const loadPlanResetReviewArchiveScenario = {
    name: "load-plan-reset-review-and-archive-actions",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 150000,
    coverage: ["workflow:load-plan", "durable:plan-lifecycle"],
    reviewDecisions: [{ approved: true, feedback: "Re-review approved for later.", approvalAction: "save" }],
    script: [
        {
            id: "planner-handles-load-plan-re-review",
            agent: "planner",
            phase: "plan_review",
            ordinal: 1,
            requiredTools: ["plan_written"],
            toolCalls: [
                {
                    name: "plan_written",
                    arguments: {
                        planName: "re-review",
                    },
                },
            ],
        },
    ],
    initialPlans: [
        {
            planName: "reset-held",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Reset held\naffectedPaths: []\nstatus: on_hold\nheldFromStatus: ready_for_work\n---\n# Reset held\n",
        },
        {
            planName: "re-review",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Re-review\naffectedPaths: []\nstatus: ready_for_work\n---\n# Re-review\n",
        },
        {
            planName: "archive-me",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Archive me\naffectedPaths: []\nstatus: user_verified\n---\n# Archive me\n",
        },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on reset-held", value: "reset_draft" },
        { type: "select", promptIncludes: "Reset reset-held to draft", value: "confirm" },
        { type: "select", promptIncludes: "Work on re-review", value: "planner_re_review" },
        { type: "select", promptIncludes: "Work on archive-me", value: "archive" },
    ],
    actions: [
        { type: "type", text: "/load-plan reset-held" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "reset-held", statuses: ["draft"], timeoutMs: 20000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "type", text: "/load-plan re-review" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "re-review", statuses: ["approved"], timeoutMs: 20000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "type", text: "/load-plan archive-me" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScreen", text: "Archived archive-me.", timeoutMs: 15000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "captureProjectState", planNames: ["reset-held", "re-review", "archive-me"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan reset-held");
            assertEventIncludes(result, "terminal:type:/load-plan re-review");
            assertEventIncludes(result, "terminal:type:/load-plan archive-me");
            assertScreenIncludes(result, "Plan is now draft.");
            assertEventIncludes(result, "runtime:tool:start:plan_written");
            assertScreenIncludes(result, "Archived archive-me.");
        }),
        assertsGoldenCoverage("durable:plan-lifecycle", (result: GoldenScenarioResult) => {
            assert(
                planStatus(result, "reset-held") === "draft",
                `Expected reset-held to durably reset to draft; got ${planStatus(result, "reset-held")}`,
            );
            assert(
                planStatus(result, "re-review") === "approved",
                `Expected /load-plan planner re-review to save approval; got ${planStatus(result, "re-review")}`,
            );
            const archived = projectState(result).plans?.find((entry) => entry.name === "archive-me");
            assert(
                archived?.archived && archived.attrs?.planId,
                `Expected archive-me to be removed from active Plan storage; got ${JSON.stringify(archived?.attrs)}`,
            );
        }),
    ],
};

export const loadPlanCanceledExecutionThenPlannerReviewScenario = {
    name: "load-plan-cancel-stale-execution-then-planner-re-review",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    coverage: ["workflow:load-plan", "durable:plan-lifecycle"],
    reviewDecisions: [{ approved: true, feedback: "Re-review approved for later.", approvalAction: "save" }],
    script: [
        {
            id: "planner-reviews-after-canceled-execution",
            agent: "planner",
            phase: "plan_review",
            ordinal: 1,
            requiredTools: ["plan_written"],
            toolCalls: [
                {
                    name: "plan_written",
                    arguments: {
                        planName: "stale-then-review",
                    },
                },
            ],
        },
    ],
    committedProjectFiles: [{ path: "app.ts", text: "export const changedAfterPlanning = true;\n" }],
    initialPlans: [
        {
            planName: "stale-then-review",
            text: '---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Cancel stale execution then review\naffectedPaths:\n  - app.ts\nupdatedAt: "2020-01-01T00:00:00.000Z"\nstatus: ready_for_work\n---\n# Cancel stale execution then review\n',
        },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on stale-then-review", value: "execute" },
        { type: "select", promptIncludes: "The Plan changed after approval", value: "cancel" },
        { type: "select", promptIncludes: "Work on stale-then-review", value: "reset_draft" },
        { type: "select", promptIncludes: "Reset stale-then-review to draft", value: "confirm" },
        { type: "select", promptIncludes: "Work on stale-then-review", value: "plan" },
    ],
    actions: [
        { type: "savePlan", planName: "stale-then-review", text: "# Updated Plan\n\nReview the changed text." },
        { type: "type", text: "/load-plan stale-then-review" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "stale-then-review", statuses: ["on_hold"], timeoutMs: 20000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "captureProjectState", planNames: ["stale-then-review"], key: "afterExecutionCanceled" },
        { type: "type", text: "/load-plan stale-then-review" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "stale-then-review", statuses: ["draft"], timeoutMs: 20000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "type", text: "/load-plan stale-then-review" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "stale-then-review", statuses: ["approved"], timeoutMs: 20000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "captureProjectState", planNames: ["stale-then-review"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertScreenIncludes(result, "Plan is now draft.");
            assertEventIncludes(result, "runtime:tool:start:plan_written");
            const output = `${result.scrollbackText || ""}\n${result.screenText}`;
            assert(
                !output.includes("managed_operation_in_progress"),
                "Planner re-review must start after cancellation.",
            );
        }),
        assertsGoldenCoverage("durable:plan-lifecycle", (result: GoldenScenarioResult) => {
            const canceled = result.state.afterExecutionCanceled as CapturedProjectState;
            assertEquals(canceled.plans?.[0]?.attrs?.status, "on_hold");
            assertEquals(canceled.registryEntries?.length, 0);
            assert(
                planStatus(result, "stale-then-review") === "approved",
                `Expected the re-reviewed Plan to have new approval; got ${planStatus(result, "stale-then-review")}`,
            );
        }),
    ],
};

export const loadPlanInterruptedRecoveryScenario = {
    name: "load-plan-interrupted-child-recovery-options",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 90000,
    coverage: ["recovery:interrupted-execution", "recovery:load-plan-worktree"],
    script: [
        {
            id: "engineer-starts-child-without-completion",
            agent: "engineer",
            phase: "engineer",
            planName: "01-child",
            ordinal: 1,
            requiredTools: ["bash"],
            thinking: "Start the child in its real execution worktree, but do not call task_completed.",
            toolCalls: [{ name: "bash", arguments: { command: "printf interrupted > interrupted-child.txt" } }],
        },
        {
            id: "engineer-stops-before-task-completed",
            agent: "engineer",
            phase: "engineer",
            planName: "01-child",
            ordinal: 2,
            text: "Interrupted before task_completed.",
        },
    ],
    initialPlans: [
        {
            planName: "epic",
            text: "---\nclassification: PROJECT\ncomplexity: MEDIUM\nsummary: Interrupted Epic\naffectedPaths: []\nstatus: ready_for_decomposition\n---\n# Epic\n",
        },
        {
            planName: "01-child",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Interrupted child\naffectedPaths: []\nstatus: ready_for_work\nparentPlan: epic\norder: 1\n---\n# Child\n",
        },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on 01-child", value: "execute" },
        { type: "select", promptIncludes: "Work on epic", value: "children" },
        { type: "select", promptIncludes: "Open child Plan", optionLabel: "01-child" },
        { type: "select", promptIncludes: "Work on 01-child", value: "inspect" },
    ],
    actions: [
        { type: "type", text: "/load-plan 01-child" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:tool:start:bash", timeoutMs: 30000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "restartTui", initialAgentName: "guide" },
        { type: "type", text: "/load-plan epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions", timeoutMs: 30000 },
        { type: "waitForIdle", timeoutMs: 20000 },
        { type: "captureProjectState", planNames: ["01-child"] },
    ],
    assertions: [
        assertsGoldenCoverage("recovery:interrupted-execution", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "runtime:tool:start:bash");
            assertEventIncludes(result, "tui:restarted");
            assertScreenIncludes(result, "interrupted-child.txt");
            assertEquals(planStatus(result, "01-child"), "in_progress");
        }),
        assertsGoldenCoverage("recovery:load-plan-worktree", (result: GoldenScenarioResult) => {
            const childOptions = recoveryOptionValues(result, 1);
            assert(childOptions.has("children"), `Expected active child choice; got ${[...childOptions].join(", ")}`);
            const planRecoveryOptions = recoveryOptionValues(result, 3);
            for (const expected of ["inspect", "reset_worktree", "execute", "review", "verify", "hold", "close"]) {
                assert(
                    planRecoveryOptions.has(expected),
                    `Expected interrupted child Plan Recovery option ${expected}; got ${[...planRecoveryOptions].join(
                        ", ",
                    )}`,
                );
            }
            assert(
                !result.screenText.includes("No execution baseline tree is recorded") &&
                    !result.screenText.includes("Plan changed underneath"),
                "Expected current active-worktree recovery options without stale snapshot/precondition text.",
            );
        }),
    ],
};

export const loadPlanWorktreeInspectResetScenario = {
    name: "load-plan-worktree-recovery-inspect-and-reset",
    globalSettings: { defaultProvider: "golden", defaultModel: "faux", codereview: "none" },
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 240000,
    coverage: ["recovery:load-plan-worktree"],
    committedProjectFiles: [
        { path: ".wld/settings.json", text: `${JSON.stringify({ verification_command: "true" }, null, 4)}\n` },
    ],
    script: [
        {
            id: "engineer-writes-implementation-after-baseline-reset",
            agent: "engineer",
            phase: "engineer",
            planName: "recover-reset",
            ordinal: 1,
            requiredTools: ["bash"],
            toolCalls: [
                {
                    name: "bash",
                    arguments: { command: "test ! -e before-reset.txt && printf after-reset > recover-reset.txt" },
                },
            ],
        },
        {
            id: "engineer-completes-after-baseline-reset",
            agent: "engineer",
            phase: "engineer",
            planName: "recover-reset",
            ordinal: 2,
            requiredTools: ["task_completed"],
            toolCalls: [{ name: "task_completed", arguments: { message: "- Completed after recovery reset." } }],
        },
        {
            id: "reviewer-approves-recover-reset-after-recreate",
            agent: "reviewer",
            phase: "semantic_review",
            planName: "recover-reset",
            ordinal: 1,
            requiredTools: ["review_diff", "review_complete"],
            toolCalls: [
                { name: "review_diff", arguments: { command: "list" } },
                { name: "review_diff", arguments: { command: "show", path: "recover-reset.txt" } },
                { name: "review_complete", arguments: { approved: true, feedback: "Recovery reset approved." } },
            ],
        },
    ],
    initialPlans: [
        {
            planName: "recover-reset",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Reset recovery\naffectedPaths: []\nstatus: ready_for_work\nplanId: recover-reset-plan\n---\n# Recover reset\n",
        },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on recover-reset", value: "inspect" },
        { type: "select", promptIncludes: "Work on recover-reset", value: "reset_worktree" },
        { type: "select", promptIncludes: "Reset recover-reset's execution worktree", value: "cancel" },
        { type: "select", promptIncludes: "Work on recover-reset", value: "inspect" },
        { type: "select", promptIncludes: "Work on recover-reset", value: "reset_worktree" },
        { type: "select", promptIncludes: "Reset recover-reset's execution worktree", value: "confirm" },
        { type: "select", promptIncludes: "Work on recover-reset", value: "execute" },
    ],
    actions: [
        {
            type: "seedActiveWorktree",
            planName: "recover-reset",
            files: [{ path: "before-reset.txt", text: "old attempt" }],
        },
        { type: "captureProjectState", planNames: ["recover-reset"], key: "beforeWorktreeReset" },
        { type: "type", text: "/load-plan recover-reset" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions", remaining: 6, timeoutMs: 15000 },
        { type: "waitForScreen", text: "before-reset.txt", timeoutMs: 15000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "type", text: "/load-plan recover-reset" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions", remaining: 4, timeoutMs: 15000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "captureProjectState", planNames: ["recover-reset"], key: "afterCanceledWorktreeReset" },
        {
            type: "captureProjectFileText",
            executionPlanName: "recover-reset",
            path: "before-reset.txt",
            key: "afterCanceledWorktreeResetText",
        },
        { type: "type", text: "/load-plan recover-reset" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions", remaining: 3, timeoutMs: 15000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "type", text: "/load-plan recover-reset" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScreen", text: "The execution worktree is back at its saved baseline.", timeoutMs: 15000 },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "type", text: "/load-plan recover-reset" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:tool:start:task_completed", timeoutMs: 60000 },
        // Completion starts CI and AI review; publication gets its own wait after their handoff.
        { type: "waitForEvent", event: "runtime:tool:end:review_complete", timeoutMs: 60000 },
        {
            type: "waitForPlanStatus",
            planName: "recover-reset",
            statuses: ["verified"],
            timeoutMs: 60000,
        },
        { type: "captureProjectState", planNames: ["recover-reset"] },
    ],
    assertions: [
        assertsGoldenCoverage("recovery:load-plan-worktree", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "project:worktree-seeded:recover-reset");
            assertScreenIncludes(result, "The execution worktree is back at its saved baseline.");
            assertEventIncludes(result, "runtime:tool:result:bash:ok");
            assertEventIncludes(result, "runtime:tool:start:task_completed");
            const before = (result.state.beforeWorktreeReset as CapturedProjectState).plans?.[0]?.controllerState
                ?.executionId;
            const canceled = (result.state.afterCanceledWorktreeReset as CapturedProjectState).plans?.[0]
                ?.controllerState?.executionId;
            assert(before);
            assertEquals(canceled, before);
            assertEquals(result.state.afterCanceledWorktreeResetText, "old attempt");
            assert(projectState(result).plans?.[0]?.controllerState?.executionId !== before);
            assert(
                planStatus(result, "recover-reset") === "verified",
                `Expected recovery reset to re-run and validate the Plan; got ${planStatus(result, "recover-reset")}`,
            );
            assert(
                (projectState(result).nonTerminalRegistryEntries || []).length === 0,
                `Expected recovery reset completion to drain live registry entries; got ${JSON.stringify(
                    projectState(result).nonTerminalRegistryEntries || [],
                )}`,
            );
        }),
    ],
};

export const loadPlanAbandonProgressScenario = {
    name: "load-plan-abandon-worktree-shows-progress",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    coverage: ["block:abandon-progress", "recovery:load-plan-worktree"],
    initialPlans: [
        {
            planName: "recover-abandon",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Abandon recovery\naffectedPaths: []\nstatus: ready_for_work\nplanId: recover-abandon-plan\n---\n# Recover abandon\n",
        },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on recover-abandon", value: "close" },
        {
            type: "text",
            promptIncludes: "Why are you closing this Plan without verification?",
            value: "Preserve unfinished work.",
        },
    ],
    actions: [
        {
            type: "seedActiveWorktree",
            planName: "recover-abandon",
            files: [{ path: "unfinished.txt", text: "Keep this work." }],
        },
        { type: "type", text: "/load-plan recover-abandon" },
        { type: "enter" },
        { type: "enter" },
        {
            type: "waitForPlanStatus",
            planName: "recover-abandon",
            statuses: ["closed_without_verification"],
            timeoutMs: 20000,
        },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "captureProjectState", planNames: ["recover-abandon"] },
    ],
    assertions: [
        assertsGoldenCoverage("block:abandon-progress", (result: GoldenScenarioResult) => {
            assertScreenIncludes(result, "Plan is now closed_without_verification.");
        }),
        assertsGoldenCoverage("recovery:load-plan-worktree", (result: GoldenScenarioResult) => {
            assertEquals(planStatus(result, "recover-abandon"), "closed_without_verification");
            assert(
                projectState(result).registryEntries?.find(({ planName }) => planName === "recover-abandon")?.path,
                "Abandonment must preserve the checkout containing unfinished work.",
            );
        }),
    ],
};

export const loadPlanImplementedFollowUpRepaintsScenario = {
    name: "load-plan-implemented-follow-up-repaints-execution-session",
    composedTui: true,
    globalSettings: { defaultProvider: "golden", defaultModel: "faux", codereview: "none" },
    initialAgentName: "guide",
    terminal: { columns: 120, rows: 34 },
    timeoutMs: 150000,
    coverage: ["recovery:load-plan-worktree", "durable:session-replaced", "workflow:follow-up-validation"],
    committedProjectFiles: [
        { path: ".wld/settings.json", text: `${JSON.stringify({ verification_command: "true" }, null, 4)}\n` },
    ],
    script: [
        {
            id: "engineer-completes-follow-up-repaint",
            agent: "engineer",
            phase: "engineer",
            planName: "follow-up-repaint",
            ordinal: 1,
            requiredTools: ["bash", "task_completed"],
            toolCalls: [
                { name: "bash", arguments: { command: "printf follow-up > follow-up-repaint-validation.txt" } },
                { name: "task_completed", arguments: { message: "- Completed follow-up validation trigger." } },
            ],
        },
        {
            id: "engineer-closes-follow-up-repaint",
            agent: "engineer",
            phase: "engineer",
            planName: "follow-up-repaint",
            ordinal: 2,
            text: "Follow-up completed.",
        },
        {
            id: "reviewer-approves-follow-up-repaint",
            agent: "reviewer",
            phase: "semantic_review",
            planName: "follow-up-repaint",
            ordinal: 1,
            requiredTools: ["review_diff", "review_complete"],
            toolCalls: [
                { name: "review_diff", arguments: { command: "list" } },
                { name: "review_diff", arguments: { command: "show", path: "follow-up-repaint.txt" } },
                { name: "review_diff", arguments: { command: "show", path: "follow-up-repaint-validation.txt" } },
                { name: "review_complete", arguments: { approved: true, feedback: "Follow-up approved." } },
            ],
        },
    ],
    initialPlans: [
        {
            planName: "follow-up-repaint",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Follow up repaint\naffectedPaths: []\nstatus: ready_for_work\nplanId: follow-up-repaint-plan\nhumanReviewMode: none\nhumanReviewDecision: not_required\n---\n# Follow up repaint\n",
        },
    ],
    scriptedInteractions: [{ type: "select", promptIncludes: "Work on follow-up-repaint", value: "follow_up" }],
    actions: [
        {
            type: "seedActiveWorktree",
            planName: "follow-up-repaint",
            status: "implemented",
            attrs: {
                executionMode: "worktree",
                humanReviewMode: "none",
                humanReviewDecision: "not_required",
            },
            files: [{ path: "follow-up-repaint.txt", text: "implemented\n" }],
        },
        { type: "type", text: "/load-plan follow-up-repaint" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:session-replaced:execution_follow_up", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["follow-up-repaint"], key: "afterFollowUpReplacement" },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "type", text: "Please finish the follow-up." },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:tool:start:task_completed", timeoutMs: 60000 },
        { type: "waitForRemotePlanStatus", planName: "follow-up-repaint", statuses: ["verified"], timeoutMs: 90000 },
        { type: "waitForIdle", timeoutMs: 90000 },
        { type: "captureProjectState", planNames: ["follow-up-repaint"] },
    ],
    assertions: [
        assertsGoldenCoverage("recovery:load-plan-worktree", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan follow-up-repaint");
            assertEventIncludes(result, "runtime:session-replaced:execution_follow_up");
            assertEventIncludes(result, "runtime:tool:start:task_completed");
            assertScreenIncludes(result, "follow-up-repaint");
        }),
        assertsGoldenCoverage("durable:session-replaced", (result: GoldenScenarioResult) => {
            const replacementState = result.state.afterFollowUpReplacement as CapturedProjectState | undefined;
            const snapshot = replacementState?.runtimeSnapshot;
            const entry = replacementState?.registryEntries?.find(
                (candidate) => candidate.planName === "follow-up-repaint",
            );
            assert(entry?.path, "Expected the seeded worktree registry entry to record its path.");
            assertEquals(snapshot?.cwd, entry.path);
            assertEquals(snapshot?.activeExecutionWorkflow?.planName, "follow-up-repaint");
            assertEquals(planStatus(result, "follow-up-repaint"), "verified");
        }),
        assertsGoldenCoverage("workflow:follow-up-validation", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "runtime:tool:start:task_completed");
            assertEventIncludes(result, "publication:remote-plan-status:follow-up-repaint:verified");
            assertEquals(planStatus(result, "follow-up-repaint"), "verified");
        }),
    ],
};

export const loadPlanContinueUsesExecutionPlanAuthorityScenario = {
    // This scenario isolates automated delivery; human policy gates have dedicated journeys.
    globalSettings: { defaultProvider: "golden", defaultModel: "faux", codereview: "none" },
    name: "load-plan-continue-uses-execution-plan-authority",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 150000,
    coverage: ["workflow:load-plan", "recovery:load-plan-worktree"],
    committedProjectFiles: [
        { path: ".wld/settings.json", text: `${JSON.stringify({ verification_command: "true" }, null, 4)}\n` },
    ],
    script: [
        {
            id: "engineer-continues-authoritative-worktree",
            agent: "engineer",
            phase: "engineer",
            planName: "continue-authority",
            ordinal: 1,
            requiredTools: ["bash", "task_completed"],
            toolCalls: [
                { name: "bash", arguments: { command: "printf resumed > continue-authority.txt" } },
                { name: "task_completed", arguments: { message: "- Continued the existing worktree." } },
            ],
        },
        {
            id: "engineer-closes-authoritative-worktree",
            agent: "engineer",
            phase: "engineer",
            planName: "continue-authority",
            ordinal: 2,
            text: "Existing worktree continued.",
        },
        {
            id: "reviewer-approves-authoritative-worktree",
            agent: "reviewer",
            phase: "semantic_review",
            planName: "continue-authority",
            ordinal: 1,
            requiredTools: ["review_diff", "review_complete"],
            toolCalls: [
                { name: "review_diff", arguments: { command: "list" } },
                { name: "review_diff", arguments: { command: "show", path: "continue-authority.txt" } },
                { name: "review_complete", arguments: { approved: true, feedback: "Continuation approved." } },
            ],
        },
    ],
    initialPlans: [
        {
            planName: "continue-authority",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Continue from the execution Plan\naffectedPaths: []\nstatus: ready_for_work\nplanId: continue-authority-plan\n---\n# Continue authority\n",
        },
    ],
    scriptedInteractions: [{ type: "select", promptIncludes: "Work on continue-authority", value: "execute" }],
    actions: [
        {
            type: "seedActiveWorktree",
            planName: "continue-authority",
            status: "in_progress",
            attrs: {
                executionMode: "worktree",
                humanReviewMode: "none",
                humanReviewDecision: "not_required",
            },
        },
        {
            type: "writeProjectFile",
            path: "docs/plans/continue-authority.md",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Main checkout edit\naffectedPaths: []\nstatus: draft\nplanId: continue-authority-plan\n---\n# Main checkout edit\n\nKeep this local text.\n",
        },
        { type: "captureProjectState", planNames: ["continue-authority"], key: "beforeContinuation" },
        { type: "type", text: "/load-plan continue-authority" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:tool:start:task_completed", timeoutMs: 25000 },
        { type: "waitForRemotePlanStatus", planName: "continue-authority", statuses: ["verified"], timeoutMs: 90000 },
        { type: "waitForIdle", timeoutMs: 90000 },
        { type: "captureProjectState", planNames: ["continue-authority"] },
        {
            type: "captureProjectFileText",
            path: "docs/plans/continue-authority.md",
            key: "primaryPlanAfterExecutionAuthority",
        },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "project:worktree-seeded:continue-authority:in_progress");
            assertEventIncludes(result, "runtime:tool:start:task_completed");
            assert(
                !`${result.scrollbackText || ""}\n${result.screenText}`.includes("Plan text in the main checkout"),
                "The primary document is not execution authority and must not produce a mismatch warning.",
            );
            assertScreenIncludes(result, "continue-authority · in progress");
            assert(
                typeof result.state.primaryPlanAfterExecutionAuthority === "string" &&
                    result.state.primaryPlanAfterExecutionAuthority.includes("Keep this local text."),
                "Expected remote publication to leave the edited main-checkout Plan intact.",
            );
            assert(
                !`${result.scrollbackText || ""}\n${result.screenText}`.includes("old status data"),
                "Continuation must not expose a mismatch between the primary and execution Plan copies.",
            );
        }),
        assertsGoldenCoverage("recovery:load-plan-worktree", (result: GoldenScenarioResult) => {
            const captured = projectState(result);
            const before = (result.state.beforeContinuation as CapturedProjectState).plans?.[0]?.controllerState;
            assert(before?.executionId);
            assertEquals(captured.plans?.[0]?.controllerState?.executionId, before.executionId);
            assertEquals(planStatus(result, "continue-authority"), "verified");
            assert(
                (captured.nonTerminalRegistryEntries || []).length === 0,
                "Expected the continued worktree to publish and leave no live attempt.",
            );
        }),
    ],
};

export const loadPlanMalformedFrontMatterScenario = {
    name: "load-plan-malformed-front-matter-fails-closed",

    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 20000,
    coverage: ["recovery:malformed-plan-front-matter"],
    actions: [
        { type: "type", text: "/load-plan broken" },
        {
            type: "writeProjectFile",
            path: "docs/plans/broken.md",
            text: "---\nclassification: [PLANNED_CHANGE\nstatus: draft\n---\n# Broken\n",
        },
        { type: "captureProjectFileText", path: "docs/plans/broken.md", key: "brokenPlanTextBefore" },
        { type: "enter" },
        { type: "enter" },
        { type: "sleep", ms: 1000 },
        { type: "waitForIdle", timeoutMs: 10000 },
        { type: "captureProjectFileText", path: "docs/plans/broken.md", key: "brokenPlanTextAfter" },
        { type: "captureProjectState", planNames: ["broken"] },
    ],
    assertions: [
        assertsGoldenCoverage("recovery:malformed-plan-front-matter", (result: GoldenScenarioResult) => {
            assert(
                `${result.scrollbackText || ""}\n${result.screenText}`.includes("Document not found: broken"),
                "The malformed checkout file must not resolve as a saved Plan.",
            );
            assert(
                result.state.brokenPlanTextBefore === result.state.brokenPlanTextAfter,
                "Malformed Plan content must remain unchanged after /load-plan failure.",
            );
            const captured = projectState(result);
            assert(
                captured.plans?.[0]?.attrs === undefined,
                "Malformed Plan must not be parsed as a mutated lifecycle Plan.",
            );
            assert(
                (captured.registryEntries || []).length === 0,
                "Malformed Front Matter must not write registry entries.",
            );
            assert(
                (captured.workRecordNames || []).length === 0,
                "Malformed Front Matter must not write Work Records.",
            );
        }),
    ],
};

export const loadPlanValidateWithoutCustomChecksScenario = {
    name: "load-plan-validate-without-custom-checks-reaches-semantic-failure",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    coverage: ["workflow:load-plan", "recovery:workflow-validation"],
    committedProjectFiles: [
        { path: ".wld/settings.json", text: `${JSON.stringify({ verification_command: "true" }, null, 4)}\n` },
    ],
    initialPlans: [
        {
            planName: "no-custom-checks",
            text: "---\nplanId: no-custom-checks-plan\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Validation without custom checks\naffectedPaths: []\nstatus: draft\n---\n# Validate without custom checks\n",
        },
    ],
    scriptedInteractions: [{ type: "select", promptIncludes: "Work on no-custom-checks", value: "validate" }],
    actions: [
        {
            type: "seedActiveWorktree",
            planName: "no-custom-checks",
            status: "implemented",
            attrs: { executionMode: "worktree" },
        },
        { type: "type", text: "/load-plan no-custom-checks" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScreen", text: "The execution worktree has no implementation diff.", timeoutMs: 15000 },
        { type: "waitForIdle", timeoutMs: 90000 },
        { type: "captureProjectState", planNames: ["no-custom-checks"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan no-custom-checks");
            assertScreenIncludes(result, "The execution worktree has no implementation diff.");
        }),
        assertsGoldenCoverage("recovery:workflow-validation", (result: GoldenScenarioResult) => {
            const plan = projectState(result).plans?.find((entry) => entry.name === "no-custom-checks");
            assert(plan?.attrs?.status === "implemented");
            assertEquals(plan?.controllerState?.validation?.status, "pending");
        }),
    ],
};

export const loadPlanValidateAfterLostCiRepairScenario = {
    name: "load-plan-validate-after-lost-ci-repair-reruns-ci",
    composedTui: true,
    globalSettings: { defaultProvider: "golden", defaultModel: "faux", codereview: "none" },
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    coverage: ["workflow:load-plan", "recovery:workflow-validation"],
    committedProjectFiles: [
        {
            path: ".wld/settings.json",
            text: `${JSON.stringify({ verification_command: "test -f recovered-ci.txt" }, null, 4)}\n`,
        },
    ],
    initialPlans: [
        {
            planName: "lost-ci-repair",
            text: "---\nplanId: lost-ci-repair-plan\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Validation after a lost CI repair\naffectedPaths: []\nstatus: draft\n---\n# Validate after a lost CI repair\n",
        },
    ],
    script: [
        {
            id: "repair-engineer-restores-file-checked-by-ci",
            agent: "engineer",
            phase: "engineer",
            ordinal: 1,
            requiredTools: ["bash"],
            toolCalls: [{ name: "bash", arguments: { command: "printf recovered > recovered-ci.txt" } }],
        },
        {
            id: "repair-engineer-finishes-interrupted-ci-repair",
            agent: "engineer",
            phase: "engineer",
            ordinal: 2,
            requiredTools: ["task_completed"],
            toolCalls: [{ name: "task_completed", arguments: { message: "Restored the file checked by CI." } }],
        },
        {
            id: "reviewer-reads-recovered-code",
            agent: "reviewer",
            phase: "semantic_review",
            ordinal: 1,
            requiredTools: ["review_diff", "review_complete"],
            toolCalls: [
                { name: "review_diff", arguments: { command: "show", path: "recovered-ci.txt" } },
                { name: "review_complete", arguments: { approved: true } },
            ],
        },
    ],
    scriptedInteractions: [{ type: "select", promptIncludes: "Work on lost-ci-repair", value: "validate" }],
    actions: [
        // The process that dispatched the CI repair ended before the repair
        // reported back, so the checkpoint still waits for that repair.
        {
            type: "seedActiveWorktree",
            planName: "lost-ci-repair",
            status: "implemented",
            rememberedValidationPhase: "mechanical",
            interruptedCiRepair: true,
            attrs: { executionMode: "worktree" },
        },
        { type: "type", text: "/load-plan lost-ci-repair" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "lost-ci-repair", statuses: ["verified"], timeoutMs: 25000 },
        { type: "waitForIdle", timeoutMs: 90000 },
        { type: "captureProjectState", planNames: ["lost-ci-repair"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            const transcript = `${result.scrollbackText || ""}\n${result.screenText}`;
            assertEventIncludes(result, "terminal:type:/load-plan lost-ci-repair");
            assertEventIncludes(result, "runtime:tool:start:task_completed");
            assertEventIncludes(result, "runtime:tool:start:review_complete");
            assert(!transcript.includes("The check stopped. Your work is safe. Try again."));
        }),
        assertsGoldenCoverage("recovery:workflow-validation", (result: GoldenScenarioResult) => {
            const plan = projectState(result).plans?.find((entry) => entry.name === "lost-ci-repair");
            assertEquals(plan?.attrs?.status, "verified");
            assertEquals(plan?.controllerState?.validation?.status, "passed");
        }),
    ],
};

export const loadPlanDirectReviewScenario = {
    name: "load-plan-direct-review-from-draft",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 90000,
    coverage: ["workflow:load-plan", "durable:plan-lifecycle"],
    reviewDecisions: [{ approved: true, feedback: "Direct review approved for later.", approvalAction: "save" }],
    initialPlans: [
        {
            planName: "direct-review",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Direct review\naffectedPaths: []\nstatus: draft\n---\n# Direct review\n",
        },
    ],
    scriptedInteractions: [{ type: "select", promptIncludes: "Work on direct-review", value: "review" }],
    actions: [
        { type: "type", text: "/load-plan direct-review" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "direct-review", statuses: ["approved"], timeoutMs: 60000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["direct-review"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan direct-review");
            assertEventIncludes(result, "interaction:PLAN_REVIEW:approved");
            assert(
                !result.events.some((event) => event.includes("runtime:tool:start:plan_written")),
                "Direct review must not start Planner and plan_written before opening review.",
            );
        }),
        assertsGoldenCoverage("durable:plan-lifecycle", (result: GoldenScenarioResult) => {
            assert(
                planStatus(result, "direct-review") === "approved",
                `Expected direct review to leave approved; got ${planStatus(result, "direct-review")}`,
            );
        }),
    ],
};

export const loadPlanDirectReviewRunScenario = {
    name: "load-plan-direct-review-approves-and-runs",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    coverage: ["workflow:load-plan", "durable:plan-lifecycle"],
    reviewDecisions: [{ approved: true, feedback: "Direct review approved to run.", approvalAction: "run" }],
    initialPlans: [
        {
            planName: "direct-review-run",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Direct review run\naffectedPaths: []\nstatus: draft\n---\n# Direct review run\n",
        },
    ],
    scriptedInteractions: [{ type: "select", promptIncludes: "Work on direct-review-run", value: "review" }],
    script: [
        {
            id: "direct-review-run-engineer-completes",
            agent: "engineer",
            phase: "engineer",
            ordinal: 1,
            requiredTools: ["task_completed"],
            toolCalls: [{ name: "task_completed", arguments: { message: "- direct run complete" } }],
        },
    ],
    actions: [
        { type: "type", text: "/load-plan direct-review-run" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:tool:start:task_completed", timeoutMs: 20000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["direct-review-run"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan direct-review-run");
            assertEventIncludes(result, "runtime:agent:plan-engineer");
            assertEventIncludes(result, "runtime:tool:start:task_completed");
            assert(
                !result.events.some((event) => event.includes("runtime:tool:start:plan_written")),
                "Direct review Approve & Run must not start Planner before execution.",
            );
        }),
        assertsGoldenCoverage("durable:plan-lifecycle", (result: GoldenScenarioResult) => {
            assert(
                planStatus(result, "direct-review-run") !== "draft",
                `Expected direct review run to move out of draft; got ${planStatus(result, "direct-review-run")}`,
            );
        }),
    ],
};

export const loadPlanReadOnlyPickerScenario = {
    name: "load-plan-picker-cancel-preserves-project",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 20000,
    coverage: ["workflow:load-plan"],
    initialPlans: [{ planName: "plain", text: "# Plain user-authored Plan\n" }],
    scriptedInteractions: [{ type: "select", promptIncludes: "Load Plan", value: null }],
    actions: [
        // The harness enters runtime storage at startup. Model a subsequent user
        // edit so that another implicit runtime entry cannot hide behind that setup.
        { type: "writeProjectFile", path: ".gitignore", text: "# User-owned Git settings\n" },
        { type: "captureProjectFileText", path: ".gitignore", key: "ignoreBeforePicker" },
        { type: "type", text: "/load-plan" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForIdle", timeoutMs: 10000 },
        { type: "captureProjectFileText", path: ".gitignore", key: "ignoreAfterPicker" },
        { type: "assertOnlyProjectChanges", paths: [".gitignore"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:load-plan", (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan");
            assertEquals(result.state.ignoreAfterPicker, result.state.ignoreBeforePicker);
            assertEquals(recoveryOptionValues(result).size, 1);
            assertEquals(result.actor.consumed, []);
            assert(!result.screenText.includes("Error:"));
            assert(!result.screenText.includes("Plan loaded:"));
        }),
    ],
};

export const loadPlanWorkflowScenarios = [
    loadPlanReadOnlyPickerScenario,
    loadPlanActionsScenario,
    loadPlanDirectReviewScenario,
    loadPlanDirectReviewRunScenario,
    loadPlanResetReviewArchiveScenario,
    loadPlanCanceledExecutionThenPlannerReviewScenario,
    loadPlanInterruptedRecoveryScenario,
    loadPlanWorktreeInspectResetScenario,
    loadPlanAbandonProgressScenario,
    loadPlanImplementedFollowUpRepaintsScenario,
    loadPlanContinueUsesExecutionPlanAuthorityScenario,
    loadPlanMalformedFrontMatterScenario,
    loadPlanValidateWithoutCustomChecksScenario,
    loadPlanValidateAfterLostCiRepairScenario,
];
