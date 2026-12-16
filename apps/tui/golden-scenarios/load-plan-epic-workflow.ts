/**
 * Composed Golden /load-plan journeys specific to PROJECT Epics.
 */

import { ok as assert } from "node:assert/strict";
import { assertEventIncludes, assertScreenIncludes } from "../testing/scenario-runner.ts";

interface InteractionRecord {
    interaction?: { value?: string | null };
    request?: { prompt?: string; options?: Array<{ value?: string }> };
}

interface CapturedPlan {
    name?: string;
    archived?: boolean;
    attrs?: { planId?: string; status?: string; classification?: string; parentPlan?: string; epicCompletionMode?: string } | null;
}

type EpicGoldenResult = Parameters<typeof assertEventIncludes>[0] & {
    state: Parameters<typeof assertEventIncludes>[0]["state"] & {
        scriptedInteractions?: InteractionRecord[];
        projectState?: { plans?: CapturedPlan[] };
    };
};

function optionValues(interaction: InteractionRecord | undefined): Set<string | undefined> {
    return new Set((interaction?.request?.options || []).map((option) => option.value));
}

function selectedInteraction(result: EpicGoldenResult, prompt: string, selected: string): InteractionRecord {
    const interaction = (result.state.scriptedInteractions || []).find(
        (entry) => String(entry.request?.prompt || "").includes(prompt) && entry.interaction?.value === selected,
    );
    assert(interaction, `Expected ${prompt} interaction selecting ${selected}.`);
    return interaction;
}

function assertExactOptions(interaction: InteractionRecord, expected: string[]) {
    const actual = [...optionValues(interaction)].filter((value): value is string => Boolean(value)).sort();
    assert(
        JSON.stringify(actual) === JSON.stringify([...expected].sort()),
        `Expected options ${expected.sort().join(", ")}; got ${actual.join(", ")}`,
    );
}

function planStatus(result: EpicGoldenResult, name: string): string {
    return result.state.projectState?.plans?.find((entry) => entry.name === name)?.attrs?.status || "";
}

const draftEpic = {
    planName: "draft-epic",
    text: "---\nclassification: PROJECT\ncomplexity: HIGH\nsummary: Draft Epic menu\naffectedPaths: []\nstatus: draft\n---\n# Draft Epic\n",
};

const decompositionEpic = {
    planName: "decomposition-epic",
    text: "---\nclassification: PROJECT\ncomplexity: HIGH\nsummary: Decomposition Epic menu\naffectedPaths: []\nstatus: ready_for_decomposition\n---\n# Decomposition Epic\n",
};

const readyEpic = {
    planName: "ready-epic",
    text: "---\nclassification: PROJECT\ncomplexity: HIGH\nsummary: Ready Epic menu\naffectedPaths: []\nstatus: ready_for_work\n---\n# Ready Epic\n",
};

const readyChild = {
    planName: "01-child",
    text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Ready child\naffectedPaths: []\nstatus: draft\nparentPlan: ready-epic\norder: 1\n---\n# Ready child\n",
};

const terminalChild = {
    planName: "01-child",
    text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Remaining terminal child\naffectedPaths: []\nstatus: draft\nparentPlan: terminal-epic\norder: 1\n---\n# Remaining child\n",
};

const menuCases = [
    {
        planName: "draft-epic",
        text: draftEpic.text,
        heading: "Draft Epic",
        options: ["view", "plan", "hold", "verify", "review", "edit", "close"],
    },
    {
        planName: "decomposition-epic",
        text: decompositionEpic.text,
        heading: "Decomposition Epic",
        options: ["view", "slicer", "architect_re_review", "hold", "verify", "review", "edit", "close"],
    },
    {
        planName: "ready-epic",
        text: readyEpic.text,
        heading: "Ready Epic",
        options: ["view", "children", "architect_re_review", "hold", "verify", "review", "edit", "close"],
    },
    {
        planName: "terminal-epic",
        heading: "Terminal Epic",
        text: "---\nclassification: PROJECT\nstatus: user_verified\n---\n# Terminal Epic\n",
        options: ["view", "children", "archive"],
    },
];

export const loadPlanEpicMenuOptionsScenario = {
    name: "load-plan-epic-menu-options-by-status",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 90000,
    initialPlans: [
        ...menuCases.map(({ planName, text }) => ({ planName, text })),
        { planName: "ready-child", text: readyChild.text },
        { planName: "terminal-child", text: terminalChild.text },
    ],
    scriptedInteractions: menuCases.map(({ planName }) => ({
        type: "select",
        promptIncludes: `Work on ${planName}`,
        value: "view",
    })),
    actions: menuCases.flatMap(({ planName, heading }) => [
        { type: "type", text: `/load-plan ${planName}` },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScreen", text: heading, timeoutMs: 15000 },
        { type: "waitForIdle", timeoutMs: 15000 },
    ]),
    assertions: [
        (result: EpicGoldenResult) => {
            for (const { planName, options } of menuCases) {
                assertExactOptions(selectedInteraction(result, `Work on ${planName}`, "view"), options);
            }
        },
    ],
};

export const loadPlanEpicSlicerScenario = {
    name: "load-plan-epic-opens-slicer",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 90000,
    initialPlans: [decompositionEpic],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on ", value: "slicer" },
        { type: "select", promptIncludes: "Work on ", value: "children" },
        { type: "select", promptIncludes: "Open child Plan", optionLabel: "Loaded Epic child" },
        { type: "select", promptIncludes: "Work on Loaded Epic child", value: "plan" },
    ],
    script: [
        {
            id: "loaded-epic-slicer-materializes-child",
            agent: "slicer",
            phase: "slicer",
            ordinal: 1,
            requiredTools: ["slicer_finalize_decomposition"],
            toolCalls: [
                {
                    name: "slicer_finalize_decomposition",
                    arguments: {
                        confirmation: "User chose Slicer from the loaded Epic menu.",
                        children: [
                            {
                                title: "Loaded Epic child",
                                order: 1,
                                summary: "Child created from /load-plan",
                                dependencies: [],
                                affectedPaths: [],
                                executionAgent: "engineer",
                                collaborationRecommendation: "autonomous",
                                content: "# Loaded Epic child\n",
                            },
                        ],
                    },
                },
            ],
        },
        {
            id: "loaded-epic-slicer-closes",
            agent: "slicer",
            phase: "slicer",
            ordinal: 2,
            text: "Loaded Epic decomposition completed.",
        },
        {
            id: "loaded-epic-child-planner",
            agent: "planner",
            phase: "plan_review",
            ordinal: 1,
            text: "Child planning resumed after Slicer.",
        },
    ],
    actions: [
        { type: "type", text: "/load-plan decomposition-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "decomposition-epic", statuses: ["in_progress"], timeoutMs: 60000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "type", text: "/load-plan decomposition-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScreen", text: "Child planning resumed after Slicer.", timeoutMs: 30000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        {
            type: "captureProjectState",
            planNames: ["decomposition-epic", "Loaded Epic child"],
        },
    ],
    assertions: [
        (result: EpicGoldenResult) => {
            assertEventIncludes(result, "runtime:agent:slicer");
            assertEventIncludes(result, "runtime:tool:start:slicer_finalize_decomposition");
            assertScreenIncludes(result, "Loaded Epic decomposition completed.");
            assertScreenIncludes(result, "Child planning resumed after Slicer.");
            assertEventIncludes(result, "runtime:agent:planner");
            assert(
                !`${result.screenText}\n${result.scrollbackText || ""}`.includes(
                    'Could not find agent def for "slicer"',
                ),
                "Child loading must not resolve Slicer through top-level Agent discovery.",
            );
            assert(planStatus(result, "decomposition-epic") === "in_progress", "Expected decomposed loaded Epic.");
            const child = result.state.projectState?.plans?.find(
                (entry) => entry.name === "Loaded Epic child",
            );
            assert(child?.attrs?.parentPlan && child.attrs.parentPlan === result.state.projectState?.plans?.[0]?.attrs?.planId, "Expected loaded Epic child parent metadata.");
        },
    ],
};

export const loadPlanEpicChildMenusScenario = {
    name: "load-plan-epic-child-list-view-back-and-next",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 60000,
    initialPlans: [
        readyEpic,
        {
            planName: "01-complete",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Completed child\naffectedPaths: []\nstatus: user_verified\nparentPlan: ready-epic\norder: 1\n---\n# Complete child\n",
        },
        {
            planName: "02-next",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Next child\naffectedPaths: []\nstatus: draft\nparentPlan: ready-epic\norder: 2\n---\n# Next child\n",
        },
    ],
    scriptedInteractions: [
        {type:"select",promptIncludes:"Work on ready-epic",value:"children"},
        {type:"select",promptIncludes:"Open child Plan",optionLabel:"01-complete"},
        {type:"select",promptIncludes:"Work on 01-complete",value:"view"},
        {type:"select",promptIncludes:"Work on ready-epic",value:"children"},
        {type:"select",promptIncludes:"Open child Plan",optionLabel:"02-next"},
        {type:"select",promptIncludes:"Work on 02-next",value:"view"},
    ],
    actions: ["Complete child","Next child"].flatMap(heading => [
        { type: "type", text: "/load-plan ready-epic" },
        {type: "enter"}, {type:"enter"},
        {type:"waitForScreen", text:heading,timeoutMs:15000},
        {type:"waitForIdle",timeoutMs:15000},
    ]),
    assertions: [
        (result: EpicGoldenResult) => {
            assertScreenIncludes(result, "Complete child");
            assertScreenIncludes(result, "Next child");
            assert(!optionValues(selectedInteraction(result, "Work on 01-complete","view")).has("plan"));
            assert(optionValues(selectedInteraction(result, "Work on 02-next","view")).has("plan"));
        }
    ]
};

export const loadPlanEpicDoneEnoughArchiveScenario = {
    name: "load-plan-epic-done-enough-and-archive",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 90000,
    initialPlans: [readyEpic, readyChild],
    scriptedInteractions: [
        {type:"select", promptIncludes:"Work on ready-epic", value:"close"},
        {type:"text", promptIncludes:"without verification", value:"The remaining work can wait."},
        {type:"select", promptIncludes:"Work on ready-epic", value:"archive"},
    ],
    actions: [
        { type: "type", text: "/load-plan ready-epic" },
        { type: "enter" },
        { type: "enter" },
        {
            type: "waitForPlanStatus",
            planName: "ready-epic",
            statuses: ["closed_without_verification"],
            timeoutMs: 30000,
        },
        { type: "waitForIdle", timeoutMs: 20000 },
        { type: "type", text: "/load-plan ready-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanAbsent", planName: "ready-epic", timeoutMs: 30000 },
        { type: "waitForScreen", text: "Archived ready-epic.", timeoutMs: 30000 },
        { type: "waitForIdle", timeoutMs: 20000 },
        { type: "captureProjectState", planNames: ["ready-epic", "01-child"] },
    ],
    assertions: [
        (result: EpicGoldenResult) => {
            assertScreenIncludes(result, "Archived ready-epic.");
            for (const name of ["ready-epic", "01-child"]) {
                const plan = result.state.projectState?.plans?.find((entry) => entry.name === name);
                assert(plan?.archived && plan.attrs?.planId, `Expected ${name} to be absent after Epic archive.`);
            }
        },
    ],
};

export const loadPlanEpicDirectReviewScenario = {
    name: "load-plan-epic-direct-review-approves-and-slices",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    reviewDecisions: [{ approved: true, feedback: "Direct Epic review approved.", approvalAction: "decompose" }],
    initialPlans: [draftEpic],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on ", value: "review" },
    ],
    script: [
        {
            id: "direct-review-epic-slicer-materializes-child",
            agent: "slicer",
            phase: "slicer",
            ordinal: 1,
            requiredTools: ["slicer_finalize_decomposition"],
            toolCalls: [
                {
                    name: "slicer_finalize_decomposition",
                    arguments: {
                        confirmation: "User approved direct Epic review and slice.",
                        children: [
                            {
                                title: "Direct review child",
                                order: 1,
                                summary: "Child created after direct Epic review",
                                dependencies: [],
                                affectedPaths: [],
                                executionAgent: "engineer",
                                collaborationRecommendation: "autonomous",
                                content: "# Direct review child\n",
                            },
                        ],
                    },
                },
            ],
        },
    ],
    actions: [
        { type: "type", text: "/load-plan draft-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "draft-epic", statuses: ["in_progress"], timeoutMs: 60000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["draft-epic", "Direct review child"] },
    ],
    assertions: [
        (result: EpicGoldenResult) => {
            assertExactOptions(selectedInteraction(result, "Work on draft-epic", "review"), menuCases[0].options);
            assertEventIncludes(result, "runtime:agent:slicer");
            assertEventIncludes(result, "runtime:tool:start:slicer_finalize_decomposition");
            assert(
                planStatus(result, "draft-epic") === "in_progress",
                "Expected direct reviewed Epic to be decomposed.",
            );
        },
    ],
};

export const loadPlanEpicDirectReviewFeedbackScenario = {
    name: "load-plan-epic-direct-review-feedback-to-architect",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    reviewDecisions: [
        { approved: false, feedback: "Revise the Epic architecture before decomposition." },
        { approved: true, feedback: "Revised Epic approved for later.", approvalAction: "save" },
    ],
    initialPlans: [draftEpic],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on ", value: "review" },
    ],
    script: [
        {
            id: "direct-review-feedback-architect-revises-epic",
            agent: "architect",
            phase: "plan_review",
            ordinal: 1,
            requiredTools: ["plan_written"],
            toolCalls: [{ name: "plan_written", arguments: { planName: "draft-epic" } }],
        },
    ],
    actions: [
        { type: "type", text: "/load-plan draft-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:agent:architect", timeoutMs: 60000 },
        { type: "waitForPlanStatus", planName: "draft-epic", statuses: ["ready_for_decomposition"], timeoutMs: 60000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["draft-epic"] },
    ],
    assertions: [
        (result: EpicGoldenResult) => {
            assertExactOptions(selectedInteraction(result, "Work on draft-epic", "review"), menuCases[0].options);
            assertEventIncludes(result, "runtime:agent:architect");
            assertEventIncludes(result, "runtime:tool:start:plan_written");
            assert(
                planStatus(result, "draft-epic") === "ready_for_decomposition",
                "Expected direct review feedback to return through Architect and approve for later.",
            );
        },
    ],
};

export const loadPlanEpicDirectReviewLaterScenario = {
    name: "load-plan-epic-direct-review-approves-for-later",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 90000,
    reviewDecisions: [{ approved: true, feedback: "Direct Epic review approved for later.", approvalAction: "save" }],
    initialPlans: [{ planName: "draft-epic", text: draftEpic.text }],
    scriptedInteractions: [{ type: "select", promptIncludes: "Work on draft-epic", value: "review" }],
    actions: [
        { type: "type", text: "/load-plan draft-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "draft-epic", statuses: ["ready_for_decomposition"], timeoutMs: 60000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["draft-epic"] },
    ],
    assertions: [
        (result: EpicGoldenResult) => {
            assertExactOptions(selectedInteraction(result, "Work on draft-epic", "review"), menuCases[0].options);
            assertEventIncludes(result, "interaction:PLAN_REVIEW:approved");
            assert(
                !result.events.some((event) => event.includes("runtime:agent:slicer")),
                "Approve for Later must not open Slicer.",
            );
            assert(planStatus(result, "draft-epic") === "ready_for_decomposition", "Expected Epic approved for later.");
        },
    ],
};

export const loadPlanEpicArchitectReviewScenario = {
    name: "load-plan-epic-architect-review-stays-separate",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    reviewDecisions: [{ approved: true, feedback: "Architect review approved for later.", approvalAction: "save" }],
    initialPlans: [draftEpic],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on draft-epic", value: "plan" },
    ],
    script: [
        {
            id: "load-plan-architect-review-writes-epic",
            agent: "architect",
            phase: "plan_review",
            ordinal: 1,
            requiredTools: ["plan_written"],
            toolCalls: [{ name: "plan_written", arguments: { planName: "draft-epic" } }],
        },
    ],
    actions: [
        { type: "type", text: "/load-plan draft-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:agent:architect", timeoutMs: 60000 },
        { type: "waitForPlanStatus", planName: "draft-epic", statuses: ["ready_for_decomposition"], timeoutMs: 60000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["draft-epic"] },
    ],
    assertions: [
        (result: EpicGoldenResult) => {
            assertExactOptions(selectedInteraction(result, "Work on draft-epic", "plan"), menuCases[0].options);
            assertEventIncludes(result, "runtime:agent:architect");
            assertEventIncludes(result, "runtime:tool:start:plan_written");
            assert(
                planStatus(result, "draft-epic") === "ready_for_decomposition",
                "Expected Architect review approval.",
            );
        },
    ],
};

export const loadPlanEpicArchitectReReviewScenario = {
    name: "load-plan-epic-send-back-discuss-approve-later-and-reload",
    composedTui: true,
    initialAgentName: "guide",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 120000,
    initialPlans: [decompositionEpic],
    reviewDecisions: [{ approved: true, feedback: "Architecture approved for later.", approvalAction: "save" }],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on ", value: "architect_re_review" },
        { type: "select", promptIncludes: "Work on ", value: "cancel" },
    ],
    script: [
        {
            id: "architect-discusses-sent-back-epic",
            agent: "architect",
            phase: "plan_review",
            ordinal: 1,
            text: "Architect is ready to discuss the sent-back Epic.",
        },
        {
            id: "architect-submits-sent-back-epic",
            agent: "architect",
            phase: "plan_review",
            ordinal: 2,
            requiredTools: ["plan_written"],
            toolCalls: [{ name: "plan_written", arguments: { planName: "decomposition-epic" } }],
        },
    ],
    actions: [
        { type: "type", text: "/load-plan decomposition-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScreen", text: "Architect is ready to discuss the sent-back Epic.", timeoutMs: 60000 },
        { type: "waitForPlanStatus", planName: "decomposition-epic", statuses: ["draft"], timeoutMs: 30000 },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "type", text: "The architecture is clear. Submit the Epic for approval." },
        { type: "enter" },
        {
            type: "waitForPlanStatus",
            planName: "decomposition-epic",
            statuses: ["ready_for_decomposition"],
            timeoutMs: 60000,
        },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "type", text: "/load-plan decomposition-epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions" },
        { type: "waitForIdle", timeoutMs: 30000 },
        { type: "captureProjectState", planNames: ["decomposition-epic"] },
    ],
    assertions: [
        (result: EpicGoldenResult) => {
            assertEventIncludes(result, "runtime:agent:architect");
            assertEventIncludes(result, "runtime:tool:start:plan_written");
            assertScreenIncludes(result, "Architect is ready to discuss the sent-back Epic.");
            const reloaded = selectedInteraction(result, "Work on ", "cancel");
            assert(optionValues(reloaded).has("slicer"), "Reapproved Epic must still offer Slicer.");
            assert(
                planStatus(result, "decomposition-epic") === "ready_for_decomposition",
                "Expected renewed approval.",
            );
            assert(
                !result.events.some((event) => event.includes("runtime:agent:slicer")),
                "Later must not start Slicer.",
            );
            assert(!result.events.some((event) => event.includes("runtime:agent:engineer")), "Never execute the Epic.");
        },
    ],
};

export const loadPlanEpicChildrenArchitectReReviewScenario = {
    ...loadPlanEpicArchitectReReviewScenario,
    name: "load-plan-epic-with-children-send-back-and-reapprove",
    initialPlans: [readyEpic, readyChild],
    script: loadPlanEpicArchitectReReviewScenario.script.map((turn) => ({
        ...turn,
        toolCalls: turn.toolCalls?.map((call) => ({ ...call, arguments: { planName: "ready-epic" } })),
    })),
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on ", value: "architect_re_review" },
        { type: "select", promptIncludes: "Work on ", value: "view" },
    ],
    actions: loadPlanEpicArchitectReReviewScenario.actions.map((action) => ({
        ...action,
        ...(action.text ? { text: action.text.replaceAll("decomposition-epic", "ready-epic") } : {}),
        ...(action.planName ? { planName: "ready-epic" } : {}),
        ...(action.planNames ? { planNames: ["ready-epic", "01-child"] } : {}),
    })),
    assertions: [
        (result: EpicGoldenResult) => {
            assertEventIncludes(result, "runtime:agent:architect");
            assertEventIncludes(result, "runtime:tool:start:plan_written");
            assertScreenIncludes(result, "Ready Epic");
            assert(
                planStatus(result, "ready-epic") === "ready_for_decomposition",
                "Children must not restore readiness automatically.",
            );
            assert(planStatus(result, "01-child") === "draft", "Keep the child unchanged.");
            assert(
                optionValues(selectedInteraction(result, "Work on ", "view")).has("slicer"),
                "Slicer remains available.",
            );
            assert(
                !result.events.some((event) => event.includes("runtime:agent:slicer")),
                "Later must not start Slicer.",
            );
        },
    ],
};

export const loadPlanEpicWorkflowScenarios = [
    loadPlanEpicArchitectReReviewScenario,
    loadPlanEpicChildrenArchitectReReviewScenario,
    loadPlanEpicMenuOptionsScenario,
    loadPlanEpicDirectReviewScenario,
    loadPlanEpicDirectReviewFeedbackScenario,
    loadPlanEpicDirectReviewLaterScenario,
    loadPlanEpicArchitectReviewScenario,
    loadPlanEpicSlicerScenario,
    loadPlanEpicChildMenusScenario,
    loadPlanEpicDoneEnoughArchiveScenario,
];
