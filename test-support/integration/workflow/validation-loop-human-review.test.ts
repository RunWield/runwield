import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { seedPlanState, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";

import { mkdtemp as fsMkdtemp, readFile as fsReadFile, writeFile as fsWriteFile, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { defineGitFixture } from "../../../src/shared/git-test-fixture.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ok as assert, rejects, strictEqual as assertStrictEquals } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";

import { executeWorkflowTestTools } from "../../../src/testing/workflow-agent-tools.ts";

import { type PlanFrontMatterInput } from "@runwield/plans";

import { HostedSession } from "@runwield/session-runtime/host";
import type {
    RuntimeInteractionAdapter,
    RuntimeInteractionRequest,
    RuntimeInteractionResponse,
} from "@runwield/session-runtime/interactions";
import type { runCodeReview } from "../../../src/ui/review/code-review.ts";
import type { PlanStatus } from "@runwield/plans/lifecycle";
import type { IsolatedAgentSessionOptions } from "@runwield/session-runtime/agent-workflow-step";
import type { CodeReviewConversation } from "@runwield/workflow/validation-types";
import type { ValidationLoopArgs } from "@runwield/session-runtime/host/validation";
import { createTestWorktreeAttempt } from "../../../src/shared/worktree-test-helpers.ts";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import { parseDiffFiles } from "@runwield/workflow/review";
import { candidateIdentity } from "@runwield/workflow/decisions";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { readDeliveryEvidence, recordDeliveryEvidence } from "@runwield/workflow/delivery-evidence";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    attachRecorder,
    git,
    makeRecordedSession,
    makeUi,
    makeValidationProjectRoot,
    NO_ISOLATED_AGENT_PORT,
    runValidationLoop,
    runValidationPhase,
    type ValidationTestArgs,
} from "./validation-test-helpers.ts";

interface ReviewRequestMetadata extends Pick<Parameters<typeof runCodeReview>[0], "diffText" | "planTitle"> {
    reviewConversation?: CodeReviewConversation;
}

// The interaction broker carries Code Review metadata in its generic record.
function reviewMetadata(request: RuntimeInteractionRequest): ReviewRequestMetadata | undefined {
    return request._meta as ReviewRequestMetadata | undefined;
}

function makeValidationUi() {
    const uiAPI = makeUi();
    return { uiAPI, hostedSession: makeRecordedSession("validation-human-review-test", uiAPI) };
}

function setInteraction(
    hostedSession: HostedSession,
    requestInteraction: RuntimeInteractionAdapter["requestInteraction"],
) {
    hostedSession.setInteractionAdapter({ requestInteraction });
}

test("human Code Review metadata uses the Plan heading as the review title", async () => {
    const projectRoot = await makeValidationProjectRoot(
        "filename-fallback",
        {
            planId: "review-title",
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "always",
            humanReviewDecision: null,
        },
        "# Readable Plan Title\n\nBody.",
    );
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "filename-fallback",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    let planTitle = "";
    setInteraction(hostedSession, (request) => {
        planTitle = reviewMetadata(request)?.planTitle || "";
        return Promise.resolve({ outcome: "selected", _meta: { approved: true, feedback: "" } });
    });

    await runValidationPhase({
        hostedSession,
        planName: "filename-fallback",
        planContent: "# stale caller body",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    assertEquals(planTitle, "Readable Plan Title");
});

test("human Code Review metadata falls back to the Plan filename when no title heading exists", async () => {
    const projectRoot = await makeValidationProjectRoot(
        "filename-fallback",
        {
            planId: "review-title",
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "always",
            humanReviewDecision: null,
        },
        "## Ignored Section\n\n#\n",
    );
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "filename-fallback",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    let planTitle = "";
    setInteraction(hostedSession, (request) => {
        planTitle = reviewMetadata(request)?.planTitle || "";
        return Promise.resolve({ outcome: "selected", _meta: { approved: true, feedback: "" } });
    });

    await runValidationPhase({
        hostedSession,
        planName: "filename-fallback",
        planContent: "# stale caller body",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    assertEquals(planTitle, "filename-fallback");
});

test("runValidationLoop runs always human review after semantic approval and before merge", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "always",
        humanReviewDecision: null,
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    const requests: RuntimeInteractionRequest["type"][] = [];
    setInteraction(hostedSession, (request) => {
        requests.push(request.type);
        return Promise.resolve({ outcome: "selected", _meta: { approved: true, feedback: "" } });
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "paused");
    assertEquals(requests, ["code_review"]);
    assertEquals(plan?.attrs.status, "reviewed");
    assertEquals(plan?.attrs.humanReviewMode, "always");
    assertEquals(plan?.attrs.humanReviewDecision, "approved");
});

test("runValidationLoop ask mode can skip human review and merge", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "ask",
        humanReviewDecision: null,
    });
    const { hostedSession, uiAPI } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "ask" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    setInteraction(hostedSession, (request) => {
        assertEquals(request._meta?.presentation, "code_review_offer");
        return Promise.resolve({ outcome: "selected", value: "skip" });
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "ask" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "paused");
    assertEquals(plan?.attrs.status, "reviewed");
    assertEquals(plan?.attrs.humanReviewDecision, "skipped");
    assertEquals(uiAPI.messages.filter((message) => message === "Code Review skipped").length, 1);
    assertEquals(
        uiAPI.messages.some((message) => message.includes("You approved")),
        false,
    );
});

test("runValidationLoop ask mode opens code review before merge when approved", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "ask",
        humanReviewDecision: null,
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "ask" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    let calls = 0;
    setInteraction(hostedSession, (request) => {
        calls += 1;
        if (request.type === "select") return Promise.resolve({ outcome: "selected", value: "open" });
        return Promise.resolve({ outcome: "selected", _meta: { approved: true, feedback: "" } });
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "ask" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "paused");
    assertEquals(calls, 2);
    assertEquals(plan?.attrs.humanReviewMode, "ask");
    assertEquals(plan?.attrs.humanReviewDecision, "approved");
});

test("runValidationLoop resumes at reviewed and records durable human-review metadata before publication", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "none",
        humanReviewDecision: null,
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: null,
        },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: null,
        },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "paused");
    assertEquals(plan?.attrs.status, "reviewed");
    assertEquals(plan?.attrs.humanReviewMode, "none");
    assertEquals(plan?.attrs.humanReviewDecision, "not_required");
});

async function makeAwaitingReview(extra: PlanFrontMatterInput = {}) {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "always",
        humanReviewDecision: null,
        ...extra,
    });
    // A real repository, because the review phase computes a real diff. Faking that
    // would fake the thing the user is being shown.
    await git(projectRoot, ["init", "-b", "main"]);
    await git(projectRoot, ["config", "user.email", "runwield@example.com"]);
    await git(projectRoot, ["config", "user.name", "RunWield Test"]);
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "plan"]);
    // The session's own cwd is the project, not the repository this suite runs in:
    // once a phase clears the active workflow, later phases fall back to it, and a
    // multi-phase run would otherwise start reading the developer's own checkout.
    const uiAPI = makeUi();
    const hostedSession = attachRecorder(
        new HostedSession({ id: "validation-human-review-test", cwd: projectRoot }),
        uiAPI,
    );
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    return { projectRoot, hostedSession, uiAPI };
}

async function completedRepairMessages(options: IsolatedAgentSessionOptions) {
    await executeWorkflowTestTools(options, [
        {
            name: "task_completed",
            arguments: { message: "- Renamed the helper." },
        },
    ]);
    return [];
}

test("a code review closed with no answer asks instead of throwing the work back to the start", async () => {
    const { projectRoot, hostedSession, uiAPI } = await makeAwaitingReview();
    setInteraction(hostedSession, (request) => {
        if (request.type === "select") {
            uiAPI.promptSelections.push(String(request.prompt));
            return Promise.resolve({ outcome: "selected", value: "stop" });
        }
        return Promise.resolve({ outcome: "canceled" });
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    assertEquals(uiAPI.promptSelections.length, 1);
    assertStringIncludes(uiAPI.promptSelections[0], "without approving it");
    assertEquals(result.kind, "paused");
    assertStringIncludes(result.reason || "", "without approving it");
    // The approved semantic review and passing tests survive: the Plan is still one
    // approval away from publishing, not back at the beginning.
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "reviewed");
});

test("Retry reopens the code review that was closed without an answer", async () => {
    const { projectRoot, hostedSession, uiAPI } = await makeAwaitingReview();
    let opened = 0;
    setInteraction(hostedSession, (request) => {
        if (request.type === "select") {
            uiAPI.promptSelections.push(String(request.prompt));
            return Promise.resolve({ outcome: "selected", value: "retry" });
        }
        opened += 1;
        return Promise.resolve(
            opened === 1 ? { outcome: "canceled" } : { outcome: "selected", _meta: { approved: true, feedback: "" } },
        );
    });

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    assertEquals(opened, 2, "Retry must open the same review again in this run");
    assertEquals(uiAPI.promptSelections.length, 1);
    assertEquals(result.kind, "paused");
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.humanReviewDecision, "approved");
});

const conversationFixture = defineGitFixture(async (root) => {
    await fsWriteFile(join(root, "review-chat.ts"), "export const label = 'base';\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "review fixture"]);
});

async function makeReviewedGitConversation() {
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { recordPlanEvent } = await import("../../../src/shared/testing/plan-state-fixture.ts");
    const { startActiveExecutionWorkflow } = await import("@runwield/workflow/execution-start");
    const root = await conversationFixture.checkout();
    await seedPlan(root, "p", "# p\n\nKeep the exported label.", {
        planId: "review-conversation",
        classification: "PLANNED_CHANGE",
        status: "draft",
    });
    const execution = await checkoutPlanAccess.withWorkflow(root, "p", async () => {
        await recordPlanEvent({ cwd: root, planName: "p", event: "review_approved", currentStatus: "draft" });
        await recordPlanEvent({ cwd: root, planName: "p", event: "readiness_passed", currentStatus: "approved" });
        const ready = await checkoutPlanDocuments.open(root).load("p");
        assert(ready);
        const active = await startActiveExecutionWorkflow({
            cwd: root,
            planName: "p",
            currentStatus: "ready_for_work",
            triageMeta: ready.attrs,
        });
        assert(active.executionCwd);
        await fsWriteFile(join(active.executionCwd, "review-chat.ts"), "export const label = 'first';\n");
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
        await recordPlanEvent({
            cwd: root,
            planName: "p",
            event: "semantic_review_passed",
            currentStatus: "implemented",
        });
        const plan = await checkoutPlanDocuments.open(root).load("p");
        assert(plan);
        const triageMeta = await seedPlanState(
            root,
            "p",
            { humanReviewMode: "always", humanReviewDecision: null, humanReviewedAt: "2026-10-19T12:00:00.000Z" },
            plan.attrs,
            { expectedRevision: plan.revision },
        );
        return { ...active, triageMeta };
    });
    assert(execution.executionCwd);
    return { projectRoot: root, executionCwd: execution.executionCwd, execution };
}

for (const reportedFix of [false, true]) {
    test(
        reportedFix
            ? "a reported fix without an edit is a reply, not a repair"
            : "a Code Review question reopens unchanged without CI or a review decision",
        async () => {
            const { projectRoot, executionCwd, execution } = await makeReviewedGitConversation();
            const uiAPI = makeUi();
            const hostedSession = attachRecorder(new HostedSession({ id: "reply-review", cwd: projectRoot }), uiAPI);
            await fsWriteFile(join(executionCwd, "review-chat.ts"), "export const label = 'first';\n");
            hostedSession.setActiveExecutionWorkflow(execution);
            let rounds = 0;
            let patch = "";
            let conversation: CodeReviewConversation | undefined;
            let ciRuns = 0;
            await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, "p");
            const initialPlan = await checkoutPlanDocuments.open(projectRoot).load("p");
            const reviewedAt = initialPlan?.attrs.humanReviewedAt;
            const decision = initialPlan?.attrs.humanReviewDecision;
            const reply = reportedFix ? "I fixed the exported label." : "The exported label identifies this fixture.";
            setInteraction(hostedSession, async (request) => {
                assertEquals(request.type, "code_review");
                const meta = reviewMetadata(request);
                assert(meta);
                rounds += 1;
                const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
                if (rounds === 1) {
                    patch = meta.diffText;
                    conversation = meta.reviewConversation;
                    return { outcome: "selected", _meta: { feedback: "Why this label?", conversationTurn: true } };
                }
                assertEquals(rounds, 2);
                assertEquals(meta.diffText, patch);
                assertStrictEquals(meta.reviewConversation, conversation);
                assertEquals(conversation?.events.length, 1);
                assertEquals(conversation?.events[0].delta, reply);
                assertEquals(plan?.attrs.status, "reviewed");
                assertEquals(plan?.attrs.humanReviewDecision, decision);
                assertEquals(plan?.attrs.humanReviewedAt, reviewedAt);
                assertEquals(ciRuns, 0);
                const evidence = await readDeliveryEvidence(
                    projectRoot,
                    "p",
                    (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
                );
                assertEquals(
                    evidence.filter((entry) => entry.kind === "human" || entry.kind === "human-revision"),
                    [],
                );
                return { outcome: "selected", _meta: { approved: true } };
            });
            const result = await runValidationLoop({
                hostedSession,
                planName: "p",
                planContent: "# p",
                triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
                git: createGitPort(),
                localCI: {
                    run: () => {
                        ciRuns += 1;
                        return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
                    },
                },
                semanticReviewPort: {
                    runIsolatedAgentSession: async (options) => {
                        assertStringIncludes(options.userRequest, "Code Review conversation turn");
                        assertStringIncludes(options.userRequest, "record_plan_deviation");
                        if (reportedFix) {
                            await executeWorkflowTestTools(options, [
                                { name: "task_completed", arguments: { message: reply } },
                            ]);
                            return [];
                        }
                        return [fauxAssistantMessage(fauxText(reply))];
                    },
                },
            });
            assertEquals(rounds, 2, JSON.stringify(result));
            assertEquals(ciRuns, 0);
            assertEquals(result.kind, "verified", JSON.stringify(result));
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "verified");
        },
    );
}

async function makeConversationReview(nonGitInPlace = false) {
    const triageMeta = {
        planId: "review-conversation",
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "always",
        humanReviewDecision: null,
        humanReviewedAt: "2026-10-19T12:00:00.000Z",
    } satisfies ValidationLoopArgs["triageMeta"];
    const gitFixture = nonGitInPlace ? null : await makeReviewedGitConversation();
    const projectRoot = gitFixture?.projectRoot || (await makeValidationProjectRoot("p", triageMeta));
    const sourcePath = join(gitFixture?.executionCwd || projectRoot, "review-chat.ts");
    await fsWriteFile(sourcePath, "export const label = 'first';\n");
    const hostedSession = attachRecorder(
        new HostedSession({ id: "conversation-failure-review", cwd: projectRoot }),
        makeUi(),
    );
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta,
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        ...(nonGitInPlace ? { nonGitInPlace: true } : gitFixture?.execution),
    });
    await recordDeliveryEvidence(
        projectRoot,
        "p",
        (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
        "ci",
        "Passed",
        "Reviewed checks passed.",
    );
    await recordDeliveryEvidence(
        projectRoot,
        "p",
        (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
        "ai",
        "Approved",
        "Reviewed patch approved.",
    );
    return { projectRoot, hostedSession, sourcePath, triageMeta };
}

test("a Code Review edit followed by a revert is reply-only", async () => {
    const { projectRoot, hostedSession, sourcePath, triageMeta } = await makeConversationReview();
    await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, "p");
    const initialPlan = await checkoutPlanDocuments.open(projectRoot).load("p");
    const initialEvidence = await readDeliveryEvidence(
        projectRoot,
        "p",
        (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
    );
    const source = await fsReadFile(sourcePath, "utf8");
    const reply = "I tried the rename and kept the original label.";
    let rounds = 0;
    let ciRuns = 0;
    let patch = "";
    let conversation: CodeReviewConversation | undefined;
    setInteraction(hostedSession, async (request) => {
        assertEquals(request.type, "code_review");
        const meta = reviewMetadata(request);
        assert(meta);
        rounds += 1;
        if (rounds === 1) {
            patch = meta.diffText;
            conversation = meta.reviewConversation;
            return { outcome: "selected", _meta: { feedback: "Try a clearer label.", conversationTurn: true } };
        }
        assertEquals(rounds, 2);
        assertEquals(meta.diffText, patch);
        assertStrictEquals(meta.reviewConversation, conversation);
        assertEquals(
            conversation?.events.map((event) => event.delta),
            [reply],
        );
        const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
        assertEquals(plan?.attrs.status, "reviewed");
        assertEquals(plan?.attrs.humanReviewDecision, initialPlan?.attrs.humanReviewDecision);
        assertEquals(plan?.attrs.humanReviewedAt, initialPlan?.attrs.humanReviewedAt);
        assertEquals(
            await readDeliveryEvidence(
                projectRoot,
                "p",
                (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
            ),
            initialEvidence,
        );
        assertEquals(ciRuns, 0);
        return { outcome: "selected", _meta: { approved: true } };
    });
    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta,
        git: createGitPort(),
        localCI: {
            run: () => {
                ciRuns += 1;
                return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
            },
        },
        semanticReviewPort: {
            runIsolatedAgentSession: async () => {
                await fsWriteFile(sourcePath, "export const label = 'temporary';\n");
                await fsWriteFile(sourcePath, source);
                return [fauxAssistantMessage(fauxText(reply))];
            },
        },
    });
    assertEquals(rounds, 2, JSON.stringify(result));
    assertEquals(ciRuns, 0);
    assertEquals(result.kind, "verified", JSON.stringify(result));
    assertEquals(await fsReadFile(join(projectRoot, "review-chat.ts"), "utf8"), source);
});

test("a Code Review edit with a plain-text blocker invalidates review but pauses without CI or reopening", async () => {
    const { projectRoot, hostedSession, sourcePath, triageMeta } = await makeConversationReview();
    const blocker = "I changed the label, but cannot finish without the missing API contract.";
    let rounds = 0;
    let ciRuns = 0;
    setInteraction(hostedSession, (request) => {
        assertEquals(request.type, "code_review");
        rounds += 1;
        return Promise.resolve(
            rounds === 1
                ? { outcome: "selected", _meta: { feedback: "Rename the label.", conversationTurn: true } }
                : { outcome: "canceled" },
        );
    });
    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta,
        localCI: {
            run: () => {
                ciRuns += 1;
                return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
            },
        },
        semanticReviewPort: {
            runIsolatedAgentSession: async () => {
                await fsWriteFile(sourcePath, "export const label = 'unfinished';\n");
                return [fauxAssistantMessage(fauxText(blocker))];
            },
        },
    });
    assertEquals(result.kind, "paused");
    assertStringIncludes(result.reason || "", blocker);
    assertEquals(ciRuns, 0);
    assertEquals(rounds, 1);
    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(plan?.attrs.status, "implemented");
    assertEquals(plan?.attrs.humanReviewDecision, "changes_requested");
    assertEquals(plan?.attrs.humanReviewedAt, null);
    assertEquals(await fsReadFile(sourcePath, "utf8"), "export const label = 'unfinished';\n");
    const evidence = await readDeliveryEvidence(
        projectRoot,
        "p",
        (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
    );
    assertEquals(
        evidence.filter((entry) => entry.kind === "human").map((entry) => entry.outcome),
        ["Changes requested"],
    );
    assertEquals(
        evidence.filter((entry) => entry.kind === "human-revision"),
        [],
    );
});

for (const throws of [false, true]) {
    test(`a Code Review turn with ${throws ? "a failed agent" : "no agent answer"} rearms review with an error without CI`, async () => {
        const { projectRoot, hostedSession, triageMeta } = await makeConversationReview();
        await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, "p");
        const initialPlan = await checkoutPlanDocuments.open(projectRoot).load("p");
        const initialEvidence = await readDeliveryEvidence(
            projectRoot,
            "p",
            (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
        );
        let rounds = 0;
        let ciRuns = 0;
        let conversation: CodeReviewConversation | undefined;
        setInteraction(hostedSession, (request) => {
            assertEquals(request.type, "code_review");
            const meta = reviewMetadata(request);
            assert(meta);
            rounds += 1;
            conversation = meta.reviewConversation;
            return Promise.resolve(
                rounds === 1
                    ? { outcome: "selected", _meta: { feedback: "Why this label?", conversationTurn: true } }
                    : { outcome: "canceled" },
            );
        });
        const result = await runValidationLoop({
            hostedSession,
            planName: "p",
            planContent: "# p",
            triageMeta,
            localCI: {
                run: () => {
                    ciRuns += 1;
                    return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
                },
            },
            semanticReviewPort: {
                runIsolatedAgentSession: () => {
                    if (throws) throw new Error("Agent unavailable");
                    return Promise.resolve([]);
                },
            },
        });
        assertEquals(result.kind, "paused");
        assertEquals(Boolean(result.reason), true);
        assertEquals(rounds, 2);
        assertEquals(Boolean(conversation?.error), true);
        assertEquals(ciRuns, 0);
        assertEquals(conversation?.events, []);
        const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
        assertEquals(plan?.attrs.status, "reviewed");
        assertEquals(plan?.attrs.humanReviewDecision, initialPlan?.attrs.humanReviewDecision);
        assertEquals(plan?.attrs.humanReviewedAt, initialPlan?.attrs.humanReviewedAt);
        assertEquals(
            await readDeliveryEvidence(
                projectRoot,
                "p",
                (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
            ),
            initialEvidence,
        );
    });
}

test("non-Git Code Review chat keeps the repair path and reruns CI without a source edit", async () => {
    const { projectRoot, hostedSession, sourcePath, triageMeta } = await makeConversationReview(true);
    const source = await fsReadFile(sourcePath, "utf8");
    let rounds = 0;
    let ciRuns = 0;
    let engineerRuns = 0;
    let conversation: CodeReviewConversation | undefined;
    setInteraction(hostedSession, async (request) => {
        assertEquals(request.type, "code_review");
        const meta = reviewMetadata(request);
        assert(meta);
        assertEquals(meta.diffText, "");
        rounds += 1;
        if (rounds === 1) {
            conversation = meta.reviewConversation;
            return { outcome: "selected", _meta: { feedback: "Explain the label.", conversationTurn: true } };
        }
        assertEquals(rounds, 2);
        assertEquals(ciRuns, 1);
        assertStrictEquals(meta.reviewConversation, conversation);
        assertEquals(conversation?.events.length, 1);
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.humanReviewDecision,
            "changes_requested",
        );
        return { outcome: "selected", _meta: { approved: true } };
    });
    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta,
        localCI: {
            run: () => {
                ciRuns += 1;
                return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
            },
        },
        semanticReviewPort: {
            runIsolatedAgentSession: async (options) => {
                engineerRuns += 1;
                assertEquals(options.userRequest.includes("## Code Review conversation turn"), false);
                assertStringIncludes(options.userRequest, "call task_completed");
                const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
                assertEquals(plan?.attrs.status, "implemented");
                assertEquals(plan?.attrs.humanReviewDecision, "changes_requested");
                const evidence = await readDeliveryEvidence(
                    projectRoot,
                    "p",
                    (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
                );
                assertEquals(
                    evidence.filter((entry) => entry.kind === "human-revision").map((entry) => entry.outcome),
                    ["Started"],
                );
                await executeWorkflowTestTools(options, [
                    {
                        name: "task_completed",
                        arguments: { message: "The label identifies this fixture; no edit is needed." },
                    },
                ]);
                return [];
            },
        },
    });
    assertEquals(result.kind, "verified", JSON.stringify(result));
    assertEquals(rounds, 2);
    assertEquals(ciRuns, 1);
    assertEquals(engineerRuns, 1);
    assertEquals(await fsReadFile(sourcePath, "utf8"), source);
    const evidence = await readDeliveryEvidence(
        projectRoot,
        "p",
        (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.worktreeId || "in-place",
    );
    assertEquals(
        evidence.filter((entry) => entry.kind === "human-revision").map((entry) => entry.outcome),
        ["Started"],
    );
    assertEquals(
        evidence.filter((entry) => entry.kind === "human").map((entry) => entry.outcome),
        ["Changes requested", "Approved"],
    );
});

test("Code Review chat repairs rerun CI before reopening the fresh diff", async () => {
    const { projectRoot, executionCwd, execution } = await makeReviewedGitConversation();
    const sourcePath = join(executionCwd, "review-chat.ts");
    const hostedSession = attachRecorder(new HostedSession({ id: "review-repair", cwd: projectRoot }), makeUi());
    hostedSession.setActiveExecutionWorkflow(execution);

    const patches: string[] = [];
    const targetBranches: string[] = [];
    const conversations: (CodeReviewConversation | undefined)[] = [];
    let reviewRound = 0;
    setInteraction(hostedSession, (request) => {
        if (request.type !== "code_review") return Promise.resolve({ outcome: "canceled" });
        reviewRound += 1;
        patches.push(String(request._meta?.diffText || ""));
        targetBranches.push(String(request._meta?.targetBranch || ""));
        conversations.push(reviewMetadata(request)?.reviewConversation);
        if (reviewRound === 1) {
            return Promise.resolve({
                outcome: "selected",
                _meta: {
                    approved: false,
                    feedback: "Rename the exported label.",
                    annotations: [],
                    conversationTurn: true,
                },
            });
        }
        return Promise.resolve({ outcome: "canceled" });
    });

    let ciRuns = 0;
    const result = await runValidationLoop({
        localCI: {
            run: () => {
                ciRuns += 1;
                return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
            },
        },
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: {
            runIsolatedAgentSession: async (options) => {
                await fsWriteFile(sourcePath, "export const label = 'second';\n");
                return await completedRepairMessages(options);
            },
        },
    });

    assertEquals(reviewRound, 2);
    assertEquals(targetBranches, ["main", "main"]);
    assertStringIncludes(patches[0], "+export const label = 'first';");
    assertStringIncludes(patches[1], "+export const label = 'second';");
    assertEquals(ciRuns, 1);
    assertStrictEquals(conversations[1], conversations[0]);
    assert(conversations[1]);
    assertEquals(conversations[1].events.length, 1);
    assertEquals(conversations[1].events[0].type, "assistant_text_delta");
    assertEquals(result.kind, "paused");
    assertEquals(
        (await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.humanReviewDecision,
        "changes_requested",
    );
    const evidence = await readDeliveryEvidence(projectRoot, "p", execution.worktreeId || "in-place");
    assertEquals(
        evidence.filter((entry) => entry.kind === "human").map((entry) => entry.outcome),
        ["Changes requested"],
    );
    assertEquals(evidence.filter((entry) => entry.kind === "human-revision").length, 1);
});

test("human code-review annotations are not duplicated in the engineer repair request", async () => {
    const { hostedSession } = await makeAwaitingReview();
    let capturedRequest = "";
    setInteraction(hostedSession, (request) => {
        if (request.type !== "code_review") return Promise.resolve({ outcome: "canceled" });
        return Promise.resolve({
            outcome: "selected",
            _meta: {
                approved: false,
                feedback: "# Code Review Feedback\n\n## General\n\nUse the existing keybinding machinery.",
                annotations: [{ text: "Use the existing keybinding machinery." }],
            },
        });
    });

    await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: {
            runIsolatedAgentSession: (request) => {
                capturedRequest = String(request.userRequest || "");
                return completedRepairMessages(request);
            },
        },
    });

    assertEquals(capturedRequest.match(/Use the existing keybinding machinery\./g)?.length, 1);
});

test("your feedback goes to the engineer, then the tests, then straight back to you", async () => {
    const { projectRoot, hostedSession } = await makeAwaitingReview();
    const opened: string[] = [];
    let reviews = 0;
    let isolatedRuns = 0;
    setInteraction(hostedSession, (request) => {
        opened.push(String(request.type));
        if (request.type !== "code_review") return Promise.resolve({ outcome: "canceled" });
        reviews += 1;
        return Promise.resolve(
            reviews === 1
                ? { outcome: "selected", _meta: { approved: false, feedback: "rename the helper" } }
                : { outcome: "selected", _meta: { approved: true, feedback: "" } },
        );
    });

    // Round one: read the diff, ask for a change. Round two: approve the repair.
    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "always" },
        semanticReviewPort: {
            runIsolatedAgentSession: (request) => {
                isolatedRuns += 1;
                return completedRepairMessages(request);
            },
        },
        localCI: {
            run: () => Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" }),
        },
    });

    // Two code reviews and nothing else: the Semantic Code Reviewer never ran a
    // second time, and the "ask" gate never reappeared between rounds.
    assertEquals(opened, ["code_review", "code_review"]);
    // Exactly one isolated Agent run: the repair. A second would be the Semantic Code
    // Reviewer sweeping a diff the user had already taken ownership of.
    assertEquals(isolatedRuns, 1);
    assertEquals(result.kind, "verified");
    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(plan?.attrs.status, "verified");
    assertEquals(plan?.attrs.humanReviewDecision, "approved");
});

test("asking for changes makes you the reviewer, so the reviewer agent stands down", async () => {
    const projectRoot = await stoppedReviewRepository.checkout();
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "human-feedback-skip-"));
    try {
        const entry = await createTestWorktreeAttempt({
            projectRoot,
            worktreeRoot,
            planName: "p",
            planId: "core-reviewed-candidate",
        });
        const original = await checkoutPlanDocuments.open(entry.path).load("p");
        assert(original);
        await seedPlanState(
            entry.path,
            "p",
            {
                status: "implemented",
                validationPhase: "semantic",
                humanReviewMode: "always",
                humanReviewDecision: "changes_requested",
            },
            {},
            { expectedRevision: original.revision },
        );
        const plan = await checkoutPlanDocuments.open(entry.path).load("p");
        assert(plan);
        const { hostedSession } = makeValidationUi();
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: plan.attrs,
            executionAgent: "engineer",
            projectRoot,
            executionCwd: entry.path,
            executionMode: "worktree",
            worktreeId: entry.id,
            worktreeBranch: entry.branch,
            worktreeBaseBranch: entry.baseBranch,
        });
        let reviewerRuns = 0;
        const result = await runValidationPhase({
            hostedSession,
            planName: "p",
            planContent: plan.markdown,
            triageMeta: plan.attrs,
            semanticReviewPort: {
                runIsolatedAgentSession: () => {
                    reviewerRuns += 1;
                    return Promise.resolve([]);
                },
            },
        });
        assertEquals(reviewerRuns, 0, "the Semantic Code Reviewer must not sweep a diff the user already owns");
        assertEquals(result.kind, "paused");
        assertStringIncludes(result.reason || "", "Reopening your code review");
        assertEquals((await checkoutPlanDocuments.open(entry.path).load("p"))?.attrs.status, "reviewed");
    } finally {
        await fsRm(worktreeRoot, { recursive: true });
        await fsRm(projectRoot, { recursive: true });
    }
});

test("an unconfigured Plan offers human review and cancellation pauses before delivery", async () => {
    const projectRoot = await makeValidationProjectRoot("default-review", {
        classification: "QUICK_FIX",
        status: "reviewed",
    });
    const { hostedSession } = makeValidationUi();
    hostedSession.setActiveExecutionWorkflow({
        planName: "default-review",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed" },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    const requests: RuntimeInteractionRequest[] = [];
    setInteraction(hostedSession, (request) => {
        requests.push(request);
        return Promise.resolve({ outcome: "canceled" });
    });
    const result = await runValidationPhase({
        hostedSession,
        planName: "default-review",
        planContent: "# Default",
        triageMeta: { classification: "QUICK_FIX", status: "reviewed" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });
    assertEquals(result.kind, "paused");
    assertEquals(requests.length, 1);
    assertEquals(requests[0].type, "select");
    assertEquals(
        requests[0].options?.map((option) => option.value),
        ["open", "skip", "close"],
    );
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("default-review"))?.attrs.status, "reviewed");
});

const unansweredOffers: RuntimeInteractionResponse[] = [
    { outcome: "canceled" },
    { outcome: "selected", value: "close" },
];
for (const answer of unansweredOffers) {
    test(`Code Review offer ${answer.value || answer.outcome} stays pending without a skipped or approved outcome`, async () => {
        const projectRoot = await makeValidationProjectRoot("p", {
            classification: "QUICK_FIX",
            // Keep exercising the legacy spelling that Plan storage normalizes on read.
            status: "validated_reviewer" as PlanStatus,
            humanReviewMode: "ask",
            humanReviewDecision: null,
        });
        const { hostedSession, uiAPI } = makeValidationUi();
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "ask" },
            executionAgent: "engineer",
            projectRoot,
            executionCwd: projectRoot,
            nonGitInPlace: true,
        });
        setInteraction(hostedSession, () => Promise.resolve(answer));
        const result = await runValidationPhase({
            hostedSession,
            planName: "p",
            planContent: "# p",
            triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewMode: "ask" },
            semanticReviewPort: NO_ISOLATED_AGENT_PORT,
        });
        assertEquals(result.kind, "paused");
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.humanReviewDecision, null);
        assertEquals(
            uiAPI.messages.some(
                (message) => message.includes("Code Review skipped") || message.includes("You approved"),
            ),
            false,
        );
    });
}

const stoppedReviewRepository = defineGitFixture(async (root) => {
    await seedPlan(root, "p", "# Resume reviewed candidate\n", {
        planId: "core-reviewed-candidate",
        classification: "PLANNED_CHANGE",
        status: "implemented",
        humanReviewMode: "always",
    });
    await fsWriteFile(join(root, "implementation.ts"), "export const value = 0;\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "Plan and baseline"]);
});

const concurrentReviewRepository = defineGitFixture((root) =>
    withRetainedPlanFixture(root, async () => {
        await seedPlan(root, "p", "# Capture the reviewed implementation\n", {
            planId: "semantic-review-edit",
            classification: "PLANNED_CHANGE",
            status: "implemented",
            humanReviewMode: "always",
        });
        await fsWriteFile(join(root, "implementation.ts"), "export const value = 0;\n");
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "Plan and implementation baseline"]);
    }),
);

test("Semantic Review approval keeps the diff supplied before a concurrent checkout edit", async () => {
    const projectRoot = await concurrentReviewRepository.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "semantic-review-edit-"));
        try {
            const entry = await createTestWorktreeAttempt({
                projectRoot,
                worktreeRoot,
                planName: "p",
                planId: "semantic-review-edit",
                baseBranch: "main",
                baseRef: "refs/heads/main",
            });
            const implementation = join(entry.path, "implementation.ts");
            await fsWriteFile(implementation, "export const value = 1;\n");
            let shown = "";
            const plan = await checkoutPlanDocuments.open(entry.path).load("p");
            assert(plan);
            const uiAPI = makeUi();
            const hostedSession = attachRecorder(
                new HostedSession({ id: "semantic-review-edit", cwd: projectRoot }),
                uiAPI,
            );
            hostedSession.setActiveExecutionWorkflow({
                planName: "p",
                triageMeta: plan.attrs,
                executionAgent: "engineer",
                projectRoot,
                executionCwd: entry.path,
                executionMode: "worktree",
                worktreeId: entry.id,
                worktreeBranch: entry.branch,
                worktreeBaseBranch: entry.baseBranch,
                worktreeBaseRef: entry.baseRef,
            });
            setInteraction(hostedSession, (request) =>
                Promise.reject(new Error(`Unexpected interaction with an unreviewed patch: ${request.type}`)),
            );
            let checks = 0;
            const args: ValidationTestArgs = {
                hostedSession,
                planName: "p",
                planContent: plan.markdown,
                triageMeta: plan.attrs,
                git: createGitPort(),
                localCI: {
                    run: () => {
                        checks++;
                        return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
                    },
                },
                semanticReviewPort: {
                    runIsolatedAgentSession: async (options) => {
                        const files = parseDiffFiles(
                            await getWorktreeReviewDiff(entry.path, entry.baseBranch, entry.baseRef),
                        );
                        const results = await executeWorkflowTestTools(
                            options,
                            files.map(({ path }) => ({
                                name: "review_diff",
                                arguments: {
                                    command: "show",
                                    scope: "full",
                                    path,
                                    maxBytes: 65536,
                                },
                            })),
                        );
                        shown = results
                            .map(({ content }) => {
                                const message = content[0];
                                assert(message?.type === "text");
                                const patch = message.text.match(/\n```diff\n([\s\S]+)\n```$/)?.[1];
                                assert(patch);
                                return patch;
                            })
                            .join("");
                        assertStringIncludes(shown, "+export const value = 1;");
                        await fsWriteFile(implementation, "export const value = 2;\n");
                        await executeWorkflowTestTools(options, [
                            { name: "review_complete", arguments: { approved: true } },
                        ]);
                        return [];
                    },
                },
            };
            const mechanical = await runValidationPhase(args);
            assertEquals(mechanical.kind, "paused");
            const semantic = await runValidationPhase(args);
            assertEquals(semantic.kind, "paused");
            const reviewed = await checkoutPlanDocuments.open(entry.path).load("p");
            assertEquals(
                reviewed?.attrs.status,
                "reviewed",
                JSON.stringify({ mechanical, semantic, messages: uiAPI.messages }),
            );
            assertEquals(reviewed?.attrs.validationCheckpoint?.candidateIdentity, candidateIdentity(shown, "p"));
            assertStringIncludes(
                await getWorktreeReviewDiff(entry.path, entry.baseBranch, entry.baseRef),
                "+export const value = 2;",
            );
            assertEquals((await runValidationPhase(args)).kind, "paused");
            assertEquals(checks, 2);
            const revalidating = await checkoutPlanDocuments.open(entry.path).load("p");
            assertEquals(revalidating?.attrs.status, "implemented");
            assertEquals(revalidating?.attrs.validationPhase, "semantic");
            assertEquals(revalidating?.attrs.validationCheckpoint?.candidateIdentity, undefined);
            assertEquals(await git(projectRoot, ["rev-parse", entry.baseRef]), entry.baseCommit);
            assertEquals(
                uiAPI.messages.some((message) => message.includes("reviewed diff changed")),
                true,
            );
        } finally {
            await fsRm(worktreeRoot, { recursive: true });
            await fsRm(projectRoot, { recursive: true });
        }
    });
});

test("Core resumes an edited reviewed candidate through CI and Semantic Review before a new Code Review", async () => {
    const projectRoot = await stoppedReviewRepository.checkout();
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "core-reviewed-candidate-"));
    try {
        const origin = join(projectRoot, ".git", "review-origin.git");
        await git(projectRoot, ["clone", "--bare", "--single-branch", "--branch", "main", ".", origin]);
        await git(projectRoot, ["remote", "add", "origin", origin]);
        await git(projectRoot, ["fetch", "origin"]);
        const entry = await createTestWorktreeAttempt({
            projectRoot,
            worktreeRoot,
            planName: "p",
            planId: "core-reviewed-candidate",
            baseBranch: "main",
            baseRef: "refs/remotes/origin/main",
        });
        assertEquals(entry.baseRef, "refs/remotes/origin/main");
        const initial = await checkoutPlanDocuments.open(entry.path).load("p");
        assert(initial);
        await seedPlanState(entry.path, "p", { humanReviewMode: "always" }, {}, { expectedRevision: initial.revision });
        const plan = await checkoutPlanDocuments.open(entry.path).load("p");
        assert(plan);
        await fsWriteFile(join(entry.path, "implementation.ts"), "export const value = 1;\n");
        await git(entry.path, ["add", "implementation.ts"]);
        await git(entry.path, ["commit", "-m", "First implementation"]);
        await git(entry.path, ["branch", "release"]);
        await git(entry.path, ["config", "branch.release.remote", "."]);
        assertEquals(await git(entry.path, ["merge-base", entry.baseBranch, "HEAD"]), entry.baseCommit);
        assertEquals(
            await git(entry.path, ["merge-base", "release", "HEAD"]),
            await git(entry.path, ["rev-parse", "HEAD"]),
        );
        const uiAPI = makeUi();
        const hostedSession = attachRecorder(new HostedSession({ id: "core-resume", cwd: projectRoot }), uiAPI);
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: plan.attrs,
            executionAgent: "engineer",
            projectRoot,
            executionCwd: entry.path,
            executionMode: "worktree",
            worktreeId: entry.id,
            worktreeBranch: entry.branch,
            worktreeBaseBranch: entry.baseBranch,
            worktreeBaseRef: entry.baseRef,
        });
        const events: string[] = [];
        const diffs: string[] = [];
        const titles: string[] = [];
        setInteraction(hostedSession, (request) => {
            if (request.type === "code_review") {
                events.push("code_review");
                diffs.push(String(request._meta?.diffText));
                titles.push(String(request._meta?.planTitle));
                return Promise.resolve({ outcome: "canceled" });
            }
            return Promise.resolve({ outcome: "selected", value: "stop" });
        });
        const args: ValidationTestArgs = {
            hostedSession,
            planName: "p",
            planContent: plan.markdown,
            triageMeta: plan.attrs,
            git: createGitPort(),
            localCI: {
                run: () => {
                    events.push("ci");
                    return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
                },
            },
            semanticReviewPort: {
                runIsolatedAgentSession: async (options) => {
                    events.push("reviewer");
                    const current = await checkoutPlanDocuments.open(entry.path).load("p");
                    assertEquals(current?.attrs.status, "implemented");
                    assertEquals(current?.attrs.validationPhase, "semantic");
                    assertEquals(current?.attrs.humanReviewDecision ?? null, null);
                    const files = parseDiffFiles(await getWorktreeReviewDiff(entry.path, entry.baseBranch));
                    await executeWorkflowTestTools(options, [
                        ...files.map((file) => ({
                            name: "review_diff",
                            arguments: {
                                command: "show",
                                scope: "full",
                                path: file.path,
                                maxBytes: 65536,
                            },
                        })),
                        { name: "review_complete", arguments: { approved: true } },
                    ]);
                    return [];
                },
            },
        };
        const first = await runValidationLoop(args);
        assertEquals(first.kind, "paused");
        const reviewed = await checkoutPlanDocuments.open(entry.path).load("p");
        assertEquals(reviewed?.attrs.status, "reviewed");
        assertEquals(events, ["ci", "reviewer", "code_review"], JSON.stringify({ first, messages: uiAPI.messages }));
        assertStringIncludes(diffs[0], "+export const value = 1;");
        assertEquals(reviewed?.attrs.validationCheckpoint?.attemptId, entry.id);
        assertEquals(reviewed?.attrs.validationCheckpoint?.candidateIdentity, candidateIdentity(diffs[0], "p"));
        await fsWriteFile(join(entry.path, "implementation.ts"), "export const value = 9;\n");
        assertEquals((await runValidationLoop(args)).kind, "paused");
        assertEquals(events, ["ci", "reviewer", "code_review", "ci", "reviewer", "code_review"]);
        assertStringIncludes(diffs[1], "+export const value = 9;");
        const revised = await checkoutPlanDocuments.open(entry.path).load("p");
        assert(revised);
        assertEquals(revised.attrs.status, "reviewed");
        const checkpoint = revised.attrs.validationCheckpoint;
        assert(checkpoint);
        assertEquals(checkpoint.candidateIdentity, candidateIdentity(diffs[1], "p"));
        await checkoutPlanAccess.withWorkflow(projectRoot, "p", async () => {
            assertEquals(
                await checkoutPlanPublication.withScope(projectRoot, "p", (entry) => Promise.resolve(entry)),
                null,
            );
        });
        assertEquals(
            uiAPI.messages.some((message) => message.includes("reviewed diff changed")),
            true,
        );
        await seedPlanState(
            entry.path,
            "p",
            { deliveryBranch: "release" },
            {},
            { expectedRevision: revised.revision, expectedControllerRevision: revised.controllerRevision },
        );
        assertEquals((await runValidationLoop(args)).kind, "paused");
        assertEquals(events.slice(6), ["ci", "reviewer", "code_review"]);
        assertStringIncludes(diffs[1], "-export const value = 0;");
        assertStringIncludes(diffs[2], "-export const value = 1;");
        assertStringIncludes(diffs[2], "+export const value = 9;");
        const retargeted = await checkoutPlanDocuments.open(entry.path).load("p");
        assert(retargeted);
        assertEquals(retargeted.attrs.validationCheckpoint?.candidateIdentity, candidateIdentity(diffs[2], "p"));

        await seedPlan(entry.path, "p", "# Review for release\n", retargeted.attrs, {
            expectedRevision: retargeted.revision,
        });
        assertEquals((await runValidationLoop(args)).kind, "paused");
        assertEquals(events.slice(9), ["code_review"]);
        assertEquals(candidateIdentity(diffs[3], "p"), candidateIdentity(diffs[2], "p"));
        assertEquals(titles[3], "Review for release");

        const renamed = await checkoutPlanDocuments.open(entry.path).load("p");
        assert(renamed?.attrs.validationCheckpoint);
        await seedPlanState(
            entry.path,
            "p",
            { validationCheckpoint: { ...renamed.attrs.validationCheckpoint, attemptId: "different-attempt" } },
            {},
            { expectedRevision: renamed.revision, expectedControllerRevision: renamed.controllerRevision },
        );
        await rejects(runValidationLoop(args), /Cannot verify the execution checkout for the reviewed candidate/);
        assertEquals(events.slice(9), ["code_review"]);
    } finally {
        await fsRm(worktreeRoot, { recursive: true });
        await fsRm(projectRoot, { recursive: true });
    }
});
