import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { plans } from "@runwield/plans";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { TriageMeta } from "@runwield/workflow/state";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";

import {
    makeRecordedSession,
    makeUi,
    makeValidationProjectRoot,
    NO_ISOLATED_AGENT_PORT,
    runValidationLoop,
} from "./validation-test-helpers.ts";

function makeValidationUi() {
    const uiAPI = makeUi();
    return { uiAPI, hostedSession: makeRecordedSession("validation-delivery-test", uiAPI) };
}

test("runValidationLoop does not preserve a nonexistent Plan path for quick-fix worktrees", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "none",
        humanReviewDecision: "not_required",
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "verified");
    assertEquals(plan?.attrs.status, "verified");
    assertEquals(plan?.attrs.deliveryEvidence, { version: 1, mode: "non_git_in_place" });
});

test("runValidationLoop publishes only from reviewed after human review is durably complete", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "none",
        humanReviewDecision: "not_required",
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "verified");
    assertEquals(plan?.attrs.status, "verified");
    assertEquals(plan?.attrs.deliveryEvidence?.mode, "non_git_in_place");
    assertEquals(plan?.attrs.humanReviewDecision, "not_required");
});

test("Epic child delivery commits its Manual QA artifact with verified metadata", async () => {
    const projectRoot = await makeValidationProjectRoot("epic", { classification: "PROJECT", status: "draft" });
    await makeValidationProjectRoot(
        "epic/01-one",
        {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            parentPlan: "epic",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        "# One\n\nimplemented child",
        projectRoot,
    );
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "epic/01-one",
        triageMeta: {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            parentPlan: "epic",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "epic/01-one",
        planContent: "# One\n\nimplemented child",
        triageMeta: {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            parentPlan: "epic",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        semanticReviewPort: {
            runIsolatedAgentSession: async (options) => {
                const qaTool = options.customTools?.find((tool) => tool.name === "qa_checklist_generated");
                if (!qaTool) throw new Error("qa_checklist_generated tool missing");
                const toolResult = await qaTool.execute(
                    "call",
                    { checklistMarkdown: "Manual verification steps for epic/01-one\n\n- [ ] Check delivered child" },
                    undefined,
                    undefined,
                    // The checklist tool does not read context; preserve the existing minimal SDK fixture.
                    {} as ExtensionToolContext,
                );
                return [
                    {
                        role: "toolResult",
                        toolCallId: "call",
                        toolName: "qa_checklist_generated",
                        content: toolResult.content,
                        isError: false,
                        timestamp: Date.now(),
                    },
                ];
            },
        },
    });

    assertEquals(result.kind, "verified");
    assertEquals(result.epicContinuation?.completedPlanName, "epic/01-one");
    assertEquals(result.epicContinuation?.projectRoot, projectRoot);
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic/01-one"))?.attrs.status, "verified");
    const epicId = plans.identity.parse((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.attrs.planId)!;
    const artifact = (await checkoutPlanStore.open(projectRoot)!.artifacts.read(epicId, "manual-qa.md"))!.body;
    assertStringIncludes(artifact, "# Manual QA for epic");
    assertStringIncludes(artifact, "This checklist is advisory. It does not change RunWield verification status.");
    assertStringIncludes(
        artifact,
        `<!-- runwield:manual-qa:start child="${(await checkoutPlanDocuments.open(projectRoot).load("epic/01-one"))?.attrs.planId}" -->`,
    );
    assertStringIncludes(artifact, "Manual verification steps for epic/01-one");
    assertStringIncludes(artifact, "- [ ] Check delivered child");
    assertStringIncludes(
        artifact,
        `<!-- runwield:manual-qa:end child="${(await checkoutPlanDocuments.open(projectRoot).load("epic/01-one"))?.attrs.planId}" -->`,
    );
});

test("Epic child publication stops when the Manual QA Agent has a fatal failure", async () => {
    const projectRoot = await makeValidationProjectRoot("epic", { classification: "PROJECT", status: "draft" });
    await makeValidationProjectRoot(
        "epic/01-one",
        {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            parentPlan: "epic",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        "# One\n\nimplemented child",
        projectRoot,
    );
    const { hostedSession } = makeValidationUi();
    const triageMeta: TriageMeta = {
        classification: "PLANNED_CHANGE",
        status: "reviewed",
        parentPlan: "epic",
        humanReviewMode: "none",
        humanReviewDecision: "not_required",
    };
    hostedSession.setActiveExecutionWorkflow({
        planName: "epic/01-one",
        triageMeta,
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "epic/01-one",
        planContent: "# One\n\nimplemented child",
        triageMeta,
        semanticReviewPort: {
            runIsolatedAgentSession: () => Promise.reject(new Error("Agent policy denied this operation")),
        },
    });

    assertEquals(result.kind, "failed");
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic/01-one"))?.attrs.status, "reviewed");
});

test("publication pauses on missing target branch metadata without recording validation failure", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "legacy-missing-target-"));
    await withRetainedPlanFixture(projectRoot, async () => {
        await seedPlan(projectRoot, "p", "# Legacy publication", {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        });
        const { hostedSession } = makeValidationUi();
        const triageMeta: TriageMeta = {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        };
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta,
            executionAgent: "engineer",
            projectRoot,
            executionCwd: projectRoot,
            worktreeBranch: "runwield/worktree/p-wt1",
        });

        const result = await runValidationLoop({
            hostedSession,
            planName: "p",
            planContent: "# p",
            triageMeta,
            semanticReviewPort: NO_ISOLATED_AGENT_PORT,
        });

        assertEquals(result.kind, "paused");
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "reviewed");
    });
});
