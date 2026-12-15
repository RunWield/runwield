import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
/**
 * @module apps/tui/golden-scenarios/project-workflow
 * Composed Golden PROJECT workflow scenarios.
 */

import { ok as assert } from "node:assert/strict";
import { assertEventIncludes, assertScreenIncludes } from "../testing/scenario-runner.ts";
import { assertRuntimeEvent, assertsGoldenCoverage } from "../testing/portfolio-assertions.ts";
import type { GoldenScenario, GoldenScenarioResult } from "../testing/mod.ts";

interface WorkRecordStatus {
    status?: string;
    path?: string;
}
interface EpicCompletionAttrs {
    status?: string;
    epicCompletionMode?: string;
    validatedCommit?: string;
    workRecord?: WorkRecordStatus;
}
interface EpicFinalDelivery {
    reviewedCommit: string;
    finalTarget: string;
}
interface ProjectPlanAttrs extends EpicCompletionAttrs {
    classification?: string;
}
interface EpicPlanState {
    name?: string;
    attrs?: ProjectPlanAttrs | null;
}
interface EpicProjectState {
    plans?: EpicPlanState[];
}
interface ProjectPlanReview {
    attrs?: ProjectPlanAttrs;
    plan?: string;
}
interface ProjectChildPlan extends ProjectPlanAttrs {
    name?: string;
    order?: number;
    parentPlan?: string;
}
interface ReplacedSession {
    previousSessionId?: string;
    currentSessionId?: string;
    reason?: string;
    childPlanName?: string;
}
interface ProjectPlans {
    parent?: ProjectPlanAttrs;
    firstChild?: ProjectPlanAttrs;
    secondChild?: ProjectPlanAttrs;
}
interface ProjectDurability {
    trackedFiles?: string;
    primaryTrackedFiles?: string;
    epicBranch?: string;
    deliveryLog?: string;
    liveRegistryEntries?: string[];
    registryEntryCount?: number;
}
interface CapturedProjectState extends EpicProjectState {
    registryEntries?: WorktreeRegistryEntry[];
    nonTerminalRegistryEntries?: WorktreeRegistryEntry[];
    workRecordNames?: string[];
}
interface CapturedWorkRecord extends WorkRecordStatus {
    error?: string;
    recordNames?: string[];
}
type LabeledPlanAttrs = [label: string, attrs: ProjectPlanAttrs | undefined];

function assertProjectPlanReviewJourney(result: GoldenScenarioResult, capability: string | undefined) {
    assert(typeof capability === "string" && capability.length > 0, "Expected capability-specific PROJECT assertion.");
    assertEventIncludes(result, "interaction:PLAN_REVIEW:approved");
    assertEventIncludes(result, "review_approved");
    assertEventIncludes(result, "runtime:tool:start:plan_written");
    assertScreenIncludes(result, 'Plan "plan" approved');
    const planReview = result.state.planReview as ProjectPlanReview | undefined;
    assert(planReview?.attrs?.classification === "PROJECT", "Expected reviewed Plan to use PROJECT classification.");
    assert(
        String(planReview.plan || "").includes("Golden PROJECT revised content."),
        "Expected reviewed PROJECT content to persist.",
    );
}

function assertRuntimeSessionReplacementAndEpicEvidence(result: GoldenScenarioResult, capability: string | undefined) {
    assert(typeof capability === "string" && capability.length > 0, "Expected capability-specific Epic assertion.");
    assertEventIncludes(result, "project:epic:status:ready_for_decomposition");
    assertEventIncludes(result, "runtime:tool:start:slicer_finalize_decomposition");
    assertEventIncludes(result, "runtime:tool:end:slicer_finalize_decomposition");
    assertEventIncludes(result, "project:slicer:materialized");
    assertEventIncludes(result, "runtime:session-replaced:epic_continuation");
    assertEventIncludes(result, "project:epic:evidence");

    // The Slicer materialized these through the real decomposition transaction, so
    // their shape is the product's output rather than fixture setup.
    const children = result.state.projectChildren as ProjectChildPlan[] | undefined;
    assert(children?.length === 2, `Expected two materialized child Plans; got ${JSON.stringify(children)}`);
    assert(
        children[0].name === "epic/child-one" && children[1].name === "epic/child-two",
        "Expected descriptive child filenames.",
    );
    assert(children[0].order === 1 && children[1].order === 2, "Expected explicit child order metadata.");
    assert(
        children.every((child) => child.classification === "PLANNED_CHANGE" && child.parentPlan === "epic"),
        `Expected canonical PLANNED_CHANGE children parented to the Epic; got ${JSON.stringify(children)}`,
    );
    assert(
        children.every((child) => child.status === "draft"),
        `Expected the Slicer to materialize child drafts; got ${JSON.stringify(children)}`,
    );

    const replacement = result.state.replacedSession as ReplacedSession | undefined;
    assert(replacement?.previousSessionId && replacement?.currentSessionId, "Expected previous/current Session IDs.");
    assert(
        replacement.previousSessionId !== replacement.currentSessionId,
        "Expected PROJECT continuation to replace Session.",
    );
    assert(replacement.reason === "epic_continuation", `Expected typed continuation reason; got ${replacement.reason}`);
    assert(
        replacement.childPlanName === children[1].name,
        `Expected continuation into the second child ${children[1].name}; got ${replacement.childPlanName}`,
    );

    const plans = result.state.projectPlans as ProjectPlans | undefined;
    assert(plans?.parent?.classification === "PROJECT", "Expected parent Epic PROJECT metadata.");
    // Both children reached a terminal verified state through their own real
    // execution and Workflow Validation, not a harness status write.
    for (const [label, attrs] of [
        ["first", plans?.firstChild],
        ["second", plans?.secondChild],
    ] satisfies LabeledPlanAttrs[]) {
        const childAttrs = attrs;
        assert(
            childAttrs?.classification === "PLANNED_CHANGE",
            `Expected ${label} child canonical PLANNED_CHANGE metadata.`,
        );
        assert(
            childAttrs.status === "verified",
            `Expected ${label} child to finish verified; got ${childAttrs.status}`,
        );
    }

    const durability = result.state.projectDurability as ProjectDurability | undefined;
    // Each child ran a real Engineer turn in a real worktree and a real Direct
    // Delivery merge to the Epic branch, so its file has to be tracked there and
    // the primary branch must not have received partial Epic work.
    assert(durability?.epicBranch === "epic/epic", `Expected the Epic branch epic/epic; got ${durability?.epicBranch}`);
    for (const childFile of ["golden-child-one.txt", "golden-child-two.txt"]) {
        assert(
            String(durability?.trackedFiles || "").includes(childFile),
            `Expected ${childFile} tracked on the Epic branch after child delivery; tracked=${durability?.trackedFiles}`,
        );
        assert(
            !String(durability?.primaryTrackedFiles || "").includes(childFile),
            `Expected ${childFile} absent from the primary branch; tracked=${durability?.primaryTrackedFiles}`,
        );
    }
    assert(String(durability?.deliveryLog || "").length > 0, "Expected Git ancestry evidence for child deliveries.");
    assert(
        (durability?.liveRegistryEntries || []).length === 0,
        `Expected every child worktree attempt to reach a terminal state; live=${(
            durability?.liveRegistryEntries || []
        ).join(", ")}`,
    );
}

export const projectPlanReviewScenario = {
    retainedCheckoutInput: true, // Explicit historical checkout-document workflow fixture.
    name: "project-plan-review-approval-journey",
    // Real review persistence and Session settlement share CI resources with the other Golden files.
    timeoutMs: 90000,
    composedTui: true,
    initialAgentName: "planner",
    terminal: { columns: 100, rows: 30 },
    coverage: ["workflow:PROJECT", "durable:plan-lifecycle"],
    reviewDecisions: [{ approved: true, feedback: "PROJECT approved for later.", approvalAction: "later" }],
    reviewedPlan: "# Golden PROJECT\n\nGolden PROJECT revised content.\n",
    script: [
        {
            id: "planner-submit-project-for-review",
            agent: "planner",
            phase: "plan_review",
            ordinal: 1,
            requiredTools: ["plan_written"],
            thinking: "Submit PROJECT Plan for real Plan Review approval.",
            toolCalls: [{ name: "plan_written", arguments: { planName: "plan" } }],
        },
    ],
    actions: [
        {
            type: "writeProjectFile",
            path: "docs/plans/plan.md",
            text: "---\nclassification: PROJECT\ncomplexity: MEDIUM\nsummary: Golden PROJECT\naffectedPaths: []\nstatus: draft\n---\n# Golden PROJECT\n\nDraft PROJECT content.\n",
        },
        { type: "type", text: "submit the project plan for review" },
        { type: "enter" },
        { type: "waitForIdle", timeoutMs: 60000 },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:PROJECT", (result) =>
            assertProjectPlanReviewJourney(result, "workflow:PROJECT"),
        ),
        assertsGoldenCoverage("durable:plan-lifecycle", (result) => {
            assertEventIncludes(result, "review_approved");
            const planReview = result.state.planReview as ProjectPlanReview | undefined;
            assert(
                ["approved", "ready_for_decomposition"].includes(String(planReview?.attrs?.status || "")),
                "Expected PROJECT Plan Review approval lifecycle state.",
            );
        }),
    ],
} satisfies GoldenScenario;

export const twoChildProjectContinuationScenario = {
    retainedCheckoutInput: true, // Explicit historical checkout-document workflow fixture.
    // This scenario isolates automated delivery; human policy gates have dedicated journeys.
    globalSettings: { defaultProvider: "golden", defaultModel: "faux", codereview: "none" },
    name: "project-two-child-continuation-epic-evidence",
    composedTui: true,
    initialAgentName: "planner",
    terminal: { columns: 100, rows: 30 },
    // Two full child journeys, each with real Git, real transactions and real Agent
    // turns. CI runs several files at a time, and this is the outer cap, so it has to
    // clear the contended case or the inner budgets never apply.
    timeoutMs: 600000,
    coverage: ["durable:session-replaced", "durable:epic-evidence", "durable:work-record", "durable:epic-completion"],
    interactiveSelectPrompts: ["What would you like to do next?"],
    scriptedInteractions: [
        { type: "select", promptIncludes: "What would you like to do?", value: "resume" },
        { type: "select", promptIncludes: "What would you like to do with this Epic", value: "resume_publication" },
    ],
    // Three real Plan Reviews: the Architect defers the Epic, then each child is
    // approved for execution. The second child's review is reached only through the
    // Runtime's own Epic continuation.
    reviewDecisions: [
        { approved: true, feedback: "Architect approved the two-child PROJECT.", approvalAction: "later" },
        { approved: true, feedback: "First child approved to run.", approvalAction: "run" },
        { approved: true, feedback: "Second child approved to run.", approvalAction: "run" },
    ],
    // A real Project commits its validation command, so Workflow Validation does not
    // write project `.wld/settings.json` in both the checkout and each child worktree
    // and make Direct Delivery refuse the merge. See planned-change-workflow.
    committedProjectFiles: [
        { path: ".wld/settings.json", text: `${JSON.stringify({ verification_command: "true" }, null, 4)}\n` },
    ],
    script: [
        {
            id: "architect-approves-epic-plan",
            agent: "planner",
            phase: "plan_review",
            ordinal: 1,
            requiredTools: ["plan_written"],
            thinking: "Submit the PROJECT Epic for Architect Plan Review approval.",
            toolCalls: [{ name: "plan_written", arguments: { planName: "epic" } }],
        },
        {
            // Served through the faux provider like every other turn, so the real
            // slicer_finalize_decomposition tool and the Epic decomposition
            // transaction do the materializing.
            id: "slicer-materializes-two-children",
            agent: "slicer",
            phase: "slicer",
            ordinal: 1,
            requiredTools: ["slicer_finalize_decomposition"],
            thinking: "Materialize two real child PLANNED_CHANGE plans for the approved Epic.",
            toolCalls: [
                {
                    name: "slicer_finalize_decomposition",
                    arguments: {
                        confirmation: "User confirmed the two-child decomposition.",
                        children: [
                            {
                                title: "Child one",
                                order: 1,
                                summary: "First child lifecycle",
                                dependencies: [],
                                affectedPaths: [],
                                executionAgent: "engineer",
                                collaborationRecommendation: "autonomous",
                                content: "# Child one\n\nFirst Golden child.",
                            },
                            {
                                title: "Child two",
                                order: 2,
                                summary: "Second child lifecycle",
                                dependencies: ["child-one"],
                                affectedPaths: [],
                                executionAgent: "engineer",
                                collaborationRecommendation: "autonomous",
                                content: "# Child two\n\nSecond Golden child.",
                            },
                        ],
                    },
                },
            ],
        },
        {
            // The Slicer's agent loop, like every other, runs until a turn answers
            // without tool calls.
            id: "slicer-closes-decomposition",
            agent: "slicer",
            phase: "slicer",
            ordinal: 2,
            text: "Decomposition finalized with two child Planned Changes.",
        },
        {
            id: "planner-submits-first-child",
            agent: "planner",
            phase: "plan_review",
            ordinal: 2,
            requiredTools: ["plan_written"],
            thinking: "Finalize the first child Planned Change and submit it for review.",
            toolCalls: [
                {
                    name: "plan_written",
                    arguments: {
                        planName: "epic/child-one",
                    },
                },
            ],
        },
        {
            id: "engineer-implements-first-child",
            agent: "engineer",
            phase: "engineer",
            planName: "epic/child-one",
            ordinal: 1,
            requiredTools: ["bash", "task_completed"],
            thinking: "Implement the first child in its execution worktree.",
            toolCalls: [
                { name: "bash", arguments: { command: "printf one > golden-child-one.txt" } },
                { name: "task_completed", arguments: { message: "- Implemented the first Golden child." } },
            ],
        },
        {
            id: "engineer-closes-first-child",
            agent: "engineer",
            phase: "engineer",
            planName: "epic/child-one",
            ordinal: 2,
            text: "First child awaits Workflow Validation.",
        },
        {
            id: "reviewer-approves-first-child-inspects-diff",
            agent: "reviewer",
            phase: "semantic_review",
            planName: "epic/child-one",
            ordinal: 1,
            requiredTools: ["review_diff"],
            thinking: "Inspect every changed file before deciding.",
            toolCalls: [
                { name: "review_diff", arguments: { command: "list", scope: "full" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: ".gitignore" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: ".wld/settings.json" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: "golden-child-one.txt" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: "docs/plans/epic.md" } },
                {
                    name: "review_diff",
                    arguments: { command: "show", scope: "full", path: "docs/plans/epic/child-one.md" },
                },
                {
                    name: "review_diff",
                    arguments: { command: "show", scope: "full", path: "docs/plans/epic/child-two.md" },
                },
            ],
        },
        {
            id: "reviewer-approves-first-child",
            agent: "reviewer",
            phase: "semantic_review",
            planName: "epic/child-one",
            ordinal: 2,
            requiredTools: ["review_complete"],
            toolCalls: [{ name: "review_complete", arguments: { approved: true, feedback: "First child approved." } }],
        },
        {
            // Everything from here is driven by the Runtime's real Epic continuation
            // after the first child verifies: a fresh Session, the Planner on the
            // second child, its own review, execution and validation.
            id: "planner-submits-second-child",
            agent: "planner",
            phase: "plan_review",
            ordinal: 3,
            requiredTools: ["plan_written"],
            thinking: "Finalize the second child Planned Change and submit it for review.",
            toolCalls: [
                {
                    name: "plan_written",
                    arguments: {
                        planName: "epic/child-two",
                    },
                },
            ],
        },
        {
            id: "engineer-implements-second-child",
            agent: "engineer",
            phase: "engineer",
            planName: "epic/child-two",
            ordinal: 1,
            requiredTools: ["bash", "task_completed"],
            thinking: "Implement the second child in its execution worktree.",
            toolCalls: [
                { name: "bash", arguments: { command: "printf two > golden-child-two.txt" } },
                { name: "task_completed", arguments: { message: "- Implemented the second Golden child." } },
            ],
        },
        {
            id: "engineer-closes-second-child",
            agent: "engineer",
            phase: "engineer",
            planName: "epic/child-two",
            ordinal: 2,
            text: "Second child awaits Workflow Validation.",
        },
        {
            id: "reviewer-approves-second-child-inspects-diff",
            agent: "reviewer",
            phase: "semantic_review",
            planName: "epic/child-two",
            ordinal: 1,
            requiredTools: ["review_diff"],
            thinking: "Inspect every changed file before deciding.",
            toolCalls: [
                { name: "review_diff", arguments: { command: "list", scope: "full" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: ".gitignore" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: ".wld/settings.json" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: "golden-child-one.txt" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: "golden-child-two.txt" } },
                { name: "review_diff", arguments: { command: "show", scope: "full", path: "docs/plans/epic.md" } },
                {
                    name: "review_diff",
                    arguments: { command: "show", scope: "full", path: "docs/plans/epic/child-one.md" },
                },
                {
                    name: "review_diff",
                    arguments: { command: "show", scope: "full", path: "docs/plans/epic/child-two.md" },
                },
                {
                    name: "review_diff",
                    arguments: { command: "show", scope: "full", path: "docs/plans/epic/manual-qa.md" },
                },
            ],
        },
        {
            id: "reviewer-approves-second-child",
            agent: "reviewer",
            phase: "semantic_review",
            planName: "epic/child-two",
            ordinal: 2,
            requiredTools: ["review_complete"],
            toolCalls: [{ name: "review_complete", arguments: { approved: true, feedback: "Second child approved." } }],
        },
        {
            // Both children are on the Epic branch, so the integration gate reviews the
            // whole Epic diff. Paths outside that diff only return a tool error.
            id: "integration-reviewer-approves-epic",
            agent: "reviewer",
            phase: "semantic_review",
            requiredTools: ["review_diff", "review_complete"],
            thinking: "Review the assembled Epic as one change.",
            toolCalls: [
                { name: "review_diff", arguments: { command: "list", scope: "full" } },
                ...[
                    ".gitignore",
                    ".wld/settings.json",
                    "golden-child-one.txt",
                    "golden-child-two.txt",
                    "docs/plans/epic.md",
                    "docs/plans/epic/child-one.md",
                    "docs/plans/epic/child-two.md",
                    "docs/plans/epic/manual-qa.md",
                ].map((path) => ({ name: "review_diff", arguments: { command: "show", scope: "full", path } })),
                { name: "review_complete", arguments: { approved: true, feedback: "The children fit together." } },
            ],
        },
    ],
    actions: [
        {
            type: "writeProjectFile",
            path: "docs/plans/epic.md",
            text: "---\nclassification: PROJECT\ncomplexity: MEDIUM\nsummary: Golden Epic\naffectedPaths: []\nstatus: draft\n---\n# Golden Epic\n\nDraft PROJECT content.\n",
        },
        { type: "type", text: "submit the epic project plan for architect review" },
        { type: "enter" },
        {
            // `approvalAction: "later"` settles the Epic at ready_for_decomposition.
            // Accepting the transient `approved` here let the scenario race ahead of
            // the lifecycle and act on a status the Plan had already left.
            // Include runtime startup and durable approval under CI contention.
            type: "waitForPlanStatus",
            planName: "epic",
            statuses: ["ready_for_decomposition"],
            timeoutMs: 60000,
        },
        { type: "runSlicerDecomposition", planName: "epic" },
        { type: "waitForIdle", timeoutMs: 15000 },
        // Decomposition leaves the Slicer active, so the next request would go to it.
        // Switch through the Runtime test API; slash-command coverage owns `/agent` input semantics.
        { type: "switchAgent", agentName: "planner" },
        { type: "waitForIdle", timeoutMs: 15000 },
        // Start the first child through Resume planning: Epic approval is
        // not Epic execution. Its Plan Review, execution and validation all run for
        // real, and the Runtime continues into the second child on its own.
        { type: "type", text: "/load-plan epic/child-one" },
        { type: "enter" },
        { type: "enter" },
        {
            type: "waitForPlanStatus",
            planName: "epic/child-one",
            statuses: ["verified"],
            // Two full child journeys run inside these two waits, each with real Git,
            // real transactions and real Agent turns. It takes ~95s on its own, and
            // `deno task ci` runs 12 files at a time, so the budget is sized for that
            // contention rather than for a standalone run.
            timeoutMs: 240000,
        },
        {
            type: "waitForPlanStatus",
            planName: "epic/child-two",
            statuses: ["verified"],
            timeoutMs: 240000,
        },
        // Confirm child cleanup before asserting the reviewed Epic boundary.
        // The integration gate cannot claim delivery to the final target.
        {
            type: "waitForWorktreeRegistryStatus",
            planName: "epic/child-two",
            statuses: ["absent"],
            timeoutMs: 240000,
        },
        {
            type: "waitForPlanStatus",
            planName: "epic",
            statuses: ["reviewed"],
            timeoutMs: 240000,
        },
        { type: "captureProjectState", planNames: ["epic"], key: "reviewedEpicState" },
        // No idle wait here: after continuation replaces the Session, the
        // composition tracks a Session the Runtime has closed, so idle never settles.
        { type: "captureProjectDurability", planName: "epic" },
        // Supply only the user's external Git effect; load-plan must prove delivery
        // and generate the Work Record through the actual lifecycle.
        { type: "mergeReviewedEpicToFinalTarget", planName: "epic" },
        { type: "waitForScreen", text: "What would you like to do next?", timeoutMs: 15000 },
        { type: "escape" },
        { type: "restartTui", sessionStartMode: "new" },
        { type: "type", text: "/load-plan epic" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForScriptedInteractions", timeoutMs: 30000 },
        {
            type: "waitForPlanStatus",
            planName: "epic",
            statuses: ["verified"],
            workRecordStatus: "generated",
            timeoutMs: 90000,
        },
        { type: "capturePublishedWorkRecords" },
        {
            type: "captureProjectState",
            planNames: ["epic", "epic/child-one", "epic/child-two"],
            // Resuming publication writes the delivered Epic's Work Record in this checkout.
            primaryPlanNames: ["epic"],
        },
    ],
    assertions: [
        assertsGoldenCoverage("durable:session-replaced", (result) => {
            assertRuntimeEvent("durable:session-replaced", "runtime:session-replaced:epic_continuation")(result);
            const replacement = result.state.replacedSession as ReplacedSession | undefined;
            assert(
                replacement?.previousSessionId !== replacement?.currentSessionId,
                "Expected typed Session replacement identity.",
            );
        }),
        assertsGoldenCoverage("durable:epic-evidence", (result) => {
            assertEventIncludes(result, "project:epic:evidence");
            assertRuntimeSessionReplacementAndEpicEvidence(result, "durable:epic-evidence");
        }),
        assertsGoldenCoverage("durable:epic-completion", (result) => {
            const projectState = result.state.projectState as CapturedProjectState | undefined;
            const parent = projectState?.plans?.find((plan) => plan.name === "epic")?.attrs || undefined;
            const reviewedState = result.state.reviewedEpicState as EpicProjectState;
            const reviewed = reviewedState.plans?.[0]?.attrs;
            assert(
                reviewed?.status === "reviewed",
                `Expected the integration gate to leave the Epic reviewed; got ${reviewed?.status}`,
            );
            assert(
                reviewed?.workRecord?.status !== "generated",
                "Unpublished Epic must not have a completed Work Record.",
            );
            assert(
                parent?.status === "verified",
                `Expected parent Epic verified after its final merge; got ${parent?.status}`,
            );
            assertEventIncludes(result, "project:epic:user-merged:epic:main");
            const target = result.state.epicFinalDelivery as EpicFinalDelivery | undefined;
            assert(target?.finalTarget === "main", "Expected proof on the final target branch.");
            assert(parent.validatedCommit === target.reviewedCommit, "Expected the same checked commit on main.");
            assert(
                parent?.epicCompletionMode !== "done_enough",
                "Expected the integration gate, not done-enough, to complete the Epic.",
            );
            assert(
                (projectState?.registryEntries || []).length === 0,
                `Expected fully drained project registry; got ${JSON.stringify(projectState?.registryEntries)}`,
            );
            assert(
                (projectState?.nonTerminalRegistryEntries || []).length === 0,
                `Expected no live project registry entries; got ${JSON.stringify(
                    projectState?.nonTerminalRegistryEntries,
                )}`,
            );
            assert(
                parent?.workRecord?.status === "generated" &&
                    typeof parent.workRecord.path === "string" &&
                    (projectState?.workRecordNames || []).includes(parent.workRecord.path),
                `Expected the Epic's own generated Work Record in storage; got ${JSON.stringify(
                    parent?.workRecord,
                )} files=${(projectState?.workRecordNames || []).join(", ")}`,
            );
        }),
        assertsGoldenCoverage("durable:work-record", (result) => {
            const workRecord = result.state.workRecord as CapturedWorkRecord | undefined;
            // Resuming publication writes the Epic's Work Record in the primary checkout.
            assert(
                workRecord?.status === "local" || workRecord?.status === "published",
                `Expected the finished Epic to write its Work Record; got ${workRecord?.status} ${
                    workRecord?.error || ""
                }`,
            );
            const records = workRecord.recordNames || [];
            assert(records.length >= 1, "Expected the real Work Record store to hold a record after the Epic.");
            assert(
                records.every((name) => name.startsWith("docs/work-records/") && name.endsWith(".md")),
                `Expected Work Records under docs/work-records/; got ${records.join(", ")}`,
            );
        }),
    ],
} satisfies GoldenScenario;

/**
 * Reuse a turn from the two-child Epic script by name.
 *
 * Looked up rather than copied so the shared opening — Epic approval, real Slicer
 * decomposition, the first child's Plan Review — cannot drift between the scenario
 * where children verify and the one where a child does not.
 *
 * @param {string} id
 */
function epicTurn(id: string) {
    const turn = twoChildProjectContinuationScenario.script.find((entry) => entry.id === id);
    if (!turn) throw new Error(`Golden PROJECT script has no turn "${id}".`);
    return turn;
}

export const projectChildCiFailureStopScenario = {
    ...twoChildProjectContinuationScenario,
    name: "project-child-ci-failure-stops",
    coverage: ["recovery:child-ci-failure", "durable:epic-child-halted"],
    committedProjectFiles: [
        { path: ".wld/settings.json", text: `${JSON.stringify({ verification_command: "false" }, null, 4)}\n` },
    ],
    reviewDecisions: [
        { approved: true, feedback: "Architect approved the two-child PROJECT.", approvalAction: "later" },
        { approved: true, feedback: "First child approved to run.", approvalAction: "run" },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "What would you like to do?", value: "resume" },
        { type: "select", promptIncludes: "tests for", value: "stop" },
    ],
    script: [
        epicTurn("architect-approves-epic-plan"),
        epicTurn("slicer-materializes-two-children"),
        epicTurn("slicer-closes-decomposition"),
        epicTurn("planner-submits-first-child"),
        epicTurn("engineer-implements-first-child"),
        epicTurn("engineer-closes-first-child"),
        ...[1, 2, 3].flatMap((attempt) => [
            {
                id: `engineer-child-ci-repair-${attempt}`,
                agent: "engineer",
                phase: "engineer",
                planName: "epic/child-one",
                ordinal: attempt * 2 + 1,
                requiredTools: ["bash"],
                toolCalls: [
                    {
                        name: "bash",
                        arguments: { command: `printf '${attempt}\n' >> ci-repair-attempts.txt` },
                    },
                ],
            },
            {
                id: `engineer-closes-child-ci-repair-${attempt}`,
                agent: "engineer",
                phase: "engineer",
                planName: "epic/child-one",
                ordinal: attempt * 2 + 2,
                requiredTools: ["task_completed"],
                toolCalls: [
                    {
                        name: "task_completed",
                        arguments: { message: `- CI repair ${attempt} could not fix the external validation command.` },
                    },
                ],
            },
        ]),
    ],
    actions: [
        {
            type: "writeProjectFile",
            path: "docs/plans/epic.md",
            text: "---\nclassification: PROJECT\ncomplexity: MEDIUM\nsummary: Golden Epic\naffectedPaths: []\nstatus: draft\n---\n# Golden Epic\n\nDraft PROJECT content.\n",
        },
        { type: "type", text: "submit the epic project plan for architect review" },
        { type: "enter" },
        { type: "waitForPlanStatus", planName: "epic", statuses: ["ready_for_decomposition"], timeoutMs: 60000 },
        { type: "runSlicerDecomposition", planName: "epic" },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "switchAgent", agentName: "planner" },
        { type: "waitForIdle", timeoutMs: 15000 },
        { type: "type", text: "/load-plan epic/child-one" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForIdle", timeoutMs: 240000 },
        { type: "captureProjectDurability", planName: "epic" },
    ],
    assertions: [
        assertsGoldenCoverage("recovery:child-ci-failure", (result) => {
            assertScreenIncludes(result, "tests for");
            assertEventIncludes(result, "runtime:interaction_requested");
            assertEventIncludes(result, "runtime:interaction_resolved");
        }),
        assertsGoldenCoverage("durable:epic-child-halted", (result) => {
            const children = result.state.projectChildren as ProjectChildPlan[] | undefined;
            const second = children?.find((child) => String(child.name || "").includes("child-two"));
            assert(second && !["verified", "user_verified"].includes(String(second.status || "")));
        }),
    ],
} satisfies GoldenScenario;

export const projectWorkflowScenarios = [
    projectPlanReviewScenario,
    twoChildProjectContinuationScenario,
    projectChildCiFailureStopScenario,
];
