import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { workflowPrompts } from "@runwield/workflow/prompts";

test("post-triage requests carry task facts without assigning an Agent role", () => {
    const request = workflowPrompts.postTriageRequest({
        userRequest: "Continue the requested refactor.",
        triage: {
            routingIntent: "PLANNED_CHANGE",
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            summary: "Plan the refactor.",
        },
    });

    assertEquals(request.includes("Active RunWield Agent"), false);
    assertEquals(request.includes("You are now"), false);
    assertEquals(request.includes("Planner"), false);
    assertStringIncludes(request, "## User Request\nContinue the requested refactor.");
    assertStringIncludes(request, "## Triage Report");
});

test("slicerRequest includes existing child order and dependencies", () => {
    const request = workflowPrompts.slicerRequest({
        planName: "epic-a",
        epicBody: "# Epic",
        epicAttrs: {
            classification: "PROJECT",
            status: "ready_for_work",
            targetBranch: "feature-base",
        },
        children: [
            {
                name: "epic-a/02-second",
                order: 2,
                status: "draft",
                summary: "Second slice",
                workKind: "DOCUMENTATION",
                dependencies: ["01-first"],
                affectedPaths: ["src/second.js"],
            },
        ],
    });

    assertStringIncludes(request, "- epic-a/02-second");
    assertStringIncludes(request, "  - Order: 2");
    assertStringIncludes(request, "  - Status: draft");
    assertStringIncludes(request, "  - Work Kind: DOCUMENTATION");
    assertStringIncludes(request, "  - Dependencies: 01-first");
    assertStringIncludes(request, "- Target branch: feature-base");
    assertEquals(request.includes("You are resuming an interactive Slicer"), false);
    assertEquals(request.includes("Follow the Slicer system prompt"), false);
    assertEquals(request.includes("Do not finalize or write child files"), false);
});

test("approval annotations are included in Engineer and Slicer handoffs", () => {
    const feedback = "Keep the selected command and highlighted boundary.";
    const engineerRequest = workflowPrompts.engineerRequest({
        planName: "feature-plan",
        planBody: "Plan body",
        reviewFeedback: feedback,
    });
    const slicerRequest = workflowPrompts.slicerRequest({
        planName: "epic-plan",
        epicBody: "Epic body",
        reviewFeedback: feedback,
    });

    assertStringIncludes(engineerRequest, "Annotations Submitted With Approval");
    assertStringIncludes(engineerRequest, feedback);
    assertStringIncludes(slicerRequest, "Annotations Submitted With Approval");
    assertStringIncludes(slicerRequest, feedback);
});

test("engineerRequest emits only the approved Plan envelope when optional context is missing", () => {
    const request = workflowPrompts.engineerRequest({ planName: "feature-plan", planBody: "Plan body" });

    assertEquals(request, "## Approved Plan: feature-plan\n\n## Approved Plan Body\n\nPlan body");
    assertEquals(request.includes("Router Handoff Message"), false);
    assertEquals(request.includes("Runtime Collaboration Style"), false);
    assertEquals(request.includes("Annotations Submitted With Approval"), false);
});

test("engineerRequest preserves every approved line including a Markdown thematic break", () => {
    const planBody =
        "---\nsummary: preserve this text\n---\n# Approved body\n\n## Router Handoff Message\nThis is ordinary Plan Markdown.";
    const request = workflowPrompts.engineerRequest({ planName: "feature-plan", planBody });
    assertEquals(request, `## Approved Plan: feature-plan\n\n## Approved Plan Body\n\n${planBody}`);
});

test("triageReport preserves the Router's structured context", () => {
    const report = workflowPrompts.triageReport({
        routingIntent: "PLANNED_CHANGE",
        classification: "PLANNED_CHANGE",
        workKind: "DOCUMENTATION",
        sessionName: "documentation work kind",
        complexity: "MEDIUM",
        summary: "Add a documentation Work Kind.",
        affectedPaths: ["packages/resources/home.ts", "docs/prd/runwield-core-prd.md"],
    });

    assertStringIncludes(report, "- Routing Intent: PLANNED_CHANGE");
    assertStringIncludes(report, "- Plan Classification: PLANNED_CHANGE");
    assertStringIncludes(report, "- Work Kind: DOCUMENTATION");
    assertStringIncludes(report, "- Session Name: documentation work kind");
    assertStringIncludes(report, "- Complexity: MEDIUM");
    assertStringIncludes(report, "- Summary: Add a documentation Work Kind.");
    assertStringIncludes(report, "- Affected paths: packages/resources/home.ts, docs/prd/runwield-core-prd.md");
});

test("engineerRequest orders Router handoff, pair runtime value, projected Plan, and annotations", () => {
    const feedback = "Approval note: keep the highlighted boundary.";
    const request = workflowPrompts.engineerRequest({
        planName: "documentation-work-kind",
        planBody: "## Implementation Steps\n\nUNIQUE PAIR BODY SENTINEL\n\n1. Update the taxonomy.",
        reviewFeedback: feedback,
        collaborationStyle: "pair",
        routerMessage: "Add documentation as a first-class Work Kind.",
    });

    assertEquals(
        request,
        "## Approved Plan: documentation-work-kind\n\n" +
            "## Router Handoff Message\n" +
            "Add documentation as a first-class Work Kind.\n\n" +
            "## Runtime Collaboration Style\n" +
            "Pair Execution is active. Report checkpoints, then resolve them only from later user turns as described in your Runtime Collaboration Style.\n\n" +
            "## Approved Plan Body\n\n" +
            "## Implementation Steps\n\n" +
            "UNIQUE PAIR BODY SENTINEL\n\n" +
            "1. Update the taxonomy.\n\n" +
            "## Annotations Submitted With Approval\n" +
            "These notes are implementation context carried forward from Plan Review; the Plan remains approved.\n\n" +
            feedback,
    );
});

test("engineerRequest names autonomous runtime value without duplicated execution rules", () => {
    const request = workflowPrompts.engineerRequest({
        planName: "autonomous-plan",
        planBody: "Plan body",
        collaborationStyle: "autonomous",
    });

    assertStringIncludes(request, "## Runtime Collaboration Style\nAutonomous execution is active.");
    assertEquals(request.includes("Execute the following plan step by step"), false);
    assertEquals(request.includes("call task_completed"), false);
    assertEquals(request.includes("Complete all Implementation Steps"), false);
    assertEquals(request.includes("Do not use Pair checkpoint ceremony"), false);
    assertEquals(request.includes("Follow the Runtime Collaboration Style section"), false);
    assertEquals(request.includes("## Triage Report"), false);
    assertEquals(request.includes("Routing Intent"), false);
    assertEquals(request.includes("Plan Classification"), false);
});

test("reAnchorMessage names the draft Plan and its sections for Planner", () => {
    const message = workflowPrompts.reAnchorMessage({ agentName: "planner", planName: "some-plan" });

    assertStringIncludes(String(message), "Context was compacted.");
    assertStringIncludes(String(message), "draft Plan is `some-plan`");
    assertStringIncludes(String(message), "Implementation Steps");
});

test("reAnchorMessage names the Epic for Architect", () => {
    const message = workflowPrompts.reAnchorMessage({ agentName: "architect", planName: "some-epic" });

    assertStringIncludes(String(message), "Epic is `some-epic`");
    assertStringIncludes(String(message), "Vertical Slice Findings");
});

test("reAnchorMessage gives both Plan executors the approved body without a checkout path", () => {
    for (const agentName of ["plan-engineer", "frontend-engineer"]) {
        const message = String(
            workflowPrompts.reAnchorMessage({
                agentName,
                planName: "some-plan",
                planBody: "# Body\n\nVerification Plan",
            }),
        );

        assertStringIncludes(message, "## Approved Plan Body");
        assertStringIncludes(message, "# Body");
        assertStringIncludes(message, "Verification Plan");
        assertEquals(message.includes("SECRET"), false);
        assertEquals(message.includes("docs/plans/some-plan.md"), false);
    }
});

test("reAnchorMessage re-anchors no Plan for the Quick Fix Engineer", () => {
    // Engineer executes no Plan, so a Plan body is not the artifact its
    // discarded context was about.
    assertEquals(
        workflowPrompts.reAnchorMessage({
            agentName: "engineer",
            planName: "some-plan",
            planBody: "# Body\n\nVerification Plan",
        }),
        null,
    );
});

test("reAnchorMessage carries open review issues for a repair turn", () => {
    const message = String(
        workflowPrompts.reAnchorMessage({
            agentName: "reviewer-feedback-engineer",
            planName: "some-plan",
            planBody: "# Repair body",
            openReviewItems: "R1-1 — Seam check never runs\n  Plan requirement: Verification Plan step 3",
        }),
    );

    assertStringIncludes(message, "# Repair body");
    assertStringIncludes(message, "## Open Review Issue Ledger");
    assertStringIncludes(message, "R1-1 — Seam check never runs");
});

test("reAnchorMessage omits an empty Review Issue Ledger", () => {
    const message = String(
        workflowPrompts.reAnchorMessage({
            agentName: "reviewer-feedback-engineer",
            planName: "some-plan",
            planBody: "# Repair body",
            openReviewItems: "(none)",
        }),
    );

    assertStringIncludes(message, "# Repair body");
    if (message.includes("Open Review Issue Ledger")) {
        throw new Error("An empty ledger must not add a ledger section");
    }
});

test("reAnchorMessage returns null for agents with no durable artifact", () => {
    for (const agentName of ["delegated", "reviewer", "slicer", "router", "recorder", "custom-agent", ""]) {
        assertEquals(workflowPrompts.reAnchorMessage({ agentName, planName: "some-plan" }), null);
    }
});

test("reAnchorMessage returns null for inherited property names", () => {
    for (const agentName of Object.getOwnPropertyNames(Object.prototype)) {
        assertEquals(workflowPrompts.reAnchorMessage({ agentName, planName: "some-plan" }), null);
    }
});

test("reAnchorMessage returns null when no Plan pointer survived", () => {
    assertEquals(workflowPrompts.reAnchorMessage({ agentName: "plan-engineer" }), null);
    assertEquals(workflowPrompts.reAnchorMessage({ agentName: "plan-engineer", planName: "   " }), null);
    assertEquals(workflowPrompts.reAnchorMessage(), null);
});

test("reAnchorMessage refuses an execution re-anchor without a projected body", () => {
    assertEquals(workflowPrompts.reAnchorMessage({ agentName: "plan-engineer", planName: "some-plan" }), null);
});

test("engineerRequest forwards structured prototypeAnnotations when reviewFeedback lacks Prototype Feedback", () => {
    const request = workflowPrompts.engineerRequest({
        planName: "proto-plan",
        planBody: "Plan body",
        prototypeAnnotations: [
            {
                prototypeRef: { planId: "plan-1", prototypeId: "checkout", revisionId: "rev-2" },
                screen: "Payment Method (payment)",
                state: "Validation Error (error)",
                anchor: "body > div#err-banner",
                originalText: "Card number is invalid.",
                comment: "Increase contrast.",
            },
        ],
    });
    assertStringIncludes(request, "## Annotations Submitted With Approval");
    assertStringIncludes(request, "### Prototype Annotations");
    assertStringIncludes(request, "plan-1/checkout@rev-2");
    assertStringIncludes(request, "Payment Method (payment)");
    assertStringIncludes(request, "Validation Error (error)");
    assertStringIncludes(request, "Increase contrast.");
});
